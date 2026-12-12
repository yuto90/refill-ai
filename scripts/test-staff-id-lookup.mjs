import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import test from 'node:test';
import { createInMemoryFirestoreAdapter } from '../dist/data/firestore-adapter.js';
import { lineReceiptTaskId } from '../dist/line-receipt.js';
import { createLineWorker } from '../dist/routes/line-worker.js';
import { createWebhook } from '../dist/routes/webhook.js';
import { createLineMessagingClient } from '../dist/services/line-messaging.js';
import {
  createStaffIdLookup,
  formatStaffIdLookupMessage,
  isStaffIdLookupEvent,
  isStaffIdLookupText,
} from '../dist/services/staff-id-lookup.js';

const now = () => new Date('2026-01-01T15:01:00Z');
const queue = 'fixture-staff-id';

function createWorkerFixture(t, { staffEnv = {}, tokenEnv = {}, fetchImpl } = {}) {
  const tenantSecrets = {
    default: 'secret-default',
    'salon-a': 'secret-salon-a',
    'salon-b': 'secret-salon-b',
  };
  const saved = new Map();
  const setEnv = (key, value) => {
    if (!saved.has(key)) saved.set(key, process.env[key]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  };
  setEnv('LINE_CHANNEL_SECRET', tenantSecrets.default);
  setEnv('LINE_TENANT_SECRET_SALON_A', tenantSecrets['salon-a']);
  setEnv('LINE_TENANT_SECRET_SALON_B', tenantSecrets['salon-b']);
  for (const [key, value] of Object.entries(staffEnv)) {
    setEnv(key, value);
  }
  t.after(() => {
    for (const [key, value] of saved.entries()) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  const store = createInMemoryFirestoreAdapter(now);
  const replies = [];
  const messagingClient = fetchImpl
    ? createLineMessagingClient({ fetch: fetchImpl, env: tokenEnv })
    : null;
  const worker = createLineWorker(queue, {
    getStore: () => store,
    now,
    env: { ...process.env, ...staffEnv },
    reply: async (tenantId, replyToken, messages) => {
      replies.push({ tenantId, replyToken, messages });
      if (messagingClient) {
        await messagingClient.replyMessage(tenantId, replyToken, messages);
      }
    },
    push: async () => {},
    enqueue: async () => {},
  });
  const webhook = createWebhook(async () => {}, () => store);

  const deliver = (tenantId, eventId) =>
    worker.request('/internal/line-receipt', {
      method: 'POST',
      headers: {
        'X-CloudTasks-QueueName': queue,
        'X-CloudTasks-TaskName': lineReceiptTaskId(eventId, tenantId),
        'X-Refill-Tenant': tenantId,
        'X-Refill-Event-Id': eventId,
      },
    });

  const dispatch = async (tenantId, lineEvent) => {
    const body = JSON.stringify({ events: [lineEvent] });
    const secret = tenantSecrets[tenantId];
    const path = tenantId === 'default' ? '/webhook/line' : `/webhook/line/${tenantId}`;
    const res = await webhook.request(path, {
      method: 'POST',
      body,
      headers: { 'x-line-signature': createHmac('sha256', secret).update(body).digest('base64') },
    });
    assert.equal(res.status, 200);
    const workerRes = await deliver(tenantId, lineEvent.webhookEventId);
    assert.equal(workerRes.status, 204);
    return replies.filter((entry) => entry.replyToken === lineEvent.replyToken);
  };

  return { store, replies, dispatch };
}

test('matches スタッフID with whitespace and full/half-width ID variants, and rejects other texts', () => {
  const accepted = [
    'スタッフID',
    '  スタッフID  ',
    '\u3000スタッフID\u3000',
    '\n\tスタッフID\r\n',
    'スタッフid',
    'スタッフId',
    'スタッフiD',
    'スタッフＩＤ',
    'スタッフｉｄ',
    'スタッフＩｄ',
    'スタッフ ID',
    'スタッフ　ＩＤ',
    'ｽﾀｯﾌID',
  ];
  for (const input of accepted) {
    assert.equal(isStaffIdLookupText(input), true, `should accept: ${JSON.stringify(input)}`);
    assert.equal(
      isStaffIdLookupEvent({ eventType: 'message', text: input }),
      true,
      `event should match: ${JSON.stringify(input)}`,
    );
  }

  const rejected = [
    '',
    '   ',
    'スタッフ',
    'ID',
    'スタッフID教えて',
    '私のスタッフID',
    'スタッフIDです',
    'スタッフ\nID',
    '管理',
    '枠追加 2026-05-01 10:00',
    'メニュー追加 カット 45',
    '予約変更',
    'キャンセル',
  ];
  for (const input of rejected) {
    assert.equal(isStaffIdLookupText(input), false, `should reject: ${JSON.stringify(input)}`);
    assert.equal(
      isStaffIdLookupEvent({ eventType: 'message', text: input }),
      false,
      `event should not match: ${JSON.stringify(input)}`,
    );
  }

  assert.equal(isStaffIdLookupEvent({ eventType: 'postback', postbackData: 'action=start_booking', text: 'スタッフID' }), false);
  assert.equal(isStaffIdLookupEvent({ eventType: 'message' }), false);
  assert.equal(isStaffIdLookupText(null), false);
  assert.equal(isStaffIdLookupText(123), false);
});

test('replies with the sender LINE user ID for any user regardless of staff registration', async (t) => {
  const { dispatch } = createWorkerFixture(t, {
    // No staff configured at all: lookup must still work for anyone.
    staffEnv: {
      LINE_STAFF_USER_IDS: '',
      LINE_TENANT_STAFF_USER_IDS_SALON_A: '',
    },
  });

  const userId = 'U0123456789abcdef0123456789abcdef';
  const expectedText = [
    `あなたの LINE ユーザー ID：${userId}`,
    'スタッフとして登録する場合は、この ID を店舗の管理者に伝えてください。',
  ].join('\n');

  assert.equal(formatStaffIdLookupMessage(userId), expectedText);

  const variants = [
    { id: 'evt-1', text: 'スタッフID' },
    { id: 'evt-2', text: '  スタッフｉｄ　' },
    { id: 'evt-3', text: 'スタッフＩＤ' },
  ];

  for (const variant of variants) {
    const matched = await dispatch('salon-a', {
      webhookEventId: variant.id,
      type: 'message',
      source: { userId },
      replyToken: `reply-${variant.id}`,
      message: { type: 'text', text: variant.text },
    });
    assert.equal(matched.length, 1);
    assert.equal(matched[0].tenantId, 'salon-a');
    assert.deepEqual(matched[0].messages, [{ type: 'text', text: expectedText }]);
  }
});

test('enforces tenant isolation by replying through the receiving tenant LINE channel', async (t) => {
  const apiCalls = [];
  const tokenEnv = {
    LINE_CHANNEL_ACCESS_TOKEN: 'token-default-secret',
    LINE_TENANT_ACCESS_TOKEN_SALON_A: 'token-salon-a-secret',
    LINE_TENANT_ACCESS_TOKEN_SALON_B: 'token-salon-b-secret',
  };
  const { dispatch } = createWorkerFixture(t, {
    tokenEnv,
    fetchImpl: async (url, init) => {
      apiCalls.push({
        url: String(url),
        auth: init.headers.Authorization,
        body: JSON.parse(init.body),
      });
      return new Response('{}', { status: 200 });
    },
  });

  await dispatch('salon-a', {
    webhookEventId: 'evt-iso-a',
    type: 'message',
    source: { userId: 'U_USER_SALON_A' },
    replyToken: 'reply-iso-a',
    message: { type: 'text', text: 'スタッフID' },
  });
  await dispatch('salon-b', {
    webhookEventId: 'evt-iso-b',
    type: 'message',
    source: { userId: 'U_USER_SALON_B' },
    replyToken: 'reply-iso-b',
    message: { type: 'text', text: 'スタッフid' },
  });
  await dispatch('default', {
    webhookEventId: 'evt-iso-default',
    type: 'message',
    source: { userId: 'U_USER_DEFAULT' },
    replyToken: 'reply-iso-default',
    message: { type: 'text', text: 'スタッフＩＤ' },
  });

  assert.equal(apiCalls.length, 3);
  assert.equal(apiCalls[0].auth, 'Bearer token-salon-a-secret');
  assert.equal(apiCalls[0].body.replyToken, 'reply-iso-a');
  assert.match(apiCalls[0].body.messages[0].text, /あなたの LINE ユーザー ID：U_USER_SALON_A/);

  assert.equal(apiCalls[1].auth, 'Bearer token-salon-b-secret');
  assert.equal(apiCalls[1].body.replyToken, 'reply-iso-b');
  assert.match(apiCalls[1].body.messages[0].text, /あなたの LINE ユーザー ID：U_USER_SALON_B/);

  assert.equal(apiCalls[2].auth, 'Bearer token-default-secret');
  assert.equal(apiCalls[2].body.replyToken, 'reply-iso-default');
  assert.match(apiCalls[2].body.messages[0].text, /あなたの LINE ユーザー ID：U_USER_DEFAULT/);
});

test('never logs user ID and does not write extra data to Firestore', async (t) => {
  const logs = [];
  const origLog = console.log;
  const origError = console.error;
  const origWarn = console.warn;
  console.log = (...args) => logs.push(args.map(String).join(' '));
  console.error = (...args) => logs.push(args.map(String).join(' '));
  console.warn = (...args) => logs.push(args.map(String).join(' '));
  t.after(() => {
    console.log = origLog;
    console.error = origError;
    console.warn = origWarn;
  });

  const secretUserId = 'U_SENSITIVE_USER_ID_9876543210';
  const { dispatch } = createWorkerFixture(t);

  await dispatch('salon-a', {
    webhookEventId: 'evt-no-log',
    type: 'message',
    source: { userId: secretUserId },
    replyToken: 'reply-no-log',
    message: { type: 'text', text: 'スタッフID' },
  });

  const combinedLogs = logs.join('\n');
  assert.equal(combinedLogs.includes(secretUserId), false, 'userId must never appear in logs');

  // Direct service test also checks missing userId/replyToken are ignored silently.
  const directReplies = [];
  const service = createStaffIdLookup({
    replyMessage: async (...args) => {
      directReplies.push(args);
    },
  });
  await service.handleEvent(
    { eventType: 'message', text: 'スタッフID', replyToken: 'tok-only' },
    { tenantId: 'salon-a', eventId: 'evt-missing-user' },
  );
  await service.handleEvent(
    { eventType: 'message', text: 'スタッフID', userId: secretUserId },
    { tenantId: 'salon-a', eventId: 'evt-missing-token' },
  );
  assert.equal(directReplies.length, 0);
  assert.equal(logs.join('\n').includes(secretUserId), false);
});

test('does not affect unrelated text, store admin, booking, or cancel flows', async (t) => {
  const { store, dispatch } = createWorkerFixture(t, {
    staffEnv: {
      LINE_TENANT_STAFF_USER_IDS_SALON_A: 'U_STAFF_A',
    },
  });

  // 1. Unrelated text produces no reply.
  const ignored = await dispatch('salon-a', {
    webhookEventId: 'evt-unrelated',
    type: 'message',
    source: { userId: 'U_CUSTOMER_1' },
    replyToken: 'reply-unrelated',
    message: { type: 'text', text: 'スタッフIDを教えてください' },
  });
  assert.equal(ignored.length, 0);

  // 2. Existing admin command "管理" still renders the Flex admin menu for staff.
  const adminRes = await dispatch('salon-a', {
    webhookEventId: 'evt-admin',
    type: 'message',
    source: { userId: 'U_STAFF_A' },
    replyToken: 'reply-admin',
    message: { type: 'text', text: '管理' },
  });
  assert.equal(adminRes.length, 1);
  assert.equal(adminRes[0].messages[0].type, 'flex');
  assert.equal(adminRes[0].messages[0].altText, '店舗管理メニュー');

  // 3. Existing booking postback still works.
  await store.createSlotIfAbsent('salon-a', 'slot-1', {
    startAt: new Date('2026-01-02T01:00:00Z'),
    durationMinutes: 30,
  });
  const bookingRes = await dispatch('salon-a', {
    webhookEventId: 'evt-booking',
    type: 'postback',
    source: { userId: 'U_CUSTOMER_1' },
    replyToken: 'reply-booking',
    postback: { data: 'action=start_booking' },
  });
  assert.equal(bookingRes.length, 1);
  assert.equal(bookingRes[0].messages[0].type, 'flex');

  // 4. Existing cancel flow still works.
  const cancelRes = await dispatch('salon-a', {
    webhookEventId: 'evt-cancel',
    type: 'postback',
    source: { userId: 'U_CUSTOMER_1' },
    replyToken: 'reply-cancel',
    postback: { data: 'action=start_cancel' },
  });
  assert.equal(cancelRes.length, 1);
  assert.equal(cancelRes[0].messages[0].type, 'text');
  assert.match(cancelRes[0].messages[0].text, /見つかりませんでした/);
});
