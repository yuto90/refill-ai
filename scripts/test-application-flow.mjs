import assert from 'node:assert/strict';
import test from 'node:test';
import { createInMemoryFirestoreAdapter } from '../dist/data/firestore-adapter.js';
import { DEFAULT_APPLICATION_TIMEOUT_MINUTES } from '../dist/data/types.js';
import {
  APPLICATION_REVIEW_TIMEOUT_ENV_KEY,
  createApplicationFlow,
  isApplicationFlowEvent,
  resolveApplicationTimeoutMinutes,
} from '../dist/services/application-flow.js';
import { LineMessagingError } from '../dist/services/line-messaging.js';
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
  const replies = new Map();
  const pushed = [];
  const scheduledTimeouts = [];
  const nextBatchCalls = [];
  const errors = [];

  const replyMessage = async (tenantId, replyToken, messages) => {
    replies.set(replyToken, { tenantId, messages });
  };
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

  const flow = createApplicationFlow({
    getStore: () => store,
    replyMessage,
    pushMessage,
    scheduleApplicationTimeout,
    enqueueNextRefillBatch,
    reviewTimeoutMinutes,
    leadMinutes,
    now: () => clock,
    env,
    logError: (msg) => { errors.push(msg); },
  });

  const postback = async (tenantId, eventId, userId, data) => {
    const event = {
      eventType: 'postback',
      userId,
      replyToken: `rt-${eventId}`,
      postbackData: data,
    };
    assert.equal(isApplicationFlowEvent(event), true);
    await flow.handleEvent(event, { tenantId, eventId });
    return replies.get(`rt-${eventId}`)?.messages;
  };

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
    replies,
    pushed,
    scheduledTimeouts,
    nextBatchCalls,
    errors,
    postback,
    setClock,
    advanceMinutes,
    getClock: () => clock,
    staffPushes,
    customerPushes,
  };
}

test('isApplicationFlowEvent matches application actions only and resolveApplicationTimeoutMinutes defaults to 30m with configurable override', () => {
  for (const action of [
    'apply_slot',
    'confirm_apply',
    'cancel_apply',
    'approve_application',
    'reject_application',
  ]) {
    assert.equal(
      isApplicationFlowEvent({ eventType: 'postback', postbackData: `action=${action}&slotId=s1` }),
      true,
    );
  }
  assert.equal(isApplicationFlowEvent({ eventType: 'postback', postbackData: 'action=start_booking' }), false);
  assert.equal(isApplicationFlowEvent({ eventType: 'message', text: 'apply_slot' }), false);

  assert.equal(DEFAULT_APPLICATION_TIMEOUT_MINUTES, 30);
  assert.equal(resolveApplicationTimeoutMinutes({ env: {} }), 30);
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

test('shows saved profile confirmation card only (no re-entry), delivers staff Flex card to max 5 staff, approves winner exclusively, and bulk-notifies all other applicants including rejected and timed-out', async () => {
  const f = createFixture();
  const slotStart = new Date('2026-12-15T05:00:00Z'); // 12/15 14:00 JST (4h ahead)
  await f.store.createMenu('salon-a', 'cut', { name: 'カット', durationMinutes: 45 });
  await f.store.createSlot('salon-a', 'slot-1', { startAt: slotStart, durationMinutes: 45 });

  await f.store.upsertWaitlistProfile('salon-a', 'U_CUST_1', {
    customerName: '山田 花子',
    visitType: 'new',
    menuId: 'cut',
  });
  await f.store.upsertWaitlistProfile('salon-a', 'U_CUST_2', {
    customerName: '佐藤 太郎',
    visitType: 'returning',
    freeTextMenu: 'カラーとトリートメント相談',
  });
  await f.store.upsertWaitlistProfile('salon-a', 'U_CUST_3', {
    customerName: '鈴木 次郎',
    visitType: 'new',
    menuId: 'cut',
  });
  await f.store.upsertWaitlistProfile('salon-a', 'U_CUST_4', {
    customerName: '高橋 美咲',
    visitType: 'returning',
    freeTextMenu: '前髪カットのみ',
  });

  // 1. Customer 1 taps "この枠に応募する" -> receives saved profile confirmation card ONLY (no re-entry)
  const confirmCardReply = await f.postback('salon-a', 'evt-apply-1', 'U_CUST_1', 'action=apply_slot&slotId=slot-1');
  assert.equal(confirmCardReply.length, 1);
  assert.equal(confirmCardReply[0].type, 'flex');
  assert.equal(confirmCardReply[0].altText.includes('山田'), false);
  const confirmTexts = confirmCardReply[0].contents.body.contents
    .filter((c) => c.type === 'text')
    .map((c) => c.text);
  assert.ok(confirmTexts.some((t) => t.includes('12/15 14:00〜14:45')));
  assert.ok(confirmTexts.some((t) => t.includes('枠長：45分')));
  assert.ok(confirmTexts.some((t) => t.includes('お名前：山田 花子')));
  assert.ok(confirmTexts.some((t) => t.includes('メニュー：カット')));
  assert.ok(confirmTexts.some((t) => t.includes('ご来店区分：新規')));
  const confirmButton = confirmCardReply[0].contents.footer.contents[0];
  assert.equal(confirmButton.action.data, 'action=confirm_apply&slotId=slot-1');

  // Customer 2 (free-text profile) also sees confirmation card without re-entry
  const confirmCard2 = await f.postback('salon-a', 'evt-apply-2', 'U_CUST_2', 'action=apply_slot&slotId=slot-1');
  assert.equal(confirmCard2[0].type, 'flex');
  const confirmTexts2 = confirmCard2[0].contents.body.contents
    .filter((c) => c.type === 'text')
    .map((c) => c.text);
  assert.ok(confirmTexts2.some((t) => t.includes('希望施術：カラーとトリートメント相談')));
  assert.ok(confirmTexts2.some((t) => t.includes('ご来店区分：再来')));

  // Customer without profile is guided gracefully
  const noProfileReply = await f.postback('salon-a', 'evt-no-profile', 'U_NO_PROFILE', 'action=apply_slot&slotId=slot-1');
  assert.match(noProfileReply[0].text, /プロフィール情報が見つかりませんでした/);

  // 2. Customer 1 taps confirm -> submitted, promoted to reviewing, Flex card pushed to max 5 staff (not 6th), 30m timeout scheduled
  const sub1Reply = await f.postback('salon-a', 'evt-confirm-1', 'U_CUST_1', 'action=confirm_apply&slotId=slot-1');
  assert.match(sub1Reply[0].text, /応募を受け付けました/);
  assert.equal(f.staffPushes('salon-a').length, MAX_STAFF_RECIPIENTS);
  assert.deepEqual(
    f.staffPushes('salon-a').map((p) => p.userId),
    ['U_STAFF_1', 'U_STAFF_2', 'U_STAFF_3', 'U_STAFF_4', 'U_STAFF_5'],
  );
  assert.equal(f.staffPushes('salon-a')[0].messages[0].type, 'flex');
  assert.equal(f.scheduledTimeouts.length, 1);
  assert.equal(f.scheduledTimeouts[0].timeoutMinutes, 30);
  assert.deepEqual(
    f.scheduledTimeouts[0].reviewDeadlineAt,
    new Date(f.getClock().getTime() + 30 * 60_000),
  );
  const app1Id = f.scheduledTimeouts[0].applicationId;

  // Duplicate tap by Customer 1 with new eventId does not duplicate application or staff push
  const dup1Reply = await f.postback('salon-a', 'evt-confirm-1-dup', 'U_CUST_1', 'action=confirm_apply&slotId=slot-1');
  assert.match(dup1Reply[0].text, /すでに応募済み/);
  assert.equal(f.staffPushes('salon-a').length, 5);
  assert.equal(f.scheduledTimeouts.length, 1);

  // Customers 2, 3, 4 confirm -> queued in FIFO order (no extra staff push or timeout yet)
  await f.postback('salon-a', 'evt-confirm-2', 'U_CUST_2', 'action=confirm_apply&slotId=slot-1');
  await f.postback('salon-a', 'evt-confirm-3', 'U_CUST_3', 'action=confirm_apply&slotId=slot-1');
  await f.postback('salon-a', 'evt-confirm-4', 'U_CUST_4', 'action=confirm_apply&slotId=slot-1');
  assert.equal(f.staffPushes('salon-a').length, 5);
  assert.equal(f.scheduledTimeouts.length, 1);

  // Non-staff user and other-tenant staff cannot OK or reject
  const nonStaffApprove = await f.postback(
    'salon-a', 'evt-nonstaff-ok', 'U_CUST_1',
    `action=approve_application&slotId=slot-1&applicationId=${app1Id}`,
  );
  const otherTenantReject = await f.postback(
    'salon-a', 'evt-other-tenant-rej', 'U_STAFF_B1',
    `action=reject_application&slotId=slot-1&applicationId=${app1Id}`,
  );
  assert.equal(nonStaffApprove, undefined);
  assert.equal(otherTenantReject, undefined);
  assert.equal((await f.store.getApplication('salon-a', app1Id)).status, 'reviewing');

  // 3. Staff rejects Customer 1 -> NO push to Customer 1; Customer 2 auto-promoted with card & timeout
  const rej1Reply = await f.postback(
    'salon-a', 'evt-reject-1', 'U_STAFF_1',
    `action=reject_application&slotId=slot-1&applicationId=${app1Id}`,
  );
  assert.match(rej1Reply[0].text, /次の応募者の確認カードをお送りしました/);
  assert.equal(f.customerPushes('U_CUST_1').length, 0, 'rejected applicant must NOT be notified immediately');
  assert.equal(f.staffPushes('salon-a').length, 10);
  assert.equal(f.scheduledTimeouts.length, 2);
  const app2Id = f.scheduledTimeouts[1].applicationId;
  assert.equal((await f.store.getApplication('salon-a', app2Id)).userId, 'U_CUST_2');

  // 4. Staff ignores Customer 2 -> before 30m deadline returns not_due; at 30m times out -> NO push to Customer 2; Customer 3 auto-promoted
  f.advanceMinutes(29);
  const earlyTimeout = await f.flow.handleApplicationTimeout({
    tenantId: 'salon-a', slotId: 'slot-1', applicationId: app2Id,
  });
  assert.equal(earlyTimeout.status, 'not_due');
  assert.equal(f.staffPushes('salon-a').length, 10);

  f.advanceMinutes(1);
  const timeout2 = await f.flow.handleApplicationTimeout({
    tenantId: 'salon-a', slotId: 'slot-1', applicationId: app2Id,
  });
  assert.equal(timeout2.status, 'promoted');
  assert.equal(timeout2.nextApplication.userId, 'U_CUST_3');
  assert.equal(f.customerPushes('U_CUST_2').length, 0, 'timed-out applicant must NOT be notified immediately');
  assert.equal(f.staffPushes('salon-a').length, 15);
  assert.equal(f.scheduledTimeouts.length, 3);
  const app3Id = f.scheduledTimeouts[2].applicationId;

  // 5. Staff taps OK on Customer 3 -> Customer 3 gets confirmation; Customer 1 (rejected), Customer 2 (timed_out), and Customer 4 (queued->closed) ALL get bulk 「埋まりました」 push!
  const approveReply = await f.postback(
    'salon-a', 'evt-approve-3', 'U_STAFF_2',
    `action=approve_application&slotId=slot-1&applicationId=${app3Id}`,
  );
  assert.match(approveReply[0].text, /応募を確定しました/);
  assert.match(approveReply[0].text, /鈴木 次郎/);

  assert.equal(f.customerPushes('U_CUST_3').length, 1);
  assert.match(f.customerPushes('U_CUST_3')[0].messages[0].text, /ご予約が確定しました/);
  assert.match(f.customerPushes('U_CUST_3')[0].messages[0].text, /メニュー：カット/);

  for (const losingUser of ['U_CUST_1', 'U_CUST_2', 'U_CUST_4']) {
    const msgs = f.customerPushes(losingUser);
    assert.equal(msgs.length, 1, `${losingUser} must receive exactly one bulk filled push`);
    assert.match(msgs[0].messages[0].text, /埋まりました/);
    assert.equal(msgs[0].messages[0].text.includes('見送り'), false);
    assert.equal(msgs[0].messages[0].text.includes('時間切れ'), false);
  }

  // Re-tapping OK is idempotent: no duplicate pushes to winner or losers
  const dupApprove = await f.postback(
    'salon-a', 'evt-approve-3-dup', 'U_STAFF_3',
    `action=approve_application&slotId=slot-1&applicationId=${app3Id}`,
  );
  assert.match(dupApprove[0].text, /すでに確定済み/);
  assert.equal(f.customerPushes('U_CUST_3').length, 1);
  assert.equal(f.customerPushes('U_CUST_1').length, 1);
  assert.equal(f.customerPushes('U_CUST_2').length, 1);
  assert.equal(f.customerPushes('U_CUST_4').length, 1);
});

test('triggers next refill batch callback when all applicants are rejected or timed out, and supports custom timeout configuration', async () => {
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

  await f.postback('salon-a', 'e1', 'U_A1', 'action=confirm_apply&slotId=slot-exhaust');
  await f.postback('salon-a', 'e2', 'U_A2', 'action=confirm_apply&slotId=slot-exhaust');
  assert.equal(f.scheduledTimeouts.length, 1);
  assert.equal(f.scheduledTimeouts[0].timeoutMinutes, 15);
  assert.deepEqual(
    f.scheduledTimeouts[0].reviewDeadlineAt,
    new Date(f.getClock().getTime() + 15 * 60_000),
  );
  const app1Id = f.scheduledTimeouts[0].applicationId;

  // Reject A1 -> promotes A2 with 15m deadline; no next batch yet
  await f.postback('salon-a', 'e-rej-1', 'U_STAFF_1', `action=reject_application&slotId=slot-exhaust&applicationId=${app1Id}`);
  assert.equal(f.nextBatchCalls.length, 0);
  assert.equal(f.scheduledTimeouts.length, 2);
  const app2Id = f.scheduledTimeouts[1].applicationId;
  assert.deepEqual(
    f.scheduledTimeouts[1].reviewDeadlineAt,
    new Date(f.getClock().getTime() + 15 * 60_000),
  );

  // Timeout A2 after 15m -> queue exhausted -> triggers enqueueNextRefillBatch callback!
  f.advanceMinutes(15);
  const timeoutRes = await f.flow.handleApplicationTimeout({
    tenantId: 'salon-a', slotId: 'slot-exhaust', applicationId: app2Id,
  });
  assert.equal(timeoutRes.status, 'exhausted');
  assert.equal(timeoutRes.nextBatchRequested, true);
  assert.deepEqual(f.nextBatchCalls, [{
    tenantId: 'salon-a',
    slotId: 'slot-exhaust',
    reason: 'applicants_exhausted',
    triggerApplicationId: app2Id,
  }]);
  // Still zero pushes to A1 or A2 (slot is still open!)
  assert.equal(f.customerPushes('U_A1').length, 0);
  assert.equal(f.customerPushes('U_A2').length, 0);

  // Next-batch applicant arrives -> immediately promoted to reviewing and sent to staff
  await f.postback('salon-a', 'e3', 'U_B1', 'action=confirm_apply&slotId=slot-exhaust');
  assert.equal(f.staffPushes('salon-a').length, 3);
  assert.equal(f.scheduledTimeouts.length, 3);
  const app3Id = f.scheduledTimeouts[2].applicationId;

  // Rejecting the last applicant via staff button also triggers next refill batch
  const rej3Reply = await f.postback(
    'salon-a', 'e-rej-3', 'U_STAFF_1',
    `action=reject_application&slotId=slot-exhaust&applicationId=${app3Id}`,
  );
  assert.match(rej3Reply[0].text, /次のキャンセル待ちの方へ自動で案内をお送りします/);
  assert.equal(f.nextBatchCalls.length, 2);
  assert.equal(f.nextBatchCalls[1].triggerApplicationId, app3Id);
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
  await f.postback('salon-a', 'ec1', 'U_C1', 'action=confirm_apply&slotId=slot-open');
  await f.postback('salon-a', 'ec2', 'U_C2', 'action=confirm_apply&slotId=slot-open');
  const app1Id = f.scheduledTimeouts[0].applicationId;
  await f.postback('salon-a', 'ec1-rej', 'U_STAFF_1', `action=reject_application&slotId=slot-open&applicationId=${app1Id}`);

  // slot-reserved: C3 approved before deadline
  await f.postback('salon-a', 'ec3', 'U_C3', 'action=confirm_apply&slotId=slot-reserved');
  const app3Id = f.scheduledTimeouts[2].applicationId;
  await f.postback('salon-a', 'ec3-ok', 'U_STAFF_1', `action=approve_application&slotId=slot-reserved&applicationId=${app3Id}`);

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

test('handles concurrent multi-staff OK presses exclusively and concurrent OK vs reject without duplicate notifications', async () => {
  const f = createFixture({
    env: { LINE_TENANT_STAFF_USER_IDS_SALON_A: 'U_STAFF_1, U_STAFF_2, U_STAFF_3' },
  });
  const slotStart = new Date('2026-12-15T05:00:00Z');
  await f.store.createSlot('salon-a', 'slot-race', { startAt: slotStart, durationMinutes: 30 });
  await f.store.upsertWaitlistProfile('salon-a', 'U_R1', {
    customerName: '競合1', visitType: 'new', freeTextMenu: 'カット',
  });
  await f.store.upsertWaitlistProfile('salon-a', 'U_R2', {
    customerName: '競合2', visitType: 'returning', freeTextMenu: 'カラー',
  });

  // Concurrent customer submissions serialize cleanly: only 1 gets promoted to reviewing & sent to staff
  await Promise.all([
    f.postback('salon-a', 'race-sub-1', 'U_R1', 'action=confirm_apply&slotId=slot-race'),
    f.postback('salon-a', 'race-sub-2', 'U_R2', 'action=confirm_apply&slotId=slot-race'),
  ]);
  assert.equal(f.scheduledTimeouts.length, 1);
  assert.equal(f.staffPushes('salon-a').length, 3);
  const firstAppId = f.scheduledTimeouts[0].applicationId;
  const firstApp = await f.store.getApplication('salon-a', firstAppId);
  const winnerUser = firstApp.userId;
  const loserUser = winnerUser === 'U_R1' ? 'U_R2' : 'U_R1';

  // 3 staff tap OK simultaneously -> exactly 1 succeeds, 2 see "すでに確定済み", customer receives exactly 1 push each
  const [r1, r2, r3] = await Promise.all([
    f.postback('salon-a', 'ok-1', 'U_STAFF_1', `action=approve_application&slotId=slot-race&applicationId=${firstAppId}`),
    f.postback('salon-a', 'ok-2', 'U_STAFF_2', `action=approve_application&slotId=slot-race&applicationId=${firstAppId}`),
    f.postback('salon-a', 'ok-3', 'U_STAFF_3', `action=approve_application&slotId=slot-race&applicationId=${firstAppId}`),
  ]);
  const replyTexts = [r1[0].text, r2[0].text, r3[0].text];
  assert.equal(replyTexts.filter((t) => t.includes('応募を確定しました')).length, 1);
  assert.equal(replyTexts.filter((t) => t.includes('すでに確定済み')).length, 2);
  assert.equal(f.customerPushes(winnerUser).length, 1);
  assert.equal(f.customerPushes(loserUser).length, 1);
  assert.match(f.customerPushes(winnerUser)[0].messages[0].text, /ご予約が確定しました/);
  assert.match(f.customerPushes(loserUser)[0].messages[0].text, /埋まりました/);
});

test('never logs customerName, freeTextMenu, or userId when push, timeout scheduler, or next-batch callbacks throw errors', async () => {
  const secretName = '極秘氏名テスト太郎';
  const secretFreeText = '極秘自由記述ブリーチ縮毛矯正';
  const secretUserId = 'U_SECRET_CUSTOMER_987654';
  const secretLoserId = 'U_SECRET_LOSER_123456';

  const f = createFixture({
    env: { LINE_TENANT_STAFF_USER_IDS_SALON_A: 'U_STAFF_1' },
    pushImpl: async (_tenantId, userId) => {
      if (userId === secretUserId || userId === secretLoserId) {
        throw new Error(`failed pushing to ${userId} ${secretName} ${secretFreeText}`);
      }
      if (userId === 'U_STAFF_1') {
        throw new LineMessagingError('http', 500);
      }
    },
    scheduleImpl: async () => {
      throw new Error(`scheduler error ${secretUserId} ${secretName} ${secretFreeText}`);
    },
    nextBatchImpl: async () => {
      throw new Error(`next batch error ${secretUserId} ${secretName} ${secretFreeText}`);
    },
  });

  const slotStart = new Date('2026-12-15T05:00:00Z');
  await f.store.createSlot('salon-a', 'slot-err-1', { startAt: slotStart, durationMinutes: 30 });
  await f.store.createSlot('salon-a', 'slot-err-2', { startAt: slotStart, durationMinutes: 30 });
  await f.store.upsertWaitlistProfile('salon-a', secretUserId, {
    customerName: secretName, visitType: 'new', freeTextMenu: secretFreeText,
  });
  await f.store.upsertWaitlistProfile('salon-a', secretLoserId, {
    customerName: '敗者テスト', visitType: 'returning', freeTextMenu: 'カット',
  });

  // Trigger staff push error + timeout schedule error + approve customer push error
  const subReply = await f.postback('salon-a', 'err-sub-1', secretUserId, 'action=confirm_apply&slotId=slot-err-1');
  assert.match(subReply[0].text, /応募を受け付けました/);
  await f.postback('salon-a', 'err-sub-2', secretLoserId, 'action=confirm_apply&slotId=slot-err-1');
  const apps1 = await f.store.listApplicationsBySlot('salon-a', 'slot-err-1');
  const okReply = await f.postback(
    'salon-a', 'err-ok-1', 'U_STAFF_1',
    `action=approve_application&slotId=slot-err-1&applicationId=${apps1[0].id}`,
  );
  assert.match(okReply[0].text, /応募を確定しました/);

  // Trigger reject -> nextBatch error + auto-close staff/customer push errors
  await f.postback('salon-a', 'err-sub-3', secretUserId, 'action=confirm_apply&slotId=slot-err-2');
  const apps2 = await f.store.listApplicationsBySlot('salon-a', 'slot-err-2');
  await f.postback(
    'salon-a', 'err-rej-3', 'U_STAFF_1',
    `action=reject_application&slotId=slot-err-2&applicationId=${apps2[0].id}`,
  );
  f.setClock('2026-12-15T04:00:00Z');
  await f.flow.handleSlotAutoClose({ tenantId: 'salon-a', slotId: 'slot-err-2' });

  assert.ok(f.errors.length >= 4, 'expected error logs from failing dependencies');
  for (const log of f.errors) {
    assert.equal(log.includes(secretName), false, 'error log must never contain customerName');
    assert.equal(log.includes(secretFreeText), false, 'error log must never contain freeTextMenu');
    assert.equal(log.includes(secretUserId), false, 'error log must never contain customer userId');
    assert.equal(log.includes(secretLoserId), false, 'error log must never contain loser userId');
  }
});

test('handles cancel_apply, closed/too-close slots, stale staff buttons, same-eventId retries, and OK vs reject race', async () => {
  const f = createFixture({
    initialTime: '2026-12-15T01:00:00Z',
    env: { LINE_TENANT_STAFF_USER_IDS_SALON_A: 'U_STAFF_1, U_STAFF_2' },
  });
  const futureStart = new Date('2026-12-15T05:00:00Z');
  const soonStart = new Date('2026-12-15T01:45:00Z'); // 45m ahead (< 60m)
  await f.store.createSlot('salon-a', 'slot-cancel', { startAt: futureStart, durationMinutes: 30 });
  await f.store.createSlot('salon-a', 'slot-soon', { startAt: soonStart, durationMinutes: 30 });
  await f.store.createSlot('salon-a', 'slot-closed', { startAt: futureStart, durationMinutes: 30 });
  await f.store.closeSlot('salon-a', { slotId: 'slot-closed', reason: 'staff_cancelled' });
  await f.store.upsertWaitlistProfile('salon-a', 'U_E1', {
    customerName: 'エッジ太郎', visitType: 'new', freeTextMenu: 'カット',
  });

  // cancel_apply replies cleanly without creating any application
  const cancelReply = await f.postback('salon-a', 'evt-cancel', 'U_E1', 'action=cancel_apply&slotId=slot-cancel');
  assert.match(cancelReply[0].text, /応募をキャンセルしました/);
  assert.equal((await f.store.listApplicationsBySlot('salon-a', 'slot-cancel')).length, 0);

  // apply_slot on closed and too-close slots
  const closedApply = await f.postback('salon-a', 'evt-closed-apply', 'U_E1', 'action=apply_slot&slotId=slot-closed');
  assert.match(closedApply[0].text, /埋まっているか、募集を終了しています/);
  const soonApply = await f.postback('salon-a', 'evt-soon-apply', 'U_E1', 'action=apply_slot&slotId=slot-soon');
  assert.match(soonApply[0].text, /応募受付は終了しました/);

  // Same eventId retry on confirm_apply does not duplicate staff push (dedupeKey protects it)
  await f.postback('salon-a', 'evt-retry-same', 'U_E1', 'action=confirm_apply&slotId=slot-cancel');
  const retryReply = await f.postback('salon-a', 'evt-retry-same', 'U_E1', 'action=confirm_apply&slotId=slot-cancel');
  assert.match(retryReply[0].text, /応募を受け付けました/);
  assert.equal(f.staffPushes('salon-a').length, 2); // 2 staff x 1 delivery (not 4)
  assert.equal((await f.store.listApplicationsBySlot('salon-a', 'slot-cancel')).length, 1);

  // Already-applied user tapping apply_slot sees already-applied notice
  const reApply = await f.postback('salon-a', 'evt-reapply', 'U_E1', 'action=apply_slot&slotId=slot-cancel');
  assert.match(reApply[0].text, /すでに応募済み/);

  // Concurrent OK vs reject on the same reviewing application: exactly one wins cleanly
  const appId = f.scheduledTimeouts[0].applicationId;
  const [okRes, rejRes] = await Promise.all([
    f.postback('salon-a', 'evt-race-ok', 'U_STAFF_1', `action=approve_application&slotId=slot-cancel&applicationId=${appId}`),
    f.postback('salon-a', 'evt-race-rej', 'U_STAFF_2', `action=reject_application&slotId=slot-cancel&applicationId=${appId}`),
  ]);
  const finalApp = await f.store.getApplication('salon-a', appId);
  if (finalApp.status === 'approved') {
    assert.match(okRes[0].text, /応募を確定しました/);
    assert.match(rejRes[0].text, /確定または募集終了しています|すでに確定済み/);
    assert.equal(f.customerPushes('U_E1').length, 1);
  } else {
    assert.equal(finalApp.status, 'rejected');
    assert.match(rejRes[0].text, /応募を見送りました/);
    assert.match(okRes[0].text, /すでに見送り済み/);
    assert.equal(f.customerPushes('U_E1').length, 0);
  }
});
