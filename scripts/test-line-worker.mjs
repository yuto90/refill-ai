import assert from 'node:assert/strict';
import test from 'node:test';
import { createInMemoryFirestoreAdapter } from '../dist/data/firestore-adapter.js';
import { createPublicApp } from '../dist/index.js';
import {
  applicationTimeoutTaskId,
  refillEscalationTaskId,
  refillTaskId,
  slotAutoCloseTaskId,
} from '../dist/refill-task.js';
import { createLineWorker } from '../dist/routes/line-worker.js';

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

function createIntegrationFixture({
  initialNow = '2026-03-01T00:00:00Z', // 2026-03-01 09:00 JST
  env = {},
  refillNotifyLimit = 2,
} = {}) {
  let clock = new Date(initialNow);
  const now = () => clock;
  const setNow = (isoOrDate) => {
    clock = isoOrDate instanceof Date ? isoOrDate : new Date(isoOrDate);
  };

  const store = createInMemoryFirestoreAdapter(now);
  const pushes = [];
  const refillQueue = [];
  const escalationQueue = [];
  const timeoutQueue = [];
  const autoCloseQueue = [];
  const errors = [];
  const logError = (msg) => { errors.push(msg); };

  const push = async (tenantId, userId, messages, retryKey) => {
    pushes.push({ tenantId, userId, messages, retryKey });
  };
  const verifyToken = async ({ idToken }) => {
    if (!idToken.startsWith('tok:')) return { ok: false, kind: 'invalid_token' };
    return { ok: true, userId: idToken.slice(4) };
  };

  const publicApp = createPublicApp({
    getStore: () => store,
    pushMessage: push,
    enqueueRefill: async (task) => { refillQueue.push(task); },
    enqueueTimeout: async (task) => { timeoutQueue.push(task); },
    enqueueAutoClose: async (task) => { autoCloseQueue.push(task); },
    verifyToken,
    now,
    env,
    logError,
  });

  const worker = createLineWorker(queue, {
    getStore: () => store,
    push,
    enqueue: async (task) => { refillQueue.push(task); },
    enqueueEscalation: async (task) => { escalationQueue.push(task); },
    enqueueTimeout: async (task) => { timeoutQueue.push(task); },
    now,
    env,
    refillNotifyLimit,
    logError,
  });

  const requestJson = async (method, path, { userId, body, headers = {} } = {}) => {
    const res = await publicApp.request(path, {
      method,
      headers: {
        ...(userId !== undefined && { Authorization: `Bearer tok:${userId}` }),
        ...(body !== undefined && { 'Content-Type': 'application/json' }),
        ...headers,
      },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
    const text = await res.text();
    let json;
    try {
      json = JSON.parse(text);
    } catch {
      json = undefined;
    }
    return { status: res.status, headers: res.headers, json, text };
  };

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

  const deliverRefillEscalation = (task) => worker.request('/internal/refill-escalate', {
    method: 'POST',
    headers: {
      'X-CloudTasks-QueueName': queue,
      'X-CloudTasks-TaskName': refillEscalationTaskId(task),
      'X-Refill-Tenant': task.tenantId,
      'X-Refill-Slot-Id': encodeURIComponent(task.slotId),
      'X-Refill-Batch': String(task.batchNumber),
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
    publicApp,
    worker,
    pushes,
    refillQueue,
    escalationQueue,
    timeoutQueue,
    autoCloseQueue,
    errors,
    setNow,
    requestJson,
    deliverRefillNotify,
    deliverRefillEscalation,
    deliverApplicationTimeout,
    deliverSlotAutoClose,
  };
}

test('wires full LIFF-driven gap-filler lifecycle end-to-end across public app and worker', async () => {
  const f = createIntegrationFixture({
    initialNow: '2026-03-01T00:00:00Z', // 2026-03-01 09:00 JST
    env: {
      LINE_TENANT_LIFF_ID_SALON_A: '2000000001-SalonALiff',
      LINE_TENANT_LIFF_CHANNEL_ID_SALON_A: '2000000001',
      LINE_TENANT_STAFF_USER_IDS_SALON_A: 'U_S1, U_S2, U_S3, U_S4, U_S5, U_S6',
      LINE_TENANT_LIFF_ID_SALON_B: '2000000002-SalonBLiff',
      LINE_TENANT_LIFF_CHANNEL_ID_SALON_B: '2000000002',
      LINE_TENANT_STAFF_USER_IDS_SALON_B: 'U_B_STAFF',
      APPLICATION_TIMEOUT_MINUTES: '20',
    },
    refillNotifyLimit: 2,
  });

  // 1. Staff adds a formal menu via LIFF Admin API
  const addMenu = await f.requestJson('POST', '/api/liff/salon-a/admin/menus', {
    userId: 'U_S1',
    body: { name: 'カット', durationMinutes: 45, menuId: 'cut' },
  });
  assert.equal(addMenu.status, 201);
  assert.equal(addMenu.json.menuId, 'menu-cut');

  // 2. Three customers register profiles & waitlists on 2026-03-02 via LIFF Customer API
  const registerCustomer = async (userId, customerName, visitType, offsetMs) => {
    f.setNow(new Date(Date.parse('2026-03-01T00:00:00Z') + offsetMs));
    const profRes = await f.requestJson('PUT', '/api/liff/salon-a/profile', {
      userId,
      body: { customerName, visitType, menuId: 'menu-cut' },
    });
    assert.equal(profRes.status, 200);
    const waitRes = await f.requestJson('POST', '/api/liff/salon-a/waitlists', {
      userId,
      body: { targetDate: '2026-03-02' },
    });
    assert.equal(waitRes.status, 201);
  };

  await registerCustomer('U_C1', '山田 一郎', 'new', 1_000);
  await registerCustomer('U_C2', '佐藤 二郎', 'returning', 2_000);
  await registerCustomer('U_C3', '鈴木 三郎', 'new', 3_000);

  // Customer inspects profile & waitlists via GET /me
  const meRes = await f.requestJson('GET', '/api/liff/salon-a/me', { userId: 'U_C1' });
  assert.equal(meRes.status, 200);
  assert.equal(meRes.json.isStaff, false);
  assert.equal(meRes.json.waitlists.length, 1);
  assert.equal(meRes.json.waitlists[0].targetDate, '2026-03-02');

  // 3. Staff registers a 60-minute cancelled slot for 2026-03-02 14:00 JST (05:00Z) via LIFF Admin API
  f.setNow('2026-03-01T01:00:00Z');
  const slotRes = await f.requestJson('POST', '/api/liff/salon-a/admin/slots', {
    userId: 'U_S1',
    body: { date: '2026-03-02', time: '14:00', durationMinutes: 60 },
  });
  assert.equal(slotRes.status, 201);
  assert.equal(slotRes.json.slotId, 'slot-20260302-1400');

  // Slot registration enqueued BOTH batch-1 refill push AND startAt-1h auto-close task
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

  // 4. Worker delivers batch-1 /internal/refill-notify -> pushes LIFF URI Flex card to U_C1 & U_C2 (limit=2)
  // Schedules 30-minute escalation check (which skips at T=30m if flex waitlists are still 0, while catching late flex signups)
  assert.equal((await f.deliverRefillNotify(f.refillQueue[0])).status, 204);
  assert.equal(f.escalationQueue.length, 1);
  const batch1Pushes = f.pushes.filter((p) => p.userId.startsWith('U_C'));
  assert.deepEqual(batch1Pushes.map((p) => p.userId), ['U_C1', 'U_C2']);
  const applyAction = collectActions(batch1Pushes[0].messages[0].contents)[0];
  assert.deepEqual(applyAction, {
    type: 'uri',
    label: 'この枠に応募する',
    uri: 'https://liff.line.me/2000000001-SalonALiff?view=apply&slotId=slot-20260302-1400',
  });

  // 5. U_C1 and U_C2 apply via LIFF Customer API -> U_C1 promoted to reviewing, 5 staff get Flex review card + timeout task
  const c1Ctx = await f.requestJson('GET', '/api/liff/salon-a/slots/slot-20260302-1400/apply', { userId: 'U_C1' });
  assert.equal(c1Ctx.status, 200);
  assert.equal(c1Ctx.json.canApply, true);

  const c1Apply = await f.requestJson('POST', '/api/liff/salon-a/slots/slot-20260302-1400/apply', {
    userId: 'U_C1',
    body: {},
  });
  assert.equal(c1Apply.status, 201);
  assert.equal(c1Apply.json.promotedToReview, true);

  const c2Apply = await f.requestJson('POST', '/api/liff/salon-a/slots/slot-20260302-1400/apply', {
    userId: 'U_C2',
    body: {},
  });
  assert.equal(c2Apply.status, 201);
  assert.equal(c2Apply.json.promotedToReview, false);

  // Exactly 5 staff received U_C1's review card (6th staff U_S6 excluded), and 1 timeout task scheduled (+20m)
  const staffCardsForC1 = f.pushes.filter((p) => p.userId.startsWith('U_S'));
  assert.equal(staffCardsForC1.length, 5);
  assert.deepEqual(staffCardsForC1.map((p) => p.userId), ['U_S1', 'U_S2', 'U_S3', 'U_S4', 'U_S5']);
  assert.equal(f.timeoutQueue.length, 1);
  assert.equal(f.timeoutQueue[0].scheduleTime.toISOString(), '2026-03-01T01:20:00.000Z');
  const app1Id = f.timeoutQueue[0].applicationId;

  // 6. Staff rejects U_C1 via LIFF Admin API -> U_C2 auto-promoted, 5 staff get U_C2's review card, 2nd timeout scheduled
  const rej1Res = await f.requestJson(
    'POST',
    `/api/liff/salon-a/admin/slots/slot-20260302-1400/applications/${app1Id}/reject`,
    { userId: 'U_S1' },
  );
  assert.equal(rej1Res.status, 200);
  assert.equal(rej1Res.json.status, 'promoted');
  assert.equal(f.pushes.filter((p) => p.userId.startsWith('U_S')).length, 10);
  assert.equal(f.timeoutQueue.length, 2);
  const app2Task = f.timeoutQueue[1];

  // 7. Worker /internal/application-timeout before deadline returns 503 (retry), at deadline times out U_C2 & triggers batch 2 push to U_C3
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

  // 8. U_C3 applies via LIFF API -> staff approves via LIFF Admin API -> U_C3 gets confirmation push, U_C1 & U_C2 get filled push, slot is reserved
  const c3Apply = await f.requestJson('POST', '/api/liff/salon-a/slots/slot-20260302-1400/apply', {
    userId: 'U_C3',
    body: {},
  });
  assert.equal(c3Apply.status, 201);
  const app3Id = f.timeoutQueue[2].applicationId;

  const approveRes = await f.requestJson(
    'POST',
    `/api/liff/salon-a/admin/slots/slot-20260302-1400/applications/${app3Id}/approve`,
    { userId: 'U_S2' },
  );
  assert.equal(approveRes.status, 200);
  assert.equal(approveRes.json.status, 'approved');
  assert.equal((await f.store.getSlot('salon-a', 'slot-20260302-1400')).status, 'reserved');

  const finalPushes = f.pushes.slice(-3);
  const winnerPush = finalPushes.find((p) => p.userId === 'U_C3');
  assert.ok(winnerPush);
  assert.equal(winnerPush.messages[0].type, 'flex');
  assert.match(winnerPush.messages[0].altText, /ご予約が確定しました/);
  assert.deepEqual(collectActions(winnerPush.messages[0].contents), [{
    type: 'uri',
    label: 'またゆるく待つ',
    uri: 'https://liff.line.me/2000000001-SalonALiff?tab=register&mode=flex',
  }]);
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

test('enforces public/worker route boundaries, serves LIFF pages/assets, and handles slot cancellation and auto-close', async () => {
  const f = createIntegrationFixture({
    initialNow: '2026-03-01T00:00:00Z',
    env: {
      APP_ENV: 'staging',
      K_REVISION: 'rev-001',
      LINE_TENANT_LIFF_ID_SALON_A: '2000000001-SalonALiff',
      LINE_TENANT_LIFF_CHANNEL_ID_SALON_A: '2000000001',
      LINE_TENANT_STAFF_USER_IDS_SALON_A: 'U_S1',
    },
  });

  // Public /health returns 200 with safe headers
  const pubHealth = await f.publicApp.request('/health');
  assert.equal(pubHealth.status, 200);
  assert.deepEqual(await pubHealth.json(), { status: 'ok' });
  assert.equal(pubHealth.headers.get('cache-control'), 'no-store');
  assert.equal(pubHealth.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(pubHealth.headers.get('x-cloud-run-revision'), 'rev-001');

  // Public /liff/:tenantId and /liff/assets/* return 200 with expected headers
  const liffPage = await f.publicApp.request('/liff/salon-a');
  assert.equal(liffPage.status, 200);
  assert.match(liffPage.headers.get('content-type') ?? '', /text\/html/);
  assert.equal(liffPage.headers.get('cache-control'), 'no-store');
  assert.ok(liffPage.headers.get('content-security-policy'));
  assert.match(await liffPage.text(), /data-liff-id="2000000001-SalonALiff"/);

  const liffAsset = await f.publicApp.request('/liff/assets/common.js');
  assert.equal(liffAsset.status, 200);
  assert.match(liffAsset.headers.get('content-type') ?? '', /text\/javascript/);
  assert.equal(liffAsset.headers.get('cache-control'), 'no-cache');
  assert.equal(liffAsset.headers.get('x-content-type-options'), 'nosniff');

  // Public /api/liff/:tenantId/me without auth returns 401
  const unauthMe = await f.publicApp.request('/api/liff/salon-a/me');
  assert.equal(unauthMe.status, 401);

  // Public app returns 404 for every /webhook/* and /internal/* endpoint
  for (const blockedPath of [
    '/webhook/line',
    '/webhook/line/salon-a',
    '/internal/line-receipt',
    '/internal/refill-notify',
    '/internal/refill-escalate',
    '/internal/application-timeout',
    '/internal/slot-auto-close',
    '/internal/monthly-report',
  ]) {
    assert.equal(
      (await f.publicApp.request(blockedPath, { method: 'POST' })).status,
      404,
      `Public app must return 404 for ${blockedPath}`,
    );
  }

  // Worker /health returns 200 with safe headers
  const workerHealth = await f.worker.request('/health');
  assert.equal(workerHealth.status, 200);
  assert.deepEqual(await workerHealth.json(), { status: 'ok' });
  assert.equal(workerHealth.headers.get('cache-control'), 'no-store');
  assert.equal(workerHealth.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(workerHealth.headers.get('x-cloud-run-revision'), 'rev-001');

  // Worker returns 404 for deleted /internal/line-receipt as well as /webhook/* and /liff/*
  assert.equal((await f.worker.request('/internal/line-receipt', { method: 'POST' })).status, 404);
  assert.equal((await f.worker.request('/webhook/line', { method: 'POST' })).status, 404);
  assert.equal((await f.worker.request('/liff/salon-a')).status, 404);

  // Worker mounts /internal/monthly-report and rejects missing/unexpected Cloud Scheduler job header with 400
  assert.equal((await f.worker.request('/internal/monthly-report', { method: 'POST' })).status, 400);
  assert.equal(
    (await f.worker.request('/internal/monthly-report', {
      method: 'POST',
      headers: { 'X-CloudScheduler-JobName': 'wrong-job' },
    })).status,
    400,
  );

  // Free-text store mode: customer applies to 2 slots; staff cancels 1 via LIFF Admin API, worker auto-closes the other
  await f.store.createSlot('salon-a', 'slot-manual-cancel', {
    startAt: new Date('2026-03-02T05:00:00Z'),
    durationMinutes: 30,
  });
  await f.store.createSlot('salon-a', 'slot-auto-close', {
    startAt: new Date('2026-03-02T06:00:00Z'),
    durationMinutes: 30,
  });

  const applyManual = await f.requestJson('POST', '/api/liff/salon-a/slots/slot-manual-cancel/apply', {
    userId: 'U_FREE',
    body: {
      profile: { customerName: '自由 太郎', visitType: 'new', freeTextMenu: '前髪カット相談' },
    },
  });
  assert.equal(applyManual.status, 201);

  const applyAuto = await f.requestJson('POST', '/api/liff/salon-a/slots/slot-auto-close/apply', {
    userId: 'U_FREE',
    body: {},
  });
  assert.equal(applyAuto.status, 201);

  // Staff cancels slot-manual-cancel via LIFF Admin API -> applicant receives cancellation push directly from public app
  const cancelRes = await f.requestJson('POST', '/api/liff/salon-a/admin/slots/slot-manual-cancel/cancel', {
    userId: 'U_S1',
  });
  assert.equal(cancelRes.status, 200);
  assert.equal(cancelRes.json.status, 'closed');
  assert.equal(
    f.pushes.some((p) => p.userId === 'U_FREE' && p.messages[0].text.includes('募集終了のお知らせ')),
    true,
  );

  // Worker auto-close retries (503) before startAt-1h and closes (204) at startAt-1h, notifying both customer and staff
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

test('wires phased date-to-flex escalation, flex cards, 1/day limit, and booking auto-clear end-to-end', async () => {
  // 2026-03-07 is Saturday (holiday). 08:00 JST = 2026-03-06T23:00:00Z
  const f = createIntegrationFixture({
    initialNow: '2026-03-06T23:00:00Z',
    env: {
      LINE_TENANT_LIFF_ID_SALON_A: '2000000001-SalonALiff',
      LINE_TENANT_LIFF_CHANNEL_ID_SALON_A: '2000000001',
      LINE_TENANT_STAFF_USER_IDS_SALON_A: 'U_S1',
      APPLICATION_REVIEW_TIMEOUT_MINUTES: '30',
    },
    refillNotifyLimit: 2,
  });

  // 1. Staff registers menu "カット" (45m)
  assert.equal((await f.requestJson('POST', '/api/liff/salon-a/admin/menus', {
    userId: 'U_S1',
    body: { name: 'カット', durationMinutes: 45, menuId: 'cut' },
  })).status, 201);

  // 2. Customer A registers date waitlist for Sat 2026-03-07; B, C, D register flex waitlist for holiday_morning
  for (const [uid, name] of [
    ['U_A', '日付 A'],
    ['U_B', 'ゆる B'],
    ['U_C', 'ゆる C'],
    ['U_D', 'ゆる D'],
  ]) {
    assert.equal((await f.requestJson('PUT', '/api/liff/salon-a/profile', {
      userId: uid,
      body: { customerName: name, visitType: 'returning', menuId: 'menu-cut' },
    })).status, 200);
  }
  assert.equal((await f.requestJson('POST', '/api/liff/salon-a/waitlists', {
    userId: 'U_A',
    body: { targetDate: '2026-03-07' },
  })).status, 201);
  await f.store.saveFlexWaitlist('salon-a', 'U_B', ['holiday_morning'], new Date('2026-03-06T23:00:01Z'));
  await f.store.saveFlexWaitlist('salon-a', 'U_C', ['holiday_morning'], new Date('2026-03-06T23:00:02Z'));
  await f.store.saveFlexWaitlist('salon-a', 'U_D', ['holiday_morning'], new Date('2026-03-06T23:00:03Z'));

  // 3. Staff registers Sat 10:30 JST (60m) slot -> batch 1 notifies ONLY A (date-specified)
  const slot1Res = await f.requestJson('POST', '/api/liff/salon-a/admin/slots', {
    userId: 'U_S1',
    body: { date: '2026-03-07', time: '10:30', durationMinutes: 60 },
  });
  assert.equal(slot1Res.status, 201);
  assert.equal((await f.deliverRefillNotify(f.refillQueue[0])).status, 204);
  assert.deepEqual(f.pushes.map((p) => p.userId), ['U_A']);
  assert.equal(JSON.stringify(f.pushes[0].messages[0]).includes('ゆる登録'), false);
  assert.equal(f.escalationQueue.length, 1);
  assert.equal(f.escalationQueue[0].scheduleTime.toISOString(), '2026-03-06T23:30:00.000Z');

  // 4. 30 minutes pass with no response from A -> escalation triggers batch 2 -> B & C get flex offer cards
  f.setNow('2026-03-06T23:30:00Z');
  assert.equal((await f.deliverRefillEscalation(f.escalationQueue[0])).status, 204);
  assert.equal(f.refillQueue.length, 2);
  assert.equal((await f.deliverRefillNotify(f.refillQueue[1])).status, 204);
  const flexPushes = f.pushes.slice(1);
  assert.deepEqual(flexPushes.map((p) => p.userId), ['U_B', 'U_C']);
  assert.match(JSON.stringify(flexPushes[0].messages[0]), /ゆる登録（土日祝 午前）からのご案内です/);
  assert.deepEqual(collectActions(flexPushes[0].messages[0].contents), [
    {
      type: 'uri',
      label: 'この枠に応募する',
      uri: 'https://liff.line.me/2000000001-SalonALiff?view=apply&slotId=slot-20260307-1030',
    },
    {
      type: 'uri',
      label: 'この案内を止める',
      uri: 'https://liff.line.me/2000000001-SalonALiff?flex=stop',
    },
  ]);

  // 5. B applies -> staff gets review card with "ゆる登録から" -> staff approves -> B gets confirmation card with "またゆるく待つ" & B's flex waitlist is deleted
  const bApply = await f.requestJson('POST', '/api/liff/salon-a/slots/slot-20260307-1030/apply', {
    userId: 'U_B',
    body: {},
  });
  assert.equal(bApply.status, 201);
  const staffReviewPush = f.pushes.find((p) => p.userId === 'U_S1');
  assert.ok(staffReviewPush);
  assert.equal(JSON.stringify(staffReviewPush.messages[0]).includes('ゆる登録から'), true);

  const approveRes = await f.requestJson(
    'POST',
    `/api/liff/salon-a/admin/slots/slot-20260307-1030/applications/${bApply.json.application.id}/approve`,
    { userId: 'U_S1' },
  );
  assert.equal(approveRes.status, 200);
  assert.equal(await f.store.getFlexWaitlist('salon-a', 'U_B', new Date('2026-03-06T23:31:00Z')), null);
  const bConfirmPush = f.pushes.filter((p) => p.userId === 'U_B').at(-1);
  assert.equal(bConfirmPush.messages[0].type, 'flex');
  assert.deepEqual(collectActions(bConfirmPush.messages[0].contents), [{
    type: 'uri',
    label: 'またゆるく待つ',
    uri: 'https://liff.line.me/2000000001-SalonALiff?tab=register&mode=flex',
  }]);

  // 6. Another Sat morning slot (11:30 JST) opens on the same JST day (after A cancels date waitlist)
  // C was already notified via flex today -> skipped (1/day limit); ONLY D receives the flex push!
  const aWaitlists = await f.store.listWaitlistsByUser('salon-a', 'U_A', { status: 'waiting' });
  await f.store.cancelWaitlist('salon-a', { waitlistId: aWaitlists[0].id, userId: 'U_A' });
  const slot2Res = await f.requestJson('POST', '/api/liff/salon-a/admin/slots', {
    userId: 'U_S1',
    body: { date: '2026-03-07', time: '11:30', durationMinutes: 60 },
  });
  assert.equal(slot2Res.status, 201);
  const pushCountBeforeSlot2 = f.pushes.length;
  assert.equal((await f.deliverRefillNotify(f.refillQueue.at(-1))).status, 204);
  assert.deepEqual(f.pushes.slice(pushCountBeforeSlot2).map((p) => p.userId), ['U_D']);
  assert.equal(f.errors.length, 0);
});

test('Round 21: refill-worker initializes cleanly with APPLICATION_REVIEW_TIMEOUT_MINUTES=030 as 30 minutes', async () => {
  const initialNow = '2026-03-07T00:00:00Z';
  const f = createIntegrationFixture({
    initialNow,
    env: {
      REFILL_SERVICE_ROLE: 'refill-worker',
      LINE_TASK_QUEUE: 'fixture',
      APPLICATION_REVIEW_TIMEOUT_MINUTES: '030',
      LINE_TENANT_LIFF_ID_SALON_A: '2000000001-SalonALiff',
      LINE_TENANT_LIFF_CHANNEL_ID_SALON_A: '2000000001',
      LINE_TENANT_STAFF_USER_IDS_SALON_A: 'U_S1',
    },
  });

  // Also verify default createLineWorker() startup with exact env vars from worker boot
  const bootWorker = createLineWorker({
    env: {
      REFILL_SERVICE_ROLE: 'refill-worker',
      LINE_TASK_QUEUE: 'fixture',
      APPLICATION_REVIEW_TIMEOUT_MINUTES: '030',
    },
  });
  const health = await bootWorker.request('/health');
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { status: 'ok' });

  // Verify escalation schedules at exactly +30 minutes when APPLICATION_REVIEW_TIMEOUT_MINUTES=030
  await f.store.createMenu('salon-a', 'cut', { name: 'カット', durationMinutes: 30 });
  await f.store.upsertWaitlistProfile('salon-a', 'U_A', {
    customerName: 'A',
    visitType: 'returning',
    menuId: 'cut',
  });
  await f.store.registerWaitlist('salon-a', { waitlistId: 'w-a', targetDate: '2026-03-07', userId: 'U_A', menuId: 'cut' });
  await f.store.createSlot('salon-a', 'slot-030', {
    startAt: new Date('2026-03-07T03:00:00Z'),
    durationMinutes: 60,
  });
  assert.equal((await f.deliverRefillNotify({ tenantId: 'salon-a', slotId: 'slot-030', batchNumber: 1 })).status, 204);
  assert.equal(f.escalationQueue.length, 1);
  assert.equal(f.escalationQueue[0].scheduleTime.toISOString(), '2026-03-07T00:30:00.000Z');
  assert.equal(f.errors.length, 0);
});
