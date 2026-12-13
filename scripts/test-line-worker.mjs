import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import test from 'node:test';
import { createInMemoryFirestoreAdapter } from '../dist/data/firestore-adapter.js';
import { lineReceiptTaskId } from '../dist/line-receipt.js';
import {
  applicationTimeoutTaskId,
  refillTaskId,
  slotAutoCloseTaskId,
} from '../dist/refill-task.js';
import { createLineWorker } from '../dist/routes/line-worker.js';
import { createWebhook } from '../dist/routes/webhook.js';

const queue = 'fixture-line-worker';

function collectActions(node, found = []) {
  if (!node || typeof node !== 'object') return found;
  if (Array.isArray(node)) {
    for (const item of node) collectActions(item, found);
    return found;
  }
  if (node.type === 'button' && node.action) found.push(node.action);
  for (const value of Object.values(node)) collectActions(value, found);
  return found;
}

function collectTexts(node, found = []) {
  if (!node || typeof node !== 'object') return found;
  if (Array.isArray(node)) {
    for (const item of node) collectTexts(item, found);
    return found;
  }
  if (node.type === 'text' && typeof node.text === 'string') found.push(node.text);
  for (const value of Object.values(node)) collectTexts(value, found);
  return found;
}

function createIntegrationFixture(t, {
  initialNow = '2026-03-01T00:00:00Z', // 2026-03-01 09:00 JST
  staffEnv = {},
  refillNotifyLimit = 2,
} = {}) {
  const secrets = {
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
  setEnv('LINE_CHANNEL_SECRET', secrets.default);
  setEnv('LINE_TENANT_SECRET_SALON_A', secrets['salon-a']);
  setEnv('LINE_TENANT_SECRET_SALON_B', secrets['salon-b']);
  t.after(() => {
    for (const [key, value] of saved.entries()) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  let clock = new Date(initialNow);
  const now = () => clock;
  const setNow = (isoOrDate) => {
    clock = isoOrDate instanceof Date ? isoOrDate : new Date(isoOrDate);
  };

  const store = createInMemoryFirestoreAdapter(now);
  const replies = new Map();
  const pushes = [];
  const refillQueue = [];
  const timeoutQueue = [];
  const autoCloseQueue = [];
  const env = { ...staffEnv };

  const worker = createLineWorker(queue, {
    getStore: () => store,
    now,
    env,
    refillNotifyLimit,
    reply: async (tenantId, replyToken, messages) => {
      replies.set(replyToken, { tenantId, messages });
    },
    push: async (tenantId, userId, messages, retryKey) => {
      pushes.push({ tenantId, userId, messages, retryKey });
    },
    enqueue: async (task) => { refillQueue.push(task); },
    enqueueTimeout: async (task) => { timeoutQueue.push(task); },
    enqueueAutoClose: async (task) => { autoCloseQueue.push(task); },
  });
  const webhook = createWebhook(async () => {}, () => store);

  let seq = 0;
  const sendLineEvent = async (tenantId, lineEvent) => {
    const eventId = lineEvent.webhookEventId ?? `evt-${++seq}`;
    const replyToken = lineEvent.replyToken ?? `rt-${eventId}`;
    const fullEvent = { ...lineEvent, webhookEventId: eventId, replyToken };
    const body = JSON.stringify({ events: [fullEvent] });
    const path = tenantId === 'default' ? '/webhook/line' : `/webhook/line/${tenantId}`;
    const hookRes = await webhook.request(path, {
      method: 'POST',
      body,
      headers: {
        'x-line-signature': createHmac('sha256', secrets[tenantId]).update(body).digest('base64'),
      },
    });
    assert.equal(hookRes.status, 200);
    const workerRes = await worker.request('/internal/line-receipt', {
      method: 'POST',
      headers: {
        'X-CloudTasks-QueueName': queue,
        'X-CloudTasks-TaskName': lineReceiptTaskId(eventId, tenantId),
        'X-Refill-Tenant': tenantId,
        'X-Refill-Event-Id': eventId,
      },
    });
    assert.equal(workerRes.status, 204);
    return replies.get(replyToken)?.messages;
  };

  const sendPostback = (tenantId, userId, data, params) => sendLineEvent(tenantId, {
    type: 'postback',
    source: { userId },
    postback: { data, ...(params ? { params } : {}) },
  });

  const sendText = (tenantId, userId, text) => sendLineEvent(tenantId, {
    type: 'message',
    source: { userId },
    message: { type: 'text', text },
  });

  const deliverRefillNotify = (task) => worker.request('/internal/refill-notify', {
    method: 'POST',
    headers: {
      'X-CloudTasks-QueueName': queue,
      'X-CloudTasks-TaskName': refillTaskId(task),
      'X-Refill-Tenant': task.tenantId,
      'X-Refill-Slot-Id': encodeURIComponent(task.slotId),
      'X-Refill-Batch': String(task.batchNumber ?? 1),
    },
  });

  const deliverApplicationTimeout = (task) => worker.request('/internal/application-timeout', {
    method: 'POST',
    headers: {
      'X-CloudTasks-QueueName': queue,
      'X-CloudTasks-TaskName': applicationTimeoutTaskId(task),
      'X-Refill-Tenant': task.tenantId,
      'X-Refill-Slot-Id': encodeURIComponent(task.slotId),
      'X-Refill-Application-Id': encodeURIComponent(task.applicationId),
    },
  });

  const deliverSlotAutoClose = (task) => worker.request('/internal/slot-auto-close', {
    method: 'POST',
    headers: {
      'X-CloudTasks-QueueName': queue,
      'X-CloudTasks-TaskName': slotAutoCloseTaskId(task),
      'X-Refill-Tenant': task.tenantId,
      'X-Refill-Slot-Id': encodeURIComponent(task.slotId),
    },
  });

  return {
    store,
    worker,
    webhook,
    pushes,
    refillQueue,
    timeoutQueue,
    autoCloseQueue,
    setNow,
    sendPostback,
    sendText,
    deliverRefillNotify,
    deliverApplicationTimeout,
    deliverSlotAutoClose,
  };
}

test('wires full gap-filler lifecycle end-to-end: customer waitlist -> staff slot register -> batch 1 push -> apply -> reject/timeout promotion -> batch 2 push -> approve', async (t) => {
  const f = createIntegrationFixture(t, {
    initialNow: '2026-03-01T00:00:00Z', // 2026-03-01 09:00 JST
    staffEnv: {
      LINE_TENANT_LIFF_ID_SALON_A: '2000000001-SalonALiff',
      LINE_TENANT_STAFF_USER_IDS_SALON_A: 'U_S1, U_S2, U_S3, U_S4, U_S5, U_S6',
      LINE_TENANT_STAFF_USER_IDS_SALON_B: 'U_B_STAFF',
      APPLICATION_TIMEOUT_MINUTES: '20',
    },
    refillNotifyLimit: 2,
  });

  // 1. Staff adds a formal menu via text command
  const addMenuMsgs = await f.sendText('salon-a', 'U_S1', 'メニュー追加 カット 45');
  assert.match(addMenuMsgs[0].text, /メニュー「カット」（45分）を追加しました/);
  const [cutMenu] = await f.store.listMenus('salon-a');
  assert.ok(cutMenu);

  // 2. Three customers register for waitlist on 2026-03-02 via rich menu postback (action=start_waitlist_register)
  const registerCustomer = async (userId, name, visitType, offsetMs) => {
    f.setNow(new Date(Date.parse('2026-03-01T00:00:00Z') + offsetMs));
    const askName = await f.sendPostback('salon-a', userId, 'action=start_waitlist_register');
    assert.equal(askName[0].type, 'flex');
    const askMenu = await f.sendText('salon-a', userId, name);
    const menuBtn = collectActions(askMenu[0].contents).find((a) => a.data?.includes('waitlist_select_menu'));
    assert.ok(menuBtn);
    const askVisit = await f.sendPostback('salon-a', userId, menuBtn.data);
    const visitBtn = collectActions(askVisit[0].contents).find((a) => a.data === `action=waitlist_select_visit_type&visitType=${visitType}`);
    assert.ok(visitBtn);
    const askDate = await f.sendPostback('salon-a', userId, visitBtn.data);
    const dateBtn = collectActions(askDate[0].contents).find((a) => a.type === 'datetimepicker');
    assert.ok(dateBtn);
    const done = await f.sendPostback('salon-a', userId, dateBtn.data, { date: '2026-03-02' });
    assert.match(collectTexts(done[0].contents).join('\n'), /キャンセル待ちを登録しました/);
  };

  await registerCustomer('U_C1', '山田 一郎', 'new', 1_000);
  await registerCustomer('U_C2', '佐藤 二郎', 'returning', 2_000);
  await registerCustomer('U_C3', '鈴木 三郎', 'new', 3_000);

  // Customer can inspect registrations via rich menu postback (action=manage_waitlist)
  const manageMsgs = await f.sendPostback('salon-a', 'U_C1', 'action=manage_waitlist');
  assert.match(collectTexts(manageMsgs[0].contents).join('\n'), /2026-03-02/);

  // 3. Staff registers a 60-minute cancelled slot for 2026-03-02 14:00 JST (05:00Z) via calendar flow
  f.setNow('2026-03-01T01:00:00Z');
  const adminMenu = await f.sendText('salon-a', 'U_S1', '管理');
  assert.equal(adminMenu[0].altText, '店舗管理メニュー');
  const durCard = await f.sendPostback('salon-a', 'U_S1', 'action=admin_slot_pick_datetime', {
    datetime: '2026-03-02T14:00',
  });
  const dur60 = collectActions(durCard[0].contents).find((a) => a.label === '60分');
  assert.ok(dur60);
  const confCard = await f.sendPostback('salon-a', 'U_S1', dur60.data);
  const confirmReg = collectActions(confCard[0].contents).find((a) => a.data?.startsWith('action=admin_slot_confirm_register'));
  assert.ok(confirmReg);
  const regDone = await f.sendPostback('salon-a', 'U_S1', confirmReg.data);
  assert.match(collectTexts(regDone[0].contents).join('\n'), /キャンセル枠を登録しました/);

  // Slot registration automatically enqueued BOTH batch-1 refill push AND startAt-1h auto-close task!
  assert.equal(f.refillQueue.length, 1);
  assert.deepEqual(f.refillQueue[0], {
    tenantId: 'salon-a',
    slotId: 'slot-20260302-1400',
    batchNumber: 1,
  });
  assert.equal(f.autoCloseQueue.length, 1);
  assert.equal(f.autoCloseQueue[0].tenantId, 'salon-a');
  assert.equal(f.autoCloseQueue[0].slotId, 'slot-20260302-1400');
  assert.equal(f.autoCloseQueue[0].startAt.toISOString(), '2026-03-02T05:00:00.000Z');

  // 4. Deliver batch-1 /internal/refill-notify -> pushes LIFF URI Flex card to U_C1 & U_C2 (limit=2)
  assert.equal((await f.deliverRefillNotify(f.refillQueue[0])).status, 204);
  const batch1Pushes = f.pushes.filter((p) => p.userId.startsWith('U_C'));
  assert.deepEqual(batch1Pushes.map((p) => p.userId), ['U_C1', 'U_C2']);
  const applyAction = collectActions(batch1Pushes[0].messages[0].contents)[0];
  assert.deepEqual(applyAction, {
    type: 'uri',
    label: 'この枠に応募する',
    uri: 'https://liff.line.me/2000000001-SalonALiff?view=apply&slotId=slot-20260302-1400',
  });

  // 5. U_C1 and U_C2 confirm applications -> U_C1 promoted to reviewing, staff (capped at 5) get Flex review card + timeout task
  const c1ConfirmCard = await f.sendPostback('salon-a', 'U_C1', 'action=apply_slot&slotId=slot-20260302-1400');
  const c1ConfirmBtn = collectActions(c1ConfirmCard[0].contents).find((a) => a.data.startsWith('action=confirm_apply'));
  assert.ok(c1ConfirmBtn);
  const c1SubmitReply = await f.sendPostback('salon-a', 'U_C1', c1ConfirmBtn.data);
  assert.match(c1SubmitReply[0].text, /応募を受け付けました/);

  const c2SubmitReply = await f.sendPostback('salon-a', 'U_C2', 'action=confirm_apply&slotId=slot-20260302-1400');
  assert.match(c2SubmitReply[0].text, /応募を受け付けました/);

  // Exactly 5 staff received U_C1's review card (6th staff U_S6 excluded), and 1 timeout task scheduled (+20m)
  const staffCardsForC1 = f.pushes.filter((p) => p.userId.startsWith('U_S'));
  assert.equal(staffCardsForC1.length, 5);
  assert.deepEqual(staffCardsForC1.map((p) => p.userId), ['U_S1', 'U_S2', 'U_S3', 'U_S4', 'U_S5']);
  assert.equal(f.timeoutQueue.length, 1);
  assert.equal(f.timeoutQueue[0].scheduleTime.toISOString(), '2026-03-01T01:20:00.000Z');
  const app1Id = f.timeoutQueue[0].applicationId;

  // 6. Staff rejects U_C1 -> U_C2 auto-promoted, 5 staff get U_C2's review card, 2nd timeout scheduled
  const rej1Reply = await f.sendPostback(
    'salon-a', 'U_S1', `action=reject_application&slotId=slot-20260302-1400&applicationId=${app1Id}`,
  );
  assert.match(rej1Reply[0].text, /次の応募者の確認カードをお送りしました/);
  assert.equal(f.pushes.filter((p) => p.userId.startsWith('U_S')).length, 10);
  assert.equal(f.timeoutQueue.length, 2);
  const app2Task = f.timeoutQueue[1];

  // 7. /internal/application-timeout before deadline returns 503 (retry), at deadline times out U_C2 & triggers batch 2 push to U_C3!
  f.setNow(new Date(app2Task.scheduleTime.getTime() - 1));
  assert.equal((await f.deliverApplicationTimeout(app2Task)).status, 503);
  assert.equal(f.refillQueue.length, 1);

  f.setNow(app2Task.scheduleTime);
  assert.equal((await f.deliverApplicationTimeout(app2Task)).status, 204);
  assert.equal(f.refillQueue.length, 2);
  assert.deepEqual(f.refillQueue[1], {
    tenantId: 'salon-a',
    slotId: 'slot-20260302-1400',
    batchNumber: 2,
  });

  // Deliver batch 2 -> ONLY U_C3 receives push (U_C1 and U_C2 not re-notified)
  const customerPushesBeforeB2 = f.pushes.filter((p) => p.userId.startsWith('U_C')).length;
  assert.equal((await f.deliverRefillNotify(f.refillQueue[1])).status, 204);
  const newCustomerPushes = f.pushes.filter((p) => p.userId.startsWith('U_C')).slice(customerPushesBeforeB2);
  assert.deepEqual(newCustomerPushes.map((p) => p.userId), ['U_C3']);

  // 8. U_C3 applies -> staff approves -> U_C3 gets confirmation push, U_C1 & U_C2 get filled push, slot is reserved
  await f.sendPostback('salon-a', 'U_C3', 'action=confirm_apply&slotId=slot-20260302-1400');
  const app3Id = f.timeoutQueue[2].applicationId;
  const approveReply = await f.sendPostback(
    'salon-a', 'U_S2', `action=approve_application&slotId=slot-20260302-1400&applicationId=${app3Id}`,
  );
  assert.match(approveReply[0].text, /応募を確定しました/);
  assert.equal((await f.store.getSlot('salon-a', 'slot-20260302-1400')).status, 'reserved');

  const finalPushes = f.pushes.slice(-3);
  assert.equal(
    finalPushes.some((p) => p.userId === 'U_C3' && p.messages[0].text.includes('ご予約が確定しました')),
    true,
  );
  assert.equal(
    finalPushes.some((p) => p.userId === 'U_C1' && p.messages[0].text.includes('埋まりました')),
    true,
  );
  assert.equal(
    finalPushes.some((p) => p.userId === 'U_C2' && p.messages[0].text.includes('埋まりました')),
    true,
  );

  // Subsequent /internal/slot-auto-close on already-reserved slot returns 204 idempotently without closing
  f.setNow('2026-03-02T04:00:00Z');
  assert.equal((await f.deliverSlotAutoClose({ tenantId: 'salon-a', slotId: 'slot-20260302-1400' })).status, 204);
  assert.equal((await f.store.getSlot('salon-a', 'slot-20260302-1400')).status, 'reserved');
});

test('supports free-text store mode, staff slot cancellation push, slot auto-close, health check, and ignores legacy actions', async (t) => {
  const f = createIntegrationFixture(t, {
    initialNow: '2026-03-01T00:00:00Z',
    staffEnv: {
      APP_ENV: 'staging',
      K_REVISION: 'worker-rev-001',
      LINE_TENANT_LIFF_ID_SALON_A: '2000000001-SalonALiff',
      LINE_TENANT_STAFF_USER_IDS_SALON_A: 'U_S1',
    },
  });

  // Worker /health returns 200 with safe headers
  const healthRes = await f.worker.request('/health');
  assert.equal(healthRes.status, 200);
  assert.deepEqual(await healthRes.json(), { status: 'ok' });
  assert.equal(healthRes.headers.get('cache-control'), 'no-store');
  assert.equal(healthRes.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(healthRes.headers.get('x-cloud-run-revision'), 'worker-rev-001');

  // Public webhook app returns 404 for every /internal/* endpoint
  for (const internalPath of [
    '/internal/line-receipt',
    '/internal/refill-notify',
    '/internal/application-timeout',
    '/internal/slot-auto-close',
  ]) {
    assert.equal((await f.webhook.request(internalPath, { method: 'POST' })).status, 404);
  }

  // Legacy booking/cancel postbacks are completely ignored (no reply)
  for (const legacyData of [
    'action=start_booking',
    'action=start_cancel',
    'action=claim_slot&slotId=slot-1&menuId=cut',
  ]) {
    assert.equal(await f.sendPostback('salon-a', 'U_LEGACY', legacyData), undefined);
  }

  // Free-text waitlist registration (0 menus registered in salon-a)
  await f.sendPostback('salon-a', 'U_FREE', 'action=start_waitlist_register');
  await f.sendText('salon-a', 'U_FREE', '自由 太郎');
  // Customer typing text starting with "メニュー追加 " while in ask_free_text_menu is NOT swallowed by storeAdmin
  const askVisit = await f.sendText('salon-a', 'U_FREE', 'メニュー追加 ではなく前髪カット相談');
  assert.ok(collectActions(askVisit[0].contents).some((a) => a.data === 'action=waitlist_select_visit_type&visitType=new'));
  await f.sendPostback('salon-a', 'U_FREE', 'action=waitlist_select_visit_type&visitType=new');
  await f.sendPostback('salon-a', 'U_FREE', 'action=waitlist_select_date', { date: '2026-03-02' });

  // Staff creates two slots: one cancelled manually by staff, one auto-closed 1h before startAt
  await f.store.createSlot('salon-a', 'slot-manual-cancel', {
    startAt: new Date('2026-03-02T05:00:00Z'),
    durationMinutes: 30,
  });
  await f.store.createSlot('salon-a', 'slot-auto-close', {
    startAt: new Date('2026-03-02T06:00:00Z'),
    durationMinutes: 30,
  });

  await f.sendPostback('salon-a', 'U_FREE', 'action=confirm_apply&slotId=slot-manual-cancel');
  await f.sendPostback('salon-a', 'U_FREE', 'action=confirm_apply&slotId=slot-auto-close');

  // Staff cancels slot-manual-cancel -> applicant receives cancellation push via worker push
  const cancelReply = await f.sendPostback(
    'salon-a', 'U_S1', 'action=admin_cancel_slot&slotId=slot-manual-cancel&date=2026-03-02',
  );
  assert.match(collectTexts(cancelReply[0].contents).join('\n'), /募集を取り消しました/);
  assert.equal(
    f.pushes.some((p) => p.userId === 'U_FREE' && p.messages[0].text.includes('募集終了のお知らせ')),
    true,
  );

  // Auto-close retries (503) before startAt-1h and closes (204) at startAt-1h, notifying both customer and staff
  f.setNow('2026-03-02T04:59:59Z');
  assert.equal((await f.deliverSlotAutoClose({ tenantId: 'salon-a', slotId: 'slot-auto-close' })).status, 503);
  f.setNow('2026-03-02T05:00:00Z');
  assert.equal((await f.deliverSlotAutoClose({ tenantId: 'salon-a', slotId: 'slot-auto-close' })).status, 204);
  assert.equal((await f.store.getSlot('salon-a', 'slot-auto-close')).closedReason, 'auto_closed');
  assert.equal(
    f.pushes.some((p) => p.userId === 'U_S1' && p.messages[0].type === 'text' && p.messages[0].text.includes('誰も決まらず募集が終わりました')),
    true,
  );
  assert.equal(
    f.pushes.some((p) => p.userId === 'U_FREE' && p.messages[0].text.includes('募集を終了しました')),
    true,
  );
});
