import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import test from 'node:test';
import { createInMemoryFirestoreAdapter } from '../dist/data/firestore-adapter.js';
import { DEFAULT_MENU_ID, DEFAULT_MENU_NAME } from '../dist/data/types.js';
import { lineReceiptTaskId } from '../dist/line-receipt.js';
import { refillTaskId } from '../dist/refill-task.js';
import { createLineWorker } from '../dist/routes/line-worker.js';
import { createWebhook } from '../dist/routes/webhook.js';
import { createBooking } from '../dist/services/booking.js';
import { createCancelPrevention } from '../dist/services/cancel-prevention.js';
import { createLineMessagingClient, LineMessagingError } from '../dist/services/line-messaging.js';
import {
  buildApplicationReviewCard,
  buildStaffNotificationMessages,
  createStaffNotifier,
  formatStaffNotification,
  MAX_STAFF_RECIPIENTS,
} from '../dist/services/staff-notifier.js';

const now = () => new Date('2026-12-15T01:00:00Z'); // 2026-12-15 10:00 JST
const queue = 'fixture-staff-notify';
const hash = (id) => createHash('sha256').update(id).digest('hex');

function createWorkerFixture(t, { staffEnv = {}, secrets = {}, pushImpl, replyImpl } = {}) {
  const tenantSecrets = {
    default: 'secret-default',
    'salon-a': 'secret-salon-a',
    'salon-b': 'secret-salon-b',
    'salon-empty': 'secret-salon-empty',
    ...secrets,
  };
  const saved = new Map();
  const setEnv = (key, value) => {
    if (!saved.has(key)) saved.set(key, process.env[key]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  };
  setEnv('LINE_CHANNEL_SECRET', tenantSecrets.default);
  for (const [tenant, secret] of Object.entries(tenantSecrets)) {
    if (tenant === 'default') continue;
    setEnv('LINE_TENANT_SECRET_' + tenant.toUpperCase().replaceAll('-', '_'), secret);
  }
  const env = { ...staffEnv };
  t.after(() => {
    for (const [key, value] of saved.entries()) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  const store = createInMemoryFirestoreAdapter(now);
  const replies = new Map();
  const pushed = [];
  const notifications = [];

  const push = async (tenantId, userId, messages, retryKey) => {
    pushed.push({ tenantId, userId, messages, retryKey });
    if (pushImpl) await pushImpl(tenantId, userId, messages, retryKey);
  };
  const reply = async (tenantId, replyToken, messages) => {
    if (replyImpl) await replyImpl(tenantId, replyToken, messages);
    replies.set(replyToken, { tenantId, messages });
  };

  const makeWorker = (customReply = reply, customPush = push) => createLineWorker(queue, {
    getStore: () => store,
    now,
    env,
    reply: customReply,
    push: customPush,
    enqueue: async (event) => { notifications.push(event); },
  });

  const worker = makeWorker();
  const webhook = createWebhook(async () => {}, () => store);

  const deliver = (tenantId, eventId, targetWorker = worker) => targetWorker.request('/internal/line-receipt', {
    method: 'POST',
    headers: {
      'X-CloudTasks-QueueName': queue,
      'X-CloudTasks-TaskName': lineReceiptTaskId(eventId, tenantId),
      'X-Refill-Tenant': tenantId,
      'X-Refill-Event-Id': eventId,
    },
  });

  const sendPostback = async (tenantId, eventId, userId, data, date) => {
    const body = JSON.stringify({
      events: [{
        webhookEventId: eventId,
        type: 'postback',
        replyToken: eventId,
        source: { userId },
        postback: { data, ...(date !== undefined && { params: { date } }) },
      }],
    });
    const secret = tenantSecrets[tenantId];
    const path = tenantId === 'default' ? '/webhook/line' : `/webhook/line/${tenantId}`;
    const res = await webhook.request(path, {
      method: 'POST',
      body,
      headers: { 'x-line-signature': createHmac('sha256', secret).update(body).digest('base64') },
    });
    assert.equal(res.status, 200);
    const receiptRes = await deliver(tenantId, eventId);
    assert.equal(receiptRes.status, 204);
    return replies.get(eventId)?.messages?.[0];
  };

  const notifyRefill = ({ tenantId, slotId, reservationId }) => worker.request('/internal/refill-notify', {
    method: 'POST',
    headers: {
      'X-CloudTasks-QueueName': queue,
      'X-CloudTasks-TaskName': refillTaskId({ tenantId, slotId, reservationId }),
      'X-Refill-Tenant': tenantId,
      'X-Refill-Slot-Id': slotId,
      'X-Refill-Reservation-Id': reservationId,
    },
  });

  return { store, replies, pushed, notifications, worker, makeWorker, webhook, deliver, sendPostback, notifyRefill, env };
}

test('formatStaffNotification builds concise 3-4 line text for all 4 events without PII', () => {
  const slot1 = new Date('2026-12-15T05:00:00Z'); // 12/15 14:00 JST
  const slot2 = new Date('2026-12-16T01:30:00Z'); // 12/16 10:30 JST

  const booked = formatStaffNotification({
    type: 'booking_confirmed',
    startAt: slot1,
    durationMinutes: 45,
    menuName: 'カット',
  });
  assert.equal(booked, [
    '【新規予約が確定しました】',
    '日時：12/15 14:00〜14:45',
    'メニュー：カット',
  ].join('\n'));
  assert.ok(booked.split('\n').length >= 3 && booked.split('\n').length <= 4);

  const bookedDefault = formatStaffNotification({
    type: 'booking_confirmed',
    startAt: slot1,
  });
  assert.equal(bookedDefault, [
    '【新規予約が確定しました】',
    '日時：12/15 14:00〜14:30',
    `メニュー：${DEFAULT_MENU_NAME}`,
  ].join('\n'));

  const rescheduled = formatStaffNotification({
    type: 'reservation_rescheduled',
    previousStartAt: slot1,
    previousDurationMinutes: 30,
    startAt: slot2,
    durationMinutes: 60,
    menuName: 'カラー',
  });
  assert.equal(rescheduled, [
    '【予約日時が変更されました】',
    '日時：12/15 14:00〜14:30 → 12/16 10:30〜11:30',
    'メニュー：カラー',
  ].join('\n'));
  assert.ok(rescheduled.split('\n').length >= 3 && rescheduled.split('\n').length <= 4);

  const cancelledNone = formatStaffNotification({
    type: 'reservation_cancelled',
    startAt: slot1,
    durationMinutes: 30,
    waitlistCount: 0,
    refillStarted: false,
  });
  assert.equal(cancelledNone, [
    '【予約がキャンセルされました】',
    '日時：12/15 14:00〜14:30',
    `メニュー：${DEFAULT_MENU_NAME}`,
    'キャンセル待ちなし（空き枠再販の案内なし）',
  ].join('\n'));

  const cancelledStarted = formatStaffNotification({
    type: 'reservation_cancelled',
    startAt: slot1,
    durationMinutes: 45,
    menuName: 'カット',
    waitlistCount: 2,
    refillStarted: true,
  });
  assert.equal(cancelledStarted, [
    '【予約がキャンセルされました】',
    '日時：12/15 14:00〜14:45',
    'メニュー：カット',
    'キャンセル待ち：2名（空き枠再販の案内を開始しました）',
  ].join('\n'));

  const cancelledNotStarted = formatStaffNotification({
    type: 'reservation_cancelled',
    startAt: slot1,
    durationMinutes: 45,
    menuName: 'カット',
    waitlistCount: 2,
    refillStarted: false,
  });
  assert.equal(cancelledNotStarted, [
    '【予約がキャンセルされました】',
    '日時：12/15 14:00〜14:45',
    'メニュー：カット',
    'キャンセル待ち：2名（空き枠再販の案内は行っていません）',
  ].join('\n'));

  const refilled = formatStaffNotification({
    type: 'refill_claimed',
    startAt: slot1,
    durationMinutes: 30,
  });
  assert.equal(refilled, [
    '【空き枠が埋まりました】',
    '日時：12/15 14:00〜14:30',
    `メニュー：${DEFAULT_MENU_NAME}`,
    'キャンセル待ちからの自動再販で確定しました',
  ].join('\n'));
  assert.ok(refilled.split('\n').length >= 3 && refilled.split('\n').length <= 4);
});

test('caps recipients at 5, skips unset/empty tenants, isolates tenants, and supports pluggable channels', async () => {
  const pushed = [];
  const errors = [];
  const env = {
    LINE_STAFF_USER_IDS: 'U_DEF_1',
    LINE_TENANT_STAFF_USER_IDS_SALON_A: ' U1 , U2, U2, U3 , U4 , U5 , U6 , U7 ',
    LINE_TENANT_STAFF_USER_IDS_SALON_B: 'U_B1',
    LINE_TENANT_STAFF_USER_IDS_SALON_BLANK: '  ,  ',
  };
  const notifier = createStaffNotifier({
    env,
    pushMessage: async (tenantId, userId, messages, retryKey) => {
      pushed.push({ tenantId, userId, messages, retryKey });
    },
    logError: (msg) => { errors.push(msg); },
  });

  const event = {
    type: 'booking_confirmed',
    startAt: new Date('2026-12-15T05:00:00Z'),
    durationMinutes: 30,
    menuName: 'カット',
  };

  // Cap at first 5 unique staff IDs for salon-a
  await notifier.notify('salon-a', event, { dedupeKey: 'evt-cap' });
  assert.equal(MAX_STAFF_RECIPIENTS, 5);
  assert.deepEqual(
    pushed.map((p) => [p.tenantId, p.userId]),
    [
      ['salon-a', 'U1'],
      ['salon-a', 'U2'],
      ['salon-a', 'U3'],
      ['salon-a', 'U4'],
      ['salon-a', 'U5'],
    ],
  );
  for (const call of pushed) {
    assert.equal(call.messages.length, 1);
    assert.equal(call.messages[0].type, 'text');
    assert.match(call.retryKey, /^[a-f0-9-]{36}$/);
  }
  assert.equal(new Set(pushed.map((p) => p.retryKey)).size, 5);

  // default tenant uses LINE_STAFF_USER_IDS and does not leak to salon-a / salon-b
  await notifier.notify('default', event, { dedupeKey: 'evt-default' });
  assert.deepEqual(pushed.slice(5).map((p) => [p.tenantId, p.userId]), [['default', 'U_DEF_1']]);

  // Unset or whitespace-only tenants skip silently without errors
  await notifier.notify('salon-unset', event, { dedupeKey: 'evt-unset' });
  await notifier.notify('salon-blank', event, { dedupeKey: 'evt-blank' });
  assert.equal(pushed.length, 6);
  assert.equal(errors.length, 0);

  // Pluggable channel abstraction (e.g. future Slack/email channel)
  const externalDeliveries = [];
  const customNotifier = createStaffNotifier({
    channels: [{
      async send(delivery) {
        externalDeliveries.push(delivery);
      },
    }],
  });
  await customNotifier.notify('salon-b', event, { dedupeKey: 'evt-custom' });
  assert.equal(externalDeliveries.length, 1);
  assert.equal(externalDeliveries[0].tenantId, 'salon-b');
  assert.match(externalDeliveries[0].text, /【新規予約が確定しました】/);
});

test('uses tenant-scoped LINE Push client tokens so tenant A events never use tenant B credentials or staff', async () => {
  const requests = [];
  const env = {
    LINE_TENANT_STAFF_USER_IDS_SALON_A: 'U_STAFF_A',
    LINE_TENANT_STAFF_USER_IDS_SALON_B: 'U_STAFF_B',
    LINE_TENANT_ACCESS_TOKEN_SALON_A: 'token-a-fixture',
    LINE_TENANT_ACCESS_TOKEN_SALON_B: 'token-b-fixture',
  };
  const client = createLineMessagingClient({
    env,
    fetch: async (url, init) => {
      requests.push({ url: String(url), headers: init.headers, body: JSON.parse(init.body) });
      return new Response(null, { status: 200 });
    },
  });
  const notifier = createStaffNotifier({ pushMessage: client.pushMessage, env });

  await notifier.notify('salon-a', {
    type: 'booking_confirmed',
    startAt: new Date('2026-12-15T05:00:00Z'),
    durationMinutes: 30,
  }, { dedupeKey: 'tenant-isolation-1' });

  assert.equal(requests.length, 1);
  assert.equal(requests[0].headers.Authorization, 'Bearer token-a-fixture');
  assert.equal(requests[0].body.to, 'U_STAFF_A');
  assert.equal(requests[0].body.messages[0].type, 'text');
  assert.match(requests[0].headers['X-Line-Retry-Key'], /^[a-f0-9-]{36}$/);
});

test('notifies staff after DB commit for all 4 flows, never notifies on join_waitlist, and excludes customer PII', async (t) => {
  const slot1Start = new Date('2026-12-15T05:00:00Z'); // 12/15 14:00 JST
  const slot2Start = new Date('2026-12-15T07:00:00Z'); // 12/15 16:00 JST
  const soonStart = new Date('2026-12-15T01:30:00Z'); // 12/15 10:30 JST (30m from now -> below 60m lead)
  const customerId = 'U_CUSTOMER_PRIVATE_12345';
  const waiterId = 'U_WAITER_PRIVATE_67890';
  const waiter2Id = 'U_WAITER2_PRIVATE_99999';

  let commitChecks = 0;
  const f = createWorkerFixture(t, {
    staffEnv: {
      LINE_TENANT_STAFF_USER_IDS_SALON_A: 'U_STAFF_A1, U_STAFF_A2',
      LINE_TENANT_STAFF_USER_IDS_SALON_B: 'U_STAFF_B1',
    },
    pushImpl: async (tenantId, userId, [message]) => {
      if (userId === 'U_STAFF_A1' && message.type === 'text') {
        if (message.text.includes('【新規予約が確定しました】')) {
          assert.equal((await f.store.getSlot(tenantId, 'slot-1')).status, 'reserved');
          commitChecks++;
        } else if (message.text.includes('【予約日時が変更されました】')) {
          assert.equal((await f.store.getSlot(tenantId, 'slot-1')).status, 'open');
          assert.equal((await f.store.getSlot(tenantId, 'slot-2')).status, 'reserved');
          commitChecks++;
        } else if (message.text.includes('【予約がキャンセルされました】')) {
          commitChecks++;
        } else if (message.text.includes('【空き枠が埋まりました】')) {
          assert.equal((await f.store.getSlot(tenantId, 'slot-2')).status, 'reserved');
          commitChecks++;
        }
      }
    },
  });

  await f.store.createMenu('salon-a', 'cut', { name: 'カット', durationMinutes: 45 });
  await f.store.createSlot('salon-a', 'slot-1', { startAt: slot1Start, durationMinutes: 45 });
  await f.store.createSlot('salon-a', 'slot-2', { startAt: slot2Start, durationMinutes: 60 });
  await f.store.createSlot('salon-a', 'slot-soon', { startAt: soonStart, durationMinutes: 45 });
  await f.store.createSlot('salon-empty', 'empty-slot', { startAt: slot1Start, durationMinutes: 30 });

  const staffPushes = (tenant = 'salon-a') =>
    f.pushed.filter((p) => p.tenantId === tenant && p.userId.startsWith('U_STAFF_'));

  // 1. New booking confirmed (Step 3-D)
  const bookReply = await f.sendPostback('salon-a', 'evt-book-1', customerId, 'action=confirm_booking&slotId=slot-1&menuId=cut');
  assert.match(bookReply.text, /予約が確定しました/);
  assert.equal(staffPushes().length, 2);
  assert.deepEqual(staffPushes().map((p) => p.userId), ['U_STAFF_A1', 'U_STAFF_A2']);
  assert.equal(staffPushes()[0].messages[0].text, [
    '【新規予約が確定しました】',
    '日時：12/15 14:00〜14:45',
    'メニュー：カット',
  ].join('\n'));
  assert.equal(f.pushed.some((p) => p.userId === 'U_STAFF_B1'), false);

  // join_waitlist must NOT notify staff
  const waitReply1 = await f.sendPostback('salon-a', 'evt-wait-1', waiterId, 'action=join_waitlist&menuId=cut&targetDate=2026-12-15');
  assert.match(waitReply1.text, /キャンセル待ちに登録しました/);
  const waitReply2 = await f.sendPostback('salon-a', 'evt-wait-2', waiter2Id, 'action=join_waitlist&menuId=cut&targetDate=2026-12-15');
  assert.match(waitReply2.text, /キャンセル待ちに登録しました/);
  assert.equal(staffPushes().length, 2, 'join_waitlist must not send staff notifications');

  // 2. Reschedule confirmed (Step 3-A)
  const bookingId = 'booking-' + hash('evt-book-1');
  const reschedReply = await f.sendPostback(
    'salon-a', 'evt-resched-1', customerId,
    `action=reschedule&reservationId=${bookingId}&slotId=slot-2`,
  );
  assert.match(reschedReply.text, /予約を変更しました/);
  assert.equal(staffPushes().length, 4);
  assert.equal(staffPushes()[2].messages[0].text, [
    '【予約日時が変更されました】',
    '日時：12/15 14:00〜14:45 → 12/15 16:00〜17:00',
    'メニュー：カット',
  ].join('\n'));

  // 3a. Cancellation with 2 waiting users & refill started (Step 3-A)
  const cancelReply = await f.sendPostback(
    'salon-a', 'evt-cancel-1', customerId,
    `action=confirm_cancel&reservationId=${bookingId}`,
  );
  assert.match(cancelReply.text, /キャンセルしました/);
  assert.equal(staffPushes().length, 6);
  assert.equal(staffPushes()[4].messages[0].text, [
    '【予約がキャンセルされました】',
    '日時：12/15 16:00〜17:00',
    'メニュー：カット',
    'キャンセル待ち：2名（空き枠再販の案内を開始しました）',
  ].join('\n'));

  // Dispatch waitlist refill cards (customer push only, not staff push)
  assert.equal(f.notifications.length, 1);
  assert.equal((await f.notifyRefill(f.notifications[0])).status, 204);
  assert.equal(staffPushes().length, 6);

  // 4. Waitlist refill first-come claim confirmed (Step 3-B2)
  const claimReply = await f.sendPostback(
    'salon-a', 'evt-claim-1', waiterId,
    'action=claim_slot&slotId=slot-2&menuId=cut',
  );
  assert.match(claimReply.text, /予約が確定しました/);
  assert.equal(staffPushes().length, 8);
  assert.equal(staffPushes()[6].messages[0].text, [
    '【空き枠が埋まりました】',
    '日時：12/15 16:00〜17:00',
    'メニュー：カット',
    'キャンセル待ちからの自動再販で確定しました',
  ].join('\n'));

  // Losing claimant must NOT trigger staff notification
  const loseReply = await f.sendPostback(
    'salon-a', 'evt-claim-lose', waiter2Id,
    'action=claim_slot&slotId=slot-2&menuId=cut',
  );
  assert.match(loseReply.text, /先着で埋まってしまいました/);
  assert.equal(staffPushes().length, 8);

  // 3b. Cancellation within 60 min lead time -> waitlist exists but refill NOT started
  await f.store.claimOpenSlot('salon-a', 'slot-soon', 'res-soon', customerId, 'cut');
  await f.sendPostback('salon-a', 'evt-cancel-soon', customerId, 'action=confirm_cancel&reservationId=res-soon');
  assert.equal(staffPushes().length, 10);
  assert.equal(staffPushes()[8].messages[0].text, [
    '【予約がキャンセルされました】',
    '日時：12/15 10:30〜11:15',
    'メニュー：カット',
    'キャンセル待ち：1名（空き枠再販の案内は行っていません）',
  ].join('\n'));

  // 3c. Cancellation with 0 matching waitlists -> 「キャンセル待ちなし」 & default 30m menu
  await f.store.createSlot('salon-a', 'slot-next-day', { startAt: new Date('2026-12-16T05:00:00Z') });
  await f.store.claimOpenSlot('salon-a', 'slot-next-day', 'res-zero-wait', customerId, DEFAULT_MENU_ID);
  await f.sendPostback('salon-a', 'evt-cancel-zero', customerId, 'action=confirm_cancel&reservationId=res-zero-wait');
  assert.equal(staffPushes().length, 12);
  assert.equal(staffPushes()[10].messages[0].text, [
    '【予約がキャンセルされました】',
    '日時：12/16 14:00〜14:30',
    `メニュー：${DEFAULT_MENU_NAME}`,
    'キャンセル待ちなし（空き枠再販の案内なし）',
  ].join('\n'));

  // Unconfigured tenant booking succeeds without sending any staff push
  const emptyBook = await f.sendPostback(
    'salon-empty', 'evt-empty-book', customerId,
    `action=confirm_booking&slotId=empty-slot&menuId=${DEFAULT_MENU_ID}`,
  );
  assert.match(emptyBook.text, /予約が確定しました/);
  assert.equal(staffPushes('salon-empty').length, 0);

  // Verify DB commit preceded staff push and no customer PII leaked into any staff notification
  assert.ok(commitChecks >= 4);
  for (const call of staffPushes()) {
    const text = call.messages[0].text;
    assert.equal(text.includes(customerId), false, 'must not contain customer userId');
    assert.equal(text.includes(waiterId), false, 'must not contain waiter userId');
    assert.equal(text.includes(waiter2Id), false, 'must not contain waiter2 userId');
  }
});

test('does not fail customer flow, reply, or HTTP 204 when staff push fails partially or completely', async (t) => {
  const errors = [];
  const origConsoleError = console.error;
  console.error = (...args) => { errors.push(args.join(' ')); };
  t.after(() => { console.error = origConsoleError; });

  const deliveredTo = [];
  const f = createWorkerFixture(t, {
    staffEnv: {
      LINE_TENANT_STAFF_USER_IDS_SALON_A: 'U_STAFF_FAIL, U_STAFF_OK',
      LINE_TENANT_STAFF_USER_IDS_SALON_B: 'U_STAFF_MISSING_TOKEN',
    },
    pushImpl: async (tenantId, userId) => {
      if (userId === 'U_STAFF_FAIL') throw new LineMessagingError('http', 500);
      if (userId === 'U_STAFF_MISSING_TOKEN') throw new LineMessagingError('missing_token');
      deliveredTo.push([tenantId, userId]);
    },
  });

  const slotStart = new Date('2026-12-15T05:00:00Z');
  await f.store.createSlot('salon-a', 's1', { startAt: slotStart, durationMinutes: 30 });
  await f.store.createSlot('salon-b', 's1', { startAt: slotStart, durationMinutes: 30 });

  // Partial failure: U_STAFF_FAIL throws 500, U_STAFF_OK still receives push, customer succeeds with 204
  const replyA = await f.sendPostback(
    'salon-a', 'evt-fail-partial', 'U_CUST_A',
    `action=confirm_booking&slotId=s1&menuId=${DEFAULT_MENU_ID}`,
  );
  assert.match(replyA.text, /予約が確定しました/);
  assert.equal((await f.store.getSlot('salon-a', 's1')).status, 'reserved');
  assert.deepEqual(deliveredTo, [['salon-a', 'U_STAFF_OK']]);

  // Total failure (missing_token): customer still succeeds with 204 and receives reply
  const replyB = await f.sendPostback(
    'salon-b', 'evt-fail-total', 'U_CUST_B',
    `action=confirm_booking&slotId=s1&menuId=${DEFAULT_MENU_ID}`,
  );
  assert.match(replyB.text, /予約が確定しました/);
  assert.equal((await f.store.getSlot('salon-b', 's1')).status, 'reserved');

  assert.ok(errors.some((e) => e.includes('staff_notify_push_failed') && e.includes('salon-a')));
  assert.ok(errors.some((e) => e.includes('staff_notify_push_failed') && e.includes('missing_token')));
});

test('prevents duplicate staff notifications on Cloud Tasks retry, cold-start retry, and duplicate postbacks across all 4 flows', async (t) => {
  const slot1 = new Date('2026-12-15T05:00:00Z');
  const slot2 = new Date('2026-12-15T06:00:00Z');
  const slot3 = new Date('2026-12-15T07:00:00Z');

  let failReplyOnce = false;
  const f = createWorkerFixture(t, {
    staffEnv: { LINE_TENANT_STAFF_USER_IDS_SALON_A: 'U_STAFF_A' },
    replyImpl: async () => {
      if (failReplyOnce) {
        failReplyOnce = false;
        throw new Error('transient reply failure');
      }
    },
  });

  await f.store.createMenu('salon-a', 'cut', { name: 'カット', durationMinutes: 30 });
  await f.store.createSlot('salon-a', 'slot-1', { startAt: slot1, durationMinutes: 30 });
  await f.store.createSlot('salon-a', 'slot-2', { startAt: slot2, durationMinutes: 30 });
  await f.store.createSlot('salon-a', 'slot-3', { startAt: slot3, durationMinutes: 30 });

  const enqueueWebhook = async (eventId, userId, data) => {
    const body = JSON.stringify({
      events: [{
        webhookEventId: eventId,
        type: 'postback',
        replyToken: eventId,
        source: { userId },
        postback: { data },
      }],
    });
    const res = await f.webhook.request('/webhook/line/salon-a', {
      method: 'POST',
      body,
      headers: { 'x-line-signature': createHmac('sha256', 'secret-salon-a').update(body).digest('base64') },
    });
    assert.equal(res.status, 200);
  };

  // Helper: 1st delivery commits DB & notifies staff, then reply throws 503;
  // 2nd delivery runs on a BRAND-NEW worker instance (simulating cold start) and succeeds with 204;
  // 3rd delivery (already processed) returns 204. Staff must only be notified ONCE!
  const verifyRetryOnce = async (eventId, userId, data, expectedTotalPushes) => {
    await enqueueWebhook(eventId, userId, data);
    failReplyOnce = true;
    assert.equal((await f.deliver('salon-a', eventId)).status, 503);
    assert.equal(f.pushed.length, expectedTotalPushes, `first attempt should notify once for ${eventId}`);

    const coldStartWorker = f.makeWorker();
    assert.equal((await f.deliver('salon-a', eventId, coldStartWorker)).status, 204);
    assert.equal(f.pushed.length, expectedTotalPushes, `cold-start retry must not duplicate for ${eventId}`);

    assert.equal((await f.deliver('salon-a', eventId, coldStartWorker)).status, 204);
    assert.equal(f.pushed.length, expectedTotalPushes, `processed redelivery must not duplicate for ${eventId}`);
  };

  // 1. Booking retry
  await verifyRetryOnce('retry-book', 'U_CUST', 'action=confirm_booking&slotId=slot-1&menuId=cut', 1);

  // 2. Reschedule retry (+ duplicate tap with different eventId)
  const bookingId = 'booking-' + hash('retry-book');
  await verifyRetryOnce('retry-resched', 'U_CUST', `action=reschedule&reservationId=${bookingId}&slotId=slot-2`, 2);
  await f.sendPostback('salon-a', 'dup-resched-tap', 'U_CUST', `action=reschedule&reservationId=${bookingId}&slotId=slot-2`);
  assert.equal(f.pushed.length, 2, 'duplicate reschedule tap to same slot must not notify');

  // 3. Cancel retry (+ duplicate tap with different eventId)
  await verifyRetryOnce('retry-cancel', 'U_CUST', `action=confirm_cancel&reservationId=${bookingId}`, 3);
  await f.sendPostback('salon-a', 'dup-cancel-tap', 'U_CUST', `action=confirm_cancel&reservationId=${bookingId}`);
  assert.equal(f.pushed.length, 3, 'duplicate cancel tap must not notify');

  // 4. Refill claim retry
  await verifyRetryOnce('retry-claim', 'U_WAITER', 'action=claim_slot&slotId=slot-2&menuId=cut', 4);

  // Concurrent duplicate invocation with the same eventId on booking & claim_slot
  const directPushes = [];
  const directNotifier = createStaffNotifier({
    env: { LINE_TENANT_STAFF_USER_IDS_SALON_A: 'U_STAFF_A' },
    pushMessage: async (...args) => { directPushes.push(args); },
  });
  const booking = createBooking({
    getSchedule: () => f.store,
    replyMessage: async () => {},
    now,
    staffNotifier: directNotifier,
  });
  const concurrentBookEvent = {
    eventType: 'postback',
    userId: 'U_CONCURRENT',
    replyToken: 'rt-c1',
    postbackData: 'action=confirm_booking&slotId=slot-3&menuId=cut',
  };
  await Promise.all([
    booking.handleEvent(concurrentBookEvent, { tenantId: 'salon-a', eventId: 'evt-conc-book' }),
    booking.handleEvent(concurrentBookEvent, { tenantId: 'salon-a', eventId: 'evt-conc-book' }),
  ]);
  assert.equal(directPushes.length, 1, 'concurrent duplicate booking event must notify once');

  const cancelService = createCancelPrevention({
    getSchedule: () => f.store,
    replyMessage: async () => {},
    now,
    staffNotifier: directNotifier,
  });
  const concurrentClaimEvent = {
    eventType: 'postback',
    userId: 'U_CONCURRENT_CLAIM',
    replyToken: 'rt-c2',
    postbackData: 'action=claim_slot&slotId=slot-1&menuId=cut',
  };
  await Promise.all([
    cancelService.handleEvent(concurrentClaimEvent, { tenantId: 'salon-a', eventId: 'evt-conc-claim' }),
    cancelService.handleEvent(concurrentClaimEvent, { tenantId: 'salon-a', eventId: 'evt-conc-claim' }),
  ]);
  assert.equal(directPushes.length, 2, 'concurrent duplicate claim_slot event must notify once');
});

test('sends Flex Message application review card (menu and free-text) to up to 5 staff and supports slot_auto_closed without leaking PII in logs', async () => {
  const slotStart = new Date('2026-12-15T05:00:00Z'); // 12/15 14:00 JST
  const pushed = [];
  const errors = [];
  const env = {
    LINE_TENANT_STAFF_USER_IDS_SALON_A: 'U_S1, U_S2, U_S3, U_S4, U_S5, U_S6, U_S7',
    LINE_TENANT_STAFF_USER_IDS_SALON_B: 'U_B1',
  };

  const menuEvent = {
    type: 'application_received',
    slotId: 'slot-100',
    applicationId: 'app-100',
    startAt: slotStart,
    durationMinutes: 45,
    customerName: '山田 花子',
    visitType: 'new',
    menuName: 'カット＆カラー',
    reviewTimeoutMinutes: 30,
  };
  const menuCard = buildApplicationReviewCard(menuEvent);
  assert.equal(menuCard.type, 'flex');
  assert.match(menuCard.altText, /12\/15 14:00〜14:45/);
  assert.equal(menuCard.altText.includes('山田'), false, 'altText must not expose customer name');
  const menuBodyTexts = menuCard.contents.body.contents
    .filter((c) => c.type === 'text')
    .map((c) => c.text);
  assert.ok(menuBodyTexts.some((t) => t.includes('12/15 14:00〜14:45')));
  assert.ok(menuBodyTexts.some((t) => t.includes('枠長：45分')));
  assert.ok(menuBodyTexts.some((t) => t.includes('お名前：山田 花子')));
  assert.ok(menuBodyTexts.some((t) => t.includes('メニュー：カット＆カラー')));
  assert.ok(menuBodyTexts.some((t) => t.includes('ご来店区分：新規')));
  assert.ok(menuBodyTexts.some((t) => t.includes('30分以内')));
  const footerButtons = menuCard.contents.footer.contents;
  assert.equal(footerButtons.length, 2);
  assert.equal(
    footerButtons[0].action.data,
    'action=approve_application&slotId=slot-100&applicationId=app-100',
  );
  assert.equal(
    footerButtons[1].action.data,
    'action=reject_application&slotId=slot-100&applicationId=app-100',
  );

  const freeTextEvent = {
    type: 'application_received',
    slotId: 'slot-101',
    applicationId: 'app-101',
    startAt: slotStart,
    durationMinutes: 60,
    customerName: '佐藤 太郎',
    visitType: 'returning',
    freeTextMenu: '前髪カットとヘッドスパ相談',
  };
  const freeCard = buildStaffNotificationMessages(freeTextEvent)[0];
  assert.equal(freeCard.type, 'flex');
  assert.equal(freeCard.altText.includes('佐藤'), false);
  assert.equal(freeCard.altText.includes('ヘッドスパ'), false);
  const freeBodyTexts = freeCard.contents.body.contents
    .filter((c) => c.type === 'text')
    .map((c) => c.text);
  assert.ok(freeBodyTexts.some((t) => t.includes('枠長：60分')));
  assert.ok(freeBodyTexts.some((t) => t.includes('お名前：佐藤 太郎')));
  assert.ok(freeBodyTexts.some((t) => t.includes('希望施術：前髪カットとヘッドスパ相談')));
  assert.ok(freeBodyTexts.some((t) => t.includes('ご来店区分：再来')));

  const autoClosedText = formatStaffNotification({
    type: 'slot_auto_closed',
    startAt: slotStart,
    durationMinutes: 45,
    applicantCount: 2,
  });
  assert.match(autoClosedText, /誰も決まらず募集が終わりました/);
  assert.match(autoClosedText, /12\/15 14:00〜14:45/);

  const notifier = createStaffNotifier({
    env,
    pushMessage: async (tenantId, userId, messages, retryKey) => {
      if (userId === 'U_S2') {
        throw new Error('push failed for 山田 花子 前髪カット U_SECRET_USER');
      }
      pushed.push({ tenantId, userId, messages, retryKey });
    },
    logError: (msg) => { errors.push(msg); },
  });

  await notifier.notify('salon-a', menuEvent, { dedupeKey: 'app-review-100' });
  // 7 configured -> capped at 5 -> 1 failed (U_S2) -> 4 delivered with Flex Message
  assert.deepEqual(
    pushed.map((p) => [p.tenantId, p.userId, p.messages[0].type]),
    [
      ['salon-a', 'U_S1', 'flex'],
      ['salon-a', 'U_S3', 'flex'],
      ['salon-a', 'U_S4', 'flex'],
      ['salon-a', 'U_S5', 'flex'],
    ],
  );
  assert.equal(new Set(pushed.map((p) => p.retryKey)).size, 4);

  // Dedupe prevents re-sending the same application review card
  await notifier.notify('salon-a', menuEvent, { dedupeKey: 'app-review-100' });
  assert.equal(pushed.length, 4);

  // slot_auto_closed sends text message to up to 5 staff
  await notifier.notify('salon-a', {
    type: 'slot_auto_closed',
    startAt: slotStart,
    durationMinutes: 45,
  }, { dedupeKey: 'slot-closed-100' });
  assert.equal(pushed.length, 8);
  assert.equal(pushed[4].messages[0].type, 'text');
  assert.match(pushed[4].messages[0].text, /誰も決まらず募集が終わりました/);

  // Verify error logs contain no customer name, free-text menu, or userId
  assert.ok(errors.length >= 2);
  for (const log of errors) {
    assert.equal(log.includes('山田'), false);
    assert.equal(log.includes('前髪カット'), false);
    assert.equal(log.includes('U_SECRET_USER'), false);
    assert.equal(log.includes('U_S2'), false);
  }
});
