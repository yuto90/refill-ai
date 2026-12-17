import assert from 'node:assert/strict';
import test from 'node:test';
import { createInMemoryFirestoreAdapter } from '../dist/data/firestore-adapter.js';
import { DEFAULT_APPLICATION_TIMEOUT_MINUTES } from '../dist/data/types.js';
import {
  APPLICATION_REVIEW_TIMEOUT_ENV_KEY,
  buildBookingConfirmedCard,
  buildFlexWaitlistRegisterUri,
  createApplicationFlow,
  resolveApplicationTimeoutMinutes,
} from '../dist/services/application-flow.js';
import { MAX_STAFF_RECIPIENTS } from '../dist/services/staff-notifier.js';

function createFixture({
  initialTime = '2026-12-15T01:00:00Z', // 2026-12-15 10:00 JST
  env = {
    LINE_TENANT_STAFF_USER_IDS_SALON_A: 'U_STAFF_1, U_STAFF_2, U_STAFF_3, U_STAFF_4, U_STAFF_5, U_STAFF_6',
    LINE_TENANT_STAFF_USER_IDS_SALON_B: 'U_STAFF_B1',
  },
  reviewTimeoutMinutes,
  leadMinutes,
  pushImpl,
  scheduleImpl,
  nextBatchImpl,
} = {}) {
  let clock = new Date(initialTime);
  const store = createInMemoryFirestoreAdapter(() => clock);
  const pushed = [];
  const scheduledTimeouts = [];
  const nextBatchCalls = [];
  const errors = [];

  const pushMessage = async (tenantId, userId, messages, retryKey) => {
    if (pushImpl) await pushImpl(tenantId, userId, messages, retryKey);
    pushed.push({ tenantId, userId, messages, retryKey });
  };
  const scheduleApplicationTimeout = async (input) => {
    if (scheduleImpl) await scheduleImpl(input);
    scheduledTimeouts.push(input);
  };
  const enqueueNextRefillBatch = async (input) => {
    if (nextBatchImpl) await nextBatchImpl(input);
    nextBatchCalls.push(input);
  };

  const mergedEnv = {
    LINE_TENANT_LIFF_ID_SALON_A: '2000000001-SalonALiff',
    LINE_TENANT_LIFF_ID_SALON_B: '2000000002-SalonBLiff',
    ...env,
  };

  const flow = createApplicationFlow({
    getStore: () => store,
    pushMessage,
    scheduleApplicationTimeout,
    enqueueNextRefillBatch,
    reviewTimeoutMinutes,
    leadMinutes,
    now: () => clock,
    env: mergedEnv,
    logError: (msg) => { errors.push(msg); },
  });

  const setClock = (date) => {
    clock = date instanceof Date ? date : new Date(date);
  };
  const advanceMinutes = (minutes) => {
    clock = new Date(clock.getTime() + minutes * 60_000);
  };

  const staffPushes = (tenantId = 'salon-a') =>
    pushed.filter((p) => p.tenantId === tenantId && p.userId.startsWith('U_STAFF_'));
  const customerPushes = (userId) =>
    pushed.filter((p) => p.userId === userId);

  return {
    store,
    flow,
    pushed,
    scheduledTimeouts,
    nextBatchCalls,
    errors,
    setClock,
    advanceMinutes,
    getClock: () => clock,
    staffPushes,
    customerPushes,
  };
}

test('resolveApplicationTimeoutMinutes defaults to 30m with configurable override and exposes no handleEvent webhook API', () => {
  const f = createFixture();
  assert.equal('handleEvent' in f.flow, false);
  assert.equal(DEFAULT_APPLICATION_TIMEOUT_MINUTES, 30);
  assert.equal(resolveApplicationTimeoutMinutes({ env: {} }), 30);
  assert.equal(resolveApplicationTimeoutMinutes({ env: { [APPLICATION_REVIEW_TIMEOUT_ENV_KEY]: '030' } }), 30);
  assert.equal(resolveApplicationTimeoutMinutes({ env: { [APPLICATION_REVIEW_TIMEOUT_ENV_KEY]: ' 030 ' } }), 30);
  assert.equal(resolveApplicationTimeoutMinutes({ env: { [APPLICATION_REVIEW_TIMEOUT_ENV_KEY]: '45' } }), 45);
  assert.equal(resolveApplicationTimeoutMinutes({
    reviewTimeoutMinutes: 15,
    env: { [APPLICATION_REVIEW_TIMEOUT_ENV_KEY]: '45' },
  }), 15);

  for (const invalid of ['0', '-10', '30.5', 'abc']) {
    assert.throws(
      () => resolveApplicationTimeoutMinutes({ env: { [APPLICATION_REVIEW_TIMEOUT_ENV_KEY]: invalid } }),
      RangeError,
    );
  }
  assert.throws(() => resolveApplicationTimeoutMinutes({ reviewTimeoutMinutes: 0 }), RangeError);
});

test('handles timeout promotion, custom review timeout, and next refill batch trigger when all applicants are exhausted', async () => {
  const f = createFixture({
    env: {
      LINE_TENANT_STAFF_USER_IDS_SALON_A: 'U_STAFF_1',
      [APPLICATION_REVIEW_TIMEOUT_ENV_KEY]: '15',
    },
  });
  assert.equal(f.flow.timeoutMinutes, 15);
  const slotStart = new Date('2026-12-15T06:00:00Z'); // 15:00 JST (5h ahead)
  await f.store.createSlot('salon-a', 'slot-exhaust', { startAt: slotStart, durationMinutes: 30 });
  await f.store.upsertWaitlistProfile('salon-a', 'U_A1', {
    customerName: '応募者A', visitType: 'new', freeTextMenu: 'カット',
  });
  await f.store.upsertWaitlistProfile('salon-a', 'U_A2', {
    customerName: '応募者B', visitType: 'returning', freeTextMenu: 'カラー',
  });
  await f.store.upsertWaitlistProfile('salon-a', 'U_B1', {
    customerName: '次バッチ応募者C', visitType: 'new', freeTextMenu: 'パーマ',
  });

  const s1 = await f.flow.submitApplication({ tenantId: 'salon-a', slotId: 'slot-exhaust', userId: 'U_A1' });
  const s2 = await f.flow.submitApplication({ tenantId: 'salon-a', slotId: 'slot-exhaust', userId: 'U_A2' });
  assert.equal(s1.status, 'submitted');
  assert.equal(s2.status, 'submitted');
  assert.equal(f.scheduledTimeouts.length, 1);
  assert.equal(f.scheduledTimeouts[0].timeoutMinutes, 15);
  assert.deepEqual(
    f.scheduledTimeouts[0].reviewDeadlineAt,
    new Date(f.getClock().getTime() + 15 * 60_000),
  );
  const app1Id = s1.application.id;
  const app2Id = s2.application.id;

  // Before 15m deadline -> not_due
  f.advanceMinutes(14);
  const earlyTimeout = await f.flow.handleApplicationTimeout({
    tenantId: 'salon-a', slotId: 'slot-exhaust', applicationId: app1Id,
  });
  assert.equal(earlyTimeout.status, 'not_due');
  assert.equal(f.scheduledTimeouts.length, 1);

  // At 15m deadline -> promotes A2 with 15m deadline; no push to A1 yet; no next batch yet
  f.advanceMinutes(1);
  const timeout1 = await f.flow.handleApplicationTimeout({
    tenantId: 'salon-a', slotId: 'slot-exhaust', applicationId: app1Id,
  });
  assert.equal(timeout1.status, 'promoted');
  assert.equal(timeout1.nextApplication.id, app2Id);
  assert.equal(f.nextBatchCalls.length, 0);
  assert.equal(f.customerPushes('U_A1').length, 0);
  assert.equal(f.scheduledTimeouts.length, 2);
  assert.deepEqual(
    f.scheduledTimeouts[1].reviewDeadlineAt,
    new Date(f.getClock().getTime() + 15 * 60_000),
  );

  // Timeout A2 after 15m -> queue exhausted -> triggers enqueueNextRefillBatch callback
  f.advanceMinutes(15);
  const timeout2 = await f.flow.handleApplicationTimeout({
    tenantId: 'salon-a', slotId: 'slot-exhaust', applicationId: app2Id,
  });
  assert.equal(timeout2.status, 'exhausted');
  assert.equal(timeout2.nextBatchRequested, true);
  assert.deepEqual(f.nextBatchCalls, [{
    tenantId: 'salon-a',
    slotId: 'slot-exhaust',
    reason: 'applicants_exhausted',
    triggerApplicationId: app2Id,
    targetBatchNumber: 1,
  }]);
  assert.equal(f.customerPushes('U_A1').length, 0);
  assert.equal(f.customerPushes('U_A2').length, 0);

  // Next-batch applicant arrives -> immediately promoted to reviewing and sent to staff
  const s3 = await f.flow.submitApplication({ tenantId: 'salon-a', slotId: 'slot-exhaust', userId: 'U_B1' });
  assert.equal(s3.status, 'submitted');
  assert.equal(s3.promotedToReview, true);
  assert.equal(f.staffPushes('salon-a').length, 3);
  assert.equal(f.scheduledTimeouts.length, 3);
});

test('auto-closes open slot 1 hour before start, notifies staff "誰も決まらず募集が終わりました", and notifies all applicants (idempotent & skips reserved)', async () => {
  const f = createFixture({
    initialTime: '2026-12-15T03:00:00Z', // 12:00 JST
    env: { LINE_TENANT_STAFF_USER_IDS_SALON_A: 'U_STAFF_1, U_STAFF_2' },
  });
  const slotStart = new Date('2026-12-15T05:00:00Z'); // 14:00 JST -> auto-close at 13:00 JST (04:00Z)
  await f.store.createSlot('salon-a', 'slot-open', { startAt: slotStart, durationMinutes: 60 });
  await f.store.createSlot('salon-a', 'slot-empty', { startAt: slotStart, durationMinutes: 30 });
  await f.store.createSlot('salon-a', 'slot-reserved', { startAt: slotStart, durationMinutes: 30 });

  await f.store.upsertWaitlistProfile('salon-a', 'U_C1', {
    customerName: '応募者1', visitType: 'new', freeTextMenu: 'カット',
  });
  await f.store.upsertWaitlistProfile('salon-a', 'U_C2', {
    customerName: '応募者2', visitType: 'returning', freeTextMenu: 'カラー',
  });
  await f.store.upsertWaitlistProfile('salon-a', 'U_C3', {
    customerName: '当選者', visitType: 'new', freeTextMenu: 'カット',
  });

  // slot-open: C1 rejected, C2 still reviewing at auto-close time
  const c1 = await f.flow.submitApplication({ tenantId: 'salon-a', slotId: 'slot-open', userId: 'U_C1' });
  await f.flow.submitApplication({ tenantId: 'salon-a', slotId: 'slot-open', userId: 'U_C2' });
  await f.flow.rejectApplication({
    tenantId: 'salon-a', slotId: 'slot-open', applicationId: c1.application.id, staffUserId: 'U_STAFF_1',
  });

  // slot-reserved: C3 approved before deadline
  const c3 = await f.flow.submitApplication({ tenantId: 'salon-a', slotId: 'slot-reserved', userId: 'U_C3' });
  await f.flow.approveApplication({
    tenantId: 'salon-a', slotId: 'slot-reserved', applicationId: c3.application.id, staffUserId: 'U_STAFF_1',
  });

  // Before 13:00 JST (12:59 JST): not_due
  f.setClock('2026-12-15T03:59:00Z');
  const earlyClose = await f.flow.handleSlotAutoClose({ tenantId: 'salon-a', slotId: 'slot-open' });
  assert.equal(earlyClose.status, 'not_due');
  assert.equal((await f.store.getSlot('salon-a', 'slot-open')).status, 'open');

  // At 13:00 JST (exactly 1 hour before start): closes slot-open and notifies staff + C1 (rejected) + C2 (closed)
  f.setClock('2026-12-15T04:00:00Z');
  const staffBefore = f.staffPushes('salon-a').length;
  const closed = await f.flow.handleSlotAutoClose({ tenantId: 'salon-a', slotId: 'slot-open' });
  assert.equal(closed.status, 'closed');
  assert.equal((await f.store.getSlot('salon-a', 'slot-open')).status, 'closed');
  assert.equal((await f.store.getSlot('salon-a', 'slot-open')).closedReason, 'auto_closed');

  const newStaffPushes = f.staffPushes('salon-a').slice(staffBefore);
  assert.equal(newStaffPushes.length, 2);
  assert.match(newStaffPushes[0].messages[0].text, /誰も決まらず募集が終わりました/);
  assert.match(newStaffPushes[0].messages[0].text, /12\/15 14:00〜15:00/);

  for (const uid of ['U_C1', 'U_C2']) {
    const msgs = f.customerPushes(uid);
    assert.equal(msgs.length, 1);
    assert.match(msgs[0].messages[0].text, /募集を終了しました/);
  }

  // Repeat call is idempotent (no extra notifications)
  const repeatClose = await f.flow.handleSlotAutoClose({ tenantId: 'salon-a', slotId: 'slot-open' });
  assert.equal(repeatClose.status, 'already_closed');
  assert.equal(f.staffPushes('salon-a').length, staffBefore + 2);
  assert.equal(f.customerPushes('U_C1').length, 1);

  // Even when 0 applicants applied (slot-empty), staff still receives "誰も決まらず募集が終わりました"
  const emptyClosed = await f.flow.handleSlotAutoClose({ tenantId: 'salon-a', slotId: 'slot-empty' });
  assert.equal(emptyClosed.status, 'closed');
  assert.equal(f.staffPushes('salon-a').length, staffBefore + 4);
  assert.match(f.staffPushes('salon-a').at(-1).messages[0].text, /誰も決まらず募集が終わりました/);

  // Reserved slot is skipped without notifying staff or customers
  const reservedClose = await f.flow.handleSlotAutoClose({ tenantId: 'salon-a', slotId: 'slot-reserved' });
  assert.equal(reservedClose.status, 'already_reserved');
  assert.equal(f.staffPushes('salon-a').length, staffBefore + 4);
});

test('handles concurrent approve vs reject cleanly without duplicate notifications', async () => {
  const f = createFixture({
    env: { LINE_TENANT_STAFF_USER_IDS_SALON_A: 'U_STAFF_1, U_STAFF_2' },
  });
  const slotStart = new Date('2026-12-15T05:00:00Z');
  await f.store.createSlot('salon-a', 'slot-race', { startAt: slotStart, durationMinutes: 30 });
  await f.store.upsertWaitlistProfile('salon-a', 'U_E1', {
    customerName: 'エッジ太郎', visitType: 'new', freeTextMenu: 'カット',
  });

  const sub = await f.flow.submitApplication({ tenantId: 'salon-a', slotId: 'slot-race', userId: 'U_E1' });
  assert.equal(sub.status, 'submitted');
  const appId = sub.application.id;

  const [okRes, rejRes] = await Promise.all([
    f.flow.approveApplication({ tenantId: 'salon-a', slotId: 'slot-race', applicationId: appId, staffUserId: 'U_STAFF_1' }),
    f.flow.rejectApplication({ tenantId: 'salon-a', slotId: 'slot-race', applicationId: appId, staffUserId: 'U_STAFF_2' }),
  ]);
  const finalApp = await f.store.getApplication('salon-a', appId);
  if (finalApp.status === 'approved') {
    assert.equal(okRes.status, 'approved');
    assert.equal(rejRes.status, 'slot_closed');
    assert.equal(f.customerPushes('U_E1').length, 1);
  } else {
    assert.equal(finalApp.status, 'rejected');
    assert.equal(rejRes.status, 'exhausted');
    assert.equal(okRes.status, 'not_reviewing');
    assert.equal(f.customerPushes('U_E1').length, 0);
  }
});

test('direct getApplyContext returns eligibility, slot, profile, menuName, and unavailable reasons', async () => {
  const f = createFixture({
    initialTime: '2026-12-15T01:00:00Z', // 10:00 JST
  });
  const futureStart = new Date('2026-12-15T05:00:00Z'); // 14:00 JST (4h ahead)
  const soonStart = new Date('2026-12-15T01:45:00Z'); // 10:45 JST (45m ahead < 60m)
  await f.store.createMenu('salon-a', 'cut', { name: 'カット', durationMinutes: 45 });
  await f.store.createSlot('salon-a', 'slot-open', { startAt: futureStart, durationMinutes: 45 });
  await f.store.createSlot('salon-a', 'slot-soon', { startAt: soonStart, durationMinutes: 30 });
  await f.store.createSlot('salon-a', 'slot-closed', { startAt: futureStart, durationMinutes: 30 });
  await f.store.closeSlot('salon-a', { slotId: 'slot-closed', reason: 'staff_cancelled' });
  await f.store.createSlot('salon-a', 'slot-blocked', { startAt: futureStart, durationMinutes: 30 });
  await f.store.setSlotBlocked('salon-a', 'slot-blocked', true);

  await f.store.upsertWaitlistProfile('salon-a', 'U_CUST_1', {
    customerName: '山田 花子',
    visitType: 'new',
    menuId: 'cut',
  });

  // 1. Eligible with saved profile + resolved menuName
  const eligible = await f.flow.getApplyContext({
    tenantId: 'salon-a',
    slotId: 'slot-open',
    userId: 'U_CUST_1',
  });
  assert.equal(eligible.canApply, true);
  assert.equal(eligible.slotId, 'slot-open');
  assert.equal(eligible.slot.status, 'open');
  assert.equal(eligible.durationMinutes, 45);
  assert.equal(eligible.timeRange, '12/15 14:00〜14:45');
  assert.equal(eligible.profile.customerName, '山田 花子');
  assert.equal(eligible.menuName, 'カット');

  // 2. Profile missing on open slot -> profile_required (slot info still returned)
  const noProfile = await f.flow.getApplyContext({
    tenantId: 'salon-a',
    slotId: 'slot-open',
    userId: 'U_NEW_USER',
  });
  assert.equal(noProfile.canApply, false);
  assert.equal(noProfile.reason, 'profile_required');
  assert.equal(noProfile.slot?.status, 'open');
  assert.equal(noProfile.profile, undefined);

  // 3. Nonexistent & invalid slotId -> slot_not_found (saved profile still returned)
  const missingSlot = await f.flow.getApplyContext({
    tenantId: 'salon-a',
    slotId: 'slot-does-not-exist',
    userId: 'U_CUST_1',
  });
  assert.equal(missingSlot.canApply, false);
  assert.equal(missingSlot.reason, 'slot_not_found');
  assert.equal(missingSlot.profile?.customerName, '山田 花子');
  assert.equal(missingSlot.menuName, 'カット');

  const invalidSlot = await f.flow.getApplyContext({
    tenantId: 'salon-a',
    slotId: 'bad/slot/id',
    userId: 'U_CUST_1',
  });
  assert.equal(invalidSlot.canApply, false);
  assert.equal(invalidSlot.reason, 'slot_not_found');

  // 4. Too close (< 60m lead time) -> too_close
  const tooClose = await f.flow.getApplyContext({
    tenantId: 'salon-a',
    slotId: 'slot-soon',
    userId: 'U_CUST_1',
  });
  assert.equal(tooClose.canApply, false);
  assert.equal(tooClose.reason, 'too_close');
  assert.equal(tooClose.slot?.status, 'open');

  // 5. Closed / blocked slot -> slot_closed
  const closedCtx = await f.flow.getApplyContext({
    tenantId: 'salon-a',
    slotId: 'slot-closed',
    userId: 'U_CUST_1',
  });
  assert.equal(closedCtx.canApply, false);
  assert.equal(closedCtx.reason, 'slot_closed');
  assert.equal(closedCtx.slot?.closedReason, 'staff_cancelled');

  const blockedCtx = await f.flow.getApplyContext({
    tenantId: 'salon-a',
    slotId: 'slot-blocked',
    userId: 'U_CUST_1',
  });
  assert.equal(blockedCtx.canApply, false);
  assert.equal(blockedCtx.reason, 'slot_closed');

  // 6. Already applied -> already_applied with existingApplication
  const sub = await f.flow.submitApplication({
    tenantId: 'salon-a',
    slotId: 'slot-open',
    userId: 'U_CUST_1',
  });
  assert.equal(sub.status, 'submitted');

  const already = await f.flow.getApplyContext({
    tenantId: 'salon-a',
    slotId: 'slot-open',
    userId: 'U_CUST_1',
  });
  assert.equal(already.canApply, false);
  assert.equal(already.reason, 'already_applied');
  assert.equal(already.existingApplication?.id, sub.application.id);
  assert.equal(already.existingApplication?.status, 'reviewing');
});

test('direct submitApplication validates/saves profiles and approveApplication exclusively confirms winner and bulk-notifies all other applicants', async () => {
  const f = createFixture();
  const slotStart = new Date('2026-12-15T05:00:00Z'); // 14:00 JST
  await f.store.createMenu('salon-a', 'cut', { name: 'カット', durationMinutes: 45 });
  await f.store.createMenu('salon-a', 'inactive', { name: '休止メニュー', durationMinutes: 30, active: false });
  await f.store.createSlot('salon-a', 'slot-direct-1', { startAt: slotStart, durationMinutes: 45 });
  // salon-b has 0 active menus (free-text mode)
  await f.store.createSlot('salon-b', 'slot-freetext-1', { startAt: slotStart, durationMinutes: 30 });

  // Without saved profile and without profile override -> profile_required
  const noProf = await f.flow.submitApplication({
    tenantId: 'salon-a',
    slotId: 'slot-direct-1',
    userId: 'U_D1',
  });
  assert.equal(noProf.status, 'profile_required');

  // Profile validation against store with active menus
  const badName = await f.flow.submitApplication({
    tenantId: 'salon-a',
    slotId: 'slot-direct-1',
    userId: 'U_D1',
    profile: { customerName: '   ', visitType: 'new', menuId: 'cut' },
  });
  assert.deepEqual(badName, { status: 'invalid_profile', code: 'invalid_customer_name' });

  const conflict = await f.flow.submitApplication({
    tenantId: 'salon-a',
    slotId: 'slot-direct-1',
    userId: 'U_D1',
    profile: { customerName: '田中 一郎', visitType: 'new', menuId: 'cut', freeTextMenu: 'カット' },
  });
  assert.deepEqual(conflict, { status: 'invalid_profile', code: 'menu_or_free_text_conflict' });

  const freeTextNotAllowed = await f.flow.submitApplication({
    tenantId: 'salon-a',
    slotId: 'slot-direct-1',
    userId: 'U_D1',
    profile: { customerName: '田中 一郎', visitType: 'new', freeTextMenu: 'カット希望' },
  });
  assert.deepEqual(freeTextNotAllowed, { status: 'invalid_profile', code: 'menu_required' });

  const inactiveMenu = await f.flow.submitApplication({
    tenantId: 'salon-a',
    slotId: 'slot-direct-1',
    userId: 'U_D1',
    profile: { customerName: '田中 一郎', visitType: 'new', menuId: 'inactive' },
  });
  assert.deepEqual(inactiveMenu, { status: 'invalid_profile', code: 'invalid_menu' });

  // Profile validation against store with 0 menus (free-text required)
  const menuNotAllowedInFreeTextStore = await f.flow.submitApplication({
    tenantId: 'salon-b',
    slotId: 'slot-freetext-1',
    userId: 'U_B_CUST',
    profile: { customerName: '佐藤 健', visitType: 'returning', menuId: 'cut' },
  });
  assert.deepEqual(menuNotAllowedInFreeTextStore, { status: 'invalid_profile', code: 'invalid_menu' });

  const blankFreeText = await f.flow.submitApplication({
    tenantId: 'salon-b',
    slotId: 'slot-freetext-1',
    userId: 'U_B_CUST',
    profile: { customerName: '佐藤 健', visitType: 'returning', freeTextMenu: '   ' },
  });
  assert.deepEqual(blankFreeText, { status: 'invalid_profile', code: 'invalid_free_text_menu' });

  const validFreeTextSub = await f.flow.submitApplication({
    tenantId: 'salon-b',
    slotId: 'slot-freetext-1',
    userId: 'U_B_CUST',
    profile: { customerName: '佐藤 健', visitType: 'returning', freeTextMenu: 'カラー相談' },
  });
  assert.equal(validFreeTextSub.status, 'submitted');
  assert.equal((await f.store.getWaitlistProfile('salon-b', 'U_B_CUST'))?.freeTextMenu, 'カラー相談');

  // First-time profile save + submit on salon-a -> notifies max 5 staff & schedules 30m timeout
  const sub1 = await f.flow.submitApplication({
    tenantId: 'salon-a',
    slotId: 'slot-direct-1',
    userId: 'U_D1',
    profile: { customerName: '田中 一郎', visitType: 'new', menuId: 'cut' },
  });
  assert.equal(sub1.status, 'submitted');
  assert.equal(sub1.promotedToReview, true);
  assert.equal(sub1.menuName, 'カット');
  assert.equal(sub1.profile.customerName, '田中 一郎');
  assert.equal((await f.store.getWaitlistProfile('salon-a', 'U_D1'))?.menuId, 'cut');
  assert.equal(f.staffPushes('salon-a').length, MAX_STAFF_RECIPIENTS);
  assert.deepEqual(
    f.staffPushes('salon-a').map((p) => p.userId),
    ['U_STAFF_1', 'U_STAFF_2', 'U_STAFF_3', 'U_STAFF_4', 'U_STAFF_5'],
  );
  assert.equal(f.scheduledTimeouts.length, 2); // 1 for salon-b + 1 for salon-a
  assert.equal(f.scheduledTimeouts[1].applicationId, sub1.application.id);
  assert.equal(f.scheduledTimeouts[1].timeoutMinutes, 30);

  // Queue applicants 2 and 3
  const sub2 = await f.flow.submitApplication({
    tenantId: 'salon-a',
    slotId: 'slot-direct-1',
    userId: 'U_D2',
    profile: { customerName: '鈴木 二郎', visitType: 'returning', menuId: 'cut' },
  });
  assert.equal(sub2.status, 'submitted');
  assert.equal(sub2.promotedToReview, false);

  await f.store.upsertWaitlistProfile('salon-a', 'U_D3', {
    customerName: '高橋 三郎',
    visitType: 'new',
    menuId: 'cut',
  });
  const sub3 = await f.flow.submitApplication({
    tenantId: 'salon-a',
    slotId: 'slot-direct-1',
    userId: 'U_D3',
  });
  assert.equal(sub3.status, 'submitted');
  assert.equal(sub3.promotedToReview, false);

  // Non-staff & other-tenant staff receive forbidden and cannot mutate state
  const forbiddenNonStaff = await f.flow.approveApplication({
    tenantId: 'salon-a',
    slotId: 'slot-direct-1',
    applicationId: sub1.application.id,
    staffUserId: 'U_D1',
  });
  assert.deepEqual(forbiddenNonStaff, { status: 'forbidden' });

  const forbiddenOtherTenant = await f.flow.approveApplication({
    tenantId: 'salon-a',
    slotId: 'slot-direct-1',
    applicationId: sub1.application.id,
    staffUserId: 'U_STAFF_B1',
  });
  assert.deepEqual(forbiddenOtherTenant, { status: 'forbidden' });

  // Staff rejects applicant 1 -> promotes applicant 2 (no push to applicant 1 yet)
  const rej1 = await f.flow.rejectApplication({
    tenantId: 'salon-a',
    slotId: 'slot-direct-1',
    applicationId: sub1.application.id,
    staffUserId: 'U_STAFF_1',
  });
  assert.equal(rej1.status, 'promoted');
  assert.equal(rej1.nextApplication.id, sub2.application.id);
  assert.equal(f.customerPushes('U_D1').length, 0);
  assert.equal(f.staffPushes('salon-a').length, 10);

  // Staff approves applicant 2 -> winner gets confirmation push; applicant 1 (rejected) & applicant 3 (queued->closed) get bulk filled push
  const approved = await f.flow.approveApplication({
    tenantId: 'salon-a',
    slotId: 'slot-direct-1',
    applicationId: sub2.application.id,
    staffUserId: 'U_STAFF_2',
  });
  assert.equal(approved.status, 'approved');
  assert.equal(approved.application.status, 'approved');
  assert.equal(approved.slot.status, 'reserved');
  assert.equal(approved.durationMinutes, 45);
  assert.equal(approved.menuName, 'カット');

  assert.equal(f.customerPushes('U_D2').length, 1);
  const winnerCard = f.customerPushes('U_D2')[0].messages[0];
  assert.equal(winnerCard.type, 'flex');
  assert.match(winnerCard.altText, /ご予約が確定しました/);
  assert.match(JSON.stringify(winnerCard.contents), /ご予約が確定しました/);
  assert.match(JSON.stringify(winnerCard.contents), /メニュー：カット/);
  assert.deepEqual(winnerCard.contents.footer.contents[0].action, {
    type: 'uri',
    label: 'またゆるく待つ',
    uri: 'https://liff.line.me/2000000001-SalonALiff?tab=register&mode=flex',
  });

  for (const loser of ['U_D1', 'U_D3']) {
    const msgs = f.customerPushes(loser);
    assert.equal(msgs.length, 1);
    assert.match(msgs[0].messages[0].text, /埋まりました/);
  }

  // Approving another application on the already-filled slot returns already_filled without pushes
  const alreadyFilled = await f.flow.approveApplication({
    tenantId: 'salon-a',
    slotId: 'slot-direct-1',
    applicationId: sub3.application.id,
    staffUserId: 'U_STAFF_1',
  });
  assert.equal(alreadyFilled.status, 'already_filled');
  assert.equal(alreadyFilled.approvedApplicationId, sub2.application.id);
  assert.equal(f.customerPushes('U_D2').length, 1);
  assert.equal(f.customerPushes('U_D3').length, 1);

  // Approving on a cancelled/closed slot returns slot_closed
  await f.store.createSlot('salon-a', 'slot-cancelled-check', { startAt: slotStart, durationMinutes: 30 });
  const subCancelled = await f.flow.submitApplication({
    tenantId: 'salon-a',
    slotId: 'slot-cancelled-check',
    userId: 'U_D1',
  });
  assert.equal(subCancelled.status, 'submitted');
  await f.store.closeSlot('salon-a', { slotId: 'slot-cancelled-check', reason: 'staff_cancelled' });
  const closedApprove = await f.flow.approveApplication({
    tenantId: 'salon-a',
    slotId: 'slot-cancelled-check',
    applicationId: subCancelled.application.id,
    staffUserId: 'U_STAFF_1',
  });
  assert.deepEqual(closedApprove, { status: 'slot_closed' });
});

test('direct rejectApplication promotes next applicant and triggers next refill batch when all applicants are rejected', async () => {
  const f = createFixture({
    env: { LINE_TENANT_STAFF_USER_IDS_SALON_A: 'U_STAFF_1, U_STAFF_2' },
    reviewTimeoutMinutes: 20,
  });
  const slotStart = new Date('2026-12-15T06:00:00Z'); // 15:00 JST
  await f.store.createSlot('salon-a', 'slot-rej-flow', { startAt: slotStart, durationMinutes: 30 });

  const sub1 = await f.flow.submitApplication({
    tenantId: 'salon-a',
    slotId: 'slot-rej-flow',
    userId: 'U_R1',
    profile: { customerName: '見送り1', visitType: 'new', freeTextMenu: 'カット' },
  });
  const sub2 = await f.flow.submitApplication({
    tenantId: 'salon-a',
    slotId: 'slot-rej-flow',
    userId: 'U_R2',
    profile: { customerName: '見送り2', visitType: 'returning', freeTextMenu: 'カラー' },
  });
  assert.equal(sub1.status, 'submitted');
  assert.equal(sub2.status, 'submitted');
  assert.equal(f.staffPushes('salon-a').length, 2);
  assert.equal(f.scheduledTimeouts.length, 1);

  // Non-staff reject is forbidden
  const forbidden = await f.flow.rejectApplication({
    tenantId: 'salon-a',
    slotId: 'slot-rej-flow',
    applicationId: sub1.application.id,
    staffUserId: 'U_R1',
  });
  assert.deepEqual(forbidden, { status: 'forbidden' });

  // Reject 1st -> auto-promotes 2nd, resends staff card, schedules 20m timeout, no next batch yet
  const rej1 = await f.flow.rejectApplication({
    tenantId: 'salon-a',
    slotId: 'slot-rej-flow',
    applicationId: sub1.application.id,
    staffUserId: 'U_STAFF_1',
  });
  assert.equal(rej1.status, 'promoted');
  assert.equal(rej1.application.status, 'rejected');
  assert.equal(rej1.nextApplication.id, sub2.application.id);
  assert.equal(rej1.nextApplication.status, 'reviewing');
  assert.equal(f.staffPushes('salon-a').length, 4);
  assert.equal(f.scheduledTimeouts.length, 2);
  assert.equal(f.scheduledTimeouts[1].applicationId, sub2.application.id);
  assert.equal(f.scheduledTimeouts[1].timeoutMinutes, 20);
  assert.equal(f.nextBatchCalls.length, 0);
  assert.equal(f.customerPushes('U_R1').length, 0);

  // Reject 2nd (last) -> exhausted & triggers next refill batch callback
  const rej2 = await f.flow.rejectApplication({
    tenantId: 'salon-a',
    slotId: 'slot-rej-flow',
    applicationId: sub2.application.id,
    staffUserId: 'U_STAFF_2',
  });
  assert.equal(rej2.status, 'exhausted');
  assert.equal(rej2.nextBatchRequested, true);
  assert.deepEqual(f.nextBatchCalls, [{
    tenantId: 'salon-a',
    slotId: 'slot-rej-flow',
    reason: 'applicants_exhausted',
    triggerApplicationId: sub2.application.id,
    targetBatchNumber: 1,
  }]);
  assert.equal(f.customerPushes('U_R2').length, 0);
});

test('direct notifySlotCancelledApplicants notifies all non-approved applicants, deduplicates users, continues on partial failure, and avoids PII in error logs', async () => {
  const secretName = '取消秘匿氏名テスト';
  const secretFreeText = '取消秘匿施術テキスト';
  const failingUserId = 'U_CANCEL_FAIL_999';
  const okUser1 = 'U_CANCEL_OK_1';
  const okUser2 = 'U_CANCEL_OK_2';

  const f = createFixture({
    pushImpl: async (_tenantId, userId) => {
      if (userId === failingUserId) {
        throw new Error(`push failed for ${userId} ${secretName} ${secretFreeText}`);
      }
    },
  });

  const slotStart = new Date('2026-12-15T05:00:00Z'); // 14:00 JST
  await f.store.createSlot('salon-a', 'slot-cancel-notify', { startAt: slotStart, durationMinutes: 60 });

  const sub1 = await f.flow.submitApplication({
    tenantId: 'salon-a',
    slotId: 'slot-cancel-notify',
    userId: okUser1,
    profile: { customerName: '応募者1', visitType: 'new', freeTextMenu: 'カット' },
  });
  await f.flow.submitApplication({
    tenantId: 'salon-a',
    slotId: 'slot-cancel-notify',
    userId: failingUserId,
    profile: { customerName: secretName, visitType: 'returning', freeTextMenu: secretFreeText },
  });
  await f.flow.submitApplication({
    tenantId: 'salon-a',
    slotId: 'slot-cancel-notify',
    userId: okUser2,
    profile: { customerName: '応募者3', visitType: 'new', freeTextMenu: 'パーマ' },
  });
  // Reject okUser1 beforehand: rejected applicants must still receive slot-cancelled notice
  await f.flow.rejectApplication({
    tenantId: 'salon-a',
    slotId: 'slot-cancel-notify',
    applicationId: sub1.application.id,
    staffUserId: 'U_STAFF_1',
  });

  const closed = await f.store.closeSlot('salon-a', {
    slotId: 'slot-cancel-notify',
    reason: 'staff_cancelled',
  });
  assert.equal(closed.status, 'closed');

  const notifyRes = await f.flow.notifySlotCancelledApplicants({
    tenantId: 'salon-a',
    slotId: 'slot-cancel-notify',
    slot: closed.slot,
    applications: closed.applications,
  });
  assert.deepEqual(notifyRes, { total: 3, notified: 2, failed: 1 });

  for (const uid of [okUser1, okUser2]) {
    const msgs = f.customerPushes(uid);
    assert.equal(msgs.length, 1);
    assert.match(msgs[0].messages[0].text, /キャンセル枠の募集終了のお知らせ/);
    assert.match(msgs[0].messages[0].text, /12\/15 14:00〜15:00/);
    assert.match(msgs[0].retryKey, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  }
  assert.equal(f.customerPushes(failingUserId).length, 0);

  // Partial failure logged without PII
  assert.ok(f.errors.length >= 1);
  for (const log of f.errors) {
    assert.equal(log.includes(secretName), false);
    assert.equal(log.includes(secretFreeText), false);
    assert.equal(log.includes(failingUserId), false);
  }

  // Calling without slot/applications fetches from store and uses deterministic retry keys
  const firstRetryKey = f.customerPushes(okUser1)[0].retryKey;
  const fetchedRes = await f.flow.notifySlotCancelledApplicants({
    tenantId: 'salon-a',
    slotId: 'slot-cancel-notify',
  });
  assert.deepEqual(fetchedRes, { total: 3, notified: 2, failed: 1 });
  assert.equal(f.customerPushes(okUser1)[1].retryKey, firstRetryKey);

  // Excludes approved applications, deduplicates userIds, and handles empty/missing slots cleanly
  const dedupedRes = await f.flow.notifySlotCancelledApplicants({
    tenantId: 'salon-a',
    slotId: 'slot-cancel-notify',
    slot: closed.slot,
    applications: [
      { ...closed.applications[0], userId: okUser1, status: 'closed' },
      { ...closed.applications[0], id: 'dup-app', userId: okUser1, status: 'rejected' },
      { ...closed.applications[0], id: 'approved-app', userId: 'U_APPROVED', status: 'approved' },
    ],
  });
  assert.deepEqual(dedupedRes, { total: 1, notified: 1, failed: 0 });
  assert.equal(f.customerPushes('U_APPROVED').length, 0);

  const missingSlotRes = await f.flow.notifySlotCancelledApplicants({
    tenantId: 'salon-a',
    slotId: 'slot-missing',
  });
  assert.deepEqual(missingSlotRes, { total: 0, notified: 0, failed: 0 });
});

test('direct submitApplication, approveApplication, and rejectApplication are idempotent under double-taps and concurrency', async () => {
  const f = createFixture({
    env: { LINE_TENANT_STAFF_USER_IDS_SALON_A: 'U_STAFF_1, U_STAFF_2, U_STAFF_3' },
  });
  const slotStart = new Date('2026-12-15T05:00:00Z');
  await f.store.createSlot('salon-a', 'slot-idem-approve', { startAt: slotStart, durationMinutes: 30 });
  await f.store.createSlot('salon-a', 'slot-idem-reject', { startAt: slotStart, durationMinutes: 30 });

  // 1. Concurrent double-tap submitApplication (same user, no idempotencyKey)
  const [s1, s2] = await Promise.all([
    f.flow.submitApplication({
      tenantId: 'salon-a',
      slotId: 'slot-idem-approve',
      userId: 'U_IDEM_1',
      profile: { customerName: '冪等1', visitType: 'new', freeTextMenu: 'カット' },
    }),
    f.flow.submitApplication({
      tenantId: 'salon-a',
      slotId: 'slot-idem-approve',
      userId: 'U_IDEM_1',
      profile: { customerName: '冪等1', visitType: 'new', freeTextMenu: 'カット' },
    }),
  ]);
  const statuses = [s1.status, s2.status].sort();
  assert.deepEqual(statuses, ['already_applied', 'submitted']);
  const alreadySub = s1.status === 'already_applied' ? s1 : s2;
  assert.equal(alreadySub.retried, false);
  assert.equal((await f.store.listApplicationsBySlot('salon-a', 'slot-idem-approve')).length, 1);
  assert.equal(f.staffPushes('salon-a').length, 3); // 3 staff x 1 delivery
  assert.equal(f.scheduledTimeouts.length, 1);

  // Same idempotencyKey retry marks retried=true and keeps staff push deduplicated
  const s3 = await f.flow.submitApplication({
    tenantId: 'salon-a',
    slotId: 'slot-idem-approve',
    userId: 'U_IDEM_2',
    idempotencyKey: 'req-key-idem-2',
    profile: { customerName: '冪等2', visitType: 'returning', freeTextMenu: 'カラー' },
  });
  const s3Retry = await f.flow.submitApplication({
    tenantId: 'salon-a',
    slotId: 'slot-idem-approve',
    userId: 'U_IDEM_2',
    idempotencyKey: 'req-key-idem-2',
    profile: { customerName: '冪等2', visitType: 'returning', freeTextMenu: 'カラー' },
  });
  assert.equal(s3.status, 'submitted');
  assert.equal(s3Retry.status, 'already_applied');
  assert.equal(s3Retry.retried, true);
  assert.equal(s3Retry.application.id, s3.application.id);

  // 2. Concurrent double-tap approveApplication by 3 staff
  const reviewingAppId = s1.application.id;
  const approveResults = await Promise.all([
    f.flow.approveApplication({ tenantId: 'salon-a', slotId: 'slot-idem-approve', applicationId: reviewingAppId, staffUserId: 'U_STAFF_1' }),
    f.flow.approveApplication({ tenantId: 'salon-a', slotId: 'slot-idem-approve', applicationId: reviewingAppId, staffUserId: 'U_STAFF_2' }),
    f.flow.approveApplication({ tenantId: 'salon-a', slotId: 'slot-idem-approve', applicationId: reviewingAppId, staffUserId: 'U_STAFF_3' }),
  ]);
  assert.equal(approveResults.filter((r) => r.status === 'approved').length, 1);
  assert.equal(approveResults.filter((r) => r.status === 'already_approved').length, 2);
  assert.equal(f.customerPushes('U_IDEM_1').length, 1);
  assert.equal(f.customerPushes('U_IDEM_2').length, 1);

  // Sequential repeat approve is also idempotent
  const repeatApprove = await f.flow.approveApplication({
    tenantId: 'salon-a',
    slotId: 'slot-idem-approve',
    applicationId: reviewingAppId,
    staffUserId: 'U_STAFF_1',
  });
  assert.equal(repeatApprove.status, 'already_approved');
  assert.equal(f.customerPushes('U_IDEM_1').length, 1);
  assert.equal(f.customerPushes('U_IDEM_2').length, 1);

  // 3. Concurrent double-tap rejectApplication
  const rSub1 = await f.flow.submitApplication({
    tenantId: 'salon-a',
    slotId: 'slot-idem-reject',
    userId: 'U_REJ_IDEM_1',
    profile: { customerName: '見送り冪等1', visitType: 'new', freeTextMenu: 'カット' },
  });
  const rSub2 = await f.flow.submitApplication({
    tenantId: 'salon-a',
    slotId: 'slot-idem-reject',
    userId: 'U_REJ_IDEM_2',
    profile: { customerName: '見送り冪等2', visitType: 'returning', freeTextMenu: 'カラー' },
  });
  assert.equal(rSub1.status, 'submitted');
  assert.equal(rSub2.status, 'submitted');
  const staffBeforeReject = f.staffPushes('salon-a').length;
  const timeoutsBeforeReject = f.scheduledTimeouts.length;

  const [rejA, rejB] = await Promise.all([
    f.flow.rejectApplication({ tenantId: 'salon-a', slotId: 'slot-idem-reject', applicationId: rSub1.application.id, staffUserId: 'U_STAFF_1' }),
    f.flow.rejectApplication({ tenantId: 'salon-a', slotId: 'slot-idem-reject', applicationId: rSub1.application.id, staffUserId: 'U_STAFF_2' }),
  ]);
  const rejStatuses = [rejA.status, rejB.status].sort();
  assert.deepEqual(rejStatuses, ['already_decided', 'promoted']);
  assert.equal(f.staffPushes('salon-a').length, staffBeforeReject + 3); // promoted once, not twice
  assert.equal(f.scheduledTimeouts.length, timeoutsBeforeReject + 1);

  // Double-tap reject on last applicant triggers next batch only once
  const [exA, exB] = await Promise.all([
    f.flow.rejectApplication({ tenantId: 'salon-a', slotId: 'slot-idem-reject', applicationId: rSub2.application.id, staffUserId: 'U_STAFF_1' }),
    f.flow.rejectApplication({ tenantId: 'salon-a', slotId: 'slot-idem-reject', applicationId: rSub2.application.id, staffUserId: 'U_STAFF_2' }),
  ]);
  assert.deepEqual([exA.status, exB.status].sort(), ['already_decided', 'exhausted']);
  assert.equal(f.nextBatchCalls.length, 1);
});

test('direct methods never leak customerName, freeTextMenu, or userId in error logs across all failure paths', async () => {
  const secretName = '直接API秘匿氏名花子';
  const secretFreeText = '直接API秘匿自由記述メニュー';
  const secretUserId = 'U_DIRECT_SECRET_111';
  const secretLoserId = 'U_DIRECT_SECRET_222';

  const f = createFixture({
    env: { LINE_TENANT_STAFF_USER_IDS_SALON_A: 'U_STAFF_1' },
    pushImpl: async (_tenantId, userId) => {
      throw new Error(`direct push error ${userId} ${secretName} ${secretFreeText}`);
    },
    scheduleImpl: async () => {
      throw new Error(`direct schedule error ${secretUserId} ${secretName} ${secretFreeText}`);
    },
    nextBatchImpl: async () => {
      throw new Error(`direct next batch error ${secretUserId} ${secretName} ${secretFreeText}`);
    },
  });

  // Also inject a failing upsertWaitlistProfile error containing PII
  const originalUpsert = f.store.upsertWaitlistProfile.bind(f.store);
  f.store.upsertWaitlistProfile = async () => {
    throw new Error(`upsert failed ${secretUserId} ${secretName} ${secretFreeText}`);
  };

  const slotStart = new Date('2026-12-15T05:00:00Z');
  await f.store.createSlot('salon-a', 'slot-direct-err-1', { startAt: slotStart, durationMinutes: 30 });
  await f.store.createSlot('salon-a', 'slot-direct-err-2', { startAt: slotStart, durationMinutes: 30 });
  await originalUpsert('salon-a', secretLoserId, {
    customerName: '敗者直接テスト',
    visitType: 'returning',
    freeTextMenu: 'カット',
  });

  const sub1 = await f.flow.submitApplication({
    tenantId: 'salon-a',
    slotId: 'slot-direct-err-1',
    userId: secretUserId,
    profile: { customerName: secretName, visitType: 'new', freeTextMenu: secretFreeText },
  });
  assert.equal(sub1.status, 'submitted');
  await f.flow.submitApplication({
    tenantId: 'salon-a',
    slotId: 'slot-direct-err-1',
    userId: secretLoserId,
  });

  const approved = await f.flow.approveApplication({
    tenantId: 'salon-a',
    slotId: 'slot-direct-err-1',
    applicationId: sub1.application.id,
    staffUserId: 'U_STAFF_1',
  });
  assert.equal(approved.status, 'approved');

  const sub2 = await f.flow.submitApplication({
    tenantId: 'salon-a',
    slotId: 'slot-direct-err-2',
    userId: secretUserId,
    profile: { customerName: secretName, visitType: 'new', freeTextMenu: secretFreeText },
  });
  assert.equal(sub2.status, 'submitted');
  const rejected = await f.flow.rejectApplication({
    tenantId: 'salon-a',
    slotId: 'slot-direct-err-2',
    applicationId: sub2.application.id,
    staffUserId: 'U_STAFF_1',
  });
  assert.equal(rejected.status, 'exhausted');
  assert.equal(rejected.nextBatchRequested, false);

  const closed = await f.store.closeSlot('salon-a', {
    slotId: 'slot-direct-err-2',
    reason: 'staff_cancelled',
  });
  assert.equal(closed.status, 'closed');
  const cancelRes = await f.flow.notifySlotCancelledApplicants({
    tenantId: 'salon-a',
    slotId: 'slot-direct-err-2',
    slot: closed.slot,
    applications: closed.applications,
  });
  assert.deepEqual(cancelRes, { total: 1, notified: 0, failed: 1 });

  assert.ok(f.errors.length >= 6, 'expected error logs from all failing dependencies');
  for (const log of f.errors) {
    assert.equal(log.includes(secretName), false, 'error log must never contain customerName');
    assert.equal(log.includes(secretFreeText), false, 'error log must never contain freeTextMenu');
    assert.equal(log.includes(secretUserId), false, 'error log must never contain secretUserId');
    assert.equal(log.includes(secretLoserId), false, 'error log must never contain secretLoserId');
  }
});

test('approveApplication records recovery with menu price or null for free-text without PII and without duplicate counts on retry', async () => {
  const f = createFixture({
    env: { LINE_TENANT_STAFF_USER_IDS_SALON_A: 'U_STAFF_1' },
  });

  // 1. Store menu with priceYen
  await f.store.createMenu('salon-a', 'menu-cut', {
    name: 'カット', durationMinutes: 60, active: true, priceYen: 8800,
  });
  const slot1Start = new Date('2026-12-15T05:00:00Z'); // 14:00 JST -> 2026-12
  await f.store.createSlot('salon-a', 'slot-priced', { startAt: slot1Start, durationMinutes: 60 });

  const sub1 = await f.flow.submitApplication({
    tenantId: 'salon-a',
    slotId: 'slot-priced',
    userId: 'U_RECOVERY_C1',
    profile: { customerName: '確定テスト花子', visitType: 'returning', menuId: 'menu-cut' },
  });
  assert.equal(sub1.status, 'submitted');

  const approved1 = await f.flow.approveApplication({
    tenantId: 'salon-a',
    slotId: 'slot-priced',
    applicationId: sub1.application.id,
    staffUserId: 'U_STAFF_1',
  });
  assert.equal(approved1.status, 'approved');

  // Re-approving does not duplicate recovery or counters
  const repeat1 = await f.flow.approveApplication({
    tenantId: 'salon-a',
    slotId: 'slot-priced',
    applicationId: sub1.application.id,
    staffUserId: 'U_STAFF_1',
  });
  assert.equal(repeat1.status, 'already_approved');

  const rec1 = await f.store.getRecovery('salon-a', 'slot-priced');
  assert.equal(rec1.amountYen, 8800);
  assert.equal(rec1.amountSource, 'menu');
  assert.equal(rec1.menuId, 'menu-cut');
  assert.equal(rec1.menuLabel, 'カット');
  assert.equal(rec1.visitType, 'returning');
  assert.equal(rec1.month, '2026-12');
  assert.equal('customerName' in rec1, false);
  assert.equal('userId' in rec1, false);
  assert.equal('expiresAt' in rec1, false);

  // 2. Tenant with no menus -> free-text menu -> amountYen: null, still counted
  const fFree = createFixture({
    env: { LINE_TENANT_STAFF_USER_IDS_SALON_A: 'U_STAFF_1' },
  });
  await fFree.store.createSlot('salon-a', 'slot-free', { startAt: slot1Start, durationMinutes: 45 });
  const subFree = await fFree.flow.submitApplication({
    tenantId: 'salon-a',
    slotId: 'slot-free',
    userId: 'U_RECOVERY_FREE',
    profile: { customerName: '自由メニュー太郎', visitType: 'new', freeTextMenu: 'ヘッドスパ＋カット' },
  });
  assert.equal(subFree.status, 'submitted');
  assert.equal((await fFree.flow.approveApplication({
    tenantId: 'salon-a',
    slotId: 'slot-free',
    applicationId: subFree.application.id,
    staffUserId: 'U_STAFF_1',
  })).status, 'approved');

  const recFree = await fFree.store.getRecovery('salon-a', 'slot-free');
  assert.equal(recFree.amountYen, null);
  assert.equal(recFree.amountSource, null);
  assert.equal(recFree.menuLabel, 'ヘッドスパ＋カット');
  assert.equal('menuId' in recFree, false);
  assert.equal('customerName' in recFree, false);
  assert.equal('userId' in recFree, false);

  const reportFree = await fFree.store.getMonthlyReport('salon-a', '2026-12');
  assert.equal(reportFree.filled, 1);
  assert.equal(reportFree.unpricedCount, 1);
  assert.equal(reportFree.amountTotalYen, 0);
  assert.equal(reportFree.newCount, 1);
  assert.equal(reportFree.slotsPosted, 1);
  assert.equal(reportFree.applications, 1);
  assert.equal(reportFree.fillRate, 1);
});

test('auto-deletes flex waitlist on approval regardless of source, labels flex staff cards, and sends confirmation Flex card safely', async () => {
  const f = createFixture({
    initialTime: '2026-12-19T00:00:00Z', // 2026-12-19 (Sat) 09:00 JST
    env: {
      LINE_TENANT_STAFF_USER_IDS_SALON_A: 'U_STAFF_1',
      LINE_TENANT_STAFF_USER_IDS_SALON_B: 'U_STAFF_B1',
    },
  });
  const slotStart1 = new Date('2026-12-19T02:00:00Z'); // Sat 11:00 JST (holiday_morning)
  const slotStart2 = new Date('2026-12-19T04:00:00Z'); // Sat 13:00 JST (holiday_afternoon)
  await f.store.createMenu('salon-a', 'cut', { name: 'カット', durationMinutes: 45 });
  await f.store.createSlot('salon-a', 'slot-flex-src', { startAt: slotStart1, durationMinutes: 45 });
  await f.store.createSlot('salon-a', 'slot-date-src', { startAt: slotStart2, durationMinutes: 45 });

  // 1. Dispatched via flex waitlist -> staff review card shows "ゆる登録から" even after promotion from queue
  await f.store.saveFlexWaitlist('salon-a', 'U_FLEX_WIN', ['holiday_morning'], f.getClock());
  await f.store.saveFlexWaitlist('salon-b', 'U_FLEX_WIN', ['holiday_morning'], f.getClock()); // other tenant must remain untouched
  await f.store.saveFlexWaitlist('salon-a', 'U_FLEX_LOSE', ['holiday_morning'], f.getClock());
  await f.store.acquireRefillDispatch('salon-a', 'disp-flex-1', {
    slotId: 'slot-flex-src',
    batchNumber: 1,
    source: 'flex',
    band: 'holiday_morning',
    recipients: [
      { userId: 'U_FLEX_LOSE', menuId: 'cut', menuName: 'カット', source: 'flex', band: 'holiday_morning' },
      { userId: 'U_FLEX_WIN', menuId: 'cut', menuName: 'カット', source: 'flex', band: 'holiday_morning' },
    ],
  });

  // Also test a date-waitlist applicant first in queue so we verify flex badge survives promotion
  await f.store.createWaitlist('salon-a', 'wl-date-first', {
    targetDate: '2026-12-19',
    userId: 'U_DATE_FIRST',
    menuId: 'cut',
  });
  const subDateFirst = await f.flow.submitApplication({
    tenantId: 'salon-a',
    slotId: 'slot-flex-src',
    userId: 'U_DATE_FIRST',
    profile: { customerName: '日付 太郎', visitType: 'new', menuId: 'cut' },
  });
  assert.equal(subDateFirst.status, 'submitted');
  const firstStaffCard = f.staffPushes('salon-a')[0].messages[0];
  assert.equal(JSON.stringify(firstStaffCard).includes('ゆる登録から'), false);

  const subFlexLose = await f.flow.submitApplication({
    tenantId: 'salon-a',
    slotId: 'slot-flex-src',
    userId: 'U_FLEX_LOSE',
    profile: { customerName: 'ゆる 見送り', visitType: 'returning', menuId: 'cut' },
  });
  const subFlexWin = await f.flow.submitApplication({
    tenantId: 'salon-a',
    slotId: 'slot-flex-src',
    userId: 'U_FLEX_WIN',
    profile: { customerName: 'ゆる 当選', visitType: 'returning', menuId: 'cut' },
  });
  assert.equal(subFlexLose.status, 'submitted');
  assert.equal(subFlexWin.status, 'submitted');
  assert.equal(subFlexWin.application.source, 'flex');

  // Reject date applicant -> promotes U_FLEX_LOSE -> staff card shows "ゆる登録から"
  await f.flow.rejectApplication({
    tenantId: 'salon-a',
    slotId: 'slot-flex-src',
    applicationId: subDateFirst.application.id,
    staffUserId: 'U_STAFF_1',
  });
  const flexLoseStaffCard = f.staffPushes('salon-a')[1].messages[0];
  assert.equal(JSON.stringify(flexLoseStaffCard).includes('ゆる登録から'), true);

  // Reject U_FLEX_LOSE -> promotes U_FLEX_WIN -> staff card shows "ゆる登録から"
  await f.flow.rejectApplication({
    tenantId: 'salon-a',
    slotId: 'slot-flex-src',
    applicationId: subFlexLose.application.id,
    staffUserId: 'U_STAFF_1',
  });
  const flexWinStaffCard = f.staffPushes('salon-a')[2].messages[0];
  assert.equal(JSON.stringify(flexWinStaffCard).includes('ゆる登録から'), true);

  // Approve U_FLEX_WIN -> flex waitlist auto-deleted in salon-a only; winner gets confirmation Flex card with "またゆるく待つ"; rejected flex applicant gets "埋まりました"
  const appRes = await f.flow.approveApplication({
    tenantId: 'salon-a',
    slotId: 'slot-flex-src',
    applicationId: subFlexWin.application.id,
    staffUserId: 'U_STAFF_1',
  });
  assert.equal(appRes.status, 'approved');
  assert.equal(await f.store.getFlexWaitlist('salon-a', 'U_FLEX_WIN', f.getClock()), null);
  assert.notEqual(await f.store.getFlexWaitlist('salon-b', 'U_FLEX_WIN', f.getClock()), null);
  assert.notEqual(await f.store.getFlexWaitlist('salon-a', 'U_FLEX_LOSE', f.getClock()), null);

  const winPush = f.customerPushes('U_FLEX_WIN')[0].messages[0];
  assert.equal(winPush.type, 'flex');
  assert.deepEqual(winPush.contents.footer.contents[0].action, {
    type: 'uri',
    label: 'またゆるく待つ',
    uri: buildFlexWaitlistRegisterUri('salon-a', { LINE_TENANT_LIFF_ID_SALON_A: '2000000001-SalonALiff' }),
  });
  assert.equal(
    winPush.contents.footer.contents[0].action.uri,
    'https://liff.line.me/2000000001-SalonALiff?tab=register&mode=flex',
  );
  assert.match(f.customerPushes('U_FLEX_LOSE')[0].messages[0].text, /埋まりました/);

  // 2. Approved via DATE-specified path STILL auto-deletes winner's flex waitlist!
  await f.store.createWaitlist('salon-a', 'wl-both', {
    targetDate: '2026-12-19',
    userId: 'U_BOTH',
    menuId: 'cut',
  });
  await f.store.saveFlexWaitlist('salon-a', 'U_BOTH', ['holiday_afternoon'], f.getClock());
  const subBoth = await f.flow.submitApplication({
    tenantId: 'salon-a',
    slotId: 'slot-date-src',
    userId: 'U_BOTH',
    profile: { customerName: '両方登録 太郎', visitType: 'returning', menuId: 'cut' },
  });
  assert.equal(subBoth.status, 'submitted');
  // Has waiting date waitlist -> NOT tagged as flex on staff review card
  const bothStaffCard = f.staffPushes('salon-a').at(-1).messages[0];
  assert.equal(JSON.stringify(bothStaffCard).includes('ゆる登録から'), false);

  const approveBoth = await f.flow.approveApplication({
    tenantId: 'salon-a',
    slotId: 'slot-date-src',
    applicationId: subBoth.application.id,
    staffUserId: 'U_STAFF_1',
  });
  assert.equal(approveBoth.status, 'approved');
  assert.equal(await f.store.getFlexWaitlist('salon-a', 'U_BOTH', f.getClock()), null);

  // 3. Direct application without dispatch (no date waitlist, has active flex waitlist) -> staff card shows "ゆる登録から"
  await f.store.createSlot('salon-a', 'slot-direct-flex', { startAt: slotStart2, durationMinutes: 45 });
  await f.store.saveFlexWaitlist('salon-a', 'U_DIRECT_FLEX', ['holiday_afternoon'], f.getClock());
  const subDirectFlex = await f.flow.submitApplication({
    tenantId: 'salon-a',
    slotId: 'slot-direct-flex',
    userId: 'U_DIRECT_FLEX',
    profile: { customerName: '直接ゆる 花子', visitType: 'new', menuId: 'cut' },
  });
  assert.equal(subDirectFlex.status, 'submitted');
  assert.equal(JSON.stringify(f.staffPushes('salon-a').at(-1).messages[0]).includes('ゆる登録から'), true);

  // 4. Missing/invalid LIFF ID on approval still delivers confirmation card (without footer button) and logs PII-free error
  const fNoLiff = createFixture({
    initialTime: '2026-12-19T00:00:00Z',
    env: {
      LINE_TENANT_LIFF_ID_SALON_A: '',
      LINE_TENANT_STAFF_USER_IDS_SALON_A: 'U_STAFF_1',
    },
  });
  await fNoLiff.store.createSlot('salon-a', 'slot-noliff', { startAt: slotStart1, durationMinutes: 30 });
  const subNoLiff = await fNoLiff.flow.submitApplication({
    tenantId: 'salon-a',
    slotId: 'slot-noliff',
    userId: 'U_SECRET_NOLIFF',
    profile: { customerName: '秘匿 花子', visitType: 'new', freeTextMenu: '秘匿トリートメント' },
  });
  assert.equal(subNoLiff.status, 'submitted');
  const approveNoLiff = await fNoLiff.flow.approveApplication({
    tenantId: 'salon-a',
    slotId: 'slot-noliff',
    applicationId: subNoLiff.application.id,
    staffUserId: 'U_STAFF_1',
  });
  assert.equal(approveNoLiff.status, 'approved');
  const noLiffCard = fNoLiff.customerPushes('U_SECRET_NOLIFF')[0].messages[0];
  assert.equal(noLiffCard.type, 'flex');
  assert.equal(noLiffCard.contents.footer, undefined);
  assert.equal(noLiffCard.altText.includes('秘匿'), false);
  assert.ok(fNoLiff.errors.some((e) => e.includes('application_approved_flex_uri_failed')));
  for (const log of fNoLiff.errors) {
    assert.equal(log.includes('U_SECRET_NOLIFF'), false);
    assert.equal(log.includes('秘匿'), false);
  }

  // Direct builder ignores invalid non-LIFF URI
  const badUriCard = buildBookingConfirmedCard({
    timeRange: '12/19 11:00〜11:45',
    durationMinutes: 45,
    menuName: 'カット',
    flexRegisterUri: 'https://example.invalid/phish',
  });
  assert.equal(badUriCard.contents.footer, undefined);
});

test('persists source="date" on queued applications so cancelling date waitlist before promotion never mislabels staff card as flex, and deletes flexWaitlist atomically inside approve transaction', async () => {
  const f = createFixture({
    initialTime: '2026-12-19T00:00:00Z', // Sat 09:00 JST
    env: { LINE_TENANT_STAFF_USER_IDS_SALON_A: 'U_STAFF_1' },
  });
  const slotStart = new Date('2026-12-19T02:00:00Z'); // Sat 11:00 JST (holiday_morning)
  await f.store.createMenu('salon-a', 'cut', { name: 'カット', durationMinutes: 45 });
  await f.store.createSlot('salon-a', 'slot-promote-src', { startAt: slotStart, durationMinutes: 45 });

  // First applicant enters reviewing
  const subFirst = await f.flow.submitApplication({
    tenantId: 'salon-a',
    slotId: 'slot-promote-src',
    userId: 'U_FIRST',
    profile: { customerName: '先着 太郎', visitType: 'new', menuId: 'cut' },
  });
  assert.equal(subFirst.status, 'submitted');
  assert.equal(subFirst.application.source, 'date');

  // Second applicant has BOTH waiting date waitlist AND active flex waitlist -> applies via date path (queued)
  await f.store.createWaitlist('salon-a', 'wl-queued-date', {
    targetDate: '2026-12-19',
    userId: 'U_QUEUED_DATE',
    menuId: 'cut',
  });
  await f.store.saveFlexWaitlist('salon-a', 'U_QUEUED_DATE', ['holiday_morning'], f.getClock());

  const subSecond = await f.flow.submitApplication({
    tenantId: 'salon-a',
    slotId: 'slot-promote-src',
    userId: 'U_QUEUED_DATE',
    profile: { customerName: '日付待機 花子', visitType: 'returning', menuId: 'cut' },
  });
  assert.equal(subSecond.status, 'submitted');
  assert.equal(subSecond.promotedToReview, false);
  assert.equal(subSecond.application.source, 'date');

  // While still queued, U_QUEUED_DATE cancels their date waitlist (leaving only active flex waitlist!)
  assert.equal(
    (await f.store.cancelWaitlist('salon-a', { waitlistId: 'wl-queued-date', userId: 'U_QUEUED_DATE' })).status,
    'cancelled',
  );

  // Reject U_FIRST -> U_QUEUED_DATE promoted to reviewing -> staff card MUST NOT show "ゆる登録から"
  const rej = await f.flow.rejectApplication({
    tenantId: 'salon-a',
    slotId: 'slot-promote-src',
    applicationId: subFirst.application.id,
    staffUserId: 'U_STAFF_1',
  });
  assert.equal(rej.status, 'promoted');
  const promotedCard = f.staffPushes('salon-a').at(-1).messages[0];
  assert.equal(JSON.stringify(promotedCard).includes('ゆる登録から'), false);

  // Approve U_QUEUED_DATE -> flex waitlist is deleted atomically inside store.approveApplication
  // even if a separate deleteFlexWaitlist method is never called!
  const deleteCalls = [];
  const origDelete = f.store.deleteFlexWaitlist.bind(f.store);
  f.store.deleteFlexWaitlist = async (...args) => {
    deleteCalls.push(args);
    return origDelete(...args);
  };
  const approved = await f.flow.approveApplication({
    tenantId: 'salon-a',
    slotId: 'slot-promote-src',
    applicationId: subSecond.application.id,
    staffUserId: 'U_STAFF_1',
  });
  assert.equal(approved.status, 'approved');
  assert.equal(deleteCalls.length, 0, 'approval must delete flexWaitlist atomically inside approveApplication transaction');
  assert.equal(await f.store.getFlexWaitlist('salon-a', 'U_QUEUED_DATE', f.getClock()), null);

  // Legacy application with source=undefined still falls back to resolveApplicationSource on promotion
  await f.store.createSlot('salon-a', 'slot-legacy-src', { startAt: slotStart, durationMinutes: 45 });
  await f.store.saveFlexWaitlist('salon-a', 'U_LEGACY_FLEX', ['holiday_morning'], f.getClock());
  await f.store.submitApplication('salon-a', {
    applicationId: 'app-leg-1',
    slotId: 'slot-legacy-src',
    userId: 'U_LEG_1',
    customerName: 'レガシー1',
    visitType: 'new',
    menuId: 'cut',
  });
  await f.store.submitApplication('salon-a', {
    applicationId: 'app-leg-2',
    slotId: 'slot-legacy-src',
    userId: 'U_LEGACY_FLEX',
    customerName: 'レガシーゆる',
    visitType: 'returning',
    menuId: 'cut',
  });
  await f.flow.rejectApplication({
    tenantId: 'salon-a',
    slotId: 'slot-legacy-src',
    applicationId: 'app-leg-1',
    staffUserId: 'U_STAFF_1',
  });
  assert.equal(JSON.stringify(f.staffPushes('salon-a').at(-1).messages[0]).includes('ゆる登録から'), true);
});

test('persists nextBatchPending on exhaustion enqueue failure, retries cleanly on timeout/reject redelivery, and rejects submitApplication on transient source lookup failure', async () => {
  let failNextBatch = true;
  const f = createFixture({
    initialTime: '2026-12-19T00:00:00Z',
    env: { LINE_TENANT_STAFF_USER_IDS_SALON_A: 'U_STAFF_1' },
    reviewTimeoutMinutes: 15,
    nextBatchImpl: async () => {
      if (failNextBatch) throw new Error('cloud tasks unavailable');
    },
  });
  const slotStart = new Date('2026-12-19T03:00:00Z');
  await f.store.createSlot('salon-a', 'slot-to-retry', { startAt: slotStart, durationMinutes: 30 });
  await f.store.createSlot('salon-a', 'slot-rej-retry', { startAt: slotStart, durationMinutes: 30 });
  await f.store.createSlot('salon-a', 'slot-src-err', { startAt: slotStart, durationMinutes: 30 });

  // 1. Timeout exhaustion with failing next-batch enqueue -> returns 'retry' (503) & persists nextBatchPendingTriggerId
  const subTo = await f.flow.submitApplication({
    tenantId: 'salon-a',
    slotId: 'slot-to-retry',
    userId: 'U_TO_1',
    profile: { customerName: '期限 太郎', visitType: 'new', freeTextMenu: 'カット' },
  });
  assert.equal(subTo.status, 'submitted');
  f.advanceMinutes(15);

  const toRes1 = await f.flow.handleApplicationTimeout({
    tenantId: 'salon-a',
    slotId: 'slot-to-retry',
    applicationId: subTo.application.id,
  });
  assert.deepEqual(toRes1, { status: 'retry' });
  assert.equal((await f.store.getSlot('salon-a', 'slot-to-retry')).nextBatchPendingTriggerId, subTo.application.id);

  // Cloud Tasks redelivers timeout after recovery -> retries next-batch enqueue and clears nextBatchPendingTriggerId
  failNextBatch = false;
  const toRes2 = await f.flow.handleApplicationTimeout({
    tenantId: 'salon-a',
    slotId: 'slot-to-retry',
    applicationId: subTo.application.id,
  });
  assert.deepEqual(toRes2, {
    status: 'already_decided',
    currentStatus: 'timed_out',
    nextBatchRequested: true,
  });
  assert.equal((await f.store.getSlot('salon-a', 'slot-to-retry')).nextBatchPendingTriggerId, undefined);
  assert.equal(f.nextBatchCalls.length, 1);

  // Third delivery -> no duplicate next-batch enqueue
  const toRes3 = await f.flow.handleApplicationTimeout({
    tenantId: 'salon-a',
    slotId: 'slot-to-retry',
    applicationId: subTo.application.id,
  });
  assert.deepEqual(toRes3, { status: 'already_decided', currentStatus: 'timed_out' });
  assert.equal(f.nextBatchCalls.length, 1);

  // 2. Reject exhaustion with failing next-batch enqueue -> persists nextBatchPendingTriggerId and recovers on retry
  failNextBatch = true;
  const subRej = await f.flow.submitApplication({
    tenantId: 'salon-a',
    slotId: 'slot-rej-retry',
    userId: 'U_REJ_1',
    profile: { customerName: '見送り 花子', visitType: 'returning', freeTextMenu: 'カット' },
  });
  assert.equal(subRej.status, 'submitted');

  const rejRes1 = await f.flow.rejectApplication({
    tenantId: 'salon-a',
    slotId: 'slot-rej-retry',
    applicationId: subRej.application.id,
    staffUserId: 'U_STAFF_1',
  });
  assert.equal(rejRes1.status, 'exhausted');
  assert.equal(rejRes1.nextBatchRequested, false);
  assert.equal(rejRes1.nextBatchPending, true);
  assert.equal((await f.store.getSlot('salon-a', 'slot-rej-retry')).nextBatchPendingTriggerId, subRej.application.id);

  failNextBatch = false;
  const rejRes2 = await f.flow.rejectApplication({
    tenantId: 'salon-a',
    slotId: 'slot-rej-retry',
    applicationId: subRej.application.id,
    staffUserId: 'U_STAFF_1',
  });
  assert.deepEqual(rejRes2, {
    status: 'already_decided',
    currentStatus: 'rejected',
    nextBatchRequested: true,
  });
  assert.equal((await f.store.getSlot('salon-a', 'slot-rej-retry')).nextBatchPendingTriggerId, undefined);
  assert.equal(f.nextBatchCalls.length, 2);

  // 3. Transient source lookup failure during submitApplication throws (never creates sourceless application) & logs PII-free
  const secretName = '経路秘匿 太郎';
  const secretUserId = 'U_SRC_ERR_999';
  const origListDispatches = f.store.listRefillDispatchesBySlot.bind(f.store);
  f.store.listRefillDispatchesBySlot = async () => {
    throw new Error(`firestore timeout ${secretUserId} ${secretName}`);
  };
  await assert.rejects(
    f.flow.submitApplication({
      tenantId: 'salon-a',
      slotId: 'slot-src-err',
      userId: secretUserId,
      profile: { customerName: secretName, visitType: 'new', freeTextMenu: 'カット' },
    }),
    /firestore timeout/,
  );
  f.store.listRefillDispatchesBySlot = origListDispatches;
  assert.deepEqual(await f.store.listApplicationsBySlot('salon-a', 'slot-src-err'), []);
  assert.ok(f.errors.some((e) => e.includes('application_source_lookup_failed')));
  for (const log of f.errors) {
    assert.equal(log.includes(secretName), false);
    assert.equal(log.includes(secretUserId), false);
  }

  // 4. Crash right after timeoutApplication commits (nextBatchLeaseUntil active) -> redelivery returns 'retry' (HTTP 503),
  // then after lease expires redelivery enqueues next batch and clears nextBatchPendingTriggerId!
  await f.store.createSlot('salon-a', 'slot-crash-lease', { startAt: slotStart, durationMinutes: 30 });
  const subCrash = await f.flow.submitApplication({
    tenantId: 'salon-a',
    slotId: 'slot-crash-lease',
    userId: 'U_CRASH_1',
    profile: { customerName: 'クラッシュ 太郎', visitType: 'new', freeTextMenu: 'カット' },
  });
  assert.equal(subCrash.status, 'submitted');
  f.advanceMinutes(15);

  // Simulate worker crash immediately after Firestore commit (before enqueueNextRefillBatch)
  const rawTimeout = await f.store.timeoutApplication('salon-a', {
    slotId: 'slot-crash-lease',
    applicationId: subCrash.application.id,
    reviewTimeoutMinutes: 15,
  });
  assert.equal(rawTimeout.status, 'timed_out');
  assert.equal(rawTimeout.exhausted, true);

  // Redelivery 5s later while lease (25s) is STILL active -> MUST return 'retry' (503), NOT 204!
  const callsBeforeCrashRetry = f.nextBatchCalls.length;
  f.setClock(new Date(f.getClock().getTime() + 5_000));
  const busyRes = await f.flow.handleApplicationTimeout({
    tenantId: 'salon-a',
    slotId: 'slot-crash-lease',
    applicationId: subCrash.application.id,
  });
  assert.deepEqual(busyRes, { status: 'retry' });
  assert.equal(f.nextBatchCalls.length, callsBeforeCrashRetry);
  assert.equal((await f.store.getSlot('salon-a', 'slot-crash-lease')).nextBatchPendingTriggerId, subCrash.application.id);

  // Redelivery after 25s lease expires -> acquires lease, enqueues next batch, clears nextBatchPendingTriggerId!
  f.setClock(new Date(f.getClock().getTime() + 25_000));
  const recoveredRes = await f.flow.handleApplicationTimeout({
    tenantId: 'salon-a',
    slotId: 'slot-crash-lease',
    applicationId: subCrash.application.id,
  });
  assert.deepEqual(recoveredRes, {
    status: 'already_decided',
    currentStatus: 'timed_out',
    nextBatchRequested: true,
  });
  assert.equal(f.nextBatchCalls.length, callsBeforeCrashRetry + 1);
  assert.equal((await f.store.getSlot('salon-a', 'slot-crash-lease')).nextBatchPendingTriggerId, undefined);
});
