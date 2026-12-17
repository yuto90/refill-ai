import assert from 'node:assert/strict';
import test from 'node:test';
import { FieldValue, Timestamp } from '@google-cloud/firestore';
import {
  createFirestoreAdapter,
  createInMemoryFirestoreAdapter,
} from '../dist/data/firestore-adapter.js';
import {
  APPLICATION_TTL_DAYS,
  DEFAULT_APPLICATION_TIMEOUT_MINUTES,
  DEFAULT_SLOT_DURATION_MINUTES,
  effectiveSlotDuration,
  FLEX_WAITLIST_TTL_DAYS,
  isAmountYen,
  isYearMonth,
  jstYearMonth,
  MAX_AMOUNT_YEN,
  shiftYearMonth,
} from '../dist/data/types.js';

function applyFieldTransforms(base, data) {
  const updated = { ...base };
  for (const [key, value] of Object.entries(data)) {
    if (value instanceof FieldValue) {
      if (value.isEqual(FieldValue.delete())) {
        delete updated[key];
      } else if (typeof value.operand === 'number') {
        const prev = typeof updated[key] === 'number' && Number.isFinite(updated[key]) ? updated[key] : 0;
        updated[key] = prev + value.operand;
      } else {
        updated[key] = value;
      }
    } else {
      updated[key] = value;
    }
  }
  return updated;
}

function mockFirestore() {
  let records = new Map();
  let revision = 0;
  const paths = new Set();
  const queries = [];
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
    queries,
    records: () => records,
    collection(path) {
      const docs = () => [...records].flatMap(([key, data]) => key.startsWith(path + '/')
        ? [{ id: key.slice(path.length + 1), ...snapshot(data) }]
        : []);
      return {
        async get() { return { docs: docs() }; },
        async listDocuments() {
          const prefix = path + '/';
          const ids = new Set();
          for (const key of records.keys()) {
            if (!key.startsWith(prefix)) continue;
            const rest = key.slice(prefix.length);
            const slash = rest.indexOf('/');
            ids.add(slash === -1 ? rest : rest.slice(0, slash));
          }
          return [...ids].map((id) => ({ id, path: `${path}/${id}` }));
        },
        where(field, operator, value) {
          assert.ok(operator === '==' || operator === 'array-contains', `Unsupported operator: ${operator}`);
          queries.push({ path, field, operator, value });
          return {
            async get() {
              return {
                docs: docs().filter((doc) => {
                  const fieldValue = doc.data()[field];
                  return operator === 'array-contains'
                    ? Array.isArray(fieldValue) && fieldValue.includes(value)
                    : fieldValue === value;
                }),
              };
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
          set({ path }, data, options) {
            if (options?.merge) {
              staged.set(path, applyFieldTransforms(staged.get(path) ?? {}, data));
            } else {
              staged.set(path, applyFieldTransforms({}, data));
            }
            hasWrites = true;
          },
          update({ path }, data) {
            assert.ok(staged.has(path));
            staged.set(path, applyFieldTransforms(staged.get(path), data));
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

    await t.test('deduplicates concurrent date waitlists and validates dates and menus', async () => {
      const adapter = storage === 'in-memory'
        ? createInMemoryFirestoreAdapter(() => registeredAt)
        : createFirestoreAdapter(mockFirestore(), () => registeredAt);
      const tenant = 'waitlist-fixture';
      await adapter.createMenu(tenant, 'cut', { name: 'Cut', durationMinutes: 40 });
      await adapter.createMenu(tenant, 'disabled', { name: 'Disabled', durationMinutes: 40, active: false });

      const wait = (waitlistId, targetDate = '2026-01-02', menuId = 'cut') =>
        adapter.registerWaitlist(tenant, { waitlistId, targetDate, userId: 'user', menuId });
      const waiting = await Promise.all([wait('wait-one'), wait('wait-two')]);
      assert.deepEqual(waiting.map(({ status }) => status).sort(), ['already_waiting', 'registered']);
      assert.equal((await wait('past-date', '2025-12-31')).status, 'invalid_date');
      assert.equal((await wait('invalid-date', '2026-02-30')).status, 'invalid_date');
      assert.equal((await wait('disabled-menu', '2026-01-02', 'disabled')).status, 'not_found');
      assert.equal((await wait('unknown-menu', '2026-01-02', 'missing')).status, 'not_found');
      assert.equal((await adapter.listMatchingWaitlists(tenant, {
        slotId: 'slot-1', targetDate: '2026-01-02', slotDurationMinutes: 45,
      })).length, 1);
    });

    await t.test('records and locks tenant-scoped refill dispatches', async () => {
      const refillAdapter = storage === 'in-memory'
        ? createInMemoryFirestoreAdapter(now)
        : createFirestoreAdapter(mockFirestore(), now);
      const tenant = 'refill-store';
      const data = { slotId: 'open', batchNumber: 1, recipients: [] };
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
        createSlot: ['slot'],
        createWaitlist: ['wait', 'slot'],
        getSlot: ['slot'],
        getWaitlist: ['wait'],
        createMenu: ['menu', { name: 'Cut', durationMinutes: 30 }],
        createMenuIfAbsent: ['menu', { name: 'Cut', durationMinutes: 30 }],
        setMenuActive: ['menu', true],
        updateMenu: ['menu', { priceYen: 5000 }],
        createSlotIfAbsent: ['slot', {}],
        setSlotBlocked: ['slot', true],
        listSlotsByDate: ['2026-01-02'],
        getDailyScheduleSummary: ['2026-01-02'],
        getMenu: ['menu'],
        listMenus: [],
        registerWaitlist: [{ waitlistId: 'wait', targetDate: '2026-01-02', userId: 'user', freeTextMenu: 'Cut' }],
        listMatchingWaitlists: [{ slotId: 'slot', targetDate: '2026-01-02', slotDurationMinutes: 30 }],
        listWaitingUserIdsByDate: [{ targetDate: '2026-01-02' }],
        listWaitlistsByUser: ['user'],
        cancelWaitlist: [{ waitlistId: 'wait', userId: 'user' }],
        listRefillDispatchesBySlot: ['slot'],
        getWaitlistProfile: ['user'],
        upsertWaitlistProfile: ['user', { customerName: 'Taro', visitType: 'new', freeTextMenu: 'Cut' }],
        deleteWaitlistProfile: ['user'],
        saveFlexWaitlist: ['user', ['weekday_morning']],
        getFlexWaitlist: ['user'],
        extendFlexWaitlist: ['user'],
        deleteFlexWaitlist: ['user'],
        listActiveFlexWaitlistsByBand: ['weekday_morning'],
        hasAnyActiveFlexWaitlist: [],
        markFlexWaitlistNotified: ['user', '2026-01-02'],
        hasFlexDailyNotification: ['user', '2026-01-02'],
        claimFlexDailyNotification: [{
          userId: 'user',
          jstDate: '2026-01-02',
          dispatchId: 'disp-1',
          slotId: 'slot',
          retryKey: '11111111-1111-4111-8111-111111111111',
        }],
        confirmFlexDailyNotificationSent: [{
          userId: 'user',
          jstDate: '2026-01-02',
          dispatchId: 'disp-1',
          retryKey: '11111111-1111-4111-8111-111111111111',
        }],
        releaseFlexDailyNotificationClaim: [{
          userId: 'user',
          jstDate: '2026-01-02',
          dispatchId: 'disp-1',
          retryKey: '11111111-1111-4111-8111-111111111111',
        }],
        claimFlexDailyNotificationAndAddRecipient: [{
          dispatchId: 'disp-1',
          leaseUntil: new Date('2026-01-02T00:00:00Z'),
          slotId: 'slot',
          jstDate: '2026-01-02',
          retryKey: '11111111-1111-4111-8111-111111111111',
          recipient: { userId: 'user', menuId: '', menuName: 'Cut', source: 'flex', band: 'weekday_morning' },
        }],
        beginRefillPushAttempt: [{
          dispatchId: 'disp-1',
          leaseUntil: new Date('2026-01-02T00:00:00Z'),
          slotId: 'slot',
          userId: 'user',
          flexDaily: { jstDate: '2026-01-02', retryKey: '11111111-1111-4111-8111-111111111111' },
        }],
        recordRefillPushSucceeded: [{
          dispatchId: 'disp-1',
          leaseUntil: new Date('2026-01-02T00:00:00Z'),
          userId: 'user',
          flexDaily: { jstDate: '2026-01-02', retryKey: '11111111-1111-4111-8111-111111111111' },
        }],
        rolloverFlexDailyNotificationClaim: [{
          dispatchId: 'disp-1',
          leaseUntil: new Date('2026-01-02T00:00:00Z'),
          slotId: 'slot',
          userId: 'user',
          fromJstDate: '2026-01-01',
          fromRetryKey: '11111111-1111-4111-8111-111111111111',
          toJstDate: '2026-01-02',
          toRetryKey: '22222222-2222-4222-8222-222222222222',
        }],
        recordRefillPushPermanentFailure: [{
          dispatchId: 'disp-1',
          leaseUntil: new Date('2026-01-02T00:00:00Z'),
          userId: 'user',
          flexDaily: { jstDate: '2026-01-02', retryKey: '11111111-1111-4111-8111-111111111111' },
        }],
        reconcileSupersededPermanentFailure: [{
          dispatchId: 'disp-1',
          userId: 'user',
          flexDaily: { jstDate: '2026-01-02', retryKey: '11111111-1111-4111-8111-111111111111' },
        }],
        reconcileSupersededSentFlexRecipient: [{
          dispatchId: 'disp-1',
          userId: 'user',
          flexDaily: { jstDate: '2026-01-02', retryKey: '11111111-1111-4111-8111-111111111111' },
        }],
        reserveRefillDispatchEscalation: [{
          dispatchId: 'disp-1',
          slotId: 'slot-1',
          batchNumber: 1,
          leaseUntil: new Date('2026-01-02T00:00:00Z'),
          escalation: { scheduleAt: new Date('2026-01-02T00:30:00Z'), taskId: 'task-1' },
        }],
        markRefillEscalationRescheduled: [{
          dispatchId: 'disp-1',
          scheduleAt: new Date('2026-01-02T00:30:30Z'),
          scheduleAtMs: new Date('2026-01-02T00:30:30Z').getTime(),
          taskId: 'task-2',
        }],
        completeRefillDispatch: [{
          dispatchId: 'disp-1',
          slotId: 'slot-1',
          batchNumber: 1,
          leaseUntil: new Date('2026-01-02T00:00:00Z'),
        }],
        clearRefillPushAttemptOnRateLimit: [{
          dispatchId: 'disp-1',
          leaseUntil: new Date('2026-01-02T00:00:00Z'),
          userId: 'user',
          flexDaily: { jstDate: '2026-01-02', retryKey: '11111111-1111-4111-8111-111111111111' },
        }],
        supersedeInProgressRefillDispatches: ['slot'],
        clearSlotNextBatchPending: ['slot', 'app-1'],
        releaseSlotNextBatchLease: ['slot', 'app-1'],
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
        getRecovery: ['slot'],
        listRecoveries: ['2026-01'],
        updateRecoveryAmount: ['slot', 5000],
        getMonthlyStats: ['2026-01'],
        getMonthlyReport: ['2026-01'],
        listMonthlyReports: ['2026-01', '2026-02'],
        getReportSettings: [],
        setReportSettings: [{ monthlyPushEnabled: false }],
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
      assert.equal((await adapter.submitApplication(tenant, {
        applicationId: 'admin-app', slotId: 'late', userId: 'admin-user',
        customerName: 'Admin Guest', visitType: 'returning', menuId: 'menu-cut', menuName: 'Cut',
      })).status, 'submitted');
      assert.equal((await adapter.approveApplication(tenant, { slotId: 'late', applicationId: 'admin-app' })).status, 'approved');
      assert.deepEqual(await adapter.createSlotIfAbsent(tenant, 'late', { startAt, durationMinutes: 90 }), { status: 'exists' });
      assert.equal((await adapter.getSlot(tenant, 'late')).status, 'reserved');
      assert.deepEqual(await adapter.setSlotBlocked(tenant, 'early', true), { status: 'updated' });
      assert.deepEqual(await adapter.setSlotBlocked(tenant, 'early', true), { status: 'unchanged' });
      assert.deepEqual(await adapter.setSlotBlocked(tenant, 'early', false), { status: 'updated' });
      assert.deepEqual(await adapter.setSlotBlocked(tenant, 'missing', true), { status: 'not_found' });
      assert.deepEqual(await adapter.setSlotBlocked(tenant, 'late', true), { status: 'reserved' });
      await adapter.createWaitlist(tenant, 'daily-wait', { targetDate: '2026-01-02', status: 'waiting' });
      const summary = await adapter.getDailyScheduleSummary(tenant, '2026-01-02');
      assert.deepEqual(summary.slots.map(({ id }) => id), ['early', 'same-time-b', 'late']);
      assert.equal('reservations' in summary, false);
      assert.equal(summary.waitingCount, 1);
      assert.deepEqual(await adapter.listSlotsByDate('other-store', '2026-01-02'), []);

      await adapter.createSlot(tenant, 'blocked-slot', { startAt: new Date(+startAt + 2 * 3_600_000), durationMinutes: 30 });
      await adapter.setSlotBlocked(tenant, 'blocked-slot', true);
      assert.equal((await adapter.submitApplication(tenant, {
        applicationId: 'blocked-app', slotId: 'blocked-slot', userId: 'u-blocked',
        customerName: 'Blocked', visitType: 'new', freeTextMenu: 'Cut',
      })).status, 'slot_closed');
    });

    await t.test('isolates waitlists with the same ID and uses tenant paths', async () => {
      await adapter.createSlot('salon-a', 'slot');
      await adapter.createWaitlist('salon-a', 'wait', 'slot');
      assert.equal(await adapter.getWaitlist('salon-b', 'wait'), undefined);
      await adapter.createWaitlist('salon-b', 'wait', 'another-slot');
      assert.deepEqual(await adapter.getWaitlist('salon-a', 'wait'), { slotId: 'slot' });
      assert.deepEqual(await adapter.getWaitlist('salon-b', 'wait'), { slotId: 'another-slot' });

      if (storage === 'Firestore SDK mock') {
        for (const path of firestore.paths) {
          assert.match(path, /^tenants\/(?:salon-[ab]|other-store|admin-store)\/(slots|waitlists|flexWaitlists|flexDailyNotifications|menus|applications|waitlistGuards|recoveries|monthlyStats|settings)\/[^/]+$/);
        }
        for (const collection of ['slots', 'waitlists']) {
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
      currentTime = new Date('2026-01-01T08:00:00Z');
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

    await t.test('resolves default slot duration fallback for undefined durationMinutes and rejects invalid durations', async () => {
      assert.equal(DEFAULT_SLOT_DURATION_MINUTES, 30);
      assert.equal(effectiveSlotDuration(undefined), undefined);
      assert.equal(effectiveSlotDuration({}), 30);
      assert.equal(effectiveSlotDuration({ durationMinutes: 45 }), 45);
      for (const invalid of [0, -1, 1.5, NaN, Infinity, '30', null]) {
        assert.equal(effectiveSlotDuration({ durationMinutes: invalid }), undefined);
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
      assert.equal(typeof saved.revisionToken, 'string');
      assert.ok(saved.revisionToken.length > 0);
      assert.deepEqual(saved, {
        customerName: 'Yamada Hanako',
        visitType: 'new',
        menuId: 'cut',
        updatedAt: clock,
        revisionToken: saved.revisionToken,
      });
      assert.deepEqual(await isolated.getWaitlistProfile('salon-a', 'user-1'), saved);
      assert.equal(await isolated.getWaitlistProfile('salon-b', 'user-1'), undefined);

      // Overwriting switches cleanly from menuId to freeTextMenu without leaving stale keys and rotates revisionToken.
      clock = new Date('2026-02-01T02:00:00Z');
      const switched = await isolated.upsertWaitlistProfile('salon-a', 'user-1', {
        customerName: 'Yamada Hanako',
        visitType: 'returning',
        freeTextMenu: '  カットとカラー相談  ',
      });
      assert.equal(typeof switched.revisionToken, 'string');
      assert.notEqual(switched.revisionToken, saved.revisionToken);
      assert.deepEqual(switched, {
        customerName: 'Yamada Hanako',
        visitType: 'returning',
        freeTextMenu: 'カットとカラー相談',
        updatedAt: clock,
        revisionToken: switched.revisionToken,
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
        // Backward compatibility: legacy profile doc without revisionToken reads cleanly with revisionToken omitted
        freshFirestore.records().set('tenants/salon-a/waitlistProfiles/legacy-user', {
          customerName: '旧プロフィール',
          visitType: 'returning',
          menuId: 'cut',
          updatedAt: clock,
        });
        const legacyProfile = await isolated.getWaitlistProfile('salon-a', 'legacy-user');
        assert.deepEqual(legacyProfile, {
          customerName: '旧プロフィール',
          visitType: 'returning',
          menuId: 'cut',
          updatedAt: clock,
        });
        assert.equal(Object.hasOwn(legacyProfile, 'revisionToken'), false);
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

      // Record batch 1 dispatch, then extract unnotified batch 2.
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

    await t.test('supports optional menu priceYen creation, update, clear, and strict validation', async () => {
      const freshFirestore = mockFirestore();
      const isolated = storage === 'in-memory'
        ? createInMemoryFirestoreAdapter(() => new Date('2026-04-01T00:00:00Z'))
        : createFirestoreAdapter(freshFirestore, () => new Date('2026-04-01T00:00:00Z'));
      const tenant = 'price-salon';

      assert.equal(isAmountYen(0), true);
      assert.equal(isAmountYen(MAX_AMOUNT_YEN), true);
      for (const bad of [-1, 1.5, MAX_AMOUNT_YEN + 1, NaN, Infinity, -Infinity, '5000', null, undefined, {}]) {
        assert.equal(isAmountYen(bad), false);
      }

      // Create menu with priceYen, with 0 yen, and without priceYen
      await isolated.createMenu(tenant, 'menu-priced', { name: 'カット', durationMinutes: 60, priceYen: 8800 });
      await isolated.createMenuIfAbsent(tenant, 'menu-zero', { name: '無料相談', durationMinutes: 30, priceYen: 0 });
      await isolated.createMenuIfAbsent(tenant, 'menu-unpriced', { name: 'カラー', durationMinutes: 90 });

      assert.deepEqual(await isolated.getMenu(tenant, 'menu-priced'), {
        name: 'カット', durationMinutes: 60, priceYen: 8800,
      });
      assert.deepEqual(await isolated.getMenu(tenant, 'menu-zero'), {
        name: '無料相談', durationMinutes: 30, priceYen: 0,
      });
      const unpriced = await isolated.getMenu(tenant, 'menu-unpriced');
      assert.deepEqual(unpriced, { name: 'カラー', durationMinutes: 90 });
      assert.equal('priceYen' in unpriced, false);

      // Update priceYen, preserve on active toggle, and clear with null
      assert.deepEqual(await isolated.updateMenu(tenant, 'menu-unpriced', { priceYen: 12000 }), {
        status: 'updated',
        menu: { name: 'カラー', durationMinutes: 90, priceYen: 12000 },
      });
      assert.deepEqual(await isolated.updateMenu(tenant, 'menu-unpriced', { active: false }), {
        status: 'updated',
        menu: { name: 'カラー', durationMinutes: 90, priceYen: 12000, active: false },
      });
      const cleared = await isolated.updateMenu(tenant, 'menu-unpriced', { priceYen: null });
      assert.deepEqual(cleared, {
        status: 'updated',
        menu: { name: 'カラー', durationMinutes: 90, active: false },
      });
      assert.equal('priceYen' in cleared.menu, false);
      assert.equal('priceYen' in (await isolated.getMenu(tenant, 'menu-unpriced')), false);
      assert.deepEqual(await isolated.updateMenu(tenant, 'missing', { priceYen: 5000 }), { status: 'not_found' });

      // Invalid prices rejected
      for (const badPrice of [-1, 12.5, MAX_AMOUNT_YEN + 1, NaN, Infinity, '8800']) {
        await assert.rejects(
          isolated.createMenu(tenant, 'bad-1', { name: 'Bad', durationMinutes: 30, priceYen: badPrice }),
          /priceYen/,
        );
        await assert.rejects(
          isolated.createMenuIfAbsent(tenant, 'bad-2', { name: 'Bad', durationMinutes: 30, priceYen: badPrice }),
          /priceYen/,
        );
        await assert.rejects(
          isolated.updateMenu(tenant, 'menu-priced', { priceYen: badPrice }),
          /priceYen/,
        );
      }
      await assert.rejects(isolated.updateMenu(tenant, 'menu-priced', {}), /At least one menu field/);
    });

    await t.test('records recoveries on approval without PII or TTL, handles idempotency, and supports manual amount updates', async () => {
      let clock = new Date('2026-04-10T01:00:00Z');
      const freshFirestore = mockFirestore();
      const isolated = storage === 'in-memory'
        ? createInMemoryFirestoreAdapter(() => clock)
        : createFirestoreAdapter(freshFirestore, () => clock);
      const tenant = 'recovery-salon';

      await isolated.createMenu(tenant, 'menu-cut', { name: 'カット', durationMinutes: 60, priceYen: 8800 });
      await isolated.createMenu(tenant, 'menu-zero', { name: 'メンテ無料', durationMinutes: 30, priceYen: 0 });
      await isolated.createMenu(tenant, 'menu-noprice', { name: 'トリートメント', durationMinutes: 45 });

      const slot1Start = new Date('2026-04-10T05:00:00Z'); // 14:00 JST
      const slot2Start = new Date('2026-04-10T06:00:00Z'); // 15:00 JST
      const slot3Start = new Date('2026-04-10T07:00:00Z'); // 16:00 JST
      const slot4Start = new Date('2026-04-10T08:00:00Z'); // 17:00 JST
      await isolated.createSlotIfAbsent(tenant, 'slot-1', { startAt: slot1Start, durationMinutes: 60 });
      await isolated.createSlotIfAbsent(tenant, 'slot-2', { startAt: slot2Start, durationMinutes: 45 });
      await isolated.createSlotIfAbsent(tenant, 'slot-3', { startAt: slot3Start, durationMinutes: 30 });
      await isolated.createSlotIfAbsent(tenant, 'slot-4', { startAt: slot4Start, durationMinutes: 30 });
      // Duplicate createSlotIfAbsent does not double-increment slotsPosted
      assert.deepEqual(await isolated.createSlotIfAbsent(tenant, 'slot-1', { startAt: slot1Start, durationMinutes: 60 }), {
        status: 'exists',
      });

      const secretCustomerName = '秘匿顧客山田花子';
      const secretUserId = 'U_SECRET_RECOVERY_USER_1';

      // 1. Priced menu -> amountYen = 8800, amountSource = 'menu'
      await isolated.submitApplication(tenant, {
        applicationId: 'app-1', slotId: 'slot-1', userId: secretUserId,
        customerName: secretCustomerName, visitType: 'returning', menuId: 'menu-cut', menuName: 'カット',
      });
      // Duplicate submitApplication does not double-increment applications
      assert.equal((await isolated.submitApplication(tenant, {
        applicationId: 'app-1-dup', slotId: 'slot-1', userId: secretUserId,
        customerName: secretCustomerName, visitType: 'returning', menuId: 'menu-cut', menuName: 'カット',
      })).status, 'already_applied');

      clock = new Date('2026-04-10T01:10:00Z');
      assert.equal((await isolated.approveApplication(tenant, { slotId: 'slot-1', applicationId: 'app-1' })).status, 'approved');
      // Re-approving returns already_approved and does not overwrite/double-create recovery
      clock = new Date('2026-04-10T01:15:00Z');
      assert.equal((await isolated.approveApplication(tenant, { slotId: 'slot-1', applicationId: 'app-1' })).status, 'already_approved');

      const rec1 = await isolated.getRecovery(tenant, 'slot-1');
      assert.deepEqual(rec1, {
        slotId: 'slot-1',
        startAt: slot1Start,
        month: '2026-04',
        durationMinutes: 60,
        menuId: 'menu-cut',
        menuLabel: 'カット',
        visitType: 'returning',
        amountYen: 8800,
        amountSource: 'menu',
        approvedAt: new Date('2026-04-10T01:10:00Z'),
        updatedAt: new Date('2026-04-10T01:10:00Z'),
      });
      assert.equal('expiresAt' in rec1, false);
      assert.equal('customerName' in rec1, false);
      assert.equal('userId' in rec1, false);
      assert.equal(JSON.stringify(rec1).includes(secretCustomerName), false);
      assert.equal(JSON.stringify(rec1).includes(secretUserId), false);

      // 2. Unpriced store menu -> amountYen: null, amountSource: null
      await isolated.submitApplication(tenant, {
        applicationId: 'app-2', slotId: 'slot-2', userId: 'U_CUSTOMER_2',
        customerName: '新規太郎', visitType: 'new', menuId: 'menu-noprice', menuName: 'トリートメント',
      });
      clock = new Date('2026-04-10T01:20:00Z');
      assert.equal((await isolated.approveApplication(tenant, { slotId: 'slot-2', applicationId: 'app-2' })).status, 'approved');
      const rec2 = await isolated.getRecovery(tenant, 'slot-2');
      assert.equal(rec2.amountYen, null);
      assert.equal(rec2.amountSource, null);
      assert.equal(rec2.menuId, 'menu-noprice');
      assert.equal(rec2.menuLabel, 'トリートメント');
      assert.equal(rec2.visitType, 'new');

      // 3. Free-text menu -> amountYen: null, amountSource: null, no menuId
      await isolated.submitApplication(tenant, {
        applicationId: 'app-3', slotId: 'slot-3', userId: 'U_CUSTOMER_3',
        customerName: '自由次郎', visitType: 'new', freeTextMenu: 'ヘッドスパ希望',
      });
      clock = new Date('2026-04-10T01:25:00Z');
      assert.equal((await isolated.approveApplication(tenant, { slotId: 'slot-3', applicationId: 'app-3' })).status, 'approved');
      const rec3 = await isolated.getRecovery(tenant, 'slot-3');
      assert.equal('menuId' in rec3, false);
      assert.equal(rec3.menuLabel, 'ヘッドスパ希望');
      assert.equal(rec3.amountYen, null);
      assert.equal(rec3.amountSource, null);

      // 4. Zero-yen priced menu -> amountYen: 0, amountSource: 'menu' (NOT unpriced)
      await isolated.submitApplication(tenant, {
        applicationId: 'app-4', slotId: 'slot-4', userId: 'U_CUSTOMER_4',
        customerName: '無料三郎', visitType: 'returning', menuId: 'menu-zero',
      });
      clock = new Date('2026-04-10T01:30:00Z');
      assert.equal((await isolated.approveApplication(tenant, { slotId: 'slot-4', applicationId: 'app-4' })).status, 'approved');
      const rec4 = await isolated.getRecovery(tenant, 'slot-4');
      assert.equal(rec4.amountYen, 0);
      assert.equal(rec4.amountSource, 'menu');

      // Monthly report before manual updates
      assert.deepEqual(await isolated.getMonthlyReport(tenant, '2026-04'), {
        month: '2026-04',
        slotsPosted: 4,
        applications: 4,
        filled: 4,
        fillRate: 1,
        amountTotalYen: 8800,
        unpricedCount: 2,
        newCount: 2,
        returningCount: 2,
        waitlistAdded: 0,
      });

      // Manual amount input on unpriced recovery -> immediately reflected in getMonthlyReport
      clock = new Date('2026-04-11T00:00:00Z');
      const updated2 = await isolated.updateRecoveryAmount(tenant, 'slot-2', 6500);
      assert.equal(updated2.status, 'updated');
      assert.equal(updated2.recovery.amountYen, 6500);
      assert.equal(updated2.recovery.amountSource, 'manual');
      assert.deepEqual(updated2.recovery.updatedAt, clock);

      // Modify menu-priced recovery -> amountSource becomes 'manual'
      clock = new Date('2026-04-11T01:00:00Z');
      const updated1 = await isolated.updateRecoveryAmount(tenant, 'slot-1', 9900);
      assert.equal(updated1.status, 'updated');
      assert.equal(updated1.recovery.amountYen, 9900);
      assert.equal(updated1.recovery.amountSource, 'manual');

      let report = await isolated.getMonthlyReport(tenant, '2026-04');
      assert.equal(report.amountTotalYen, 16400);
      assert.equal(report.unpricedCount, 1);

      // Clear amount with null -> amountYen: null, amountSource: null, reflected in report
      clock = new Date('2026-04-11T02:00:00Z');
      const cleared2 = await isolated.updateRecoveryAmount(tenant, 'slot-2', null);
      assert.equal(cleared2.status, 'updated');
      assert.equal(cleared2.recovery.amountYen, null);
      assert.equal(cleared2.recovery.amountSource, null);
      report = await isolated.getMonthlyReport(tenant, '2026-04');
      assert.equal(report.amountTotalYen, 9900);
      assert.equal(report.unpricedCount, 2);

      // Missing slotId -> not_found; invalid values -> TypeError
      assert.deepEqual(await isolated.updateRecoveryAmount(tenant, 'slot-missing', 5000), { status: 'not_found' });
      for (const bad of [-1, 100.5, MAX_AMOUNT_YEN + 1, '5000', NaN, Infinity, undefined]) {
        await assert.rejects(isolated.updateRecoveryAmount(tenant, 'slot-1', bad), /amountYen/);
      }

      // listRecoveries returns stably sorted list, tenant-isolated, zero PII
      const list = await isolated.listRecoveries(tenant, '2026-04');
      assert.deepEqual(list.map((r) => r.slotId), ['slot-1', 'slot-2', 'slot-3', 'slot-4']);
      assert.deepEqual(await isolated.listRecoveries('other-salon', '2026-04'), []);
      assert.equal(JSON.stringify(list).includes(secretCustomerName), false);
      assert.equal(JSON.stringify(list).includes(secretUserId), false);

      // Raw Firestore records check (no PII, no expiresAt on recoveries or monthlyStats)
      if (storage === 'Firestore SDK mock') {
        const rawRec = freshFirestore.records().get(`tenants/${tenant}/recoveries/slot-1`);
        const rawStats = freshFirestore.records().get(`tenants/${tenant}/monthlyStats/2026-04`);
        assert.ok(rawRec && rawStats);
        assert.equal('expiresAt' in rawRec, false);
        assert.equal('expiresAt' in rawStats, false);
        assert.equal(JSON.stringify(rawRec).includes(secretCustomerName), false);
        assert.equal(JSON.stringify(rawRec).includes(secretUserId), false);
        assert.equal(JSON.stringify(rawStats).includes(secretCustomerName), false);
        assert.equal(JSON.stringify(rawStats).includes(secretUserId), false);
      }
    });

    await t.test('tracks monthlyStats across JST month-end midnight boundaries, lists report ranges, settings, and tenants', async () => {
      // JST helper boundary tests
      assert.equal(isYearMonth('2026-03'), true);
      assert.equal(isYearMonth('2026-00'), false);
      assert.equal(isYearMonth('2026-13'), false);
      assert.equal(isYearMonth('2026-3'), false);
      assert.equal(isYearMonth('2026-03\n'), false);
      assert.equal(jstYearMonth(new Date('2026-03-31T14:59:59Z')), '2026-03'); // JST 2026-03-31 23:59:59
      assert.equal(jstYearMonth(new Date('2026-03-31T15:00:00Z')), '2026-04'); // JST 2026-04-01 00:00:00
      assert.equal(jstYearMonth(new Date('2025-12-31T14:59:59Z')), '2025-12'); // JST 2025-12-31 23:59:59
      assert.equal(jstYearMonth(new Date('2025-12-31T15:00:00Z')), '2026-01'); // JST 2026-01-01 00:00:00
      assert.equal(shiftYearMonth('2026-01', -1), '2025-12');
      assert.equal(shiftYearMonth('2025-12', 1), '2026-01');
      assert.equal(shiftYearMonth('2026-04', -5), '2025-11');

      let clock = new Date('2026-03-31T13:00:00Z'); // JST 2026-03-31 22:00:00
      const freshFirestore = mockFirestore();
      const isolated = storage === 'in-memory'
        ? createInMemoryFirestoreAdapter(() => clock)
        : createFirestoreAdapter(freshFirestore, () => clock);

      await isolated.createMenu('salon-z', 'cut', { name: 'カット', durationMinutes: 30, priceYen: 5000 });
      await isolated.createMenu('salon-a', 'cut', { name: 'カット', durationMinutes: 30, priceYen: 4000 });

      // Slot at 2026-03-31 23:59:59 JST -> 2026-03
      const marchEnd = new Date('2026-03-31T14:59:59Z');
      // Slot at 2026-04-01 00:00:00 JST -> 2026-04
      const aprilStart = new Date('2026-03-31T15:00:00Z');

      await isolated.createSlotIfAbsent('salon-z', 'slot-mar', { startAt: marchEnd, durationMinutes: 30 });
      await isolated.createSlotIfAbsent('salon-z', 'slot-apr', { startAt: aprilStart, durationMinutes: 30 });

      // Submit applications (counted in the slot's JST month, NOT the submission timestamp's month)
      await isolated.submitApplication('salon-z', {
        applicationId: 'app-mar', slotId: 'slot-mar', userId: 'u1',
        customerName: '三月客', visitType: 'new', menuId: 'cut',
      });
      await isolated.submitApplication('salon-z', {
        applicationId: 'app-apr', slotId: 'slot-apr', userId: 'u2',
        customerName: '四月客', visitType: 'returning', menuId: 'cut',
      });
      await isolated.approveApplication('salon-z', { slotId: 'slot-apr', applicationId: 'app-apr' });

      // Waitlist registered at JST 2026-03-31 23:59:59 -> counted in 2026-03
      clock = new Date('2026-03-31T14:59:59Z');
      assert.deepEqual(await isolated.registerWaitlist('salon-z', {
        waitlistId: 'wl-mar-1', targetDate: '2026-04-05', userId: 'u-wl-1', menuId: 'cut',
      }), { status: 'registered' });
      // Duplicate waitlist -> already_waiting, NOT counted
      assert.deepEqual(await isolated.registerWaitlist('salon-z', {
        waitlistId: 'wl-mar-dup', targetDate: '2026-04-05', userId: 'u-wl-1', menuId: 'cut',
      }), { status: 'already_waiting' });

      // Waitlist registered 1 second later at JST 2026-04-01 00:00:00 -> counted in 2026-04
      clock = new Date('2026-03-31T15:00:00Z');
      assert.deepEqual(await isolated.registerWaitlist('salon-z', {
        waitlistId: 'wl-apr-1', targetDate: '2026-04-05', userId: 'u-wl-2', menuId: 'cut',
      }), { status: 'registered' });

      assert.deepEqual(await isolated.getMonthlyReport('salon-z', '2026-03'), {
        month: '2026-03',
        slotsPosted: 1,
        applications: 1,
        filled: 0,
        fillRate: 0,
        amountTotalYen: 0,
        unpricedCount: 0,
        newCount: 0,
        returningCount: 0,
        waitlistAdded: 1,
      });
      assert.deepEqual(await isolated.getMonthlyReport('salon-z', '2026-04'), {
        month: '2026-04',
        slotsPosted: 1,
        applications: 1,
        filled: 1,
        fillRate: 1,
        amountTotalYen: 5000,
        unpricedCount: 0,
        newCount: 0,
        returningCount: 1,
        waitlistAdded: 1,
      });
      // Empty month -> fillRate is null
      assert.deepEqual(await isolated.getMonthlyReport('salon-z', '2026-02'), {
        month: '2026-02',
        slotsPosted: 0,
        applications: 0,
        filled: 0,
        fillRate: null,
        amountTotalYen: 0,
        unpricedCount: 0,
        newCount: 0,
        returningCount: 0,
        waitlistAdded: 0,
      });

      // listMonthlyReports spans year boundaries and fills missing months with zeros
      const range = await isolated.listMonthlyReports('salon-z', '2025-12', '2026-04');
      assert.deepEqual(range.map((r) => r.month), ['2025-12', '2026-01', '2026-02', '2026-03', '2026-04']);
      assert.equal(range[0].fillRate, null);
      assert.equal(range[3].waitlistAdded, 1);
      assert.equal(range[4].amountTotalYen, 5000);
      await assert.rejects(isolated.listMonthlyReports('salon-z', '2026-05', '2026-04'), RangeError);
      await assert.rejects(isolated.listMonthlyReports('salon-z', 'bad', '2026-04'), TypeError);

      // Report settings default ON, persist OFF/ON per tenant
      assert.deepEqual(await isolated.getReportSettings('salon-z'), { monthlyPushEnabled: true });
      const off = await isolated.setReportSettings('salon-z', { monthlyPushEnabled: false });
      assert.equal(off.monthlyPushEnabled, false);
      assert.deepEqual(off.updatedAt, clock);
      assert.equal((await isolated.getReportSettings('salon-z')).monthlyPushEnabled, false);
      assert.equal((await isolated.getReportSettings('salon-a')).monthlyPushEnabled, true);
      await isolated.setReportSettings('salon-z', { monthlyPushEnabled: true });
      assert.equal((await isolated.getReportSettings('salon-z')).monthlyPushEnabled, true);
      await assert.rejects(isolated.setReportSettings('salon-z', { monthlyPushEnabled: 'no' }), /boolean/);

      // listTenantIds returns unique sorted tenant IDs
      assert.deepEqual(await isolated.listTenantIds(), ['salon-a', 'salon-z']);
    });

    await t.test('manages tenant-isolated flexWaitlists with 60-day TTL, expiry filtering, and single-field band query', async () => {
      const DAY_MS = 24 * 60 * 60 * 1000;
      let clock = new Date('2026-04-01T00:00:00Z');
      const freshFirestore = mockFirestore();
      const isolated = storage === 'in-memory'
        ? createInMemoryFirestoreAdapter(() => clock)
        : createFirestoreAdapter(freshFirestore, () => clock);

      // Missing record returns null
      assert.equal(await isolated.getFlexWaitlist('salon-a', 'u-1'), null);
      assert.equal(await isolated.extendFlexWaitlist('salon-a', 'u-1'), null);
      assert.equal(await isolated.markFlexWaitlistNotified('salon-a', 'u-1', '2026-04-01'), null);
      assert.equal(await isolated.deleteFlexWaitlist('salon-a', 'u-1'), false);

      // Initial save deduplicates and normalizes band order, sets 60-day TTL, omits lastNotifiedJstDate
      const created = await isolated.saveFlexWaitlist('salon-a', 'u-1', [
        'holiday_evening',
        'weekday_morning',
        'holiday_evening',
      ]);
      const expectedExpires1 = new Date(clock.getTime() + FLEX_WAITLIST_TTL_DAYS * DAY_MS);
      assert.equal(typeof created.revisionToken, 'string');
      assert.ok(created.revisionToken.length > 0);
      assert.deepEqual(created, {
        userId: 'u-1',
        tenantId: 'salon-a',
        bands: ['weekday_morning', 'holiday_evening'],
        createdAt: '2026-04-01T00:00:00.000Z',
        updatedAt: '2026-04-01T00:00:00.000Z',
        expiresAt: expectedExpires1,
        version: 1,
        revisionToken: created.revisionToken,
      });
      assert.equal(Object.hasOwn(created, 'lastNotifiedJstDate'), false);
      assert.equal(Object.hasOwn(created, 'customerName'), false);
      assert.equal(Object.hasOwn(created, 'menuId'), false);
      assert.deepEqual(await isolated.getFlexWaitlist('salon-a', 'u-1'), created);
      assert.equal(await isolated.getFlexWaitlist('salon-b', 'u-1'), null);

      // Verify raw Firestore record stores expiresAt as a Date (serialized as native Timestamp for Firestore TTL)
      if (storage === 'Firestore SDK mock') {
        assert.ok(freshFirestore.paths.has('tenants/salon-a/flexWaitlists/u-1'));
        const raw = freshFirestore.records().get('tenants/salon-a/flexWaitlists/u-1');
        assert.ok(raw.expiresAt instanceof Date);
        assert.equal(raw.expiresAt.getTime(), expectedExpires1.getTime());
      }

      // Mark notified preserves bands, createdAt, and expiresAt (does NOT extend TTL)
      clock = new Date('2026-04-02T03:00:00Z'); // JST 2026-04-02 12:00
      const notified = await isolated.markFlexWaitlistNotified('salon-a', 'u-1', '2026-04-02');
      assert.deepEqual(notified, {
        userId: 'u-1',
        tenantId: 'salon-a',
        bands: ['weekday_morning', 'holiday_evening'],
        createdAt: '2026-04-01T00:00:00.000Z',
        updatedAt: '2026-04-02T03:00:00.000Z',
        expiresAt: expectedExpires1,
        version: 1,
        revisionToken: created.revisionToken,
        lastNotifiedJstDate: '2026-04-02',
      });
      assert.deepEqual(await isolated.getFlexWaitlist('salon-a', 'u-1'), notified);

      // Updating bands preserves createdAt and lastNotifiedJstDate, refreshes updatedAt and expiresAt
      clock = new Date('2026-04-10T01:00:00Z');
      const expectedExpires2 = new Date(clock.getTime() + FLEX_WAITLIST_TTL_DAYS * DAY_MS);
      const updated = await isolated.saveFlexWaitlist('salon-a', 'u-1', [
        'weekday_afternoon',
        'holiday_morning',
      ]);
      assert.equal(typeof updated.revisionToken, 'string');
      assert.notEqual(updated.revisionToken, created.revisionToken);
      assert.deepEqual(updated, {
        userId: 'u-1',
        tenantId: 'salon-a',
        bands: ['weekday_afternoon', 'holiday_morning'],
        createdAt: '2026-04-01T00:00:00.000Z',
        updatedAt: '2026-04-10T01:00:00.000Z',
        expiresAt: expectedExpires2,
        version: 2,
        revisionToken: updated.revisionToken,
        lastNotifiedJstDate: '2026-04-02',
      });

      // Extending refreshes expiresAt by 60 days from now and updates updatedAt while keeping bands/createdAt/lastNotifiedJstDate
      const extendAt = new Date('2026-05-01T05:00:00Z');
      const expectedExpires3 = new Date(extendAt.getTime() + FLEX_WAITLIST_TTL_DAYS * DAY_MS);
      const extended = await isolated.extendFlexWaitlist('salon-a', 'u-1', extendAt);
      assert.equal(typeof extended.revisionToken, 'string');
      assert.notEqual(extended.revisionToken, updated.revisionToken);
      assert.deepEqual(extended, {
        userId: 'u-1',
        tenantId: 'salon-a',
        bands: ['weekday_afternoon', 'holiday_morning'],
        createdAt: '2026-04-01T00:00:00.000Z',
        updatedAt: '2026-05-01T05:00:00.000Z',
        expiresAt: expectedExpires3,
        version: 3,
        revisionToken: extended.revisionToken,
        lastNotifiedJstDate: '2026-04-02',
      });

      // Exact expiry boundary (expiresAt <= now) is treated as expired across get/extend/markNotified
      assert.deepEqual(
        await isolated.getFlexWaitlist('salon-a', 'u-1', new Date(expectedExpires3.getTime() - 1)),
        extended,
      );
      assert.equal(await isolated.getFlexWaitlist('salon-a', 'u-1', expectedExpires3), null);
      assert.equal(await isolated.extendFlexWaitlist('salon-a', 'u-1', expectedExpires3), null);
      assert.equal(
        await isolated.markFlexWaitlistNotified('salon-a', 'u-1', '2026-06-30', expectedExpires3),
        null,
      );

      // Re-saving after expiry starts a fresh record (new createdAt, clears stale lastNotifiedJstDate)
      const reRegisterAt = new Date(expectedExpires3.getTime() + 1_000);
      const reRegistered = await isolated.saveFlexWaitlist(
        'salon-a',
        'u-1',
        ['weekday_morning'],
        reRegisterAt,
      );
      assert.equal(typeof reRegistered.revisionToken, 'string');
      assert.notEqual(reRegistered.revisionToken, extended.revisionToken);
      assert.deepEqual(reRegistered, {
        userId: 'u-1',
        tenantId: 'salon-a',
        bands: ['weekday_morning'],
        createdAt: reRegisterAt.toISOString(),
        updatedAt: reRegisterAt.toISOString(),
        expiresAt: new Date(reRegisterAt.getTime() + FLEX_WAITLIST_TTL_DAYS * DAY_MS),
        version: 1,
        revisionToken: reRegistered.revisionToken,
      });
      assert.equal(Object.hasOwn(reRegistered, 'lastNotifiedJstDate'), false);

      // listActiveFlexWaitlistsByBand: single array-contains query, expiry filtering, tenant isolation, deterministic sort
      const baseTime = new Date('2026-06-01T00:00:00Z');
      // u-expired: created early, expires at baseTime + 60d
      await isolated.saveFlexWaitlist('salon-a', 'u-expired', ['weekday_evening'], baseTime);
      // u-late: created at baseTime + 20d
      await isolated.saveFlexWaitlist(
        'salon-a',
        'u-late',
        ['weekday_evening', 'holiday_evening'],
        new Date(baseTime.getTime() + 20 * DAY_MS),
      );
      // u-early-b and u-early-a: created at same timestamp (baseTime + 10d) -> tie-break by userId asc
      const tieTime = new Date(baseTime.getTime() + 10 * DAY_MS);
      await isolated.saveFlexWaitlist('salon-a', 'u-early-b', ['weekday_evening'], tieTime);
      await isolated.saveFlexWaitlist('salon-a', 'u-early-a', ['weekday_evening'], tieTime);
      // u-other-band: different band in same tenant
      await isolated.saveFlexWaitlist('salon-a', 'u-other-band', ['holiday_morning'], tieTime);
      // u-other-tenant: same band in different tenant
      await isolated.saveFlexWaitlist('salon-b', 'u-other-tenant', ['weekday_evening'], tieTime);

      // Query at baseTime + 60d (u-expired is now expired: expiresAt === queryNow, others are active)
      const queryNow = new Date(baseTime.getTime() + FLEX_WAITLIST_TTL_DAYS * DAY_MS);
      if (storage === 'Firestore SDK mock') {
        freshFirestore.queries.length = 0;
      }
      const matched = await isolated.listActiveFlexWaitlistsByBand('salon-a', 'weekday_evening', queryNow);
      assert.deepEqual(matched.map((r) => r.userId), ['u-early-a', 'u-early-b', 'u-late']);
      if (storage === 'Firestore SDK mock') {
        assert.deepEqual(freshFirestore.queries, [
          {
            path: 'tenants/salon-a/flexWaitlists',
            field: 'bands',
            operator: 'array-contains',
            value: 'weekday_evening',
          },
        ]);
      }

      // Tenant B sees only its own record
      const tenantBMatched = await isolated.listActiveFlexWaitlistsByBand('salon-b', 'weekday_evening', queryNow);
      assert.deepEqual(tenantBMatched.map((r) => r.userId), ['u-other-tenant']);

      // deleteFlexWaitlist is tenant-isolated and idempotent
      assert.equal(await isolated.deleteFlexWaitlist('salon-b', 'u-early-a'), false);
      assert.equal(await isolated.deleteFlexWaitlist('salon-a', 'u-early-a'), true);
      assert.equal(await isolated.deleteFlexWaitlist('salon-a', 'u-early-a'), false);
      assert.equal(await isolated.getFlexWaitlist('salon-a', 'u-early-a', queryNow), null);

      // Validation errors reject cleanly without mutating storage
      for (const badBands of [[], ['unknown_band'], ['weekday_morning', 'bad'], 'weekday_morning', null, undefined]) {
        await assert.rejects(isolated.saveFlexWaitlist('salon-a', 'u-bad', badBands), TypeError);
      }
      await assert.rejects(isolated.saveFlexWaitlist('salon-a', 'bad/user', ['weekday_morning']), /Invalid document ID/);
      await assert.rejects(isolated.listActiveFlexWaitlistsByBand('salon-a', 'invalid_band'), TypeError);
      await assert.rejects(isolated.markFlexWaitlistNotified('salon-a', 'u-late', '2026-02-30', queryNow), TypeError);
      await assert.rejects(isolated.getFlexWaitlist('salon-a', 'u-late', new Date('invalid')), TypeError);

      // listWaitingUserIdsByDate returns only waiting date/slot waitlist users regardless of menu duration
      await isolated.createMenu('salon-a', 'long-menu', { name: 'カラー', durationMinutes: 90 });
      await isolated.createSlot('salon-a', 'slot-flex-1', { startAt: new Date('2026-05-02T01:00:00Z'), durationMinutes: 30 });
      await isolated.createWaitlist('salon-a', 'wl-wait-1', { targetDate: '2026-05-02', userId: 'u-b', menuId: 'long-menu' });
      await isolated.createWaitlist('salon-a', 'wl-wait-2', { targetDate: '2026-05-02', userId: 'u-a', freeTextMenu: '相談' });
      await isolated.createWaitlist('salon-a', 'wl-wait-dup', { targetDate: '2026-05-02', userId: 'u-a', menuId: 'long-menu' });
      await isolated.createWaitlist('salon-a', 'wl-slot-only', { slotId: 'slot-flex-1', userId: 'u-slot', freeTextMenu: '相談' });
      await isolated.createWaitlist('salon-a', 'wl-cancelled', { targetDate: '2026-05-02', userId: 'u-cancel', freeTextMenu: '相談', status: 'cancelled' });
      await isolated.createWaitlist('salon-a', 'wl-other-day', { targetDate: '2026-05-03', userId: 'u-other', freeTextMenu: '相談' });
      await isolated.createWaitlist('salon-b', 'wl-other-tenant', { targetDate: '2026-05-02', userId: 'u-b-tenant', freeTextMenu: '相談' });
      assert.deepEqual(
        await isolated.listWaitingUserIdsByDate('salon-a', { targetDate: '2026-05-02', slotId: 'slot-flex-1' }),
        ['u-a', 'u-b', 'u-slot'],
      );
      assert.deepEqual(
        await isolated.listWaitingUserIdsByDate('salon-a', { targetDate: '2026-05-02' }),
        ['u-a', 'u-b'],
      );

      // RefillDispatch persists optional source/band and Application persists optional source
      const flexDispatch = await isolated.acquireRefillDispatch('salon-a', 'disp-flex-1', {
        slotId: 'slot-flex-1',
        batchNumber: 2,
        source: 'flex',
        band: 'holiday_morning',
        recipients: [{ userId: 'u-flex', menuId: '', menuName: 'カット', source: 'flex', band: 'holiday_morning' }],
      });
      assert.equal(typeof flexDispatch, 'object');
      assert.equal(flexDispatch.source, 'flex');
      assert.equal(flexDispatch.band, 'holiday_morning');
      assert.equal(flexDispatch.recipients[0].source, 'flex');
      assert.equal(flexDispatch.recipients[0].band, 'holiday_morning');

      const flexApp = await isolated.submitApplication('salon-a', {
        applicationId: 'app-flex-1',
        slotId: 'slot-flex-1',
        userId: 'u-flex',
        customerName: 'ゆる太郎',
        visitType: 'returning',
        freeTextMenu: 'カット',
        source: 'flex',
      });
      assert.equal(flexApp.status, 'submitted');
      assert.equal(flexApp.application.source, 'flex');
      assert.equal((await isolated.getApplication('salon-a', 'app-flex-1'))?.source, 'flex');
      await assert.rejects(
        isolated.submitApplication('salon-a', {
          applicationId: 'app-bad-src',
          slotId: 'slot-flex-1',
          userId: 'u-bad-src',
          customerName: '不正経路',
          visitType: 'new',
          freeTextMenu: 'カット',
          source: 'unknown',
        }),
        TypeError,
      );

      // Atomic flexDailyNotifications claim / retry ownership / cross-slot isolation / tenant isolation
      const retryKey1 = '11111111-1111-4111-8111-111111111111';
      const retryKey2 = '22222222-2222-4222-8222-222222222222';
      assert.equal(await isolated.hasFlexDailyNotification('salon-a', 'u-daily', '2026-05-02'), false);
      const concurrentClaims = await Promise.all([
        isolated.claimFlexDailyNotification('salon-a', {
          userId: 'u-daily',
          jstDate: '2026-05-02',
          dispatchId: 'disp-1',
          slotId: 'slot-1',
          retryKey: retryKey1,
        }),
        isolated.claimFlexDailyNotification('salon-a', {
          userId: 'u-daily',
          jstDate: '2026-05-02',
          dispatchId: 'disp-2',
          slotId: 'slot-2',
          retryKey: retryKey2,
        }),
      ]);
      assert.deepEqual([...concurrentClaims].sort(), ['already_claimed', 'claimed']);
      assert.equal(await isolated.hasFlexDailyNotification('salon-a', 'u-daily', '2026-05-02'), true);
      assert.equal(await isolated.hasFlexDailyNotification('salon-b', 'u-daily', '2026-05-02'), false);

      // Winning dispatch retry sees owned_pending -> after confirm sees owned_sent
      const winning = concurrentClaims[0] === 'claimed'
        ? { dispatchId: 'disp-1', slotId: 'slot-1', retryKey: retryKey1 }
        : { dispatchId: 'disp-2', slotId: 'slot-2', retryKey: retryKey2 };
      assert.equal(
        await isolated.claimFlexDailyNotification('salon-a', { userId: 'u-daily', jstDate: '2026-05-02', ...winning }),
        'owned_pending',
      );
      await isolated.saveFlexWaitlist('salon-a', 'u-daily', ['holiday_morning'], queryNow);
      await isolated.confirmFlexDailyNotificationSent('salon-a', {
        userId: 'u-daily',
        jstDate: '2026-05-02',
        dispatchId: winning.dispatchId,
        retryKey: winning.retryKey,
        now: queryNow,
      });
      assert.equal(
        await isolated.claimFlexDailyNotification('salon-a', { userId: 'u-daily', jstDate: '2026-05-02', ...winning }),
        'owned_sent',
      );
      assert.equal((await isolated.getFlexWaitlist('salon-a', 'u-daily', queryNow))?.lastNotifiedJstDate, '2026-05-02');
      // Deleting & re-registering flexWaitlist does NOT clear flexDailyNotifications!
      await isolated.deleteFlexWaitlist('salon-a', 'u-daily');
      await isolated.saveFlexWaitlist('salon-a', 'u-daily', ['holiday_morning'], queryNow);
      assert.equal(await isolated.hasFlexDailyNotification('salon-a', 'u-daily', '2026-05-02'), true);

      // releaseFlexDailyNotificationClaim deletes only owned 'claimed' docs (never 'sent' or foreign claims)
      assert.equal(
        await isolated.releaseFlexDailyNotificationClaim('salon-a', {
          userId: 'u-daily',
          jstDate: '2026-05-02',
          dispatchId: winning.dispatchId,
          retryKey: winning.retryKey,
        }),
        false,
        'must not release already-sent daily claim',
      );
      assert.equal(
        await isolated.claimFlexDailyNotification('salon-a', {
          userId: 'u-release-me',
          jstDate: '2026-05-02',
          dispatchId: 'disp-rel',
          slotId: 'slot-rel',
          retryKey: retryKey1,
        }),
        'claimed',
      );
      assert.equal(
        await isolated.releaseFlexDailyNotificationClaim('salon-a', {
          userId: 'u-release-me',
          jstDate: '2026-05-02',
          dispatchId: 'disp-other',
          retryKey: retryKey2,
        }),
        false,
      );
      assert.equal(
        await isolated.releaseFlexDailyNotificationClaim('salon-a', {
          userId: 'u-release-me',
          jstDate: '2026-05-02',
          dispatchId: 'disp-rel',
          retryKey: retryKey1,
        }),
        true,
      );
      assert.equal(await isolated.hasFlexDailyNotification('salon-a', 'u-release-me', '2026-05-02'), false);

      // hasAnyActiveFlexWaitlist detects active flex waitlists across any band and ignores expired/other tenants
      assert.equal(await isolated.hasAnyActiveFlexWaitlist('salon-a', queryNow), true);
      assert.equal(await isolated.hasAnyActiveFlexWaitlist('salon-empty-flex', queryNow), false);

      // Atomic claimFlexDailyNotificationAndAddRecipient rejects expired lease without leaving orphaned claim
      clock = new Date('2026-05-02T00:00:00Z');
      await isolated.createSlot('salon-a', 'slot-atomic-claim', { startAt: new Date('2026-05-02T04:00:00Z'), durationMinutes: 30 });
      const acq = await isolated.acquireRefillDispatch('salon-a', 'disp-atomic-1', {
        slotId: 'slot-atomic-claim',
        batchNumber: 1,
        source: 'flex',
        band: 'holiday_morning',
        recipients: [],
      });
      assert.equal(typeof acq, 'object');
      await assert.rejects(
        isolated.claimFlexDailyNotificationAndAddRecipient('salon-a', {
          dispatchId: 'disp-atomic-1',
          leaseUntil: new Date(acq.leaseUntil.getTime() - 1),
          slotId: 'slot-atomic-claim',
          jstDate: '2026-05-02',
          retryKey: retryKey1,
          recipient: { userId: 'u-orphan-check', menuId: '', menuName: 'Cut', source: 'flex', band: 'holiday_morning' },
        }),
        /lease expired/,
      );
      assert.equal(await isolated.hasFlexDailyNotification('salon-a', 'u-orphan-check', '2026-05-02'), false);
      assert.equal(
        await isolated.claimFlexDailyNotificationAndAddRecipient('salon-a', {
          dispatchId: 'disp-atomic-1',
          leaseUntil: acq.leaseUntil,
          slotId: 'slot-atomic-claim',
          jstDate: '2026-05-02',
          retryKey: retryKey1,
          recipient: { userId: 'u-orphan-check', menuId: '', menuName: 'Cut', source: 'flex', band: 'holiday_morning' },
        }),
        'claimed',
      );
      const updatedAtomicDisp = await isolated.getRefillDispatch('salon-a', 'disp-atomic-1');
      assert.deepEqual(updatedAtomicDisp.recipients.map((r) => r.userId), ['u-orphan-check']);
      assert.equal(updatedAtomicDisp.recipients[0].claimedJstDate, '2026-05-02');

      // beginRefillPushAttempt atomically validates flexWaitlists + profile/menu inside tx before setting pushAttempted=true;
      // releaseFlexDailyNotificationClaim refuses to release pushAttempted unless allowPushAttempted=true;
      // recordRefillPushSucceeded atomically commits notifiedUserIds + daily status='sent'.
      const invalidGate = await isolated.beginRefillPushAttempt('salon-a', {
        dispatchId: 'disp-atomic-1',
        leaseUntil: acq.leaseUntil,
        slotId: 'slot-atomic-claim',
        userId: 'u-orphan-check',
        flexDaily: { jstDate: '2026-05-02', retryKey: retryKey1, band: 'holiday_morning' },
      });
      assert.equal(invalidGate.status, 'recipient_invalid', 'must reject when flex waitlist/profile is absent');
      assert.equal((await isolated.getRefillDispatch('salon-a', 'disp-atomic-1')).recipients[0].pushAttempted, undefined);

      await isolated.createMenu('salon-a', 'menu-orphan-check', { name: 'Cut', durationMinutes: 30 });
      await isolated.upsertWaitlistProfile('salon-a', 'u-orphan-check', {
        customerName: '検証客',
        visitType: 'new',
        menuId: 'menu-orphan-check',
      });
      await isolated.saveFlexWaitlist('salon-a', 'u-orphan-check', ['holiday_morning'], clock);
      const gate = await isolated.beginRefillPushAttempt('salon-a', {
        dispatchId: 'disp-atomic-1',
        leaseUntil: acq.leaseUntil,
        slotId: 'slot-atomic-claim',
        userId: 'u-orphan-check',
        flexDaily: { jstDate: '2026-05-02', retryKey: retryKey1, band: 'holiday_morning' },
      });
      assert.equal(gate.status, 'ready');
      assert.equal(gate.menuId, 'menu-orphan-check');
      assert.equal(gate.menuName, 'Cut');
      assert.equal((await isolated.getRefillDispatch('salon-a', 'disp-atomic-1')).recipients[0].pushAttempted, true);
      assert.equal(
        await isolated.releaseFlexDailyNotificationClaim('salon-a', {
          userId: 'u-orphan-check',
          jstDate: '2026-05-02',
          dispatchId: 'disp-atomic-1',
          retryKey: retryKey1,
        }),
        false,
        'must NOT release pushAttempted claim without allowPushAttempted',
      );
      // Stale leaseId must NEVER delete the daily claim even when allowPushAttempted=true!
      assert.equal(
        await isolated.releaseFlexDailyNotificationClaim('salon-a', {
          userId: 'u-orphan-check',
          jstDate: '2026-05-02',
          dispatchId: 'disp-atomic-1',
          retryKey: retryKey1,
          allowPushAttempted: true,
          leaseUntil: acq.leaseUntil,
          leaseId: 'stale-lease-id',
          now: clock,
        }),
        false,
        'stale leaseId must NOT release daily claim',
      );
      assert.equal(await isolated.hasFlexDailyNotification('salon-a', 'u-orphan-check', '2026-05-02'), true);
      await isolated.recordRefillPushSucceeded('salon-a', {
        dispatchId: 'disp-atomic-1',
        leaseUntil: acq.leaseUntil,
        userId: 'u-orphan-check',
        flexDaily: { jstDate: '2026-05-02', retryKey: retryKey1 },
      });
      assert.deepEqual((await isolated.getRefillDispatch('salon-a', 'disp-atomic-1')).notifiedUserIds, ['u-orphan-check']);
      assert.equal(
        await isolated.claimFlexDailyNotification('salon-a', {
          userId: 'u-orphan-check',
          jstDate: '2026-05-02',
          dispatchId: 'disp-atomic-1',
          slotId: 'slot-atomic-claim',
          retryKey: retryKey1,
        }),
        'owned_sent',
      );

      // Monotonic lastNotifiedJstDate: older JST date never rolls back a newer lastNotifiedJstDate
      await isolated.saveFlexWaitlist('salon-a', 'u-monotonic', ['holiday_morning'], queryNow);
      await isolated.markFlexWaitlistNotified('salon-a', 'u-monotonic', '2026-05-05', queryNow);
      assert.equal((await isolated.getFlexWaitlist('salon-a', 'u-monotonic', queryNow)).lastNotifiedJstDate, '2026-05-05');
      await isolated.markFlexWaitlistNotified('salon-a', 'u-monotonic', '2026-05-02', queryNow);
      assert.equal(
        (await isolated.getFlexWaitlist('salon-a', 'u-monotonic', queryNow)).lastNotifiedJstDate,
        '2026-05-05',
        'markFlexWaitlistNotified must be monotonically non-decreasing',
      );
      await isolated.claimFlexDailyNotification('salon-a', {
        userId: 'u-monotonic',
        jstDate: '2026-05-02',
        dispatchId: 'disp-mono',
        slotId: 'slot-atomic-claim',
        retryKey: retryKey1,
      });
      await isolated.confirmFlexDailyNotificationSent('salon-a', {
        userId: 'u-monotonic',
        jstDate: '2026-05-02',
        dispatchId: 'disp-mono',
        retryKey: retryKey1,
        now: queryNow,
      });
      assert.equal(
        (await isolated.getFlexWaitlist('salon-a', 'u-monotonic', queryNow)).lastNotifiedJstDate,
        '2026-05-05',
        'confirmFlexDailyNotificationSent must never roll back lastNotifiedJstDate',
      );

      // acquireRefillDispatch with replaceEmptyRecipients replaces empty flex dispatch with newly selected date recipients
      const emptyDisp = await isolated.acquireRefillDispatch('salon-a', 'disp-empty-replace', {
        slotId: 'slot-atomic-claim',
        batchNumber: 2,
        source: 'flex',
        band: 'holiday_morning',
        recipients: [],
      });
      assert.equal(typeof emptyDisp, 'object');
      await isolated.updateRefillDispatch('salon-a', 'disp-empty-replace', emptyDisp.leaseUntil, { releaseLease: true });
      const replacedDisp = await isolated.acquireRefillDispatch('salon-a', 'disp-empty-replace', {
        slotId: 'slot-atomic-claim',
        batchNumber: 2,
        source: 'date',
        recipients: [{ userId: 'u-new-date', menuId: '', menuName: 'Cut', source: 'date' }],
      }, { replaceEmptyRecipients: true });
      assert.equal(typeof replacedDisp, 'object');
      assert.equal(replacedDisp.source, 'date');
      assert.equal(replacedDisp.band, undefined);
      assert.deepEqual(replacedDisp.recipients.map((r) => r.userId), ['u-new-date']);

      // Conditional CAS clearSlotNextBatchPending ignores stale triggerApplicationId
      await isolated.submitApplication('salon-a', {
        applicationId: 'app-cas-new',
        slotId: 'slot-atomic-claim',
        userId: 'u-cas',
        customerName: 'CAS太郎',
        visitType: 'new',
        freeTextMenu: 'カット',
      });
      await isolated.rejectApplication('salon-a', { slotId: 'slot-atomic-claim', applicationId: 'app-cas-new' });
      assert.equal((await isolated.getSlot('salon-a', 'slot-atomic-claim')).nextBatchPendingTriggerId, 'app-cas-new');
      await isolated.clearSlotNextBatchPending('salon-a', 'slot-atomic-claim', 'app-cas-old');
      assert.equal((await isolated.getSlot('salon-a', 'slot-atomic-claim')).nextBatchPendingTriggerId, 'app-cas-new');
      await isolated.clearSlotNextBatchPending('salon-a', 'slot-atomic-claim', 'app-cas-new');
      assert.equal((await isolated.getSlot('salon-a', 'slot-atomic-claim')).nextBatchPendingTriggerId, undefined);

      // Atomic flexWaitlists deletion inside approveApplication transaction (without calling deleteFlexWaitlist)
      await isolated.saveFlexWaitlist('salon-a', 'u-flex', ['holiday_morning'], queryNow);
      await isolated.saveFlexWaitlist('salon-b', 'u-flex', ['holiday_morning'], queryNow);
      await isolated.saveFlexWaitlist('salon-a', 'u-other-keep', ['holiday_morning'], queryNow);
      const approveAtomic = await isolated.approveApplication('salon-a', {
        slotId: 'slot-flex-1',
        applicationId: 'app-flex-1',
      });
      assert.equal(approveAtomic.status, 'approved');
      assert.equal(await isolated.getFlexWaitlist('salon-a', 'u-flex', queryNow), null);
      assert.notEqual(await isolated.getFlexWaitlist('salon-b', 'u-flex', queryNow), null);
      assert.notEqual(await isolated.getFlexWaitlist('salon-a', 'u-other-keep', queryNow), null);

      // Approving an applicant who has NO flexWaitlist succeeds cleanly in transaction
      await isolated.createSlot('salon-a', 'slot-no-flex', { startAt: new Date('2026-05-02T03:00:00Z'), durationMinutes: 30 });
      await isolated.submitApplication('salon-a', {
        applicationId: 'app-no-flex',
        slotId: 'slot-no-flex',
        userId: 'u-never-flex',
        customerName: '通常太郎',
        visitType: 'new',
        freeTextMenu: 'カット',
        source: 'date',
      });
      assert.equal((await isolated.approveApplication('salon-a', {
        slotId: 'slot-no-flex',
        applicationId: 'app-no-flex',
      })).status, 'approved');

      // saveProfileAndFlexWaitlist enforces profile CAS atomically (including same-ms updates and requireProfileAbsent)
      const casNow = new Date('2026-07-01T00:00:00.123Z');
      const initialCasSave = await isolated.saveProfileAndFlexWaitlist(
        'salon-a',
        'u-cas-profile',
        { customerName: '初期ユーザー', visitType: 'new', menuId: 'cut30' },
        ['weekday_morning'],
        casNow,
        { requireProfileAbsent: true, expectedProfileRevisionToken: null },
      );
      assert.equal(initialCasSave.status, 'saved');
      assert.equal(typeof initialCasSave.profile.revisionToken, 'string');
      const profileRev1 = initialCasSave.profile.revisionToken;

      // Duplicate requireProfileAbsent now conflicts with reason: 'profile' without mutating either doc
      const absentConflict = await isolated.saveProfileAndFlexWaitlist(
        'salon-a',
        'u-cas-profile',
        { customerName: '上書き禁止', visitType: 'returning', menuId: 'perm90' },
        ['holiday_evening'],
        casNow,
        { requireProfileAbsent: true, expectedProfileRevisionToken: null },
      );
      assert.deepEqual(absentConflict, { status: 'conflict', reason: 'profile' });

      // Newer upsertWaitlistProfile at the EXACT SAME millisecond rotates revisionToken
      clock = casNow;
      const newerProfile = await isolated.upsertWaitlistProfile('salon-a', 'u-cas-profile', {
        customerName: '最新プロフィール',
        visitType: 'returning',
        menuId: 'perm90',
      });
      assert.equal(newerProfile.updatedAt.getTime(), casNow.getTime());
      assert.notEqual(newerProfile.revisionToken, profileRev1);

      // Stale saveProfileAndFlexWaitlist with old expectedProfileRevisionToken conflicts and does NOT roll back profile or mutate flex
      const staleProfileSave = await isolated.saveProfileAndFlexWaitlist(
        'salon-a',
        'u-cas-profile',
        { customerName: '古いプロフィール', visitType: 'new', menuId: 'cut30' },
        ['holiday_morning'],
        casNow,
        {
          requireExisting: true,
          expectedRevisionToken: initialCasSave.flexWaitlist.revisionToken,
          expectedProfileRevisionToken: profileRev1,
        },
      );
      assert.deepEqual(staleProfileSave, { status: 'conflict', reason: 'profile' });
      const storedAfterConflict = await isolated.getWaitlistProfile('salon-a', 'u-cas-profile');
      assert.equal(storedAfterConflict?.customerName, '最新プロフィール');
      assert.equal(storedAfterConflict?.menuId, 'perm90');
      assert.equal(storedAfterConflict?.revisionToken, newerProfile.revisionToken);
      const flexAfterConflict = await isolated.getFlexWaitlist('salon-a', 'u-cas-profile', casNow);
      assert.deepEqual(flexAfterConflict?.bands, ['weekday_morning']);

      // requireAbsent: true rejects when an active flex record exists, but allows creating a fresh record when absent or expired
      const activeAbsentConflict = await isolated.saveFlexWaitlistWithCondition(
        'salon-a',
        'u-cas-profile',
        ['holiday_evening'],
        { requireAbsent: true, now: casNow },
      );
      assert.deepEqual(activeAbsentConflict, { status: 'conflict' });
      const activeBundledAbsentConflict = await isolated.saveProfileAndFlexWaitlist(
        'salon-a',
        'u-cas-profile',
        { customerName: '別端末上書き禁止', visitType: 'new', menuId: 'cut30' },
        ['holiday_evening'],
        casNow,
        { requireAbsent: true },
      );
      assert.deepEqual(activeBundledAbsentConflict, { status: 'conflict', reason: 'flex_waitlist' });
      assert.equal((await isolated.getWaitlistProfile('salon-a', 'u-cas-profile'))?.customerName, '最新プロフィール');
      assert.deepEqual((await isolated.getFlexWaitlist('salon-a', 'u-cas-profile', casNow))?.bands, ['weekday_morning']);

      // Once expired (expiresAt <= now), requireAbsent: true succeeds and creates a fresh version: 1 record
      const expiredNow = new Date(casNow.getTime() + FLEX_WAITLIST_TTL_DAYS * DAY_MS);
      const afterExpiryAbsent = await isolated.saveFlexWaitlistWithCondition(
        'salon-a',
        'u-cas-profile',
        ['holiday_evening'],
        { requireAbsent: true, now: expiredNow },
      );
      assert.equal(afterExpiryAbsent.status, 'saved');
      assert.equal(afterExpiryAbsent.flexWaitlist.version, 1);
      assert.deepEqual(afterExpiryAbsent.flexWaitlist.bands, ['holiday_evening']);

      // Mutually exclusive requireAbsent + requireExisting throws TypeError
      await assert.rejects(
        isolated.saveFlexWaitlistWithCondition('salon-a', 'u-cas-profile', ['weekday_morning'], {
          requireAbsent: true,
          requireExisting: true,
          now: expiredNow,
        }),
        TypeError,
      );
    });
  });
}
