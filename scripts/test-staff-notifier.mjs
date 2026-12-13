import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import test from 'node:test';
import { createInMemoryFirestoreAdapter } from '../dist/data/firestore-adapter.js';
import { lineReceiptTaskId } from '../dist/line-receipt.js';
import { slotAutoCloseTaskId } from '../dist/refill-task.js';
import { createLineWorker } from '../dist/routes/line-worker.js';
import { createWebhook } from '../dist/routes/webhook.js';
import { LiffConfigError } from '../dist/services/liff-config.js';
import { createLineMessagingClient, LineMessagingError } from '../dist/services/line-messaging.js';
import {
  buildApplicationReviewCard,
  buildStaffAdminReviewUri,
  buildStaffNotificationMessages,
  createStaffNotifier,
  formatStaffNotification,
  MAX_STAFF_RECIPIENTS,
} from '../dist/services/staff-notifier.js';

const queue = 'fixture-staff-notify';
const salonALiffId = '2000000001-SalonALiff';
const salonBLiffId = '2000000002-SalonBLiff';
const defaultLiffId = '2000000000-DefaultLiff';

function createWorkerFixture(t, { initialNow = '2026-12-15T01:00:00Z', staffEnv = {}, secrets = {}, pushImpl, replyImpl } = {}) {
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

  let clock = new Date(initialNow);
  const now = () => clock;
  const setNow = (iso) => { clock = new Date(iso); };

  const store = createInMemoryFirestoreAdapter(now);
  const replies = new Map();
  const pushed = [];
  const refillTasks = [];
  const timeoutTasks = [];
  const autoCloseTasks = [];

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
    enqueue: async (task) => { refillTasks.push(task); },
    enqueueTimeout: async (task) => { timeoutTasks.push(task); },
    enqueueAutoClose: async (task) => { autoCloseTasks.push(task); },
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

  const triggerAutoClose = (tenantId, slotId) => worker.request('/internal/slot-auto-close', {
    method: 'POST',
    headers: {
      'X-CloudTasks-QueueName': queue,
      'X-CloudTasks-TaskName': slotAutoCloseTaskId({ tenantId, slotId }),
      'X-Refill-Tenant': tenantId,
      'X-Refill-Slot-Id': encodeURIComponent(slotId),
    },
  });

  return {
    store,
    replies,
    pushed,
    refillTasks,
    timeoutTasks,
    autoCloseTasks,
    worker,
    makeWorker,
    deliver,
    sendPostback,
    triggerAutoClose,
    setNow,
  };
}

test('sends Flex Message application review card with LIFF URI button (menu and free-text) to up to 5 staff and supports slot_auto_closed without leaking PII in logs', async () => {
  const slotStart = new Date('2026-12-15T05:00:00Z'); // 12/15 14:00 JST
  const pushed = [];
  const errors = [];
  const env = {
    LINE_LIFF_ID: defaultLiffId,
    LINE_TENANT_LIFF_ID_SALON_A: salonALiffId,
    LINE_TENANT_LIFF_ID_SALON_B: salonBLiffId,
    LINE_TENANT_STAFF_USER_IDS_SALON_A: 'U_S1, U_S2, U_S3, U_S4, U_S5, U_S6, U_S7',
    LINE_TENANT_STAFF_USER_IDS_SALON_B: 'U_B1',
  };

  assert.equal(MAX_STAFF_RECIPIENTS, 5);
  assert.equal(
    buildStaffAdminReviewUri('salon-a', 'slot-100', 'app-100', env),
    `https://liff.line.me/${salonALiffId}?view=admin-review&slotId=slot-100&applicationId=app-100`,
  );
  assert.equal(
    buildStaffAdminReviewUri('default', 'slot-def', 'app-def', env),
    `https://liff.line.me/${defaultLiffId}?view=admin-review&slotId=slot-def&applicationId=app-def`,
  );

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
  const menuCard = buildApplicationReviewCard(menuEvent, { tenantId: 'salon-a', env });
  assert.equal(menuCard.type, 'flex');
  assert.match(menuCard.altText, /12\/15 14:00〜14:45/);
  assert.equal(menuCard.altText.includes('山田'), false, 'altText must not expose customer name');
  assert.equal(JSON.stringify(menuCard).includes('"postback"'), false, 'review card must not contain postback actions');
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
  assert.equal(footerButtons.length, 1);
  assert.deepEqual(footerButtons[0].action, {
    type: 'uri',
    label: '応募を確認する（OK / 見送り）',
    uri: `https://liff.line.me/${salonALiffId}?view=admin-review&slotId=slot-100&applicationId=app-100`,
  });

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
  const freeCard = buildStaffNotificationMessages(freeTextEvent, { tenantId: 'salon-b', env })[0];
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
  assert.equal(freeCard.contents.footer.contents.length, 1);
  assert.deepEqual(freeCard.contents.footer.contents[0].action, {
    type: 'uri',
    label: '応募を確認する（OK / 見送り）',
    uri: `https://liff.line.me/${salonBLiffId}?view=admin-review&slotId=slot-101&applicationId=app-101`,
  });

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
  // 7 configured -> capped at 5 -> 1 failed (U_S2) -> 4 delivered with Flex Message carrying LIFF URI button
  assert.deepEqual(
    pushed.map((p) => [p.tenantId, p.userId, p.messages[0].type]),
    [
      ['salon-a', 'U_S1', 'flex'],
      ['salon-a', 'U_S3', 'flex'],
      ['salon-a', 'U_S4', 'flex'],
      ['salon-a', 'U_S5', 'flex'],
    ],
  );
  assert.deepEqual(pushed[0].messages[0].contents.footer.contents[0].action, {
    type: 'uri',
    label: '応募を確認する（OK / 見送り）',
    uri: `https://liff.line.me/${salonALiffId}?view=admin-review&slotId=slot-100&applicationId=app-100`,
  });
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

test('handles missing/invalid LIFF ID safely for application_received without breaking slot_auto_closed or leaking PII', async () => {
  const slotStart = new Date('2026-12-15T05:00:00Z');
  const appEvent = {
    type: 'application_received',
    slotId: 'slot-missing-liff',
    applicationId: 'app-missing-liff',
    startAt: slotStart,
    durationMinutes: 30,
    customerName: '秘匿氏名 太郎',
    visitType: 'new',
    freeTextMenu: '秘匿希望施術',
  };

  // Builder throws LiffConfigError on missing or invalid LIFF ID
  assert.throws(
    () => buildApplicationReviewCard(appEvent, { tenantId: 'salon-a', env: {} }),
    (err) => err instanceof LiffConfigError && err.kind === 'missing_liff_id',
  );
  assert.throws(
    () => buildApplicationReviewCard(appEvent, {
      tenantId: 'salon-a',
      env: { LINE_TENANT_LIFF_ID_SALON_A: 'invalid-liff' },
    }),
    (err) => err instanceof LiffConfigError && err.kind === 'invalid_liff_id',
  );
  assert.throws(
    () => buildApplicationReviewCard(appEvent, { reviewUri: 'https://example.invalid/bad' }),
    (err) => err instanceof LiffConfigError && err.kind === 'invalid_url_param',
  );

  // createStaffNotifier logs structured PII-free error and skips push on missing LIFF ID,
  // while still sending slot_auto_closed text notification
  const pushed = [];
  const errors = [];
  const notifier = createStaffNotifier({
    env: {
      LINE_TENANT_STAFF_USER_IDS_SALON_A: 'U_S1, U_S2',
    },
    pushMessage: async (tenantId, userId, messages, retryKey) => {
      pushed.push({ tenantId, userId, messages, retryKey });
    },
    logError: (msg) => { errors.push(msg); },
  });

  await notifier.notify('salon-a', appEvent, { dedupeKey: 'missing-liff-app' });
  assert.equal(pushed.length, 0);
  assert.equal(errors.length, 1);
  assert.deepEqual(JSON.parse(errors[0]), {
    event: 'staff_notify_format_failed',
    tenantId: 'salon-a',
    eventType: 'application_received',
    kind: 'missing_liff_id',
  });
  assert.equal(errors[0].includes('秘匿氏名'), false);
  assert.equal(errors[0].includes('秘匿希望施術'), false);

  await notifier.notify('salon-a', {
    type: 'slot_auto_closed',
    startAt: slotStart,
    durationMinutes: 30,
  }, { dedupeKey: 'missing-liff-close' });
  assert.equal(pushed.length, 2);
  assert.equal(pushed[0].messages[0].type, 'text');
  assert.match(pushed[0].messages[0].text, /誰も決まらず募集が終わりました/);

  // Custom resolveReviewUri DI works cleanly
  const diPushed = [];
  const customUri = 'https://liff.line.me/2000000099-CustomDI?view=admin-review&slotId=slot-missing-liff&applicationId=app-missing-liff';
  const diNotifier = createStaffNotifier({
    env: { LINE_TENANT_STAFF_USER_IDS_SALON_A: 'U_S1' },
    resolveReviewUri: () => customUri,
    pushMessage: async (tenantId, userId, messages, retryKey) => {
      diPushed.push({ tenantId, userId, messages, retryKey });
    },
  });
  await diNotifier.notify('salon-a', appEvent, { dedupeKey: 'di-app' });
  assert.equal(diPushed.length, 1);
  assert.deepEqual(diPushed[0].messages[0].contents.footer.contents[0].action, {
    type: 'uri',
    label: '応募を確認する（OK / 見送り）',
    uri: customUri,
  });
});

test('uses tenant-scoped LINE Messaging API tokens and supports multi-channel extension', async () => {
  const apiCalls = [];
  const client = createLineMessagingClient({
    env: {
      LINE_CHANNEL_ACCESS_TOKEN: 'token-default',
      LINE_TENANT_ACCESS_TOKEN_SALON_A: 'token-salon-a',
      LINE_TENANT_ACCESS_TOKEN_SALON_B: 'token-salon-b',
    },
    fetch: async (url, init) => {
      apiCalls.push({
        url: String(url),
        auth: init.headers.Authorization,
        retryKey: init.headers['X-Line-Retry-Key'],
        body: JSON.parse(init.body),
      });
      return new Response('{}', { status: 200 });
    },
  });

  const externalDeliveries = [];
  const notifier = createStaffNotifier({
    pushMessage: client.pushMessage,
    env: {
      LINE_STAFF_USER_IDS: 'U_DEF_1',
      LINE_TENANT_STAFF_USER_IDS_SALON_A: 'U_A1, U_A2',
      LINE_TENANT_STAFF_USER_IDS_SALON_B: 'U_B1',
    },
  });
  const multiChannel = createStaffNotifier({
    channels: [
      { send: async (delivery) => { externalDeliveries.push(delivery); } },
    ],
  });

  const event = {
    type: 'slot_auto_closed',
    startAt: new Date('2026-12-15T06:00:00Z'),
    durationMinutes: 30,
  };

  await notifier.notify('salon-a', event, { dedupeKey: 'k1' });
  await notifier.notify('salon-b', event, { dedupeKey: 'k1' });
  await notifier.notify('default', event, { dedupeKey: 'k1' });
  await multiChannel.notify('salon-a', event, { dedupeKey: 'k2' });

  assert.equal(apiCalls.length, 4);
  assert.deepEqual(
    apiCalls.map((c) => [c.auth, c.body.to]),
    [
      ['Bearer token-salon-a', 'U_A1'],
      ['Bearer token-salon-a', 'U_A2'],
      ['Bearer token-salon-b', 'U_B1'],
      ['Bearer token-default', 'U_DEF_1'],
    ],
  );
  assert.equal(externalDeliveries.length, 1);
  assert.equal(externalDeliveries[0].tenantId, 'salon-a');
  assert.match(externalDeliveries[0].text, /誰も決まらず募集が終わりました/);
});

test('isolates staff push failures from customer application acceptance and auto-close through createLineWorker', async (t) => {
  const f = createWorkerFixture(t, {
    staffEnv: {
      LINE_TENANT_LIFF_ID_SALON_A: salonALiffId,
      LINE_TENANT_LIFF_ID_SALON_B: salonBLiffId,
      LINE_TENANT_STAFF_USER_IDS_SALON_A: 'U_STAFF_1, U_STAFF_2',
      LINE_TENANT_STAFF_USER_IDS_SALON_B: 'U_STAFF_B',
      LINE_TENANT_STAFF_USER_IDS_SALON_EMPTY: '',
    },
    pushImpl: async (_tenantId, userId) => {
      if (userId === 'U_STAFF_1') throw new LineMessagingError('http', 500);
    },
  });

  const slotStart = new Date('2026-12-15T05:00:00Z');
  await f.store.createMenu('salon-a', 'cut', { name: 'カット', durationMinutes: 45 });
  await f.store.createSlot('salon-a', 'slot-1', { startAt: slotStart, durationMinutes: 45 });
  await f.store.createSlot('salon-empty', 'slot-e', { startAt: slotStart, durationMinutes: 30 });
  await f.store.upsertWaitlistProfile('salon-a', 'U_CUST_A', {
    customerName: 'テスト花子', visitType: 'new', menuId: 'cut',
  });
  await f.store.upsertWaitlistProfile('salon-empty', 'U_CUST_E', {
    customerName: 'テスト太郎', visitType: 'returning', freeTextMenu: 'カット',
  });

  // Staff U_STAFF_1 fails, U_STAFF_2 still gets review Flex card, and customer still receives confirmation.
  const applyReply = await f.sendPostback('salon-a', 'evt-apply-1', 'U_CUST_A', 'action=confirm_apply&slotId=slot-1');
  assert.equal(applyReply.type, 'text');
  assert.match(applyReply.text, /応募を受け付けました/);
  assert.deepEqual(
    f.pushed.map((p) => [p.tenantId, p.userId, p.messages[0].type]),
    [
      ['salon-a', 'U_STAFF_1', 'flex'],
      ['salon-a', 'U_STAFF_2', 'flex'],
    ],
  );
  const pushedAction = f.pushed[1].messages[0].contents.footer.contents[0].action;
  assert.equal(pushedAction.type, 'uri');
  assert.equal(pushedAction.label, '応募を確認する（OK / 見送り）');
  assert.match(
    pushedAction.uri,
    new RegExp(`^https://liff\\.line\\.me/${salonALiffId}\\?view=admin-review&slotId=slot-1&applicationId=`),
  );
  // Salon B staff never notified.
  assert.equal(f.pushed.some((p) => p.tenantId === 'salon-b'), false);

  // Unconfigured tenant succeeds without sending staff push.
  const emptyReply = await f.sendPostback('salon-empty', 'evt-apply-e', 'U_CUST_E', 'action=confirm_apply&slotId=slot-e');
  assert.match(emptyReply.text, /応募を受け付けました/);
  assert.equal(f.pushed.some((p) => p.tenantId === 'salon-empty'), false);

  // Auto-close at 1h before startAt notifies salon-a staff (and customer) even if U_STAFF_1 push fails.
  f.setNow('2026-12-15T04:00:00Z');
  const closeRes = await f.triggerAutoClose('salon-a', 'slot-1');
  assert.equal(closeRes.status, 204);
  assert.equal(
    f.pushed.some((p) => p.tenantId === 'salon-a' && p.userId === 'U_STAFF_2' && p.messages[0].type === 'text' && p.messages[0].text.includes('誰も決まらず募集が終わりました')),
    true,
  );
  assert.equal(
    f.pushed.some((p) => p.tenantId === 'salon-a' && p.userId === 'U_CUST_A' && p.messages[0].text.includes('募集を終了しました')),
    true,
  );
});
