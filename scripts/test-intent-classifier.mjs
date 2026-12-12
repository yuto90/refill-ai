import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import test from 'node:test';
import { createInMemoryFirestoreAdapter } from '../dist/data/firestore-adapter.js';
import { lineReceiptTaskId } from '../dist/line-receipt.js';
import { createLineWorker } from '../dist/routes/line-worker.js';
import { createWebhook } from '../dist/routes/webhook.js';
import { createCancelPrevention } from '../dist/services/cancel-prevention.js';
import {
  DEFAULT_INTENT_CLASSIFIER_MODEL,
  MAX_INTENT_TEXT_LENGTH,
  createIntentClassifier,
  getIntentClassifierModel,
  isActionableCancelIntent,
  isIntentClassifierEnabled,
  parseIntentClassification,
  sanitizeIntentInput,
} from '../dist/services/intent-classifier.js';

const queue = 'fixture-intent-classifier';
const tenantId = 'salon-a';
const now = () => new Date('2026-10-01T00:00:00Z');

function buttons(flex) {
  assert.equal(flex.type, 'flex');
  return flex.contents.body.contents.filter(({ type }) => type === 'button').map(({ action }) => action);
}

function createWorkerFixture(t, {
  env = {},
  generateContent,
  timeoutMs = 200,
  classifierOverride,
} = {}) {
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
  t.after(() => {
    for (const [key, value] of saved.entries()) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  const store = createInMemoryFirestoreAdapter(now);
  const replies = [];
  const aiCalls = [];
  const mockClient = {
    models: {
      async generateContent(params) {
        aiCalls.push(params);
        if (generateContent) return generateContent(params);
        return { text: JSON.stringify({ intent: 'other', confidence: 0.9 }) };
      },
    },
  };
  const workerEnv = { ...env };
  const intentClassifier = classifierOverride ?? createIntentClassifier({
    client: mockClient,
    env: workerEnv,
    timeoutMs,
  });

  const worker = createLineWorker(queue, {
    getStore: () => store,
    now,
    env: workerEnv,
    reply: async (tenant, replyToken, messages) => {
      replies.push({ tenant, replyToken, messages });
    },
    push: async () => {},
    enqueue: async () => {},
    intentClassifier,
  });
  const webhook = createWebhook(async () => {}, () => store);

  async function seedReservation({
    tenant = tenantId,
    userId = 'U_CUSTOMER_1',
    reservationId = 'res-1',
    slotId = 'slot-booked',
    durationMinutes = 60,
  } = {}) {
    await store.createMenuIfAbsent(tenant, 'menu-60', { name: 'カット&カラー', durationMinutes });
    await store.createSlot(tenant, slotId, {
      startAt: new Date('2026-10-01T01:00:00Z'),
      durationMinutes,
    });
    await store.claimOpenSlot(tenant, slotId, reservationId, userId, 'menu-60');
  }

  async function seedOpenSlot(slotId, hour, durationMinutes = 60, tenant = tenantId) {
    await store.createSlot(tenant, slotId, {
      startAt: new Date(Date.UTC(2026, 9, 1, hour)),
      label: slotId,
      durationMinutes,
    });
  }

  async function dispatch(lineEvent, tenant = tenantId) {
    const body = JSON.stringify({ events: [lineEvent] });
    const secret = tenantSecrets[tenant];
    const path = tenant === 'default' ? '/webhook/line' : `/webhook/line/${tenant}`;
    const webhookRes = await webhook.request(path, {
      method: 'POST',
      body,
      headers: { 'x-line-signature': createHmac('sha256', secret).update(body).digest('base64') },
    });
    assert.equal(webhookRes.status, 200);

    const workerRes = await worker.request('/internal/line-receipt', {
      method: 'POST',
      headers: {
        'X-CloudTasks-QueueName': queue,
        'X-CloudTasks-TaskName': lineReceiptTaskId(lineEvent.webhookEventId, tenant),
        'X-Refill-Tenant': tenant,
        'X-Refill-Event-Id': lineEvent.webhookEventId,
      },
    });
    assert.equal(workerRes.status, 204);

    const storedEvent = await store.getWebhookEvent(tenant, lineEvent.webhookEventId);
    assert.equal(storedEvent?.status, 'processed');

    return replies.filter((entry) => entry.replyToken === lineEvent.replyToken);
  }

  return { store, replies, aiCalls, seedReservation, seedOpenSlot, dispatch };
}

test('helper functions parse env switches, model override, truncation, and structured output strictly', () => {
  assert.equal(isIntentClassifierEnabled({}), true);
  assert.equal(isIntentClassifierEnabled({ INTENT_CLASSIFIER_ENABLED: 'true' }), true);
  assert.equal(isIntentClassifierEnabled({ INTENT_CLASSIFIER_ENABLED: '' }), true);
  assert.equal(isIntentClassifierEnabled({ INTENT_CLASSIFIER_ENABLED: 'false' }), false);
  assert.equal(isIntentClassifierEnabled({ INTENT_CLASSIFIER_ENABLED: ' FALSE ' }), false);

  assert.equal(getIntentClassifierModel({}), DEFAULT_INTENT_CLASSIFIER_MODEL);
  assert.equal(getIntentClassifierModel({ INTENT_CLASSIFIER_MODEL: '   ' }), DEFAULT_INTENT_CLASSIFIER_MODEL);
  assert.equal(getIntentClassifierModel({ INTENT_CLASSIFIER_MODEL: ' gemini-2.5-flash ' }), 'gemini-2.5-flash');

  assert.equal(sanitizeIntentInput('  明日行けなくなりました  '), '明日行けなくなりました');
  assert.equal(sanitizeIntentInput('あ'.repeat(600)).length, MAX_INTENT_TEXT_LENGTH);
  // Ensure truncation does not split a UTF-16 surrogate pair at boundary 500.
  const surrogateBoundary = 'a'.repeat(499) + '😀' + 'b'.repeat(20);
  const truncated = sanitizeIntentInput(surrogateBoundary);
  assert.equal(truncated.length, 499);
  assert.equal(truncated, 'a'.repeat(499));

  assert.deepEqual(
    parseIntentClassification('{"intent":"cancel_request","confidence":0.92}'),
    { intent: 'cancel_request', confidence: 0.92 },
  );
  assert.deepEqual(
    parseIntentClassification('{"intent":"reschedule_request","confidence":0.7}'),
    { intent: 'reschedule_request', confidence: 0.7 },
  );
  assert.deepEqual(
    parseIntentClassification('{"intent":"other","confidence":0}'),
    { intent: 'other', confidence: 0 },
  );

  for (const invalid of [
    undefined,
    null,
    '',
    '   ',
    'not-json',
    '[]',
    '{}',
    '{"intent":"booking_request","confidence":0.95}',
    '{"intent":"cancel_request","confidence":"0.9"}',
    '{"intent":"cancel_request","confidence":1.1}',
    '{"intent":"cancel_request","confidence":-0.1}',
    '{"intent":"cancel_request","confidence":null}',
  ]) {
    assert.equal(parseIntentClassification(invalid), undefined, `should reject ${String(invalid)}`);
  }

  assert.equal(isActionableCancelIntent({ intent: 'cancel_request', confidence: 0.7 }), true);
  assert.equal(isActionableCancelIntent({ intent: 'reschedule_request', confidence: 0.95 }), true);
  assert.equal(isActionableCancelIntent({ intent: 'cancel_request', confidence: 0.69 }), false);
  assert.equal(isActionableCancelIntent({ intent: 'reschedule_request', confidence: 0.699 }), false);
  assert.equal(isActionableCancelIntent({ intent: 'other', confidence: 0.99 }), false);
});

test('replies with the existing proposal card for cancel_request with confidence >= 0.7 without cancelling the booking', async (t) => {
  const f = createWorkerFixture(t, {
    generateContent: async () => ({
      text: JSON.stringify({ intent: 'cancel_request', confidence: 0.93 }),
    }),
  });
  await f.seedReservation({ userId: 'U_CUST_CANCEL', reservationId: 'res-cancel', durationMinutes: 60 });
  await f.seedOpenSlot('short-30', 2, 30);
  await f.seedOpenSlot('fit-60', 3, 60);
  await f.seedOpenSlot('fit-90', 4, 90);

  const matched = await f.dispatch({
    webhookEventId: 'evt-cancel-text',
    type: 'message',
    source: { userId: 'U_CUST_CANCEL' },
    replyToken: 'reply-cancel-text',
    message: { type: 'text', text: '熱が出たので明日行けなくなりました' },
  });

  assert.equal(f.aiCalls.length, 1);
  assert.equal(f.aiCalls[0].model, DEFAULT_INTENT_CLASSIFIER_MODEL);
  assert.equal(f.aiCalls[0].contents, '熱が出たので明日行けなくなりました');
  assert.equal(f.aiCalls[0].config.responseMimeType, 'application/json');
  assert.deepEqual(f.aiCalls[0].config.responseSchema.properties.intent.enum, [
    'cancel_request',
    'reschedule_request',
    'other',
  ]);
  // Never leak identifiers into the Gemini request.
  const serializedRequest = JSON.stringify(f.aiCalls[0]);
  assert.equal(serializedRequest.includes('U_CUST_CANCEL'), false);
  assert.equal(serializedRequest.includes('reply-cancel-text'), false);
  assert.equal(serializedRequest.includes(tenantId), false);

  assert.equal(matched.length, 1);
  assert.equal(matched[0].tenant, tenantId);
  const [flex] = matched[0].messages;
  assert.equal(flex.altText, '予約日時の変更・キャンセル');
  assert.deepEqual(buttons(flex).map(({ data }) => data), [
    'action=reschedule&reservationId=res-cancel&slotId=fit-60',
    'action=reschedule&reservationId=res-cancel&slotId=fit-90',
    'action=confirm_cancel&reservationId=res-cancel',
  ]);

  // AI classification must never mutate the reservation automatically.
  const reservation = await f.store.getReservation(tenantId, 'res-cancel');
  assert.equal(reservation.status, 'confirmed');
});

test('replies with the proposal card for reschedule_request at the exact 0.7 threshold and respects INTENT_CLASSIFIER_MODEL', async (t) => {
  const f = createWorkerFixture(t, {
    env: { INTENT_CLASSIFIER_MODEL: 'gemini-2.5-flash' },
    generateContent: async () => ({
      text: JSON.stringify({ intent: 'reschedule_request', confidence: 0.7 }),
    }),
  });
  await f.seedReservation({ userId: 'U_CUST_RESCHED', reservationId: 'res-move', durationMinutes: 60 });
  await f.seedOpenSlot('alt-slot', 5, 60);

  const matched = await f.dispatch({
    webhookEventId: 'evt-reschedule-text',
    type: 'message',
    source: { userId: 'U_CUST_RESCHED' },
    replyToken: 'reply-reschedule-text',
    message: { type: 'text', text: '明日の予約を別の日に変更できますか？' },
  });

  assert.equal(f.aiCalls.length, 1);
  assert.equal(f.aiCalls[0].model, 'gemini-2.5-flash');
  assert.equal(matched.length, 1);
  const [flex] = matched[0].messages;
  assert.deepEqual(buttons(flex).map(({ data }) => data), [
    'action=reschedule&reservationId=res-move&slotId=alt-slot',
    'action=confirm_cancel&reservationId=res-move',
  ]);
});

test('sends no reply for confusing examples classified as other or when confidence is below 0.7', async (t) => {
  const responses = new Map([
    ['キャンセル料はいくら？', { intent: 'other', confidence: 0.96 }],
    ['もっと早い日が空いたら教えて', { intent: 'other', confidence: 0.91 }],
    ['明日は少し遅れるかもしれません', { intent: 'reschedule_request', confidence: 0.69 }],
    ['予定が微妙になってきました', { intent: 'cancel_request', confidence: 0.45 }],
  ]);

  const f = createWorkerFixture(t, {
    generateContent: async (params) => ({
      text: JSON.stringify(responses.get(params.contents)),
    }),
  });
  await f.seedReservation({ userId: 'U_CUST_EDGE', reservationId: 'res-edge', durationMinutes: 60 });
  await f.seedOpenSlot('alt-1', 3, 60);

  let index = 0;
  for (const text of responses.keys()) {
    index += 1;
    const matched = await f.dispatch({
      webhookEventId: `evt-edge-${index}`,
      type: 'message',
      source: { userId: 'U_CUST_EDGE' },
      replyToken: `reply-edge-${index}`,
      message: { type: 'text', text },
    });
    assert.equal(matched.length, 0, `expected no reply for: ${text}`);
  }
  assert.equal(f.aiCalls.length, responses.size);
});

test('does not call Gemini when the sender has no active reservation in the receiving tenant', async (t) => {
  const f = createWorkerFixture(t, {
    generateContent: async () => assert.fail('Gemini must not be called without an active reservation'),
  });
  // Active reservation exists in salon-b, NOT salon-a.
  await f.seedReservation({ tenant: 'salon-b', userId: 'U_OTHER_TENANT', reservationId: 'res-b' });
  // Cancelled reservation exists in salon-a.
  await f.seedReservation({ tenant: 'salon-a', userId: 'U_CANCELLED', reservationId: 'res-cancelled' });
  await f.store.cancelReservation('salon-a', { reservationId: 'res-cancelled', userId: 'U_CANCELLED' });

  for (const [id, userId] of [
    ['evt-no-res-1', 'U_NO_BOOKING'],
    ['evt-no-res-2', 'U_OTHER_TENANT'],
    ['evt-no-res-3', 'U_CANCELLED'],
  ]) {
    const matched = await f.dispatch({
      webhookEventId: id,
      type: 'message',
      source: { userId },
      replyToken: `reply-${id}`,
      message: { type: 'text', text: '熱が出たので明日行けなくなりました' },
    }, 'salon-a');
    assert.equal(matched.length, 0);
  }
  assert.equal(f.aiCalls.length, 0);
});

test('does not route registered staff messages or existing text commands to Gemini', async (t) => {
  const f = createWorkerFixture(t, {
    env: { LINE_TENANT_STAFF_USER_IDS_SALON_A: 'U_STAFF_A' },
    generateContent: async () => assert.fail('Gemini must not be called for staff or existing commands'),
  });
  // Even if the staff user AND a customer both have active reservations:
  await f.seedReservation({ userId: 'U_STAFF_A', reservationId: 'res-staff', slotId: 'slot-staff' });
  await f.seedReservation({ userId: 'U_CUST_CMD', reservationId: 'res-cust', slotId: 'slot-cust' });

  // 1. Staff admin command: 管理
  const adminRes = await f.dispatch({
    webhookEventId: 'evt-staff-admin',
    type: 'message',
    source: { userId: 'U_STAFF_A' },
    replyToken: 'reply-staff-admin',
    message: { type: 'text', text: '管理' },
  });
  assert.equal(adminRes.length, 1);
  assert.equal(adminRes[0].messages[0].altText, '店舗管理メニュー');

  // 2. Staff admin command: 枠追加
  const slotRes = await f.dispatch({
    webhookEventId: 'evt-staff-slot',
    type: 'message',
    source: { userId: 'U_STAFF_A' },
    replyToken: 'reply-staff-slot',
    message: { type: 'text', text: '枠追加 2026-10-02 10:00 60' },
  });
  assert.equal(slotRes.length, 1);
  assert.match(slotRes[0].messages[0].text, /登録が完了しました/);

  // 3. Staff admin command: メニュー追加
  const menuRes = await f.dispatch({
    webhookEventId: 'evt-staff-menu',
    type: 'message',
    source: { userId: 'U_STAFF_A' },
    replyToken: 'reply-staff-menu',
    message: { type: 'text', text: 'メニュー追加 トリートメント 30' },
  });
  assert.equal(menuRes.length, 1);
  assert.match(menuRes[0].messages[0].text, /を追加しました/);

  // 4. Staff free text (even cancel-like text with an active reservation!)
  const staffFreeRes = await f.dispatch({
    webhookEventId: 'evt-staff-free',
    type: 'message',
    source: { userId: 'U_STAFF_A' },
    replyToken: 'reply-staff-free',
    message: { type: 'text', text: '熱が出たので明日行けなくなりました' },
  });
  assert.equal(staffFreeRes.length, 0);

  // 5. Existing text lookup command (スタッフID) sent by a customer with a reservation
  const lookupRes = await f.dispatch({
    webhookEventId: 'evt-cust-staff-id',
    type: 'message',
    source: { userId: 'U_CUST_CMD' },
    replyToken: 'reply-cust-staff-id',
    message: { type: 'text', text: 'スタッフID' },
  });
  assert.equal(lookupRes.length, 1);
  assert.match(lookupRes[0].messages[0].text, /あなたの LINE ユーザー ID：U_CUST_CMD/);

  // 6. Customer sending admin keyword 管理 is handled by storeAdmin (ignored, not AI)
  const custAdminRes = await f.dispatch({
    webhookEventId: 'evt-cust-admin',
    type: 'message',
    source: { userId: 'U_CUST_CMD' },
    replyToken: 'reply-cust-admin',
    message: { type: 'text', text: '管理' },
  });
  assert.equal(custAdminRes.length, 0);

  assert.equal(f.aiCalls.length, 0);
});

test('does not call Gemini when INTENT_CLASSIFIER_ENABLED=false', async (t) => {
  const f = createWorkerFixture(t, {
    env: { INTENT_CLASSIFIER_ENABLED: 'false' },
    generateContent: async () => assert.fail('Gemini must not be called when switch is off'),
  });
  await f.seedReservation({ userId: 'U_CUST_OFF', reservationId: 'res-off' });

  const matched = await f.dispatch({
    webhookEventId: 'evt-switch-off',
    type: 'message',
    source: { userId: 'U_CUST_OFF' },
    replyToken: 'reply-switch-off',
    message: { type: 'text', text: 'キャンセルしたいです' },
  });
  assert.equal(matched.length, 0);
  assert.equal(f.aiCalls.length, 0);
});

test('truncates long messages to 500 chars before sending to Gemini and skips non-eligible events', async (t) => {
  const f = createWorkerFixture(t, {
    generateContent: async () => ({
      text: JSON.stringify({ intent: 'cancel_request', confidence: 0.9 }),
    }),
  });
  await f.seedReservation({ userId: 'U_CUST_LONG', reservationId: 'res-long' });

  // Non-eligible events: non-text message, whitespace-only text, missing replyToken, follow event
  for (const event of [
    {
      webhookEventId: 'evt-sticker',
      type: 'message',
      source: { userId: 'U_CUST_LONG' },
      replyToken: 'reply-sticker',
      message: { type: 'sticker' },
    },
    {
      webhookEventId: 'evt-blank',
      type: 'message',
      source: { userId: 'U_CUST_LONG' },
      replyToken: 'reply-blank',
      message: { type: 'text', text: '   \n\t　' },
    },
    {
      webhookEventId: 'evt-no-token',
      type: 'message',
      source: { userId: 'U_CUST_LONG' },
      message: { type: 'text', text: 'キャンセルしたいです' },
    },
    {
      webhookEventId: 'evt-follow',
      type: 'follow',
      source: { userId: 'U_CUST_LONG' },
      replyToken: 'reply-follow',
    },
  ]) {
    await f.dispatch(event);
  }
  assert.equal(f.aiCalls.length, 0);

  // Over-500-char text is truncated to 500 chars
  const longText = '明日の予約をキャンセルしたいです。' + 'あ'.repeat(700);
  const matched = await f.dispatch({
    webhookEventId: 'evt-long-text',
    type: 'message',
    source: { userId: 'U_CUST_LONG' },
    replyToken: 'reply-long-text',
    message: { type: 'text', text: longText },
  });
  assert.equal(f.aiCalls.length, 1);
  assert.equal(f.aiCalls[0].contents.length, 500);
  assert.equal(matched.length, 1);
});

test('fails safe on Gemini error, timeout, malformed response, and missing client without retrying or logging PII', async (t) => {
  const logs = [];
  t.mock.method(console, 'error', (...args) => logs.push(args.map(String).join(' ')));
  t.mock.method(console, 'log', (...args) => logs.push(args.map(String).join(' ')));

  const secretUserId = 'U_SENSITIVE_FAILURE_USER_001';
  const secretText = '秘密の症状でキャンセルしたいです_SENSITIVE_BODY';
  let abortObserved = false;

  // 1. API error
  {
    const f = createWorkerFixture(t, {
      generateContent: async () => {
        throw new Error(`upstream error for ${secretText}`);
      },
    });
    await f.seedReservation({ userId: secretUserId, reservationId: 'res-err' });
    const matched = await f.dispatch({
      webhookEventId: 'evt-ai-error',
      type: 'message',
      source: { userId: secretUserId },
      replyToken: 'reply-ai-error',
      message: { type: 'text', text: secretText },
    });
    assert.equal(matched.length, 0);
  }

  // 2. Timeout (also checks AbortSignal cancellation)
  {
    const f = createWorkerFixture(t, {
      timeoutMs: 30,
      generateContent: async (params) => new Promise((_resolve, reject) => {
        params.config.abortSignal.addEventListener('abort', () => {
          abortObserved = true;
          reject(new Error('aborted'));
        });
      }),
    });
    await f.seedReservation({ userId: secretUserId, reservationId: 'res-timeout' });
    const matched = await f.dispatch({
      webhookEventId: 'evt-ai-timeout',
      type: 'message',
      source: { userId: secretUserId },
      replyToken: 'reply-ai-timeout',
      message: { type: 'text', text: secretText },
    });
    assert.equal(matched.length, 0);
    assert.equal(abortObserved, true);
  }

  // 3. Malformed / invalid Gemini output
  {
    const badOutputs = [
      { text: undefined },
      { text: '' },
      { text: 'not valid json' },
      { text: JSON.stringify({ intent: 'unknown_intent', confidence: 0.99 }) },
      { text: JSON.stringify({ intent: 'cancel_request', confidence: 'high' }) },
    ];
    let idx = 0;
    const f = createWorkerFixture(t, {
      generateContent: async () => badOutputs[idx++],
    });
    await f.seedReservation({ userId: secretUserId, reservationId: 'res-bad' });
    for (let i = 0; i < badOutputs.length; i += 1) {
      const matched = await f.dispatch({
        webhookEventId: `evt-ai-bad-${i}`,
        type: 'message',
        source: { userId: secretUserId },
        replyToken: `reply-ai-bad-${i}`,
        message: { type: 'text', text: secretText },
      });
      assert.equal(matched.length, 0);
    }
  }

  // 4. Missing GOOGLE_CLOUD_PROJECT when using default client
  {
    const f = createWorkerFixture(t, {
      classifierOverride: createIntentClassifier({ env: {} }),
    });
    await f.seedReservation({ userId: secretUserId, reservationId: 'res-no-proj' });
    const matched = await f.dispatch({
      webhookEventId: 'evt-no-project',
      type: 'message',
      source: { userId: secretUserId },
      replyToken: 'reply-no-project',
      message: { type: 'text', text: secretText },
    });
    assert.equal(matched.length, 0);
  }

  // 5. Direct throwing classifier passed into createCancelPrevention
  {
    const store = createInMemoryFirestoreAdapter(now);
    await store.createSlot(tenantId, 'slot-direct', { startAt: new Date('2026-10-01T01:00:00Z') });
    await store.claimOpenSlot(tenantId, 'slot-direct', 'res-direct', secretUserId);
    const service = createCancelPrevention({
      getSchedule: () => store,
      replyMessage: () => assert.fail('must not reply on classifier throw'),
      intentClassifier: {
        isEnabled: () => true,
        async classify() {
          throw new Error('unexpected classifier crash');
        },
      },
    });
    await service.handleEvent(
      { eventType: 'message', userId: secretUserId, replyToken: 'reply-direct', text: secretText },
      { tenantId },
    );
  }

  const combinedLogs = logs.join('\n');
  assert.equal(combinedLogs.includes(secretUserId), false, 'userId must never appear in logs');
  assert.equal(combinedLogs.includes(secretText), false, 'customer text must never appear in logs');
  assert.equal(combinedLogs.includes('reply-ai-error'), false, 'replyToken must never appear in logs');
});
