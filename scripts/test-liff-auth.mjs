import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { inspect } from 'node:util';
import { test } from 'node:test';
import { Hono } from 'hono';

import {
  LiffConfigError,
  buildLiffAdminReviewUrl,
  buildLiffAdminUrl,
  buildLiffApplyUrl,
  buildLiffCustomerManageUrl,
  buildLiffCustomerRegisterUrl,
  buildLiffUrl,
  buildTenantLiffUrl,
  extractLoginChannelIdFromLiffId,
  getLiffId,
  getLoginChannelId,
  isValidLiffId,
  isValidLoginChannelId,
  liffIdEnvKey,
  loginChannelIdEnvKey,
  resolveLiffConfig,
  tryResolveLiffConfig,
} from '../dist/services/liff-config.js';
import {
  DEFAULT_LINE_VERIFY_TIMEOUT_MS,
  LINE_OAUTH_VERIFY_URL,
  getLiffAuth,
  isAuthorizedStaff,
  parseBearerToken,
  requireLiffAuth,
  requireStaffAuth,
  verifyLiffIdToken,
} from '../dist/services/liff-auth.js';

const DEFAULT_LIFF_ID = '1657000001-DefAult1';
const SHOP_A_LIFF_ID = '2001234567-ShopALiff';
const SHOP_B_LIFF_ID = '2009876543-ShopBLiff';
const SHOP_B_OVERRIDE_CHANNEL = '2009999999';

function createBaseEnv() {
  return {
    LINE_LIFF_ID: DEFAULT_LIFF_ID,
    LINE_STAFF_USER_IDS: 'Ustaff-default',
    LINE_TENANT_LIFF_ID_SHOP_A: SHOP_A_LIFF_ID,
    LINE_TENANT_STAFF_USER_IDS_SHOP_A: 'Ustaff-shop-a, Ustaff-shop-a-2',
    LINE_TENANT_LIFF_ID_SHOP_B: `  ${SHOP_B_LIFF_ID}  `,
    LINE_TENANT_LOGIN_CHANNEL_ID_SHOP_B: ` ${SHOP_B_OVERRIDE_CHANNEL} `,
    LINE_TENANT_STAFF_USER_IDS_SHOP_B: 'Ustaff-shop-b',
  };
}

function captureConsole() {
  const records = [];
  const methods = ['log', 'info', 'warn', 'error', 'debug'];
  const originals = new Map();
  for (const method of methods) {
    originals.set(method, console[method]);
    console[method] = (...args) => {
      records.push(args.map((arg) => (typeof arg === 'string' ? arg : inspect(arg, { showHidden: true }))).join(' '));
    };
  }
  return {
    records,
    restore() {
      for (const [method, fn] of originals.entries()) {
        console[method] = fn;
      }
    },
  };
}

test('liff-config resolves default and tenant LIFF IDs and login channel IDs (auto-extract and override)', () => {
  const env = {
    ...createBaseEnv(),
    LINE_TENANT_LIFF_ID_DEMO_SALON_2: '2005551234-Demo_Salon-2',
    LINE_TENANT_LOGIN_CHANNEL_ID_DEMO_SALON_2: '   ',
  };

  assert.equal(liffIdEnvKey('default'), 'LINE_LIFF_ID');
  assert.equal(liffIdEnvKey('shop-a'), 'LINE_TENANT_LIFF_ID_SHOP_A');
  assert.equal(loginChannelIdEnvKey('default'), 'LINE_LOGIN_CHANNEL_ID');
  assert.equal(loginChannelIdEnvKey('shop-a'), 'LINE_TENANT_LOGIN_CHANNEL_ID_SHOP_A');

  assert.deepEqual(resolveLiffConfig('default', env), {
    tenantId: 'default',
    liffId: DEFAULT_LIFF_ID,
    loginChannelId: '1657000001',
  });
  assert.deepEqual(resolveLiffConfig('shop-a', env), {
    tenantId: 'shop-a',
    liffId: SHOP_A_LIFF_ID,
    loginChannelId: '2001234567',
  });
  assert.deepEqual(resolveLiffConfig('shop-b', env), {
    tenantId: 'shop-b',
    liffId: SHOP_B_LIFF_ID,
    loginChannelId: SHOP_B_OVERRIDE_CHANNEL,
  });
  // Whitespace-only override falls back to leading digits of LIFF ID.
  assert.deepEqual(resolveLiffConfig('demo-salon-2', env), {
    tenantId: 'demo-salon-2',
    liffId: '2005551234-Demo_Salon-2',
    loginChannelId: '2005551234',
  });

  // Explicit default override works.
  const defaultOverrideEnv = {
    ...env,
    LINE_LOGIN_CHANNEL_ID: '1999888777',
  };
  assert.equal(getLiffId('default', defaultOverrideEnv), DEFAULT_LIFF_ID);
  assert.equal(getLoginChannelId('default', defaultOverrideEnv), '1999888777');
});

test('liff-config rejects invalid tenants, missing LIFF IDs, and malformed IDs safely', () => {
  const secretValue = `bad-${randomUUID()}`;
  const env = {
    ...createBaseEnv(),
    LINE_TENANT_LIFF_ID_BLANK: '   ',
    LINE_TENANT_LIFF_ID_BAD_FORMAT: secretValue,
    LINE_TENANT_LIFF_ID_BAD_CHANNEL: '2001234567-ValidSuffix',
    LINE_TENANT_LOGIN_CHANNEL_ID_BAD_CHANNEL: secretValue,
  };

  for (const invalidTenant of ['', 'Shop-a', 'shop_a', '1shop', '-shop', 'shop-a\n', '../shop', 'a'.repeat(49)]) {
    const res = tryResolveLiffConfig(invalidTenant, env);
    assert.equal(res.ok, false);
    assert.equal(res.kind, 'invalid_tenant');
    assert.throws(
      () => resolveLiffConfig(invalidTenant, env),
      (err) => err instanceof LiffConfigError && err.kind === 'invalid_tenant',
    );
  }

  for (const missingTenant of ['unknown-shop', 'blank']) {
    const res = tryResolveLiffConfig(missingTenant, env);
    assert.equal(res.ok, false);
    assert.equal(res.kind, 'missing_liff_id');
    assert.throws(
      () => resolveLiffConfig(missingTenant, env),
      (err) => err instanceof LiffConfigError && err.kind === 'missing_liff_id',
    );
  }

  // Named tenant never falls back to default, and default never falls back to named tenant.
  assert.equal(tryResolveLiffConfig('default', { LINE_TENANT_LIFF_ID_SHOP_A: SHOP_A_LIFF_ID }).kind, 'missing_liff_id');

  const badFormat = tryResolveLiffConfig('bad-format', env);
  assert.equal(badFormat.ok, false);
  assert.equal(badFormat.kind, 'invalid_liff_id');
  assert.equal(badFormat.message.includes(secretValue), false);

  const badChannel = tryResolveLiffConfig('bad-channel', env);
  assert.equal(badChannel.ok, false);
  assert.equal(badChannel.kind, 'invalid_login_channel_id');
  assert.equal(badChannel.message.includes(secretValue), false);

  for (const malformedLiffId of [
    '',
    '1234567890',
    '1234567890-',
    '-AbCdEfGh',
    'abc-AbCdEfGh',
    '1234567890-abc/def',
    '1234567890-abc?x=1',
    '1234567890-abc#frag',
    '1234567890-abc def',
    '1234567890-abc\n',
  ]) {
    assert.equal(isValidLiffId(malformedLiffId), false);
    assert.equal(extractLoginChannelIdFromLiffId(malformedLiffId), null);
  }

  for (const malformedChannelId of ['', 'abc', '1234-5678', '1234 ', '1234\n']) {
    assert.equal(isValidLoginChannelId(malformedChannelId), false);
  }
});

test('liff-config builds all 5 LIFF URL patterns with proper URLSearchParams encoding', () => {
  const env = createBaseEnv();

  assert.equal(
    buildLiffCustomerRegisterUrl(SHOP_A_LIFF_ID),
    `https://liff.line.me/${SHOP_A_LIFF_ID}?tab=register`,
  );
  assert.equal(
    buildLiffCustomerManageUrl(SHOP_A_LIFF_ID),
    `https://liff.line.me/${SHOP_A_LIFF_ID}?tab=manage`,
  );
  assert.equal(
    buildLiffApplyUrl(SHOP_A_LIFF_ID, 'slot-2026-12-20-1400'),
    `https://liff.line.me/${SHOP_A_LIFF_ID}?view=apply&slotId=slot-2026-12-20-1400`,
  );
  assert.equal(
    buildLiffAdminUrl(SHOP_A_LIFF_ID),
    `https://liff.line.me/${SHOP_A_LIFF_ID}?view=admin`,
  );
  assert.equal(
    buildLiffAdminReviewUrl(SHOP_A_LIFF_ID, 'slot-1', 'app-9'),
    `https://liff.line.me/${SHOP_A_LIFF_ID}?view=admin-review&slotId=slot-1&applicationId=app-9`,
  );

  // Encodes special characters safely without parameter injection.
  const encodedApply = buildLiffUrl(SHOP_A_LIFF_ID, {
    view: 'apply',
    slotId: 'slot&view=admin#frag?x=1 枠',
  });
  const parsedApply = new URL(encodedApply);
  assert.equal(parsedApply.origin, 'https://liff.line.me');
  assert.equal(parsedApply.pathname, `/${SHOP_A_LIFF_ID}`);
  assert.equal(parsedApply.searchParams.get('view'), 'apply');
  assert.equal(parsedApply.searchParams.get('slotId'), 'slot&view=admin#frag?x=1 枠');

  const encodedReview = buildTenantLiffUrl(
    'shop-b',
    { view: 'admin-review', slotId: 'a&b=c', applicationId: 'id/1?k=v' },
    env,
  );
  const parsedReview = new URL(encodedReview);
  assert.equal(parsedReview.pathname, `/${SHOP_B_LIFF_ID}`);
  assert.equal(parsedReview.searchParams.get('view'), 'admin-review');
  assert.equal(parsedReview.searchParams.get('slotId'), 'a&b=c');
  assert.equal(parsedReview.searchParams.get('applicationId'), 'id/1?k=v');

  // Union variants through buildLiffUrl.
  assert.equal(buildLiffUrl(DEFAULT_LIFF_ID, { view: 'register' }), `https://liff.line.me/${DEFAULT_LIFF_ID}?tab=register`);
  assert.equal(buildLiffUrl(DEFAULT_LIFF_ID, { view: 'manage' }), `https://liff.line.me/${DEFAULT_LIFF_ID}?tab=manage`);
  assert.equal(buildLiffUrl(DEFAULT_LIFF_ID, { view: 'admin' }), `https://liff.line.me/${DEFAULT_LIFF_ID}?view=admin`);
  assert.equal(
    buildLiffAdminUrl(SHOP_A_LIFF_ID, 'report'),
    `https://liff.line.me/${SHOP_A_LIFF_ID}?view=admin&section=report`,
  );
  assert.equal(
    buildLiffUrl(DEFAULT_LIFF_ID, { view: 'admin', section: 'report' }),
    `https://liff.line.me/${DEFAULT_LIFF_ID}?view=admin&section=report`,
  );
  assert.equal(
    buildTenantLiffUrl('shop-a', { view: 'admin', section: 'report' }, env),
    `https://liff.line.me/${SHOP_A_LIFF_ID}?view=admin&section=report`,
  );

  // Rejects invalid LIFF ID and empty/invalid params.
  assert.throws(
    () => buildLiffCustomerRegisterUrl('invalid-liff-id'),
    (err) => err instanceof LiffConfigError && err.kind === 'invalid_liff_id',
  );
  assert.throws(
    () => buildLiffApplyUrl(SHOP_A_LIFF_ID, '   '),
    (err) => err instanceof LiffConfigError && err.kind === 'invalid_url_param',
  );
  assert.throws(
    () => buildLiffAdminReviewUrl(SHOP_A_LIFF_ID, 'slot-1', ''),
    (err) => err instanceof LiffConfigError && err.kind === 'invalid_url_param',
  );
  assert.throws(
    () => buildLiffAdminUrl(SHOP_A_LIFF_ID, 'unknown'),
    (err) => err instanceof LiffConfigError && err.kind === 'invalid_url_param',
  );
});

test('parseBearerToken parses valid Bearer headers and rejects malformed headers', () => {
  assert.equal(parseBearerToken('Bearer abc.def.ghi'), 'abc.def.ghi');
  assert.equal(parseBearerToken('bearer abc.def.ghi'), 'abc.def.ghi');
  assert.equal(parseBearerToken('Bearer   tok-123'), 'tok-123');

  for (const invalid of [
    undefined,
    '',
    '   ',
    'Basic dXNlcjpwYXNz',
    'Bearer',
    'Bearer ',
    'Bearer   ',
    'Bearer tok1 tok2',
    'Bearer tok\n',
    'tok-without-scheme',
  ]) {
    assert.equal(parseBearerToken(invalid), null);
  }
});

test('verifyLiffIdToken sends form-urlencoded POST with redirect: error and timeout signal', async () => {
  assert.equal(DEFAULT_LINE_VERIFY_TIMEOUT_MS, 10_000);
  const calls = [];
  const token = `jwt.${randomUUID()}.sig`;
  const userId = `U${randomUUID().replaceAll('-', '')}`;

  const result = await verifyLiffIdToken({
    idToken: token,
    clientId: '2001234567',
    fetch: async (url, init) => {
      calls.push({ url: url.href, init });
      return new Response(
        JSON.stringify({
          iss: 'https://access.line.me',
          sub: userId,
          aud: '2001234567',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    },
  });

  assert.deepEqual(result, { ok: true, userId });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, LINE_OAUTH_VERIFY_URL);
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(calls[0].init.redirect, 'error');
  assert.equal(calls[0].init.headers['Content-Type'], 'application/x-www-form-urlencoded');
  assert.ok(calls[0].init.signal instanceof AbortSignal);
  assert.equal(calls[0].init.signal.aborted, false);

  const sentParams = new URLSearchParams(calls[0].init.body);
  assert.equal(sentParams.get('id_token'), token);
  assert.equal(sentParams.get('client_id'), '2001234567');
});

test('verifyLiffIdToken handles non-200, aud mismatch, missing sub, invalid JSON, network error, and timeout', async () => {
  const token = `jwt.${randomUUID()}`;

  // Non-200 (expired token)
  const expired = await verifyLiffIdToken({
    idToken: token,
    clientId: '2001234567',
    fetch: async () => new Response(JSON.stringify({ error: 'invalid_request', error_description: 'IdToken expired.' }), { status: 400 }),
  });
  assert.deepEqual(expired, { ok: false, reason: 'invalid_token' });

  // aud mismatch
  const audMismatch = await verifyLiffIdToken({
    idToken: token,
    clientId: '2001234567',
    fetch: async () => new Response(JSON.stringify({ sub: 'U1234', aud: '9999999999' }), { status: 200 }),
  });
  assert.deepEqual(audMismatch, { ok: false, reason: 'client_id_mismatch' });

  // Missing / blank sub
  for (const body of [{}, { sub: '' }, { sub: '   ' }, { sub: 12345 }, null, []]) {
    const missingSub = await verifyLiffIdToken({
      idToken: token,
      clientId: '2001234567',
      fetch: async () => new Response(JSON.stringify(body), { status: 200 }),
    });
    assert.deepEqual(missingSub, { ok: false, reason: 'invalid_response' });
  }

  // Non-JSON 200 response
  const invalidJson = await verifyLiffIdToken({
    idToken: token,
    clientId: '2001234567',
    fetch: async () => new Response('not-json', { status: 200 }),
  });
  assert.deepEqual(invalidJson, { ok: false, reason: 'invalid_response' });

  // Network / redirect error
  const networkErr = await verifyLiffIdToken({
    idToken: token,
    clientId: '2001234567',
    fetch: async () => {
      throw new TypeError('Failed to fetch');
    },
  });
  assert.deepEqual(networkErr, { ok: false, reason: 'network_error' });

  // Timeout aborts signal even when mocked fetch never settles
  let capturedSignal;
  const timedOut = await verifyLiffIdToken({
    idToken: token,
    clientId: '2001234567',
    timeoutMs: 15,
    fetch: (_url, init) => {
      capturedSignal = init.signal;
      return new Promise(() => {});
    },
  });
  assert.deepEqual(timedOut, { ok: false, reason: 'timeout' });
  assert.equal(capturedSignal.aborted, true);

  // Invalid timeoutMs throws RangeError
  for (const badTimeout of [0, -10, 1.5, Number.NaN]) {
    assert.throws(
      () => verifyLiffIdToken({ idToken: token, clientId: '2001234567', timeoutMs: badTimeout }),
      RangeError,
    );
  }
});

test('requireLiffAuth and requireStaffAuth enforce auth, tenant config, and cross-tenant staff isolation', async () => {
  const env = {
    ...createBaseEnv(),
    LINE_TENANT_LIFF_ID_BROKEN_SHOP: 'not-a-valid-liff-id',
  };

  const verifyCalls = [];
  const tokenMap = new Map([
    ['tok-customer-a', { status: 200, body: { sub: 'Ucust-a', aud: '2001234567' } }],
    ['tok-staff-a', { status: 200, body: { sub: 'Ustaff-shop-a', aud: '2001234567' } }],
    ['tok-staff-b', { status: 200, body: { sub: 'Ustaff-shop-b', aud: SHOP_B_OVERRIDE_CHANNEL } }],
    ['tok-staff-a-on-b', { status: 200, body: { sub: 'Ustaff-shop-a', aud: SHOP_B_OVERRIDE_CHANNEL } }],
    ['tok-staff-default', { status: 200, body: { sub: 'Ustaff-default', aud: '1657000001' } }],
    ['tok-expired', { status: 400, body: { error: 'invalid_request', error_description: 'IdToken expired.' } }],
    ['tok-no-sub', { status: 200, body: { aud: '2001234567' } }],
  ]);

  const mockFetch = async (_url, init) => {
    const params = new URLSearchParams(init.body);
    const idToken = params.get('id_token');
    const clientId = params.get('client_id');
    verifyCalls.push({ idToken, clientId, redirect: init.redirect });
    const entry = tokenMap.get(idToken);
    if (!entry) {
      return new Response(JSON.stringify({ error: 'invalid_request' }), { status: 400 });
    }
    return new Response(JSON.stringify(entry.body), {
      status: entry.status,
      headers: { 'Content-Type': 'application/json' },
    });
  };

  const app = new Hono();
  app.use('/api/liff/:tenantId/*', requireLiffAuth({ env, fetch: mockFetch }));
  app.use('/api/liff/:tenantId/admin/*', requireStaffAuth({ env }));

  app.get('/api/liff/:tenantId/me', (c) => {
    const auth = getLiffAuth(c);
    return c.json({
      tenantId: auth?.tenantId,
      userId: auth?.userId,
      liffId: auth?.liffId,
      loginChannelId: auth?.loginChannelId,
      isStaff: auth?.isStaff,
      liffUserIdVar: c.get('liffUserId'),
      tenantIdVar: c.get('tenantId'),
    });
  });

  app.get('/api/liff/:tenantId/admin/summary', (c) => {
    const auth = getLiffAuth(c);
    return c.json({ ok: true, tenantId: auth?.tenantId, staff: auth?.userId });
  });

  // 1. Customer auth succeeds on shop-a
  const customerRes = await app.request('/api/liff/shop-a/me', {
    headers: { Authorization: 'Bearer tok-customer-a' },
  });
  assert.equal(customerRes.status, 200);
  assert.deepEqual(await customerRes.json(), {
    tenantId: 'shop-a',
    userId: 'Ucust-a',
    liffId: SHOP_A_LIFF_ID,
    loginChannelId: '2001234567',
    isStaff: false,
    liffUserIdVar: 'Ucust-a',
    tenantIdVar: 'shop-a',
  });

  // 2. Customer accessing admin endpoint -> 403
  const customerAdminRes = await app.request('/api/liff/shop-a/admin/summary', {
    headers: { Authorization: 'Bearer tok-customer-a' },
  });
  assert.equal(customerAdminRes.status, 403);
  assert.equal(customerAdminRes.headers.get('cache-control'), 'no-store');
  assert.equal(customerAdminRes.headers.get('x-content-type-options'), 'nosniff');

  // 3. Registered staff for shop-a -> 200
  const staffARes = await app.request('/api/liff/shop-a/admin/summary', {
    headers: { Authorization: 'Bearer tok-staff-a' },
  });
  assert.equal(staffARes.status, 200);
  assert.deepEqual(await staffARes.json(), { ok: true, tenantId: 'shop-a', staff: 'Ustaff-shop-a' });

  // 4. Registered staff for shop-b (with overridden loginChannelId) -> 200
  const staffBRes = await app.request('/api/liff/shop-b/admin/summary', {
    headers: { Authorization: 'Bearer tok-staff-b' },
  });
  assert.equal(staffBRes.status, 200);
  assert.deepEqual(await staffBRes.json(), { ok: true, tenantId: 'shop-b', staff: 'Ustaff-shop-b' });

  // 5. Cross-tenant isolation: shop-a staff user ID presenting valid shop-b token -> 403 on shop-b!
  const crossTenantRes = await app.request('/api/liff/shop-b/admin/summary', {
    headers: { Authorization: 'Bearer tok-staff-a-on-b' },
  });
  assert.equal(crossTenantRes.status, 403);
  assert.equal(isAuthorizedStaff('shop-a', 'Ustaff-shop-a', env), true);
  assert.equal(isAuthorizedStaff('shop-b', 'Ustaff-shop-a', env), false);
  assert.equal(isAuthorizedStaff('default', 'Ustaff-shop-a', env), false);
  assert.equal(isAuthorizedStaff('shop-a', 'Ustaff-default', env), false);

  // 6. Default tenant staff succeeds on default
  const defaultStaffRes = await app.request('/api/liff/default/admin/summary', {
    headers: { Authorization: 'Bearer tok-staff-default' },
  });
  assert.equal(defaultStaffRes.status, 200);

  // 7. Missing / malformed Authorization -> 401 without calling LINE verify
  const callsBeforeAuthErrors = verifyCalls.length;
  for (const headers of [{}, { Authorization: 'Basic abc' }, { Authorization: 'Bearer ' }]) {
    const res = await app.request('/api/liff/shop-a/me', { headers });
    assert.equal(res.status, 401);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  }
  assert.equal(verifyCalls.length, callsBeforeAuthErrors);

  // 8. Expired token / missing sub / aud mismatch -> 401
  for (const tok of ['tok-expired', 'tok-no-sub', 'tok-staff-b']) {
    const res = await app.request('/api/liff/shop-a/me', {
      headers: { Authorization: `Bearer ${tok}` },
    });
    assert.equal(res.status, 401);
  }

  // 9. Invalid tenant ID -> 400 without calling LINE verify
  const callsBeforeTenantErrors = verifyCalls.length;
  const invalidTenantRes = await app.request('/api/liff/INVALID_TENANT/me', {
    headers: { Authorization: 'Bearer tok-customer-a' },
  });
  assert.equal(invalidTenantRes.status, 400);

  // 10. Unconfigured tenant -> 404 without calling LINE verify
  const missingTenantRes = await app.request('/api/liff/unknown-shop/me', {
    headers: { Authorization: 'Bearer tok-customer-a' },
  });
  assert.equal(missingTenantRes.status, 404);

  // 11. Misconfigured tenant (invalid LIFF ID in env) -> 503 without calling LINE verify
  const brokenTenantRes = await app.request('/api/liff/broken-shop/me', {
    headers: { Authorization: 'Bearer tok-customer-a' },
  });
  assert.equal(brokenTenantRes.status, 503);
  assert.equal(verifyCalls.length, callsBeforeTenantErrors);
});

test('requireStaffAuth fails closed (401) when requireLiffAuth did not run and blocks tenant mismatch (403)', async () => {
  const env = createBaseEnv();

  const noAuthApp = new Hono();
  noAuthApp.use('/admin/*', requireStaffAuth({ env }));
  noAuthApp.get('/admin/summary', (c) => c.json({ ok: true }));

  const noAuthRes = await noAuthApp.request('/admin/summary');
  assert.equal(noAuthRes.status, 401);

  const mismatchApp = new Hono();
  mismatchApp.use('/api/liff/:tenantId/admin/*', async (c, next) => {
    // Simulate auth context belonging to shop-a while route targets shop-b
    c.set('liffAuth', {
      tenantId: 'shop-a',
      userId: 'Ustaff-shop-a',
      liffId: SHOP_A_LIFF_ID,
      loginChannelId: '2001234567',
      isStaff: true,
    });
    await next();
  });
  mismatchApp.use('/api/liff/:tenantId/admin/*', requireStaffAuth({ env }));
  mismatchApp.get('/api/liff/:tenantId/admin/summary', (c) => c.json({ ok: true }));

  const mismatchRes = await mismatchApp.request('/api/liff/shop-b/admin/summary');
  assert.equal(mismatchRes.status, 403);
});

test('no ID token, LINE response body, or userId (sub) is ever logged or leaked in error responses', async () => {
  const env = createBaseEnv();
  const secretToken = `SECRET_TOKEN_${randomUUID()}`;
  const secretSub = `U_SECRET_SUB_${randomUUID()}`;
  const secretLineBody = `SECRET_LINE_BODY_${randomUUID()}`;
  const sensitiveValues = [secretToken, secretSub, secretLineBody];

  const consoleCapture = captureConsole();
  const responseBodies = [];
  try {
    // Case 1: Successful customer auth & forbidden staff route (sub must not be logged or in 403 body)
    const okApp = new Hono();
    okApp.use('/api/liff/:tenantId/*', requireLiffAuth({
      env,
      fetch: async () => new Response(
        JSON.stringify({ sub: secretSub, aud: '2001234567', note: secretLineBody }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    }));
    okApp.use('/api/liff/:tenantId/admin/*', requireStaffAuth({ env }));
    okApp.get('/api/liff/:tenantId/me', (c) => c.json({ ok: true }));
    okApp.get('/api/liff/:tenantId/admin/summary', (c) => c.json({ ok: true }));

    const okRes = await okApp.request('/api/liff/shop-a/me', {
      headers: { Authorization: `Bearer ${secretToken}` },
    });
    assert.equal(okRes.status, 200);
    responseBodies.push(await okRes.text());

    const forbiddenRes = await okApp.request('/api/liff/shop-a/admin/summary', {
      headers: { Authorization: `Bearer ${secretToken}` },
    });
    assert.equal(forbiddenRes.status, 403);
    responseBodies.push(await forbiddenRes.text());

    // Case 2: LINE 400 error returning sensitive body
    const err400App = new Hono();
    err400App.use('/api/liff/:tenantId/*', requireLiffAuth({
      env,
      fetch: async () => new Response(
        JSON.stringify({ error: 'invalid_request', error_description: `${secretLineBody} ${secretToken} ${secretSub}` }),
        { status: 400 },
      ),
    }));
    err400App.get('/api/liff/:tenantId/me', (c) => c.json({ ok: true }));
    const err400Res = await err400App.request('/api/liff/shop-a/me', {
      headers: { Authorization: `Bearer ${secretToken}` },
    });
    assert.equal(err400Res.status, 401);
    responseBodies.push(await err400Res.text());

    // Case 3: Network exception containing sensitive text
    const netErrApp = new Hono();
    netErrApp.use('/api/liff/:tenantId/*', requireLiffAuth({
      env,
      fetch: async () => {
        throw new Error(`network failure ${secretToken} ${secretLineBody} ${secretSub}`);
      },
    }));
    netErrApp.get('/api/liff/:tenantId/me', (c) => c.json({ ok: true }));
    const netErrRes = await netErrApp.request('/api/liff/shop-a/me', {
      headers: { Authorization: `Bearer ${secretToken}` },
    });
    assert.equal(netErrRes.status, 401);
    responseBodies.push(await netErrRes.text());

    // Case 4: Timeout
    const timeoutApp = new Hono();
    timeoutApp.use('/api/liff/:tenantId/*', requireLiffAuth({
      env,
      timeoutMs: 10,
      fetch: () => new Promise(() => {}),
    }));
    timeoutApp.get('/api/liff/:tenantId/me', (c) => c.json({ ok: true }));
    const timeoutRes = await timeoutApp.request('/api/liff/shop-a/me', {
      headers: { Authorization: `Bearer ${secretToken}` },
    });
    assert.equal(timeoutRes.status, 401);
    responseBodies.push(await timeoutRes.text());

    // Case 5: Invalid JSON 200 containing sensitive body
    const badJsonApp = new Hono();
    badJsonApp.use('/api/liff/:tenantId/*', requireLiffAuth({
      env,
      fetch: async () => new Response(`${secretLineBody} ${secretSub} ${secretToken}`, { status: 200 }),
    }));
    badJsonApp.get('/api/liff/:tenantId/me', (c) => c.json({ ok: true }));
    const badJsonRes = await badJsonApp.request('/api/liff/shop-a/me', {
      headers: { Authorization: `Bearer ${secretToken}` },
    });
    assert.equal(badJsonRes.status, 401);
    responseBodies.push(await badJsonRes.text());
  } finally {
    consoleCapture.restore();
  }

  const allLogs = consoleCapture.records.join('\n');
  const allBodies = responseBodies.join('\n');
  for (const secret of sensitiveValues) {
    assert.equal(allLogs.includes(secret), false, 'Sensitive value leaked to console logs');
    assert.equal(allBodies.includes(secret), false, 'Sensitive value leaked to HTTP response body');
  }
});
