import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { inspect } from 'node:util';
import test from 'node:test';
import { Hono } from 'hono';

import {
  createFirestoreAdapter,
  createInMemoryFirestoreAdapter,
} from '../dist/data/firestore-adapter.js';
import { E2E_TENANT_SUBCOLLECTIONS } from '../dist/data/types.js';
import { createPublicApp } from '../dist/index.js';
import {
  applicationTimeoutTaskId,
  E2E_RESET_EPOCH_HEADER,
  refillCloudTaskId,
  refillEscalationTaskId,
  refillTaskId,
  slotAutoCloseTaskId,
} from '../dist/refill-task.js';
import { createLineWorker } from '../dist/routes/line-worker.js';
import {
  E2eConfigError,
  assertE2eSafetyForStartup,
  isE2eTenantAllowed,
  issueE2eToken,
  resolveE2eAuthConfig,
  verifyE2eToken,
} from '../dist/services/e2e-auth.js';
import { createE2eAwarePushMessage } from '../dist/services/e2e-push-capture.js';
import { getLiffAuth, requireLiffAuth } from '../dist/services/liff-auth.js';
import { LineMessagingError } from '../dist/services/line-messaging.js';
import {
  createInMemoryMonthlyReportDispatchStore,
  createMonthlyReportService,
} from '../dist/services/monthly-report.js';
import { createStaffNotifier } from '../dist/services/staff-notifier.js';

const TEST_SECRET = '0123456789abcdef0123456789abcdef'; // exactly 32 chars
const TEST_SECRET_ALT = 'fedcba9876543210fedcba9876543210abcdef';
const TEST_TENANT = 'e2e-test-salon';
const OTHER_E2E_TENANT = 'e2e-other-salon';
const DEMO_TENANT = 'demo-salon';
const STAFF_USER = 'Ue2e_staff_1';
const CUSTOMER_USER_1 = 'Ue2e_customer_1';
const CUSTOMER_USER_2 = 'Ue2e_customer_2';
const WORKER_QUEUE = 'fixture-e2e-worker';

function baseStagingE2eEnv(overrides = {}) {
  return {
    APP_ENV: 'staging',
    E2E_AUTH_SECRET: TEST_SECRET,
    E2E_ALLOWED_TENANTS: TEST_TENANT,
    LINE_TENANT_LIFF_ID_E2E_TEST_SALON: '2000000100-E2eTestLiff',
    LINE_TENANT_STAFF_USER_IDS_E2E_TEST_SALON: STAFF_USER,
    LINE_TENANT_LIFF_ID_E2E_OTHER_SALON: '2000000200-E2eOtherLiff',
    LINE_TENANT_STAFF_USER_IDS_E2E_OTHER_SALON: 'Ue2e_other_staff',
    LINE_TENANT_LIFF_ID_DEMO_SALON: '2000000300-DemoSalonLiff',
    LINE_TENANT_STAFF_USER_IDS_DEMO_SALON: 'Udemo_staff_1',
    LINE_TENANT_ACCESS_TOKEN_DEMO_SALON: 'demo-access-token',
    // Intentionally NO LINE_TENANT_ACCESS_TOKEN_E2E_TEST_SALON!
    ...overrides,
  };
}

function buildCustomToken(secret, payloadObj) {
  const payloadB64 = Buffer.from(JSON.stringify(payloadObj), 'utf8').toString('base64url');
  const signingInput = `e2e.${payloadB64}`;
  const sigB64 = createHmac('sha256', secret).update(signingInput, 'utf8').digest('base64url');
  return `${signingInput}.${sigB64}`;
}

async function readJson(res) {
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

test('APP_ENV=prod fails fast on startup in both createPublicApp and createLineWorker when any E2E env var is set', () => {
  const forbiddenProdEnvs = [
    { APP_ENV: 'prod', E2E_AUTH_SECRET: 'x' },
    { APP_ENV: 'prod', E2E_AUTH_SECRET: '   ' },
    { APP_ENV: 'prod', E2E_AUTH_SECRET: TEST_SECRET },
    { APP_ENV: 'prod', E2E_ALLOWED_TENANTS: TEST_TENANT },
    { APP_ENV: 'prod', E2E_ALLOWED_TENANTS: ' ' },
    { APP_ENV: '  PROD  ', E2E_AUTH_SECRET: TEST_SECRET },
    { APP_ENV: 'Prod', E2E_ALLOWED_TENANTS: TEST_TENANT },
  ];

  for (const env of forbiddenProdEnvs) {
    assert.throws(
      () => assertE2eSafetyForStartup(env),
      (err) => {
        assert.ok(err instanceof E2eConfigError);
        assert.equal(err.kind, 'prod_e2e_forbidden');
        const rendered = inspect(err, { showHidden: true });
        assert.equal(rendered.includes(TEST_SECRET), false, 'Error must never leak secret');
        return true;
      },
    );
    assert.throws(() => createPublicApp({ env }), E2eConfigError);
    assert.throws(() => createLineWorker(WORKER_QUEUE, { env }), E2eConfigError);
  }

  // Clean prod env (unset or empty string) boots safely with E2E disabled.
  for (const cleanProd of [
    { APP_ENV: 'prod' },
    { APP_ENV: 'prod', E2E_AUTH_SECRET: '', E2E_ALLOWED_TENANTS: '' },
  ]) {
    assert.doesNotThrow(() => assertE2eSafetyForStartup(cleanProd));
    assert.doesNotThrow(() => createPublicApp({ env: cleanProd }));
    assert.doesNotThrow(() => createLineWorker(WORKER_QUEUE, { env: cleanProd }));
    assert.equal(resolveE2eAuthConfig(cleanProd).enabled, false);
  }
});

test('Protected tenants (default and demo-salon) are always rejected at startup and in runtime config', () => {
  const badAllowlists = [
    'default',
    'demo-salon',
    'DEFAULT',
    ' Demo-Salon ',
    `default,${TEST_TENANT}`,
    `${TEST_TENANT},demo-salon`,
    `  ${TEST_TENANT} , DEMO-SALON `,
  ];

  for (const E2E_ALLOWED_TENANTS of badAllowlists) {
    const env = baseStagingE2eEnv({ E2E_ALLOWED_TENANTS });
    assert.throws(
      () => assertE2eSafetyForStartup(env),
      (err) => err instanceof E2eConfigError && err.kind === 'protected_tenant_forbidden',
    );
    assert.throws(() => createPublicApp({ env }), E2eConfigError);
    assert.throws(() => createLineWorker(WORKER_QUEUE, { env }), E2eConfigError);
    assert.equal(resolveE2eAuthConfig(env).enabled, false);
    assert.equal(isE2eTenantAllowed('default', env), false);
    assert.equal(isE2eTenantAllowed('demo-salon', env), false);
  }

  // issueE2eToken also refuses default and demo-salon.
  assert.throws(
    () => issueE2eToken({ secret: TEST_SECRET, sub: STAFF_USER, tenantId: 'default' }),
    TypeError,
  );
  assert.throws(
    () => issueE2eToken({ secret: TEST_SECRET, sub: STAFF_USER, tenantId: 'demo-salon' }),
    TypeError,
  );
});

test('E2E is completely disabled in APP_ENV=prod, unset APP_ENV, development, short secret, or empty allowlist', async () => {
  const now = () => new Date('2026-04-01T00:00:00Z');
  const validToken = issueE2eToken({
    secret: TEST_SECRET,
    sub: STAFF_USER,
    tenantId: TEST_TENANT,
    now,
  });

  const disabledEnvs = [
    {
      label: 'APP_ENV=prod (no E2E vars)',
      env: {
        APP_ENV: 'prod',
        LINE_TENANT_LIFF_ID_E2E_TEST_SALON: '2000000100-E2eTestLiff',
        LINE_TENANT_STAFF_USER_IDS_E2E_TEST_SALON: STAFF_USER,
      },
    },
    {
      label: 'APP_ENV unset even with E2E vars',
      env: {
        E2E_AUTH_SECRET: TEST_SECRET,
        E2E_ALLOWED_TENANTS: TEST_TENANT,
        LINE_TENANT_LIFF_ID_E2E_TEST_SALON: '2000000100-E2eTestLiff',
        LINE_TENANT_STAFF_USER_IDS_E2E_TEST_SALON: STAFF_USER,
      },
    },
    {
      label: 'APP_ENV=development even with E2E vars',
      env: {
        APP_ENV: 'development',
        E2E_AUTH_SECRET: TEST_SECRET,
        E2E_ALLOWED_TENANTS: TEST_TENANT,
        LINE_TENANT_LIFF_ID_E2E_TEST_SALON: '2000000100-E2eTestLiff',
        LINE_TENANT_STAFF_USER_IDS_E2E_TEST_SALON: STAFF_USER,
      },
    },
    {
      label: 'APP_ENV=staging with 31-char secret',
      env: baseStagingE2eEnv({ E2E_AUTH_SECRET: 'a'.repeat(31) }),
    },
    {
      label: 'APP_ENV=staging with whitespace-padded 31-char secret',
      env: baseStagingE2eEnv({ E2E_AUTH_SECRET: `  ${'a'.repeat(31)}  ` }),
    },
    {
      label: 'APP_ENV=staging with whitespace-only secret',
      env: baseStagingE2eEnv({ E2E_AUTH_SECRET: ' '.repeat(40) }),
    },
    {
      label: 'APP_ENV=staging with empty E2E_ALLOWED_TENANTS',
      env: baseStagingE2eEnv({ E2E_ALLOWED_TENANTS: ' , ' }),
    },
  ];

  for (const { label, env } of disabledEnvs) {
    let lineVerifyCalls = 0;
    const fallbackPushCalls = [];
    const store = createInMemoryFirestoreAdapter(now);

    const app = createPublicApp({
      getStore: () => store,
      pushMessage: async (tenantId, userId, messages, retryKey) => {
        fallbackPushCalls.push({ tenantId, userId, messages, retryKey });
        return 'sent';
      },
      fetch: async () => {
        lineVerifyCalls++;
        return new Response(JSON.stringify({ sub: STAFF_USER }), { status: 200 });
      },
      now,
      env,
    });

    // e2e.* token MUST return 401 and MUST NEVER hit LINE Verify API.
    const meRes = await app.request(`/api/liff/${TEST_TENANT}/me`, {
      headers: { Authorization: `Bearer ${validToken}` },
    });
    assert.equal(meRes.status, 401, `${label}: e2e token must be 401`);
    assert.equal(lineVerifyCalls, 0, `${label}: LINE Verify API must never be called for e2e.* token`);

    // /_e2e/* routes must not be mounted (404).
    const resetRes = await app.request(`/api/liff/${TEST_TENANT}/_e2e/reset`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${validToken}` },
    });
    assert.equal(resetRes.status, 404, `${label}: /_e2e/reset must be 404`);

    const logsRes = await app.request(`/api/liff/${TEST_TENANT}/_e2e/push-logs`, {
      headers: { Authorization: `Bearer ${validToken}` },
    });
    assert.equal(logsRes.status, 404, `${label}: /_e2e/push-logs must be 404`);

    const triggerRes = await app.request(`/api/liff/${TEST_TENANT}/_e2e/trigger`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${validToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ action: 'monthly-report', targetMonth: '2026-03' }),
    });
    assert.equal(triggerRes.status, 404, `${label}: /_e2e/trigger must be 404`);

    // Push capture must be inactive (always delegates to fallbackPush).
    const wrappedPush = createE2eAwarePushMessage({
      getStore: () => store,
      fallbackPush: async (tenantId, userId, messages, retryKey) => {
        fallbackPushCalls.push({ tenantId, userId, messages, retryKey });
        return 'sent';
      },
      source: 'public',
      env,
      now,
    });
    await wrappedPush(TEST_TENANT, CUSTOMER_USER_1, [{ type: 'text', text: 'hi' }]);
    assert.equal(fallbackPushCalls.length, 1, `${label}: push must pass through to fallback`);
    assert.equal((await store.listE2ePushLogs(TEST_TENANT)).length, 0, `${label}: no push log captured`);
  }
});

test('HMAC-SHA256 E2E token verification enforces signature, expiry, TTL <= 900s, iat skew, sub pattern, tenant binding, and authSource separation', async () => {
  let clock = new Date('2026-04-01T00:00:00Z');
  const now = () => clock;
  const nowSec = Math.floor(clock.getTime() / 1000);
  const env = baseStagingE2eEnv({
    E2E_ALLOWED_TENANTS: `${TEST_TENANT},${OTHER_E2E_TENANT}`,
  });

  let lineVerifyCalls = 0;
  const mockLiffVerify = async ({ idToken }) => {
    lineVerifyCalls++;
    if (idToken === 'valid-normal-liff-token') {
      return { ok: true, userId: STAFF_USER };
    }
    return { ok: false, reason: 'invalid_token' };
  };

  // Standalone requireLiffAuth also verifies authSource & never leaks e2e.* to LINE Verify API.
  const authInspectApp = new Hono();
  authInspectApp.use('/api/liff/:tenantId/*', requireLiffAuth({
    env,
    verifyToken: mockLiffVerify,
    now,
  }));
  authInspectApp.get('/api/liff/:tenantId/inspect', (c) => {
    const auth = getLiffAuth(c);
    return c.json({
      tenantId: auth?.tenantId,
      userId: auth?.userId,
      isStaff: auth?.isStaff,
      isE2eAuth: auth?.isE2eAuth,
      authSource: auth?.authSource,
    });
  });

  // 1. Valid E2E token (TTL = 900s exact max)
  const validToken = issueE2eToken({
    secret: TEST_SECRET,
    sub: CUSTOMER_USER_1,
    tenantId: TEST_TENANT,
    ttlSeconds: 900,
    now,
  });
  const okRes = await authInspectApp.request(`/api/liff/${TEST_TENANT}/inspect`, {
    headers: { Authorization: `Bearer ${validToken}` },
  });
  assert.equal(okRes.status, 200);
  assert.deepEqual(await okRes.json(), {
    tenantId: TEST_TENANT,
    userId: CUSTOMER_USER_1,
    isStaff: false,
    isE2eAuth: true,
    authSource: 'e2e',
  });
  assert.equal(lineVerifyCalls, 0);

  // 2. Normal LIFF token gets isE2eAuth: false, authSource: 'liff'
  const normalRes = await authInspectApp.request(`/api/liff/${TEST_TENANT}/inspect`, {
    headers: { Authorization: 'Bearer valid-normal-liff-token' },
  });
  assert.equal(normalRes.status, 200);
  assert.deepEqual(await normalRes.json(), {
    tenantId: TEST_TENANT,
    userId: STAFF_USER,
    isStaff: true,
    isE2eAuth: false,
    authSource: 'liff',
  });
  assert.equal(lineVerifyCalls, 1);

  // 3. Invalid E2E tokens must ALL fail with 401 and NEVER invoke mockLiffVerify.
  const parts = validToken.split('.');
  const tamperedPayload = `${parts[0]}.${parts[1].slice(0, -1)}${parts[1].endsWith('A') ? 'B' : 'A'}.${parts[2]}`;
  const tamperedSig = `${parts[0]}.${parts[1]}.${parts[2].slice(0, -1)}${parts[2].endsWith('A') ? 'B' : 'A'}`;
  const wrongSecretToken = issueE2eToken({
    secret: TEST_SECRET_ALT,
    sub: CUSTOMER_USER_1,
    tenantId: TEST_TENANT,
    now,
  });
  const otherTenantToken = issueE2eToken({
    secret: TEST_SECRET,
    sub: CUSTOMER_USER_1,
    tenantId: OTHER_E2E_TENANT,
    now,
  });
  const ttl901Token = buildCustomToken(TEST_SECRET, {
    sub: CUSTOMER_USER_1,
    tenantId: TEST_TENANT,
    iat: nowSec,
    exp: nowSec + 901,
  });
  const expiredExactToken = buildCustomToken(TEST_SECRET, {
    sub: CUSTOMER_USER_1,
    tenantId: TEST_TENANT,
    iat: nowSec - 60,
    exp: nowSec,
  });
  const expiredPastToken = buildCustomToken(TEST_SECRET, {
    sub: CUSTOMER_USER_1,
    tenantId: TEST_TENANT,
    iat: nowSec - 120,
    exp: nowSec - 1,
  });
  const futureIatToken = buildCustomToken(TEST_SECRET, {
    sub: CUSTOMER_USER_1,
    tenantId: TEST_TENANT,
    iat: nowSec + 61,
    exp: nowSec + 300,
  });
  const nonE2eSubToken = buildCustomToken(TEST_SECRET, {
    sub: 'U_real_line_user_123',
    tenantId: TEST_TENANT,
    iat: nowSec,
    exp: nowSec + 300,
  });
  const emptySubSuffixToken = buildCustomToken(TEST_SECRET, {
    sub: 'Ue2e_',
    tenantId: TEST_TENANT,
    iat: nowSec,
    exp: nowSec + 300,
  });
  const tooLongSubToken = buildCustomToken(TEST_SECRET, {
    sub: `Ue2e_${'a'.repeat(65)}`,
    tenantId: TEST_TENANT,
    iat: nowSec,
    exp: nowSec + 300,
  });
  const invalidCharSubToken = buildCustomToken(TEST_SECRET, {
    sub: 'Ue2e_bad$char',
    tenantId: TEST_TENANT,
    iat: nowSec,
    exp: nowSec + 300,
  });
  const extraSegmentToken = `${validToken}.extra`;

  const invalidCases = [
    ['tamperedPayload', tamperedPayload],
    ['tamperedSig', tamperedSig],
    ['wrongSecretToken', wrongSecretToken],
    ['otherTenantToken', otherTenantToken],
    ['ttl901Token', ttl901Token],
    ['expiredExactToken', expiredExactToken],
    ['expiredPastToken', expiredPastToken],
    ['futureIatToken', futureIatToken],
    ['nonE2eSubToken', nonE2eSubToken],
    ['emptySubSuffixToken', emptySubSuffixToken],
    ['tooLongSubToken', tooLongSubToken],
    ['invalidCharSubToken', invalidCharSubToken],
    ['extraSegmentToken', extraSegmentToken],
    ['malformed', 'e2e.not-valid'],
  ];

  for (const [name, badToken] of invalidCases) {
    const res = await authInspectApp.request(`/api/liff/${TEST_TENANT}/inspect`, {
      headers: { Authorization: `Bearer ${badToken}` },
    });
    assert.equal(res.status, 401, `${name} must return 401`);
  }
  assert.equal(lineVerifyCalls, 1, 'None of the invalid e2e.* tokens may fall back to LINE Verify API');

  // 4. Token for allowed tenant cannot authenticate demo-salon (401, no fallback).
  const demoRes = await authInspectApp.request(`/api/liff/${DEMO_TENANT}/inspect`, {
    headers: { Authorization: `Bearer ${validToken}` },
  });
  assert.equal(demoRes.status, 401);
  assert.equal(lineVerifyCalls, 1);

  // 5. Clock advances past expiry -> previously valid token now fails with 401.
  clock = new Date(clock.getTime() + 900 * 1000);
  const afterExpiryRes = await authInspectApp.request(`/api/liff/${TEST_TENANT}/inspect`, {
    headers: { Authorization: `Bearer ${validToken}` },
  });
  assert.equal(afterExpiryRes.status, 401);
  assert.equal(
    verifyE2eToken({ token: validToken, expectedTenantId: TEST_TENANT, env, now }).reason,
    'expired',
  );
});

test('Push capture intercepts e2e-test-salon on both public and worker without LINE access token, preserves retryKey idempotency, and leaves demo-salon untouched', async () => {
  let clock = new Date('2026-04-01T00:00:00Z');
  const now = () => clock;
  const env = baseStagingE2eEnv();
  const store = createInMemoryFirestoreAdapter(now);

  // Unit check: retryKey idempotency & validation on createE2eAwarePushMessage
  const fallbackCalls = [];
  const fallbackPush = async (tenantId, userId, messages, retryKey) => {
    fallbackCalls.push({ tenantId, userId, messages, retryKey });
    return 'sent';
  };
  const publicPush = createE2eAwarePushMessage({
    getStore: () => store,
    fallbackPush,
    source: 'public',
    env,
    now,
  });

  const first = await publicPush(TEST_TENANT, CUSTOMER_USER_1, [{ type: 'text', text: 'first' }], 'retry-key-1');
  assert.equal(first, 'sent');
  const dup = await publicPush(TEST_TENANT, CUSTOMER_USER_1, [{ type: 'text', text: 'duplicate' }], 'retry-key-1');
  assert.equal(dup, 'already_accepted');
  const noKey1 = await publicPush(TEST_TENANT, CUSTOMER_USER_1, [{ type: 'text', text: 'no-key-1' }]);
  const noKey2 = await publicPush(TEST_TENANT, CUSTOMER_USER_1, [{ type: 'text', text: 'no-key-2' }]);
  assert.equal(noKey1, 'sent');
  assert.equal(noKey2, 'sent');
  assert.equal(fallbackCalls.length, 0);

  const directLogs = await store.listE2ePushLogs(TEST_TENANT);
  assert.equal(directLogs.length, 3);
  assert.equal(directLogs.filter((l) => l.retryKey === 'retry-key-1').length, 1);
  assert.equal(directLogs.find((l) => l.retryKey === 'retry-key-1')?.messages[0]?.text, 'first');

  // Message count validation matches line-messaging.
  await assert.rejects(
    publicPush(TEST_TENANT, CUSTOMER_USER_1, []),
    (err) => err instanceof LineMessagingError && err.kind === 'invalid_message_count',
  );

  // Non-allowed tenant (demo-salon) goes through fallback LINE API.
  const demoResult = await publicPush(DEMO_TENANT, 'Udemo_customer', [{ type: 'text', text: 'real' }], 'demo-key');
  assert.equal(demoResult, 'sent');
  assert.equal(fallbackCalls.length, 1);
  assert.equal(fallbackCalls[0].tenantId, DEMO_TENANT);

  // Integration check across BOTH createPublicApp (public) AND createLineWorker (worker)
  const store2 = createInMemoryFirestoreAdapter(now);
  const realLineCalls = [];
  const spyLinePush = async (tenantId, userId, messages, retryKey) => {
    realLineCalls.push({ tenantId, userId, messages, retryKey });
    return 'sent';
  };
  const refillQueue = [];
  const timeoutQueue = [];
  const escalationQueue = [];

  const publicApp = createPublicApp({
    getStore: () => store2,
    pushMessage: spyLinePush,
    enqueueRefill: async (task) => { refillQueue.push(task); },
    enqueueTimeout: async (task) => { timeoutQueue.push(task); },
    enqueueAutoClose: async () => {},
    now,
    env,
  });

  const worker = createLineWorker(WORKER_QUEUE, {
    getStore: () => store2,
    push: spyLinePush,
    enqueue: async (task) => { refillQueue.push(task); },
    enqueueEscalation: async (task) => { escalationQueue.push(task); },
    enqueueTimeout: async (task) => { timeoutQueue.push(task); },
    now,
    env,
  });

  // Seed menu + slot + waitlist on e2e-test-salon AND demo-salon
  for (const tenantId of [TEST_TENANT, DEMO_TENANT]) {
    await store2.createMenu(tenantId, 'menu-cut', { name: 'カット', durationMinutes: 60, priceYen: 6000, active: true });
    await store2.createSlot(tenantId, 'slot-1', { startAt: new Date('2026-04-01T05:00:00Z'), durationMinutes: 60 });
    await store2.registerWaitlist(tenantId, {
      waitlistId: 'wl-1',
      targetDate: '2026-04-01',
      userId: tenantId === TEST_TENANT ? CUSTOMER_USER_1 : 'Udemo_customer_1',
      menuId: 'menu-cut',
    });
  }

  // 1) Worker delivers refill-notify for e2e-test-salon -> captured with source='worker', 0 real LINE calls!
  const workerE2eRes = await worker.request('/internal/refill-notify', {
    method: 'POST',
    headers: {
      'X-CloudTasks-QueueName': WORKER_QUEUE,
      'X-CloudTasks-TaskName': refillTaskId({ tenantId: TEST_TENANT, slotId: 'slot-1', batchNumber: 1 }),
      'X-Refill-Tenant': TEST_TENANT,
      'X-Refill-Slot-Id': 'slot-1',
      'X-Refill-Batch': '1',
    },
  });
  assert.equal(workerE2eRes.status, 204);
  assert.equal(realLineCalls.length, 0);

  const afterWorkerLogs = await store2.listE2ePushLogs(TEST_TENANT);
  assert.equal(afterWorkerLogs.length, 1);
  assert.equal(afterWorkerLogs[0].toUserId, CUSTOMER_USER_1);
  assert.equal(afterWorkerLogs[0].source, 'worker');
  assert.equal(afterWorkerLogs[0].messages[0]?.type, 'flex');

  // 2) Public app receives customer application on e2e-test-salon -> staff notification captured with source='public', 0 real LINE calls!
  const customerToken = issueE2eToken({ secret: TEST_SECRET, sub: CUSTOMER_USER_1, tenantId: TEST_TENANT, now });
  clock = new Date('2026-04-01T00:01:00Z');
  const applyRes = await publicApp.request(`/api/liff/${TEST_TENANT}/slots/slot-1/apply`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${customerToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      profile: {
        customerName: 'テスト花子',
        visitType: 'new',
        menuId: 'menu-cut',
      },
    }),
  });
  assert.equal(applyRes.status, 201);
  assert.equal(realLineCalls.length, 0);

  const afterPublicLogs = await store2.listE2ePushLogs(TEST_TENANT);
  assert.equal(afterPublicLogs.length, 2);
  assert.equal(afterPublicLogs[1].toUserId, STAFF_USER);
  assert.equal(afterPublicLogs[1].source, 'public');

  // 3) Worker delivers refill-notify for demo-salon -> MUST call real LINE API (spyLinePush), NOT captured!
  const workerDemoRes = await worker.request('/internal/refill-notify', {
    method: 'POST',
    headers: {
      'X-CloudTasks-QueueName': WORKER_QUEUE,
      'X-CloudTasks-TaskName': refillTaskId({ tenantId: DEMO_TENANT, slotId: 'slot-1', batchNumber: 1 }),
      'X-Refill-Tenant': DEMO_TENANT,
      'X-Refill-Slot-Id': 'slot-1',
      'X-Refill-Batch': '1',
    },
  });
  assert.equal(workerDemoRes.status, 204);
  assert.equal(realLineCalls.length, 1);
  assert.equal(realLineCalls[0].tenantId, DEMO_TENANT);
  assert.equal(realLineCalls[0].userId, 'Udemo_customer_1');
  assert.equal((await store2.listE2ePushLogs(DEMO_TENANT)).length, 0);
});

test('/_e2e/* endpoints enforce tenant allowlist (404), auth (401), E2E token source (403), and staff role (403)', async () => {
  const now = () => new Date('2026-04-01T00:00:00Z');
  const env = baseStagingE2eEnv();
  const store = createInMemoryFirestoreAdapter(now);

  const publicApp = createPublicApp({
    getStore: () => store,
    monthlyReportDispatchStore: createInMemoryMonthlyReportDispatchStore(),
    verifyToken: async ({ idToken }) => {
      if (idToken === 'normal-staff-liff-token') {
        return { ok: true, userId: STAFF_USER };
      }
      if (idToken === 'normal-demo-staff-token') {
        return { ok: true, userId: 'Udemo_staff_1' };
      }
      return { ok: false, reason: 'invalid_token' };
    },
    now,
    env,
    logInfo: () => {},
    logError: () => {},
  });

  const staffE2eToken = issueE2eToken({ secret: TEST_SECRET, sub: STAFF_USER, tenantId: TEST_TENANT, now });
  const customerE2eToken = issueE2eToken({ secret: TEST_SECRET, sub: CUSTOMER_USER_1, tenantId: TEST_TENANT, now });

  const endpoints = [
    { method: 'POST', path: '/_e2e/reset' },
    { method: 'GET', path: '/_e2e/push-logs' },
    { method: 'POST', path: '/_e2e/trigger', body: { action: 'monthly-report', targetMonth: '2026-03' } },
  ];

  for (const ep of endpoints) {
    const req = (tenantId, token) => publicApp.request(`/api/liff/${tenantId}${ep.path}`, {
      method: ep.method,
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(ep.body ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(ep.body ? { body: JSON.stringify(ep.body) } : {}),
    });

    // Non-allowed tenant -> 404 (even without token or with normal/e2e token)
    assert.equal((await req(DEMO_TENANT, undefined)).status, 404);
    assert.equal((await req(DEMO_TENANT, 'normal-demo-staff-token')).status, 404);
    assert.equal((await req(DEMO_TENANT, staffE2eToken)).status, 404);

    // Unauthenticated -> 401
    assert.equal((await req(TEST_TENANT, undefined)).status, 401);

    // Invalid e2e token -> 401
    assert.equal((await req(TEST_TENANT, 'e2e.invalid.sig')).status, 401);

    // Normal LIFF token (even for staff user!) -> 403
    assert.equal((await req(TEST_TENANT, 'normal-staff-liff-token')).status, 403);

    // Valid E2E token for non-staff user -> 403
    assert.equal((await req(TEST_TENANT, customerE2eToken)).status, 403);

    // Valid E2E token for staff user -> 200
    assert.equal((await req(TEST_TENANT, staffE2eToken)).status, 200);
  }
});

test('POST /_e2e/reset deletes all 14 subcollections, initializes settings/report monthlyPushEnabled=false, and isolates other tenants', async () => {
  const now = () => new Date('2026-04-01T00:00:00Z');
  const env = baseStagingE2eEnv();

  // Backed by a fake Firestore object implementing collection/doc/runTransaction/batch
  // to verify pagination/deletion of all 14 subcollections including reportDispatches & waitlistGuards!
  const rawDocs = new Map();
  const fakeFirestore = {
    doc(path) {
      return {
        path,
        async get() {
          const val = rawDocs.get(path);
          return { exists: val !== undefined, data: () => (val !== undefined ? structuredClone(val) : undefined) };
        },
        async create(data) {
          if (rawDocs.has(path)) throw new Error('ALREADY_EXISTS');
          rawDocs.set(path, structuredClone(data));
        },
        async set(data) {
          rawDocs.set(path, structuredClone(data));
        },
      };
    },
    collection(path) {
      const getDocs = () => {
        const prefix = `${path}/`;
        return [...rawDocs.entries()]
          .filter(([k]) => k.startsWith(prefix) && !k.slice(prefix.length).includes('/'))
          .map(([k, v]) => ({
            id: k.slice(prefix.length),
            ref: { path: k },
            data: () => structuredClone(v),
          }));
      };
      return {
        async get() {
          const docs = getDocs();
          return { empty: docs.length === 0, docs };
        },
        where(field, op, value) {
          return {
            async get() {
              const docs = getDocs().filter((d) => {
                const fv = d.data()[field];
                return op === 'array-contains' ? Array.isArray(fv) && fv.includes(value) : fv === value;
              });
              return { empty: docs.length === 0, docs };
            },
          };
        },
        select() {
          return {
            limit(n) {
              return {
                async get() {
                  const docs = getDocs().slice(0, n);
                  return { empty: docs.length === 0, docs };
                },
              };
            },
          };
        },
        async listDocuments() {
          const ids = new Set();
          const prefix = `${path}/`;
          for (const k of rawDocs.keys()) {
            if (!k.startsWith(prefix)) continue;
            const rest = k.slice(prefix.length);
            const slash = rest.indexOf('/');
            ids.add(slash === -1 ? rest : rest.slice(0, slash));
          }
          return [...ids].map((id) => ({ id }));
        },
      };
    },
    batch() {
      const ops = [];
      return {
        delete(ref) {
          ops.push(ref.path);
        },
        async commit() {
          for (const p of ops) rawDocs.delete(p);
        },
      };
    },
    async runTransaction(fn) {
      const pending = new Map();
      const DEL = Symbol('del');
      const tx = {
        async get(refOrQuery) {
          if (typeof refOrQuery.get === 'function' && !('path' in refOrQuery)) {
            return refOrQuery.get();
          }
          const p = refOrQuery.path;
          const val = pending.has(p) ? pending.get(p) : rawDocs.get(p);
          const exists = val !== undefined && val !== DEL;
          return { exists, data: () => (exists ? structuredClone(val) : undefined) };
        },
        set(ref, data) {
          pending.set(ref.path, structuredClone(data));
        },
        create(ref, data) {
          const cur = pending.has(ref.path) ? pending.get(ref.path) : rawDocs.get(ref.path);
          if (cur !== undefined && cur !== DEL) throw new Error('ALREADY_EXISTS');
          pending.set(ref.path, structuredClone(data));
        },
        update(ref, patch) {
          const cur = pending.has(ref.path) ? pending.get(ref.path) : rawDocs.get(ref.path);
          if (!cur || cur === DEL) throw new Error('NOT_FOUND');
          pending.set(ref.path, { ...structuredClone(cur), ...structuredClone(patch) });
        },
        delete(ref) {
          pending.set(ref.path, DEL);
        },
      };
      const result = await fn(tx);
      for (const [p, v] of pending) {
        if (v === DEL) rawDocs.delete(p);
        else rawDocs.set(p, v);
      }
      return result;
    },
  };

  const store = createFirestoreAdapter(fakeFirestore, now);
  const dispatchStore = createInMemoryMonthlyReportDispatchStore();
  await dispatchStore.recordStaffDelivery(TEST_TENANT, '2026-03', {
    recipientCount: 1,
    userId: STAFF_USER,
    succeeded: true,
    now: now(),
  });

  // Seed at least 1 doc in EVERY SINGLE ONE of the 14 subcollections for e2e-test-salon,
  // plus >400 docs in e2ePushLogs to exercise multi-batch pagination!
  assert.equal(E2E_TENANT_SUBCOLLECTIONS.length, 14);
  for (const sub of E2E_TENANT_SUBCOLLECTIONS) {
    rawDocs.set(`tenants/${TEST_TENANT}/${sub}/doc-1`, {
      marker: sub,
      ...(sub === 'settings' ? { monthlyPushEnabled: true } : {}),
    });
  }
  rawDocs.set(`tenants/${TEST_TENANT}/settings/report`, { monthlyPushEnabled: true, updatedAt: now() });
  for (let i = 0; i < 420; i++) {
    rawDocs.set(`tenants/${TEST_TENANT}/e2ePushLogs/extra-${i}`, {
      toUserId: CUSTOMER_USER_1,
      messages: [{ type: 'text', text: `msg-${i}` }],
      createdAt: now(),
      source: 'public',
    });
  }

  // Seed untouched demo-salon doc
  rawDocs.set(`tenants/${DEMO_TENANT}/slots/slot-keep`, { status: 'open' });

  const publicApp = createPublicApp({
    getStore: () => store,
    monthlyReportDispatchStore: dispatchStore,
    now,
    env,
  });

  const staffToken = issueE2eToken({ secret: TEST_SECRET, sub: STAFF_USER, tenantId: TEST_TENANT, now });
  const res = await publicApp.request(`/api/liff/${TEST_TENANT}/_e2e/reset`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${staffToken}` },
  });
  assert.equal(res.status, 200);
  const json = await readJson(res);
  assert.equal(json.ok, true);
  assert.equal(json.tenantId, TEST_TENANT);
  assert.equal(json.reportSettings.monthlyPushEnabled, false);
  assert.equal(json.deletedCollections.e2ePushLogs, 421);
  // settings/doc-1 is deleted, while settings/report and settings/e2e are updated in place (never deleted).
  assert.equal(json.deletedCollections.settings, 1);
  for (const sub of E2E_TENANT_SUBCOLLECTIONS) {
    assert.ok(json.deletedCollections[sub] >= 1, `Expected subcollection ${sub} to be deleted`);
  }

  // Verify ONLY settings/report (monthlyPushEnabled=false) and settings/e2e (resetEpoch) remain for TEST_TENANT.
  const remainingTestKeys = [...rawDocs.keys()]
    .filter((k) => k.startsWith(`tenants/${TEST_TENANT}/`))
    .sort();
  assert.deepEqual(remainingTestKeys, [
    `tenants/${TEST_TENANT}/settings/e2e`,
    `tenants/${TEST_TENANT}/settings/report`,
  ]);
  assert.equal(typeof json.resetEpoch, 'string');
  assert.ok(json.resetEpoch.startsWith('e2e-'));
  const reportSettings = await store.getReportSettings(TEST_TENANT);
  assert.equal(reportSettings.monthlyPushEnabled, false);
  assert.equal(await dispatchStore.getDispatch(TEST_TENANT, '2026-03'), undefined);

  // Verify demo-salon is completely untouched.
  assert.equal(rawDocs.has(`tenants/${DEMO_TENANT}/slots/slot-keep`), true);
});

test('GET /_e2e/push-logs returns logs in ascending createdAt order and supports toUserId & since filters', async () => {
  const now = () => new Date('2026-04-01T00:10:00Z');
  const env = baseStagingE2eEnv();
  const store = createInMemoryFirestoreAdapter(now);

  // Insert out of chronological order to verify ascending sort.
  await store.recordE2ePushLog(TEST_TENANT, {
    toUserId: CUSTOMER_USER_2,
    messages: [{ type: 'text', text: 'third' }],
    createdAt: new Date('2026-04-01T00:05:00Z'),
    source: 'worker',
  });
  await store.recordE2ePushLog(TEST_TENANT, {
    toUserId: CUSTOMER_USER_1,
    messages: [{ type: 'text', text: 'first' }],
    createdAt: new Date('2026-04-01T00:01:00Z'),
    source: 'public',
  });
  await store.recordE2ePushLog(TEST_TENANT, {
    toUserId: CUSTOMER_USER_1,
    messages: [{ type: 'text', text: 'second' }],
    retryKey: 'rk-2',
    createdAt: new Date('2026-04-01T00:03:00Z'),
    source: 'worker',
  });

  const publicApp = createPublicApp({ getStore: () => store, now, env });
  const staffToken = issueE2eToken({ secret: TEST_SECRET, sub: STAFF_USER, tenantId: TEST_TENANT, now });
  const authHeader = { Authorization: `Bearer ${staffToken}` };

  // All logs ascending
  const allRes = await publicApp.request(`/api/liff/${TEST_TENANT}/_e2e/push-logs`, { headers: authHeader });
  assert.equal(allRes.status, 200);
  const allJson = await allRes.json();
  assert.deepEqual(
    allJson.logs.map((l) => l.messages[0].text),
    ['first', 'second', 'third'],
  );

  // Filter by toUserId
  const userRes = await publicApp.request(
    `/api/liff/${TEST_TENANT}/_e2e/push-logs?toUserId=${encodeURIComponent(CUSTOMER_USER_1)}`,
    { headers: authHeader },
  );
  assert.equal(userRes.status, 200);
  const userJson = await userRes.json();
  assert.deepEqual(userJson.logs.map((l) => l.messages[0].text), ['first', 'second']);

  // Filter by since (ISO8601)
  const sinceIsoRes = await publicApp.request(
    `/api/liff/${TEST_TENANT}/_e2e/push-logs?since=${encodeURIComponent('2026-04-01T00:03:00Z')}`,
    { headers: authHeader },
  );
  assert.equal(sinceIsoRes.status, 200);
  assert.deepEqual((await sinceIsoRes.json()).logs.map((l) => l.messages[0].text), ['second', 'third']);

  // Filter by since (epoch ms)
  const sinceMs = new Date('2026-04-01T00:04:00Z').getTime();
  const sinceMsRes = await publicApp.request(
    `/api/liff/${TEST_TENANT}/_e2e/push-logs?since=${sinceMs}`,
    { headers: authHeader },
  );
  assert.equal(sinceMsRes.status, 200);
  assert.deepEqual((await sinceMsRes.json()).logs.map((l) => l.messages[0].text), ['third']);

  // Invalid query params -> 400 (including impossible calendar rollover dates & out-of-range times)
  const invalidSinceValues = [
    'not-a-date',
    '2026-02-31',
    '2026-02-30T00:00:00Z',
    '2026-02-29T00:00:00Z',
    '2026-04-31T12:00:00Z',
    '2026-04-01T24:00:00Z',
    '2026-04-01T00:60:00Z',
    '2026-04-01T00:00:60Z',
    '2026-04-01T09:00:00+25:00',
    '2026-04-01T09:00:00+09:60',
    '-1000',
    '',
  ];
  for (const badSince of invalidSinceValues) {
    const res = await publicApp.request(
      `/api/liff/${TEST_TENANT}/_e2e/push-logs?since=${encodeURIComponent(badSince)}`,
      { headers: authHeader },
    );
    assert.equal(res.status, 400, `Expected 400 for invalid since=${JSON.stringify(badSince)}`);
  }

  // Valid timezone offset (+09:00) and valid leap day (2024-02-29) -> 200
  const tzRes = await publicApp.request(
    `/api/liff/${TEST_TENANT}/_e2e/push-logs?since=${encodeURIComponent('2026-04-01T09:03:00+09:00')}`,
    { headers: authHeader },
  );
  assert.equal(tzRes.status, 200);
  assert.deepEqual((await tzRes.json()).logs.map((l) => l.messages[0].text), ['second', 'third']);
  const leapRes = await publicApp.request(
    `/api/liff/${TEST_TENANT}/_e2e/push-logs?since=${encodeURIComponent('2024-02-29T23:59:59Z')}`,
    { headers: authHeader },
  );
  assert.equal(leapRes.status, 200);
  assert.equal((await leapRes.json()).logs.length, 3);

  assert.equal(
    (await publicApp.request(`/api/liff/${TEST_TENANT}/_e2e/push-logs?toUserId=`, { headers: authHeader })).status,
    400,
  );
});

test('POST /_e2e/trigger executes all 4 real actions deterministically without waiting and validates inputs', async () => {
  const clock = new Date('2026-04-01T00:00:00Z'); // 09:00 JST
  const now = () => clock;
  const env = baseStagingE2eEnv();
  const store = createInMemoryFirestoreAdapter(now);
  const dispatchStore = createInMemoryMonthlyReportDispatchStore();
  const refillQueue = [];
  const timeoutQueue = [];
  const realLineCalls = [];

  const publicApp = createPublicApp({
    getStore: () => store,
    pushMessage: async (tenantId, userId, messages, retryKey) => {
      realLineCalls.push({ tenantId, userId, messages, retryKey });
      return 'sent';
    },
    enqueueRefill: async (task) => { refillQueue.push(task); },
    enqueueTimeout: async (task) => { timeoutQueue.push(task); },
    enqueueAutoClose: async () => {},
    monthlyReportDispatchStore: dispatchStore,
    now,
    env,
    logInfo: () => {},
    logError: () => {},
  });

  const worker = createLineWorker(WORKER_QUEUE, {
    getStore: () => store,
    push: async (tenantId, userId, messages, retryKey) => {
      realLineCalls.push({ tenantId, userId, messages, retryKey });
      return 'sent';
    },
    enqueue: async (task) => { refillQueue.push(task); },
    enqueueEscalation: async () => {},
    enqueueTimeout: async (task) => { timeoutQueue.push(task); },
    now,
    env,
    refillNotifyLimit: 1,
    logInfo: () => {},
    logError: () => {},
  });

  const staffToken = issueE2eToken({ secret: TEST_SECRET, sub: STAFF_USER, tenantId: TEST_TENANT, now });
  const trigger = (body) => publicApp.request(`/api/liff/${TEST_TENANT}/_e2e/trigger`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${staffToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  });

  // Validation checks -> 400
  assert.equal((await trigger({ action: 'unknown-action' })).status, 400);
  assert.equal((await trigger({ action: 'application-timeout', slotId: 'slot-1' })).status, 400);
  assert.equal((await trigger({ action: 'refill-escalate' })).status, 400);
  assert.equal((await trigger({ action: 'refill-escalate', slotId: 'slot-1', batchNumber: 0 })).status, 400);
  assert.equal((await trigger({ action: 'slot-auto-close' })).status, 400);
  assert.equal((await trigger({ action: 'monthly-report', targetMonth: '2026-13' })).status, 400);

  // Common menu
  await store.createMenu(TEST_TENANT, 'menu-cut', {
    name: 'カット',
    durationMinutes: 60,
    priceYen: 6500,
    active: true,
  });

  // --- Action 1: application-timeout ---
  await store.createSlot(TEST_TENANT, 'slot-timeout', {
    startAt: new Date('2026-04-01T05:00:00Z'), // 14:00 JST (5h future)
    durationMinutes: 60,
  });
  await store.submitApplication(TEST_TENANT, {
    applicationId: 'app-1',
    slotId: 'slot-timeout',
    userId: CUSTOMER_USER_1,
    customerName: '山田太郎',
    visitType: 'new',
    menuId: 'menu-cut',
  });
  await store.submitApplication(TEST_TENANT, {
    applicationId: 'app-2',
    slotId: 'slot-timeout',
    userId: CUSTOMER_USER_2,
    customerName: '鈴木花子',
    visitType: 'returning',
    menuId: 'menu-cut',
  });
  // Before trigger, reviewDeadlineAt is 30 min in the future; trigger must backdate & promote app-2.
  const timeoutRes = await trigger({
    action: 'application-timeout',
    slotId: 'slot-timeout',
    applicationId: 'app-1',
  });
  assert.equal(timeoutRes.status, 200);
  const timeoutJson = await timeoutRes.json();
  assert.equal(timeoutJson.ok, true);
  assert.equal(timeoutJson.result.status, 'promoted');
  assert.equal(timeoutJson.result.applicationId, 'app-1');
  assert.equal(timeoutJson.result.nextApplicationId, 'app-2');
  assert.equal((await store.getApplication(TEST_TENANT, 'app-1'))?.status, 'timed_out');
  assert.equal((await store.getApplication(TEST_TENANT, 'app-2'))?.status, 'reviewing');

  // Exhausting the last reviewing application triggers next refill batch enqueue.
  const timeoutExhaustRes = await trigger({
    action: 'application-timeout',
    slotId: 'slot-timeout',
    applicationId: 'app-2',
  });
  assert.equal(timeoutExhaustRes.status, 200);
  const timeoutExhaustJson = await timeoutExhaustRes.json();
  assert.equal(timeoutExhaustJson.ok, true);
  assert.equal(timeoutExhaustJson.result.status, 'exhausted');
  assert.equal(timeoutExhaustJson.result.applicationId, 'app-2');
  assert.equal((await store.getApplication(TEST_TENANT, 'app-2'))?.status, 'timed_out');

  // --- Action 2: refill-escalate ---
  // Seed slot + date waitlist (batch 1 notified) + flex waitlist (for batch 2 escalation).
  // 2026-04-01 is Wednesday; 14:00 JST is weekday_afternoon.
  await store.createSlot(TEST_TENANT, 'slot-escalate', {
    startAt: new Date('2026-04-01T05:00:00Z'), // 14:00 JST
    durationMinutes: 60,
  });
  await store.registerWaitlist(TEST_TENANT, {
    waitlistId: 'wl-date-1',
    targetDate: '2026-04-01',
    userId: CUSTOMER_USER_1,
    menuId: 'menu-cut',
  });
  await store.upsertWaitlistProfile(TEST_TENANT, CUSTOMER_USER_2, {
    customerName: '柔軟待ち',
    visitType: 'returning',
    menuId: 'menu-cut',
  });
  await store.saveFlexWaitlist(TEST_TENANT, CUSTOMER_USER_2, ['weekday_afternoon']);

  // Deliver batch 1 via worker so dispatch exists with future escalationScheduleAt.
  const notifyRes = await worker.request('/internal/refill-notify', {
    method: 'POST',
    headers: {
      'X-CloudTasks-QueueName': WORKER_QUEUE,
      'X-CloudTasks-TaskName': refillTaskId({ tenantId: TEST_TENANT, slotId: 'slot-escalate', batchNumber: 1 }),
      'X-Refill-Tenant': TEST_TENANT,
      'X-Refill-Slot-Id': 'slot-escalate',
      'X-Refill-Batch': '1',
    },
  });
  assert.equal(notifyRes.status, 204);

  const escalateRes = await trigger({
    action: 'refill-escalate',
    slotId: 'slot-escalate',
  });
  assert.equal(escalateRes.status, 200);
  const escalateJson = await escalateRes.json();
  assert.equal(escalateJson.ok, true);
  assert.equal(escalateJson.batchNumber, 1);
  assert.equal(escalateJson.result.status, 'enqueued');
  assert.equal(escalateJson.result.batchNumber, 2);
  assert.equal(
    refillQueue.some((t) => t.tenantId === TEST_TENANT && t.slotId === 'slot-escalate' && t.batchNumber === 2),
    true,
  );

  // --- Action 3: slot-auto-close ---
  await store.createSlot(TEST_TENANT, 'slot-autoclose', {
    startAt: new Date('2026-04-01T06:00:00Z'), // 6h future (outside auto-close window)
    durationMinutes: 60,
  });
  await store.submitApplication(TEST_TENANT, {
    applicationId: 'app-close-1',
    slotId: 'slot-autoclose',
    userId: CUSTOMER_USER_1,
    customerName: '締切テスト',
    visitType: 'new',
    menuId: 'menu-cut',
  });

  const logsBeforeClose = (await store.listE2ePushLogs(TEST_TENANT)).length;
  const autoCloseRes = await trigger({
    action: 'slot-auto-close',
    slotId: 'slot-autoclose',
  });
  assert.equal(autoCloseRes.status, 200);
  const autoCloseJson = await autoCloseRes.json();
  assert.equal(autoCloseJson.ok, true);
  assert.equal(autoCloseJson.result.status, 'closed');
  assert.equal(autoCloseJson.result.closedReason, 'auto_closed');
  assert.equal(autoCloseJson.result.closedApplicationCount, 1);
  assert.equal((await store.getSlot(TEST_TENANT, 'slot-autoclose'))?.status, 'closed');
  // Applicant + staff auto-close pushes were captured.
  const logsAfterClose = await store.listE2ePushLogs(TEST_TENANT);
  assert.ok(logsAfterClose.length >= logsBeforeClose + 2);

  // --- Action 4: monthly-report (single tenant only, no cross-tenant leak, works without LINE access token) ---
  await store.setReportSettings(TEST_TENANT, { monthlyPushEnabled: true });
  await store.setReportSettings(DEMO_TENANT, { monthlyPushEnabled: true });
  await store.createMenu(DEMO_TENANT, 'menu-demo', { name: 'デモ', durationMinutes: 60, priceYen: 5000, active: true });

  const reportRes = await trigger({
    action: 'monthly-report',
    targetMonth: '2026-03',
  });
  assert.equal(reportRes.status, 200);
  const reportJson = await reportRes.json();
  assert.equal(reportJson.ok, true);
  assert.equal(reportJson.result.month, '2026-03');
  assert.equal(reportJson.result.tenantCount, 1);
  assert.equal(reportJson.result.sentTenants, 1);
  assert.equal(reportJson.result.results.length, 1);
  assert.equal(reportJson.result.results[0].tenantId, TEST_TENANT);
  assert.equal(reportJson.result.results[0].status, 'sent');

  // Verify report Flex push was captured for TEST_TENANT staff and demo-salon was NEVER touched!
  const staffLogs = await store.listE2ePushLogs(TEST_TENANT, { toUserId: STAFF_USER });
  assert.equal(
    staffLogs.some((l) => l.messages[0]?.type === 'flex' && String(l.messages[0]?.altText).includes('3月レポート')),
    true,
  );
  assert.equal(realLineCalls.length, 0, 'Real LINE API must never be called for e2e-test-salon or unaffected demo-salon');
});

test('Regression #1: Repeated /_e2e/reset + same slotId avoids Cloud Tasks code 6 (ALREADY_EXISTS) so Batch 2 is reliably delivered and captured on every run', async () => {
  const clock = new Date('2026-04-01T00:00:00Z'); // 09:00 JST (Wed)
  const now = () => clock;
  const env = baseStagingE2eEnv();
  const store = createInMemoryFirestoreAdapter(now);
  const seenCloudTaskIds = new Set();
  const duplicateDrops = [];
  const realLineCalls = [];

  let worker;
  // Mock Cloud Tasks queue that mirrors src/refill-task.ts:199:
  // duplicate task IDs receive code 6 (ALREADY_EXISTS) and are silently dropped without delivery!
  const mockCloudTasksEnqueueRefill = async (task) => {
    const taskId = refillCloudTaskId(task);
    if (seenCloudTaskIds.has(taskId)) {
      duplicateDrops.push({ taskId, task });
      return;
    }
    seenCloudTaskIds.add(taskId);
    const res = await worker.request('/internal/refill-notify', {
      method: 'POST',
      headers: {
        'X-CloudTasks-QueueName': WORKER_QUEUE,
        'X-CloudTasks-TaskName': taskId,
        'X-Refill-Tenant': task.tenantId,
        'X-Refill-Slot-Id': encodeURIComponent(task.slotId),
        'X-Refill-Batch': String(task.batchNumber ?? 1),
        ...(task.resumeTriggerId !== undefined && {
          'X-Refill-Resume-Trigger': encodeURIComponent(task.resumeTriggerId),
        }),
        ...(task.e2eResetEpoch !== undefined && {
          [E2E_RESET_EPOCH_HEADER]: encodeURIComponent(task.e2eResetEpoch),
        }),
      },
    });
    assert.equal(res.status, 204, `Worker must accept Cloud Task ${taskId}`);
  };

  worker = createLineWorker(WORKER_QUEUE, {
    getStore: () => store,
    push: async (tenantId, userId, messages, retryKey) => {
      realLineCalls.push({ tenantId, userId, messages, retryKey });
      return 'sent';
    },
    enqueue: mockCloudTasksEnqueueRefill,
    enqueueEscalation: async () => {},
    enqueueTimeout: async () => {},
    now,
    env,
    refillNotifyLimit: 1,
    logInfo: () => {},
    logError: () => {},
  });

  const publicApp = createPublicApp({
    getStore: () => store,
    pushMessage: async (tenantId, userId, messages, retryKey) => {
      realLineCalls.push({ tenantId, userId, messages, retryKey });
      return 'sent';
    },
    enqueueRefill: mockCloudTasksEnqueueRefill,
    enqueueTimeout: async () => {},
    enqueueAutoClose: async () => {},
    now,
    env,
    logInfo: () => {},
    logError: () => {},
  });

  const staffToken = issueE2eToken({ secret: TEST_SECRET, sub: STAFF_USER, tenantId: TEST_TENANT, now });
  const authHeaders = {
    Authorization: `Bearer ${staffToken}`,
    'Content-Type': 'application/json',
  };

  const SAME_SLOT_ID = 'slot-reused-across-resets';
  const epochs = [];

  for (let run = 1; run <= 2; run++) {
    // 1. Reset tenant state (generates fresh resetEpoch)
    const resetRes = await publicApp.request(`/api/liff/${TEST_TENANT}/_e2e/reset`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${staffToken}` },
    });
    assert.equal(resetRes.status, 200);
    const resetJson = await resetRes.json();
    epochs.push(resetJson.resetEpoch);

    // 2. Seed menu, same slotId, Batch 1 date waitlist, and Batch 2 flex waitlist
    await store.createMenu(TEST_TENANT, 'menu-cut', {
      name: 'カット',
      durationMinutes: 60,
      priceYen: 6000,
      active: true,
    });
    await store.createSlot(TEST_TENANT, SAME_SLOT_ID, {
      startAt: new Date('2026-04-01T05:00:00Z'), // 14:00 JST (weekday_afternoon)
      durationMinutes: 60,
    });
    await store.registerWaitlist(TEST_TENANT, {
      waitlistId: 'wl-date-1',
      targetDate: '2026-04-01',
      userId: CUSTOMER_USER_1,
      menuId: 'menu-cut',
    });
    await store.upsertWaitlistProfile(TEST_TENANT, CUSTOMER_USER_2, {
      customerName: '柔軟顧客',
      visitType: 'returning',
      menuId: 'menu-cut',
    });
    await store.saveFlexWaitlist(TEST_TENANT, CUSTOMER_USER_2, ['weekday_afternoon']);

    // 3. Deliver Batch 1 using the same Cloud Tasks path
    await mockCloudTasksEnqueueRefill({
      tenantId: TEST_TENANT,
      slotId: SAME_SLOT_ID,
      batchNumber: 1,
      resumeTriggerId: resetJson.resetEpoch,
      e2eResetEpoch: resetJson.resetEpoch,
    });

    // 4. Trigger refill-escalate for the SAME slotId -> Batch 2 must NOT hit ALREADY_EXISTS and MUST deliver to CUSTOMER_USER_2!
    const escalateRes = await publicApp.request(`/api/liff/${TEST_TENANT}/_e2e/trigger`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ action: 'refill-escalate', slotId: SAME_SLOT_ID }),
    });
    assert.equal(escalateRes.status, 200);
    const escalateJson = await escalateRes.json();
    assert.equal(escalateJson.result.status, 'enqueued');
    assert.equal(escalateJson.result.batchNumber, 2);

    // Verify Batch 2 push actually arrived in e2ePushLogs for CUSTOMER_USER_2!
    const logsRes = await publicApp.request(
      `/api/liff/${TEST_TENANT}/_e2e/push-logs?toUserId=${encodeURIComponent(CUSTOMER_USER_2)}`,
      { headers: { Authorization: `Bearer ${staffToken}` } },
    );
    assert.equal(logsRes.status, 200);
    const logsJson = await logsRes.json();
    assert.equal(logsJson.logs.length, 1, `Run ${run}: Batch 2 push must be delivered and captured`);
    assert.equal(logsJson.logs[0].source, 'worker');
  }

  assert.notEqual(epochs[0], epochs[1], 'Each /_e2e/reset must generate a distinct resetEpoch');
  assert.equal(duplicateDrops.length, 0, 'Zero E2E tasks may be silently dropped by Cloud Tasks ALREADY_EXISTS');
  assert.equal(realLineCalls.length, 0);

  // Verify non-E2E tenant (demo-salon) preserves deterministic Cloud Tasks deduplication unchanged!
  await store.createMenu(DEMO_TENANT, 'menu-demo', { name: 'デモ', durationMinutes: 60, active: true });
  await store.createSlot(DEMO_TENANT, SAME_SLOT_ID, {
    startAt: new Date('2026-04-01T05:00:00Z'),
    durationMinutes: 60,
  });
  await store.registerWaitlist(DEMO_TENANT, {
    waitlistId: 'wl-demo-1',
    targetDate: '2026-04-01',
    userId: 'Udemo_user_1',
    menuId: 'menu-demo',
  });
  await mockCloudTasksEnqueueRefill({ tenantId: DEMO_TENANT, slotId: SAME_SLOT_ID, batchNumber: 1 });
  await mockCloudTasksEnqueueRefill({ tenantId: DEMO_TENANT, slotId: SAME_SLOT_ID, batchNumber: 1 });
  assert.equal(duplicateDrops.length, 1, 'Non-E2E tenant duplicate Cloud Task ID must still be deduplicated');
});

test('Regression #2: Disabled E2E returns 401 (never 404) for e2e.* token even when tenant LIFF config is missing', async () => {
  const now = () => new Date('2026-04-01T00:00:00Z');
  const validToken = issueE2eToken({
    secret: TEST_SECRET,
    sub: STAFF_USER,
    tenantId: TEST_TENANT,
    now,
  });

  // Neither env has LINE_TENANT_LIFF_ID_E2E_TEST_SALON or LINE_TENANT_LIFF_ID_UNCONFIGURED_SHOP configured!
  const disabledUnconfiguredEnvs = [
    { label: 'APP_ENV=prod without tenant LIFF config', env: { APP_ENV: 'prod' } },
    { label: 'APP_ENV unset without tenant LIFF config', env: {} },
    {
      label: 'APP_ENV=staging with E2E enabled for e2e-test-salon, targeting unconfigured other tenant',
      env: baseStagingE2eEnv(),
    },
  ];

  for (const { label, env } of disabledUnconfiguredEnvs) {
    let lineVerifyCalls = 0;
    const app = createPublicApp({
      getStore: () => createInMemoryFirestoreAdapter(now),
      fetch: async () => {
        lineVerifyCalls++;
        return new Response(JSON.stringify({ sub: STAFF_USER }), { status: 200 });
      },
      now,
      env,
    });

    const targetTenant = env.APP_ENV === 'staging' ? 'unconfigured-shop' : TEST_TENANT;

    // e2e.* token -> MUST be 401 (not 404!), and LINE Verify API must NOT be called.
    const e2eRes = await app.request(`/api/liff/${targetTenant}/me`, {
      headers: { Authorization: `Bearer ${validToken}` },
    });
    assert.equal(e2eRes.status, 401, `${label}: e2e.* token must return 401 before LIFF config check`);
    assert.equal(lineVerifyCalls, 0);

    // Normal non-e2e token (or unauthenticated) on unconfigured tenant -> preserves existing 404 behavior!
    const normalRes = await app.request(`/api/liff/${targetTenant}/me`, {
      headers: { Authorization: 'Bearer normal-liff-token' },
    });
    assert.equal(normalRes.status, 404, `${label}: normal token on unconfigured tenant keeps 404`);
    assert.equal(lineVerifyCalls, 0);
  }
});

test('Regression #4: POST /_e2e/trigger slot-auto-close succeeds with leadMinutes=0 as well as leadMinutes=60', async () => {
  const clock = new Date('2026-04-01T00:00:00Z');
  const now = () => clock;
  const env = baseStagingE2eEnv();

  for (const leadMinutes of [0, 60]) {
    const store = createInMemoryFirestoreAdapter(now);
    const publicApp = createPublicApp({
      getStore: () => store,
      leadMinutes,
      now,
      env,
      logInfo: () => {},
      logError: () => {},
    });

    await store.createMenu(TEST_TENANT, 'menu-cut', {
      name: 'カット',
      durationMinutes: 60,
      priceYen: 6000,
      active: true,
    });
    await store.createSlot(TEST_TENANT, 'slot-lead-test', {
      startAt: new Date('2026-04-01T04:00:00Z'), // 4h in future
      durationMinutes: 60,
    });
    await store.submitApplication(TEST_TENANT, {
      applicationId: 'app-lead-1',
      slotId: 'slot-lead-test',
      userId: CUSTOMER_USER_1,
      customerName: '締切テスト',
      visitType: 'new',
      menuId: 'menu-cut',
      leadMinutes,
    });

    const staffToken = issueE2eToken({ secret: TEST_SECRET, sub: STAFF_USER, tenantId: TEST_TENANT, now });
    const res = await publicApp.request(`/api/liff/${TEST_TENANT}/_e2e/trigger`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${staffToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ action: 'slot-auto-close', slotId: 'slot-lead-test' }),
    });
    assert.equal(res.status, 200, `leadMinutes=${leadMinutes}: HTTP 200 expected`);
    const json = await res.json();
    assert.equal(json.ok, true);
    assert.equal(json.result.status, 'closed', `leadMinutes=${leadMinutes}: must close instead of not_due`);
    assert.equal(json.result.closedReason, 'auto_closed');
    assert.equal(json.result.closedApplicationCount, 1);
    assert.equal((await store.getSlot(TEST_TENANT, 'slot-lead-test'))?.status, 'closed');
  }
});

test('Round 2 Regression #1: /_e2e/reset clears staff-notifier in-memory dedupe only for the reset E2E tenant so repeated slot-auto-close sends staff push every run', async () => {
  const clock = new Date('2026-04-01T00:00:00Z');
  const now = () => clock;
  const env = baseStagingE2eEnv();
  const store = createInMemoryFirestoreAdapter(now);
  const demoStaffPushes = [];

  // Shared staffNotifier in the same process (simulates long-lived Cloud Run instance)
  const sharedNotifier = createStaffNotifier({
    pushMessage: async (tenantId, userId, messages, retryKey) => {
      if (tenantId === DEMO_TENANT) {
        demoStaffPushes.push({ tenantId, userId, messages, retryKey });
        return 'sent';
      }
      return store.recordE2ePushLog(tenantId, {
        toUserId: userId,
        messages: JSON.parse(JSON.stringify(messages)),
        ...(retryKey ? { retryKey } : {}),
        createdAt: now(),
        source: 'public',
      });
    },
    env,
    logError: () => {},
  });

  const publicApp = createPublicApp({
    getStore: () => store,
    staffNotifier: sharedNotifier,
    now,
    env,
    logInfo: () => {},
    logError: () => {},
  });

  const staffToken = issueE2eToken({ secret: TEST_SECRET, sub: STAFF_USER, tenantId: TEST_TENANT, now });
  const SAME_SLOT_ID = 'slot-repeat-autoclose';

  // Seed demo-salon dedupe entry with the same dedupeKey to prove reset does NOT clear other tenants.
  await sharedNotifier.notify(DEMO_TENANT, {
    type: 'slot_auto_closed',
    startAt: new Date('2026-04-01T05:00:00Z'),
    durationMinutes: 60,
    applicantCount: 0,
  }, { dedupeKey: `slot_auto_closed:${SAME_SLOT_ID}` });
  assert.equal(demoStaffPushes.length, 1);

  for (let run = 1; run <= 2; run++) {
    const resetRes = await publicApp.request(`/api/liff/${TEST_TENANT}/_e2e/reset`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${staffToken}` },
    });
    assert.equal(resetRes.status, 200);

    await store.createSlot(TEST_TENANT, SAME_SLOT_ID, {
      startAt: new Date('2026-04-01T05:00:00Z'),
      durationMinutes: 60,
    });

    const closeRes = await publicApp.request(`/api/liff/${TEST_TENANT}/_e2e/trigger`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${staffToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ action: 'slot-auto-close', slotId: SAME_SLOT_ID }),
    });
    assert.equal(closeRes.status, 200);
    assert.equal((await closeRes.json()).result.status, 'closed');

    const staffLogsRes = await publicApp.request(
      `/api/liff/${TEST_TENANT}/_e2e/push-logs?toUserId=${encodeURIComponent(STAFF_USER)}`,
      { headers: { Authorization: `Bearer ${staffToken}` } },
    );
    assert.equal(staffLogsRes.status, 200);
    const staffLogsJson = await staffLogsRes.json();
    assert.equal(
      staffLogsJson.logs.length,
      1,
      `Run ${run}: staff auto-close push must be recorded (not suppressed by stale in-memory dedupe)`,
    );
  }

  // demo-salon dedupe entry must still be intact after e2e-test-salon resets!
  await sharedNotifier.notify(DEMO_TENANT, {
    type: 'slot_auto_closed',
    startAt: new Date('2026-04-01T05:00:00Z'),
    durationMinutes: 60,
    applicantCount: 0,
  }, { dedupeKey: `slot_auto_closed:${SAME_SLOT_ID}` });
  assert.equal(demoStaffPushes.length, 1, 'demo-salon dedupe cache must remain untouched by E2E reset');
});

test('Round 2 Regression #2: Late-delivered pre-reset refill-notify task (stale resetEpoch E1 or missing epoch) is discarded with 204 after /_e2e/reset (E2) without creating pushes', async () => {
  const clock = new Date('2026-04-01T00:00:00Z');
  const now = () => clock;
  const env = baseStagingE2eEnv();
  const store = createInMemoryFirestoreAdapter(now);
  const realLineCalls = [];

  const publicApp = createPublicApp({
    getStore: () => store,
    pushMessage: async (tenantId, userId, messages, retryKey) => {
      realLineCalls.push({ tenantId, userId, messages, retryKey });
      return 'sent';
    },
    enqueueRefill: async () => {},
    enqueueTimeout: async () => {},
    enqueueAutoClose: async () => {},
    now,
    env,
    logInfo: () => {},
    logError: () => {},
  });

  const worker = createLineWorker(WORKER_QUEUE, {
    getStore: () => store,
    push: async (tenantId, userId, messages, retryKey) => {
      realLineCalls.push({ tenantId, userId, messages, retryKey });
      return 'sent';
    },
    enqueue: async () => {},
    enqueueEscalation: async () => {},
    enqueueTimeout: async () => {},
    now,
    env,
    logInfo: () => {},
    logError: () => {},
  });

  const staffToken = issueE2eToken({ secret: TEST_SECRET, sub: STAFF_USER, tenantId: TEST_TENANT, now });
  const SAME_SLOT_ID = 'slot-stale-epoch';

  // Reset #1 -> E1
  const reset1 = await (await publicApp.request(`/api/liff/${TEST_TENANT}/_e2e/reset`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${staffToken}` },
  })).json();
  const epoch1 = reset1.resetEpoch;

  // Reset #2 -> E2 (simulates test moving on to run 2 while E1 task is still in-flight!)
  const reset2 = await (await publicApp.request(`/api/liff/${TEST_TENANT}/_e2e/reset`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${staffToken}` },
  })).json();
  const epoch2 = reset2.resetEpoch;
  assert.notEqual(epoch1, epoch2);

  // Seed Run 2's slot + waitlist using the SAME slotId
  await store.createMenu(TEST_TENANT, 'menu-cut', { name: 'カット', durationMinutes: 60, active: true });
  await store.createSlot(TEST_TENANT, SAME_SLOT_ID, {
    startAt: new Date('2026-04-01T05:00:00Z'),
    durationMinutes: 60,
  });
  await store.registerWaitlist(TEST_TENANT, {
    waitlistId: 'wl-run2',
    targetDate: '2026-04-01',
    userId: CUSTOMER_USER_1,
    menuId: 'menu-cut',
  });

  const deliverTask = (task) => worker.request('/internal/refill-notify', {
    method: 'POST',
    headers: {
      'X-CloudTasks-QueueName': WORKER_QUEUE,
      'X-CloudTasks-TaskName': refillCloudTaskId(task),
      'X-Refill-Tenant': task.tenantId,
      'X-Refill-Slot-Id': encodeURIComponent(task.slotId),
      'X-Refill-Batch': String(task.batchNumber ?? 1),
      ...(task.resumeTriggerId !== undefined && {
        'X-Refill-Resume-Trigger': encodeURIComponent(task.resumeTriggerId),
      }),
      ...(task.e2eResetEpoch !== undefined && {
        [E2E_RESET_EPOCH_HEADER]: encodeURIComponent(task.e2eResetEpoch),
      }),
    },
  });

  // 1. Late-delivered E1 task (stale epoch) -> HTTP 204, ZERO pushes created!
  const staleRes1 = await deliverTask({
    tenantId: TEST_TENANT,
    slotId: SAME_SLOT_ID,
    batchNumber: 1,
    resumeTriggerId: epoch1,
    e2eResetEpoch: epoch1,
  });
  assert.equal(staleRes1.status, 204);
  assert.equal((await store.listE2ePushLogs(TEST_TENANT)).length, 0);

  // 2. Late-delivered pre-reset task (missing epoch header & resumeTriggerId) -> HTTP 204, ZERO pushes created!
  const staleResNoEpoch = await deliverTask({
    tenantId: TEST_TENANT,
    slotId: SAME_SLOT_ID,
    batchNumber: 1,
  });
  assert.equal(staleResNoEpoch.status, 204);
  assert.equal((await store.listE2ePushLogs(TEST_TENANT)).length, 0);

  // 3. Legitimate E2 task -> HTTP 204, 1 push captured for CUSTOMER_USER_1!
  const validRes = await deliverTask({
    tenantId: TEST_TENANT,
    slotId: SAME_SLOT_ID,
    batchNumber: 1,
    resumeTriggerId: epoch2,
    e2eResetEpoch: epoch2,
  });
  assert.equal(validRes.status, 204);
  const logs = await store.listE2ePushLogs(TEST_TENANT);
  assert.equal(logs.length, 1);
  assert.equal(logs[0].toUserId, CUSTOMER_USER_1);
  assert.equal(logs[0].source, 'worker');
  assert.equal(realLineCalls.length, 0);
});

test('Round 2 Regression #3: /_e2e/reset never leaves settings/report absent and prevents concurrent monthly cron from sending or leaving push logs', async () => {
  const clock = new Date('2026-04-01T00:00:00Z');
  const now = () => clock;
  const env = baseStagingE2eEnv();

  const rawDocs = new Map();
  let observedMissingReportDuringReset = false;
  let observedPushEnabledTrueDuringReset = false;
  let cronCallsDuringReset = 0;

  let store;
  const dispatchStore = createInMemoryMonthlyReportDispatchStore();
  let monthlyReportService;
  let insideReset = false;

  const checkInvariantDuringReset = async () => {
    if (!insideReset) return;
    if (!rawDocs.has(`tenants/${TEST_TENANT}/settings/report`)) {
      observedMissingReportDuringReset = true;
    }
    const settings = await store.getReportSettings(TEST_TENANT);
    if (settings.monthlyPushEnabled !== false) {
      observedPushEnabledTrueDuringReset = true;
    }
    // Simulate concurrent monthly cron firing in the middle of /_e2e/reset!
    cronCallsDuringReset++;
    const summary = await monthlyReportService.run({ month: '2026-03' });
    const tenantRes = summary.results.find((r) => r.tenantId === TEST_TENANT);
    assert.equal(tenantRes?.status, 'skipped');
    assert.equal(tenantRes?.reason, 'push_disabled');
  };

  const fakeFirestore = {
    doc(path) {
      return {
        path,
        async get() {
          const val = rawDocs.get(path);
          return { exists: val !== undefined, data: () => (val !== undefined ? structuredClone(val) : undefined) };
        },
        async create(data) {
          if (rawDocs.has(path)) throw new Error('ALREADY_EXISTS');
          rawDocs.set(path, structuredClone(data));
        },
        async set(data) {
          rawDocs.set(path, structuredClone(data));
        },
      };
    },
    collection(path) {
      const getDocs = () => {
        const prefix = `${path}/`;
        return [...rawDocs.entries()]
          .filter(([k]) => k.startsWith(prefix) && !k.slice(prefix.length).includes('/'))
          .map(([k, v]) => ({
            id: k.slice(prefix.length),
            ref: { path: k },
            data: () => structuredClone(v),
          }));
      };
      return {
        async get() {
          const docs = getDocs();
          return { empty: docs.length === 0, docs };
        },
        where(field, op, value) {
          return {
            async get() {
              const docs = getDocs().filter((d) => {
                const fv = d.data()[field];
                return op === 'array-contains' ? Array.isArray(fv) && fv.includes(value) : fv === value;
              });
              return { empty: docs.length === 0, docs };
            },
          };
        },
        select() {
          return {
            limit(n) {
              return {
                async get() {
                  const docs = getDocs().slice(0, n);
                  return { empty: docs.length === 0, docs };
                },
              };
            },
          };
        },
        async listDocuments() {
          const ids = new Set();
          const prefix = `${path}/`;
          for (const k of rawDocs.keys()) {
            if (!k.startsWith(prefix)) continue;
            const rest = k.slice(prefix.length);
            const slash = rest.indexOf('/');
            ids.add(slash === -1 ? rest : rest.slice(0, slash));
          }
          return [...ids].map((id) => ({ id }));
        },
      };
    },
    batch() {
      const ops = [];
      return {
        delete(ref) {
          ops.push(ref.path);
        },
        async commit() {
          for (const p of ops) rawDocs.delete(p);
          await checkInvariantDuringReset();
        },
      };
    },
    async runTransaction(fn) {
      const pending = new Map();
      const DEL = Symbol('del');
      const tx = {
        async get(refOrQuery) {
          if (typeof refOrQuery.get === 'function' && !('path' in refOrQuery)) {
            return refOrQuery.get();
          }
          const p = refOrQuery.path;
          const val = pending.has(p) ? pending.get(p) : rawDocs.get(p);
          const exists = val !== undefined && val !== DEL;
          return { exists, data: () => (exists ? structuredClone(val) : undefined) };
        },
        set(ref, data) {
          pending.set(ref.path, structuredClone(data));
        },
        create(ref, data) {
          const cur = pending.has(ref.path) ? pending.get(ref.path) : rawDocs.get(ref.path);
          if (cur !== undefined && cur !== DEL) throw new Error('ALREADY_EXISTS');
          pending.set(ref.path, structuredClone(data));
        },
        update(ref, patch) {
          const cur = pending.has(ref.path) ? pending.get(ref.path) : rawDocs.get(ref.path);
          if (!cur || cur === DEL) throw new Error('NOT_FOUND');
          pending.set(ref.path, { ...structuredClone(cur), ...structuredClone(patch) });
        },
        delete(ref) {
          pending.set(ref.path, DEL);
        },
      };
      const result = await fn(tx);
      for (const [p, v] of pending) {
        if (v === DEL) rawDocs.delete(p);
        else rawDocs.set(p, v);
      }
      return result;
    },
  };

  store = createFirestoreAdapter(fakeFirestore, now);
  monthlyReportService = createMonthlyReportService({
    getStore: () => store,
    dispatchStore,
    pushMessage: async (tenantId, userId, messages, retryKey) => store.recordE2ePushLog(tenantId, {
      toUserId: userId,
      messages: JSON.parse(JSON.stringify(messages)),
      ...(retryKey ? { retryKey } : {}),
      createdAt: now(),
      source: 'worker',
    }),
    now,
    env,
    logInfo: () => {},
    logError: () => {},
  });

  // Seed settings/report=true, stray settings doc, slots, and existing push logs
  rawDocs.set(`tenants/${TEST_TENANT}/settings/report`, { monthlyPushEnabled: true, updatedAt: now() });
  rawDocs.set(`tenants/${TEST_TENANT}/settings/stray`, { extra: true });
  rawDocs.set(`tenants/${TEST_TENANT}/slots/s1`, { status: 'open' });
  rawDocs.set(`tenants/${TEST_TENANT}/e2ePushLogs/old-1`, {
    toUserId: STAFF_USER,
    messages: [{ type: 'text', text: 'old' }],
    createdAt: now(),
    source: 'worker',
  });

  const publicApp = createPublicApp({
    getStore: () => store,
    monthlyReportDispatchStore: dispatchStore,
    now,
    env,
    logInfo: () => {},
    logError: () => {},
  });
  const staffToken = issueE2eToken({ secret: TEST_SECRET, sub: STAFF_USER, tenantId: TEST_TENANT, now });

  insideReset = true;
  const resetRes = await publicApp.request(`/api/liff/${TEST_TENANT}/_e2e/reset`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${staffToken}` },
  });
  insideReset = false;

  assert.equal(resetRes.status, 200);
  assert.ok(cronCallsDuringReset >= 3, 'Invariant & concurrent monthly cron must have fired during reset batches');
  assert.equal(observedMissingReportDuringReset, false, 'settings/report must NEVER be absent during /_e2e/reset');
  assert.equal(observedPushEnabledTrueDuringReset, false, 'monthlyPushEnabled must ALWAYS be false during /_e2e/reset');
  assert.equal((await store.listE2ePushLogs(TEST_TENANT)).length, 0, 'No monthly report push may remain after reset');
  assert.equal(rawDocs.has(`tenants/${TEST_TENANT}/settings/stray`), false, 'Stray settings doc must be deleted');
  assert.equal((await store.getReportSettings(TEST_TENANT)).monthlyPushEnabled, false);

  // Also test in-flight monthly cron started BEFORE reset (when monthlyPushEnabled was true):
  // re-check before push must abort cleanly without leaving a push log!
  rawDocs.set(`tenants/${TEST_TENANT}/settings/report`, { monthlyPushEnabled: true, updatedAt: now() });
  let resetTriggeredMidFlight = false;
  const raceStore = {
    listTenantIds: async () => [TEST_TENANT],
    getReportSettings: (tId) => store.getReportSettings(tId),
    getMonthlyReport: async (tId, month) => {
      if (!resetTriggeredMidFlight) {
        resetTriggeredMidFlight = true;
        await store.resetTenantForE2e(TEST_TENANT);
      }
      return store.getMonthlyReport(tId, month);
    },
  };
  const raceReportService = createMonthlyReportService({
    getStore: () => raceStore,
    dispatchStore,
    pushMessage: async (tenantId, userId, messages, retryKey) => store.recordE2ePushLog(tenantId, {
      toUserId: userId,
      messages: JSON.parse(JSON.stringify(messages)),
      ...(retryKey ? { retryKey } : {}),
      createdAt: now(),
      source: 'worker',
    }),
    now,
    env,
    logInfo: () => {},
    logError: () => {},
  });
  const raceSummary = await raceReportService.run({ month: '2026-03' });
  assert.equal(raceSummary.results[0].status, 'skipped');
  assert.equal(raceSummary.results[0].reason, 'push_disabled');
  assert.equal((await store.listE2ePushLogs(TEST_TENANT)).length, 0);
});

test('Round 3 Regression #1: In-flight E1 refill-notify pausing after entry check (both before dispatch and right before push) cannot write to E2 e2ePushLogs after /_e2e/reset', async () => {
  const clock = new Date('2026-04-01T00:00:00Z');
  const now = () => clock;
  const env = baseStagingE2eEnv();

  for (const pausePoint of ['before_dispatch', 'before_push']) {
    const baseStore = createInMemoryFirestoreAdapter(now);
    let pauseGateResolve;
    let pausedResolve;
    const pausedPromise = new Promise((r) => { pausedResolve = r; });
    const pauseGate = new Promise((r) => { pauseGateResolve = r; });
    let armed = false;

    const instrumentedStore = new Proxy(baseStore, {
      get(target, prop, receiver) {
        if (pausePoint === 'before_dispatch' && prop === 'acquireRefillDispatch') {
          return async (...args) => {
            if (armed) {
              armed = false;
              pausedResolve();
              await pauseGate;
            }
            return target.acquireRefillDispatch(...args);
          };
        }
        if (pausePoint === 'before_push' && prop === 'recordE2ePushLog') {
          return async (...args) => {
            if (armed) {
              armed = false;
              pausedResolve();
              await pauseGate;
            }
            return target.recordE2ePushLog(...args);
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });

    const publicApp = createPublicApp({
      getStore: () => baseStore,
      enqueueRefill: async () => {},
      enqueueTimeout: async () => {},
      enqueueAutoClose: async () => {},
      now,
      env,
      logInfo: () => {},
      logError: () => {},
    });

    const worker = createLineWorker(WORKER_QUEUE, {
      getStore: () => instrumentedStore,
      enqueue: async () => {},
      enqueueEscalation: async () => {},
      enqueueTimeout: async () => {},
      now,
      env,
      logInfo: () => {},
      logError: () => {},
    });

    const staffToken = issueE2eToken({ secret: TEST_SECRET, sub: STAFF_USER, tenantId: TEST_TENANT, now });
    const SAME_SLOT_ID = `slot-midflight-${pausePoint}`;

    // Reset #1 -> E1 & seed E1 slot + waitlist
    const reset1 = await (await publicApp.request(`/api/liff/${TEST_TENANT}/_e2e/reset`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${staffToken}` },
    })).json();
    const epoch1 = reset1.resetEpoch;

    await baseStore.createMenu(TEST_TENANT, 'menu-cut', { name: 'カット', durationMinutes: 60, active: true });
    await baseStore.createSlot(TEST_TENANT, SAME_SLOT_ID, {
      startAt: new Date('2026-04-01T05:00:00Z'),
      durationMinutes: 60,
    });
    await baseStore.registerWaitlist(TEST_TENANT, {
      waitlistId: 'wl-e1',
      targetDate: '2026-04-01',
      userId: CUSTOMER_USER_1,
      menuId: 'menu-cut',
    });

    // Arm pause and fire E1 refill-notify (passes entry check E1 === E1, then pauses!)
    armed = true;
    const e1Task = {
      tenantId: TEST_TENANT,
      slotId: SAME_SLOT_ID,
      batchNumber: 1,
      resumeTriggerId: epoch1,
      e2eResetEpoch: epoch1,
    };
    const e1Promise = worker.request('/internal/refill-notify', {
      method: 'POST',
      headers: {
        'X-CloudTasks-QueueName': WORKER_QUEUE,
        'X-CloudTasks-TaskName': refillCloudTaskId(e1Task),
        'X-Refill-Tenant': TEST_TENANT,
        'X-Refill-Slot-Id': encodeURIComponent(SAME_SLOT_ID),
        'X-Refill-Batch': '1',
        'X-Refill-Resume-Trigger': encodeURIComponent(epoch1),
        [E2E_RESET_EPOCH_HEADER]: encodeURIComponent(epoch1),
      },
    });

    // Wait until E1 is paused after passing entry check
    await pausedPromise;

    // While E1 is paused: run /_e2e/reset (E2) AND re-seed SAME_SLOT_ID + waitlist for E2!
    const reset2 = await (await publicApp.request(`/api/liff/${TEST_TENANT}/_e2e/reset`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${staffToken}` },
    })).json();
    assert.notEqual(reset2.resetEpoch, epoch1);

    await baseStore.createMenu(TEST_TENANT, 'menu-cut', { name: 'カット', durationMinutes: 60, active: true });
    await baseStore.createSlot(TEST_TENANT, SAME_SLOT_ID, {
      startAt: new Date('2026-04-01T05:00:00Z'),
      durationMinutes: 60,
    });
    await baseStore.registerWaitlist(TEST_TENANT, {
      waitlistId: 'wl-e2',
      targetDate: '2026-04-01',
      userId: CUSTOMER_USER_2,
      menuId: 'menu-cut',
    });

    // Resume E1!
    pauseGateResolve();
    const e1Res = await e1Promise;
    assert.equal(e1Res.status, 204, `${pausePoint}: stale E1 worker task must terminate with 204`);

    // E2 must have ZERO pushes and ZERO stale dispatches!
    const e2Logs = await baseStore.listE2ePushLogs(TEST_TENANT);
    assert.equal(e2Logs.length, 0, `${pausePoint}: resumed E1 task must not write into E2 e2ePushLogs`);
    const e2Dispatches = await baseStore.listRefillDispatchesBySlot(TEST_TENANT, SAME_SLOT_ID);
    assert.equal(e2Dispatches.length, 0, `${pausePoint}: resumed E1 task must not pollute E2 refillDispatches`);
  }
});

test('Round 3 Regression #2: Monthly cron paused after 1st staff recipient aborts cleanly on /_e2e/reset (0 e2ePushLogs, 0 reportDispatches), while explicit /_e2e/trigger monthly-report still works', async () => {
  const clock = new Date('2026-04-01T00:00:00Z');
  const now = () => clock;
  const STAFF_USER_2 = 'Ue2e_staff_2';
  const env = baseStagingE2eEnv({
    LINE_TENANT_STAFF_USER_IDS_E2E_TEST_SALON: `${STAFF_USER},${STAFF_USER_2}`,
  });

  const store = createInMemoryFirestoreAdapter(now);
  const dispatchStore = createInMemoryMonthlyReportDispatchStore();

  let firstPushDoneResolve;
  const firstPushDone = new Promise((r) => { firstPushDoneResolve = r; });
  let releaseSecondPush;
  const secondPushGate = new Promise((r) => { releaseSecondPush = r; });
  let pushCallCount = 0;

  const cronPush = createE2eAwarePushMessage({
    getStore: () => store,
    fallbackPush: async () => { throw new Error('Should not call real LINE API'); },
    source: 'worker',
    env,
    now,
  });

  const pausingCronPush = async (tenantId, userId, messages, retryKey) => {
    pushCallCount++;
    if (pushCallCount === 2) {
      firstPushDoneResolve();
      await secondPushGate;
    }
    return cronPush(tenantId, userId, messages, retryKey);
  };

  const cronService = createMonthlyReportService({
    getStore: () => store,
    dispatchStore,
    pushMessage: pausingCronPush,
    now,
    env,
    logInfo: () => {},
    logError: () => {},
  });

  const publicApp = createPublicApp({
    getStore: () => store,
    monthlyReportDispatchStore: dispatchStore,
    now,
    env,
    logInfo: () => {},
    logError: () => {},
  });

  const staffToken = issueE2eToken({ secret: TEST_SECRET, sub: STAFF_USER, tenantId: TEST_TENANT, now });

  // Setup: initial reset, then enable monthly push so cron begins delivering to 2 staff users
  await publicApp.request(`/api/liff/${TEST_TENANT}/_e2e/reset`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${staffToken}` },
  });
  await store.setReportSettings(TEST_TENANT, { monthlyPushEnabled: true });

  // Start automatic monthly cron -> sends to staff 1, records staff 1 delivery, then pauses before staff 2!
  const cronPromise = cronService.run({ month: '2026-03' });
  await firstPushDone;

  // Verify staff 1 push & dispatch exist before reset
  assert.equal((await store.listE2ePushLogs(TEST_TENANT)).length, 1);
  assert.ok((await dispatchStore.getDispatch(TEST_TENANT, '2026-03')) !== undefined);

  // Run /_e2e/reset while cron is paused!
  const resetRes = await publicApp.request(`/api/liff/${TEST_TENANT}/_e2e/reset`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${staffToken}` },
  });
  assert.equal(resetRes.status, 200);

  // Resume paused cron -> 2nd push and dispatch writes MUST be aborted cleanly!
  releaseSecondPush();
  const cronSummary = await cronPromise;
  assert.equal(cronSummary.results[0].status, 'skipped');
  assert.equal(cronSummary.results[0].reason, 'push_disabled');
  assert.equal((await store.listE2ePushLogs(TEST_TENANT)).length, 0, 'No 2nd push may be written after reset');
  assert.equal(
    await dispatchStore.getDispatch(TEST_TENANT, '2026-03'),
    undefined,
    'reportDispatches must NOT be recreated after reset',
  );

  // Meanwhile, explicit /_e2e/trigger monthly-report works immediately after /_e2e/reset (even with monthlyPushEnabled=false)!
  const triggerRes = await publicApp.request(`/api/liff/${TEST_TENANT}/_e2e/trigger`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${staffToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ action: 'monthly-report', targetMonth: '2026-03' }),
  });
  assert.equal(triggerRes.status, 200);
  const triggerJson = await triggerRes.json();
  assert.equal(triggerJson.result.sentTenants, 1);
  assert.equal(triggerJson.result.results[0].sentCount, 2);
  assert.equal((await store.listE2ePushLogs(TEST_TENANT)).length, 2);
});

test('Round 3 Regression #3: slot-auto-close, application-timeout, and refill-escalate include resetEpoch in Cloud Tasks IDs to avoid code 6 ALREADY_EXISTS across resets', async () => {
  let clock = new Date('2026-04-01T00:00:00Z'); // 09:00 JST
  const now = () => clock;
  const env = baseStagingE2eEnv();
  const store = createInMemoryFirestoreAdapter(now);

  const seenAutoCloseTaskIds = new Set();
  const seenTimeoutTaskIds = new Set();
  const seenEscalationTaskIds = new Set();
  const duplicateDrops = [];
  const autoCloseTasksByRun = [];
  const timeoutTasksByRun = [];
  const escalationTasksByRun = [];

  const mockEnqueueAutoClose = async (task) => {
    const taskId = slotAutoCloseTaskId(task);
    if (seenAutoCloseTaskIds.has(taskId)) {
      duplicateDrops.push({ kind: 'auto-close', taskId, task });
      return;
    }
    seenAutoCloseTaskIds.add(taskId);
    autoCloseTasksByRun.push({ taskId, task });
  };
  const mockEnqueueTimeout = async (task) => {
    const taskId = applicationTimeoutTaskId(task);
    if (seenTimeoutTaskIds.has(taskId)) {
      duplicateDrops.push({ kind: 'timeout', taskId, task });
      return;
    }
    seenTimeoutTaskIds.add(taskId);
    timeoutTasksByRun.push({ taskId, task });
  };
  const mockEnqueueEscalation = async (task) => {
    const taskId = refillEscalationTaskId(task);
    if (seenEscalationTaskIds.has(taskId)) {
      duplicateDrops.push({ kind: 'escalation', taskId, task });
      return;
    }
    seenEscalationTaskIds.add(taskId);
    escalationTasksByRun.push({ taskId, task });
  };

  const publicApp = createPublicApp({
    getStore: () => store,
    enqueueRefill: async () => {},
    enqueueTimeout: mockEnqueueTimeout,
    enqueueAutoClose: mockEnqueueAutoClose,
    now,
    env,
    logInfo: () => {},
    logError: () => {},
  });

  const worker = createLineWorker(WORKER_QUEUE, {
    getStore: () => store,
    enqueue: async () => {},
    enqueueEscalation: mockEnqueueEscalation,
    enqueueTimeout: mockEnqueueTimeout,
    now,
    env,
    logInfo: () => {},
    logError: () => {},
  });

  const staffToken = issueE2eToken({ secret: TEST_SECRET, sub: STAFF_USER, tenantId: TEST_TENANT, now });
  const customerToken = issueE2eToken({ secret: TEST_SECRET, sub: CUSTOMER_USER_1, tenantId: TEST_TENANT, now });
  const SAME_DATETIME = '2026-04-01T14:00:00+09:00'; // same startAt across both runs!

  const createdSlotIds = [];
  const epochs = [];

  for (let run = 1; run <= 2; run++) {
    const resetJson = await (await publicApp.request(`/api/liff/${TEST_TENANT}/_e2e/reset`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${staffToken}` },
    })).json();
    epochs.push(resetJson.resetEpoch);

    await store.createMenu(TEST_TENANT, 'menu-cut', { name: 'カット', durationMinutes: 60, active: true });

    // Create slot at the EXACT SAME datetime via Admin API -> enqueues slot-auto-close!
    const createSlotRes = await publicApp.request(`/api/liff/${TEST_TENANT}/admin/slots`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${staffToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        date: '2026-04-01',
        time: '14:00',
        durationMinutes: 60,
      }),
    });
    assert.equal(createSlotRes.status, 201);
    const slotId = (await createSlotRes.json()).slot.id;
    createdSlotIds.push(slotId);

    // Also enqueue application-timeout (same slotId + deterministic idempotencyKey -> same applicationId!)
    const applyRes = await publicApp.request(`/api/liff/${TEST_TENANT}/slots/${encodeURIComponent(slotId)}/apply`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${customerToken}`,
        'Content-Type': 'application/json',
        'Idempotency-Key': 'same-e2e-apply-key',
      },
      body: JSON.stringify({
        profile: { customerName: 'テスト太郎', visitType: 'new', menuId: 'menu-cut' },
      }),
    });
    assert.equal(applyRes.status, 201);

    // Also verify refill-escalate task ID incorporates resetEpoch!
    await mockEnqueueEscalation({
      tenantId: TEST_TENANT,
      slotId,
      batchNumber: 1,
      e2eResetEpoch: resetJson.resetEpoch,
    });
  }

  // Same datetime produces the exact same slotId across resets, yet ZERO Cloud Tasks ALREADY_EXISTS drops!
  assert.equal(createdSlotIds[0], createdSlotIds[1], 'Same datetime produces same deterministic slotId');
  assert.equal(duplicateDrops.length, 0, 'Zero Cloud Tasks code 6 ALREADY_EXISTS drops allowed across resets');
  assert.equal(autoCloseTasksByRun.length, 2);
  assert.notEqual(autoCloseTasksByRun[0].taskId, autoCloseTasksByRun[1].taskId);
  assert.equal(autoCloseTasksByRun[0].task.e2eResetEpoch, epochs[0]);
  assert.equal(autoCloseTasksByRun[1].task.e2eResetEpoch, epochs[1]);
  assert.equal(timeoutTasksByRun.length, 2);
  assert.notEqual(timeoutTasksByRun[0].taskId, timeoutTasksByRun[1].taskId);
  assert.equal(escalationTasksByRun.length, 2);
  assert.notEqual(escalationTasksByRun[0].taskId, escalationTasksByRun[1].taskId);

  // Move clock into auto-close window (13:05 JST = 55m before 14:00 JST)
  clock = new Date('2026-04-01T04:05:00Z');

  // Deliver Run 1's STALE slot-auto-close task -> worker returns 204 and leaves Run 2's slot OPEN!
  const staleAutoCloseRes = await worker.request('/internal/slot-auto-close', {
    method: 'POST',
    headers: {
      'X-CloudTasks-QueueName': WORKER_QUEUE,
      'X-CloudTasks-TaskName': autoCloseTasksByRun[0].taskId,
      'X-Refill-Tenant': TEST_TENANT,
      'X-Refill-Slot-Id': encodeURIComponent(createdSlotIds[0]),
      [E2E_RESET_EPOCH_HEADER]: encodeURIComponent(epochs[0]),
    },
  });
  assert.equal(staleAutoCloseRes.status, 204);
  assert.equal((await store.getSlot(TEST_TENANT, createdSlotIds[1]))?.status, 'open');

  // Deliver Run 2's VALID slot-auto-close task -> worker returns 204 and CLOSES Run 2's slot!
  const validAutoCloseRes = await worker.request('/internal/slot-auto-close', {
    method: 'POST',
    headers: {
      'X-CloudTasks-QueueName': WORKER_QUEUE,
      'X-CloudTasks-TaskName': autoCloseTasksByRun[1].taskId,
      'X-Refill-Tenant': TEST_TENANT,
      'X-Refill-Slot-Id': encodeURIComponent(createdSlotIds[1]),
      [E2E_RESET_EPOCH_HEADER]: encodeURIComponent(epochs[1]),
    },
  });
  assert.equal(validAutoCloseRes.status, 204);
  assert.equal((await store.getSlot(TEST_TENANT, createdSlotIds[1]))?.status, 'closed');

  // Verify non-E2E tenant (demo-salon) task IDs remain unchanged without e2eResetEpoch!
  const demoBaseAutoCloseId = slotAutoCloseTaskId({ tenantId: DEMO_TENANT, slotId: 'slot-demo' });
  assert.equal(demoBaseAutoCloseId, slotAutoCloseTaskId({ tenantId: DEMO_TENANT, slotId: 'slot-demo', e2eResetEpoch: undefined }));
});

test('Round 3 Regression #4: Multi-instance Public A close -> Public B /_e2e/reset -> Public A close same slotId records staff push every run', async () => {
  const clock = new Date('2026-04-01T00:00:00Z');
  const now = () => clock;
  const env = baseStagingE2eEnv();
  const sharedStore = createInMemoryFirestoreAdapter(now);

  // Two completely separate Public app instances (distinct in-memory staffNotifier caches) sharing Firestore!
  const publicA = createPublicApp({
    getStore: () => sharedStore,
    now,
    env,
    logInfo: () => {},
    logError: () => {},
  });
  const publicB = createPublicApp({
    getStore: () => sharedStore,
    now,
    env,
    logInfo: () => {},
    logError: () => {},
  });

  const staffToken = issueE2eToken({ secret: TEST_SECRET, sub: STAFF_USER, tenantId: TEST_TENANT, now });
  const SAME_SLOT_ID = 'slot-multi-instance-autoclose';

  // Run 1: Reset via Public B (E1), close slot via Public A -> Public A caches dedupe key under E1
  assert.equal(
    (await publicB.request(`/api/liff/${TEST_TENANT}/_e2e/reset`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${staffToken}` },
    })).status,
    200,
  );
  await sharedStore.createSlot(TEST_TENANT, SAME_SLOT_ID, {
    startAt: new Date('2026-04-01T05:00:00Z'),
    durationMinutes: 60,
  });
  const closeRun1 = await publicA.request(`/api/liff/${TEST_TENANT}/_e2e/trigger`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${staffToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ action: 'slot-auto-close', slotId: SAME_SLOT_ID }),
  });
  assert.equal(closeRun1.status, 200);
  assert.equal((await sharedStore.listE2ePushLogs(TEST_TENANT, { toUserId: STAFF_USER })).length, 1);

  // Run 2: Reset via Public B (E2) — Public A's in-memory cache is NOT touched!
  assert.equal(
    (await publicB.request(`/api/liff/${TEST_TENANT}/_e2e/reset`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${staffToken}` },
    })).status,
    200,
  );
  await sharedStore.createSlot(TEST_TENANT, SAME_SLOT_ID, {
    startAt: new Date('2026-04-01T05:00:00Z'),
    durationMinutes: 60,
  });

  // Close the EXACT SAME slotId via Public A -> must resolve E2 from sharedStore and send 1 staff push!
  const closeRun2 = await publicA.request(`/api/liff/${TEST_TENANT}/_e2e/trigger`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${staffToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ action: 'slot-auto-close', slotId: SAME_SLOT_ID }),
  });
  assert.equal(closeRun2.status, 200);
  assert.equal((await closeRun2.json()).result.status, 'closed');
  assert.equal(
    (await sharedStore.listE2ePushLogs(TEST_TENANT, { toUserId: STAFF_USER })).length,
    1,
    'Public A must record staff push on Run 2 even though /_e2e/reset ran on Public B',
  );
});

test('Round 4 Regression #1: E1 refill-notify pausing right before beginRefillPushAttempt unwinds StaleE2eEpochError to HTTP 204 (never 503) after E2 reset', async () => {
  const clock = new Date('2026-04-01T00:00:00Z');
  const now = () => clock;
  const env = baseStagingE2eEnv();

  const baseStore = createInMemoryFirestoreAdapter(now);
  let pausedResolve;
  let resumeGateResolve;
  const paused = new Promise((r) => { pausedResolve = r; });
  const resumeGate = new Promise((r) => { resumeGateResolve = r; });
  let armed = false;

  const instrumentedStore = new Proxy(baseStore, {
    get(target, prop, receiver) {
      if (prop === 'beginRefillPushAttempt') {
        return async (...args) => {
          if (armed) {
            armed = false;
            pausedResolve();
            await resumeGate;
          }
          return target.beginRefillPushAttempt(...args);
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });

  const publicApp = createPublicApp({
    getStore: () => baseStore,
    now,
    env,
    logInfo: () => {},
    logError: () => {},
  });

  const worker = createLineWorker(WORKER_QUEUE, {
    getStore: () => instrumentedStore,
    enqueue: async () => {},
    enqueueEscalation: async () => {},
    enqueueTimeout: async () => {},
    now,
    env,
    logInfo: () => {},
    logError: () => {},
  });

  const staffToken = issueE2eToken({ secret: TEST_SECRET, sub: STAFF_USER, tenantId: TEST_TENANT, now });
  const SAME_SLOT_ID = 'slot-begin-push-pause';

  // Reset #1 -> E1, seed slot + waitlist
  const reset1 = await (await publicApp.request(`/api/liff/${TEST_TENANT}/_e2e/reset`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${staffToken}` },
  })).json();
  const epoch1 = reset1.resetEpoch;

  await baseStore.createMenu(TEST_TENANT, 'menu-cut', { name: 'カット', durationMinutes: 60, active: true });
  await baseStore.createSlot(TEST_TENANT, SAME_SLOT_ID, {
    startAt: new Date('2026-04-01T05:00:00Z'),
    durationMinutes: 60,
  });
  await baseStore.registerWaitlist(TEST_TENANT, {
    waitlistId: 'wl-1',
    targetDate: '2026-04-01',
    userId: CUSTOMER_USER_1,
    menuId: 'menu-cut',
  });

  // Start E1 refill-notify: passes entry check & acquireRefillDispatch, pauses right before beginRefillPushAttempt
  armed = true;
  const e1Task = {
    tenantId: TEST_TENANT,
    slotId: SAME_SLOT_ID,
    batchNumber: 1,
    resumeTriggerId: epoch1,
    e2eResetEpoch: epoch1,
  };
  const e1Promise = worker.request('/internal/refill-notify', {
    method: 'POST',
    headers: {
      'X-CloudTasks-QueueName': WORKER_QUEUE,
      'X-CloudTasks-TaskName': refillCloudTaskId(e1Task),
      'X-Refill-Tenant': TEST_TENANT,
      'X-Refill-Slot-Id': encodeURIComponent(SAME_SLOT_ID),
      'X-Refill-Batch': '1',
      'X-Refill-Resume-Trigger': encodeURIComponent(epoch1),
      [E2E_RESET_EPOCH_HEADER]: encodeURIComponent(epoch1),
    },
  });

  await paused;

  // Reset #2 -> E2 & re-register SAME_SLOT_ID + waitlist
  const reset2 = await (await publicApp.request(`/api/liff/${TEST_TENANT}/_e2e/reset`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${staffToken}` },
  })).json();
  assert.notEqual(reset2.resetEpoch, epoch1);

  await baseStore.createMenu(TEST_TENANT, 'menu-cut', { name: 'カット', durationMinutes: 60, active: true });
  await baseStore.createSlot(TEST_TENANT, SAME_SLOT_ID, {
    startAt: new Date('2026-04-01T05:00:00Z'),
    durationMinutes: 60,
  });
  await baseStore.registerWaitlist(TEST_TENANT, {
    waitlistId: 'wl-2',
    targetDate: '2026-04-01',
    userId: CUSTOMER_USER_2,
    menuId: 'menu-cut',
  });

  // Resume E1 -> MUST return HTTP 204 (NOT 503!) and leave E2 e2ePushLogs empty
  resumeGateResolve();
  const e1Res = await e1Promise;
  assert.equal(e1Res.status, 204, 'StaleE2eEpochError in beginRefillPushAttempt must return 204, not 503');
  assert.equal((await baseStore.listE2ePushLogs(TEST_TENANT)).length, 0);
});

test('Round 4 Regression #2: E1 slot-auto-close pausing right after closeSlot cannot poison E2 StaffNotifier dedupe key, so genuine E2 slot-auto-close still records 1 staff push', async () => {
  const clock = new Date('2026-04-01T04:05:00Z'); // inside auto-close window for 14:00 JST (05:00Z)
  const now = () => clock;
  const env = baseStagingE2eEnv();

  const baseStore = createInMemoryFirestoreAdapter(now);
  let pausedResolve;
  let resumeGateResolve;
  const paused = new Promise((r) => { pausedResolve = r; });
  const resumeGate = new Promise((r) => { resumeGateResolve = r; });
  let armClosePause = false;

  const instrumentedStore = new Proxy(baseStore, {
    get(target, prop, receiver) {
      if (prop === 'closeSlot') {
        return async (...args) => {
          const result = await target.closeSlot(...args);
          if (armClosePause) {
            armClosePause = false;
            pausedResolve();
            await resumeGate;
          }
          return result;
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });

  const publicApp = createPublicApp({
    getStore: () => baseStore,
    now,
    env,
    logInfo: () => {},
    logError: () => {},
  });

  const worker = createLineWorker(WORKER_QUEUE, {
    getStore: () => instrumentedStore,
    enqueue: async () => {},
    enqueueEscalation: async () => {},
    enqueueTimeout: async () => {},
    now,
    env,
    logInfo: () => {},
    logError: () => {},
  });

  const staffToken = issueE2eToken({ secret: TEST_SECRET, sub: STAFF_USER, tenantId: TEST_TENANT, now });
  const SAME_SLOT_ID = 'slot-autoclose-dedupe-race';

  // Reset #1 -> E1, seed slot inside auto-close window
  const reset1 = await (await publicApp.request(`/api/liff/${TEST_TENANT}/_e2e/reset`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${staffToken}` },
  })).json();
  const epoch1 = reset1.resetEpoch;

  await baseStore.createSlot(TEST_TENANT, SAME_SLOT_ID, {
    startAt: new Date('2026-04-01T05:00:00Z'),
    durationMinutes: 60,
  });

  // Fire E1 slot-auto-close -> completes closeSlot, then pauses right before StaffNotifier.notify!
  armClosePause = true;
  const e1Task = { tenantId: TEST_TENANT, slotId: SAME_SLOT_ID, e2eResetEpoch: epoch1 };
  const e1Promise = worker.request('/internal/slot-auto-close', {
    method: 'POST',
    headers: {
      'X-CloudTasks-QueueName': WORKER_QUEUE,
      'X-CloudTasks-TaskName': slotAutoCloseTaskId(e1Task),
      'X-Refill-Tenant': TEST_TENANT,
      'X-Refill-Slot-Id': encodeURIComponent(SAME_SLOT_ID),
      [E2E_RESET_EPOCH_HEADER]: encodeURIComponent(epoch1),
    },
  });

  await paused;

  // Reset #2 -> E2 & re-register SAME_SLOT_ID
  const reset2 = await (await publicApp.request(`/api/liff/${TEST_TENANT}/_e2e/reset`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${staffToken}` },
  })).json();
  const epoch2 = reset2.resetEpoch;
  assert.notEqual(epoch1, epoch2);

  await baseStore.createSlot(TEST_TENANT, SAME_SLOT_ID, {
    startAt: new Date('2026-04-01T05:00:00Z'),
    durationMinutes: 60,
  });

  // Resume E1 -> StaffNotifier detects E1 !== E2 before touching dedupe set (or rolls back) -> HTTP 204, 0 pushes!
  resumeGateResolve();
  const e1Res = await e1Promise;
  assert.equal(e1Res.status, 204);
  assert.equal((await baseStore.listE2ePushLogs(TEST_TENANT)).length, 0);

  // Now run the genuine E2 slot-auto-close on the SAME worker instance -> MUST record 1 staff push!
  const e2Task = { tenantId: TEST_TENANT, slotId: SAME_SLOT_ID, e2eResetEpoch: epoch2 };
  const e2Res = await worker.request('/internal/slot-auto-close', {
    method: 'POST',
    headers: {
      'X-CloudTasks-QueueName': WORKER_QUEUE,
      'X-CloudTasks-TaskName': slotAutoCloseTaskId(e2Task),
      'X-Refill-Tenant': TEST_TENANT,
      'X-Refill-Slot-Id': encodeURIComponent(SAME_SLOT_ID),
      [E2E_RESET_EPOCH_HEADER]: encodeURIComponent(epoch2),
    },
  });
  assert.equal(e2Res.status, 204);
  assert.equal((await baseStore.getSlot(TEST_TENANT, SAME_SLOT_ID))?.status, 'closed');
  const e2StaffLogs = await baseStore.listE2ePushLogs(TEST_TENANT, { toUserId: STAFF_USER });
  assert.equal(
    e2StaffLogs.length,
    1,
    'Genuine E2 slot-auto-close MUST record 1 staff push (E1 must not poison E2 dedupe key)',
  );
});

test('Round 5 Regression: StaffNotifier releases dedupe key when all staff push deliveries fail so subsequent retry with same key succeeds', async () => {
  const clock = new Date('2026-04-01T00:00:00Z');
  const now = () => clock;
  const env = baseStagingE2eEnv();
  const store = createInMemoryFirestoreAdapter(now);
  await store.resetTenantForE2e(TEST_TENANT);
  const currentEpoch = await store.getE2eResetEpoch(TEST_TENANT);

  let pushAttempts = 0;
  const errors = [];
  const notifier = createStaffNotifier({
    pushMessage: async (tenantId, userId, messages, retryKey) => {
      pushAttempts++;
      if (pushAttempts === 1) {
        throw new Error('transient network error on first attempt');
      }
      return store.recordE2ePushLog(tenantId, {
        toUserId: userId,
        messages: JSON.parse(JSON.stringify(messages)),
        ...(retryKey ? { retryKey } : {}),
        createdAt: now(),
        source: 'public',
      });
    },
    resolveResetEpoch: async () => currentEpoch ?? null,
    env,
    logError: (msg) => { errors.push(msg); },
  });

  const event = {
    type: 'slot_auto_closed',
    startAt: new Date('2026-04-01T05:00:00Z'),
    durationMinutes: 60,
    applicantCount: 0,
  };
  const dedupeKey = 'slot_auto_closed:slot-transient-fail';

  // 1st call: single staff recipient fails with normal error -> logged, does NOT throw, releases seenKeys!
  await notifier.notify(TEST_TENANT, event, { dedupeKey });
  assert.equal(pushAttempts, 1);
  assert.equal(errors.length, 1);
  assert.equal((await store.listE2ePushLogs(TEST_TENANT, { toUserId: STAFF_USER })).length, 0);

  // 2nd call with the EXACT SAME dedupeKey -> must retry and succeed (1 push recorded)!
  await notifier.notify(TEST_TENANT, event, { dedupeKey });
  assert.equal(pushAttempts, 2);
  assert.equal((await store.listE2ePushLogs(TEST_TENANT, { toUserId: STAFF_USER })).length, 1);

  // 3rd call after success -> deduped cleanly (still 2 attempts, 1 push)!
  await notifier.notify(TEST_TENANT, event, { dedupeKey });
  assert.equal(pushAttempts, 2);
  assert.equal((await store.listE2ePushLogs(TEST_TENANT, { toUserId: STAFF_USER })).length, 1);
});

test('PR #182 Round 2 Regression: /_e2e/trigger refill-escalate preserves active worker lease with busy and succeeds after completeRefillDispatch commits applied=true', async () => {
  const clock = new Date('2026-04-01T00:00:00Z');
  const now = () => clock;
  const env = baseStagingE2eEnv();
  const baseStore = createInMemoryFirestoreAdapter(now);
  await baseStore.resetTenantForE2e(TEST_TENANT);
  const currentEpoch = await baseStore.getE2eResetEpoch(TEST_TENANT);

  // Set up menu, date-waitlist customer 1, flex-waitlist customer 2, and open slot.
  await baseStore.createMenu(TEST_TENANT, 'menu-1', { name: 'カット', durationMinutes: 60, active: true });
  await baseStore.upsertWaitlistProfile(TEST_TENANT, CUSTOMER_USER_1, {
    customerName: 'テスト花子',
    visitType: 'returning',
    menuId: 'menu-1',
  });
  await baseStore.registerWaitlist(TEST_TENANT, {
    waitlistId: 'wl-1',
    targetDate: '2026-04-02',
    userId: CUSTOMER_USER_1,
    menuId: 'menu-1',
  });
  await baseStore.saveProfileAndFlexWaitlist(
    TEST_TENANT,
    CUSTOMER_USER_2,
    { customerName: 'テスト太郎', visitType: 'new', menuId: 'menu-1' },
    ['weekday_morning', 'weekday_afternoon', 'weekday_evening', 'holiday_morning', 'holiday_afternoon', 'holiday_evening'],
    now(),
  );
  const slotId = '2026-04-02-0600';
  await baseStore.createSlot(TEST_TENANT, slotId, {
    startAt: new Date('2026-04-02T01:00:00Z'), // 10:00 JST
    durationMinutes: 60,
    status: 'open',
  });

  // Pause worker right before completeRefillDispatch so push log is visible while lease is still active.
  let enteredCompleteResolve;
  const enteredComplete = new Promise((r) => { enteredCompleteResolve = r; });
  let releaseCompleteResolve;
  const releaseComplete = new Promise((r) => { releaseCompleteResolve = r; });
  const completeResults = [];

  const wrappedStore = new Proxy(baseStore, {
    get(target, prop, receiver) {
      if (prop === 'completeRefillDispatch') {
        return async (...args) => {
          enteredCompleteResolve();
          await releaseComplete;
          const res = await target.completeRefillDispatch(...args);
          completeResults.push(res);
          return res;
        };
      }
      const val = Reflect.get(target, prop, receiver);
      return typeof val === 'function' ? val.bind(target) : val;
    },
  });

  const enqueuedRefills = [];
  const publicApp = createPublicApp({
    getStore: () => wrappedStore,
    enqueueRefill: async (task) => { enqueuedRefills.push(task); },
    enqueueTimeout: async () => {},
    enqueueAutoClose: async () => {},
    now,
    env,
  });
  const workerApp = createLineWorker(WORKER_QUEUE, {
    getStore: () => wrappedStore,
    enqueue: async (task) => { enqueuedRefills.push(task); },
    enqueueEscalation: async () => {},
    enqueueTimeout: async () => {},
    now,
    env,
  });

  const staffToken = issueE2eToken({ secret: TEST_SECRET, sub: STAFF_USER, tenantId: TEST_TENANT, now });
  const batch1Task = {
    tenantId: TEST_TENANT,
    slotId,
    batchNumber: 1,
    resumeTriggerId: currentEpoch,
    e2eResetEpoch: currentEpoch,
  };
  const workerPromise = workerApp.request('/internal/refill-notify', {
    method: 'POST',
    headers: {
      'X-CloudTasks-QueueName': WORKER_QUEUE,
      'X-CloudTasks-TaskName': refillCloudTaskId(batch1Task),
      'X-Refill-Tenant': TEST_TENANT,
      'X-Refill-Slot-Id': encodeURIComponent(slotId),
      'X-Refill-Batch': '1',
      'X-Refill-Resume-Trigger': encodeURIComponent(currentEpoch),
      [E2E_RESET_EPOCH_HEADER]: encodeURIComponent(currentEpoch),
    },
  });

  await enteredComplete;

  // Push log for Customer 1 is already captured, while completeRefillDispatch has NOT committed yet!
  const logsDuringLease = await baseStore.listE2ePushLogs(TEST_TENANT, { toUserId: CUSTOMER_USER_1 });
  assert.equal(logsDuringLease.length, 1);
  const dispatchBefore = await baseStore.getRefillDispatch(
    TEST_TENANT,
    refillTaskId({ tenantId: TEST_TENANT, slotId, batchNumber: 1 }),
  );
  assert.ok(dispatchBefore && dispatchBefore.dispatchedAt === undefined);
  const originalLeaseUntilMs = dispatchBefore.leaseUntil.getTime();

  // Calling /_e2e/trigger refill-escalate while lease is active MUST return busy and MUST NOT clobber leaseUntil!
  const busyRes = await publicApp.request(`/api/liff/${TEST_TENANT}/_e2e/trigger`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${staffToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ action: 'refill-escalate', slotId }),
  });
  assert.equal(busyRes.status, 200);
  const busyJson = await readJson(busyRes);
  assert.equal(busyJson.ok, true);
  assert.equal(busyJson.result.status, 'busy');
  assert.equal(busyJson.evaluatedAt, clock.toISOString());
  assert.equal(enqueuedRefills.length, 0, 'Must not enqueue batch 2 while batch 1 lease is active');

  const dispatchAfterBusy = await baseStore.getRefillDispatch(
    TEST_TENANT,
    refillTaskId({ tenantId: TEST_TENANT, slotId, batchNumber: 1 }),
  );
  assert.equal(
    dispatchAfterBusy.leaseUntil.getTime(),
    originalLeaseUntilMs,
    'Active leaseUntil must remain untouched when refill-escalate returns busy',
  );

  // Release completeRefillDispatch -> worker MUST commit applied: true and return HTTP 204!
  releaseCompleteResolve();
  const workerRes = await workerPromise;
  assert.equal(workerRes.status, 204);
  assert.equal(completeResults.length, 1);
  assert.equal(completeResults[0].applied, true, 'Original worker completeRefillDispatch must commit applied: true');

  // Now refill-escalate MUST succeed, expose evaluatedAt at candidate evaluation time, and enqueue batch 2!
  const escalateRes = await publicApp.request(`/api/liff/${TEST_TENANT}/_e2e/trigger`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${staffToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ action: 'refill-escalate', slotId }),
  });
  assert.equal(escalateRes.status, 200);
  const escalateJson = await readJson(escalateRes);
  assert.equal(escalateJson.ok, true);
  assert.equal(escalateJson.evaluatedAt, clock.toISOString());
  assert.equal(escalateJson.result.status, 'enqueued');
  assert.equal(escalateJson.result.batchNumber, 2);
  assert.equal(enqueuedRefills.length, 1);
});

test('PR #182 Round 4 Regression: /_e2e/trigger refill-escalate returns evaluatedAt matching candidate evaluation timestamp even if clock advances before HTTP response', async () => {
  let currentNow = new Date('2026-12-18T14:50:00.000Z'); // 2026-12-18 23:50:00 JST
  const now = () => currentNow;
  const env = baseStagingE2eEnv();
  const baseStore = createInMemoryFirestoreAdapter(now);

  await baseStore.resetTenantForE2e(TEST_TENANT);
  const currentEpoch = await baseStore.getE2eResetEpoch(TEST_TENANT);

  await baseStore.createMenu(TEST_TENANT, 'menu-1', { name: 'カット', durationMinutes: 60, active: true });
  await baseStore.upsertWaitlistProfile(TEST_TENANT, CUSTOMER_USER_1, {
    customerName: 'テスト花子',
    visitType: 'returning',
    menuId: 'menu-1',
  });
  await baseStore.registerWaitlist(TEST_TENANT, {
    waitlistId: 'wl-r4-1',
    targetDate: '2026-12-19',
    userId: CUSTOMER_USER_1,
    menuId: 'menu-1',
  });
  await baseStore.saveProfileAndFlexWaitlist(
    TEST_TENANT,
    CUSTOMER_USER_2,
    { customerName: 'テスト太郎', visitType: 'new', menuId: 'menu-1' },
    ['weekday_morning', 'weekday_afternoon', 'weekday_evening', 'holiday_morning', 'holiday_afternoon', 'holiday_evening'],
    now(),
  );
  const slotId = '2026-12-19-0500';
  await baseStore.createSlot(TEST_TENANT, slotId, {
    startAt: new Date('2026-12-19T05:00:00.000Z'), // 2026-12-19 14:00 JST
    durationMinutes: 60,
    status: 'open',
  });

  // Simulate clock crossing JST midnight between candidate evaluation (23:59:55 JST) and response serialization (00:00:05 JST)
  let advanceAfterEval = false;
  const wrappedStore = new Proxy(baseStore, {
    get(target, prop, receiver) {
      if (prop === 'listActiveFlexWaitlistsByBand') {
        return async (...args) => {
          const res = await target.listActiveFlexWaitlistsByBand(...args);
          if (advanceAfterEval) {
            currentNow = new Date('2026-12-18T15:00:05.000Z'); // 2026-12-19 00:00:05 JST
          }
          return res;
        };
      }
      const val = Reflect.get(target, prop, receiver);
      return typeof val === 'function' ? val.bind(target) : val;
    },
  });

  const enqueuedRefills = [];
  const publicApp = createPublicApp({
    getStore: () => wrappedStore,
    enqueueRefill: async (task) => { enqueuedRefills.push(task); },
    enqueueTimeout: async () => {},
    enqueueAutoClose: async () => {},
    now,
    env,
  });
  const workerApp = createLineWorker(WORKER_QUEUE, {
    getStore: () => wrappedStore,
    enqueue: async (task) => { enqueuedRefills.push(task); },
    enqueueEscalation: async () => {},
    enqueueTimeout: async () => {},
    now,
    env,
  });

  const batch1Task = {
    tenantId: TEST_TENANT,
    slotId,
    batchNumber: 1,
    resumeTriggerId: currentEpoch,
    e2eResetEpoch: currentEpoch,
  };
  const workerRes = await workerApp.request('/internal/refill-notify', {
    method: 'POST',
    headers: {
      'X-CloudTasks-QueueName': WORKER_QUEUE,
      'X-CloudTasks-TaskName': refillCloudTaskId(batch1Task),
      'X-Refill-Tenant': TEST_TENANT,
      'X-Refill-Slot-Id': encodeURIComponent(slotId),
      'X-Refill-Batch': '1',
      'X-Refill-Resume-Trigger': encodeURIComponent(currentEpoch),
      [E2E_RESET_EPOCH_HEADER]: encodeURIComponent(currentEpoch),
    },
  });
  assert.equal(workerRes.status, 204);

  // Move clock to 2026-12-18 23:59:55 JST right before refill-escalate
  currentNow = new Date('2026-12-18T14:59:55.000Z');
  const staffToken = issueE2eToken({ secret: TEST_SECRET, sub: STAFF_USER, tenantId: TEST_TENANT, now });

  advanceAfterEval = true;
  const res = await publicApp.request(`/api/liff/${TEST_TENANT}/_e2e/trigger`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${staffToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ action: 'refill-escalate', slotId }),
  });
  assert.equal(res.status, 200);
  const json = await readJson(res);
  assert.equal(json.ok, true);
  assert.equal(json.result.status, 'enqueued');
  assert.equal(
    json.evaluatedAt,
    '2026-12-18T14:59:55.000Z',
    'evaluatedAt must reflect the exact server timestamp used during candidate evaluation, not post-evaluation clock',
  );
  assert.equal(currentNow.toISOString(), '2026-12-18T15:00:05.000Z');
});
