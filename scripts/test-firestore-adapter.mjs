import assert from 'node:assert/strict';
import test from 'node:test';
import { FieldValue, Timestamp } from '@google-cloud/firestore';
import {
  createFirestoreAdapter,
  createInMemoryFirestoreAdapter,
} from '../dist/data/firestore-adapter.js';
import {
  APPLICATION_TTL_DAYS,
  CONVERSATION_STATE_TTL_MS,
  DEFAULT_APPLICATION_TIMEOUT_MINUTES,
  DEFAULT_MENU,
  DEFAULT_MENU_ID,
  DEFAULT_MENU_NAME,
  DEFAULT_SLOT_DURATION_MINUTES,
  effectiveSlotDuration,
  isScheduleDocumentId,
} from '../dist/data/types.js';

function mockFirestore() {
  let records = new Map();
  let revision = 0;
  const paths = new Set();
  const snapshot = (data) => ({
    data: () => data && Object.fromEntries(
      Object.entries(data).map(([key, value]) => [
        key, value instanceof Date ? Timestamp.fromDate(value) : value,
      ]),
    ),
  });
  const create = (target, path, data) => {
    if (target.has(path)) throw new Error('Document already exists');
    target.set(path, data);
  };

  return {
    paths,
    collection(path) {
      const docs = () => [...records].flatMap(([key, data]) => key.startsWith(path + '/')
        ? [{ id: key.slice(path.length + 1), ...snapshot(data) }]
        : []);
      return {
        async get() { return { docs: docs() }; },
        where(field, operator, value) {
          assert.equal(operator, '==');
          return {
            async get() {
              return { docs: docs().filter((doc) => doc.data()[field] === value) };
            },
          };
        },
      };
    },
    doc(path) {
      paths.add(path);
      return {
        path,
        async get() {
          return snapshot(records.get(path));
        },
        async create(data) {
          create(records, path, data);
          revision++;
        },
      };
    },
    async runTransaction(operation) {
      // Concurrent transactions read the same snapshot. A conflicting commit
      // retries from the current snapshot, as the Firestore client would.
      for (;;) {
        const readRevision = revision;
        const staged = new Map(records);
        let hasWrites = false;
        const result = await operation({
          async get(ref) {
            assert.equal(hasWrites, false, 'Firestore reads must precede writes');
            return ref.get && !ref.path ? ref.get() : snapshot(staged.get(ref.path));
          },
          create({ path }, data) {
            create(staged, path, data);
            hasWrites = true;
          },
          set({ path }, data) {
            staged.set(path, data);
            hasWrites = true;
          },
          update({ path }, data) {
            assert.ok(staged.has(path));
            const updated = { ...staged.get(path), ...data };
            for (const [key, value] of Object.entries(data)) {
              if (value instanceof FieldValue && value.isEqual(FieldValue.delete())) delete updated[key];
            }
            staged.set(path, updated);
            hasWrites = true;
          },
          delete({ path }) {
            staged.delete(path);
            hasWrites = true;
          },
        });
        if (revision !== readRevision) continue;
        if (hasWrites) {
          records = staged;
          revision++;
        }
        return result;
      }
    },
  };
}

for (const storage of ['in-memory', 'Firestore SDK mock']) {
  test(storage, async (t) => {
    const firestore = mockFirestore();
    const registeredAt = new Date('2026-01-01T06:00:00Z');
    let currentTime = registeredAt;
    const now = () => currentTime;
    const adapter = storage === 'in-memory'
      ? createInMemoryFirestoreAdapter(now)
      : createFirestoreAdapter(firestore, now);

    await t.test('books upcoming JST slots transactionally and deduplicates date waitlists', async () => {
      const adapter = storage === 'in-memory'
        ? createInMemoryFirestoreAdapter(() => registeredAt)
        : createFirestoreAdapter(mockFirestore(), () => registeredAt);
      const tenant = 'booking-fixture';
      const startAt = new Date('2026-01-01T15:00:00Z');
      await adapter.createMenu(tenant, 'cut', { name: 'Cut', durationMinutes: 40 });
      await adapter.createMenu(tenant, 'disabled', { name: 'Disabled', durationMinutes: 40, active: false });
      for (const [slotId, time, durationMinutes] of [
        ['before-midnight', new Date(+startAt - 1), 45],
        ['first', startAt, 40], ['second', startAt, 45], ['third', startAt, 45], ['short', startAt, 39],
        ['past', new Date(+registeredAt - 1), 45],
      ]) await adapter.createSlot(tenant, slotId, { startAt: time, durationMinutes });
      assert.deepEqual((await adapter.listOpenSlots(tenant, {
        after: registeredAt, targetDate: '2026-01-02', limit: 10, minDurationMinutes: 40,
      })).map(({ id }) => id), ['first', 'second', 'third']);

      const book = (slotId, userId, reservationId, menuId = 'cut') =>
        adapter.bookOpenSlot(tenant, { slotId, userId, reservationId, menuId });
      await adapter.claimOpenSlot(tenant, 'past', 'past-reservation', 'user', 'cut');
      assert.equal(await adapter.findUpcomingReservationByUser(tenant, 'user'), undefined);
      const results = await Promise.all([book('first', 'user', 'one'), book('second', 'user', 'two')]);
      assert.deepEqual(results.map(({ status }) => status).sort(), ['already_has_reservation', 'reserved']);
      const [winner, reservationId] = results[0].status === 'reserved' ? ['first', 'one'] : ['second', 'two'];
      assert.deepEqual(await book(winner, 'user', reservationId), { status: 'reserved', startAt });
      assert.equal((await book(winner, 'other', 'same-slot')).status, 'already_taken');
      assert.equal((await book('short', 'other', 'short-attempt')).status, 'duration_too_short');
      assert.equal((await book('third', 'other', 'inactive', 'disabled')).status, 'not_found');
      await adapter.createSlot(tenant, 'undated');
      await adapter.claimOpenSlot(tenant, 'undated', 'undated-reservation', 'other');
      assert.equal((await book('third', 'other', 'undated-block')).status, 'already_has_reservation');
      await adapter.cancelReservation(tenant, { userId: 'user', reservationId });
      assert.deepEqual(await book(winner, 'user', reservationId), { status: 'reserved', startAt });
      assert.equal((await adapter.getSlot(tenant, winner)).status, 'open');

      const wait = (waitlistId, targetDate = '2026-01-02', menuId = 'cut') =>
        adapter.registerWaitlist(tenant, { waitlistId, targetDate, userId: 'user', menuId });
      const waiting = await Promise.all([wait('wait-one'), wait('wait-two')]);
      assert.deepEqual(waiting.map(({ status }) => status).sort(), ['already_waiting', 'registered']);
      assert.equal((await wait('past-date', '2025-12-31')).status, 'invalid_date');
      assert.equal((await wait('invalid-date', '2026-02-30')).status, 'invalid_date');
      assert.equal((await wait('disabled-menu', '2026-01-02', 'disabled')).status, 'not_found');
      assert.equal((await adapter.listMatchingWaitlists(tenant, {
        slotId: winner, targetDate: '2026-01-02', slotDurationMinutes: 45,
      })).length, 1);
    });

    await t.test('atomically claims a refill slot and records a scoped dispatch', async () => {
      const refillAdapter = storage === 'in-memory'
        ? createInMemoryFirestoreAdapter(now)
        : createFirestoreAdapter(mockFirestore(), now);
      const tenant = 'refill-store';
      const startAt = new Date(+registeredAt + 3_600_000);
      await refillAdapter.createMenu(tenant, 'cut', { name: 'Cut', durationMinutes: 45 });
      await refillAdapter.createSlot(tenant, 'open', { startAt, durationMinutes: 45 });
      for (const userId of ['u1', 'u2']) {
        await refillAdapter.createWaitlist(tenant, userId, { slotId: 'open', menuId: 'cut', userId });
      }
      const outcomes = await Promise.all(['u1', 'u2'].map((userId) => refillAdapter.claimRefillSlot(tenant, {
        slotId: 'open', menuId: 'cut', userId, reservationId: userId,
      })));
      const winner = outcomes.findIndex((outcome) => outcome.status === 'reserved');
      assert.ok(winner >= 0);
      assert.deepEqual(outcomes[winner], { status: 'reserved', startAt });
      assert.equal(outcomes[1 - winner].status, 'already_taken');
      const winningUserId = 'u' + (winner + 1);
      assert.equal((await refillAdapter.getReservation(tenant, winningUserId)).status, 'confirmed');
      assert.equal((await refillAdapter.getWaitlist(tenant, winningUserId)).status, 'converted');
      assert.equal((await refillAdapter.getWaitlist(tenant, 'u' + (2 - winner))).status, 'waiting');

      const data = { slotId: 'open', cancelledReservationId: 'old', recipients: [] };
      const acquisitions = await Promise.all([
        refillAdapter.acquireRefillDispatch(tenant, 'test-dispatch', data),
        refillAdapter.acquireRefillDispatch(tenant, 'test-dispatch', data),
      ]);
      assert.equal(acquisitions.filter((value) => value === 'busy').length, 1);
      const dispatch = acquisitions.find((value) => value !== 'busy');
      await refillAdapter.updateRefillDispatch(tenant, 'test-dispatch', dispatch.leaseUntil, { complete: true });
      assert.equal(await refillAdapter.acquireRefillDispatch(tenant, 'test-dispatch', data), 'complete');
      assert.deepEqual((await refillAdapter.getRefillDispatch(tenant, 'test-dispatch')).dispatchedAt, registeredAt);
      assert.equal(await refillAdapter.getRefillDispatch('other-store', 'test-dispatch'), undefined);
    });

    await t.test('rejects invalid tenant IDs before accessing storage in every operation', async () => {
      const operations = {
        createWebhookEventOnce: ['event'],
        claimOpenSlot: ['slot', 'reservation'],
        createSlot: ['slot'],
        createWaitlist: ['wait', 'slot'],
        getWebhookEvent: ['event'],
        completeWebhookEvent: ['event'],
        getSlot: ['slot'],
        getReservation: ['reservation'],
        getWaitlist: ['wait'],
        createMenu: ['menu', { name: 'Cut', durationMinutes: 30 }],
        createMenuIfAbsent: ['menu', { name: 'Cut', durationMinutes: 30 }],
        setMenuActive: ['menu', true],
        createSlotIfAbsent: ['slot', {}],
        setSlotBlocked: ['slot', true],
        listSlotsByDate: ['2026-01-02'],
        getDailyScheduleSummary: ['2026-01-02'],
        getMenu: ['menu'],
        listMenus: [],
        listMatchingWaitlists: [{ slotId: 'slot', targetDate: '2026-01-02', slotDurationMinutes: 30 }],
        listWaitlistsByUser: ['user'],
        cancelWaitlist: [{ waitlistId: 'wait', userId: 'user' }],
        listRefillDispatchesBySlot: ['slot'],
        getWaitlistProfile: ['user'],
        upsertWaitlistProfile: ['user', { customerName: 'Taro', visitType: 'new', freeTextMenu: 'Cut' }],
        deleteWaitlistProfile: ['user'],
        submitApplication: [{
          applicationId: 'app', slotId: 'slot', userId: 'user',
          customerName: 'Taro', visitType: 'new', freeTextMenu: 'Cut',
        }],
        approveApplication: [{ slotId: 'slot', applicationId: 'app' }],
        rejectApplication: [{ slotId: 'slot', applicationId: 'app' }],
        timeoutApplication: [{ slotId: 'slot', applicationId: 'app' }],
        getApplication: ['app'],
        listApplicationsBySlot: ['slot'],
        listApplicationsByUser: ['user'],
        closeSlot: [{ slotId: 'slot', reason: 'staff_cancelled' }],
        getConversationState: ['user'],
        setConversationState: ['user', { flow: 'waitlist_register', step: 'ask_name' }],
        clearConversationState: ['user'],
      };
      for (const tenant of [
        undefined, null, 42, {}, ['salon-a'], '', 'A', 'a/b', '..', 'a'.repeat(49), 'salon-a\n',
      ]) {
        for (const [name, args] of Object.entries(operations)) {
          await assert.rejects(adapter[name](tenant, ...args), /Invalid tenantId/);
        }
      }
      await assert.rejects(adapter.getSlot('salon-a', 'slot/tenants/salon-b'), /Invalid document ID/);
      assert.equal(firestore.paths.size, 0);
    });

    await t.test('creates each event once and preserves the original status and TTL', async () => {
      const data = {
        eventType: 'postback', userId: 'fixture-user', replyToken: 'fixture-token',
        text: 'fixture-text', postbackData: 'fixture-postback',
      };
      const registrations = await Promise.all([
        adapter.createWebhookEventOnce('salon-a', 'event', data),
        adapter.createWebhookEventOnce('salon-a', 'event', data),
      ]);
      assert.equal(registrations.filter(({ created }) => created).length, 1);
      currentTime = new Date('2026-01-01T08:00:00Z');
      assert.deepEqual(await adapter.createWebhookEventOnce('salon-a', 'event'), { created: false });
      assert.deepEqual(await adapter.getWebhookEvent('salon-a', 'event'), {
        ...data,
        status: 'queued',
        createdAt: registeredAt,
        expiresAt: new Date('2026-01-02T06:00:00Z'),
      });
      assert.equal(await adapter.getWebhookEvent('salon-b', 'event'), undefined);
      assert.deepEqual(await adapter.createWebhookEventOnce('salon-b', 'event'), { created: true });
      assert.deepEqual((await adapter.getWebhookEvent('salon-b', 'event')).createdAt, currentTime);

      const piiData = {
        eventType: 'message', userId: 'fixture-user', replyToken: 'fixture-token',
        text: 'Customer PII', postbackData: 'action=slot', postbackDate: '2026-01-02',
        postbackDatetime: '2026-01-02T10:30', postbackTime: '10:30',
      };
      await adapter.createWebhookEventOnce('salon-a', 'pii-event', piiData);
      await adapter.completeWebhookEvent('salon-a', 'pii-event');
      const completed = await adapter.getWebhookEvent('salon-a', 'pii-event');
      assert.equal(completed.status, 'processed');
      assert.equal(Object.hasOwn(completed, 'replyToken'), false);
      assert.equal(Object.hasOwn(completed, 'text'), false);
      assert.equal(completed.postbackDatetime, '2026-01-02T10:30');
      assert.equal(completed.postbackTime, '10:30');
      assert.deepEqual(completed.processedAt, currentTime);
    });

    await t.test('commits one reservation and its slot update, scoped to the tenant', async () => {
      await adapter.createSlot('salon-a', 'slot');
      assert.equal(await adapter.getSlot('salon-b', 'slot'), undefined);
      await adapter.createSlot('salon-b', 'slot');
      const attempts = await Promise.all(
        ['r1', 'r2'].map((id) => adapter.claimOpenSlot('salon-a', 'slot', id)),
      );
      const winner = attempts.find(({ status }) => status === 'reserved');
      assert.ok(winner);
      assert.equal(attempts.filter(({ status }) => status === 'already_taken').length, 1);
      assert.deepEqual(await adapter.getSlot('salon-a', 'slot'), { status: 'reserved' });
      assert.deepEqual(await adapter.getReservation('salon-a', winner.reservationId), { slotId: 'slot' });
      const loser = winner.reservationId === 'r1' ? 'r2' : 'r1';
      assert.equal(await adapter.getReservation('salon-a', loser), undefined);
      assert.deepEqual(await adapter.claimOpenSlot('salon-a', 'slot', 'r3'), { status: 'already_taken' });
      assert.deepEqual(await adapter.getSlot('salon-b', 'slot'), { status: 'open' });
      assert.equal(await adapter.getReservation('salon-b', winner.reservationId), undefined);
      assert.equal((await adapter.claimOpenSlot('salon-b', 'slot', winner.reservationId)).status, 'reserved');

      await adapter.createSlot('salon-a', 'second-slot');
      await assert.rejects(
        adapter.claimOpenSlot('salon-a', 'second-slot', winner.reservationId),
        /already exists/,
      );
      assert.deepEqual(await adapter.getSlot('salon-a', 'second-slot'), { status: 'open' });
      assert.deepEqual(await adapter.getReservation('salon-a', winner.reservationId), { slotId: 'slot' });
      assert.deepEqual(await adapter.claimOpenSlot('salon-a', 'missing-slot', 'r4'), { status: 'not_found' });
      assert.equal(await adapter.getReservation('salon-a', 'r4'), undefined);
    });

    await t.test('implements tenant scoped admin mutations, JST summaries and blocked slot isolation', async () => {
      const tenant = 'admin-store';
      const startAt = new Date('2026-01-02T00:00:00Z');
      assert.deepEqual(await adapter.createMenuIfAbsent(tenant, 'menu-cut', {
        name: 'Cut', durationMinutes: 30, active: true,
      }), { status: 'created' });
      assert.deepEqual(await adapter.createMenuIfAbsent(tenant, 'menu-cut', {
        name: 'Replacement', durationMinutes: 60,
      }), { status: 'exists' });
      assert.deepEqual(await adapter.getMenu(tenant, 'menu-cut'), {
        name: 'Cut', durationMinutes: 30, active: true,
      });
      assert.deepEqual(await adapter.setMenuActive(tenant, 'menu-cut', false), {
        status: 'updated', menu: { name: 'Cut', durationMinutes: 30, active: false },
      });
      assert.deepEqual(await adapter.setMenuActive(tenant, 'missing', true), { status: 'not_found' });
      assert.equal(await adapter.getMenu('other-store', 'menu-cut'), undefined);

      for (const [id, at] of [
        ['late', new Date(+startAt + 3_600_000)], ['early', startAt], ['same-time-b', startAt],
      ]) assert.deepEqual(await adapter.createSlotIfAbsent(tenant, id, { startAt: at, durationMinutes: 30 }), { status: 'created' });
      await adapter.claimOpenSlot(tenant, 'late', 'admin-reservation', 'admin-user', 'menu-cut');
      assert.deepEqual(await adapter.createSlotIfAbsent(tenant, 'late', { startAt, durationMinutes: 90 }), { status: 'exists' });
      assert.equal((await adapter.getSlot(tenant, 'late')).status, 'reserved');
      assert.deepEqual(await adapter.setSlotBlocked(tenant, 'early', true), { status: 'updated' });
      assert.deepEqual(await adapter.setSlotBlocked(tenant, 'early', true), { status: 'unchanged' });
      assert.deepEqual(await adapter.setSlotBlocked(tenant, 'early', false), { status: 'updated' });
      assert.deepEqual(await adapter.setSlotBlocked(tenant, 'missing', true), { status: 'not_found' });
      assert.deepEqual(await adapter.setSlotBlocked(tenant, 'late', true), { status: 'reserved' });
      await adapter.createSlot(tenant, 'default-slot', {
        startAt: new Date(+startAt + 4 * 3_600_000), durationMinutes: 30,
      });
      await adapter.claimOpenSlot(tenant, 'default-slot', 'default-reservation', 'default-user', '_default_30m');
      await adapter.createWaitlist(tenant, 'daily-wait', { targetDate: '2026-01-02', status: 'waiting' });
      const summary = await adapter.getDailyScheduleSummary(tenant, '2026-01-02');
      assert.deepEqual(summary.slots.map(({ id }) => id), ['early', 'same-time-b', 'late', 'default-slot']);
      assert.equal(summary.reservations[0].id, 'admin-reservation');
      assert.equal(summary.reservations[0].startAt.getTime(), +startAt + 3_600_000);
      assert.equal(summary.reservations[0].menuName, 'Cut');
      assert.equal(summary.reservations[1].menuName, '通常予約（30分）');
      assert.equal(summary.waitingCount, 1);
      assert.deepEqual(await adapter.listSlotsByDate('other-store', '2026-01-02'), []);

      await adapter.createMenu(tenant, 'booking-menu', { name: 'Booking', durationMinutes: 30 });
      await adapter.createSlot(tenant, 'blocked-book', { startAt: new Date(+startAt + 2 * 3_600_000), durationMinutes: 30 });
      await adapter.setSlotBlocked(tenant, 'blocked-book', true);
      assert.ok(!(await adapter.listOpenSlots(tenant, {
        after: currentTime, targetDate: '2026-01-02', limit: 10,
      })).some(({ id }) => id === 'blocked-book'));
      assert.equal((await adapter.bookOpenSlot(tenant, {
        reservationId: 'blocked-booking', userId: 'book-user', slotId: 'blocked-book', menuId: 'booking-menu',
      })).status, 'already_taken');
      assert.equal((await adapter.claimRefillSlot(tenant, {
        slotId: 'blocked-book', reservationId: 'blocked-refill', userId: 'refill-user', menuId: 'booking-menu',
      })).status, 'already_taken');
      await adapter.createSlot(tenant, 'reschedule-origin', {
        startAt: new Date(+startAt + 5 * 3_600_000), durationMinutes: 30,
      });
      await adapter.claimOpenSlot(tenant, 'reschedule-origin', 'blocked-reschedule', 'reschedule-user');
      assert.equal((await adapter.rescheduleReservation(tenant, {
        reservationId: 'blocked-reschedule', userId: 'reschedule-user', newSlotId: 'blocked-book',
      })).status, 'already_taken');
      assert.equal(await adapter.getReservation(tenant, 'blocked-booking'), undefined);
      assert.equal(await adapter.getReservation(tenant, 'blocked-refill'), undefined);
    });

    await t.test('queries tenant schedules and commits only one concurrent reschedule', async () => {
      const tenant = 'schedule';
      const first = new Date('2026-01-02T08:00:00Z');
      const next = new Date('2026-01-02T09:00:00Z');
      const later = new Date('2026-01-02T10:00:00Z');
      for (const [id, startAt] of [['old-a', first], ['old-b', first], ['later', later], ['next', next]]) {
        await adapter.createSlot(tenant, id, { startAt, label: id });
      }
      await adapter.createSlot(tenant, 'undated');
      await adapter.claimOpenSlot(tenant, 'old-a', 'r-a', 'u-a');
      await adapter.claimOpenSlot(tenant, 'old-b', 'r-b', 'u-b');
      assert.equal((await adapter.findActiveReservationByUser(tenant, 'u-a')).id, 'r-a');
      assert.deepEqual((await adapter.listOpenSlots(tenant, { after: next, limit: 3 })).map(({ id }) => id), ['later']);
      assert.deepEqual(await adapter.listOpenSlots(tenant, { after: first, limit: 1 }), [
        { id: 'next', startAt: next, label: 'next', status: 'open' },
      ]);
      const owners = ['a', 'b'].map((id) => ({ reservationId: 'r-' + id, userId: 'u-' + id }));
      const results = await Promise.all(owners.map((owner) =>
        adapter.rescheduleReservation(tenant, { ...owner, newSlotId: 'next' }),
      ));
      assert.deepEqual(results.map(({ status }) => status).sort(), ['already_taken', 'rescheduled']);
      const index = results.findIndex(({ status }) => status === 'rescheduled');
      const winner = owners[index];
      assert.equal((await adapter.getSlot(tenant, index === 0 ? 'old-a' : 'old-b')).status, 'open');
      assert.equal((await adapter.getSlot(tenant, index === 0 ? 'old-b' : 'old-a')).status, 'reserved');
      assert.equal((await adapter.getReservation(tenant, winner.reservationId)).slotId, 'next');
      assert.equal((await adapter.cancelReservation('other', winner)).status, 'not_found');
      assert.equal((await adapter.cancelReservation(tenant, { ...winner, userId: 'wrong' })).status, 'not_found');
      assert.deepEqual(await adapter.cancelReservation(tenant, winner), { status: 'cancelled', slotId: 'next' });
      assert.equal((await adapter.cancelReservation(tenant, winner)).status, 'already_cancelled');
      assert.deepEqual(await adapter.getSlot(tenant, 'next'), { status: 'open', startAt: next, label: 'next' });
      assert.equal(await adapter.findActiveReservationByUser(tenant, winner.userId), undefined);
    });

    await t.test('isolates legacy waitlists with the same ID and uses tenant paths', async () => {
      await adapter.createWaitlist('salon-a', 'wait', 'slot');
      assert.equal(await adapter.getWaitlist('salon-b', 'wait'), undefined);
      await adapter.createWaitlist('salon-b', 'wait', 'another-slot');
      assert.deepEqual(await adapter.getWaitlist('salon-a', 'wait'), { slotId: 'slot' });
      assert.deepEqual(await adapter.getWaitlist('salon-b', 'wait'), { slotId: 'another-slot' });

      if (storage === 'Firestore SDK mock') {
        for (const path of firestore.paths) {
          assert.match(path, /^tenants\/(?:salon-[ab]|schedule|other|other-store|admin-store)\/(webhookEvents|reservations|slots|waitlists|menus|bookingGuards)\/[^/]+$/);
        }
        for (const collection of ['webhookEvents', 'reservations', 'slots', 'waitlists']) {
          assert.ok([...firestore.paths].some((path) => path.startsWith(`tenants/salon-a/${collection}/`)));
        }
      }
    });

    await t.test('validates menus and slot durations and isolates menu documents by tenant', async () => {
      const cut = { name: 'Cut', durationMinutes: 30, active: false };
      const color = { name: 'Cut and color', durationMinutes: 60 };
      await adapter.createMenu('salon-a', 'cut', cut);
      await adapter.createMenu('salon-a', 'color', color);
      await adapter.createMenu('salon-b', 'cut', color);
      assert.deepEqual(await adapter.getMenu('salon-a', 'cut'), cut);
      assert.deepEqual(await adapter.getMenu('salon-b', 'cut'), color);
      assert.equal(await adapter.getMenu('salon-b', 'color'), undefined);
      assert.deepEqual(await adapter.listMenus('salon-a'), [{ ...color, id: 'color' }, { ...cut, id: 'cut' }]);
      assert.deepEqual(await adapter.listMenus('salon-b'), [{ ...color, id: 'cut' }]);
      for (const durationMinutes of [0, -1, 1.5, NaN, Infinity, '30', null]) {
        await assert.rejects(adapter.createMenu('salon-a', 'invalid', { ...cut, durationMinutes }), /positive integer/);
        await assert.rejects(adapter.createSlot('salon-a', 'invalid', { durationMinutes }), /positive integer/);
      }
      for (const name of ['', '  ']) {
        await assert.rejects(adapter.createMenu('salon-a', 'invalid', { ...cut, name }), /name/);
      }
      assert.equal(await adapter.getMenu('salon-a', 'invalid'), undefined);
      assert.equal(await adapter.getSlot('salon-a', 'invalid'), undefined);
    });

    await t.test('matches dated and slot waitlists by tenant, status, menu, user and registration time', async () => {
      const tenant = 'salon-a';
      const date = '2026-01-02';
      const earlier = { slotId: 'free', userId: 'short-user', menuId: 'cut', createdAt: registeredAt };
      const later = { targetDate: date, userId: 'long-user', menuId: 'color' };
      await adapter.createWaitlist(tenant, 'long', later);
      await adapter.createWaitlist(tenant, 'short', earlier);
      await adapter.createWaitlist(tenant, 'both', { ...later, slotId: 'free', createdAt: new Date(+currentTime + 1) });
      await adapter.createWaitlist(tenant, 'other-date', { ...later, targetDate: '2026-01-03' });
      await adapter.createWaitlist(tenant, 'unknown-menu', { ...earlier, menuId: 'unknown' });
      await adapter.createMenu('salon-b', 'unknown', { name: 'Other menu', durationMinutes: 30 });
      await adapter.createWaitlist(tenant, 'no-menu', { ...earlier, menuId: undefined });
      for (const status of ['converted', 'cancelled']) {
        await adapter.createWaitlist(tenant, status, { ...earlier, status });
      }
      await adapter.createWaitlist(tenant, 'legacy-free', 'free');
      await adapter.createWaitlist('salon-b', 'other-tenant', { ...earlier });
      await assert.rejects(adapter.createWaitlist(tenant, 'invalid', {}), /slotId or targetDate/);
      await assert.rejects(adapter.createWaitlist(tenant, 'invalid', { targetDate: '2026-02-30' }), /targetDate/);
      assert.deepEqual(await adapter.getWaitlist(tenant, 'long'), { ...later, status: 'waiting', createdAt: currentTime });

      const ids = async (options) => (await adapter.listMatchingWaitlists(tenant, {
        slotId: 'free', targetDate: date, slotDurationMinutes: 60, ...options,
      })).map(({ id }) => id);
      assert.deepEqual(await ids({ slotDurationMinutes: 30 }), ['short']);
      assert.deepEqual(await ids({}), ['short', 'long', 'both']);
      assert.deepEqual(await ids({ excludeUserId: 'short-user', limit: 1 }), ['long']);
      assert.deepEqual(await ids({ limit: 0 }), []);
    });

    await t.test('checks menu duration in the reschedule transaction without changing a rejected booking', async () => {
      const tenant = 'salon-a';
      const startAt = new Date('2026-01-02T08:00:00Z');
      const owner = { reservationId: 'with-menu', userId: 'menu-user' };
      await adapter.createSlot(tenant, 'original-menu', { startAt, durationMinutes: 60 });
      await adapter.claimOpenSlot(tenant, 'original-menu', owner.reservationId, owner.userId, 'color');
      assert.deepEqual((await adapter.findActiveReservationByUser(tenant, owner.userId)).menu,
        { name: 'Cut and color', durationMinutes: 60 });
      for (const [id, durationMinutes] of [['short-menu', 30], ['legacy-menu', undefined], ['fit-menu', 60]]) {
        await adapter.createSlot(tenant, id, { startAt, durationMinutes });
      }
      assert.deepEqual((await adapter.listOpenSlots(tenant, {
        after: currentTime, limit: 3, minDurationMinutes: 60,
      })).map(({ id }) => id), ['fit-menu']);
      for (const newSlotId of ['short-menu', 'legacy-menu']) {
        assert.deepEqual(await adapter.rescheduleReservation(tenant, { ...owner, newSlotId }),
          { status: 'duration_too_short' });
        assert.equal((await adapter.getSlot(tenant, newSlotId)).status, 'open');
        assert.equal((await adapter.getSlot(tenant, 'original-menu')).status, 'reserved');
        assert.equal((await adapter.getReservation(tenant, owner.reservationId)).slotId, 'original-menu');
      }
      assert.equal((await adapter.rescheduleReservation(tenant, { ...owner, newSlotId: 'fit-menu' })).status,
        'rescheduled');
      assert.equal((await adapter.getReservation(tenant, owner.reservationId)).menuId, 'color');
    });

    await t.test('supports default 30m virtual menu, undefined slot fallback, migration compatibility and tenant isolation', async () => {
      assert.equal(DEFAULT_MENU_ID, '_default_30m');
      assert.equal(isScheduleDocumentId(DEFAULT_MENU_ID), true);
      assert.equal(DEFAULT_SLOT_DURATION_MINUTES, 30);
      assert.equal(DEFAULT_MENU_NAME, '通常予約（30分）');
      assert.deepEqual(DEFAULT_MENU, { name: '通常予約（30分）', durationMinutes: 30 });
      assert.equal(effectiveSlotDuration(undefined), undefined);
      assert.equal(effectiveSlotDuration({}), 30);
      assert.equal(effectiveSlotDuration({ durationMinutes: 45 }), 45);
      for (const invalid of [0, -1, 1.5, NaN, Infinity, '30', null]) {
        assert.equal(effectiveSlotDuration({ durationMinutes: invalid }), undefined);
      }

      const freshFirestore = mockFirestore();
      const isolated = storage === 'in-memory'
        ? createInMemoryFirestoreAdapter(() => registeredAt)
        : createFirestoreAdapter(freshFirestore, () => registeredAt);
      const tenantA = 'default-a';
      const tenantB = 'default-b';
      const startAt = new Date('2026-01-02T01:00:00Z');
      const targetDate = '2026-01-02';

      await assert.rejects(
        isolated.createMenu(tenantA, DEFAULT_MENU_ID, { name: 'Fake', durationMinutes: 30 }),
        (error) => error instanceof TypeError,
      );
      await assert.rejects(
        isolated.createMenuIfAbsent(tenantA, DEFAULT_MENU_ID, { name: 'Fake', durationMinutes: 30 }),
        (error) => error instanceof TypeError,
      );
      assert.deepEqual(await isolated.getMenu(tenantA, DEFAULT_MENU_ID), DEFAULT_MENU);
      await assert.rejects(isolated.getMenu('INVALID', DEFAULT_MENU_ID), /Invalid tenantId/);

      for (const [id, durationMinutes] of [
        ['undef-slot', undefined],
        ['undef-reschedule', undefined],
        ['undef-refill', undefined],
        ['slot-29', 29],
        ['slot-30', 30],
        ['slot-60', 60],
        ['blocked-undef', undefined],
      ]) {
        await isolated.createSlot(tenantA, id, { startAt, durationMinutes });
      }
      await isolated.setSlotBlocked(tenantA, 'blocked-undef', true);
      await isolated.createSlot(tenantB, 'b-undef', { startAt });

      assert.deepEqual((await isolated.listOpenSlots(tenantA, {
        after: registeredAt, targetDate, limit: 10, minDurationMinutes: 30,
      })).map(({ id }) => id), ['slot-30', 'slot-60', 'undef-refill', 'undef-reschedule', 'undef-slot']);
      assert.deepEqual((await isolated.listOpenSlots(tenantA, {
        after: registeredAt, targetDate, limit: 10, minDurationMinutes: 31,
      })).map(({ id }) => id), ['slot-60']);

      assert.equal((await isolated.bookOpenSlot(tenantA, {
        reservationId: 'short-default', userId: 'u-short', slotId: 'slot-29', menuId: DEFAULT_MENU_ID,
      })).status, 'duration_too_short');
      assert.equal((await isolated.bookOpenSlot(tenantA, {
        reservationId: 'blocked-default', userId: 'u-blocked', slotId: 'blocked-undef', menuId: DEFAULT_MENU_ID,
      })).status, 'already_taken');
      assert.deepEqual(await isolated.bookOpenSlot(tenantA, {
        reservationId: 'default-booking', userId: 'u-default', slotId: 'undef-slot', menuId: DEFAULT_MENU_ID,
      }), { status: 'reserved', startAt });
      assert.deepEqual(await isolated.registerWaitlist(tenantA, {
        waitlistId: 'default-wait', targetDate, userId: 'u-wait', menuId: DEFAULT_MENU_ID,
      }), { status: 'registered' });

      // Adding even an inactive formal menu ends default 30m mode for new operations in tenantA only.
      await isolated.createMenu(tenantA, 'menu-inactive', { name: '休止メニュー', durationMinutes: 30, active: false });
      assert.equal((await isolated.bookOpenSlot(tenantA, {
        reservationId: 'after-inactive', userId: 'u-new', slotId: 'slot-30', menuId: DEFAULT_MENU_ID,
      })).status, 'not_found');
      assert.equal((await isolated.registerWaitlist(tenantA, {
        waitlistId: 'wait-after-inactive', targetDate, userId: 'u-new', menuId: DEFAULT_MENU_ID,
      })).status, 'not_found');

      // Tenant B still has 0 menus and continues working in default 30m mode.
      assert.deepEqual(await isolated.bookOpenSlot(tenantB, {
        reservationId: 'b-booking', userId: 'u-b', slotId: 'b-undef', menuId: DEFAULT_MENU_ID,
      }), { status: 'reserved', startAt });
      assert.deepEqual(await isolated.registerWaitlist(tenantB, {
        waitlistId: 'b-wait', targetDate, userId: 'u-b2', menuId: DEFAULT_MENU_ID,
      }), { status: 'registered' });

      // Add active formal menus to tenantA (30m and 31m) to test 31m+ rejection on undefined slots
      // and migration compatibility of existing _default_30m records.
      await isolated.createMenu(tenantA, 'cut-30', { name: 'カット', durationMinutes: 30 });
      await isolated.createMenu(tenantA, 'color-31', { name: 'カラー31', durationMinutes: 31 });
      assert.equal((await isolated.bookOpenSlot(tenantA, {
        reservationId: 'after-active', userId: 'u-new2', slotId: 'slot-30', menuId: DEFAULT_MENU_ID,
      })).status, 'not_found');
      assert.equal((await isolated.registerWaitlist(tenantA, {
        waitlistId: 'wait-after-active', targetDate, userId: 'u-new2', menuId: DEFAULT_MENU_ID,
      })).status, 'not_found');
      assert.equal((await isolated.bookOpenSlot(tenantA, {
        reservationId: 'formal-31-on-undef', userId: 'u-31', slotId: 'undef-reschedule', menuId: 'color-31',
      })).status, 'duration_too_short');
      assert.equal((await isolated.claimRefillSlot(tenantA, {
        slotId: 'undef-refill', reservationId: 'refill-31-on-undef', userId: 'u-31', menuId: 'color-31',
      })).status, 'duration_too_short');

      // Existing _default_30m reservation resolves DEFAULT_MENU and reschedules onto undefined/30m+ slots.
      const existingReservation = await isolated.findActiveReservationByUser(tenantA, 'u-default');
      assert.deepEqual(existingReservation.menu, DEFAULT_MENU);
      assert.equal((await isolated.rescheduleReservation(tenantA, {
        reservationId: 'default-booking', userId: 'u-default', newSlotId: 'slot-29',
      })).status, 'duration_too_short');
      assert.equal((await isolated.rescheduleReservation(tenantA, {
        reservationId: 'default-booking', userId: 'u-default', newSlotId: 'blocked-undef',
      })).status, 'already_taken');
      assert.equal((await isolated.rescheduleReservation(tenantA, {
        reservationId: 'default-booking', userId: 'u-default', newSlotId: 'undef-reschedule',
      })).status, 'rescheduled');
      const summary = await isolated.getDailyScheduleSummary(tenantA, targetDate);
      assert.equal(summary.reservations.find(({ id }) => id === 'default-booking').menuName, DEFAULT_MENU_NAME);

      // Existing _default_30m waitlist still matches >=30m and claims an undefined-duration slot.
      assert.deepEqual((await isolated.listMatchingWaitlists(tenantA, {
        slotId: 'undef-refill', targetDate, slotDurationMinutes: 29,
      })).map(({ id }) => id), []);
      assert.deepEqual((await isolated.listMatchingWaitlists(tenantA, {
        slotId: 'undef-refill', targetDate, slotDurationMinutes: 30,
      })).map(({ id }) => id), ['default-wait']);
      assert.deepEqual(await isolated.claimRefillSlot(tenantA, {
        slotId: 'undef-refill', reservationId: 'default-refill-claim', userId: 'u-wait', menuId: DEFAULT_MENU_ID,
      }), { status: 'reserved', startAt });
      assert.equal((await isolated.getWaitlist(tenantA, 'default-wait')).status, 'converted');

      // Corrupted invalid numeric durationMinutes in stored slot documents are safely excluded.
      if (storage === 'Firestore SDK mock') {
        for (const [id, badDuration] of [['bad-zero', 0], ['bad-neg', -15], ['bad-float', 30.5], ['bad-nan', NaN]]) {
          await freshFirestore.doc(`tenants/${tenantA}/slots/${id}`).create({
            status: 'open', startAt, durationMinutes: badDuration,
          });
          assert.ok(!(await isolated.listOpenSlots(tenantA, {
            after: registeredAt, targetDate, limit: 20, minDurationMinutes: 30,
          })).some((slot) => slot.id === id));
          assert.equal((await isolated.bookOpenSlot(tenantA, {
            reservationId: 'book-' + id, userId: 'u-bad', slotId: id, menuId: 'cut-30',
          })).status, 'duration_too_short');
          assert.equal((await isolated.rescheduleReservation(tenantA, {
            reservationId: 'default-booking', userId: 'u-default', newSlotId: id,
          })).status, 'duration_too_short');
          assert.equal((await isolated.claimRefillSlot(tenantA, {
            slotId: id, reservationId: 'claim-' + id, userId: 'u-bad', menuId: 'cut-30',
          })).status, 'duration_too_short');
        }
      }
    });

    await t.test('manages tenant-isolated waitlistProfiles with menu or free-text switching', async () => {
      const freshFirestore = mockFirestore();
      let clock = new Date('2026-02-01T01:00:00Z');
      const isolated = storage === 'in-memory'
        ? createInMemoryFirestoreAdapter(() => clock)
        : createFirestoreAdapter(freshFirestore, () => clock);

      assert.equal(await isolated.getWaitlistProfile('salon-a', 'user-1'), undefined);
      const saved = await isolated.upsertWaitlistProfile('salon-a', 'user-1', {
        customerName: '  Yamada Hanako  ',
        visitType: 'new',
        menuId: 'cut',
      });
      assert.deepEqual(saved, {
        customerName: 'Yamada Hanako',
        visitType: 'new',
        menuId: 'cut',
        updatedAt: clock,
      });
      assert.deepEqual(await isolated.getWaitlistProfile('salon-a', 'user-1'), saved);
      assert.equal(await isolated.getWaitlistProfile('salon-b', 'user-1'), undefined);

      // Overwriting switches cleanly from menuId to freeTextMenu without leaving stale keys.
      clock = new Date('2026-02-01T02:00:00Z');
      const switched = await isolated.upsertWaitlistProfile('salon-a', 'user-1', {
        customerName: 'Yamada Hanako',
        visitType: 'returning',
        freeTextMenu: '  カットとカラー相談  ',
      });
      assert.deepEqual(switched, {
        customerName: 'Yamada Hanako',
        visitType: 'returning',
        freeTextMenu: 'カットとカラー相談',
        updatedAt: clock,
      });
      const reloaded = await isolated.getWaitlistProfile('salon-a', 'user-1');
      assert.deepEqual(reloaded, switched);
      assert.equal(Object.hasOwn(reloaded, 'menuId'), false);

      // Rejects invalid inputs without mutating stored profile.
      for (const bad of [
        { customerName: '   ', visitType: 'new', freeTextMenu: 'Cut' },
        { customerName: 'A', visitType: 'vip', freeTextMenu: 'Cut' },
        { customerName: 'A', visitType: 'new' },
        { customerName: 'A', visitType: 'new', menuId: 'cut', freeTextMenu: 'Cut' },
        { customerName: 'A', visitType: 'new', freeTextMenu: '  ' },
        { customerName: 'A', visitType: 'new', menuId: 'bad/id' },
      ]) {
        await assert.rejects(isolated.upsertWaitlistProfile('salon-a', 'user-1', bad), TypeError);
      }
      assert.deepEqual(await isolated.getWaitlistProfile('salon-a', 'user-1'), switched);

      assert.equal(await isolated.deleteWaitlistProfile('salon-b', 'user-1'), false);
      assert.equal(await isolated.deleteWaitlistProfile('salon-a', 'user-1'), true);
      assert.equal(await isolated.deleteWaitlistProfile('salon-a', 'user-1'), false);
      assert.equal(await isolated.getWaitlistProfile('salon-a', 'user-1'), undefined);

      if (storage === 'Firestore SDK mock') {
        assert.ok(freshFirestore.paths.has('tenants/salon-a/waitlistProfiles/user-1'));
      }
    });

    await t.test('matches free-text waitlists without duration filter and supports next-batch extraction', async () => {
      const freshFirestore = mockFirestore();
      const baseTime = new Date('2026-02-01T01:00:00Z');
      const isolated = storage === 'in-memory'
        ? createInMemoryFirestoreAdapter(() => baseTime)
        : createFirestoreAdapter(freshFirestore, () => baseTime);
      const tenant = 'salon-a';
      const targetDate = '2026-02-02';
      await isolated.createMenu(tenant, 'cut-30', { name: 'カット', durationMinutes: 30 });
      await isolated.createMenu(tenant, 'color-60', { name: 'カラー', durationMinutes: 60 });

      // Register free-text waitlists (deduplicated concurrently) and menu-based waitlists.
      const freeRegs = await Promise.all([
        isolated.registerWaitlist(tenant, {
          waitlistId: 'free-1a', targetDate, userId: 'u-free-1', freeTextMenu: '  前髪カット  ',
        }),
        isolated.registerWaitlist(tenant, {
          waitlistId: 'free-1b', targetDate, userId: 'u-free-1', freeTextMenu: '前髪カット',
        }),
      ]);
      assert.deepEqual(freeRegs.map(({ status }) => status).sort(), ['already_waiting', 'registered']);
      assert.equal((await isolated.registerWaitlist(tenant, {
        waitlistId: 'free-empty', targetDate, userId: 'u-free-empty', freeTextMenu: '   ',
      })).status, 'not_found');

      await isolated.createWaitlist(tenant, 'w-free-early', {
        targetDate, userId: 'u-free-early', freeTextMenu: '縮毛矯正相談',
        createdAt: new Date(+baseTime - 3_000),
      });
      await isolated.createWaitlist(tenant, 'w-cut-30', {
        targetDate, userId: 'u-cut', menuId: 'cut-30',
        createdAt: new Date(+baseTime - 2_000),
      });
      await isolated.createWaitlist(tenant, 'w-color-60', {
        targetDate, userId: 'u-color', menuId: 'color-60',
        createdAt: new Date(+baseTime - 1_000),
      });
      await isolated.createWaitlist(tenant, 'w-other-date', {
        targetDate: '2026-02-03', userId: 'u-other-date', freeTextMenu: '別日希望',
        createdAt: new Date(+baseTime - 4_000),
      });
      await isolated.createWaitlist('salon-b', 'w-other-tenant', {
        targetDate, userId: 'u-tenant-b', freeTextMenu: '別店舗',
        createdAt: new Date(+baseTime - 5_000),
      });

      // Even for a 15-minute slot, free-text waitlists bypass duration filtering and match by targetDate.
      const shortSlotMatches = await isolated.listMatchingWaitlists(tenant, {
        targetDate, slotDurationMinutes: 15,
      });
      assert.deepEqual(shortSlotMatches.map(({ userId }) => userId), ['u-free-early', 'u-free-1']);

      // For a 30-minute slot, 30m menu + free-text match, while 60m menu is excluded.
      const batch1 = await isolated.listMatchingWaitlists(tenant, {
        slotId: 'slot-1', targetDate, slotDurationMinutes: 30, limit: 2,
      });
      assert.deepEqual(batch1.map(({ userId }) => userId), ['u-free-early', 'u-cut']);

      // Record batch 1 dispatch without cancelledReservationId, then extract unnotified batch 2.
      const d1 = await isolated.acquireRefillDispatch(tenant, 'dispatch-slot-1-b1', {
        slotId: 'slot-1',
        batchNumber: 1,
        recipients: batch1.map((w) => ({ userId: w.userId, menuId: w.menuId ?? '', menuName: w.freeTextMenu ?? 'カット' })),
      });
      assert.notEqual(d1, 'busy');
      assert.notEqual(d1, 'complete');
      await isolated.updateRefillDispatch(tenant, 'dispatch-slot-1-b1', d1.leaseUntil, { userId: 'u-free-early', failed: false });
      await isolated.updateRefillDispatch(tenant, 'dispatch-slot-1-b1', d1.leaseUntil, { userId: 'u-cut', failed: true });
      await isolated.updateRefillDispatch(tenant, 'dispatch-slot-1-b1', d1.leaseUntil, { complete: true });

      const dispatches = await isolated.listRefillDispatchesBySlot(tenant, 'slot-1');
      assert.equal(dispatches.length, 1);
      assert.equal(dispatches[0].batchNumber, 1);
      const alreadyNotified = dispatches.flatMap((d) => [...d.notifiedUserIds, ...d.failedUserIds]);
      const batch2 = await isolated.listMatchingWaitlists(tenant, {
        slotId: 'slot-1', targetDate, slotDurationMinutes: 60, excludeUserIds: alreadyNotified, limit: 3,
      });
      assert.deepEqual(batch2.map(({ userId }) => userId), ['u-color', 'u-free-1']);

      // Customer waitlist listing and cancellation (tenant & owner isolated).
      const userWaitlists = await isolated.listWaitlistsByUser(tenant, 'u-free-early', { status: 'waiting' });
      assert.equal(userWaitlists.length, 1);
      assert.equal(userWaitlists[0].freeTextMenu, '縮毛矯正相談');
      assert.deepEqual(await isolated.cancelWaitlist('salon-b', { waitlistId: 'w-free-early', userId: 'u-free-early' }), { status: 'not_found' });
      assert.deepEqual(await isolated.cancelWaitlist(tenant, { waitlistId: 'w-free-early', userId: 'wrong-user' }), { status: 'not_found' });
      assert.deepEqual(await isolated.cancelWaitlist(tenant, { waitlistId: 'w-free-early', userId: 'u-free-early' }), { status: 'cancelled' });
      assert.deepEqual(await isolated.cancelWaitlist(tenant, { waitlistId: 'w-free-early', userId: 'u-free-early' }), { status: 'already_cancelled' });
      assert.deepEqual(await isolated.listWaitlistsByUser(tenant, 'u-free-early', { status: 'waiting' }), []);
      assert.equal((await isolated.listWaitlistsByUser(tenant, 'u-free-early')).length, 1);
    });

    await t.test('handles application FIFO queue, exclusive approval, timeout/reject auto-promotion, and slot closing', async () => {
      const freshFirestore = mockFirestore();
      let clock = new Date('2026-02-01T01:00:00Z');
      const isolated = storage === 'in-memory'
        ? createInMemoryFirestoreAdapter(() => clock)
        : createFirestoreAdapter(freshFirestore, () => clock);
      const tenant = 'salon-a';
      const slotStart = new Date('2026-02-02T01:00:00Z');
      await isolated.createSlot(tenant, 'slot-1', { startAt: slotStart, durationMinutes: 60 });
      await isolated.createWaitlist(tenant, 'w-u2', {
        targetDate: '2026-02-02', userId: 'u2', freeTextMenu: 'カット', createdAt: clock,
      });

      // Concurrent submissions serialize cleanly: exactly one starts as reviewing, the other as queued.
      const [sub1, sub2] = await Promise.all([
        isolated.submitApplication(tenant, {
          applicationId: 'app-1', slotId: 'slot-1', userId: 'u1',
          customerName: 'Applicant One', visitType: 'new', freeTextMenu: 'カット',
        }),
        isolated.submitApplication(tenant, {
          applicationId: 'app-2', slotId: 'slot-1', userId: 'u2',
          customerName: 'Applicant Two', visitType: 'returning', menuId: 'cut', menuName: 'カット',
        }),
      ]);
      assert.equal(sub1.status, 'submitted');
      assert.equal(sub2.status, 'submitted');
      assert.deepEqual([sub1.promotedToReview, sub2.promotedToReview].sort(), [false, true]);
      const first = sub1.promotedToReview ? sub1.application : sub2.application;
      const second = sub1.promotedToReview ? sub2.application : sub1.application;
      assert.equal(first.status, 'reviewing');
      assert.equal(first.queueOrder, 1);
      assert.deepEqual(first.reviewDeadlineAt, new Date(clock.getTime() + DEFAULT_APPLICATION_TIMEOUT_MINUTES * 60_000));
      assert.deepEqual(first.expiresAt, new Date(slotStart.getTime() + APPLICATION_TTL_DAYS * 86_400_000));
      assert.equal(second.status, 'queued');
      assert.equal(second.queueOrder, 2);

      // Submit a 3rd applicant; duplicate by same user returns already_applied.
      const sub3 = await isolated.submitApplication(tenant, {
        applicationId: 'app-3', slotId: 'slot-1', userId: 'u3',
        customerName: 'Applicant Three', visitType: 'new', freeTextMenu: 'カラー',
      });
      assert.equal(sub3.status, 'submitted');
      assert.equal(sub3.promotedToReview, false);
      assert.equal(sub3.application.queueOrder, 3);
      assert.equal((await isolated.submitApplication(tenant, {
        applicationId: 'app-3-dup', slotId: 'slot-1', userId: 'u3',
        customerName: 'Applicant Three', visitType: 'new', freeTextMenu: 'カラー',
      })).status, 'already_applied');
      assert.equal((await isolated.submitApplication('salon-b', {
        applicationId: 'app-1', slotId: 'slot-1', userId: 'u1',
        customerName: 'Other Tenant', visitType: 'new', freeTextMenu: 'カット',
      })).status, 'not_found');

      // Cannot approve queued applicant while another is reviewing.
      assert.deepEqual(await isolated.approveApplication(tenant, { slotId: 'slot-1', applicationId: second.id }), {
        status: 'not_reviewing', currentStatus: 'queued',
      });

      // Timeout before reviewDeadlineAt returns not_due without mutating state.
      clock = new Date(first.reviewDeadlineAt.getTime() - 1);
      assert.deepEqual(await isolated.timeoutApplication(tenant, { slotId: 'slot-1', applicationId: first.id }), {
        status: 'not_due', reviewDeadlineAt: first.reviewDeadlineAt,
      });

      // At deadline, timeoutApplication marks first timed_out and auto-promotes second with custom 45m timeout.
      clock = new Date(first.reviewDeadlineAt.getTime());
      const timedOut = await isolated.timeoutApplication(tenant, {
        slotId: 'slot-1', applicationId: first.id, reviewTimeoutMinutes: 45,
      });
      assert.equal(timedOut.status, 'timed_out');
      assert.equal(timedOut.exhausted, false);
      assert.equal(timedOut.nextApplication.id, second.id);
      assert.equal(timedOut.nextApplication.status, 'reviewing');
      assert.deepEqual(timedOut.nextApplication.reviewDeadlineAt, new Date(clock.getTime() + 45 * 60_000));
      assert.equal((await isolated.getSlot(tenant, 'slot-1')).reviewingApplicationId, second.id);
      // Repeated timeout call is idempotent.
      assert.deepEqual(await isolated.timeoutApplication(tenant, { slotId: 'slot-1', applicationId: first.id }), {
        status: 'already_decided', currentStatus: 'timed_out',
      });

      // Concurrent staff OK on second: exactly one wins approval, the other gets already_approved.
      clock = new Date(clock.getTime() + 60_000);
      const approvals = await Promise.all([
        isolated.approveApplication(tenant, { slotId: 'slot-1', applicationId: second.id }),
        isolated.approveApplication(tenant, { slotId: 'slot-1', applicationId: second.id }),
      ]);
      assert.deepEqual(approvals.map(({ status }) => status).sort(), ['already_approved', 'approved']);
      const won = approvals.find(({ status }) => status === 'approved');
      assert.equal(won.application.status, 'approved');
      assert.equal(won.slot.status, 'reserved');
      assert.equal(won.slot.approvedApplicationId, second.id);
      assert.equal(Object.hasOwn(won.slot, 'reviewingApplicationId'), false);
      // otherApplications includes both earlier timed_out first and newly closed app-3!
      assert.deepEqual(
        won.otherApplications.map((a) => [a.id, a.status]),
        [[first.id, 'timed_out'], ['app-3', 'closed']],
      );
      if (second.userId === 'u2') {
        assert.equal((await isolated.getWaitlist(tenant, 'w-u2')).status, 'converted');
      }
      assert.equal((await isolated.approveApplication(tenant, { slotId: 'slot-1', applicationId: first.id })).status, 'already_filled');
      assert.equal((await isolated.closeSlot(tenant, { slotId: 'slot-1', reason: 'auto_closed' })).status, 'already_reserved');
      assert.equal((await isolated.submitApplication(tenant, {
        applicationId: 'app-late', slotId: 'slot-1', userId: 'u4',
        customerName: 'Late', visitType: 'new', freeTextMenu: 'カット',
      })).status, 'slot_closed');

      // Queue exhaustion via rejectApplication + subsequent re-entry + closeSlot.
      await isolated.createSlot(tenant, 'slot-2', { startAt: slotStart, durationMinutes: 30 });
      await isolated.submitApplication(tenant, {
        applicationId: 's2-app-1', slotId: 'slot-2', userId: 'u10',
        customerName: 'Ten', visitType: 'new', freeTextMenu: 'カット',
      });
      const rejected = await isolated.rejectApplication(tenant, { slotId: 'slot-2', applicationId: 's2-app-1' });
      assert.equal(rejected.status, 'rejected');
      assert.equal(rejected.exhausted, true);
      assert.equal(rejected.nextApplication, undefined);
      assert.equal(Object.hasOwn(await isolated.getSlot(tenant, 'slot-2'), 'reviewingApplicationId'), false);

      // Next batch applicant arriving after exhaustion immediately becomes reviewing.
      const subAfterExhaust = await isolated.submitApplication(tenant, {
        applicationId: 's2-app-2', slotId: 'slot-2', userId: 'u11',
        customerName: 'Eleven', visitType: 'returning', freeTextMenu: 'カット',
      });
      assert.equal(subAfterExhaust.status, 'submitted');
      assert.equal(subAfterExhaust.promotedToReview, true);
      assert.equal(subAfterExhaust.application.status, 'reviewing');

      // closeSlot transitions slot to closed, closes active apps, returns all apps including prior rejected.
      const closed = await isolated.closeSlot(tenant, { slotId: 'slot-2', reason: 'staff_cancelled' });
      assert.equal(closed.status, 'closed');
      assert.equal(closed.slot.status, 'closed');
      assert.equal(closed.slot.closedReason, 'staff_cancelled');
      assert.deepEqual(
        closed.applications.map((a) => [a.id, a.status]),
        [['s2-app-1', 'rejected'], ['s2-app-2', 'closed']],
      );
      assert.deepEqual(await isolated.closeSlot(tenant, { slotId: 'slot-2', reason: 'auto_closed' }), {
        status: 'already_closed', closedReason: 'staff_cancelled',
      });
      assert.deepEqual(await isolated.setSlotBlocked(tenant, 'slot-2', false), { status: 'closed' });
      assert.equal((await isolated.listApplicationsBySlot(tenant, 'slot-2')).length, 2);
      assert.equal((await isolated.listApplicationsByUser(tenant, 'u11')).length, 1);
      assert.deepEqual(await isolated.listApplicationsBySlot('salon-b', 'slot-2'), []);
      assert.ok((await isolated.listSlotsByDate(tenant, '2026-02-02')).some((s) => s.id === 'slot-2' && s.status === 'closed'));

      // Lead time check rejects applications within 60 minutes of startAt.
      await isolated.createSlot(tenant, 'slot-soon', { startAt: new Date(clock.getTime() + 59 * 60_000), durationMinutes: 30 });
      assert.equal((await isolated.submitApplication(tenant, {
        applicationId: 'soon-app', slotId: 'slot-soon', userId: 'u20',
        customerName: 'Soon', visitType: 'new', freeTextMenu: 'カット',
      })).status, 'too_close');

      if (storage === 'Firestore SDK mock') {
        assert.ok(freshFirestore.paths.has('tenants/salon-a/applications/app-1'));
      }
    });

    await t.test('stores, expires, overwrites, clears and isolates conversationStates with TTL', async () => {
      const freshFirestore = mockFirestore();
      let clock = new Date('2026-02-01T01:00:00Z');
      const isolated = storage === 'in-memory'
        ? createInMemoryFirestoreAdapter(() => clock)
        : createFirestoreAdapter(freshFirestore, () => clock);

      assert.equal(await isolated.getConversationState('salon-a', 'user-1'), undefined);
      const state = await isolated.setConversationState('salon-a', 'user-1', {
        flow: 'waitlist_register',
        step: 'ask_name',
        data: { customerName: 'Taro', visitType: 'new' },
      });
      assert.deepEqual(state, {
        flow: 'waitlist_register',
        step: 'ask_name',
        data: { customerName: 'Taro', visitType: 'new' },
        updatedAt: clock,
        expiresAt: new Date(clock.getTime() + CONVERSATION_STATE_TTL_MS),
      });
      assert.deepEqual(await isolated.getConversationState('salon-a', 'user-1'), state);
      assert.equal(await isolated.getConversationState('salon-b', 'user-1'), undefined);

      // Overwriting replaces flow and data cleanly without retaining stale fields.
      const nextState = await isolated.setConversationState('salon-a', 'user-1', {
        flow: 'staff_slot_register',
        step: 'select_duration',
        data: { slotDatetime: '2026-02-02T14:00', durationMinutes: 60 },
        ttlMs: 10_000,
      });
      assert.deepEqual(await isolated.getConversationState('salon-a', 'user-1'), nextState);
      assert.equal(Object.hasOwn((await isolated.getConversationState('salon-a', 'user-1')).data, 'customerName'), false);

      // Expired conversation state is treated as absent even before Firestore TTL sweeper runs.
      clock = new Date(nextState.expiresAt.getTime() - 1);
      assert.ok(await isolated.getConversationState('salon-a', 'user-1'));
      clock = new Date(nextState.expiresAt.getTime());
      assert.equal(await isolated.getConversationState('salon-a', 'user-1'), undefined);

      // Clearing state is idempotent and tenant-isolated.
      await isolated.setConversationState('salon-a', 'user-1', {
        flow: 'waitlist_profile_edit', step: 'edit_menu',
      });
      await isolated.setConversationState('salon-b', 'user-1', {
        flow: 'waitlist_register', step: 'ask_date',
      });
      await isolated.clearConversationState('salon-a', 'user-1');
      await isolated.clearConversationState('salon-a', 'user-1');
      assert.equal(await isolated.getConversationState('salon-a', 'user-1'), undefined);
      assert.equal((await isolated.getConversationState('salon-b', 'user-1')).step, 'ask_date');

      // Rejects invalid flow, step, ttlMs, and data fields.
      await assert.rejects(isolated.setConversationState('salon-a', 'user-1', { flow: 'unknown', step: 's' }), TypeError);
      await assert.rejects(isolated.setConversationState('salon-a', 'user-1', { flow: 'waitlist_register', step: '  ' }), TypeError);
      await assert.rejects(isolated.setConversationState('salon-a', 'user-1', { flow: 'waitlist_register', step: 's', ttlMs: 0 }), TypeError);
      await assert.rejects(isolated.setConversationState('salon-a', 'user-1', {
        flow: 'waitlist_register', step: 's', data: { targetDate: '2026-02-30' },
      }), TypeError);

      if (storage === 'Firestore SDK mock') {
        assert.ok(freshFirestore.paths.has('tenants/salon-a/conversationStates/user-1'));
      }
    });
  });
}
