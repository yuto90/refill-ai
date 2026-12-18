import assert from 'node:assert/strict';
import test from 'node:test';
import { createInMemoryFirestoreAdapter } from '../dist/data/firestore-adapter.js';
import {
  AUTO_CLOSE_BEFORE_START_MINUTES,
  computeSlotAutoCloseAt,
  createStoreAdmin,
  formatSlotAutoClosedStaffMessage,
  formatSlotClosedApplicantMessage,
  parseSlotRegistrationSpec,
  StoreAdminError,
} from '../dist/services/store-admin.js';

test('registers single cancellation slot with lead-time validation and onSlotCreated callback', async () => {
  const now = () => new Date('2026-01-03T00:00:00Z'); // 2026-01-03 09:00 JST
  const repository = createInMemoryFirestoreAdapter(now);
  const createdEvents = [];
  const admin = createStoreAdmin({
    getAdmin: () => repository,
    now,
    onSlotCreated: async (event) => { createdEvents.push(event); },
  });

  // 59 minutes ahead -> rejected as slot_too_close
  await assert.rejects(
    admin.registerSlot('salon-a', { date: '2026-01-03', time: '09:59', durationMinutes: 60 }),
    (error) => error instanceof StoreAdminError && error.code === 'slot_too_close',
  );
  assert.equal(createdEvents.length, 0);

  // Exact 60-minute boundary -> accepted
  const exact = await admin.registerSlot('salon-a', { date: '2026-01-03', time: '10:00', durationMinutes: 60 });
  assert.equal(exact.status, 'created');
  assert.equal(exact.slotId, 'slot-20260103-1000');
  assert.equal(exact.startAt.toISOString(), '2026-01-03T01:00:00.000Z');
  assert.equal(exact.durationMinutes, 60);
  assert.equal(exact.autoCloseAt.toISOString(), '2026-01-03T00:00:00.000Z');
  assert.equal(
    exact.startAt.getTime() - exact.autoCloseAt.getTime(),
    AUTO_CLOSE_BEFORE_START_MINUTES * 60_000,
  );
  assert.equal(createdEvents.length, 1);
  assert.deepEqual(createdEvents[0], {
    tenantId: 'salon-a',
    slotId: 'slot-20260103-1000',
    startAt: exact.startAt,
    durationMinutes: 60,
    autoCloseAt: exact.autoCloseAt,
  });

  // Duplicate registration returns exists and does not re-trigger onSlotCreated
  const dup = await admin.registerSlot('salon-a', { date: '2026-01-03', time: '10:00', durationMinutes: 60 });
  assert.equal(dup.status, 'exists');
  assert.equal(createdEvents.length, 1);
});

test('registers deterministic JST slots and skips duplicate IDs safely', async () => {
  const repository = createInMemoryFirestoreAdapter(() => new Date('2026-01-01T00:00:00Z'));
  const createdIds = [];
  const admin = createStoreAdmin({
    getAdmin: () => repository,
    onSlotCreated: async (event) => { createdIds.push(event.slotId); },
  });
  assert.deepEqual(await admin.registerSlots('salon-a', { date: '2026-01-03', time: '09:00-11:00' }), {
    createdCount: 4, skippedCount: 0,
  });
  assert.deepEqual(await admin.registerSlots('salon-a', {
    date: '2026-01-03', time: '09:00-11:00', durationMinutes: 30,
  }), { createdCount: 0, skippedCount: 4 });
  const slots = await repository.listSlotsByDate('salon-a', '2026-01-03');
  assert.deepEqual(slots.map(({ id }) => id), [
    'slot-20260103-0900', 'slot-20260103-0930', 'slot-20260103-1000', 'slot-20260103-1030',
  ]);
  assert.deepEqual(createdIds, [
    'slot-20260103-0900', 'slot-20260103-0930', 'slot-20260103-1000', 'slot-20260103-1030',
  ]);
  assert.equal(slots[0].startAt.toISOString(), '2026-01-03T00:00:00.000Z');
  assert.deepEqual(await admin.registerSlots('salon-a', { date: '2026-01-03', time: '12:45' }), {
    createdCount: 1, skippedCount: 0,
  });
});

test('validates slot dates, times, ranges, durations and batch limits', async () => {
  const repository = createInMemoryFirestoreAdapter();
  const admin = createStoreAdmin({ getAdmin: () => repository });
  const cases = [
    [{ date: '2026-02-30', time: '09:00' }, 'invalid_date'],
    [{ date: '2026-02-01', time: '24:00' }, 'invalid_time'],
    [{ date: '2026-02-01', time: '09:00-09:00' }, 'invalid_range'],
    [{ date: '2026-02-01', time: '10:00-09:00' }, 'invalid_range'],
    [{ date: '2026-02-01', time: '09:00-11:00', durationMinutes: 14 }, 'invalid_duration'],
    [{ date: '2026-02-01', time: '00:00-24:00', durationMinutes: 15 }, 'invalid_time'],
    [{ date: '2026-02-01', time: '00:00-12:15', durationMinutes: 15 }, 'too_many_slots'],
  ];
  for (const [input, code] of cases) {
    await assert.rejects(admin.registerSlots('salon-a', input), (error) =>
      error instanceof StoreAdminError && error.code === code);
  }
});

test('cancels and auto-closes slots, reports applicants, and aligns with auto-close notification wording', async () => {
  const now = () => new Date('2026-01-01T00:00:00Z');
  const repository = createInMemoryFirestoreAdapter(now);
  const cancelledEvents = [];
  const admin = createStoreAdmin({
    getAdmin: () => repository,
    now,
    onSlotCancelled: async (event) => { cancelledEvents.push(event); },
  });

  await admin.registerSlot('salon-a', { date: '2026-01-03', time: '10:00', durationMinutes: 60 });
  await admin.registerSlot('salon-a', { date: '2026-01-03', time: '12:00', durationMinutes: 45 });
  await admin.registerSlot('salon-a', { date: '2026-01-03', time: '14:00', durationMinutes: 30 });

  await repository.submitApplication('salon-a', {
    applicationId: 'app-1',
    slotId: 'slot-20260103-1000',
    userId: 'U_APP_1',
    customerName: '山田花子',
    visitType: 'returning',
    freeTextMenu: 'カット',
  });
  await repository.submitApplication('salon-a', {
    applicationId: 'app-2',
    slotId: 'slot-20260103-1000',
    userId: 'U_APP_2',
    customerName: '鈴木一郎',
    visitType: 'new',
    freeTextMenu: 'カラー',
  });

  // Staff cancels slot recruitment
  const cancelRes = await admin.cancelSlot('salon-a', 'slot-20260103-1000');
  assert.equal(cancelRes.status, 'closed');
  assert.equal(cancelRes.slot.closedReason, 'staff_cancelled');
  assert.deepEqual(cancelRes.applications.map((a) => a.userId), ['U_APP_1', 'U_APP_2']);
  assert.equal(cancelledEvents.length, 1);
  assert.equal(cancelledEvents[0].reason, 'staff_cancelled');

  // Idempotent second cancel does not re-trigger callback
  const cancelDup = await admin.cancelSlot('salon-a', 'slot-20260103-1000');
  assert.equal(cancelDup.status, 'already_closed');
  assert.equal(cancelledEvents.length, 1);

  // Closed slot cannot be blocked/resumed
  assert.deepEqual(await admin.setSlotBlocked('salon-a', 'slot-20260103-1000', true), { status: 'closed' });

  // Auto-close slot 1h before start
  const autoCloseRes = await admin.autoCloseSlot('salon-a', 'slot-20260103-1200');
  assert.equal(autoCloseRes.status, 'closed');
  assert.equal(autoCloseRes.slot.closedReason, 'auto_closed');
  assert.equal(cancelledEvents.length, 2);
  assert.equal(cancelledEvents[1].reason, 'auto_closed');

  // Approved/reserved slot cannot be cancelled
  await repository.submitApplication('salon-a', {
    applicationId: 'app-3',
    slotId: 'slot-20260103-1400',
    userId: 'U_APP_3',
    customerName: '佐藤次郎',
    visitType: 'returning',
    freeTextMenu: 'トリートメント',
  });
  await repository.approveApplication('salon-a', { slotId: 'slot-20260103-1400', applicationId: 'app-3' });
  assert.equal((await admin.cancelSlot('salon-a', 'slot-20260103-1400')).status, 'already_reserved');

  // Message wording checks
  const sampleSlot = { startAt: new Date('2026-01-03T01:00:00Z'), durationMinutes: 60 };
  assert.equal(computeSlotAutoCloseAt(sampleSlot.startAt).toISOString(), '2026-01-03T00:00:00.000Z');
  const applicantMsg = formatSlotClosedApplicantMessage(sampleSlot);
  assert.match(applicantMsg, /1\/3 10:00〜11:00/);
  assert.match(applicantMsg, /埋まりました/);
  assert.match(applicantMsg, /募集を終了/);
  const staffAutoClosedMsg = formatSlotAutoClosedStaffMessage(sampleSlot);
  assert.match(staffAutoClosedMsg, /1\/3 10:00〜11:00/);
  assert.match(staffAutoClosedMsg, /誰も決まらず募集が終わりました/);
});

test('adds retry-safe menus and builds daily slot/application/waitlist summary without reservations', async () => {
  const now = () => new Date('2026-01-01T00:00:00Z');
  const repository = createInMemoryFirestoreAdapter(now);
  const admin = createStoreAdmin({ getAdmin: () => repository, now });
  const menu = await admin.addMenu('salon-a', {
    name: '  Cut  ', durationMinutes: 45, menuId: 'request-123',
  });
  assert.equal(menu.menuId, 'menu-request-123');
  assert.deepEqual(menu.menu, { name: 'Cut', durationMinutes: 45, active: true });
  assert.equal((await admin.addMenu('salon-a', {
    name: 'Cut', durationMinutes: 45, menuId: 'request-123',
  })).status, 'exists');
  await assert.rejects(admin.addMenu('salon-a', { name: '  ', durationMinutes: 30 }), (error) =>
    error instanceof StoreAdminError && error.code === 'invalid_menu_name');
  await assert.rejects(admin.addMenu('salon-a', { name: 'Cut', durationMinutes: 481 }), (error) =>
    error instanceof StoreAdminError && error.code === 'invalid_duration');
  await assert.rejects(admin.addMenu('salon-a', {
    name: 'Cut', durationMinutes: 30, menuId: '../unsafe',
  }), (error) => error instanceof StoreAdminError && error.code === 'invalid_menu_id');

  await admin.registerSlot('salon-a', { date: '2026-01-03', time: '09:00', durationMinutes: 60 });
  await admin.registerSlot('salon-a', { date: '2026-01-03', time: '11:00', durationMinutes: 30 });
  await repository.submitApplication('salon-a', {
    applicationId: 'app-open-1',
    slotId: 'slot-20260103-0900',
    userId: 'U_C1',
    customerName: 'テスト太郎',
    visitType: 'new',
    freeTextMenu: 'カット希望',
  });
  await repository.submitApplication('salon-a', {
    applicationId: 'app-open-2',
    slotId: 'slot-20260103-0900',
    userId: 'U_C2',
    customerName: 'テスト花子',
    visitType: 'returning',
    freeTextMenu: 'カラー希望',
  });
  await repository.createWaitlist('salon-a', 'w-free-1', {
    targetDate: '2026-01-03',
    userId: 'U_W1',
    freeTextMenu: 'カット',
  });

  assert.deepEqual(await admin.setMenuActive('salon-a', menu.menuId, false), {
    status: 'updated', menu: { name: 'Cut', durationMinutes: 45, active: false },
  });
  assert.deepEqual(await admin.setSlotBlocked('salon-a', 'slot-20260103-1100', true), { status: 'updated' });

  const summary = await admin.getDailyScheduleSummary('salon-a', '2026-01-03');
  assert.equal('reservations' in summary, false);
  assert.equal(summary.openCount, 1);
  assert.equal(summary.blockedCount, 1);
  assert.equal(summary.reservedCount, 0);
  assert.equal(summary.closedCount, 0);
  assert.equal(summary.reviewingApplicationCount, 1);
  assert.equal(summary.queuedApplicationCount, 1);
  assert.equal(summary.totalApplicationCount, 2);
  assert.equal(summary.waitingCount, 1);
  assert.equal(summary.slotStatuses[0].activeApplicationCount, 2);
});

test('supports optional menu priceYen validation, update, clear, and idempotent monthlyStats slotsPosted counting', async () => {
  const now = () => new Date('2026-04-01T00:00:00Z');
  const repository = createInMemoryFirestoreAdapter(now);
  const admin = createStoreAdmin({ getAdmin: () => repository, now });

  // Add menu with priceYen, with 0 yen, and without priceYen
  const priced = await admin.addMenu('salon-a', {
    name: 'カット', durationMinutes: 60, menuId: 'cut', priceYen: 8800,
  });
  assert.deepEqual(priced.menu, { name: 'カット', durationMinutes: 60, active: true, priceYen: 8800 });

  const zero = await admin.addMenu('salon-a', {
    name: '相談', durationMinutes: 30, menuId: 'consult', priceYen: 0,
  });
  assert.deepEqual(zero.menu, { name: '相談', durationMinutes: 30, active: true, priceYen: 0 });

  const unpriced = await admin.addMenu('salon-a', {
    name: 'カラー', durationMinutes: 90, menuId: 'color', priceYen: null,
  });
  assert.deepEqual(unpriced.menu, { name: 'カラー', durationMinutes: 90, active: true });
  assert.equal('priceYen' in unpriced.menu, false);

  // Invalid priceYen rejected with StoreAdminError('invalid_price')
  for (const badPrice of [-1, 100.5, 1_000_001, NaN, Infinity, '8800']) {
    await assert.rejects(
      admin.addMenu('salon-a', { name: '不正', durationMinutes: 30, priceYen: badPrice }),
      (error) => error instanceof StoreAdminError && error.code === 'invalid_price',
    );
    await assert.rejects(
      admin.updateMenu('salon-a', 'menu-cut', { priceYen: badPrice }),
      (error) => error instanceof StoreAdminError && error.code === 'invalid_price',
    );
  }

  // Update and clear priceYen while preserving active status
  assert.deepEqual(await admin.updateMenu('salon-a', 'menu-cut', { priceYen: 9500 }), {
    status: 'updated',
    menu: { name: 'カット', durationMinutes: 60, active: true, priceYen: 9500 },
  });
  assert.deepEqual(await admin.updateMenu('salon-a', 'menu-cut', { active: false }), {
    status: 'updated',
    menu: { name: 'カット', durationMinutes: 60, active: false, priceYen: 9500 },
  });
  const cleared = await admin.updateMenu('salon-a', 'menu-cut', { priceYen: null });
  assert.deepEqual(cleared, {
    status: 'updated',
    menu: { name: 'カット', durationMinutes: 60, active: false },
  });
  assert.equal('priceYen' in cleared.menu, false);
  assert.deepEqual(await admin.updateMenu('salon-a', 'menu-missing', { priceYen: 5000 }), {
    status: 'not_found',
  });

  // Slot registration increments monthlyStats.slotsPosted once even on duplicate registerSlot
  assert.equal((await admin.registerSlot('salon-a', { date: '2026-04-02', time: '10:00', durationMinutes: 60 })).status, 'created');
  assert.equal((await admin.registerSlot('salon-a', { date: '2026-04-02', time: '10:00', durationMinutes: 60 })).status, 'exists');
  assert.equal((await repository.getMonthlyReport('salon-a', '2026-04')).slotsPosted, 1);
});

test('registerSlot persists and returns ignoreDurationFilter (default false, explicit false, true) with backward compatibility', async () => {
  const now = () => new Date('2026-05-01T00:00:00Z'); // 2026-05-01 09:00 JST
  const repository = createInMemoryFirestoreAdapter(now);
  const admin = createStoreAdmin({ getAdmin: () => repository, now });

  // 1. Omitted -> defaults to false, stored without ignoreDurationFilter: true
  const defaultRes = await admin.registerSlot('salon-a', {
    date: '2026-05-01',
    time: '11:00',
    durationMinutes: 60,
  });
  assert.equal(defaultRes.status, 'created');
  assert.equal(defaultRes.ignoreDurationFilter, false);
  const defaultStored = await repository.getSlot('salon-a', defaultRes.slotId);
  assert.equal(defaultStored?.ignoreDurationFilter, undefined);

  // 2. Explicit false -> returns false, stored without ignoreDurationFilter: true
  const falseRes = await admin.registerSlot('salon-a', {
    date: '2026-05-01',
    time: '12:00',
    durationMinutes: 60,
    ignoreDurationFilter: false,
  });
  assert.equal(falseRes.status, 'created');
  assert.equal(falseRes.ignoreDurationFilter, false);
  const falseStored = await repository.getSlot('salon-a', falseRes.slotId);
  assert.equal(falseStored?.ignoreDurationFilter, undefined);

  // 3. Explicit true -> returns true and persists ignoreDurationFilter: true across getSlot/listSlotsByDate/listOpenSlots
  const trueRes = await admin.registerSlot('salon-a', {
    date: '2026-05-01',
    time: '13:00',
    durationMinutes: 45,
    ignoreDurationFilter: true,
  });
  assert.equal(trueRes.status, 'created');
  assert.equal(trueRes.ignoreDurationFilter, true);
  const trueStored = await repository.getSlot('salon-a', trueRes.slotId);
  assert.equal(trueStored?.ignoreDurationFilter, true);

  const byDate = await repository.listSlotsByDate('salon-a', '2026-05-01');
  const byDateTrue = byDate.find((s) => s.id === trueRes.slotId);
  const byDateDefault = byDate.find((s) => s.id === defaultRes.slotId);
  assert.equal(byDateTrue?.ignoreDurationFilter, true);
  assert.equal(byDateDefault?.ignoreDurationFilter, undefined);

  const openSlots = await repository.listOpenSlots('salon-a', { fromDate: '2026-05-01', toDate: '2026-05-01' });
  assert.equal(openSlots.find((s) => s.id === trueRes.slotId)?.ignoreDurationFilter, true);

  // 4. Non-boolean ignoreDurationFilter throws TypeError
  await assert.rejects(
    admin.registerSlot('salon-a', {
      date: '2026-05-01',
      time: '14:00',
      durationMinutes: 60,
      ignoreDurationFilter: 'true',
    }),
    TypeError,
  );

  // 5. parseSlotRegistrationSpec enforces identical date/time/duration/lead-time validation
  const spec = parseSlotRegistrationSpec(
    { date: '2026-05-01', time: '10:00', durationMinutes: 60 },
    { now: now(), requireLeadTime: true },
  );
  assert.equal(spec.slotId, 'slot-20260501-1000');
  assert.throws(
    () => parseSlotRegistrationSpec(
      { date: '2026-05-01', time: '09:59', durationMinutes: 60 },
      { now: now(), requireLeadTime: true },
    ),
    (err) => err instanceof StoreAdminError && err.code === 'slot_too_close',
  );
});
