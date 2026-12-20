import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createInMemoryFirestoreAdapter } from '../dist/data/firestore-adapter.js';
import { createPublicApp } from '../dist/index.js';
import { refillCloudTaskId, refillTaskId } from '../dist/refill-task.js';
import { createLiffAdminApi } from '../dist/routes/liff-admin-api.js';
import { createLineWorker } from '../dist/routes/line-worker.js';
import { createRefillNotifyHandler } from '../dist/routes/refill-notify.js';
import { createApplicationFlow } from '../dist/services/application-flow.js';
import { createLineMessagingClient, LineMessagingError } from '../dist/services/line-messaging.js';
import {
  createNextRefillBatchTrigger,
  createWaitlistRefill,
  resolveRefillNotifyLimit,
} from '../dist/services/waitlist-refill.js';

const SHOP_A_LIFF_ID = '2001234567-ShopALiff';
const SHOP_B_LIFF_ID = '2009876543-ShopBLiff';

const STAFF_A = 'Ustaff-shop-a-001';
const STAFF_B = 'Ustaff-shop-b-001';
const CUSTOMER_1 = 'Ucust-secret-001';
const CUSTOMER_2 = 'Ucust-secret-002';
const CUSTOMER_3 = 'Ucust-secret-003';

const TOKENS = {
  staffA: 'idtoken-staff-a-secret',
  staffB: 'idtoken-staff-b-secret',
  customer1: 'idtoken-customer-1-secret',
};

const BASE_NOW = new Date('2026-12-20T01:00:00Z'); // 2026-12-20 10:00 JST

function createEnv(overrides = {}) {
  return {
    LINE_TENANT_LIFF_ID_SHOP_A: SHOP_A_LIFF_ID,
    LINE_TENANT_STAFF_USER_IDS_SHOP_A: STAFF_A,
    LINE_TENANT_LIFF_ID_SHOP_B: SHOP_B_LIFF_ID,
    LINE_TENANT_STAFF_USER_IDS_SHOP_B: STAFF_B,
    APPLICATION_REVIEW_TIMEOUT_MINUTES: '30',
    ...overrides,
  };
}

function createVerifyToken() {
  const map = new Map([
    [TOKENS.staffA, STAFF_A],
    [TOKENS.staffB, STAFF_B],
    [TOKENS.customer1, CUSTOMER_1],
  ]);
  return async ({ idToken }) => {
    const userId = map.get(idToken);
    if (!userId) return { ok: false, reason: 'invalid_token' };
    return { ok: true, userId };
  };
}

function assertSecurityHeaders(res) {
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
}

function authHeaders(token, extra = {}) {
  return {
    Authorization: `Bearer ${token}`,
    ...extra,
  };
}

function jsonHeaders(token) {
  return {
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
    'Content-Type': 'application/json',
  };
}

function setupHarness(options = {}) {
  let currentTime = options.now ?? new Date(BASE_NOW.getTime());
  const now = () => new Date(currentTime.getTime());
  const store = options.store ?? createInMemoryFirestoreAdapter(now);
  const env = createEnv(options.env);
  const pushes = [];
  const refillTasks = [];
  const timeoutTasks = [];
  const autoCloseTasks = [];
  const errorLogs = [];

  const pushMessage = options.pushMessage ?? (async (tenantId, to, messages, retryKey) => {
    pushes.push({ tenantId, to, messages, retryKey });
  });
  const enqueueRefill = options.enqueueRefill ?? (async (task) => {
    refillTasks.push(task);
  });
  const enqueueTimeout = options.enqueueTimeout ?? (async (task) => {
    timeoutTasks.push(task);
  });
  const enqueueAutoClose = options.enqueueAutoClose ?? (async (task) => {
    autoCloseTasks.push(task);
  });
  const logError = (msg) => {
    errorLogs.push(String(msg));
  };

  const app = createLiffAdminApi({
    getStore: () => store,
    pushMessage,
    enqueueRefill,
    enqueueTimeout,
    enqueueAutoClose,
    now,
    env,
    logError,
    verifyToken: createVerifyToken(),
  });

  // Helper applicationFlow for creating realistic submitted applications
  const submitHelper = createApplicationFlow({
    getStore: () => store,
    pushMessage: async () => {},
    now,
    env,
    logError: () => {},
  });

  return {
    app,
    store,
    env,
    pushes,
    refillTasks,
    timeoutTasks,
    autoCloseTasks,
    errorLogs,
    submitHelper,
    setNow(date) {
      currentTime = new Date(date.getTime());
    },
  };
}

test('staff auth guard protects all 14 admin endpoints with 401/403/404/400 and security headers', async () => {
  const { app, store } = setupHarness();
  await store.createMenu('shop-a', 'menu-cut', { name: 'カット', durationMinutes: 45, active: true });
  await store.createSlot('shop-a', 'slot-20261220-1500', {
    startAt: new Date('2026-12-20T06:00:00Z'),
    durationMinutes: 60,
  });

  const requests = [
    () => new Request('http://localhost/api/liff/shop-a/admin/summary?date=2026-12-20'),
    () => new Request('http://localhost/api/liff/shop-a/admin/slots/preview?date=2026-12-20&time=16:00&durationMinutes=60'),
    () => new Request('http://localhost/api/liff/shop-a/admin/slots', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ date: '2026-12-20', time: '16:00', durationMinutes: 60 }),
    }),
    () => new Request('http://localhost/api/liff/shop-a/admin/slots/slot-20261220-1500/block', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ blocked: true }),
    }),
    () => new Request('http://localhost/api/liff/shop-a/admin/slots/slot-20261220-1500/cancel', {
      method: 'POST',
    }),
    () => new Request('http://localhost/api/liff/shop-a/admin/slots/slot-20261220-1500/applications/app-1'),
    () => new Request('http://localhost/api/liff/shop-a/admin/slots/slot-20261220-1500/applications/app-1/approve', {
      method: 'POST',
    }),
    () => new Request('http://localhost/api/liff/shop-a/admin/slots/slot-20261220-1500/applications/app-1/reject', {
      method: 'POST',
    }),
    () => new Request('http://localhost/api/liff/shop-a/admin/menus'),
    () => new Request('http://localhost/api/liff/shop-a/admin/menus', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'カラー', durationMinutes: 90 }),
    }),
    () => new Request('http://localhost/api/liff/shop-a/admin/menus/menu-cut', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ active: false }),
    }),
    () => new Request('http://localhost/api/liff/shop-a/admin/report'),
    () => new Request('http://localhost/api/liff/shop-a/admin/recoveries'),
    () => new Request('http://localhost/api/liff/shop-a/admin/recoveries/slot-20261220-1500', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ amountYen: 8000 }),
    }),
    () => new Request('http://localhost/api/liff/shop-a/admin/report-settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ monthlyPushEnabled: false }),
    }),
  ];

  for (const makeReq of requests) {
    // 1. Unauthenticated -> 401
    const unauthRes = await app.fetch(makeReq());
    assert.equal(unauthRes.status, 401);
    assertSecurityHeaders(unauthRes);

    // 2. Invalid bearer token -> 401
    const badReq = makeReq();
    badReq.headers.set('Authorization', 'Bearer invalid-token-xyz');
    const badRes = await app.fetch(badReq);
    assert.equal(badRes.status, 401);
    assertSecurityHeaders(badRes);

    // 3. Non-staff customer -> 403
    const custReq = makeReq();
    custReq.headers.set('Authorization', `Bearer ${TOKENS.customer1}`);
    const custRes = await app.fetch(custReq);
    assert.equal(custRes.status, 403);
    assertSecurityHeaders(custRes);

    // 4. Other tenant staff (shop-b staff on shop-a endpoint) -> 403
    const otherStaffReq = makeReq();
    otherStaffReq.headers.set('Authorization', `Bearer ${TOKENS.staffB}`);
    const otherStaffRes = await app.fetch(otherStaffReq);
    assert.equal(otherStaffRes.status, 403);
    assertSecurityHeaders(otherStaffRes);
  }

  // Unconfigured tenant -> 404
  const unknownTenantRes = await app.fetch(
    new Request('http://localhost/api/liff/unknown-shop/admin/menus', {
      headers: authHeaders(TOKENS.staffA),
    }),
  );
  assert.equal(unknownTenantRes.status, 404);
  assertSecurityHeaders(unknownTenantRes);

  // Invalid tenant ID syntax -> 400
  const invalidTenantRes = await app.fetch(
    new Request('http://localhost/api/liff/Invalid_Shop/admin/menus', {
      headers: authHeaders(TOKENS.staffA),
    }),
  );
  assert.equal(invalidTenantRes.status, 400);
  assertSecurityHeaders(invalidTenantRes);

  // Registered staff -> 200
  const okRes = await app.fetch(
    new Request('http://localhost/api/liff/shop-a/admin/menus', {
      headers: authHeaders(TOKENS.staffA),
    }),
  );
  assert.equal(okRes.status, 200);
  assertSecurityHeaders(okRes);
});

test('GET /admin/summary returns JST default date, specified date summary, and 400 for invalid date', async () => {
  // 2026-12-20T16:00:00Z is 2026-12-21 01:00 JST!
  const { app, store, submitHelper } = setupHarness({
    now: new Date('2026-12-20T16:00:00Z'),
  });

  await store.createMenu('shop-a', 'menu-cut', { name: 'カット', durationMinutes: 45, active: true });
  // Create slots on 2026-12-21 JST
  await store.createSlot('shop-a', 'slot-20261221-1000', {
    startAt: new Date('2026-12-21T01:00:00Z'), // 10:00 JST
    durationMinutes: 60,
  });
  await store.createSlot('shop-a', 'slot-20261221-1200', {
    startAt: new Date('2026-12-21T03:00:00Z'), // 12:00 JST
    durationMinutes: 60,
  });
  await store.setSlotBlocked('shop-a', 'slot-20261221-1200', true);

  // Waitlist on 2026-12-21 JST
  await store.registerWaitlist('shop-a', {
    waitlistId: 'wl-1',
    targetDate: '2026-12-21',
    userId: CUSTOMER_3,
    menuId: 'menu-cut',
  });

  // Two applications on slot-20261221-1000 (one reviewing, one queued)
  await submitHelper.submitApplication({
    tenantId: 'shop-a',
    slotId: 'slot-20261221-1000',
    userId: CUSTOMER_1,
    profile: { customerName: '山田太郎', visitType: 'returning', menuId: 'menu-cut' },
  });
  await submitHelper.submitApplication({
    tenantId: 'shop-a',
    slotId: 'slot-20261221-1000',
    userId: CUSTOMER_2,
    profile: { customerName: '佐藤花子', visitType: 'new', menuId: 'menu-cut' },
  });

  // Default date (omitted) -> JST today 2026-12-21
  const defaultRes = await app.fetch(
    new Request('http://localhost/api/liff/shop-a/admin/summary', {
      headers: authHeaders(TOKENS.staffA),
    }),
  );
  assert.equal(defaultRes.status, 200);
  assertSecurityHeaders(defaultRes);
  const body = await defaultRes.json();
  assert.equal(body.date, '2026-12-21');
  assert.equal(body.targetDate, '2026-12-21');
  assert.equal(body.waitingCount, 1);
  assert.equal(body.openCount, 1);
  assert.equal(body.blockedCount, 1);
  assert.equal(body.reservedCount, 0);
  assert.equal(body.closedCount, 0);
  assert.equal(body.totalApplicationCount, 2);
  assert.equal(body.reviewingApplicationCount, 1);
  assert.equal(body.queuedApplicationCount, 1);
  assert.equal(body.slots.length, 2);
  assert.equal(body.slots[0].id, 'slot-20261221-1000');
  assert.equal(body.slots[0].activeApplicationCount, 2);
  assert.equal(body.slots[0].applications.length, 2);
  assert.equal(body.slots[0].applications[0].customerName, '山田太郎');
  assert.equal(body.slots[0].applications[0].menuName, 'カット');
  // Customer LINE userId must not be exposed in API payload
  assert.equal('userId' in body.slots[0].applications[0], false);

  // Specified date with no slots
  const emptyRes = await app.fetch(
    new Request('http://localhost/api/liff/shop-a/admin/summary?date=2026-12-25', {
      headers: authHeaders(TOKENS.staffA),
    }),
  );
  assert.equal(emptyRes.status, 200);
  assertSecurityHeaders(emptyRes);
  const emptyBody = await emptyRes.json();
  assert.equal(emptyBody.date, '2026-12-25');
  assert.equal(emptyBody.slots.length, 0);
  assert.equal(emptyBody.waitingCount, 0);

  // Invalid date formats -> 400
  for (const badDate of ['2026-02-30', '2026/12/21', 'invalid', '']) {
    const res = await app.fetch(
      new Request(`http://localhost/api/liff/shop-a/admin/summary?date=${encodeURIComponent(badDate)}`, {
        headers: authHeaders(TOKENS.staffA),
      }),
    );
    assert.equal(res.status, 400);
    assertSecurityHeaders(res);
    const errBody = await res.json();
    assert.equal(errBody.error, 'invalid_date');
  }
});

test('POST /admin/slots registers slot and enqueues refillNotify and slotAutoClose tasks', async () => {
  const { app, store, refillTasks, autoCloseTasks } = setupHarness();

  // Valid slot registration (BASE_NOW is 2026-12-20 10:00 JST, 14:00 JST is 4h ahead)
  const res = await app.fetch(
    new Request('http://localhost/api/liff/shop-a/admin/slots', {
      method: 'POST',
      headers: jsonHeaders(TOKENS.staffA),
      body: JSON.stringify({ date: '2026-12-20', time: '14:00', durationMinutes: 60 }),
    }),
  );
  assert.equal(res.status, 201);
  assertSecurityHeaders(res);
  const body = await res.json();
  assert.equal(body.status, 'created');
  assert.equal(body.slotId, 'slot-20261220-1400');
  assert.equal(body.durationMinutes, 60);
  assert.equal(body.startAt, '2026-12-20T05:00:00.000Z');
  assert.equal(body.autoCloseAt, '2026-12-20T04:00:00.000Z');
  assert.equal(body.slot.id, 'slot-20261220-1400');
  assert.equal(body.slot.status, 'open');

  // Verify stored in Firestore
  const stored = await store.getSlot('shop-a', 'slot-20261220-1400');
  assert.ok(stored);
  assert.equal(stored.status, 'open');
  assert.equal(stored.durationMinutes, 60);

  // Verify both background tasks were enqueued
  assert.equal(refillTasks.length, 1);
  assert.deepEqual(refillTasks[0], {
    tenantId: 'shop-a',
    slotId: 'slot-20261220-1400',
    batchNumber: 1,
  });
  assert.equal(autoCloseTasks.length, 1);
  assert.deepEqual(autoCloseTasks[0], {
    tenantId: 'shop-a',
    slotId: 'slot-20261220-1400',
    startAt: new Date('2026-12-20T05:00:00.000Z'),
  });

  // Duplicate slot -> 409 and does NOT re-enqueue tasks
  const dupRes = await app.fetch(
    new Request('http://localhost/api/liff/shop-a/admin/slots', {
      method: 'POST',
      headers: jsonHeaders(TOKENS.staffA),
      body: JSON.stringify({ date: '2026-12-20', time: '14:00', durationMinutes: 60 }),
    }),
  );
  assert.equal(dupRes.status, 409);
  assertSecurityHeaders(dupRes);
  const dupBody = await dupRes.json();
  assert.equal(dupBody.error, 'slot_exists');
  assert.equal(refillTasks.length, 1);
  assert.equal(autoCloseTasks.length, 1);

  // Slot too close (< 1 hour before start: 10:30 JST when now is 10:00 JST) -> 400
  const closeRes = await app.fetch(
    new Request('http://localhost/api/liff/shop-a/admin/slots', {
      method: 'POST',
      headers: jsonHeaders(TOKENS.staffA),
      body: JSON.stringify({ date: '2026-12-20', time: '10:30', durationMinutes: 30 }),
    }),
  );
  assert.equal(closeRes.status, 400);
  assertSecurityHeaders(closeRes);
  assert.equal((await closeRes.json()).error, 'slot_too_close');

  // Invalid inputs -> 400
  for (const payload of [
    { date: '2026-02-30', time: '14:00' },
    { date: '2026-12-20', time: '25:00' },
    { date: '2026-12-20', time: '15:00', durationMinutes: 10 },
    { date: '2026-12-20', time: '15:00', durationMinutes: '60' },
  ]) {
    const badRes = await app.fetch(
      new Request('http://localhost/api/liff/shop-a/admin/slots', {
        method: 'POST',
        headers: jsonHeaders(TOKENS.staffA),
        body: JSON.stringify(payload),
      }),
    );
    assert.equal(badRes.status, 400);
    assertSecurityHeaders(badRes);
  }
});

test('POST /admin/slots/:slotId/block toggles blocked/open and rejects invalid states', async () => {
  const { app, store } = setupHarness();
  await store.createSlot('shop-a', 'slot-20261220-1500', {
    startAt: new Date('2026-12-20T06:00:00Z'),
    durationMinutes: 60,
  });

  // Block open slot -> 200 updated
  const blockRes = await app.fetch(
    new Request('http://localhost/api/liff/shop-a/admin/slots/slot-20261220-1500/block', {
      method: 'POST',
      headers: jsonHeaders(TOKENS.staffA),
      body: JSON.stringify({ blocked: true }),
    }),
  );
  assert.equal(blockRes.status, 200);
  assertSecurityHeaders(blockRes);
  assert.deepEqual(await blockRes.json(), {
    status: 'updated',
    slotId: 'slot-20261220-1500',
    blocked: true,
    slotStatus: 'blocked',
  });
  assert.equal((await store.getSlot('shop-a', 'slot-20261220-1500')).status, 'blocked');

  // Block again -> 200 unchanged
  const sameRes = await app.fetch(
    new Request('http://localhost/api/liff/shop-a/admin/slots/slot-20261220-1500/block', {
      method: 'POST',
      headers: jsonHeaders(TOKENS.staffA),
      body: JSON.stringify({ blocked: true }),
    }),
  );
  assert.equal(sameRes.status, 200);
  assert.equal((await sameRes.json()).status, 'unchanged');

  // Unblock -> 200 updated (open)
  const unblockRes = await app.fetch(
    new Request('http://localhost/api/liff/shop-a/admin/slots/slot-20261220-1500/block', {
      method: 'POST',
      headers: jsonHeaders(TOKENS.staffA),
      body: JSON.stringify({ blocked: false }),
    }),
  );
  assert.equal(unblockRes.status, 200);
  assertSecurityHeaders(unblockRes);
  assert.deepEqual(await unblockRes.json(), {
    status: 'updated',
    slotId: 'slot-20261220-1500',
    blocked: false,
    slotStatus: 'open',
  });
  assert.equal((await store.getSlot('shop-a', 'slot-20261220-1500')).status, 'open');

  // Missing slot -> 404
  const missingRes = await app.fetch(
    new Request('http://localhost/api/liff/shop-a/admin/slots/slot-nonexistent/block', {
      method: 'POST',
      headers: jsonHeaders(TOKENS.staffA),
      body: JSON.stringify({ blocked: true }),
    }),
  );
  assert.equal(missingRes.status, 404);
  assertSecurityHeaders(missingRes);

  // Invalid body -> 400
  const invalidRes = await app.fetch(
    new Request('http://localhost/api/liff/shop-a/admin/slots/slot-20261220-1500/block', {
      method: 'POST',
      headers: jsonHeaders(TOKENS.staffA),
      body: JSON.stringify({ blocked: 'yes' }),
    }),
  );
  assert.equal(invalidRes.status, 400);
  assertSecurityHeaders(invalidRes);

  // Closed slot -> 409
  await store.closeSlot('shop-a', { slotId: 'slot-20261220-1500', reason: 'staff_cancelled' });
  const closedRes = await app.fetch(
    new Request('http://localhost/api/liff/shop-a/admin/slots/slot-20261220-1500/block', {
      method: 'POST',
      headers: jsonHeaders(TOKENS.staffA),
      body: JSON.stringify({ blocked: true }),
    }),
  );
  assert.equal(closedRes.status, 409);
  assertSecurityHeaders(closedRes);
  assert.equal((await closedRes.json()).error, 'slot_closed');
});

test('POST /admin/slots/:slotId/cancel closes slot and notifies applicants via notifySlotCancelledApplicants', async () => {
  const { app, store, pushes, submitHelper } = setupHarness();
  await store.createMenu('shop-a', 'menu-cut', { name: 'カット', durationMinutes: 45, active: true });
  await store.createSlot('shop-a', 'slot-20261220-1600', {
    startAt: new Date('2026-12-20T07:00:00Z'), // 16:00 JST
    durationMinutes: 60,
  });

  await submitHelper.submitApplication({
    tenantId: 'shop-a',
    slotId: 'slot-20261220-1600',
    userId: CUSTOMER_1,
    profile: { customerName: '応募者1', visitType: 'returning', menuId: 'menu-cut' },
  });
  await submitHelper.submitApplication({
    tenantId: 'shop-a',
    slotId: 'slot-20261220-1600',
    userId: CUSTOMER_2,
    profile: { customerName: '応募者2', visitType: 'new', menuId: 'menu-cut' },
  });

  const res = await app.fetch(
    new Request('http://localhost/api/liff/shop-a/admin/slots/slot-20261220-1600/cancel', {
      method: 'POST',
      headers: authHeaders(TOKENS.staffA),
    }),
  );
  assert.equal(res.status, 200);
  assertSecurityHeaders(res);
  const body = await res.json();
  assert.equal(body.status, 'closed');
  assert.equal(body.closedReason, 'staff_cancelled');
  assert.deepEqual(body.notifiedApplicants, { total: 2, notified: 2, failed: 0 });

  // Verify slot & applications are closed
  const slot = await store.getSlot('shop-a', 'slot-20261220-1600');
  assert.equal(slot.status, 'closed');
  assert.equal(slot.closedReason, 'staff_cancelled');
  const apps = await store.listApplicationsBySlot('shop-a', 'slot-20261220-1600');
  assert.equal(apps.every((a) => a.status === 'closed'), true);

  // Verify Push notifications sent to both applicants
  assert.equal(pushes.length, 2);
  const recipients = pushes.map((p) => p.to).sort();
  assert.deepEqual(recipients, [CUSTOMER_1, CUSTOMER_2].sort());
  for (const push of pushes) {
    assert.equal(push.tenantId, 'shop-a');
    assert.match(push.messages[0].text, /募集終了/);
  }

  // Cancelling again -> 409 already_closed, no extra pushes
  const againRes = await app.fetch(
    new Request('http://localhost/api/liff/shop-a/admin/slots/slot-20261220-1600/cancel', {
      method: 'POST',
      headers: authHeaders(TOKENS.staffA),
    }),
  );
  assert.equal(againRes.status, 409);
  assertSecurityHeaders(againRes);
  assert.equal((await againRes.json()).error, 'already_closed');
  assert.equal(pushes.length, 2);

  // Non-existent slot -> 404
  const notFoundRes = await app.fetch(
    new Request('http://localhost/api/liff/shop-a/admin/slots/slot-missing/cancel', {
      method: 'POST',
      headers: authHeaders(TOKENS.staffA),
    }),
  );
  assert.equal(notFoundRes.status, 404);
  assertSecurityHeaders(notFoundRes);
});

test('GET application detail and POST approve confirm winner and notify winner + other applicants', async () => {
  const { app, store, pushes, submitHelper } = setupHarness();
  await store.createMenu('shop-a', 'menu-cut', { name: 'カット', durationMinutes: 45, active: true });
  await store.createSlot('shop-a', 'slot-20261220-1500', {
    startAt: new Date('2026-12-20T06:00:00Z'),
    durationMinutes: 60,
  });
  await store.createSlot('shop-a', 'slot-20261220-1700', {
    startAt: new Date('2026-12-20T08:00:00Z'),
    durationMinutes: 60,
  });
  await store.registerWaitlist('shop-a', {
    waitlistId: 'wl-c1',
    targetDate: '2026-12-20',
    userId: CUSTOMER_1,
    menuId: 'menu-cut',
  });

  const sub1 = await submitHelper.submitApplication({
    tenantId: 'shop-a',
    slotId: 'slot-20261220-1500',
    userId: CUSTOMER_1,
    profile: { customerName: '当選太郎', visitType: 'returning', menuId: 'menu-cut' },
  });
  const sub2 = await submitHelper.submitApplication({
    tenantId: 'shop-a',
    slotId: 'slot-20261220-1500',
    userId: CUSTOMER_2,
    profile: { customerName: '待機花子', visitType: 'new', menuId: 'menu-cut' },
  });
  assert.equal(sub1.status, 'submitted');
  assert.equal(sub2.status, 'submitted');

  // Detail for reviewing application -> 200, canApprove & canReject true
  const detailRes = await app.fetch(
    new Request(
      `http://localhost/api/liff/shop-a/admin/slots/slot-20261220-1500/applications/${sub1.application.id}`,
      { headers: authHeaders(TOKENS.staffA) },
    ),
  );
  assert.equal(detailRes.status, 200);
  assertSecurityHeaders(detailRes);
  const detail = await detailRes.json();
  assert.equal(detail.slot.id, 'slot-20261220-1500');
  assert.equal(detail.durationMinutes, 60);
  assert.equal(detail.timeRange, detail.slot.timeRange);
  assert.equal(detail.application.id, sub1.application.id);
  assert.equal(detail.application.customerName, '当選太郎');
  assert.equal(detail.application.visitTypeLabel, '再来');
  assert.equal(detail.application.menuName, 'カット');
  assert.equal('userId' in detail.application, false);
  assert.equal(detail.canApprove, true);
  assert.equal(detail.canReject, true);
  assert.equal(detail.reviewTimeoutMinutes, 30);

  // Detail for queued application -> 200, canApprove false
  const queuedDetailRes = await app.fetch(
    new Request(
      `http://localhost/api/liff/shop-a/admin/slots/slot-20261220-1500/applications/${sub2.application.id}`,
      { headers: authHeaders(TOKENS.staffA) },
    ),
  );
  assert.equal(queuedDetailRes.status, 200);
  const queuedDetail = await queuedDetailRes.json();
  assert.equal(queuedDetail.canApprove, false);
  assert.equal(queuedDetail.canReject, false);
  assert.equal(queuedDetail.unavailableReason, 'not_reviewing');

  // Application belonging to another slot -> 404
  const wrongSlotRes = await app.fetch(
    new Request(
      `http://localhost/api/liff/shop-a/admin/slots/slot-20261220-1700/applications/${sub1.application.id}`,
      { headers: authHeaders(TOKENS.staffA) },
    ),
  );
  assert.equal(wrongSlotRes.status, 404);
  assertSecurityHeaders(wrongSlotRes);

  // Attempting to approve queued application directly -> 409 not_reviewing
  const approveQueuedRes = await app.fetch(
    new Request(
      `http://localhost/api/liff/shop-a/admin/slots/slot-20261220-1500/applications/${sub2.application.id}/approve`,
      { method: 'POST', headers: authHeaders(TOKENS.staffA) },
    ),
  );
  assert.equal(approveQueuedRes.status, 409);
  assertSecurityHeaders(approveQueuedRes);
  assert.equal((await approveQueuedRes.json()).error, 'not_reviewing');

  // Approve reviewing application -> 200 approved
  const approveRes = await app.fetch(
    new Request(
      `http://localhost/api/liff/shop-a/admin/slots/slot-20261220-1500/applications/${sub1.application.id}/approve`,
      { method: 'POST', headers: authHeaders(TOKENS.staffA) },
    ),
  );
  assert.equal(approveRes.status, 200);
  assertSecurityHeaders(approveRes);
  const approveBody = await approveRes.json();
  assert.equal(approveBody.status, 'approved');
  assert.equal(approveBody.slot.status, 'reserved');
  assert.equal(approveBody.application.status, 'approved');
  assert.equal(approveBody.otherApplicationCount, 1);

  // Winner notified + other applicant notified
  assert.equal(pushes.length, 2);
  const winnerPush = pushes.find((p) => p.to === CUSTOMER_1);
  const otherPush = pushes.find((p) => p.to === CUSTOMER_2);
  assert.ok(winnerPush);
  assert.ok(otherPush);
  assert.equal(winnerPush.messages[0].type, 'flex');
  assert.match(winnerPush.messages[0].altText, /確定しました/);
  assert.match(JSON.stringify(winnerPush.messages[0].contents), /確定しました/);
  assert.deepEqual(winnerPush.messages[0].contents.footer.contents[0].action, {
    type: 'uri',
    label: 'またゆるく待つ',
    uri: `https://liff.line.me/${SHOP_A_LIFF_ID}?tab=register&mode=flex`,
  });
  assert.match(otherPush.messages[0].text, /埋まりました/);

  // Winner's waitlist converted
  assert.equal((await store.getWaitlist('shop-a', 'wl-c1')).status, 'converted');

  // Re-approving same application -> 409 already_approved
  const reApproveRes = await app.fetch(
    new Request(
      `http://localhost/api/liff/shop-a/admin/slots/slot-20261220-1500/applications/${sub1.application.id}/approve`,
      { method: 'POST', headers: authHeaders(TOKENS.staffA) },
    ),
  );
  assert.equal(reApproveRes.status, 409);
  assert.equal((await reApproveRes.json()).error, 'already_approved');

  // Approving other application on filled slot -> 409 already_filled
  const filledRes = await app.fetch(
    new Request(
      `http://localhost/api/liff/shop-a/admin/slots/slot-20261220-1500/applications/${sub2.application.id}/approve`,
      { method: 'POST', headers: authHeaders(TOKENS.staffA) },
    ),
  );
  assert.equal(filledRes.status, 409);
  assert.equal((await filledRes.json()).error, 'already_filled');

  // Detail after approval shows already_approved
  const postDetailRes = await app.fetch(
    new Request(
      `http://localhost/api/liff/shop-a/admin/slots/slot-20261220-1500/applications/${sub1.application.id}`,
      { headers: authHeaders(TOKENS.staffA) },
    ),
  );
  assert.equal(postDetailRes.status, 200);
  const postDetail = await postDetailRes.json();
  assert.equal(postDetail.canApprove, false);
  assert.equal(postDetail.unavailableReason, 'already_approved');
});

test('POST reject promotes next queued applicant, then triggers next refill batch when exhausted', async () => {
  const { app, store, pushes, refillTasks, timeoutTasks, submitHelper } = setupHarness();
  await store.createMenu('shop-a', 'menu-cut', { name: 'カット', durationMinutes: 45, active: true });
  await store.createSlot('shop-a', 'slot-20261220-1500', {
    startAt: new Date('2026-12-20T06:00:00Z'),
    durationMinutes: 60,
  });

  // Batch 1 already notified CUSTOMER_1 and CUSTOMER_2; CUSTOMER_3 is still waiting for next batch
  await store.acquireRefillDispatch('shop-a', 'dispatch-batch-1', {
    slotId: 'slot-20261220-1500',
    batchNumber: 1,
    recipients: [
      { userId: CUSTOMER_1, menuId: 'menu-cut', menuName: 'カット' },
      { userId: CUSTOMER_2, menuId: 'menu-cut', menuName: 'カット' },
    ],
  });
  await store.registerWaitlist('shop-a', {
    waitlistId: 'wl-c3',
    targetDate: '2026-12-20',
    userId: CUSTOMER_3,
    menuId: 'menu-cut',
  });

  const sub1 = await submitHelper.submitApplication({
    tenantId: 'shop-a',
    slotId: 'slot-20261220-1500',
    userId: CUSTOMER_1,
    profile: { customerName: '一番手', visitType: 'returning', menuId: 'menu-cut' },
  });
  const sub2 = await submitHelper.submitApplication({
    tenantId: 'shop-a',
    slotId: 'slot-20261220-1500',
    userId: CUSTOMER_2,
    profile: { customerName: '二番手', visitType: 'new', menuId: 'menu-cut' },
  });

  // Reject first applicant -> promotes second applicant, notifies staff, schedules timeout, does NOT push rejected customer
  const reject1Res = await app.fetch(
    new Request(
      `http://localhost/api/liff/shop-a/admin/slots/slot-20261220-1500/applications/${sub1.application.id}/reject`,
      { method: 'POST', headers: authHeaders(TOKENS.staffA) },
    ),
  );
  assert.equal(reject1Res.status, 200);
  assertSecurityHeaders(reject1Res);
  const reject1Body = await reject1Res.json();
  assert.equal(reject1Body.status, 'promoted');
  assert.equal(reject1Body.application.status, 'rejected');
  assert.equal(reject1Body.nextApplication.id, sub2.application.id);
  assert.equal(reject1Body.nextApplication.status, 'reviewing');

  // Timeout scheduled for promoted applicant
  assert.equal(timeoutTasks.length, 1);
  assert.equal(timeoutTasks[0].applicationId, sub2.application.id);

  // Staff notified for promoted applicant, rejected customer NOT pushed
  assert.equal(pushes.some((p) => p.to === CUSTOMER_1), false);
  assert.equal(pushes.some((p) => p.to === STAFF_A), true);

  // Re-rejecting already rejected applicant -> 409 already_decided
  const dupRejectRes = await app.fetch(
    new Request(
      `http://localhost/api/liff/shop-a/admin/slots/slot-20261220-1500/applications/${sub1.application.id}/reject`,
      { method: 'POST', headers: authHeaders(TOKENS.staffA) },
    ),
  );
  assert.equal(dupRejectRes.status, 409);
  assert.equal((await dupRejectRes.json()).error, 'already_decided');

  // Reject second applicant -> exhausted, triggers next refill batch (batchNumber: 2)
  const reject2Res = await app.fetch(
    new Request(
      `http://localhost/api/liff/shop-a/admin/slots/slot-20261220-1500/applications/${sub2.application.id}/reject`,
      { method: 'POST', headers: authHeaders(TOKENS.staffA) },
    ),
  );
  assert.equal(reject2Res.status, 200);
  assertSecurityHeaders(reject2Res);
  const reject2Body = await reject2Res.json();
  assert.equal(reject2Body.status, 'exhausted');
  assert.equal(reject2Body.nextBatchRequested, true);
  assert.equal(refillTasks.length, 1);
  assert.deepEqual(refillTasks[0], {
    tenantId: 'shop-a',
    slotId: 'slot-20261220-1500',
    batchNumber: 2,
  });
});

test('GET/POST/PATCH /admin/menus lists, adds, validates, and toggles menus', async () => {
  const { app } = setupHarness();

  // Initially empty
  const initRes = await app.fetch(
    new Request('http://localhost/api/liff/shop-a/admin/menus', {
      headers: authHeaders(TOKENS.staffA),
    }),
  );
  assert.equal(initRes.status, 200);
  assertSecurityHeaders(initRes);
  assert.deepEqual(await initRes.json(), { menus: [] });

  // Add menu with explicit menuId
  const addRes = await app.fetch(
    new Request('http://localhost/api/liff/shop-a/admin/menus', {
      method: 'POST',
      headers: jsonHeaders(TOKENS.staffA),
      body: JSON.stringify({ name: '  カット  ', durationMinutes: 45, menuId: 'cut' }),
    }),
  );
  assert.equal(addRes.status, 201);
  assertSecurityHeaders(addRes);
  const added = await addRes.json();
  assert.equal(added.status, 'created');
  assert.equal(added.menuId, 'menu-cut');
  assert.deepEqual(added.menu, {
    id: 'menu-cut',
    name: 'カット',
    durationMinutes: 45,
    active: true,
  });

  // Duplicate menuId -> 409
  const dupRes = await app.fetch(
    new Request('http://localhost/api/liff/shop-a/admin/menus', {
      method: 'POST',
      headers: jsonHeaders(TOKENS.staffA),
      body: JSON.stringify({ name: '別カット', durationMinutes: 60, menuId: 'menu-cut' }),
    }),
  );
  assert.equal(dupRes.status, 409);
  assertSecurityHeaders(dupRes);
  assert.equal((await dupRes.json()).error, 'menu_exists');

  // Validation errors -> 400
  for (const payload of [
    { name: '   ', durationMinutes: 45 },
    { name: 'あ'.repeat(41), durationMinutes: 45 },
    { name: 'カット', durationMinutes: 10 },
    { name: 'カット', durationMinutes: 500 },
    { name: 'カット', durationMinutes: 45.5 },
    { name: 'カット', durationMinutes: 45, menuId: '../bad' },
  ]) {
    const badRes = await app.fetch(
      new Request('http://localhost/api/liff/shop-a/admin/menus', {
        method: 'POST',
        headers: jsonHeaders(TOKENS.staffA),
        body: JSON.stringify(payload),
      }),
    );
    assert.equal(badRes.status, 400);
    assertSecurityHeaders(badRes);
  }

  // PATCH pause menu (active: false)
  const pauseRes = await app.fetch(
    new Request('http://localhost/api/liff/shop-a/admin/menus/menu-cut', {
      method: 'PATCH',
      headers: jsonHeaders(TOKENS.staffA),
      body: JSON.stringify({ active: false }),
    }),
  );
  assert.equal(pauseRes.status, 200);
  assertSecurityHeaders(pauseRes);
  assert.deepEqual(await pauseRes.json(), {
    status: 'updated',
    menuId: 'menu-cut',
    menu: { id: 'menu-cut', name: 'カット', durationMinutes: 45, active: false },
  });

  // PATCH resume menu (active: true)
  const resumeRes = await app.fetch(
    new Request('http://localhost/api/liff/shop-a/admin/menus/menu-cut', {
      method: 'PATCH',
      headers: jsonHeaders(TOKENS.staffA),
      body: JSON.stringify({ active: true }),
    }),
  );
  assert.equal(resumeRes.status, 200);
  assert.equal((await resumeRes.json()).menu.active, true);

  // PATCH missing menu -> 404
  const missingRes = await app.fetch(
    new Request('http://localhost/api/liff/shop-a/admin/menus/menu-missing', {
      method: 'PATCH',
      headers: jsonHeaders(TOKENS.staffA),
      body: JSON.stringify({ active: false }),
    }),
  );
  assert.equal(missingRes.status, 404);
  assertSecurityHeaders(missingRes);

  // PATCH invalid active type -> 400
  const invalidPatchRes = await app.fetch(
    new Request('http://localhost/api/liff/shop-a/admin/menus/menu-cut', {
      method: 'PATCH',
      headers: jsonHeaders(TOKENS.staffA),
      body: JSON.stringify({ active: 'false' }),
    }),
  );
  assert.equal(invalidPatchRes.status, 400);
  assertSecurityHeaders(invalidPatchRes);

  // GET menus reflects updates
  const listRes = await app.fetch(
    new Request('http://localhost/api/liff/shop-a/admin/menus', {
      headers: authHeaders(TOKENS.staffA),
    }),
  );
  assert.equal(listRes.status, 200);
  const listBody = await listRes.json();
  assert.equal(listBody.menus.length, 1);
  assert.equal(listBody.menus[0].id, 'menu-cut');
  assert.equal(listBody.menus[0].active, true);
});

test('POST and PATCH /admin/menus support optional priceYen create, update, clear, and return 400 for invalid prices', async () => {
  const { app } = setupHarness();

  // POST with priceYen = 8800
  const createPricedRes = await app.fetch(
    new Request('http://localhost/api/liff/shop-a/admin/menus', {
      method: 'POST',
      headers: jsonHeaders(TOKENS.staffA),
      body: JSON.stringify({ name: 'カット＋カラー', durationMinutes: 90, menuId: 'cut-color', priceYen: 8800 }),
    }),
  );
  assert.equal(createPricedRes.status, 201);
  assertSecurityHeaders(createPricedRes);
  const createdPriced = await createPricedRes.json();
  assert.deepEqual(createdPriced.menu, {
    id: 'menu-cut-color',
    name: 'カット＋カラー',
    durationMinutes: 90,
    active: true,
    priceYen: 8800,
  });

  // POST with priceYen = 0 and priceYen = null
  const createZeroRes = await app.fetch(
    new Request('http://localhost/api/liff/shop-a/admin/menus', {
      method: 'POST',
      headers: jsonHeaders(TOKENS.staffA),
      body: JSON.stringify({ name: '相談', durationMinutes: 30, menuId: 'zero', priceYen: 0 }),
    }),
  );
  assert.equal(createZeroRes.status, 201);
  assert.equal((await createZeroRes.json()).menu.priceYen, 0);

  const createNullRes = await app.fetch(
    new Request('http://localhost/api/liff/shop-a/admin/menus', {
      method: 'POST',
      headers: jsonHeaders(TOKENS.staffA),
      body: JSON.stringify({ name: 'トリートメント', durationMinutes: 45, menuId: 'treat', priceYen: null }),
    }),
  );
  assert.equal(createNullRes.status, 201);
  assert.equal('priceYen' in (await createNullRes.json()).menu, false);

  // POST invalid priceYen -> 400
  for (const badPrice of [-1, 100.5, 1_000_001, '8800', true, {}]) {
    const res = await app.fetch(
      new Request('http://localhost/api/liff/shop-a/admin/menus', {
        method: 'POST',
        headers: jsonHeaders(TOKENS.staffA),
        body: JSON.stringify({ name: '不正単価', durationMinutes: 30, priceYen: badPrice }),
      }),
    );
    assert.equal(res.status, 400, `Expected 400 for POST priceYen=${JSON.stringify(badPrice)}`);
    assertSecurityHeaders(res);
    assert.equal((await res.json()).error, 'invalid_price');
  }

  // PATCH update priceYen only
  const updatePriceRes = await app.fetch(
    new Request('http://localhost/api/liff/shop-a/admin/menus/menu-cut-color', {
      method: 'PATCH',
      headers: jsonHeaders(TOKENS.staffA),
      body: JSON.stringify({ priceYen: 11000 }),
    }),
  );
  assert.equal(updatePriceRes.status, 200);
  assertSecurityHeaders(updatePriceRes);
  assert.deepEqual((await updatePriceRes.json()).menu, {
    id: 'menu-cut-color',
    name: 'カット＋カラー',
    durationMinutes: 90,
    active: true,
    priceYen: 11000,
  });

  // PATCH active only preserves existing priceYen
  const pauseRes = await app.fetch(
    new Request('http://localhost/api/liff/shop-a/admin/menus/menu-cut-color', {
      method: 'PATCH',
      headers: jsonHeaders(TOKENS.staffA),
      body: JSON.stringify({ active: false }),
    }),
  );
  assert.equal(pauseRes.status, 200);
  assert.deepEqual((await pauseRes.json()).menu, {
    id: 'menu-cut-color',
    name: 'カット＋カラー',
    durationMinutes: 90,
    active: false,
    priceYen: 11000,
  });

  // PATCH clear priceYen with null
  const clearPriceRes = await app.fetch(
    new Request('http://localhost/api/liff/shop-a/admin/menus/menu-cut-color', {
      method: 'PATCH',
      headers: jsonHeaders(TOKENS.staffA),
      body: JSON.stringify({ priceYen: null }),
    }),
  );
  assert.equal(clearPriceRes.status, 200);
  const clearedBody = await clearPriceRes.json();
  assert.equal('priceYen' in clearedBody.menu, false);
  assert.equal(clearedBody.menu.active, false);

  // PATCH empty payload -> 400
  const emptyPatchRes = await app.fetch(
    new Request('http://localhost/api/liff/shop-a/admin/menus/menu-cut-color', {
      method: 'PATCH',
      headers: jsonHeaders(TOKENS.staffA),
      body: JSON.stringify({}),
    }),
  );
  assert.equal(emptyPatchRes.status, 400);

  // PATCH invalid priceYen -> 400
  for (const badPrice of [-10, 500.25, 1_000_001, '5000', false]) {
    const res = await app.fetch(
      new Request('http://localhost/api/liff/shop-a/admin/menus/menu-cut-color', {
        method: 'PATCH',
        headers: jsonHeaders(TOKENS.staffA),
        body: JSON.stringify({ priceYen: badPrice }),
      }),
    );
    assert.equal(res.status, 400, `Expected 400 for PATCH priceYen=${JSON.stringify(badPrice)}`);
    assertSecurityHeaders(res);
    assert.equal((await res.json()).error, 'invalid_price');
  }

  // GET /admin/menus persists priceYen changes
  const listRes = await app.fetch(
    new Request('http://localhost/api/liff/shop-a/admin/menus', {
      headers: authHeaders(TOKENS.staffA),
    }),
  );
  assert.equal(listRes.status, 200);
  const menus = (await listRes.json()).menus;
  assert.equal(menus.find((m) => m.id === 'menu-zero').priceYen, 0);
  assert.equal('priceYen' in menus.find((m) => m.id === 'menu-cut-color'), false);
});

test('strict tenant isolation prevents accessing another tenant slots, applications, or menus', async () => {
  const { app, store, submitHelper } = setupHarness();

  // Seed shop-b resources only
  await store.createMenu('shop-b', 'menu-b-only', { name: 'B店限定メニュー', durationMinutes: 60, active: true });
  await store.createSlot('shop-b', 'slot-b-only', {
    startAt: new Date('2026-12-20T06:00:00Z'),
    durationMinutes: 60,
  });
  const subB = await submitHelper.submitApplication({
    tenantId: 'shop-b',
    slotId: 'slot-b-only',
    userId: CUSTOMER_1,
    profile: { customerName: 'B店顧客', visitType: 'new', menuId: 'menu-b-only' },
  });
  assert.equal(subB.status, 'submitted');

  // shop-a staff querying shop-a summary sees 0 slots
  const summaryA = await app.fetch(
    new Request('http://localhost/api/liff/shop-a/admin/summary?date=2026-12-20', {
      headers: authHeaders(TOKENS.staffA),
    }),
  );
  assert.equal(summaryA.status, 200);
  assert.equal((await summaryA.json()).slots.length, 0);

  // shop-a staff cannot view, block, cancel, approve, reject, or patch shop-b IDs via shop-a path -> 404
  const crossIdChecks = [
    new Request('http://localhost/api/liff/shop-a/admin/slots/slot-b-only/block', {
      method: 'POST',
      headers: jsonHeaders(TOKENS.staffA),
      body: JSON.stringify({ blocked: true }),
    }),
    new Request('http://localhost/api/liff/shop-a/admin/slots/slot-b-only/cancel', {
      method: 'POST',
      headers: authHeaders(TOKENS.staffA),
    }),
    new Request(
      `http://localhost/api/liff/shop-a/admin/slots/slot-b-only/applications/${subB.application.id}`,
      { headers: authHeaders(TOKENS.staffA) },
    ),
    new Request(
      `http://localhost/api/liff/shop-a/admin/slots/slot-b-only/applications/${subB.application.id}/approve`,
      { method: 'POST', headers: authHeaders(TOKENS.staffA) },
    ),
    new Request(
      `http://localhost/api/liff/shop-a/admin/slots/slot-b-only/applications/${subB.application.id}/reject`,
      { method: 'POST', headers: authHeaders(TOKENS.staffA) },
    ),
    new Request('http://localhost/api/liff/shop-a/admin/menus/menu-b-only', {
      method: 'PATCH',
      headers: jsonHeaders(TOKENS.staffA),
      body: JSON.stringify({ active: false }),
    }),
    new Request('http://localhost/api/liff/shop-a/admin/recoveries/slot-b-only', {
      method: 'PATCH',
      headers: jsonHeaders(TOKENS.staffA),
      body: JSON.stringify({ amountYen: 5000 }),
    }),
  ];
  for (const req of crossIdChecks) {
    const res = await app.fetch(req);
    assert.equal(res.status, 404);
    assertSecurityHeaders(res);
  }

  // shop-a staff cannot access shop-b path directly -> 403
  const directB = await app.fetch(
    new Request('http://localhost/api/liff/shop-b/admin/menus', {
      headers: authHeaders(TOKENS.staffA),
    }),
  );
  assert.equal(directB.status, 403);
  assertSecurityHeaders(directB);

  // Verify shop-b data remains untouched
  assert.equal((await store.getSlot('shop-b', 'slot-b-only')).status, 'open');
  assert.equal((await store.getApplication('shop-b', subB.application.id)).status, 'reviewing');
  assert.equal((await store.getMenu('shop-b', 'menu-b-only')).active, true);
});

test('error logs never include customer names, free-text menus, userIds, or ID tokens', async () => {
  const secretName = '極秘氏名テスト花子';
  const secretFreeText = '極秘希望施術メモ_SECRET_999';

  const baseStore = createInMemoryFirestoreAdapter(() => new Date(BASE_NOW.getTime()));
  await baseStore.createSlot('shop-a', 'slot-20261220-1600', {
    startAt: new Date('2026-12-20T07:00:00Z'),
    durationMinutes: 60,
  });

  // Submit application with sensitive customerName and freeTextMenu (no menus configured -> freeTextMenu allowed)
  const submitHelper = createApplicationFlow({
    getStore: () => baseStore,
    pushMessage: async () => {},
    now: () => new Date(BASE_NOW.getTime()),
    env: createEnv(),
    logError: () => {},
  });
  const sub = await submitHelper.submitApplication({
    tenantId: 'shop-a',
    slotId: 'slot-20261220-1600',
    userId: CUSTOMER_1,
    profile: {
      customerName: secretName,
      visitType: 'new',
      freeTextMenu: secretFreeText,
    },
  });
  assert.equal(sub.status, 'submitted');

  // Wrap store to throw an error whose message contains sensitive values on listMenus
  const leakyStore = Object.assign(Object.create(baseStore), {
    async listMenus() {
      throw new Error(
        `Firestore failed for ${secretName} / ${secretFreeText} / ${CUSTOMER_1} / ${STAFF_A} / ${TOKENS.staffA}`,
      );
    },
  });

  let pushAttempt = 0;
  const { app, errorLogs } = setupHarness({
    store: leakyStore,
    pushMessage: async () => {
      pushAttempt++;
      if (pushAttempt === 1) {
        throw new Error(`LINE push failed for ${secretName} ${secretFreeText} ${CUSTOMER_1} ${TOKENS.staffA}`);
      }
      throw new LineMessagingError('http', 500);
    },
    enqueueRefill: async () => {
      throw new Error(`Tasks failed for ${secretName} ${CUSTOMER_1} ${STAFF_A} ${TOKENS.staffA}`);
    },
  });

  // 1. Trigger unhandled store error -> 500
  const errRes = await app.fetch(
    new Request('http://localhost/api/liff/shop-a/admin/menus', {
      headers: authHeaders(TOKENS.staffA),
    }),
  );
  assert.equal(errRes.status, 500);
  assertSecurityHeaders(errRes);

  // 2. Trigger enqueue failure -> 503
  const enqueueErrRes = await app.fetch(
    new Request('http://localhost/api/liff/shop-a/admin/slots', {
      method: 'POST',
      headers: jsonHeaders(TOKENS.staffA),
      body: JSON.stringify({ date: '2026-12-20', time: '18:00', durationMinutes: 60 }),
    }),
  );
  assert.equal(enqueueErrRes.status, 503);
  assertSecurityHeaders(enqueueErrRes);

  // 3. Trigger push failure on cancel slot applicant notification
  const cancelRes = await app.fetch(
    new Request('http://localhost/api/liff/shop-a/admin/slots/slot-20261220-1600/cancel', {
      method: 'POST',
      headers: authHeaders(TOKENS.staffA),
    }),
  );
  assert.equal(cancelRes.status, 200);
  assertSecurityHeaders(cancelRes);
  assert.equal((await cancelRes.json()).notifiedApplicants.failed, 1);

  // Confirm logs were actually produced
  assert.ok(errorLogs.length >= 3, `Expected at least 3 error logs, got ${errorLogs.length}`);

  const combinedLogs = errorLogs.join('\n');
  for (const sensitive of [secretName, secretFreeText, CUSTOMER_1, STAFF_A, TOKENS.staffA]) {
    assert.equal(
      combinedLogs.includes(sensitive),
      false,
      `Error logs must not contain sensitive value: ${sensitive}`,
    );
  }
});

test('GET /admin/report and GET /admin/recoveries return JST default month, 6-month trend, zero-count month, and exclude PII', async () => {
  // 2026-12-31T16:00:00Z is 2027-01-01 01:00 JST!
  const { app, store, submitHelper, setNow } = setupHarness({
    now: new Date('2026-11-15T01:00:00Z'), // 2026-11-15 10:00 JST
  });

  const secretCustomer1 = '極秘レポート太郎';
  const secretCustomer2 = '極秘レポート花子';

  await store.createMenu('shop-a', 'menu-cut', {
    name: 'カット',
    durationMinutes: 60,
    active: true,
    priceYen: 6600,
  });
  await store.createMenu('shop-a', 'menu-color', {
    name: 'カラー',
    durationMinutes: 90,
    active: true,
  });

  // November 2026: 1 posted slot, 1 approved recovery (priced 6600, returning)
  await store.createSlot('shop-a', 'slot-20261115-1500', {
    startAt: new Date('2026-11-15T06:00:00Z'), // 15:00 JST
    durationMinutes: 60,
  });
  const novSub = await submitHelper.submitApplication({
    tenantId: 'shop-a',
    slotId: 'slot-20261115-1500',
    userId: CUSTOMER_1,
    profile: { customerName: secretCustomer1, visitType: 'returning', menuId: 'menu-cut' },
  });
  assert.equal(novSub.status, 'submitted');
  const novApprove = await app.fetch(
    new Request(
      `http://localhost/api/liff/shop-a/admin/slots/slot-20261115-1500/applications/${novSub.application.id}/approve`,
      { method: 'POST', headers: authHeaders(TOKENS.staffA) },
    ),
  );
  assert.equal(novApprove.status, 200);

  // December 2026: 3 posted slots, 2 approved recoveries (1 priced 6600 returning, 1 unpriced new), 1 waitlist added
  setNow(new Date('2026-12-10T01:00:00Z')); // 2026-12-10 10:00 JST
  await store.registerWaitlist('shop-a', {
    waitlistId: 'wl-dec-1',
    targetDate: '2026-12-12',
    userId: CUSTOMER_3,
    menuId: 'menu-cut',
  });
  await store.createSlot('shop-a', 'slot-20261210-1400', {
    startAt: new Date('2026-12-10T05:00:00Z'),
    durationMinutes: 60,
  });
  await store.createSlot('shop-a', 'slot-20261210-1600', {
    startAt: new Date('2026-12-10T07:00:00Z'),
    durationMinutes: 90,
  });
  await store.createSlot('shop-a', 'slot-20261210-1800', {
    startAt: new Date('2026-12-10T09:00:00Z'),
    durationMinutes: 60,
  });

  const decSub1 = await submitHelper.submitApplication({
    tenantId: 'shop-a',
    slotId: 'slot-20261210-1400',
    userId: CUSTOMER_1,
    profile: { customerName: secretCustomer1, visitType: 'returning', menuId: 'menu-cut' },
  });
  const decSub2 = await submitHelper.submitApplication({
    tenantId: 'shop-a',
    slotId: 'slot-20261210-1600',
    userId: CUSTOMER_2,
    profile: { customerName: secretCustomer2, visitType: 'new', menuId: 'menu-color' },
  });
  assert.equal(decSub1.status, 'submitted');
  assert.equal(decSub2.status, 'submitted');

  assert.equal(
    (await app.fetch(
      new Request(
        `http://localhost/api/liff/shop-a/admin/slots/slot-20261210-1400/applications/${decSub1.application.id}/approve`,
        { method: 'POST', headers: authHeaders(TOKENS.staffA) },
      ),
    )).status,
    200,
  );
  assert.equal(
    (await app.fetch(
      new Request(
        `http://localhost/api/liff/shop-a/admin/slots/slot-20261210-1600/applications/${decSub2.application.id}/approve`,
        { method: 'POST', headers: authHeaders(TOKENS.staffA) },
      ),
    )).status,
    200,
  );

  // Advance clock to 2026-12-31T16:00:00Z = 2027-01-01 01:00 JST (0-count month!)
  setNow(new Date('2026-12-31T16:00:00Z'));

  // 1. Default month (omitted) -> JST 2027-01 (zero-count month) + 6-month trend 2026-08..2027-01
  const defaultReportRes = await app.fetch(
    new Request('http://localhost/api/liff/shop-a/admin/report', {
      headers: authHeaders(TOKENS.staffA),
    }),
  );
  assert.equal(defaultReportRes.status, 200);
  assertSecurityHeaders(defaultReportRes);
  const defaultReportRaw = await defaultReportRes.text();
  for (const pii of [secretCustomer1, secretCustomer2, CUSTOMER_1, CUSTOMER_2, CUSTOMER_3]) {
    assert.equal(defaultReportRaw.includes(pii), false, `Report response must not leak ${pii}`);
  }
  const defaultReportBody = JSON.parse(defaultReportRaw);
  assert.equal(defaultReportBody.month, '2027-01');
  assert.equal(defaultReportBody.currentMonth, '2027-01');
  assert.deepEqual(defaultReportBody.report, {
    month: '2027-01',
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
  assert.equal(defaultReportBody.history.length, 6);
  assert.deepEqual(
    defaultReportBody.history.map((h) => h.month),
    ['2026-08', '2026-09', '2026-10', '2026-11', '2026-12', '2027-01'],
  );
  assert.equal(defaultReportBody.history[0].filled, 0);
  assert.equal(defaultReportBody.history[0].fillRate, null);
  assert.equal(defaultReportBody.history[3].filled, 1);
  assert.equal(defaultReportBody.history[3].amountTotalYen, 6600);
  assert.equal(defaultReportBody.history[4].filled, 2);
  assert.equal(defaultReportBody.history[4].amountTotalYen, 6600);
  assert.equal(defaultReportBody.history[4].unpricedCount, 1);
  assert.deepEqual(defaultReportBody.settings, { monthlyPushEnabled: true });

  // 2. Specified month (2026-12) matches getMonthlyReport exactly
  const decReportRes = await app.fetch(
    new Request('http://localhost/api/liff/shop-a/admin/report?month=2026-12', {
      headers: authHeaders(TOKENS.staffA),
    }),
  );
  assert.equal(decReportRes.status, 200);
  assertSecurityHeaders(decReportRes);
  const decReportBody = await decReportRes.json();
  assert.equal(decReportBody.month, '2026-12');
  assert.deepEqual(decReportBody.report, await store.getMonthlyReport('shop-a', '2026-12'));
  assert.equal(decReportBody.report.slotsPosted, 3);
  assert.equal(decReportBody.report.applications, 2);
  assert.equal(decReportBody.report.filled, 2);
  assert.equal(decReportBody.report.fillRate, 2 / 3);
  assert.equal(decReportBody.report.amountTotalYen, 6600);
  assert.equal(decReportBody.report.unpricedCount, 1);
  assert.equal(decReportBody.report.newCount, 1);
  assert.equal(decReportBody.report.returningCount, 1);
  assert.equal(decReportBody.report.waitlistAdded, 1);

  // 3. GET /admin/recoveries?month=2026-12 returns both recoveries with zero PII
  const decRecRes = await app.fetch(
    new Request('http://localhost/api/liff/shop-a/admin/recoveries?month=2026-12', {
      headers: authHeaders(TOKENS.staffA),
    }),
  );
  assert.equal(decRecRes.status, 200);
  assertSecurityHeaders(decRecRes);
  const decRecRaw = await decRecRes.text();
  for (const pii of [secretCustomer1, secretCustomer2, CUSTOMER_1, CUSTOMER_2, CUSTOMER_3]) {
    assert.equal(decRecRaw.includes(pii), false, `Recoveries response must not leak ${pii}`);
  }
  const decRecBody = JSON.parse(decRecRaw);
  assert.equal(decRecBody.month, '2026-12');
  assert.equal(decRecBody.recoveries.length, 2);
  assert.equal(decRecBody.recoveries[0].slotId, 'slot-20261210-1400');
  assert.equal(decRecBody.recoveries[0].menuLabel, 'カット');
  assert.equal(decRecBody.recoveries[0].visitType, 'returning');
  assert.equal(decRecBody.recoveries[0].visitTypeLabel, '再来');
  assert.equal(decRecBody.recoveries[0].amountYen, 6600);
  assert.equal(decRecBody.recoveries[0].amountSource, 'menu');
  assert.equal('customerName' in decRecBody.recoveries[0], false);
  assert.equal('userId' in decRecBody.recoveries[0], false);
  assert.equal(decRecBody.recoveries[1].slotId, 'slot-20261210-1600');
  assert.equal(decRecBody.recoveries[1].menuLabel, 'カラー');
  assert.equal(decRecBody.recoveries[1].visitType, 'new');
  assert.equal(decRecBody.recoveries[1].amountYen, null);
  assert.equal(decRecBody.recoveries[1].amountSource, null);

  // 4. Default month recoveries (2027-01 -> empty list)
  const emptyRecRes = await app.fetch(
    new Request('http://localhost/api/liff/shop-a/admin/recoveries', {
      headers: authHeaders(TOKENS.staffA),
    }),
  );
  assert.equal(emptyRecRes.status, 200);
  assertSecurityHeaders(emptyRecRes);
  assert.deepEqual(await emptyRecRes.json(), { month: '2027-01', recoveries: [] });

  // 5. Invalid month formats -> 400 on both /report and /recoveries
  for (const badMonth of ['', '2026-00', '2026-13', '2026/12', '2026-12-01', 'invalid']) {
    for (const endpoint of ['report', 'recoveries']) {
      const badRes = await app.fetch(
        new Request(`http://localhost/api/liff/shop-a/admin/${endpoint}?month=${encodeURIComponent(badMonth)}`, {
          headers: authHeaders(TOKENS.staffA),
        }),
      );
      assert.equal(badRes.status, 400, `Expected 400 for /${endpoint}?month=${badMonth}`);
      assertSecurityHeaders(badRes);
      assert.equal((await badRes.json()).error, 'invalid_month');
    }
  }
  const underflowRes = await app.fetch(
    new Request('http://localhost/api/liff/shop-a/admin/report?month=0000-01', {
      headers: authHeaders(TOKENS.staffA),
    }),
  );
  assert.equal(underflowRes.status, 400);
  assertSecurityHeaders(underflowRes);
  assert.equal((await underflowRes.json()).error, 'invalid_month');
});

test('PATCH /admin/recoveries/:slotId validates amounts, updates past/current months, clears to null, and returns 404 when missing', async () => {
  const { app, store, submitHelper, setNow } = setupHarness({
    now: new Date('2026-11-10T01:00:00Z'),
  });

  await store.createSlot('shop-a', 'slot-20261110-1500', {
    startAt: new Date('2026-11-10T06:00:00Z'),
    durationMinutes: 60,
  });
  const novSub = await submitHelper.submitApplication({
    tenantId: 'shop-a',
    slotId: 'slot-20261110-1500',
    userId: CUSTOMER_1,
    profile: { customerName: '過去月テスト', visitType: 'new', freeTextMenu: 'カット＋ヘッドスパ' },
  });
  assert.equal(novSub.status, 'submitted');
  assert.equal(
    (await app.fetch(
      new Request(
        `http://localhost/api/liff/shop-a/admin/slots/slot-20261110-1500/applications/${novSub.application.id}/approve`,
        { method: 'POST', headers: authHeaders(TOKENS.staffA) },
      ),
    )).status,
    200,
  );

  // Move to December 2026 and edit November recovery
  setNow(new Date('2026-12-20T01:00:00Z'));

  // Enter amount on previously unpriced past-month recovery
  const setRes = await app.fetch(
    new Request('http://localhost/api/liff/shop-a/admin/recoveries/slot-20261110-1500', {
      method: 'PATCH',
      headers: jsonHeaders(TOKENS.staffA),
      body: JSON.stringify({ amountYen: 9500 }),
    }),
  );
  assert.equal(setRes.status, 200);
  assertSecurityHeaders(setRes);
  const setRaw = await setRes.text();
  assert.equal(setRaw.includes('過去月テスト'), false);
  assert.equal(setRaw.includes(CUSTOMER_1), false);
  const setBody = JSON.parse(setRaw);
  assert.equal(setBody.status, 'updated');
  assert.equal(setBody.slotId, 'slot-20261110-1500');
  assert.equal(setBody.recovery.amountYen, 9500);
  assert.equal(setBody.recovery.amountSource, 'manual');

  // Verify immediately reflected in both November report and December 6-month trend
  const novReport = await (await app.fetch(
    new Request('http://localhost/api/liff/shop-a/admin/report?month=2026-11', {
      headers: authHeaders(TOKENS.staffA),
    }),
  )).json();
  assert.equal(novReport.report.amountTotalYen, 9500);
  assert.equal(novReport.report.unpricedCount, 0);

  const decReport = await (await app.fetch(
    new Request('http://localhost/api/liff/shop-a/admin/report?month=2026-12', {
      headers: authHeaders(TOKENS.staffA),
    }),
  )).json();
  const novTrend = decReport.history.find((h) => h.month === '2026-11');
  assert.equal(novTrend.amountTotalYen, 9500);
  assert.equal(novTrend.unpricedCount, 0);

  // Boundary values: 0 and 1,000,000 -> 200
  for (const boundary of [0, 1_000_000]) {
    const boundaryRes = await app.fetch(
      new Request('http://localhost/api/liff/shop-a/admin/recoveries/slot-20261110-1500', {
        method: 'PATCH',
        headers: jsonHeaders(TOKENS.staffA),
        body: JSON.stringify({ amountYen: boundary }),
      }),
    );
    assert.equal(boundaryRes.status, 200);
    assertSecurityHeaders(boundaryRes);
    assert.equal((await boundaryRes.json()).recovery.amountYen, boundary);
  }

  // Clear amount with null -> 200 and unpricedCount increases back to 1
  const clearRes = await app.fetch(
    new Request('http://localhost/api/liff/shop-a/admin/recoveries/slot-20261110-1500', {
      method: 'PATCH',
      headers: jsonHeaders(TOKENS.staffA),
      body: JSON.stringify({ amountYen: null }),
    }),
  );
  assert.equal(clearRes.status, 200);
  assertSecurityHeaders(clearRes);
  const clearBody = await clearRes.json();
  assert.equal(clearBody.recovery.amountYen, null);
  assert.equal(clearBody.recovery.amountSource, null);

  const afterClearReport = await (await app.fetch(
    new Request('http://localhost/api/liff/shop-a/admin/report?month=2026-11', {
      headers: authHeaders(TOKENS.staffA),
    }),
  )).json();
  assert.equal(afterClearReport.report.amountTotalYen, 0);
  assert.equal(afterClearReport.report.unpricedCount, 1);

  // Invalid amounts -> 400
  for (const payload of [
    {},
    { amountYen: -1 },
    { amountYen: 100.5 },
    { amountYen: 1_000_001 },
    { amountYen: '8800' },
    { amountYen: true },
    { amountYen: {} },
    { amountYen: [] },
  ]) {
    const badRes = await app.fetch(
      new Request('http://localhost/api/liff/shop-a/admin/recoveries/slot-20261110-1500', {
        method: 'PATCH',
        headers: jsonHeaders(TOKENS.staffA),
        body: JSON.stringify(payload),
      }),
    );
    assert.equal(badRes.status, 400, `Expected 400 for payload=${JSON.stringify(payload)}`);
    assertSecurityHeaders(badRes);
    assert.equal((await badRes.json()).error, 'invalid_amount');
  }

  // Invalid JSON -> 400
  const badJsonRes = await app.fetch(
    new Request('http://localhost/api/liff/shop-a/admin/recoveries/slot-20261110-1500', {
      method: 'PATCH',
      headers: jsonHeaders(TOKENS.staffA),
      body: '{invalid',
    }),
  );
  assert.equal(badJsonRes.status, 400);
  assertSecurityHeaders(badJsonRes);
  assert.equal((await badJsonRes.json()).error, 'invalid_json');

  // Missing slotId -> 404
  const missingRes = await app.fetch(
    new Request('http://localhost/api/liff/shop-a/admin/recoveries/slot-nonexistent', {
      method: 'PATCH',
      headers: jsonHeaders(TOKENS.staffA),
      body: JSON.stringify({ amountYen: 5000 }),
    }),
  );
  assert.equal(missingRes.status, 404);
  assertSecurityHeaders(missingRes);
  assert.equal((await missingRes.json()).error, 'not_found');
});

test('PUT /admin/report-settings persists monthlyPushEnabled toggle and rejects non-boolean values with 400', async () => {
  const { app } = setupHarness();

  // Default is true
  const initialRes = await app.fetch(
    new Request('http://localhost/api/liff/shop-a/admin/report', {
      headers: authHeaders(TOKENS.staffA),
    }),
  );
  assert.equal(initialRes.status, 200);
  assert.equal((await initialRes.json()).settings.monthlyPushEnabled, true);

  // Turn OFF -> 200 and persisted
  const offRes = await app.fetch(
    new Request('http://localhost/api/liff/shop-a/admin/report-settings', {
      method: 'PUT',
      headers: jsonHeaders(TOKENS.staffA),
      body: JSON.stringify({ monthlyPushEnabled: false }),
    }),
  );
  assert.equal(offRes.status, 200);
  assertSecurityHeaders(offRes);
  const offBody = await offRes.json();
  assert.equal(offBody.status, 'updated');
  assert.equal(offBody.settings.monthlyPushEnabled, false);
  assert.equal(typeof offBody.settings.updatedAt, 'string');

  const afterOffReport = await (await app.fetch(
    new Request('http://localhost/api/liff/shop-a/admin/report', {
      headers: authHeaders(TOKENS.staffA),
    }),
  )).json();
  assert.equal(afterOffReport.settings.monthlyPushEnabled, false);

  // Turn back ON -> 200 and persisted
  const onRes = await app.fetch(
    new Request('http://localhost/api/liff/shop-a/admin/report-settings', {
      method: 'PUT',
      headers: jsonHeaders(TOKENS.staffA),
      body: JSON.stringify({ monthlyPushEnabled: true }),
    }),
  );
  assert.equal(onRes.status, 200);
  assert.equal((await onRes.json()).settings.monthlyPushEnabled, true);

  const afterOnReport = await (await app.fetch(
    new Request('http://localhost/api/liff/shop-a/admin/report', {
      headers: authHeaders(TOKENS.staffA),
    }),
  )).json();
  assert.equal(afterOnReport.settings.monthlyPushEnabled, true);

  // Non-boolean values -> 400
  for (const payload of [
    {},
    { monthlyPushEnabled: 'false' },
    { monthlyPushEnabled: 0 },
    { monthlyPushEnabled: 1 },
    { monthlyPushEnabled: null },
  ]) {
    const badRes = await app.fetch(
      new Request('http://localhost/api/liff/shop-a/admin/report-settings', {
        method: 'PUT',
        headers: jsonHeaders(TOKENS.staffA),
        body: JSON.stringify(payload),
      }),
    );
    assert.equal(badRes.status, 400, `Expected 400 for payload=${JSON.stringify(payload)}`);
    assertSecurityHeaders(badRes);
    assert.equal((await badRes.json()).error, 'invalid_request');
  }

  // Invalid JSON -> 400
  const badJsonRes = await app.fetch(
    new Request('http://localhost/api/liff/shop-a/admin/report-settings', {
      method: 'PUT',
      headers: jsonHeaders(TOKENS.staffA),
      body: 'not-json',
    }),
  );
  assert.equal(badJsonRes.status, 400);
  assertSecurityHeaders(badJsonRes);
  assert.equal((await badJsonRes.json()).error, 'invalid_json');
});

test('reject API (Round 19): returns 503 on initial and post-marker-clear resume enqueue failure, then 200 on recovery and settles paused Batch 1 via 409', async () => {
  let clock = new Date('2026-03-07T00:00:00Z'); // Sat 09:00 JST
  const now = () => clock;
  const store = createInMemoryFirestoreAdapter(now);
  const tenantId = 'shop-a';
  const slotId = 'slot-r19-reject';
  const queue = 'fixture';

  await store.createMenu(tenantId, 'cut', { name: 'カット', durationMinutes: 60, active: true });
  await store.createSlot(tenantId, slotId, {
    startAt: new Date('2026-03-07T02:00:00Z'), // 11:00 JST (holiday_morning)
    durationMinutes: 60,
    status: 'open',
    createdAt: clock,
  });
  await store.upsertWaitlistProfile(tenantId, 'u-r19-b1', { customerName: 'B1客', visitType: 'new', menuId: 'cut' });
  await store.saveFlexWaitlist(tenantId, 'u-r19-b1', ['holiday_morning'], new Date(clock.getTime() + 1));
  await store.upsertWaitlistProfile(tenantId, 'u-r19-b2', { customerName: 'B2客', visitType: 'new', menuId: 'cut' });
  await store.saveFlexWaitlist(tenantId, 'u-r19-b2', ['holiday_morning'], new Date(clock.getTime() + 2));

  const gateB1 = Promise.withResolvers();
  const resumeB1 = Promise.withResolvers();
  const seenKeys = new Map();
  const httpCalls = [];
  const lineClient = createLineMessagingClient({
    env: { LINE_TENANT_ACCESS_TOKEN_SHOP_A: 'token-fixture' },
    fetch: async (_url, init) => {
      const body = JSON.parse(String(init.body));
      const retryKey = init.headers['X-Line-Retry-Key'];
      httpCalls.push({ to: body.to, retryKey });
      if (body.to === 'u-r19-b1' && !seenKeys.has(retryKey)) {
        gateB1.resolve();
        await resumeB1.promise;
      }
      if (seenKeys.has(retryKey)) {
        return new Response(JSON.stringify({ message: 'Conflict' }), {
          status: 409,
          headers: { 'X-Line-Accepted-Request-Id': seenKeys.get(retryKey) },
        });
      }
      seenKeys.set(retryKey, `req-${seenKeys.size + 1}`);
      return new Response('{}', { status: 200 });
    },
  });

  const enqueuedNotify = [];
  let failResumeEnqueue = false;
  const enqueueRefill = async (task) => {
    if (failResumeEnqueue && task.resumeTriggerId !== undefined) {
      throw new Error('transient Cloud Tasks enqueue failure');
    }
    enqueuedNotify.push(task);
  };

  const notify = createWaitlistRefill({
    getStore: () => store,
    resolveApplyUri: (t, s) => `https://liff.line.me/123456-abcdef/apply?tenantId=${t}&slotId=${s}`,
    now,
    limit: 1,
    logError: () => {},
    push: lineClient.pushMessage,
  });
  const notifyApp = createRefillNotifyHandler(queue, notify);
  const triggerNext = createNextRefillBatchTrigger({ getStore: () => store, now, enqueue: enqueueRefill });
  const adminApp = createLiffAdminApi({
    getStore: () => store,
    verifyToken: createVerifyToken(),
    pushMessage: async () => {},
    enqueueRefill,
    now,
    env: createEnv(),
    logError: () => {},
  });

  const makeNotifyHeaders = (task) => ({
    'X-CloudTasks-QueueName': queue,
    'X-CloudTasks-TaskName': refillCloudTaskId(task),
    'X-Refill-Tenant': task.tenantId,
    'X-Refill-Slot-Id': encodeURIComponent(task.slotId),
    'X-Refill-Batch': String(task.batchNumber ?? 1),
    ...(task.resumeTriggerId !== undefined && {
      'X-Refill-Resume-Trigger': encodeURIComponent(task.resumeTriggerId),
    }),
  });

  // 1. Batch 1 starts -> paused mid-push -> superseded by Batch 2 -> Batch 2 notifies u-r19-b2
  const disp1Id = refillTaskId({ tenantId, slotId, batchNumber: 1 });
  const pB1 = notifyApp.request('/internal/refill-notify', {
    method: 'POST', headers: makeNotifyHeaders({ tenantId, slotId, batchNumber: 1 }),
  });
  await gateB1.promise;
  await store.submitApplication(tenantId, {
    applicationId: 'app-r19-sup', slotId, userId: 'u-other-r19', customerName: '他応募', visitType: 'new', menuId: 'cut',
  });
  const rejSup = await store.rejectApplication(tenantId, { slotId, applicationId: 'app-r19-sup' });
  assert.deepEqual(
    await triggerNext({ tenantId, slotId, triggerApplicationId: 'app-r19-sup', targetBatchNumber: rejSup.nextBatchTargetNumber }),
    { status: 'enqueued', batchNumber: 2 },
  );
  assert.equal((await notifyApp.request('/internal/refill-notify', {
    method: 'POST', headers: makeNotifyHeaders(enqueuedNotify[0]),
  })).status, 204);

  // 2. Batch 1 gets LINE 200 + total post-push DB outage -> HTTP 503
  const origSuccess = store.recordRefillPushSucceeded.bind(store);
  const origUpdate = store.updateRefillDispatch.bind(store);
  const origConfirm = store.confirmFlexDailyNotificationSent.bind(store);
  let outage = true;
  store.recordRefillPushSucceeded = async (t, input) => {
    if (outage && input.userId === 'u-r19-b1') throw new Error('total outage');
    return origSuccess(t, input);
  };
  store.updateRefillDispatch = async (t, dId, lu, u) => {
    if (outage && dId === disp1Id && 'userId' in u && u.userId === 'u-r19-b1') throw new Error('total outage');
    return origUpdate(t, dId, lu, u);
  };
  store.confirmFlexDailyNotificationSent = async (t, input) => {
    if (outage && input.userId === 'u-r19-b1') throw new Error('total outage');
    return origConfirm(t, input);
  };
  resumeB1.resolve();
  assert.equal((await pB1).status, 503);
  outage = false;
  store.recordRefillPushSucceeded = origSuccess;
  store.updateRefillDispatch = origUpdate;
  store.confirmFlexDailyNotificationSent = origConfirm;

  // 3. Batch 2 applicant submits (reviewing) -> Batch 1 redelivers and parks as pausedForReview=true (204)
  await store.submitApplication(tenantId, {
    applicationId: 'app-r19-b2', slotId, userId: 'u-r19-b2', customerName: 'B2応募', visitType: 'new', menuId: 'cut',
  });
  clock = new Date(clock.getTime() + 30_000);
  assert.equal((await notifyApp.request('/internal/refill-notify', {
    method: 'POST', headers: makeNotifyHeaders({ tenantId, slotId, batchNumber: 1 }),
  })).status, 204);
  assert.equal((await store.getRefillDispatch(tenantId, disp1Id)).pausedForReview, true);

  // 4. Initial reject via LIFF Admin API while resume enqueue fails -> MUST return HTTP 503 (NOT 200!)
  enqueuedNotify.length = 0;
  failResumeEnqueue = true;
  const rejectUrl = `http://localhost/api/liff/${tenantId}/admin/slots/${slotId}/applications/app-r19-b2/reject`;
  const rej1Res = await adminApp.fetch(new Request(rejectUrl, { method: 'POST', headers: authHeaders(TOKENS.staffA) }));
  assert.equal(rej1Res.status, 503);
  assertSecurityHeaders(rej1Res);
  const rej1Body = await rej1Res.json();
  assert.equal(rej1Body.error, 'refill_resume_retryable');
  assert.equal(rej1Body.nextBatchPending, true);

  // 5. Clear nextBatchPendingTriggerId and retry reject API while resume enqueue STILL fails -> MUST return HTTP 503 (NOT 409!)
  await store.clearSlotNextBatchPending(tenantId, slotId, 'app-r19-b2');
  assert.equal((await store.getSlot(tenantId, slotId)).nextBatchPendingTriggerId, undefined);
  const rej2Res = await adminApp.fetch(new Request(rejectUrl, { method: 'POST', headers: authHeaders(TOKENS.staffA) }));
  assert.equal(rej2Res.status, 503);
  assertSecurityHeaders(rej2Res);
  const rej2Body = await rej2Res.json();
  assert.equal(rej2Body.error, 'refill_resume_retryable');
  assert.equal(rej2Body.nextBatchPending, true);

  // 6. Enqueue recovers -> retry reject API returns HTTP 200 and enqueues Batch 1 resume task!
  failResumeEnqueue = false;
  const rej3Res = await adminApp.fetch(new Request(rejectUrl, { method: 'POST', headers: authHeaders(TOKENS.staffA) }));
  assert.equal(rej3Res.status, 200);
  assertSecurityHeaders(rej3Res);
  const rej3Body = await rej3Res.json();
  assert.equal(rej3Body.nextBatchRequested, true);
  assert.equal(enqueuedNotify.length, 1);
  assert.deepEqual(enqueuedNotify[0], {
    tenantId,
    slotId,
    batchNumber: 1,
    resumeTriggerId: 'app-r19-b2',
  });

  // 7. Deliver resumed Batch 1 -> 409 already_accepted -> settles notifiedUserIds, owned_sent, lastNotifiedJstDate, closes Batch 1!
  assert.equal((await notifyApp.request('/internal/refill-notify', {
    method: 'POST', headers: makeNotifyHeaders(enqueuedNotify[0]),
  })).status, 204);
  const settled = await store.getRefillDispatch(tenantId, disp1Id);
  assert.ok(settled.dispatchedAt instanceof Date);
  assert.equal(settled.pausedForReview, undefined);
  assert.deepEqual(settled.notifiedUserIds, ['u-r19-b1']);
  assert.equal(
    await store.claimFlexDailyNotification(tenantId, {
      userId: 'u-r19-b1', jstDate: '2026-03-07', dispatchId: disp1Id, slotId, retryKey: settled.recipients[0].retryKey,
    }),
    'owned_sent',
  );
  assert.equal((await store.getFlexWaitlist(tenantId, 'u-r19-b1', clock)).lastNotifiedJstDate, '2026-03-07');
  const callsB1 = httpCalls.filter((c) => c.to === 'u-r19-b1');
  assert.equal(callsB1.length, 2);
  assert.equal(callsB1[0].retryKey, callsB1[1].retryKey);

  // 8. Subsequent duplicate reject after Batch 1 is closed -> standard 409 already_decided
  const rej4Res = await adminApp.fetch(new Request(rejectUrl, { method: 'POST', headers: authHeaders(TOKENS.staffA) }));
  assert.equal(rej4Res.status, 409);
  assert.equal((await rej4Res.json()).error, 'already_decided');
});

test('GET /admin/slots/preview validates query params, protects PII, and returns matching counts for filtered/unfiltered/zero slots', async () => {
  // BASE_NOW is 2026-12-20T01:00:00Z = 2026-12-20 10:00 JST (Sunday -> holiday)
  const { app, store } = setupHarness();

  await store.createMenu('shop-a', 'menu-60', { name: 'カット60', durationMinutes: 60, active: true });
  await store.createMenu('shop-a', 'menu-120', { name: 'フル120', durationMinutes: 120, active: true });
  await store.createMenu('shop-a', 'menu-off', { name: '休止30', durationMinutes: 30, active: false });

  // Date waitlists on 2026-12-20:
  // - CUSTOMER_1 (60m) + also has flex waitlist -> deduped (date only)
  await store.createWaitlist('shop-a', 'wl-prev-1', {
    targetDate: '2026-12-20', userId: CUSTOMER_1, menuId: 'menu-60', createdAt: new Date('2026-12-20T00:10:00Z'),
  });
  await store.upsertWaitlistProfile('shop-a', CUSTOMER_1, {
    customerName: '山田秘密花子', visitType: 'returning', menuId: 'menu-60',
  });
  await store.saveFlexWaitlist('shop-a', CUSTOMER_1, ['holiday_afternoon'], new Date('2026-12-20T00:10:00Z'));

  // - CUSTOMER_2 (120m date)
  await store.createWaitlist('shop-a', 'wl-prev-2', {
    targetDate: '2026-12-20', userId: CUSTOMER_2, menuId: 'menu-120', createdAt: new Date('2026-12-20T00:11:00Z'),
  });
  // - Inactive menu date waitlist (excluded always)
  await store.createWaitlist('shop-a', 'wl-prev-off', {
    targetDate: '2026-12-20', userId: 'Ucust-inactive-001', menuId: 'menu-off', createdAt: new Date('2026-12-20T00:12:00Z'),
  });

  // Flex-only waitlist on holiday_afternoon:
  // - CUSTOMER_3 (120m) -> eligible only when ignoreDurationFilter=true
  await store.upsertWaitlistProfile('shop-a', CUSTOMER_3, {
    customerName: '鈴木秘密太郎', visitType: 'new', menuId: 'menu-120',
  });
  await store.saveFlexWaitlist('shop-a', CUSTOMER_3, ['holiday_afternoon'], new Date('2026-12-20T00:15:00Z'));

  // - Flex user already notified today (JST 1/day cap -> excluded always)
  await store.upsertWaitlistProfile('shop-a', 'Ucust-daily-capped', {
    customerName: '上限秘密済', visitType: 'new', menuId: 'menu-60',
  });
  await store.saveFlexWaitlist('shop-a', 'Ucust-daily-capped', ['holiday_afternoon'], new Date('2026-12-20T00:16:00Z'));
  await store.markFlexWaitlistNotified('shop-a', 'Ucust-daily-capped', '2026-12-20');

  // 1) Invalid query parameters -> 400
  const invalidQueries = [
    ['time=14:00&durationMinutes=60', 'invalid_date'],
    ['date=2026-02-30&time=14:00&durationMinutes=60', 'invalid_date'],
    ['date=2026-12-20&durationMinutes=60', 'invalid_time'],
    ['date=2026-12-20&time=24:00&durationMinutes=60', 'invalid_time'],
    ['date=2026-12-20&time=9:00&durationMinutes=60', 'invalid_time'],
    ['date=2026-12-20&time=14:00', 'invalid_duration'],
    ['date=2026-12-20&time=14:00&durationMinutes=14', 'invalid_duration'],
    ['date=2026-12-20&time=14:00&durationMinutes=481', 'invalid_duration'],
    ['date=2026-12-20&time=14:00&durationMinutes=60.5', 'invalid_duration'],
    ['date=2026-12-20&time=14:00&durationMinutes=abc', 'invalid_duration'],
    ['date=2026-12-20&time=14:00&durationMinutes=60&ignoreDurationFilter=1', 'invalid_request'],
    ['date=2026-12-20&time=14:00&durationMinutes=60&ignoreDurationFilter=yes', 'invalid_request'],
    ['date=2026-12-20&time=14:00&durationMinutes=60&ignoreDurationFilter=', 'invalid_request'],
    ['date=2026-12-20&time=10:30&durationMinutes=60', 'slot_too_close'],
    ['date=2026-12-19&time=14:00&durationMinutes=60', 'slot_too_close'],
  ];
  for (const [qs, expectedError] of invalidQueries) {
    const res = await app.fetch(
      new Request(`http://localhost/api/liff/shop-a/admin/slots/preview?${qs}`, {
        headers: authHeaders(TOKENS.staffA),
      }),
    );
    assert.equal(res.status, 400, `Expected 400 for ?${qs}`);
    assertSecurityHeaders(res);
    const body = await res.json();
    assert.equal(body.error, expectedError, `Expected error=${expectedError} for ?${qs}`);
  }

  // 2) Normal 60m preview (ignoreDurationFilter omitted -> false): 1 date (CUSTOMER_1), 0 flex, totalAll=3 (CUSTOMER_1, CUSTOMER_2, CUSTOMER_3)
  const filteredRes = await app.fetch(
    new Request('http://localhost/api/liff/shop-a/admin/slots/preview?date=2026-12-20&time=14:00&durationMinutes=60', {
      headers: authHeaders(TOKENS.staffA),
    }),
  );
  assert.equal(filteredRes.status, 200);
  assertSecurityHeaders(filteredRes);
  const filteredText = await filteredRes.text();
  for (const secret of [CUSTOMER_1, CUSTOMER_2, CUSTOMER_3, '山田秘密花子', '鈴木秘密太郎', '上限秘密済']) {
    assert.equal(filteredText.includes(secret), false, `Preview response must not leak PII: ${secret}`);
  }
  const filteredBody = JSON.parse(filteredText);
  assert.deepEqual(Object.keys(filteredBody).sort(), [
    'dateWaitlistCount',
    'flexWaitlistCount',
    'ignoreDurationFilter',
    'totalAllWaitlistCount',
    'totalEligibleCount',
  ]);
  assert.deepEqual(filteredBody, {
    dateWaitlistCount: 1,
    flexWaitlistCount: 0,
    totalEligibleCount: 1,
    totalAllWaitlistCount: 3,
    ignoreDurationFilter: false,
  });

  // 3) 60m preview with ignoreDurationFilter=true: 2 date + 1 flex = 3
  const unfilteredRes = await app.fetch(
    new Request('http://localhost/api/liff/shop-a/admin/slots/preview?date=2026-12-20&time=14:00&durationMinutes=60&ignoreDurationFilter=true', {
      headers: authHeaders(TOKENS.staffA),
    }),
  );
  assert.equal(unfilteredRes.status, 200);
  assertSecurityHeaders(unfilteredRes);
  assert.deepEqual(await unfilteredRes.json(), {
    dateWaitlistCount: 2,
    flexWaitlistCount: 1,
    totalEligibleCount: 3,
    totalAllWaitlistCount: 3,
    ignoreDurationFilter: true,
  });

  // 4) 30m preview (0 eligible, but totalAllWaitlistCount=3)
  const zeroRes = await app.fetch(
    new Request('http://localhost/api/liff/shop-a/admin/slots/preview?date=2026-12-20&time=14:00&durationMinutes=30&ignoreDurationFilter=false', {
      headers: authHeaders(TOKENS.staffA),
    }),
  );
  assert.equal(zeroRes.status, 200);
  assertSecurityHeaders(zeroRes);
  assert.deepEqual(await zeroRes.json(), {
    dateWaitlistCount: 0,
    flexWaitlistCount: 0,
    totalEligibleCount: 0,
    totalAllWaitlistCount: 3,
    ignoreDurationFilter: false,
  });
});

test('POST /admin/slots accepts boolean ignoreDurationFilter, rejects non-boolean with 400, and persists flag', async () => {
  const { app, store } = setupHarness();

  // Reject non-boolean ignoreDurationFilter with 400
  for (const badVal of ['true', 1, null, {}]) {
    const res = await app.fetch(
      new Request('http://localhost/api/liff/shop-a/admin/slots', {
        method: 'POST',
        headers: jsonHeaders(TOKENS.staffA),
        body: JSON.stringify({
          date: '2026-12-20',
          time: '14:00',
          durationMinutes: 60,
          ignoreDurationFilter: badVal,
        }),
      }),
    );
    assert.equal(res.status, 400);
    assertSecurityHeaders(res);
    assert.equal((await res.json()).error, 'invalid_request');
  }

  // Create slot with ignoreDurationFilter: true
  const createTrueRes = await app.fetch(
    new Request('http://localhost/api/liff/shop-a/admin/slots', {
      method: 'POST',
      headers: jsonHeaders(TOKENS.staffA),
      body: JSON.stringify({
        date: '2026-12-20',
        time: '14:00',
        durationMinutes: 60,
        ignoreDurationFilter: true,
      }),
    }),
  );
  assert.equal(createTrueRes.status, 201);
  assertSecurityHeaders(createTrueRes);
  const createTrueBody = await createTrueRes.json();
  assert.equal(createTrueBody.ignoreDurationFilter, true);
  assert.equal(createTrueBody.slot.ignoreDurationFilter, true);
  assert.equal((await store.getSlot('shop-a', 'slot-20261220-1400'))?.ignoreDurationFilter, true);

  // Create slot with ignoreDurationFilter omitted -> defaults to false
  const createDefaultRes = await app.fetch(
    new Request('http://localhost/api/liff/shop-a/admin/slots', {
      method: 'POST',
      headers: jsonHeaders(TOKENS.staffA),
      body: JSON.stringify({
        date: '2026-12-20',
        time: '15:00',
        durationMinutes: 60,
      }),
    }),
  );
  assert.equal(createDefaultRes.status, 201);
  const createDefaultBody = await createDefaultRes.json();
  assert.equal(createDefaultBody.ignoreDurationFilter, false);
  assert.equal(createDefaultBody.slot.ignoreDurationFilter, false);
  assert.equal((await store.getSlot('shop-a', 'slot-20261220-1500'))?.ignoreDurationFilter, undefined);
});

test('GET /admin/slots/preview returns all zeros for existing/blocked slots where POST returns 409, and matches escalation cutoff (Round 1 #1 & #2)', async () => {
  // 2026-12-20 is Sunday (holiday). Start at 13:15 JST (04:15Z).
  const { app, store, refillTasks, setNow } = setupHarness({
    now: new Date('2026-12-20T04:15:00Z'), // 13:15 JST
    env: { APPLICATION_REVIEW_TIMEOUT_MINUTES: '30' },
  });

  await store.createMenu('shop-a', 'menu-60', { name: 'カット60', durationMinutes: 60, active: true });
  await store.createWaitlist('shop-a', 'wl-r1-date', {
    targetDate: '2026-12-20', userId: CUSTOMER_1, menuId: 'menu-60', createdAt: new Date('2026-12-20T00:10:00Z'),
  });
  await store.upsertWaitlistProfile('shop-a', CUSTOMER_2, {
    customerName: 'ゆるテスト', visitType: 'new', menuId: 'menu-60',
  });
  await store.saveFlexWaitlist('shop-a', CUSTOMER_2, ['holiday_afternoon'], new Date('2026-12-20T00:11:00Z'));

  // 1) Round 1 #1 via HTTP API: 15:00 JST slot (cutoff 14:00 JST, escalation 30m)
  //    At 13:15 JST (13:45 < 14:00): date=1, flex=1, total=2
  const preview1315 = await app.fetch(
    new Request('http://localhost/api/liff/shop-a/admin/slots/preview?date=2026-12-20&time=15:00&durationMinutes=60', {
      headers: authHeaders(TOKENS.staffA),
    }),
  );
  assert.equal(preview1315.status, 200);
  assertSecurityHeaders(preview1315);
  assert.deepEqual(await preview1315.json(), {
    dateWaitlistCount: 1,
    flexWaitlistCount: 1,
    totalEligibleCount: 2,
    totalAllWaitlistCount: 2,
    ignoreDurationFilter: false,
  });

  //    At 13:45 JST (14:15 >= 14:00): date=1, flex=0, total=1
  setNow(new Date('2026-12-20T04:45:00Z'));
  const preview1345 = await app.fetch(
    new Request('http://localhost/api/liff/shop-a/admin/slots/preview?date=2026-12-20&time=15:00&durationMinutes=60', {
      headers: authHeaders(TOKENS.staffA),
    }),
  );
  assert.equal(preview1345.status, 200);
  assertSecurityHeaders(preview1345);
  assert.deepEqual(await preview1345.json(), {
    dateWaitlistCount: 1,
    flexWaitlistCount: 0,
    totalEligibleCount: 1,
    totalAllWaitlistCount: 1,
    ignoreDurationFilter: false,
  });

  // 2) Round 1 #2: Existing blocked slot at 15:00 JST -> preview returns all zeros (both ignoreDurationFilter=false/true),
  //    and POST /admin/slots still returns 409 slot_exists without enqueuing refill tasks.
  setNow(new Date('2026-12-20T04:15:00Z')); // back to 13:15 JST
  await store.createSlot('shop-a', 'slot-20261220-1500', {
    startAt: new Date('2026-12-20T06:00:00Z'), // 15:00 JST
    durationMinutes: 60,
  });
  await store.setSlotBlocked('shop-a', 'slot-20261220-1500', true);

  for (const ignoreFlag of ['false', 'true']) {
    const blockedPreviewRes = await app.fetch(
      new Request(
        `http://localhost/api/liff/shop-a/admin/slots/preview?date=2026-12-20&time=15:00&durationMinutes=60&ignoreDurationFilter=${ignoreFlag}`,
        { headers: authHeaders(TOKENS.staffA) },
      ),
    );
    assert.equal(blockedPreviewRes.status, 200);
    assertSecurityHeaders(blockedPreviewRes);
    assert.deepEqual(await blockedPreviewRes.json(), {
      dateWaitlistCount: 0,
      flexWaitlistCount: 0,
      totalEligibleCount: 0,
      totalAllWaitlistCount: 0,
      ignoreDurationFilter: ignoreFlag === 'true',
    });
  }

  const postBlockedRes = await app.fetch(
    new Request('http://localhost/api/liff/shop-a/admin/slots', {
      method: 'POST',
      headers: jsonHeaders(TOKENS.staffA),
      body: JSON.stringify({ date: '2026-12-20', time: '15:00', durationMinutes: 60 }),
    }),
  );
  assert.equal(postBlockedRes.status, 409);
  assertSecurityHeaders(postBlockedRes);
  assert.equal((await postBlockedRes.json()).error, 'slot_exists');
  assert.equal(refillTasks.length, 0);

  // Unregistered time on the same day (16:00 JST) still previews positive recipients
  const openTimePreviewRes = await app.fetch(
    new Request('http://localhost/api/liff/shop-a/admin/slots/preview?date=2026-12-20&time=16:00&durationMinutes=60', {
      headers: authHeaders(TOKENS.staffA),
    }),
  );
  assert.equal(openTimePreviewRes.status, 200);
  assert.deepEqual(await openTimePreviewRes.json(), {
    dateWaitlistCount: 1,
    flexWaitlistCount: 1,
    totalEligibleCount: 2,
    totalAllWaitlistCount: 2,
    ignoreDurationFilter: false,
  });
});

test('GET /admin/slots/preview uses REFILL_NOTIFY_LIMIT for multi-batch date cutoff via HTTP API (Round 2 #1)', async () => {
  // 2026-12-20 13:10 JST (04:10Z), slot 15:00 JST (cutoff 14:00 JST), REFILL_NOTIFY_LIMIT=3, delay=30m
  const { app, store } = setupHarness({
    now: new Date('2026-12-20T04:10:00Z'),
    env: {
      APPLICATION_REVIEW_TIMEOUT_MINUTES: '30',
      REFILL_NOTIFY_LIMIT: '3',
    },
  });

  await store.createMenu('shop-a', 'menu-60', { name: 'カット60', durationMinutes: 60, active: true });
  for (let i = 1; i <= 4; i++) {
    await store.createWaitlist('shop-a', `wl-r2-${i}`, {
      targetDate: '2026-12-20',
      userId: `Ucust-r2-date-${i}`,
      menuId: 'menu-60',
      createdAt: new Date(`2026-12-20T00:0${i}:00Z`),
    });
  }
  await store.upsertWaitlistProfile('shop-a', 'Ucust-r2-flex-1', {
    customerName: 'ゆるR2', visitType: 'new', menuId: 'menu-60',
  });
  await store.saveFlexWaitlist('shop-a', 'Ucust-r2-flex-1', ['holiday_afternoon'], new Date('2026-12-20T00:10:00Z'));

  const res = await app.fetch(
    new Request('http://localhost/api/liff/shop-a/admin/slots/preview?date=2026-12-20&time=15:00&durationMinutes=60', {
      headers: authHeaders(TOKENS.staffA),
    }),
  );
  assert.equal(res.status, 200);
  assertSecurityHeaders(res);
  assert.deepEqual(await res.json(), {
    dateWaitlistCount: 4,
    flexWaitlistCount: 0,
    totalEligibleCount: 4,
    totalAllWaitlistCount: 4,
    ignoreDurationFilter: false,
  });
});

test('Public API preview and private worker share resolveRefillNotifyLimit with exact startup & runtime parity across all boundaries (Round 4 & Round 5)', async () => {
  // 1) Boundary parity between createLiffAdminApi (public service) and createLineWorker (private worker)
  const validCases = [
    [undefined, 3],
    ['', 3],
    ['   ', 3],
    ['5', 5],
    ['+5', 5],
    ['05', 5],
    [' 5 ', 5],
    [' 05 ', 5],
    ['1e1', 10],
  ];
  for (const [rawLimit, expected] of validCases) {
    const env = createEnv({
      ...(rawLimit !== undefined && { REFILL_NOTIFY_LIMIT: rawLimit }),
      LINE_TASK_QUEUE: 'refill-test-queue',
    });
    assert.equal(resolveRefillNotifyLimit(undefined, env), expected);
    const store = createInMemoryFirestoreAdapter();
    // Both public service (createPublicApp / createLiffAdminApi) and private worker MUST initialize without throwing
    assert.doesNotThrow(() => createPublicApp({
      getStore: () => store,
      env,
      verifyToken: createVerifyToken(),
      logError: () => {},
    }));
    assert.doesNotThrow(() => createLiffAdminApi({
      getStore: () => store,
      env,
      verifyToken: createVerifyToken(),
      logError: () => {},
    }));
    assert.doesNotThrow(() => createLineWorker('refill-test-queue', {
      getStore: () => store,
      push: async () => {},
      enqueue: async () => {},
      enqueueEscalation: async () => {},
      enqueueTimeout: async () => {},
      env,
      logInfo: () => {},
      logError: () => {},
    }));
  }

  const invalidCases = ['0', '-1', '1.5', 'abc', 'Infinity', 'NaN', '9007199254740992'];
  for (const badLimit of invalidCases) {
    const env = createEnv({
      REFILL_NOTIFY_LIMIT: badLimit,
      LINE_TASK_QUEUE: 'refill-test-queue',
    });
    const store = createInMemoryFirestoreAdapter();
    assert.throws(
      () => resolveRefillNotifyLimit(undefined, env),
      /REFILL_NOTIFY_LIMIT must be a positive integer/,
      `resolveRefillNotifyLimit should reject ${badLimit}`,
    );
    assert.throws(
      () => createPublicApp({
        getStore: () => store,
        env,
        verifyToken: createVerifyToken(),
        logError: () => {},
      }),
      /REFILL_NOTIFY_LIMIT must be a positive integer/,
      `createPublicApp should reject ${badLimit}`,
    );
    assert.throws(
      () => createLiffAdminApi({
        getStore: () => store,
        env,
        verifyToken: createVerifyToken(),
        logError: () => {},
      }),
      /REFILL_NOTIFY_LIMIT must be a positive integer/,
      `createLiffAdminApi should reject ${badLimit}`,
    );
    assert.throws(
      () => createLineWorker('refill-test-queue', {
        getStore: () => store,
        push: async () => {},
        enqueue: async () => {},
        enqueueEscalation: async () => {},
        enqueueTimeout: async () => {},
        env,
        logInfo: () => {},
        logError: () => {},
      }),
      /REFILL_NOTIFY_LIMIT must be a positive integer/,
      `createLineWorker should reject ${badLimit}`,
    );
  }

  // 2) End-to-end parity across createPublicApp (/health + preview + slot registration) and private line-worker (/health + initial push)
  for (const rawLimit of ['5', '+5', ' 05 ']) {
    const nowDate = new Date('2026-12-20T04:10:00Z'); // 13:10 JST
    const nowFn = () => new Date(nowDate.getTime());
    const store = createInMemoryFirestoreAdapter(nowFn);
    const sharedEnv = createEnv({
      REFILL_NOTIFY_LIMIT: rawLimit,
      APPLICATION_REVIEW_TIMEOUT_MINUTES: '30',
      LINE_TASK_QUEUE: 'refill-test-queue',
    });

    await store.createMenu('shop-a', 'menu-60', { name: 'カット60', durationMinutes: 60, active: true });
    const expectedUserIds = [];
    for (let i = 1; i <= 5; i++) {
      const userId = `Ucust-r4-${i}`;
      expectedUserIds.push(userId);
      await store.createWaitlist('shop-a', `wl-r4-${i}`, {
        targetDate: '2026-12-20',
        userId,
        menuId: 'menu-60',
        createdAt: new Date(`2026-12-20T00:0${i}:00Z`),
      });
    }

    const enqueuedRefills = [];
    const workerPushes = [];
    const publicApp = createPublicApp({
      getStore: () => store,
      enqueueRefill: async (task) => { enqueuedRefills.push(task); },
      enqueueAutoClose: async () => {},
      enqueueTimeout: async () => {},
      now: nowFn,
      env: sharedEnv,
      logError: () => {},
      verifyToken: createVerifyToken(),
    });
    const workerApp = createLineWorker('refill-test-queue', {
      getStore: () => store,
      push: async (tenantId, to, messages) => {
        workerPushes.push({ tenantId, to, messages });
      },
      enqueue: async () => {},
      enqueueEscalation: async () => {},
      enqueueTimeout: async () => {},
      now: nowFn,
      env: sharedEnv,
      logInfo: () => {},
      logError: () => {},
    });

    // 0) Both public service and private worker return 200 on /health
    const publicHealth = await publicApp.fetch(new Request('http://localhost/health'));
    assert.equal(publicHealth.status, 200);
    const workerHealth = await workerApp.request('/health');
    assert.equal(workerHealth.status, 200);

    // 1) Public API preview (no flex waitlists, 5 same-date/same-menu waiting customers) -> MUST return 5
    const previewRes = await publicApp.fetch(
      new Request('http://localhost/api/liff/shop-a/admin/slots/preview?date=2026-12-20&time=15:00&durationMinutes=60', {
        headers: authHeaders(TOKENS.staffA),
      }),
    );
    assert.equal(previewRes.status, 200);
    assertSecurityHeaders(previewRes);
    assert.deepEqual(await previewRes.json(), {
      dateWaitlistCount: 5,
      flexWaitlistCount: 0,
      totalEligibleCount: 5,
      totalAllWaitlistCount: 5,
      ignoreDurationFilter: false,
    });

    // 2) Register slot via public API -> enqueues Batch 1
    const postRes = await publicApp.fetch(
      new Request('http://localhost/api/liff/shop-a/admin/slots', {
        method: 'POST',
        headers: jsonHeaders(TOKENS.staffA),
        body: JSON.stringify({ date: '2026-12-20', time: '15:00', durationMinutes: 60 }),
      }),
    );
    assert.equal(postRes.status, 201);
    assert.equal(enqueuedRefills.length, 1);

    // 3) Private worker executes Batch 1 -> MUST push to all 5 customers (exact match with preview!)
    const task = enqueuedRefills[0];
    const workerRes = await workerApp.request('/internal/refill-notify', {
      method: 'POST',
      headers: {
        'X-CloudTasks-QueueName': 'refill-test-queue',
        'X-CloudTasks-TaskName': refillCloudTaskId(task),
        'X-Refill-Tenant': task.tenantId,
        'X-Refill-Slot-Id': encodeURIComponent(task.slotId),
        'X-Refill-Batch': String(task.batchNumber),
      },
    });
    assert.equal(workerRes.status, 204);
    assert.deepEqual(workerPushes.map((p) => p.to), expectedUserIds);
  }
});

test('Admin billing allows posting before billing is linked', async () => {
  const { app } = setupHarness();
  const res = await app.request('/api/liff/shop-a/admin/billing', { headers: jsonHeaders(TOKENS.staffA) });
  assert.equal(res.status, 200);
  const billing = await res.json();
  assert.equal(billing.status, 'unbilled');
  assert.equal(billing.planType, 'unbilled');
  assert.equal(billing.canPostSlots, true);
  assert.equal(billing.hasPortal, false);
});
