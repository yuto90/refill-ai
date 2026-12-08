import assert from 'node:assert/strict';
import test from 'node:test';
import { FieldValue, Timestamp } from '@google-cloud/firestore';
import {
  createFirestoreAdapter,
  createInMemoryFirestoreAdapter,
} from '../dist/data/firestore-adapter.js';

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
  });
}
