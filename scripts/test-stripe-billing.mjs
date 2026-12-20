import assert from 'node:assert/strict';
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import {
  createFirestoreAdapter,
  createInMemoryFirestoreAdapter,
  evaluateBillingSignupLinkEligibility,
} from '../dist/data/firestore-adapter.js';
import { createPublicApp } from '../dist/index.js';
import {
  canTenantPostSlots,
  createFetchStripeBillingClient,
  formatThanksReferenceCode,
  mapStripeSubscriptionStatus,
  parseSafeHttpsOrigin,
  resolveBillingPublicOrigin,
  resolveStripeBillingConfig,
  resolvePlanTypeWithConfidence,
  isSelfServeCheckoutEnabled,
  signStripeWebhookPayload,
  StripeApiError,
  verifyStripeWebhookSignature,
} from '../dist/services/stripe-billing.js';
import { linkBillingToTenant, runCli as runLinkCli } from './link-billing-tenant.mjs';
import { runCli as runCheckoutLinkCli } from './create-checkout-link.mjs';

const TEST_SECRET_KEY = 'sk_test_mock_key_000001';
const TEST_WEBHOOK_SECRET = 'whsec_test_mock_sig_000002';
const TEST_PRICE_MONTHLY = 'price_test_monthly_2980';
const TEST_PRICE_YEARLY = 'price_test_yearly_29800';
const TEST_EMAIL = 'owner-secret-pii@example.salon.jp';
const TEST_STORE_NAME = '秘密の美容室テスト店舗';

const BASE_NOW = new Date('2026-12-20T01:00:00.000Z');
const BASE_NOW_SEC = Math.floor(BASE_NOW.getTime() / 1000);

function baseEnv(overrides = {}) {
  return {
    APP_ENV: 'staging',
    LP_SITE_URL: 'https://akiume.sagaraka.jp',
    STRIPE_SECRET_KEY: TEST_SECRET_KEY,
    STRIPE_WEBHOOK_SECRET: TEST_WEBHOOK_SECRET,
    STRIPE_PRICE_ID_MONTHLY: TEST_PRICE_MONTHLY,
    STRIPE_PRICE_ID_YEARLY: TEST_PRICE_YEARLY,
    LINE_TENANT_LIFF_ID_SALON_A: '2000000000-SalonALiffId',
    LINE_TENANT_STAFF_USER_IDS_SALON_A: 'U_STAFF_A',
    ...overrides,
  };
}

function createMockStripeClient({
  subscriptions = new Map(),
  failNextGetSubscription = false,
} = {}) {
  const calls = {
    createCheckoutSession: [],
    createBillingPortalSession: [],
    getSubscription: [],
    updateSubscriptionMetadata: [],
  };
  let shouldFailGetSub = failNextGetSubscription;
  let sessionSeq = 1;

  const client = {
    calls,
    subscriptions,
    setFailNextGetSubscription(flag) {
      shouldFailGetSub = flag;
    },
    async createCheckoutSession(params) {
      calls.createCheckoutSession.push(params);
      const id = `cs_test_mocksession000${String(sessionSeq++).padStart(4, '0')}`;
      return {
        id,
        url: `https://checkout.stripe.com/c/pay/${id}`,
      };
    },
    async createBillingPortalSession(params) {
      calls.createBillingPortalSession.push(params);
      return {
        url: `https://billing.stripe.com/p/session/bps_test_${params.customerId}`,
      };
    },
    async getSubscription(subscriptionId) {
      calls.getSubscription.push(subscriptionId);
      if (shouldFailGetSub) {
        shouldFailGetSub = false;
        throw new StripeApiError('http_error', 502, true);
      }
      const sub = subscriptions.get(subscriptionId);
      if (!sub) {
        throw new StripeApiError('http_error', 404, false);
      }
      return structuredClone(sub);
    },
    async updateSubscriptionMetadata(subscriptionId, metadata) {
      calls.updateSubscriptionMetadata.push({ subscriptionId, metadata });
      const existing = subscriptions.get(subscriptionId) ?? {
        id: subscriptionId,
        customerId: 'cus_test_default',
        status: 'trialing',
        priceId: TEST_PRICE_MONTHLY,
        trialEnd: new Date('2027-01-19T01:00:00.000Z'),
        currentPeriodEnd: new Date('2027-01-19T01:00:00.000Z'),
        cancelAtPeriodEnd: false,
        metadataTenantId: null,
        metadataPlanType: 'monthly',
      };
      const updated = {
        ...existing,
        ...(metadata.tenantId ? { metadataTenantId: metadata.tenantId } : {}),
        ...(metadata.planType ? { metadataPlanType: metadata.planType } : {}),
      };
      subscriptions.set(subscriptionId, updated);
      return structuredClone(updated);
    },
  };
  return client;
}

function createTestVerifyToken() {
  return async ({ idToken }) => {
    if (idToken === 'staff-token') {
      return { ok: true, userId: 'U_STAFF_A', authSource: 'liff' };
    }
    if (idToken === 'customer-token') {
      return { ok: true, userId: 'U_CUST_1', authSource: 'liff' };
    }
    return { ok: false, reason: 'invalid_token' };
  };
}

function assertNoSecretsOrPii(strings, extraForbidden = []) {
  const joined = strings.join('\n');
  const forbidden = [
    TEST_SECRET_KEY,
    TEST_WEBHOOK_SECRET,
    TEST_EMAIL,
    TEST_STORE_NAME,
    'v1=',
    ...extraForbidden,
  ];
  for (const needle of forbidden) {
    assert.equal(
      joined.includes(needle),
      false,
      `Output/logs must NOT contain sensitive value: ${needle}`,
    );
  }
}

test('canTenantPostSlots and mapStripeSubscriptionStatus follow finalized owner billing policy', () => {
  assert.equal(canTenantPostSlots(null), true);
  assert.equal(canTenantPostSlots(undefined), true);
  assert.equal(canTenantPostSlots({ status: 'unbilled' }), true);
  assert.equal(canTenantPostSlots({ status: 'trialing' }), true);
  assert.equal(canTenantPostSlots({ status: 'active' }), true);
  assert.equal(canTenantPostSlots({ status: 'past_due' }), false);
  assert.equal(canTenantPostSlots({ status: 'unpaid' }), false);
  assert.equal(canTenantPostSlots({ status: 'canceled' }), false);

  assert.equal(mapStripeSubscriptionStatus('trialing'), 'trialing');
  assert.equal(mapStripeSubscriptionStatus('active'), 'active');
  assert.equal(mapStripeSubscriptionStatus('past_due'), 'past_due');
  assert.equal(mapStripeSubscriptionStatus('unpaid'), 'unpaid');
  assert.equal(mapStripeSubscriptionStatus('canceled'), 'canceled');
  assert.equal(mapStripeSubscriptionStatus('incomplete'), 'past_due');
  assert.equal(mapStripeSubscriptionStatus('incomplete_expired'), 'canceled');
  assert.equal(mapStripeSubscriptionStatus('paused'), 'past_due');
  assert.equal(mapStripeSubscriptionStatus('unknown_future_state'), 'past_due');

  assert.equal(formatThanksReferenceCode('cs_test_abcdef1234567890'), 'REF-34567890');
  assert.equal(formatThanksReferenceCode('cs_live_XYZ987654321'), 'REF-87654321');
  assert.equal(formatThanksReferenceCode('<script>alert(1)</script>'), null);
  assert.equal(formatThanksReferenceCode('cs_test_short'), null);
  assert.equal(formatThanksReferenceCode('not-a-session'), null);
});

test('verifyStripeWebhookSignature validates HMAC-SHA256, timingSafeEqual, and timestamp tolerance', () => {
  const payload = JSON.stringify({ id: 'evt_test_12345678', type: 'invoice.paid' });
  const sig = signStripeWebhookPayload(payload, TEST_WEBHOOK_SECRET, BASE_NOW_SEC);

  assert.deepEqual(
    verifyStripeWebhookSignature({
      rawBody: payload,
      signatureHeader: sig,
      webhookSecret: TEST_WEBHOOK_SECRET,
      nowSeconds: BASE_NOW_SEC + 120,
    }),
    { ok: true, timestamp: BASE_NOW_SEC },
  );

  // Supports multiple v1 signatures during secret rotation
  const rotatedSig = `t=${BASE_NOW_SEC},v1=${'0'.repeat(64)},${sig.split(',')[1]}`;
  assert.equal(
    verifyStripeWebhookSignature({
      rawBody: payload,
      signatureHeader: rotatedSig,
      webhookSecret: TEST_WEBHOOK_SECRET,
      nowSeconds: BASE_NOW_SEC,
    }).ok,
    true,
  );

  // Missing header
  assert.deepEqual(
    verifyStripeWebhookSignature({
      rawBody: payload,
      signatureHeader: undefined,
      webhookSecret: TEST_WEBHOOK_SECRET,
      nowSeconds: BASE_NOW_SEC,
    }),
    { ok: false, reason: 'missing_header' },
  );

  // Invalid timestamp format
  assert.deepEqual(
    verifyStripeWebhookSignature({
      rawBody: payload,
      signatureHeader: `t=abc,v1=${'a'.repeat(64)}`,
      webhookSecret: TEST_WEBHOOK_SECRET,
      nowSeconds: BASE_NOW_SEC,
    }),
    { ok: false, reason: 'invalid_header' },
  );

  // Expired timestamp (> 300s)
  assert.deepEqual(
    verifyStripeWebhookSignature({
      rawBody: payload,
      signatureHeader: sig,
      webhookSecret: TEST_WEBHOOK_SECRET,
      nowSeconds: BASE_NOW_SEC + 301,
    }),
    { ok: false, reason: 'timestamp_out_of_range' },
  );

  // Tampered body
  assert.deepEqual(
    verifyStripeWebhookSignature({
      rawBody: payload + ' ',
      signatureHeader: sig,
      webhookSecret: TEST_WEBHOOK_SECRET,
      nowSeconds: BASE_NOW_SEC,
    }),
    { ok: false, reason: 'signature_mismatch' },
  );

  // Bad hex v1
  assert.deepEqual(
    verifyStripeWebhookSignature({
      rawBody: payload,
      signatureHeader: `t=${BASE_NOW_SEC},v1=zzzz`,
      webhookSecret: TEST_WEBHOOK_SECRET,
      nowSeconds: BASE_NOW_SEC,
    }),
    { ok: false, reason: 'signature_mismatch' },
  );
});

test('createFetchStripeBillingClient sends properly encoded Stripe API requests and never leaks secrets on errors', async () => {
  const requests = [];
  const mockFetch = async (url, init) => {
    requests.push({ url, method: init.method, headers: init.headers, body: init.body });
    if (url.endsWith('/checkout/sessions')) {
      return new Response(
        JSON.stringify({
          id: 'cs_test_fetchclient01',
          url: 'https://checkout.stripe.com/c/pay/cs_test_fetchclient01',
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (url.endsWith('/billing_portal/sessions')) {
      return new Response(
        JSON.stringify({ url: 'https://billing.stripe.com/p/session/bps_123' }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    return new Response(
      JSON.stringify({ error: { message: `Sensitive raw Stripe error ${TEST_EMAIL} ${TEST_SECRET_KEY}` } }),
      { status: 500, headers: { 'content-type': 'application/json' } },
    );
  };

  const client = createFetchStripeBillingClient({
    secretKey: TEST_SECRET_KEY,
    fetch: mockFetch,
  });

  const checkout = await client.createCheckoutSession({
    priceId: TEST_PRICE_MONTHLY,
    planType: 'monthly',
    trialPeriodDays: 30,
    successUrl: 'https://akiume.sagaraka.jp/signup/thanks?session_id={CHECKOUT_SESSION_ID}',
    cancelUrl: 'https://akiume.sagaraka.jp/#pricing',
    collectStoreName: true,
    storeName: 'サロン花',
  });

  assert.equal(checkout.id, 'cs_test_fetchclient01');
  assert.equal(checkout.url, 'https://checkout.stripe.com/c/pay/cs_test_fetchclient01');

  const req0 = requests[0];
  assert.equal(req0.url, 'https://api.stripe.com/v1/checkout/sessions');
  assert.equal(req0.headers.Authorization, `Bearer ${TEST_SECRET_KEY}`);
  assert.equal(req0.headers['Content-Type'], 'application/x-www-form-urlencoded');
  const form = new URLSearchParams(req0.body);
  assert.equal(form.get('mode'), 'subscription');
  assert.equal(form.get('line_items[0][price]'), TEST_PRICE_MONTHLY);
  assert.equal(form.get('subscription_data[trial_period_days]'), '30');
  assert.equal(form.get('payment_method_collection'), 'always');
  assert.equal(form.get('custom_fields[0][key]'), 'store_name');
  assert.equal(form.get('custom_fields[0][optional]'), 'false');
  assert.equal(form.get('custom_fields[0][text][default_value]'), 'サロン花');

  const portal = await client.createBillingPortalSession({
    customerId: 'cus_test_1',
    returnUrl: 'https://liff.line.me/2000000000-SalonALiffId?view=admin',
  });
  assert.equal(portal.url, 'https://billing.stripe.com/p/session/bps_123');

  await assert.rejects(
    () => client.getSubscription('sub_test_fail'),
    (err) => {
      assert.ok(err instanceof StripeApiError);
      assert.equal(err.status, 500);
      assert.equal(err.retryable, true);
      assert.equal(err.message.includes(TEST_EMAIL), false);
      assert.equal(err.message.includes(TEST_SECRET_KEY), false);
      return true;
    },
  );
});

test('POST /api/billing/checkout creates 30-day trial sessions for monthly/yearly, rejects monitor/invalid plans, and returns 503 when unconfigured', async () => {
  const store = createInMemoryFirestoreAdapter(() => BASE_NOW);
  const mockStripe = createMockStripeClient();
  const logs = [];
  const app = createPublicApp({
    getStore: () => store,
    stripeClient: mockStripe,
    env: baseEnv(),
    now: () => BASE_NOW,
    logInfo: (m) => logs.push(m),
    logError: (m) => logs.push(m),
  });

  // Monthly with storeName
  const monthlyRes = await app.request('https://akiume.sagaraka.jp/api/billing/checkout', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ plan: 'monthly', storeName: `  ${TEST_STORE_NAME}  ` }),
  });
  assert.equal(monthlyRes.status, 200);
  const monthlyJson = await monthlyRes.json();
  assert.match(monthlyJson.url, /^https:\/\/checkout\.stripe\.com\//);
  assert.match(monthlyJson.sessionId, /^cs_test_/);
  assert.equal(mockStripe.calls.createCheckoutSession[0].priceId, TEST_PRICE_MONTHLY);
  assert.equal(mockStripe.calls.createCheckoutSession[0].trialPeriodDays, 30);
  assert.equal(mockStripe.calls.createCheckoutSession[0].collectStoreName, true);
  assert.equal(mockStripe.calls.createCheckoutSession[0].storeName, TEST_STORE_NAME);
  assert.equal(
    mockStripe.calls.createCheckoutSession[0].successUrl,
    'https://akiume.sagaraka.jp/signup/thanks?session_id={CHECKOUT_SESSION_ID}',
  );
  assert.equal(
    mockStripe.calls.createCheckoutSession[0].cancelUrl,
    'https://akiume.sagaraka.jp/#pricing',
  );

  // Yearly without storeName
  const yearlyRes = await app.request('https://akiume.sagaraka.jp/api/billing/checkout', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ plan: 'yearly' }),
  });
  assert.equal(yearlyRes.status, 200);
  assert.equal(mockStripe.calls.createCheckoutSession[1].priceId, TEST_PRICE_YEARLY);
  assert.equal(mockStripe.calls.createCheckoutSession[1].trialPeriodDays, 30);

  // Reject monitor plan on public checkout API
  const monitorRes = await app.request('https://akiume.sagaraka.jp/api/billing/checkout', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ plan: 'monitor' }),
  });
  assert.equal(monitorRes.status, 400);
  assert.equal((await monitorRes.json()).error, 'invalid_plan');

  // Reject unknown plan, invalid JSON, overly long storeName
  const unknownRes = await app.request('https://akiume.sagaraka.jp/api/billing/checkout', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ plan: 'enterprise' }),
  });
  assert.equal(unknownRes.status, 400);

  const badJsonRes = await app.request('https://akiume.sagaraka.jp/api/billing/checkout', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{not-json',
  });
  assert.equal(badJsonRes.status, 400);

  const longStoreRes = await app.request('https://akiume.sagaraka.jp/api/billing/checkout', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ plan: 'monthly', storeName: 'あ'.repeat(81) }),
  });
  assert.equal(longStoreRes.status, 400);
  assert.equal((await longStoreRes.json()).error, 'invalid_store_name');

  // Unconfigured Stripe env -> 503
  const unconfiguredApp = createPublicApp({
    getStore: () => store,
    env: { APP_ENV: 'staging' },
    now: () => BASE_NOW,
  });
  const unconfRes = await unconfiguredApp.request('https://akiume.sagaraka.jp/api/billing/checkout', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ plan: 'monthly' }),
  });
  assert.equal(unconfRes.status, 503);
  assert.equal((await unconfRes.json()).error, 'billing_not_configured');

  assertNoSecretsOrPii(logs);
});

test('GET /signup/thanks renders WhatYa page with strict security headers, always noindex even in prod, official LINE CTA, safe ref code, and XSS protection', async () => {
  const store = createInMemoryFirestoreAdapter(() => BASE_NOW);
  const prodApp = createPublicApp({
    getStore: () => store,
    env: {
      APP_ENV: 'prod',
      LP_SITE_URL: 'https://akiume.sagaraka.jp',
    },
    now: () => BASE_NOW,
  });

  // 1) Valid session_id in prod -> still noindex, shows REF code & default LINE link
  const validRes = await prodApp.request(
    'https://akiume.sagaraka.jp/signup/thanks?session_id=cs_live_1234567890abcdef',
  );
  assert.equal(validRes.status, 200);
  assert.equal(validRes.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(validRes.headers.get('x-frame-options'), 'DENY');
  assert.equal(validRes.headers.get('referrer-policy'), 'strict-origin-when-cross-origin');
  assert.equal(validRes.headers.get('cache-control'), 'no-store');
  assert.equal(validRes.headers.get('x-robots-tag'), 'noindex, nofollow');
  assert.match(validRes.headers.get('content-security-policy') ?? '', /script-src 'self'/);

  const validHtml = await validRes.text();
  assert.ok(validHtml.includes('<meta name="robots" content="noindex, nofollow">'));
  assert.ok(validHtml.includes('30日間無料お試しのお申し込みを受け付けました'));
  assert.ok(validHtml.includes('href="https://lin.ee/vywUXpXy"'));
  assert.ok(validHtml.includes('@575jzzcj'));
  assert.ok(validHtml.includes('店舗名とメニュー表のスクショを送るだけで初期設定を運営が代行します'));
  assert.ok(validHtml.includes('REF-90ABCDEF'));
  assert.equal(validHtml.includes('cs_live_1234567890abcdef'), false, 'Must not reflect raw session_id');
  assert.equal(/<script\b/i.test(validHtml), false);
  assert.equal(/<style\b/i.test(validHtml), false);
  assert.equal(/refill-ai/i.test(validHtml), false);

  // 2) Malicious / XSS session_id -> completely ignored, not reflected
  const xssRes = await prodApp.request(
    'https://akiume.sagaraka.jp/signup/thanks?session_id=%3Cscript%3Ealert(1)%3C%2Fscript%3E',
  );
  assert.equal(xssRes.status, 200);
  const xssHtml = await xssRes.text();
  assert.equal(xssHtml.includes('data-thanks-reference'), false);
  assert.equal(xssHtml.includes('alert(1)'), false);

  // 3) Invalid LP_OFFICIAL_LINE_URL -> safe fallback to default https://lin.ee/vywUXpXy
  const badLineEnvApp = createPublicApp({
    getStore: () => store,
    env: {
      APP_ENV: 'prod',
      LP_OFFICIAL_LINE_URL: 'javascript:alert(1)',
    },
  });
  const badLineRes = await badLineEnvApp.request('https://akiume.sagaraka.jp/signup/thanks');
  const badLineHtml = await badLineRes.text();
  assert.ok(badLineHtml.includes('href="https://lin.ee/vywUXpXy"'));
  assert.equal(badLineHtml.includes('javascript:'), false);

  // 4) Valid custom https LP_OFFICIAL_LINE_URL -> used
  const customLineApp = createPublicApp({
    getStore: () => store,
    env: {
      APP_ENV: 'staging',
      LP_OFFICIAL_LINE_URL: 'https://lin.ee/customTestLink',
    },
  });
  const customLineHtml = await (await customLineApp.request('https://akiume.sagaraka.jp/signup/thanks')).text();
  assert.ok(customLineHtml.includes('href="https://lin.ee/customTestLink"'));
});

test('POST /webhook/stripe verifies signatures, preserves LINE /webhook 404, enforces idempotency & retry recovery, syncs all 5 events, prevents out-of-order rollback, and logs zero PII/secrets', async () => {
  const store = createInMemoryFirestoreAdapter(() => BASE_NOW);
  const mockStripe = createMockStripeClient();
  const logs = [];
  const app = createPublicApp({
    getStore: () => store,
    stripeClient: mockStripe,
    env: baseEnv(),
    now: () => BASE_NOW,
    logInfo: (m) => logs.push(m),
    logError: (m) => logs.push(m),
  });

  // LINE webhook routes MUST remain 404
  assert.equal((await app.request('https://akiume.sagaraka.jp/webhook', { method: 'POST' })).status, 404);
  assert.equal((await app.request('https://akiume.sagaraka.jp/webhook/line', { method: 'POST' })).status, 404);
  assert.equal((await app.request('https://akiume.sagaraka.jp/webhook/line/salon-a', { method: 'POST' })).status, 404);

  // Unconfigured webhook secret -> 503
  const unconfApp = createPublicApp({
    getStore: () => store,
    env: { APP_ENV: 'staging' },
  });
  assert.equal((await unconfApp.request('https://akiume.sagaraka.jp/webhook/stripe', { method: 'POST', body: '{}' })).status, 503);

  async function postWebhook(eventObj, { tamperSig = false, timestamp = BASE_NOW_SEC } = {}) {
    const rawBody = JSON.stringify(eventObj);
    let sig = signStripeWebhookPayload(rawBody, TEST_WEBHOOK_SECRET, timestamp);
    if (tamperSig) {
      sig = sig.replace(/v1=[0-9a-f]/, (m) => (m.endsWith('0') ? 'v1=1' : 'v1=0'));
    }
    return app.request('https://akiume.sagaraka.jp/webhook/stripe', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'stripe-signature': sig,
      },
      body: rawBody,
    });
  }

  // Tampered signature -> 400
  const badSigRes = await postWebhook({ id: 'evt_test_badsig001', type: 'invoice.paid', data: { object: {} } }, { tamperSig: true });
  assert.equal(badSigRes.status, 400);

  // Expired timestamp -> 400
  const expiredRes = await postWebhook(
    { id: 'evt_test_expired01', type: 'invoice.paid', data: { object: {} } },
    { timestamp: BASE_NOW_SEC - 305 },
  );
  assert.equal(expiredRes.status, 400);

  // Prepare subscription in mock Stripe
  const trialEndSec = Math.floor(new Date('2027-01-19T01:00:00.000Z').getTime() / 1000);
  const nextPeriodEndSec = Math.floor(new Date('2027-02-19T01:00:00.000Z').getTime() / 1000);
  mockStripe.subscriptions.set('sub_test_001', {
    id: 'sub_test_001',
    customerId: 'cus_test_001',
    status: 'trialing',
    priceId: TEST_PRICE_MONTHLY,
    trialEnd: new Date(trialEndSec * 1000),
    currentPeriodEnd: new Date(trialEndSec * 1000),
    cancelAtPeriodEnd: false,
    metadataTenantId: null,
    metadataPlanType: 'monthly',
  });

  // Event 1: checkout.session.completed (transient failure on first try -> 503 -> retry succeeds!)
  const checkoutEvent = {
    id: 'evt_test_checkout_001',
    type: 'checkout.session.completed',
    created: BASE_NOW_SEC,
    data: {
      object: {
        id: 'cs_test_unlinked0001',
        customer: 'cus_test_001',
        subscription: 'sub_test_001',
        payment_status: 'no_payment_required',
        customer_details: { email: TEST_EMAIL },
        custom_fields: [{ key: 'store_name', text: { value: TEST_STORE_NAME } }],
        metadata: { planType: 'monthly' },
      },
    },
  };

  mockStripe.setFailNextGetSubscription(true);
  const transientRes = await postWebhook(checkoutEvent);
  assert.equal(transientRes.status, 503);
  assert.equal(await store.getStripeWebhookEvent('evt_test_checkout_001'), undefined, 'Failed claim must be released for Stripe retry');

  // Retry succeeds
  const checkoutRes = await postWebhook(checkoutEvent);
  assert.equal(checkoutRes.status, 200);
  assert.deepEqual(await checkoutRes.json(), { received: true });

  // Duplicate delivery is safely skipped
  const dupRes = await postWebhook(checkoutEvent);
  assert.equal(dupRes.status, 200);
  assert.deepEqual(await dupRes.json(), { received: true, duplicate: true });

  const signup = await store.getBillingSignup('cs_test_unlinked0001');
  assert.ok(signup);
  assert.equal(signup.stripeCustomerId, 'cus_test_001');
  assert.equal(signup.stripeSubscriptionId, 'sub_test_001');
  assert.equal(signup.planType, 'monthly');
  assert.equal(signup.status, 'trialing');
  assert.equal(signup.storeName, TEST_STORE_NAME);
  assert.equal(signup.customerEmail, TEST_EMAIL);
  assert.equal(signup.linkedTenantId, null);

  // Now link signup to salon-a (simulate onboarded tenant with a menu doc)
  await store.createMenuIfAbsent('salon-a', 'menu-1', { name: 'カット', durationMinutes: 60 });
  const linkStdout = [];
  const linkExit = await runLinkCli(
    ['--session', 'cs_test_unlinked0001', '--tenant', 'salon-a'],
    {
      env: baseEnv(),
      store,
      stripeClient: mockStripe,
      stdout: (line) => linkStdout.push(line),
      stderr: (line) => logs.push(line),
    },
  );
  assert.equal(linkExit, 0);
  assertNoSecretsOrPii(linkStdout);

  const linkedBilling = await store.getTenantBilling('salon-a');
  assert.equal(linkedBilling?.status, 'trialing');
  assert.equal(linkedBilling?.stripeSubscriptionId, 'sub_test_001');
  assert.equal(mockStripe.calls.updateSubscriptionMetadata.length, 1);
  assert.deepEqual(mockStripe.calls.updateSubscriptionMetadata[0], {
    subscriptionId: 'sub_test_001',
    metadata: { tenantId: 'salon-a', planType: 'monthly' },
  });

  // Event 2: customer.subscription.updated (active + cancel_at_period_end: true)
  const subUpdatedRes = await postWebhook({
    id: 'evt_test_sub_upd_002',
    type: 'customer.subscription.updated',
    created: BASE_NOW_SEC + 100,
    data: {
      object: {
        id: 'sub_test_001',
        customer: 'cus_test_001',
        status: 'active',
        cancel_at_period_end: true,
        trial_end: trialEndSec,
        current_period_end: nextPeriodEndSec,
        items: { data: [{ price: { id: TEST_PRICE_MONTHLY } }] },
        metadata: { tenantId: 'salon-a', planType: 'monthly' },
      },
    },
  });
  assert.equal(subUpdatedRes.status, 200);
  let currentBilling = await store.getTenantBilling('salon-a');
  assert.equal(currentBilling?.status, 'active');
  assert.equal(currentBilling?.cancelAtPeriodEnd, true);
  assert.equal(currentBilling?.currentPeriodEnd?.getTime(), nextPeriodEndSec * 1000);

  // Out-of-order older event (created < BASE_NOW_SEC + 100) must NOT roll back active -> trialing
  const staleRes = await postWebhook({
    id: 'evt_test_sub_stale_002b',
    type: 'customer.subscription.updated',
    created: BASE_NOW_SEC + 50,
    data: {
      object: {
        id: 'sub_test_001',
        customer: 'cus_test_001',
        status: 'trialing',
        cancel_at_period_end: false,
        trial_end: trialEndSec,
        current_period_end: trialEndSec,
        items: { data: [{ price: { id: TEST_PRICE_MONTHLY } }] },
        metadata: { tenantId: 'salon-a' },
      },
    },
  });
  assert.equal(staleRes.status, 200);
  currentBilling = await store.getTenantBilling('salon-a');
  assert.equal(currentBilling?.status, 'active');
  assert.equal(currentBilling?.cancelAtPeriodEnd, true);

  // Event 3: invoice.payment_failed -> past_due
  const payFailedRes = await postWebhook({
    id: 'evt_test_inv_fail_003',
    type: 'invoice.payment_failed',
    created: BASE_NOW_SEC + 200,
    data: {
      object: {
        id: 'in_test_001',
        customer: 'cus_test_001',
        subscription: 'sub_test_001',
      },
    },
  });
  assert.equal(payFailedRes.status, 200);
  currentBilling = await store.getTenantBilling('salon-a');
  assert.equal(currentBilling?.status, 'past_due');

  // Event 4: invoice.paid -> recovers to active & syncs period end
  const renewedPeriodEndSec = Math.floor(new Date('2027-03-19T01:00:00.000Z').getTime() / 1000);
  mockStripe.subscriptions.set('sub_test_001', {
    id: 'sub_test_001',
    customerId: 'cus_test_001',
    status: 'active',
    priceId: TEST_PRICE_MONTHLY,
    trialEnd: new Date(trialEndSec * 1000),
    currentPeriodEnd: new Date(renewedPeriodEndSec * 1000),
    cancelAtPeriodEnd: false,
    metadataTenantId: 'salon-a',
    metadataPlanType: 'monthly',
  });
  const invPaidRes = await postWebhook({
    id: 'evt_test_inv_paid_004',
    type: 'invoice.paid',
    created: BASE_NOW_SEC + 300,
    data: {
      object: {
        id: 'in_test_002',
        customer: 'cus_test_001',
        subscription: 'sub_test_001',
        amount_paid: 2980,
      },
    },
  });
  assert.equal(invPaidRes.status, 200);
  currentBilling = await store.getTenantBilling('salon-a');
  assert.equal(currentBilling?.status, 'active');
  assert.equal(currentBilling?.cancelAtPeriodEnd, false);
  assert.equal(currentBilling?.currentPeriodEnd?.getTime(), renewedPeriodEndSec * 1000);

  // Event 5: customer.subscription.deleted -> canceled
  const subDelRes = await postWebhook({
    id: 'evt_test_sub_del_005',
    type: 'customer.subscription.deleted',
    created: BASE_NOW_SEC + 400,
    data: {
      object: {
        id: 'sub_test_001',
        customer: 'cus_test_001',
        status: 'canceled',
        cancel_at_period_end: false,
        current_period_end: renewedPeriodEndSec,
        items: { data: [{ price: { id: TEST_PRICE_MONTHLY } }] },
        metadata: { tenantId: 'salon-a' },
      },
    },
  });
  assert.equal(subDelRes.status, 200);
  currentBilling = await store.getTenantBilling('salon-a');
  assert.equal(currentBilling?.status, 'canceled');

  // Late invoice.payment_failed after canceled must NOT revert canceled -> past_due
  const lateFailRes = await postWebhook({
    id: 'evt_test_inv_fail_late_006',
    type: 'invoice.payment_failed',
    created: BASE_NOW_SEC + 500,
    data: {
      object: {
        id: 'in_test_003',
        customer: 'cus_test_001',
        subscription: 'sub_test_001',
      },
    },
  });
  assert.equal(lateFailRes.status, 200);
  currentBilling = await store.getTenantBilling('salon-a');
  assert.equal(currentBilling?.status, 'canceled');

  // Verify ZERO PII/secrets in any log output
  assertNoSecretsOrPii(logs);
});

test('link-billing-tenant.mjs prevents cross-tenant overwrite and supports dry-run', async () => {
  const store = createInMemoryFirestoreAdapter(() => BASE_NOW);
  const mockStripe = createMockStripeClient();
  await store.createMenuIfAbsent('salon-a', 'm1', { name: 'カット', durationMinutes: 60 });
  await store.createMenuIfAbsent('salon-b', 'm1', { name: 'カット', durationMinutes: 60 });

  await store.upsertBillingSignup('cs_test_clicheck0001', {
    stripeCustomerId: 'cus_test_cli1',
    stripeSubscriptionId: 'sub_test_cli1',
    planType: 'yearly',
    status: 'trialing',
    storeName: TEST_STORE_NAME,
    customerEmail: TEST_EMAIL,
    linkedTenantId: null,
    stripeEventCreated: BASE_NOW_SEC,
  });

  // Dry run has zero side effects and leaks no PII/secrets
  const dryOut = [];
  const dryCode = await runLinkCli(
    ['--session', 'cs_test_clicheck0001', '--tenant', 'salon-a', '--dry-run'],
    {
      env: baseEnv(),
      store,
      stripeClient: mockStripe,
      stdout: (l) => dryOut.push(l),
      stderr: (l) => dryOut.push(l),
    },
  );
  assert.equal(dryCode, 0);
  assert.equal(mockStripe.calls.updateSubscriptionMetadata.length, 0);
  assert.equal((await store.getBillingSignup('cs_test_clicheck0001'))?.linkedTenantId, null);
  assert.equal(await store.getTenantBilling('salon-a'), undefined);
  assertNoSecretsOrPii(dryOut);

  // Missing tenant rejected
  const missingErr = [];
  const missingCode = await runLinkCli(
    ['--session', 'cs_test_clicheck0001', '--tenant', 'nonexistent-salon'],
    {
      env: baseEnv(),
      store,
      stripeClient: mockStripe,
      stdout: (l) => missingErr.push(l),
      stderr: (l) => missingErr.push(l),
    },
  );
  assert.equal(missingCode, 1);
  assert.ok(missingErr.join('\n').includes('tenant_not_found'));

  // Actual link to salon-a succeeds
  const linkOut = [];
  assert.equal(
    await runLinkCli(['--session', 'cs_test_clicheck0001', '--tenant', 'salon-a'], {
      env: baseEnv(),
      store,
      stripeClient: mockStripe,
      stdout: (l) => linkOut.push(l),
      stderr: (l) => linkOut.push(l),
    }),
    0,
  );
  assertNoSecretsOrPii(linkOut);

  // Attempting to link same session to salon-b MUST fail (no accidental overwrite)
  const crossErr = [];
  const crossCode = await runLinkCli(
    ['--session', 'cs_test_clicheck0001', '--tenant', 'salon-b'],
    {
      env: baseEnv(),
      store,
      stripeClient: mockStripe,
      stdout: (l) => crossErr.push(l),
      stderr: (l) => crossErr.push(l),
    },
  );
  assert.equal(crossCode, 1);
  assert.ok(crossErr.join('\n').includes('already_linked_other_tenant'));
  assert.equal((await store.getBillingSignup('cs_test_clicheck0001'))?.linkedTenantId, 'salon-a');
  assert.equal(await store.getTenantBilling('salon-b'), undefined);
});

test('Only monthly and yearly prices configure Checkout, even with a retired price in the environment', () => {
  const env = baseEnv();
  assert.equal(isSelfServeCheckoutEnabled(env), true);
  const legacy = { ...env, STRIPE_PRICE_ID_MONITOR: 'price_unused' };
  const config = resolveStripeBillingConfig(legacy);
  assert.deepEqual(config, resolveStripeBillingConfig(env));
  assert.equal(resolvePlanTypeWithConfidence(config, 'price_unused', 'monitor').resolved, false);
  assert.equal(isSelfServeCheckoutEnabled({ ...legacy, STRIPE_PRICE_ID_YEARLY: '' }), false);
});

test('Checkout CLI rejects retired and invalid plans and supports 30-day trials or immediate billing', async () => {
  const mockStripe = createMockStripeClient();
  const run = async (plan, ...flags) => {
    const out = [];
    const code = await runCheckoutLinkCli(['--tenant', 'salon-b', '--plan', plan, ...flags], {
      env: baseEnv(),
      stripeClient: mockStripe,
      stdout: (l) => out.push(l),
      stderr: (l) => out.push(l),
    });
    assertNoSecretsOrPii(out);
    return { code, output: out.join('\n') };
  };
  for (const plan of ['monitor', 'unbilled', 'invalid']) {
    const { code, output } = await run(plan);
    assert.equal(code, 1);
    assert.match(output, /--plan .*monthly \/ yearly/);
  }
  assert.equal(mockStripe.calls.createCheckoutSession.length, 0);
  for (const [plan, priceId] of [['monthly', TEST_PRICE_MONTHLY], ['yearly', TEST_PRICE_YEARLY]]) {
    for (const noTrial of [false, true]) {
      const { code, output } = await run(plan, ...(noTrial ? ['--no-trial'] : []));
      assert.equal(code, 0);
      const payload = JSON.parse(output);
      assert.equal(payload.plan, plan);
      assert.equal(payload.trialPeriodDays, noTrial ? 0 : 30);
      assert.match(payload.url, /^https:\/\/checkout\.stripe\.com\//);
      const req = mockStripe.calls.createCheckoutSession.at(-1);
      assert.equal(req.priceId, priceId);
      assert.equal(req.planType, plan);
      assert.equal(req.trialPeriodDays, noTrial ? undefined : 30);
      assert.equal(req.tenantId, 'salon-b');
      assert.equal(req.successUrl, 'https://akiume.sagaraka.jp/signup/thanks?session_id={CHECKOUT_SESSION_ID}' + (noTrial ? '&trial=0' : ''));
    }
  }

  // create-checkout-link.mjs --plan monthly --no-trial --dry-run
  const noTrialOut = [];
  assert.equal(
    await runCheckoutLinkCli(
      ['--tenant', 'salon-b', '--plan', 'monthly', '--no-trial', '--dry-run'],
      {
        env: baseEnv(),
        stripeClient: mockStripe,
        stdout: (l) => noTrialOut.push(l),
        stderr: (l) => noTrialOut.push(l),
      },
    ),
    0,
  );
  const noTrialPayload = JSON.parse(noTrialOut.join('\n'));
  assert.equal(noTrialPayload.status, 'dry_run');
  assert.equal(noTrialPayload.trialPeriodDays, 0);
  assert.equal(mockStripe.calls.createCheckoutSession.length, 4);
});

test('Admin LIFF billing APIs enforce auth/staff-only access, hide internal Stripe IDs, and gate POST /admin/slots strictly by billing status while protecting reads', async () => {
  const store = createInMemoryFirestoreAdapter(() => BASE_NOW);
  const mockStripe = createMockStripeClient();
  const app = createPublicApp({
    getStore: () => store,
    stripeClient: mockStripe,
    verifyToken: createTestVerifyToken(),
    enqueueRefill: async () => {},
    enqueueTimeout: async () => {},
    enqueueAutoClose: async () => {},
    env: baseEnv(),
    now: () => BASE_NOW,
  });

  const staffHeaders = { Authorization: 'Bearer staff-token', 'content-type': 'application/json' };
  const customerHeaders = { Authorization: 'Bearer customer-token', 'content-type': 'application/json' };

  // 1) Auth & staff enforcement
  assert.equal((await app.request('https://akiume.sagaraka.jp/api/liff/salon-a/admin/billing')).status, 401);
  assert.equal(
    (await app.request('https://akiume.sagaraka.jp/api/liff/salon-a/admin/billing', { headers: customerHeaders })).status,
    403,
  );
  assert.equal(
    (await app.request('https://akiume.sagaraka.jp/api/liff/salon-a/admin/billing/portal', { method: 'POST', headers: customerHeaders })).status,
    403,
  );

  // 2) Unlinked existing store -> unbilled, canPostSlots: true, hasPortal: false, portal returns 400
  const freeRes = await app.request('https://akiume.sagaraka.jp/api/liff/salon-a/admin/billing', { headers: staffHeaders });
  assert.equal(freeRes.status, 200);
  const freeJson = await freeRes.json();
  assert.deepEqual(freeJson, {
    planType: 'unbilled',
    status: 'unbilled',
    cancelAtPeriodEnd: false,
    cancelAt: null,
    trialEnd: null,
    currentPeriodEnd: null,
    canPostSlots: true,
    hasPortal: false,
  });

  const noPortalRes = await app.request('https://akiume.sagaraka.jp/api/liff/salon-a/admin/billing/portal', {
    method: 'POST',
    headers: staffHeaders,
  });
  assert.equal(noPortalRes.status, 400);
  assert.equal((await noPortalRes.json()).error, 'no_billing_customer');

  // Unlinked existing store CAN post slots
  const freeSlotRes = await app.request('https://akiume.sagaraka.jp/api/liff/salon-a/admin/slots', {
    method: 'POST',
    headers: staffHeaders,
    body: JSON.stringify({ date: '2026-12-20', time: '14:00', durationMinutes: 60 }),
  });
  assert.equal(freeSlotRes.status, 201);

  // 3) Active with cancelAtPeriodEnd: true -> CAN still post slots & CAN open Customer Portal & hides internal IDs
  await store.upsertTenantBilling('salon-a', {
    stripeCustomerId: 'cus_test_secret_id_99',
    stripeSubscriptionId: 'sub_test_secret_id_99',
    checkoutSessionId: 'cs_test_secret_session_99',
    planType: 'monthly',
    status: 'active',
    cancelAtPeriodEnd: true,
    trialEnd: new Date('2026-12-30T00:00:00.000Z'),
    currentPeriodEnd: new Date('2027-01-30T00:00:00.000Z'),
    subscriptionCreatedAt: BASE_NOW_SEC,
    stripeEventCreated: BASE_NOW_SEC,
  });

  const activeRes = await app.request('https://akiume.sagaraka.jp/api/liff/salon-a/admin/billing', { headers: staffHeaders });
  assert.equal(activeRes.status, 200);
  const activeText = await activeRes.text();
  assert.equal(activeText.includes('cus_test_secret_id_99'), false);
  assert.equal(activeText.includes('sub_test_secret_id_99'), false);
  assert.equal(activeText.includes('cs_test_secret_session_99'), false);
  const activeJson = JSON.parse(activeText);
  assert.equal(activeJson.planType, 'monthly');
  assert.equal(activeJson.status, 'active');
  assert.equal(activeJson.cancelAtPeriodEnd, true);
  assert.equal(activeJson.cancelAt, null);
  assert.equal(activeJson.canPostSlots, true);
  assert.equal(activeJson.hasPortal, true);

  const portalRes = await app.request('https://akiume.sagaraka.jp/api/liff/salon-a/admin/billing/portal', {
    method: 'POST',
    headers: staffHeaders,
  });
  assert.equal(portalRes.status, 200);
  const portalJson = await portalRes.json();
  assert.match(portalJson.url, /^https:\/\/billing\.stripe\.com\//);
  assert.equal(
    mockStripe.calls.createBillingPortalSession[0].returnUrl,
    'https://liff.line.me/2000000000-SalonALiffId?view=admin',
  );

  const activeSlotRes = await app.request('https://akiume.sagaraka.jp/api/liff/salon-a/admin/slots', {
    method: 'POST',
    headers: staffHeaders,
    body: JSON.stringify({ date: '2026-12-20', time: '15:00', durationMinutes: 60 }),
  });
  assert.equal(activeSlotRes.status, 201);

  // 4) past_due / unpaid / canceled -> IMMEDIATELY blocked with HTTP 402 billing_suspended, while existing reads stay 200
  for (const [idx, blockedStatus] of ['past_due', 'unpaid', 'canceled'].entries()) {
    await store.upsertTenantBilling('salon-a', {
      stripeSubscriptionId: 'sub_test_secret_id_99',
      status: blockedStatus,
      stripeEventCreated: BASE_NOW_SEC + 10 + idx,
    });

    const blockedSlotRes = await app.request('https://akiume.sagaraka.jp/api/liff/salon-a/admin/slots', {
      method: 'POST',
      headers: staffHeaders,
      body: JSON.stringify({ date: '2026-12-20', time: `1${6 + idx}:00`, durationMinutes: 60 }),
    });
    assert.equal(blockedSlotRes.status, 402, `${blockedStatus} must return HTTP 402`);
    const blockedJson = await blockedSlotRes.json();
    assert.equal(blockedJson.error, 'billing_suspended');
    assert.equal(blockedJson.status, blockedStatus);

    // Existing summary, menus, report, recoveries remain accessible
    assert.equal(
      (await app.request('https://akiume.sagaraka.jp/api/liff/salon-a/admin/summary?date=2026-12-20', { headers: staffHeaders })).status,
      200,
    );
    assert.equal(
      (await app.request('https://akiume.sagaraka.jp/api/liff/salon-a/admin/menus', { headers: staffHeaders })).status,
      200,
    );
    assert.equal(
      (await app.request('https://akiume.sagaraka.jp/api/liff/salon-a/admin/report?month=2026-12', { headers: staffHeaders })).status,
      200,
    );
    assert.equal(
      (await app.request('https://akiume.sagaraka.jp/api/liff/salon-a/admin/recoveries?month=2026-12', { headers: staffHeaders })).status,
      200,
    );
  }

  // 5) New subscription in trialing -> allowed again
  await store.upsertTenantBilling('salon-a', {
    stripeSubscriptionId: 'sub_test_resub_trial_100',
    status: 'trialing',
    subscriptionCreatedAt: BASE_NOW_SEC + 100,
    stripeEventCreated: BASE_NOW_SEC + 100,
    allowSubscriptionSwitch: true,
  });
  const trialingSlotRes = await app.request('https://akiume.sagaraka.jp/api/liff/salon-a/admin/slots', {
    method: 'POST',
    headers: staffHeaders,
    body: JSON.stringify({ date: '2026-12-21', time: '14:00', durationMinutes: 60 }),
  });
  assert.equal(trialingSlotRes.status, 201);
});

test('Admin LIFF UI renders billing status, cancelAtPeriodEnd note, past_due warning banner + Customer Portal button', async () => {
  const createFakeNode = (tag) => {
    const attrs = new Map();
    const listeners = new Map();
    const node = {
      tagName: String(tag).toUpperCase(),
      className: '',
      textContent: '',
      value: '',
      checked: false,
      disabled: false,
      readOnly: false,
      required: false,
      children: [],
      dataset: {},
      style: {},
      get firstChild() {
        return this.children[0] ?? null;
      },
      appendChild(child) {
        this.children.push(child);
        return child;
      },
      removeChild(child) {
        const idx = this.children.indexOf(child);
        if (idx >= 0) this.children.splice(idx, 1);
        return child;
      },
      setAttribute(k, v) {
        attrs.set(k, String(v));
        if (k.startsWith('data-')) {
          const prop = k.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
          this.dataset[prop] = String(v);
        }
      },
      getAttribute(k) {
        return attrs.has(k) ? attrs.get(k) : null;
      },
      removeAttribute(k) {
        attrs.delete(k);
      },
      addEventListener(type, fn) {
        const list = listeners.get(type) ?? [];
        list.push(fn);
        listeners.set(type, list);
      },
      classList: {
        toggle() {},
      },
      async trigger(type, event = { preventDefault() {} }) {
        for (const fn of listeners.get(type) ?? []) {
          await fn(event);
        }
      },
    };
    return node;
  };

  const collectNodes = (root, out = []) => {
    out.push(root);
    for (const child of root.children ?? []) {
      if (typeof child === 'object' && child !== null) collectNodes(child, out);
    }
    return out;
  };

  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const navigatedUrls = [];
  globalThis.document = {
    readyState: 'loading',
    addEventListener() {},
    createElement: createFakeNode,
    createTextNode: (t) => ({ nodeType: 3, textContent: String(t), children: [] }),
  };
  globalThis.window = {
    location: {
      search: '?view=admin',
      assign: (url) => navigatedUrls.push(url),
    },
  };

  try {
    const { mountAdminView } = await import('../public/liff/admin.js');

    // Case 1: past_due -> shows top warning alert, portal button, and disables slot submit
    let portalCalled = 0;
    const pastDueApi = {
      async get(path) {
        if (path === '/me') return { userId: 'U_STAFF_A', isStaff: true };
        if (path === '/admin/billing') {
          return {
            planType: 'monthly',
            status: 'past_due',
            cancelAtPeriodEnd: false,
            trialEnd: null,
            currentPeriodEnd: '2027-01-20T00:00:00.000Z',
            canPostSlots: false,
            hasPortal: true,
          };
        }
        if (path.startsWith('/admin/slots/preview?')) {
          return { dateWaitlistCount: 0, flexWaitlistCount: 0, totalEligibleCount: 0, totalAllWaitlistCount: 0, ignoreDurationFilter: false };
        }
        throw new Error(`Unexpected GET ${path}`);
      },
      async post(path) {
        if (path === '/admin/billing/portal') {
          portalCalled += 1;
          return { url: 'https://billing.stripe.com/p/session/test_portal' };
        }
        throw new Error(`Unexpected POST ${path}`);
      },
    };

    const root1 = createFakeNode('div');
    await mountAdminView({
      root: root1,
      api: pastDueApi,
      route: { mode: 'admin', view: 'admin', section: 'register' },
      navigate: () => {},
    });

    const nodes1 = collectNodes(root1);
    const alertNode = nodes1.find((n) => n.getAttribute?.('data-billing-alert') === 'past_due');
    assert.ok(alertNode, 'past_due must render top billing alert banner');
    const portalAlertBtn = nodes1.find((n) => n.getAttribute?.('data-billing-portal-btn') === 'alert');
    assert.ok(portalAlertBtn, 'past_due must render payment update button');
    assert.equal(portalAlertBtn.textContent, 'お支払い方法の更新');

    const submitBtn = nodes1.find((n) => n.tagName === 'BUTTON' && n.getAttribute?.('type') === 'submit');
    assert.equal(submitBtn?.disabled, true, 'slot registration submit button must be disabled when suspended');

    await portalAlertBtn.trigger('click');
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(portalCalled, 1);
    assert.deepEqual(navigatedUrls, ['https://billing.stripe.com/p/session/test_portal']);

    // Case 2: active + cancelAtPeriodEnd: true -> renders cancel schedule date & portal card button, submit stays enabled
    const cancelScheduledApi = {
      async get(path) {
        if (path === '/me') return { userId: 'U_STAFF_A', isStaff: true };
        if (path === '/admin/billing') {
          return {
            planType: 'yearly',
            status: 'active',
            cancelAtPeriodEnd: true,
            trialEnd: null,
            currentPeriodEnd: '2027-02-15T00:00:00.000Z',
            canPostSlots: true,
            hasPortal: true,
          };
        }
        if (path.startsWith('/admin/slots/preview?')) {
          return { dateWaitlistCount: 0, flexWaitlistCount: 0, totalEligibleCount: 0, totalAllWaitlistCount: 0, ignoreDurationFilter: false };
        }
        throw new Error(`Unexpected GET ${path}`);
      },
      async post() {
        return { url: 'https://billing.stripe.com/p/session/test_portal_2' };
      },
    };

    const root2 = createFakeNode('div');
    await mountAdminView({
      root: root2,
      api: cancelScheduledApi,
      route: { mode: 'admin', view: 'admin', section: 'register' },
      navigate: () => {},
    });

    const nodes2 = collectNodes(root2);
    assert.equal(nodes2.find((n) => n.getAttribute?.('data-billing-alert')), undefined);
    const cancelNote = nodes2.find((n) => n.getAttribute?.('data-billing-cancel-note') === 'true');
    assert.ok(cancelNote);
    assert.equal(cancelNote.textContent, '2月15日までご利用可能・解約予定');
    const portalCardBtn = nodes2.find((n) => n.getAttribute?.('data-billing-portal-btn') === 'card');
    assert.equal(portalCardBtn?.textContent, 'お支払い・解約管理');
    const submitBtn2 = nodes2.find((n) => n.tagName === 'BUTTON' && n.getAttribute?.('type') === 'submit');
    assert.equal(submitBtn2?.disabled, false);
  } finally {
    if (prevDoc === undefined) delete globalThis.document;
    else globalThis.document = prevDoc;
    if (prevWin === undefined) delete globalThis.window;
    else globalThis.window = prevWin;
  }
});

test('R1-1 [blocker]: concurrent CLI link commits Firestore first so losing tenant triggers 0 Stripe metadata updates, and webhook rejects cross-tenant mismatch', async () => {
  const store = createInMemoryFirestoreAdapter(() => BASE_NOW);
  const mockStripe = createMockStripeClient();
  await store.createMenuIfAbsent('salon-a', 'm1', { name: 'カット', durationMinutes: 60 });
  await store.createMenuIfAbsent('salon-b', 'm1', { name: 'カット', durationMinutes: 60 });

  await store.upsertBillingSignup('cs_test_race_000001', {
    stripeCustomerId: 'cus_test_race_a',
    stripeSubscriptionId: 'sub_test_race_a',
    planType: 'monthly',
    status: 'trialing',
    storeName: TEST_STORE_NAME,
    customerEmail: TEST_EMAIL,
    linkedTenantId: null,
    stripeEventCreated: BASE_NOW_SEC,
  });

  // Concurrent link attempts for salon-a and salon-b on the same checkout session
  const [resA, resB] = await Promise.all([
    linkBillingToTenant({
      store,
      stripeClient: mockStripe,
      sessionId: 'cs_test_race_000001',
      tenantId: 'salon-a',
      tenantExists: async () => true,
    }),
    linkBillingToTenant({
      store,
      stripeClient: mockStripe,
      sessionId: 'cs_test_race_000001',
      tenantId: 'salon-b',
      tenantExists: async () => true,
    }),
  ]);

  assert.equal(resA.ok, true);
  assert.equal(resB.ok, false);
  assert.equal(resB.code, 'already_linked_other_tenant');
  // Stripe metadata update MUST have been called ONLY once, exclusively for salon-a (0 calls for salon-b)
  assert.equal(mockStripe.calls.updateSubscriptionMetadata.length, 1);
  assert.equal(mockStripe.calls.updateSubscriptionMetadata[0].metadata.tenantId, 'salon-a');
  assert.equal((await store.getBillingSignup('cs_test_race_000001'))?.linkedTenantId, 'salon-a');
  assert.equal(await store.getTenantBilling('salon-b'), undefined);

  // Multi-layer webhook defense: webhook for sub_test_race_a carrying conflicting metadata.tenantId = salon-b
  // MUST NOT create billing doc on salon-b and MUST NOT rewrite linkedTenantId away from salon-a
  const logs = [];
  const app = createPublicApp({
    getStore: () => store,
    stripeClient: mockStripe,
    env: baseEnv(),
    now: () => BASE_NOW,
    logInfo: (m) => logs.push(m),
    logError: (m) => logs.push(m),
  });
  const mismatchEvent = {
    id: 'evt_test_mismatch_01',
    type: 'customer.subscription.updated',
    created: BASE_NOW_SEC + 10,
    data: {
      object: {
        id: 'sub_test_race_a',
        customer: 'cus_test_race_a',
        status: 'active',
        cancel_at_period_end: false,
        items: { data: [{ price: { id: TEST_PRICE_MONTHLY } }] },
        metadata: { tenantId: 'salon-b', planType: 'monthly' },
      },
    },
  };
  const rawBody = JSON.stringify(mismatchEvent);
  const res = await app.request('https://akiume.sagaraka.jp/webhook/stripe', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'stripe-signature': signStripeWebhookPayload(rawBody, TEST_WEBHOOK_SECRET, BASE_NOW_SEC),
    },
    body: rawBody,
  });
  assert.equal(res.status, 200);
  assert.equal(await store.getTenantBilling('salon-b'), undefined, 'Conflicting tenant B must NOT receive a billing doc');
  assert.equal((await store.getBillingSignup('cs_test_race_000001'))?.linkedTenantId, 'salon-a');
  assert.ok(logs.some((l) => l.includes('stripe_webhook_tenant_mismatch')));
  assertNoSecretsOrPii(logs);
});

test('R1-2 [major]: atomic webhook transaction closes link-vs-payment_failed race so tenant is guaranteed suspended (402)', async () => {
  const store = createInMemoryFirestoreAdapter(() => BASE_NOW);
  const mockStripe = createMockStripeClient();
  mockStripe.subscriptions.set('sub_test_pf1', {
    id: 'sub_test_pf1',
    customerId: 'cus_test_pf1',
    status: 'past_due',
    priceId: TEST_PRICE_MONTHLY,
    trialEnd: null,
    currentPeriodEnd: null,
    cancelAtPeriodEnd: false,
    createdAtSeconds: BASE_NOW_SEC,
    metadataTenantId: null,
    metadataPlanType: 'monthly',
  });
  await store.createMenuIfAbsent('salon-a', 'm1', { name: 'カット', durationMinutes: 60 });
  await store.upsertBillingSignup('cs_test_race_payfail1', {
    stripeCustomerId: 'cus_test_pf1',
    stripeSubscriptionId: 'sub_test_pf1',
    planType: 'monthly',
    status: 'trialing',
    linkedTenantId: null,
    stripeEventCreated: BASE_NOW_SEC,
  });

  // Wrap store to simulate CLI linking salon-a AFTER webhook's pre-transaction lookup saw unlinked
  // and RIGHT BEFORE webhook enters syncStripeBillingAtomically!
  let injectedLink = false;
  const racingStore = Object.create(store);
  racingStore.syncStripeBillingAtomically = async (input) => {
    if (!injectedLink) {
      injectedLink = true;
      const linkRes = await linkBillingToTenant({
        store,
        stripeClient: mockStripe,
        sessionId: 'cs_test_race_payfail1',
        tenantId: 'salon-a',
        tenantExists: async () => true,
      });
      assert.equal(linkRes.ok, true);
    }
    return store.syncStripeBillingAtomically(input);
  };

  const app = createPublicApp({
    getStore: () => racingStore,
    stripeClient: mockStripe,
    verifyToken: createTestVerifyToken(),
    env: baseEnv(),
    now: () => BASE_NOW,
    logInfo: () => {},
    logError: () => {},
  });

  const payFailEvent = {
    id: 'evt_test_race_pf_01',
    type: 'invoice.payment_failed',
    created: BASE_NOW_SEC + 30,
    data: {
      object: {
        id: 'in_test_race_pf',
        customer: 'cus_test_pf1',
        subscription: 'sub_test_pf1',
      },
    },
  };
  const rawBody = JSON.stringify(payFailEvent);
  const webhookRes = await app.request('https://akiume.sagaraka.jp/webhook/stripe', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'stripe-signature': signStripeWebhookPayload(rawBody, TEST_WEBHOOK_SECRET, BASE_NOW_SEC),
    },
    body: rawBody,
  });
  assert.equal(webhookRes.status, 200);
  assert.equal(injectedLink, true);

  // BOTH billingSignups AND tenants/salon-a/billing/current MUST be past_due
  assert.equal((await store.getBillingSignup('cs_test_race_payfail1'))?.status, 'past_due');
  assert.equal((await store.getTenantBilling('salon-a'))?.status, 'past_due');

  // POST /admin/slots MUST be rejected with 402 billing_suspended
  const slotRes = await app.request('https://akiume.sagaraka.jp/api/liff/salon-a/admin/slots', {
    method: 'POST',
    headers: { Authorization: 'Bearer staff-token', 'content-type': 'application/json' },
    body: JSON.stringify({ date: '2026-12-20', time: '15:00', durationMinutes: 60 }),
  });
  assert.equal(slotRes.status, 402);
  assert.equal((await slotRes.json()).error, 'billing_suspended');
});

test('R1-3 [major]: old canceled subscription A events never overwrite active new subscription B or customer ID, and CLI re-link never inherits old subscription status', async () => {
  const store = createInMemoryFirestoreAdapter(() => BASE_NOW);
  const mockStripe = createMockStripeClient();
  await store.createMenuIfAbsent('salon-a', 'm1', { name: 'カット', durationMinutes: 60 });

  // Tenant starts with old Sub A (created at T+100, canceled at T+500)
  await store.upsertBillingSignup('cs_test_old_sub_a001', {
    stripeCustomerId: 'cus_old_a',
    stripeSubscriptionId: 'sub_old_a',
    planType: 'monthly',
    status: 'canceled',
    linkedTenantId: 'salon-a',
    subscriptionCreatedAt: BASE_NOW_SEC + 100,
    stripeEventCreated: BASE_NOW_SEC + 500,
  });
  await store.upsertTenantBilling('salon-a', {
    stripeCustomerId: 'cus_old_a',
    stripeSubscriptionId: 'sub_old_a',
    checkoutSessionId: 'cs_test_old_sub_a001',
    planType: 'monthly',
    status: 'canceled',
    subscriptionCreatedAt: BASE_NOW_SEC + 100,
    stripeEventCreated: BASE_NOW_SEC + 500,
  });

  // New Sub B signup created at T+400 (active), linked via CLI -> MUST NOT inherit old Sub A's canceled status!
  await store.upsertBillingSignup('cs_test_new_sub_b001', {
    stripeCustomerId: 'cus_new_b',
    stripeSubscriptionId: 'sub_new_b',
    planType: 'yearly',
    status: 'active',
    currentPeriodEnd: new Date('2027-12-20T00:00:00.000Z'),
    linkedTenantId: null,
    subscriptionCreatedAt: BASE_NOW_SEC + 400,
    stripeEventCreated: BASE_NOW_SEC + 400,
  });

  const relink = await linkBillingToTenant({
    store,
    stripeClient: mockStripe,
    sessionId: 'cs_test_new_sub_b001',
    tenantId: 'salon-a',
    tenantExists: async () => true,
  });
  assert.equal(relink.ok, true);
  let current = await store.getTenantBilling('salon-a');
  assert.equal(current?.stripeSubscriptionId, 'sub_new_b');
  assert.equal(current?.stripeCustomerId, 'cus_new_b');
  assert.equal(current?.status, 'active');
  assert.equal(current?.planType, 'yearly');

  // Late customer.subscription.deleted for OLD Sub A with even newer timestamp T+900 arrives -> MUST NOT overwrite Sub B!
  const app = createPublicApp({
    getStore: () => store,
    stripeClient: mockStripe,
    env: baseEnv(),
    now: () => BASE_NOW,
    logInfo: () => {},
    logError: () => {},
  });
  const oldDelEvent = {
    id: 'evt_test_old_sub_del1',
    type: 'customer.subscription.deleted',
    created: BASE_NOW_SEC + 900,
    data: {
      object: {
        id: 'sub_old_a',
        customer: 'cus_old_a',
        status: 'canceled',
        items: { data: [{ price: { id: TEST_PRICE_MONTHLY } }] },
        metadata: { tenantId: 'salon-a', planType: 'monthly' },
      },
    },
  };
  const rawBody = JSON.stringify(oldDelEvent);
  const res = await app.request('https://akiume.sagaraka.jp/webhook/stripe', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'stripe-signature': signStripeWebhookPayload(rawBody, TEST_WEBHOOK_SECRET, BASE_NOW_SEC),
    },
    body: rawBody,
  });
  assert.equal(res.status, 200);

  current = await store.getTenantBilling('salon-a');
  assert.equal(current?.stripeSubscriptionId, 'sub_new_b');
  assert.equal(current?.stripeCustomerId, 'cus_new_b');
  assert.equal(current?.status, 'active');
  assert.equal(current?.planType, 'yearly');
});

test('R1-4 [major]: same-second event.created never reverts canceled to active, and non-terminal same-second conflicts resolve via Stripe authoritative subscription', async () => {
  const store = createInMemoryFirestoreAdapter(() => BASE_NOW);
  const mockStripe = createMockStripeClient();
  const app = createPublicApp({
    getStore: () => store,
    stripeClient: mockStripe,
    env: baseEnv(),
    now: () => BASE_NOW,
    logInfo: () => {},
    logError: () => {},
  });

  await store.upsertBillingSignup('cs_test_samesec_001', {
    stripeCustomerId: 'cus_samesec_1',
    stripeSubscriptionId: 'sub_samesec_1',
    planType: 'monthly',
    status: 'active',
    linkedTenantId: 'salon-a',
    stripeEventCreated: BASE_NOW_SEC,
  });
  await store.upsertTenantBilling('salon-a', {
    stripeCustomerId: 'cus_samesec_1',
    stripeSubscriptionId: 'sub_samesec_1',
    checkoutSessionId: 'cs_test_samesec_001',
    planType: 'monthly',
    status: 'active',
    stripeEventCreated: BASE_NOW_SEC,
  });

  const postEvent = async (eventObj) => {
    const raw = JSON.stringify(eventObj);
    return app.request('https://akiume.sagaraka.jp/webhook/stripe', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'stripe-signature': signStripeWebhookPayload(raw, TEST_WEBHOOK_SECRET, BASE_NOW_SEC),
      },
      body: raw,
    });
  };

  // Part A: Same-second non-terminal conflict (T+20 past_due followed by T+20 active, authoritative Stripe says past_due)
  const sameSecTs = BASE_NOW_SEC + 20;
  mockStripe.subscriptions.set('sub_samesec_1', {
    id: 'sub_samesec_1',
    customerId: 'cus_samesec_1',
    status: 'past_due',
    priceId: TEST_PRICE_MONTHLY,
    trialEnd: null,
    currentPeriodEnd: new Date('2027-01-20T00:00:00.000Z'),
    cancelAtPeriodEnd: false,
    metadataTenantId: 'salon-a',
    metadataPlanType: 'monthly',
  });
  assert.equal((await postEvent({
    id: 'evt_test_samesec_pf1',
    type: 'customer.subscription.updated',
    created: sameSecTs,
    data: {
      object: {
        id: 'sub_samesec_1',
        customer: 'cus_samesec_1',
        status: 'past_due',
        items: { data: [{ price: { id: TEST_PRICE_MONTHLY } }] },
        metadata: { tenantId: 'salon-a' },
      },
    },
  })).status, 200);
  assert.equal((await postEvent({
    id: 'evt_test_samesec_act1',
    type: 'customer.subscription.updated',
    created: sameSecTs,
    data: {
      object: {
        id: 'sub_samesec_1',
        customer: 'cus_samesec_1',
        status: 'active',
        items: { data: [{ price: { id: TEST_PRICE_MONTHLY } }] },
        metadata: { tenantId: 'salon-a' },
      },
    },
  })).status, 200);
  assert.equal(mockStripe.calls.getSubscription.includes('sub_samesec_1'), true);
  assert.equal((await store.getTenantBilling('salon-a'))?.status, 'past_due');

  // Part B: Same-second canceled followed by delayed updated(active) at EXACT same event.created -> MUST stay canceled!
  const cancelTs = BASE_NOW_SEC + 50;
  assert.equal((await postEvent({
    id: 'evt_test_samesec_del1',
    type: 'customer.subscription.deleted',
    created: cancelTs,
    data: {
      object: {
        id: 'sub_samesec_1',
        customer: 'cus_samesec_1',
        status: 'canceled',
        items: { data: [{ price: { id: TEST_PRICE_MONTHLY } }] },
        metadata: { tenantId: 'salon-a' },
      },
    },
  })).status, 200);
  assert.equal((await postEvent({
    id: 'evt_test_samesec_late1',
    type: 'customer.subscription.updated',
    created: cancelTs,
    data: {
      object: {
        id: 'sub_samesec_1',
        customer: 'cus_samesec_1',
        status: 'active',
        items: { data: [{ price: { id: TEST_PRICE_MONTHLY } }] },
        metadata: { tenantId: 'salon-a' },
      },
    },
  })).status, 200);

  assert.equal((await store.getTenantBilling('salon-a'))?.status, 'canceled');
  assert.equal((await store.getBillingSignup('cs_test_samesec_001'))?.status, 'canceled');
});

test('R1-5 [major]: webhook claim fencing token prevents stale worker A from releasing, mutating, or completing worker B claim', async () => {
  let currentNow = new Date('2026-12-20T01:00:00.000Z');
  const store = createInMemoryFirestoreAdapter(() => currentNow);
  const eventId = 'evt_test_fencing_001';

  // Worker A claims at T=0
  const claimA = await store.claimStripeWebhookEvent(eventId, {
    type: 'invoice.payment_failed',
    stripeCreated: BASE_NOW_SEC,
  });
  assert.equal(claimA.status, 'claimed');
  assert.ok(claimA.claimToken);

  // Advance clock by 5 minutes + 1 second -> Worker B takes over stale claim
  currentNow = new Date(currentNow.getTime() + 5 * 60 * 1000 + 1000);
  const claimB = await store.claimStripeWebhookEvent(eventId, {
    type: 'invoice.payment_failed',
    stripeCreated: BASE_NOW_SEC,
  });
  assert.equal(claimB.status, 'claimed');
  assert.notEqual(claimB.claimToken, claimA.claimToken);

  // Stale Worker A tries to release B's claim -> MUST fail (false) and preserve B's claim
  assert.equal(await store.releaseStripeWebhookEvent(eventId, claimA.claimToken), false);
  assert.equal((await store.getStripeWebhookEvent(eventId))?.claimToken, claimB.claimToken);

  // Stale Worker A tries to complete B's claim -> MUST fail (false) and remain processing
  assert.equal(await store.completeStripeWebhookEvent(eventId, claimA.claimToken), false);
  assert.equal((await store.getStripeWebhookEvent(eventId))?.status, 'processing');

  // Stale Worker A tries to apply billing mutation using claimA -> MUST return stale_claim with 0 mutations
  const staleSync = await store.syncStripeBillingAtomically({
    mode: 'checkout_completed',
    checkoutSessionId: 'cs_test_stale_sync_01',
    stripeCustomerId: 'cus_stale_1',
    stripeSubscriptionId: 'sub_stale_1',
    metadataTenantId: 'salon-a',
    planType: 'monthly',
    status: 'active',
    stripeEventCreated: BASE_NOW_SEC,
    webhookClaim: { eventId, claimToken: claimA.claimToken },
  });
  assert.equal(staleSync.status, 'stale_claim');
  assert.equal(await store.getTenantBilling('salon-a'), undefined);

  // Worker C trying to claim 1s later MUST see in_progress (B still owns the lock)
  currentNow = new Date(currentNow.getTime() + 1000);
  const claimC = await store.claimStripeWebhookEvent(eventId, {
    type: 'invoice.payment_failed',
    stripeCreated: BASE_NOW_SEC,
  });
  assert.deepEqual(claimC, { status: 'in_progress' });

  // Worker B completes cleanly with its own claimToken
  assert.equal(await store.completeStripeWebhookEvent(eventId, claimB.claimToken), true);
  assert.equal((await store.getStripeWebhookEvent(eventId))?.status, 'completed');
});

test('R1-6 [major]: Checkout and Portal reject Host-header / plaintext HTTP fallback and only use explicit trusted HTTPS bare-origin env vars', async () => {
  assert.equal(parseSafeHttpsOrigin('https://akiume.sagaraka.jp'), 'https://akiume.sagaraka.jp');
  assert.equal(parseSafeHttpsOrigin('https://akiume.sagaraka.jp/'), 'https://akiume.sagaraka.jp');
  assert.equal(parseSafeHttpsOrigin('http://akiume.sagaraka.jp'), null);
  assert.equal(parseSafeHttpsOrigin('https://akiume.sagaraka.jp/path'), null);
  assert.equal(parseSafeHttpsOrigin('https://akiume.sagaraka.jp/?a=1'), null);
  assert.equal(parseSafeHttpsOrigin('https://akiume.sagaraka.jp/#hash'), null);
  assert.equal(parseSafeHttpsOrigin('https://user@akiume.sagaraka.jp'), null);

  assert.equal(resolveBillingPublicOrigin({}), null);
  assert.equal(
    resolveBillingPublicOrigin({
      PUBLIC_BASE_URL: 'https://primary.example.jp',
      LP_PUBLIC_BASE_URL: 'https://secondary.example.jp',
      LP_SITE_URL: 'https://tertiary.example.jp',
    }),
    'https://primary.example.jp',
  );
  assert.equal(
    resolveBillingPublicOrigin({
      LP_PUBLIC_BASE_URL: 'https://secondary.example.jp',
      LP_SITE_URL: 'https://tertiary.example.jp',
    }),
    'https://secondary.example.jp',
  );

  const store = createInMemoryFirestoreAdapter(() => BASE_NOW);
  const mockStripe = createMockStripeClient();

  // 1) No origin env var configured + spoofed Host & plaintext http -> MUST return 503 billing_not_configured
  const noOriginApp = createPublicApp({
    getStore: () => store,
    stripeClient: mockStripe,
    env: baseEnv({ PUBLIC_BASE_URL: '', LP_PUBLIC_BASE_URL: '', LP_SITE_URL: '' }),
    now: () => BASE_NOW,
  });
  const spoofedRes = await noOriginApp.request('http://127.0.0.1:8080/api/billing/checkout', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      host: 'evil.attacker.example',
      'x-forwarded-host': 'evil.attacker.example',
      'x-forwarded-proto': 'https',
    },
    body: JSON.stringify({ plan: 'monthly' }),
  });
  assert.equal(spoofedRes.status, 503);
  assert.equal((await spoofedRes.json()).error, 'billing_not_configured');
  assert.equal(mockStripe.calls.createCheckoutSession.length, 0);

  // 2) PUBLIC_BASE_URL configured -> used exclusively, ignoring spoofed Host header
  const trustedApp = createPublicApp({
    getStore: () => store,
    stripeClient: mockStripe,
    env: baseEnv({ PUBLIC_BASE_URL: 'https://trusted.akiume.jp', LP_SITE_URL: 'https://other.akiume.jp' }),
    now: () => BASE_NOW,
    logInfo: () => {},
    logError: () => {},
  });
  const okRes = await trustedApp.request('http://127.0.0.1:8080/api/billing/checkout', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      host: 'evil.attacker.example',
      'x-forwarded-host': 'evil.attacker.example',
    },
    body: JSON.stringify({ plan: 'monthly' }),
  });
  assert.equal(okRes.status, 200);
  assert.equal(
    mockStripe.calls.createCheckoutSession[0].successUrl,
    'https://trusted.akiume.jp/signup/thanks?session_id={CHECKOUT_SESSION_ID}',
  );
  assert.equal(
    mockStripe.calls.createCheckoutSession[0].cancelUrl,
    'https://trusted.akiume.jp/#pricing',
  );
});

test('R1-7 [major]: POST /webhook/stripe verifies HMAC over raw request bytes including UTF-8 BOM', async () => {
  const store = createInMemoryFirestoreAdapter(() => BASE_NOW);
  const mockStripe = createMockStripeClient();
  mockStripe.subscriptions.set('sub_bom_001', {
    id: 'sub_bom_001',
    customerId: 'cus_bom_001',
    status: 'trialing',
    priceId: TEST_PRICE_MONTHLY,
    trialEnd: new Date('2027-01-20T00:00:00.000Z'),
    currentPeriodEnd: new Date('2027-01-20T00:00:00.000Z'),
    cancelAtPeriodEnd: false,
    metadataTenantId: null,
    metadataPlanType: 'monthly',
  });

  const app = createPublicApp({
    getStore: () => store,
    stripeClient: mockStripe,
    env: baseEnv(),
    now: () => BASE_NOW,
    logInfo: () => {},
    logError: () => {},
  });

  const bom = Buffer.from([0xef, 0xbb, 0xbf]);
  const jsonBytes = Buffer.from(
    JSON.stringify({
      id: 'evt_test_bom_000001',
      type: 'checkout.session.completed',
      created: BASE_NOW_SEC,
      data: {
        object: {
          id: 'cs_test_bom_session01',
          customer: 'cus_bom_001',
          subscription: 'sub_bom_001',
          payment_status: 'no_payment_required',
          metadata: { planType: 'monthly' },
        },
      },
    }),
    'utf8',
  );
  const rawPayloadWithBom = Buffer.concat([bom, jsonBytes]);
  const sig = signStripeWebhookPayload(rawPayloadWithBom, TEST_WEBHOOK_SECRET, BASE_NOW_SEC);

  const res = await app.request('https://akiume.sagaraka.jp/webhook/stripe', {
    method: 'POST',
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'stripe-signature': sig,
    },
    body: rawPayloadWithBom,
  });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { received: true });
  const saved = await store.getBillingSignup('cs_test_bom_session01');
  assert.equal(saved?.stripeCustomerId, 'cus_bom_001');
  assert.equal(saved?.status, 'trialing');
});

test('R1-8 & R1-9 [minor]: create-checkout-link.mjs rejects non-bare-origin base URLs, and /signup/thanks ignores the plan query', async () => {
  const mockStripe = createMockStripeClient();

  for (const badBaseUrl of [
    'https://example.invalid/?from=demo',
    'https://example.invalid/#hash',
    'https://example.invalid/nested/path',
    'http://example.invalid',
  ]) {
    const errOut = [];
    const code = await runCheckoutLinkCli(
      ['--tenant', 'salon-a', '--plan', 'yearly', '--base-url', badBaseUrl, '--dry-run'],
      {
        env: baseEnv(),
        stripeClient: mockStripe,
        stdout: (l) => errOut.push(l),
        stderr: (l) => errOut.push(l),
      },
    );
    assert.equal(code, 1, `Invalid --base-url ${badBaseUrl} must be rejected`);
  }

  // Env var with query/fragment also rejected
  const badEnvOut = [];
  assert.equal(
    await runCheckoutLinkCli(['--tenant', 'salon-a', '--plan', 'yearly', '--dry-run'], {
      env: baseEnv({ PUBLIC_BASE_URL: 'https://example.invalid/?from=demo' }),
      stripeClient: mockStripe,
      stdout: (l) => badEnvOut.push(l),
      stderr: (l) => badEnvOut.push(l),
    }),
    1,
  );

  // Valid yearly link defaults to the standard trial page
  const yearlyOut = [];
  assert.equal(
    await runCheckoutLinkCli(['--tenant', 'salon-a', '--plan', 'yearly', '--dry-run'], {
      env: baseEnv({ PUBLIC_BASE_URL: 'https://akiume.sagaraka.jp/' }),
      stripeClient: mockStripe,
      stdout: (l) => yearlyOut.push(l),
      stderr: (l) => yearlyOut.push(l),
    }),
    0,
  );
  const yearlyPlan = JSON.parse(yearlyOut.join('\n'));
  assert.equal(
    yearlyPlan.successUrl,
    'https://akiume.sagaraka.jp/signup/thanks?session_id={CHECKOUT_SESSION_ID}',
  );
  assert.equal(yearlyPlan.cancelUrl, 'https://akiume.sagaraka.jp/#pricing');

  const store = createInMemoryFirestoreAdapter(() => BASE_NOW);
  const app = createPublicApp({
    getStore: () => store,
    env: { APP_ENV: 'prod', LP_SITE_URL: 'https://akiume.sagaraka.jp' },
  });

  const monitorRes = await app.request(
    'https://akiume.sagaraka.jp/signup/thanks?session_id=cs_live_1234567890abcdef&plan=monitor',
  );
  assert.equal(monitorRes.status, 200);
  const monitorHtml = await monitorRes.text();
  assert.ok(monitorHtml.includes('REF-90ABCDEF'));

  const standardHtml = await (
    await app.request('https://akiume.sagaraka.jp/signup/thanks?session_id=cs_live_1234567890abcdef')
  ).text();
  assert.equal(monitorHtml, standardHtml);
  assert.ok(standardHtml.includes('30日間無料お試しのお申し込みを受け付けました'));
  assert.ok(standardHtml.includes('30日間の無料お試し期間中'));

  const xssPlanHtml = await (
    await app.request('https://akiume.sagaraka.jp/signup/thanks?plan=%3Cscript%3Ealert(1)%3C%2Fscript%3E')
  ).text();
  assert.ok(xssPlanHtml.includes('30日間無料お試しのお申し込みを受け付けました'));
  assert.equal(xssPlanHtml.includes('alert(1)'), false);
});

test('R1-10 [minor]: docs/onboarding.md documents non-uniqueness of REF-XXXXXXXX, multi-factor Session ID resolution, and PUBLIC_BASE_URL HTTPS origin requirement', async () => {
  const onboardingDoc = await readFile(new URL('../docs/onboarding.md', import.meta.url), 'utf8');
  assert.ok(onboardingDoc.includes('一意の ID ではありません'));
  assert.ok(onboardingDoc.includes('PUBLIC_BASE_URL'));
  assert.ok(onboardingDoc.includes('Stripe Dashboard'));
  assert.ok(onboardingDoc.includes('linkedTenantId == null'));
  assert.ok(onboardingDoc.includes('--dry-run'));
});

test('R2-1 [P1]: authoritativeSnapshot from same-second Stripe lookup never rolls back newer sec+1 past_due committed while lookup was in flight', async () => {
  const store = createInMemoryFirestoreAdapter(() => BASE_NOW);
  const sec100 = BASE_NOW_SEC + 100;
  const sec101 = BASE_NOW_SEC + 101;

  await store.upsertBillingSignup('cs_test_r2_1_0001', {
    stripeCustomerId: 'cus_r2_1',
    stripeSubscriptionId: 'sub_r2_1',
    planType: 'monthly',
    status: 'trialing',
    linkedTenantId: 'salon-a',
    stripeEventCreated: sec100,
  });
  await store.upsertTenantBilling('salon-a', {
    stripeCustomerId: 'cus_r2_1',
    stripeSubscriptionId: 'sub_r2_1',
    checkoutSessionId: 'cs_test_r2_1_0001',
    planType: 'monthly',
    status: 'trialing',
    stripeEventCreated: sec100,
  });

  let releaseLookup;
  const lookupStarted = new Promise((resolve) => {
    releaseLookup = resolve;
  });
  let continueLookup;
  const lookupGate = new Promise((resolve) => {
    continueLookup = resolve;
  });

  const baseMock = createMockStripeClient();
  const pausingStripe = {
    ...baseMock,
    async getSubscription(subscriptionId) {
      baseMock.calls.getSubscription.push(subscriptionId);
      releaseLookup();
      await lookupGate;
      // Stale snapshot returned by Stripe BEFORE sec 101 failure
      return {
        id: subscriptionId,
        customerId: 'cus_r2_1',
        status: 'active',
        priceId: TEST_PRICE_MONTHLY,
        trialEnd: null,
        currentPeriodEnd: new Date('2027-01-20T00:00:00.000Z'),
        cancelAtPeriodEnd: false,
        metadataTenantId: 'salon-a',
        metadataPlanType: 'monthly',
      };
    },
  };

  const app = createPublicApp({
    getStore: () => store,
    stripeClient: pausingStripe,
    verifyToken: createTestVerifyToken(),
    env: baseEnv(),
    now: () => BASE_NOW,
    logInfo: () => {},
    logError: () => {},
  });

  const postWebhook = (eventObj) => {
    const raw = JSON.stringify(eventObj);
    return app.request('https://akiume.sagaraka.jp/webhook/stripe', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'stripe-signature': signStripeWebhookPayload(raw, TEST_WEBHOOK_SECRET, BASE_NOW_SEC),
      },
      body: raw,
    });
  };

  // Start sec 100 conflicting update (trialing -> active at sec 100) which triggers Stripe getSubscription lookup
  const sec100Promise = postWebhook({
    id: 'evt_test_r2_1_sec100',
    type: 'customer.subscription.updated',
    created: sec100,
    data: {
      object: {
        id: 'sub_r2_1',
        customer: 'cus_r2_1',
        status: 'active',
        items: { data: [{ price: { id: TEST_PRICE_MONTHLY } }] },
        metadata: { tenantId: 'salon-a' },
      },
    },
  });

  await lookupStarted;

  // While sec 100 lookup is paused, newer sec 101 invoice.payment_failed commits past_due to BOTH records
  const sec101Res = await postWebhook({
    id: 'evt_test_r2_1_sec101',
    type: 'invoice.payment_failed',
    created: sec101,
    data: {
      object: {
        id: 'in_r2_1_fail',
        customer: 'cus_r2_1',
        subscription: 'sub_r2_1',
      },
    },
  });
  assert.equal(sec101Res.status, 200);
  assert.equal((await store.getTenantBilling('salon-a'))?.status, 'past_due');
  assert.equal((await store.getBillingSignup('cs_test_r2_1_0001'))?.status, 'past_due');

  // Now let sec 100 authoritativeSnapshot (active) finish -> MUST NOT roll back sec 101 past_due!
  continueLookup();
  const sec100Res = await sec100Promise;
  assert.equal(sec100Res.status, 200);

  assert.equal((await store.getTenantBilling('salon-a'))?.status, 'past_due');
  assert.equal((await store.getBillingSignup('cs_test_r2_1_0001'))?.status, 'past_due');

  const slotRes = await app.request('https://akiume.sagaraka.jp/api/liff/salon-a/admin/slots', {
    method: 'POST',
    headers: { Authorization: 'Bearer staff-token', 'content-type': 'application/json' },
    body: JSON.stringify({ date: '2026-12-20', time: '16:00', durationMinutes: 60 }),
  });
  assert.equal(slotRes.status, 402);
  assert.equal((await slotRes.json()).error, 'billing_suspended');
});

test('R2-2 [P1]: canceled old Sub A (sec 101) never blocks switching to new Sub B checkout (sec 100) and subsequent Sub B updates (sec 102)', async () => {
  const store = createInMemoryFirestoreAdapter(() => BASE_NOW);
  const mockStripe = createMockStripeClient();
  const sec50 = BASE_NOW_SEC + 50;
  const sec100 = BASE_NOW_SEC + 100;
  const sec101 = BASE_NOW_SEC + 101;
  const sec102 = BASE_NOW_SEC + 102;

  // Start with active Sub A (created at sec 50)
  await store.upsertBillingSignup('cs_test_r2_2_suba01', {
    stripeCustomerId: 'cus_r2_old_a',
    stripeSubscriptionId: 'sub_r2_old_a',
    planType: 'monthly',
    status: 'active',
    linkedTenantId: 'salon-a',
    subscriptionCreatedAt: sec50,
    stripeEventCreated: sec50,
  });
  await store.upsertTenantBilling('salon-a', {
    stripeCustomerId: 'cus_r2_old_a',
    stripeSubscriptionId: 'sub_r2_old_a',
    checkoutSessionId: 'cs_test_r2_2_suba01',
    planType: 'monthly',
    status: 'active',
    subscriptionCreatedAt: sec50,
    stripeEventCreated: sec50,
  });

  mockStripe.subscriptions.set('sub_r2_new_b', {
    id: 'sub_r2_new_b',
    customerId: 'cus_r2_new_b',
    status: 'active',
    priceId: TEST_PRICE_YEARLY,
    trialEnd: null,
    currentPeriodEnd: new Date('2027-12-20T00:00:00.000Z'),
    cancelAtPeriodEnd: false,
    createdAtSeconds: sec100,
    metadataTenantId: 'salon-a',
    metadataPlanType: 'yearly',
  });

  const app = createPublicApp({
    getStore: () => store,
    stripeClient: mockStripe,
    verifyToken: createTestVerifyToken(),
    enqueueRefill: async () => {},
    enqueueTimeout: async () => {},
    enqueueAutoClose: async () => {},
    env: baseEnv(),
    now: () => BASE_NOW,
    logInfo: () => {},
    logError: () => {},
  });

  const postWebhook = (eventObj) => {
    const raw = JSON.stringify(eventObj);
    return app.request('https://akiume.sagaraka.jp/webhook/stripe', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'stripe-signature': signStripeWebhookPayload(raw, TEST_WEBHOOK_SECRET, BASE_NOW_SEC),
      },
      body: raw,
    });
  };

  // 1) Sub A deleted at sec 101 -> tenant becomes canceled with lastStripeEventCreated = sec101
  assert.equal((await postWebhook({
    id: 'evt_test_r2_2_del_a',
    type: 'customer.subscription.deleted',
    created: sec101,
    data: {
      object: {
        id: 'sub_r2_old_a',
        customer: 'cus_r2_old_a',
        status: 'canceled',
        created: sec50,
        items: { data: [{ price: { id: TEST_PRICE_MONTHLY } }] },
        metadata: { tenantId: 'salon-a', planType: 'monthly' },
      },
    },
  })).status, 200);
  assert.equal((await store.getTenantBilling('salon-a'))?.status, 'canceled');

  // 2) New Sub B checkout.session.completed arrives with sec 100 (< sec 101!) -> MUST switch tenant to Sub B!
  assert.equal((await postWebhook({
    id: 'evt_test_r2_2_chk_b',
    type: 'checkout.session.completed',
    created: sec100,
    data: {
      object: {
        id: 'cs_test_r2_2_subb01',
        customer: 'cus_r2_new_b',
        subscription: 'sub_r2_new_b',
        payment_status: 'paid',
        metadata: { tenantId: 'salon-a', planType: 'yearly' },
      },
    },
  })).status, 200);

  let current = await store.getTenantBilling('salon-a');
  assert.equal(current?.stripeSubscriptionId, 'sub_r2_new_b');
  assert.equal(current?.stripeCustomerId, 'cus_r2_new_b');
  assert.equal(current?.status, 'active');
  assert.equal(current?.planType, 'yearly');

  // 3) Sub B update at sec 102 applies cleanly
  const extendedEndSec = Math.floor(new Date('2028-12-20T00:00:00.000Z').getTime() / 1000);
  assert.equal((await postWebhook({
    id: 'evt_test_r2_2_upd_b',
    type: 'customer.subscription.updated',
    created: sec102,
    data: {
      object: {
        id: 'sub_r2_new_b',
        customer: 'cus_r2_new_b',
        status: 'active',
        created: sec100,
        current_period_end: extendedEndSec,
        cancel_at_period_end: false,
        items: { data: [{ price: { id: TEST_PRICE_YEARLY } }] },
        metadata: { tenantId: 'salon-a', planType: 'yearly' },
      },
    },
  })).status, 200);

  current = await store.getTenantBilling('salon-a');
  assert.equal(current?.stripeSubscriptionId, 'sub_r2_new_b');
  assert.equal(current?.currentPeriodEnd?.getTime(), extendedEndSec * 1000);

  // Portal resolves to Sub B's customer cus_r2_new_b and slot posting succeeds (201)
  const staffHeaders = { Authorization: 'Bearer staff-token', 'content-type': 'application/json' };
  const portalRes = await app.request('https://akiume.sagaraka.jp/api/liff/salon-a/admin/billing/portal', {
    method: 'POST',
    headers: staffHeaders,
  });
  assert.equal(portalRes.status, 200);
  assert.equal(mockStripe.calls.createBillingPortalSession[0].customerId, 'cus_r2_new_b');

  const slotRes = await app.request('https://akiume.sagaraka.jp/api/liff/salon-a/admin/slots', {
    method: 'POST',
    headers: staffHeaders,
    body: JSON.stringify({ date: '2026-12-20', time: '16:00', durationMinutes: 60 }),
  });
  assert.equal(slotRes.status, 201);
});

test('R2-3 [P2]: tenant-bound checkout (sec 100) completing after same-sub payment_failed (sec 101) converges BOTH signup and tenant to past_due without split-brain', async () => {
  const store = createInMemoryFirestoreAdapter(() => BASE_NOW);
  const sec100 = BASE_NOW_SEC + 100;
  const sec101 = BASE_NOW_SEC + 101;

  let checkoutStartedResolve;
  const checkoutStarted = new Promise((resolve) => {
    checkoutStartedResolve = resolve;
  });
  let checkoutResume;
  const checkoutGate = new Promise((resolve) => {
    checkoutResume = resolve;
  });

  const baseMock = createMockStripeClient();
  let pausedCheckoutOnce = false;
  const pausingStripe = {
    ...baseMock,
    async getSubscription(subscriptionId) {
      if (!pausedCheckoutOnce) {
        pausedCheckoutOnce = true;
        checkoutStartedResolve();
        await checkoutGate;
      }
      return {
        id: subscriptionId,
        customerId: 'cus_r2_3',
        status: 'active',
        priceId: TEST_PRICE_MONTHLY,
        trialEnd: null,
        currentPeriodEnd: new Date('2027-01-20T00:00:00.000Z'),
        cancelAtPeriodEnd: false,
        createdAtSeconds: sec100,
        metadataTenantId: 'salon-a',
        metadataPlanType: 'monthly',
      };
    },
  };

  const app = createPublicApp({
    getStore: () => store,
    stripeClient: pausingStripe,
    env: baseEnv(),
    now: () => BASE_NOW,
    logInfo: () => {},
    logError: () => {},
  });

  const postWebhook = (eventObj) => {
    const raw = JSON.stringify(eventObj);
    return app.request('https://akiume.sagaraka.jp/webhook/stripe', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'stripe-signature': signStripeWebhookPayload(raw, TEST_WEBHOOK_SECRET, BASE_NOW_SEC),
      },
      body: raw,
    });
  };

  // Start sec 100 checkout.session.completed (pauses in getSubscription)
  const checkoutPromise = postWebhook({
    id: 'evt_test_r2_3_chk100',
    type: 'checkout.session.completed',
    created: sec100,
    data: {
      object: {
        id: 'cs_test_r2_3_split01',
        customer: 'cus_r2_3',
        subscription: 'sub_r2_3',
        payment_status: 'paid',
        customer_details: { email: TEST_EMAIL },
        custom_fields: [{ key: 'store_name', text: { value: TEST_STORE_NAME } }],
        metadata: { tenantId: 'salon-a', planType: 'monthly' },
      },
    },
  });

  await checkoutStarted;

  // Before checkout commits, sec 101 invoice.payment_failed runs for same sub_r2_3 & salon-a
  const failRes = await postWebhook({
    id: 'evt_test_r2_3_pf101',
    type: 'invoice.payment_failed',
    created: sec101,
    data: {
      object: {
        id: 'in_r2_3_fail',
        customer: 'cus_r2_3',
        subscription: 'sub_r2_3',
        subscription_details: { metadata: { tenantId: 'salon-a' } },
      },
    },
  });
  assert.equal(failRes.status, 200);
  assert.equal((await store.getTenantBilling('salon-a'))?.status, 'past_due');

  // Resume checkout -> BOTH billingSignups and tenants/salon-a/billing/current MUST be past_due!
  checkoutResume();
  assert.equal((await checkoutPromise).status, 200);

  const signup = await store.getBillingSignup('cs_test_r2_3_split01');
  const tenant = await store.getTenantBilling('salon-a');
  assert.equal(signup?.status, 'past_due');
  assert.equal(signup?.linkedTenantId, 'salon-a');
  assert.equal(signup?.storeName, TEST_STORE_NAME);
  assert.equal(signup?.lastStripeEventCreated, sec101);
  assert.equal(tenant?.status, 'past_due');
  assert.equal(tenant?.checkoutSessionId, 'cs_test_r2_3_split01');
  assert.equal(tenant?.lastStripeEventCreated, sec101);
});

test('R2-4 [P2]: same-second currentPeriodEnd regression (700 -> 600) with identical status triggers Stripe authoritative lookup and keeps 700', async () => {
  const store = createInMemoryFirestoreAdapter(() => BASE_NOW);
  const mockStripe = createMockStripeClient();
  const sameSec = BASE_NOW_SEC + 200;
  const period700 = BASE_NOW_SEC + 700;
  const period600 = BASE_NOW_SEC + 600;

  mockStripe.subscriptions.set('sub_r2_4', {
    id: 'sub_r2_4',
    customerId: 'cus_r2_4',
    status: 'active',
    priceId: TEST_PRICE_MONTHLY,
    trialEnd: null,
    currentPeriodEnd: new Date(period700 * 1000),
    cancelAtPeriodEnd: false,
    metadataTenantId: 'salon-a',
    metadataPlanType: 'monthly',
  });

  await store.upsertBillingSignup('cs_test_r2_4_0001', {
    stripeCustomerId: 'cus_r2_4',
    stripeSubscriptionId: 'sub_r2_4',
    planType: 'monthly',
    status: 'active',
    currentPeriodEnd: new Date(period700 * 1000),
    cancelAtPeriodEnd: false,
    linkedTenantId: 'salon-a',
    stripeEventCreated: sameSec,
  });
  await store.upsertTenantBilling('salon-a', {
    stripeCustomerId: 'cus_r2_4',
    stripeSubscriptionId: 'sub_r2_4',
    checkoutSessionId: 'cs_test_r2_4_0001',
    planType: 'monthly',
    status: 'active',
    currentPeriodEnd: new Date(period700 * 1000),
    cancelAtPeriodEnd: false,
    stripeEventCreated: sameSec,
  });

  const app = createPublicApp({
    getStore: () => store,
    stripeClient: mockStripe,
    env: baseEnv(),
    now: () => BASE_NOW,
    logInfo: () => {},
    logError: () => {},
  });

  // Deliver same-second update with same status=active/cancel_at_period_end=false but regressed current_period_end=600
  const raw = JSON.stringify({
    id: 'evt_test_r2_4_period600',
    type: 'customer.subscription.updated',
    created: sameSec,
    data: {
      object: {
        id: 'sub_r2_4',
        customer: 'cus_r2_4',
        status: 'active',
        cancel_at_period_end: false,
        current_period_end: period600,
        items: { data: [{ price: { id: TEST_PRICE_MONTHLY } }] },
        metadata: { tenantId: 'salon-a', planType: 'monthly' },
      },
    },
  });
  const res = await app.request('https://akiume.sagaraka.jp/webhook/stripe', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'stripe-signature': signStripeWebhookPayload(raw, TEST_WEBHOOK_SECRET, BASE_NOW_SEC),
    },
    body: raw,
  });
  assert.equal(res.status, 200);
  assert.equal(mockStripe.calls.getSubscription.includes('sub_r2_4'), true, 'Must resolve same-second period diff via Stripe API');
  assert.equal((await store.getTenantBilling('salon-a'))?.currentPeriodEnd?.getTime(), period700 * 1000);
  assert.equal((await store.getBillingSignup('cs_test_r2_4_0001'))?.currentPeriodEnd?.getTime(), period700 * 1000);
});

test('R2-5 [P3]: pre-normalization URL syntax rejects /private/.., https:host, and https:///host across Checkout API and create-checkout-link.mjs', async () => {
  const malformedOrigins = [
    'https://example.invalid/private/..',
    'https:example.invalid',
    'https:///example.invalid',
  ];

  const store = createInMemoryFirestoreAdapter(() => BASE_NOW);
  const mockStripe = createMockStripeClient();

  for (const badOrigin of malformedOrigins) {
    assert.equal(parseSafeHttpsOrigin(badOrigin), null, `parseSafeHttpsOrigin must reject ${badOrigin}`);

    const app = createPublicApp({
      getStore: () => store,
      stripeClient: mockStripe,
      env: baseEnv({ PUBLIC_BASE_URL: badOrigin, LP_PUBLIC_BASE_URL: '', LP_SITE_URL: '' }),
      now: () => BASE_NOW,
    });
    const res = await app.request('https://akiume.sagaraka.jp/api/billing/checkout', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ plan: 'monthly' }),
    });
    assert.equal(res.status, 503, `Checkout API must return 503 for PUBLIC_BASE_URL=${badOrigin}`);
    assert.equal((await res.json()).error, 'billing_not_configured');

    const cliOut = [];
    const code = await runCheckoutLinkCli(
      ['--tenant', 'salon-a', '--plan', 'yearly', '--base-url', badOrigin, '--dry-run'],
      {
        env: baseEnv(),
        stripeClient: mockStripe,
        stdout: (l) => cliOut.push(l),
        stderr: (l) => cliOut.push(l),
      },
    );
    assert.equal(code, 1, `create-checkout-link.mjs must reject --base-url=${badOrigin}`);
  }
});

test('R3-1 [P1]: delayed Checkout for old Sub A (created=50) never overwrites canceled newer Sub B (created=100, deleted sec 101) and keeps slots suspended (402)', async () => {
  const store = createInMemoryFirestoreAdapter(() => BASE_NOW);
  const sec50 = BASE_NOW_SEC + 50;
  const sec99 = BASE_NOW_SEC + 99;
  const sec100 = BASE_NOW_SEC + 100;
  const sec101 = BASE_NOW_SEC + 101;

  let oldCheckoutStartedResolve;
  const oldCheckoutStarted = new Promise((resolve) => {
    oldCheckoutStartedResolve = resolve;
  });
  let oldCheckoutResume;
  const oldCheckoutGate = new Promise((resolve) => {
    oldCheckoutResume = resolve;
  });

  const baseMock = createMockStripeClient();
  const stagedStripe = {
    ...baseMock,
    async getSubscription(subscriptionId) {
      if (subscriptionId === 'sub_r3_1_old_a') {
        oldCheckoutStartedResolve();
        await oldCheckoutGate;
        // Stale snapshot fetched while Sub A was still active before cancellation
        return {
          id: 'sub_r3_1_old_a',
          customerId: 'cus_r3_1_old_a',
          status: 'active',
          priceId: TEST_PRICE_MONTHLY,
          trialEnd: null,
          currentPeriodEnd: new Date('2027-01-20T00:00:00.000Z'),
          cancelAtPeriodEnd: false,
          createdAtSeconds: sec50,
          metadataTenantId: 'salon-a',
          metadataPlanType: 'monthly',
        };
      }
      if (subscriptionId === 'sub_r3_1_new_b') {
        return {
          id: 'sub_r3_1_new_b',
          customerId: 'cus_r3_1_new_b',
          status: 'active',
          priceId: TEST_PRICE_YEARLY,
          trialEnd: null,
          currentPeriodEnd: new Date('2027-12-20T00:00:00.000Z'),
          cancelAtPeriodEnd: false,
          createdAtSeconds: sec100,
          metadataTenantId: 'salon-a',
          metadataPlanType: 'yearly',
        };
      }
      return baseMock.getSubscription(subscriptionId);
    },
  };

  const app = createPublicApp({
    getStore: () => store,
    stripeClient: stagedStripe,
    verifyToken: createTestVerifyToken(),
    enqueueRefill: async () => {},
    enqueueTimeout: async () => {},
    enqueueAutoClose: async () => {},
    env: baseEnv(),
    now: () => BASE_NOW,
    logInfo: () => {},
    logError: () => {},
  });

  const postWebhook = (eventObj) => {
    const raw = JSON.stringify(eventObj);
    return app.request('https://akiume.sagaraka.jp/webhook/stripe', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'stripe-signature': signStripeWebhookPayload(raw, TEST_WEBHOOK_SECRET, BASE_NOW_SEC),
      },
      body: raw,
    });
  };

  // 1) Old Sub A (created=50) Checkout starts and pauses
  const oldCheckoutPromise = postWebhook({
    id: 'evt_test_r3_1_chk_a',
    type: 'checkout.session.completed',
    created: sec50,
    data: {
      object: {
        id: 'cs_test_r3_1_suba01',
        customer: 'cus_r3_1_old_a',
        subscription: 'sub_r3_1_old_a',
        created: sec50,
        payment_status: 'paid',
        metadata: { tenantId: 'salon-a', planType: 'monthly' },
      },
    },
  });
  await oldCheckoutStarted;

  // 2) Old Sub A deleted at sec 99
  assert.equal((await postWebhook({
    id: 'evt_test_r3_1_del_a',
    type: 'customer.subscription.deleted',
    created: sec99,
    data: {
      object: {
        id: 'sub_r3_1_old_a',
        customer: 'cus_r3_1_old_a',
        status: 'canceled',
        created: sec50,
        items: { data: [{ price: { id: TEST_PRICE_MONTHLY } }] },
        metadata: { tenantId: 'salon-a', planType: 'monthly' },
      },
    },
  })).status, 200);

  // 3) New Sub B (created=100) Checkout completes at sec 100
  assert.equal((await postWebhook({
    id: 'evt_test_r3_1_chk_b',
    type: 'checkout.session.completed',
    created: sec100,
    data: {
      object: {
        id: 'cs_test_r3_1_subb01',
        customer: 'cus_r3_1_new_b',
        subscription: 'sub_r3_1_new_b',
        created: sec100,
        payment_status: 'paid',
        metadata: { tenantId: 'salon-a', planType: 'yearly' },
      },
    },
  })).status, 200);

  // 4) New Sub B deleted at sec 101 -> tenant is now canceled on Sub B
  assert.equal((await postWebhook({
    id: 'evt_test_r3_1_del_b',
    type: 'customer.subscription.deleted',
    created: sec101,
    data: {
      object: {
        id: 'sub_r3_1_new_b',
        customer: 'cus_r3_1_new_b',
        status: 'canceled',
        created: sec100,
        items: { data: [{ price: { id: TEST_PRICE_YEARLY } }] },
        metadata: { tenantId: 'salon-a', planType: 'yearly' },
      },
    },
  })).status, 200);

  // 5) Delayed old Sub A Checkout resumes -> MUST NOT regress tenant back to Sub A active!
  oldCheckoutResume();
  assert.equal((await oldCheckoutPromise).status, 200);

  const current = await store.getTenantBilling('salon-a');
  assert.equal(current?.stripeSubscriptionId, 'sub_r3_1_new_b');
  assert.equal(current?.stripeCustomerId, 'cus_r3_1_new_b');
  assert.equal(current?.status, 'canceled');
  assert.equal(current?.subscriptionCreatedAt, sec100);

  const slotRes = await app.request('https://akiume.sagaraka.jp/api/liff/salon-a/admin/slots', {
    method: 'POST',
    headers: { Authorization: 'Bearer staff-token', 'content-type': 'application/json' },
    body: JSON.stringify({ date: '2026-12-20', time: '16:00', durationMinutes: 60 }),
  });
  assert.equal(slotRes.status, 402);
  assert.equal((await slotRes.json()).error, 'billing_suspended');
});

test('R3-2 [P1]: payment_failed for new Sub B (sec 102) arriving before Sub B Checkout (sec 100) while tenant holds canceled Sub A promotes to Sub B past_due and suspends slots (402)', async () => {
  const store = createInMemoryFirestoreAdapter(() => BASE_NOW);
  const sec50 = BASE_NOW_SEC + 50;
  const sec99 = BASE_NOW_SEC + 99;
  const sec100 = BASE_NOW_SEC + 100;
  const sec102 = BASE_NOW_SEC + 102;

  // Tenant currently holds canceled old Sub A (created=50, deleted=99)
  await store.upsertBillingSignup('cs_test_r3_2_suba01', {
    stripeCustomerId: 'cus_r3_2_old_a',
    stripeSubscriptionId: 'sub_r3_2_old_a',
    planType: 'monthly',
    status: 'canceled',
    linkedTenantId: 'salon-a',
    subscriptionCreatedAt: sec50,
    stripeEventCreated: sec99,
  });
  await store.upsertTenantBilling('salon-a', {
    stripeCustomerId: 'cus_r3_2_old_a',
    stripeSubscriptionId: 'sub_r3_2_old_a',
    checkoutSessionId: 'cs_test_r3_2_suba01',
    planType: 'monthly',
    status: 'canceled',
    subscriptionCreatedAt: sec50,
    stripeEventCreated: sec99,
  });

  let checkoutBStartedResolve;
  const checkoutBStarted = new Promise((resolve) => {
    checkoutBStartedResolve = resolve;
  });
  let checkoutBResume;
  const checkoutBGate = new Promise((resolve) => {
    checkoutBResume = resolve;
  });

  let pausedOnce = false;
  const baseMock = createMockStripeClient();
  const stagedStripe = {
    ...baseMock,
    async getSubscription(subscriptionId) {
      if (subscriptionId === 'sub_r3_2_new_b') {
        if (!pausedOnce) {
          pausedOnce = true;
          checkoutBStartedResolve();
          await checkoutBGate;
        }
        return {
          id: 'sub_r3_2_new_b',
          customerId: 'cus_r3_2_new_b',
          status: 'active',
          priceId: TEST_PRICE_YEARLY,
          trialEnd: null,
          currentPeriodEnd: new Date('2027-12-20T00:00:00.000Z'),
          cancelAtPeriodEnd: false,
          createdAtSeconds: sec100,
          metadataTenantId: 'salon-a',
          metadataPlanType: 'yearly',
        };
      }
      return baseMock.getSubscription(subscriptionId);
    },
  };

  const app = createPublicApp({
    getStore: () => store,
    stripeClient: stagedStripe,
    verifyToken: createTestVerifyToken(),
    enqueueRefill: async () => {},
    enqueueTimeout: async () => {},
    enqueueAutoClose: async () => {},
    env: baseEnv(),
    now: () => BASE_NOW,
    logInfo: () => {},
    logError: () => {},
  });

  const postWebhook = (eventObj) => {
    const raw = JSON.stringify(eventObj);
    return app.request('https://akiume.sagaraka.jp/webhook/stripe', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'stripe-signature': signStripeWebhookPayload(raw, TEST_WEBHOOK_SECRET, BASE_NOW_SEC),
      },
      body: raw,
    });
  };

  // 1) New Sub B Checkout (sec 100) starts and pauses
  const checkoutBPromise = postWebhook({
    id: 'evt_test_r3_2_chk_b',
    type: 'checkout.session.completed',
    created: sec100,
    data: {
      object: {
        id: 'cs_test_r3_2_subb01',
        customer: 'cus_r3_2_new_b',
        subscription: 'sub_r3_2_new_b',
        created: sec100,
        payment_status: 'paid',
        metadata: { tenantId: 'salon-a', planType: 'yearly' },
      },
    },
  });
  await checkoutBStarted;

  // 2) New Sub B invoice.payment_failed (sec 102) arrives BEFORE Checkout commits
  assert.equal((await postWebhook({
    id: 'evt_test_r3_2_pf_b',
    type: 'invoice.payment_failed',
    created: sec102,
    data: {
      object: {
        id: 'in_r3_2_fail_b',
        customer: 'cus_r3_2_new_b',
        subscription: 'sub_r3_2_new_b',
        subscription_details: { metadata: { tenantId: 'salon-a' } },
      },
    },
  })).status, 200);

  // Tenant must already be promoted to Sub B past_due (not skipped as different_subscription!)
  let tenant = await store.getTenantBilling('salon-a');
  assert.equal(tenant?.stripeSubscriptionId, 'sub_r3_2_new_b');
  assert.equal(tenant?.status, 'past_due');
  assert.equal(tenant?.lastStripeEventCreated, sec102);

  // 3) Sub B Checkout (sec 100, active) resumes -> BOTH signup & tenant MUST stay past_due!
  checkoutBResume();
  assert.equal((await checkoutBPromise).status, 200);

  tenant = await store.getTenantBilling('salon-a');
  const signup = await store.getBillingSignup('cs_test_r3_2_subb01');
  assert.equal(tenant?.stripeSubscriptionId, 'sub_r3_2_new_b');
  assert.equal(tenant?.stripeCustomerId, 'cus_r3_2_new_b');
  assert.equal(tenant?.status, 'past_due');
  assert.equal(tenant?.planType, 'yearly');
  assert.equal(tenant?.checkoutSessionId, 'cs_test_r3_2_subb01');
  assert.equal(tenant?.lastStripeEventCreated, sec102);
  assert.equal(signup?.status, 'past_due');
  assert.equal(signup?.planType, 'yearly');
  assert.equal(signup?.lastStripeEventCreated, sec102);

  const slotRes = await app.request('https://akiume.sagaraka.jp/api/liff/salon-a/admin/slots', {
    method: 'POST',
    headers: { Authorization: 'Bearer staff-token', 'content-type': 'application/json' },
    body: JSON.stringify({ date: '2026-12-20', time: '16:00', durationMinutes: 60 }),
  });
  assert.equal(slotRes.status, 402);
  assert.equal((await slotRes.json()).error, 'billing_suspended');
});

test('R3-3 [P2]: leading minimal invoice.payment_failed (sec 101) followed by yearly Checkout (sec 100) preserves past_due while backfilling yearly plan, trialEnd, currentPeriodEnd, and subscriptionCreatedAt=100 on BOTH records', async () => {
  const store = createInMemoryFirestoreAdapter(() => BASE_NOW);
  const sec100 = BASE_NOW_SEC + 100;
  const sec101 = BASE_NOW_SEC + 101;
  const expectedTrialEnd = new Date('2027-01-17T00:00:00.000Z');
  const expectedPeriodEnd = new Date('2028-01-17T00:00:00.000Z');

  let checkoutStartedResolve;
  const checkoutStarted = new Promise((resolve) => {
    checkoutStartedResolve = resolve;
  });
  let checkoutResume;
  const checkoutGate = new Promise((resolve) => {
    checkoutResume = resolve;
  });

  let callCount = 0;
  const baseMock = createMockStripeClient();
  const stagedStripe = {
    ...baseMock,
    async getSubscription(subscriptionId) {
      callCount += 1;
      if (callCount === 1) {
        // Call 1: Checkout (sec 100) fetches subscription with yearly plan + trialEnd + currentPeriodEnd + created=sec100
        checkoutStartedResolve();
        await checkoutGate;
        return {
          id: subscriptionId,
          customerId: 'cus_r3_3_yearly',
          status: 'trialing',
          priceId: TEST_PRICE_YEARLY,
          trialEnd: expectedTrialEnd,
          currentPeriodEnd: expectedPeriodEnd,
          cancelAtPeriodEnd: false,
          createdAtSeconds: sec100,
          metadataTenantId: 'salon-a',
          metadataPlanType: 'yearly',
        };
      }
      // Call 2: invoice.payment_failed receives a minimal Stripe response with unrecognized price & no period/created
      return {
        id: subscriptionId,
        customerId: 'cus_r3_3_yearly',
        status: 'past_due',
        priceId: null,
        trialEnd: null,
        currentPeriodEnd: null,
        cancelAtPeriodEnd: false,
        metadataTenantId: 'salon-a',
        metadataPlanType: null,
      };
    },
  };

  const app = createPublicApp({
    getStore: () => store,
    stripeClient: stagedStripe,
    verifyToken: createTestVerifyToken(),
    enqueueRefill: async () => {},
    enqueueTimeout: async () => {},
    enqueueAutoClose: async () => {},
    env: baseEnv(),
    now: () => BASE_NOW,
    logInfo: () => {},
    logError: () => {},
  });

  const postWebhook = (eventObj) => {
    const raw = JSON.stringify(eventObj);
    return app.request('https://akiume.sagaraka.jp/webhook/stripe', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'stripe-signature': signStripeWebhookPayload(raw, TEST_WEBHOOK_SECRET, BASE_NOW_SEC),
      },
      body: raw,
    });
  };

  // 1) Yearly Checkout (sec 100) starts and pauses
  const checkoutPromise = postWebhook({
    id: 'evt_test_r3_3_chk100',
    type: 'checkout.session.completed',
    created: sec100,
    data: {
      object: {
        id: 'cs_test_r3_3_yearly01',
        customer: 'cus_r3_3_yearly',
        subscription: 'sub_r3_3_yearly',
        created: sec100,
        payment_status: 'paid',
        customer_details: { email: TEST_EMAIL },
        custom_fields: [{ key: 'store_name', text: { value: TEST_STORE_NAME } }],
        metadata: { tenantId: 'salon-a', planType: 'yearly' },
      },
    },
  });
  await checkoutStarted;

  // 2) Minimal invoice.payment_failed (sec 101) arrives first with NO price/plan/period and lookup unavailable
  const pfRes = await postWebhook({
    id: 'evt_test_r3_3_pf101',
    type: 'invoice.payment_failed',
    created: sec101,
    data: {
      object: {
        id: 'in_r3_3_fail',
        customer: 'cus_r3_3_yearly',
        subscription: 'sub_r3_3_yearly',
        subscription_details: { metadata: { tenantId: 'salon-a' } },
      },
    },
  });
  assert.equal(pfRes.status, 200);

  // Tenant is immediately suspended with provisional monthly default (planTypeResolved: false)
  // and MUST NOT fabricate event.created (sec101) as subscriptionCreatedAt.
  let tenant = await store.getTenantBilling('salon-a');
  assert.equal(tenant?.status, 'past_due');
  assert.equal(tenant?.planTypeResolved, false);
  assert.equal(tenant?.subscriptionCreatedAt, undefined);

  // 3) Yearly Checkout (sec 100) resumes -> MUST keep past_due & sec101 while backfilling yearly, trialEnd, currentPeriodEnd, subscriptionCreatedAt=sec100!
  checkoutResume();
  assert.equal((await checkoutPromise).status, 200);

  tenant = await store.getTenantBilling('salon-a');
  const signup = await store.getBillingSignup('cs_test_r3_3_yearly01');

  assert.equal(tenant?.status, 'past_due');
  assert.equal(tenant?.planType, 'yearly');
  assert.equal(tenant?.planTypeResolved, undefined);
  assert.equal(tenant?.trialEnd?.getTime(), expectedTrialEnd.getTime());
  assert.equal(tenant?.currentPeriodEnd?.getTime(), expectedPeriodEnd.getTime());
  assert.equal(tenant?.checkoutSessionId, 'cs_test_r3_3_yearly01');
  assert.equal(tenant?.subscriptionCreatedAt, sec100);
  assert.equal(tenant?.lastStripeEventCreated, sec101);

  assert.equal(signup?.status, 'past_due');
  assert.equal(signup?.planType, 'yearly');
  assert.equal(signup?.planTypeResolved, undefined);
  assert.equal(signup?.trialEnd?.getTime(), expectedTrialEnd.getTime());
  assert.equal(signup?.currentPeriodEnd?.getTime(), expectedPeriodEnd.getTime());
  assert.equal(signup?.linkedTenantId, 'salon-a');
  assert.equal(signup?.storeName, TEST_STORE_NAME);
  assert.equal(signup?.subscriptionCreatedAt, sec100);
  assert.equal(signup?.lastStripeEventCreated, sec101);

  const slotRes = await app.request('https://akiume.sagaraka.jp/api/liff/salon-a/admin/slots', {
    method: 'POST',
    headers: { Authorization: 'Bearer staff-token', 'content-type': 'application/json' },
    body: JSON.stringify({ date: '2026-12-20', time: '16:00', durationMinutes: 60 }),
  });
  assert.equal(slotRes.status, 402);
  assert.equal((await slotRes.json()).error, 'billing_suspended');
});

test('R4-A [P1]: delayed invoice.payment_failed on canceled old Sub A (ts=110) during Stripe 502 never revives/promotes Sub A or fabricates subscriptionCreatedAt, allowing new Sub C (ts=105) to activate and post slots (201)', async () => {
  const store = createInMemoryFirestoreAdapter(() => BASE_NOW);
  const ts = (offset) => BASE_NOW_SEC + offset;

  // 1) Seed canceled old Sub A (created=50, deleted=111) and canceled newer Sub B (created=100, deleted=112)
  await store.upsertBillingSignup('cs_test_repro_sub_a', {
    stripeCustomerId: 'cus_repro_a',
    stripeSubscriptionId: 'sub_repro_a',
    planType: 'monthly',
    status: 'canceled',
    linkedTenantId: 'salon-a',
    subscriptionCreatedAt: ts(50),
    stripeEventCreated: ts(111),
  });
  await store.upsertBillingSignup('cs_test_repro_sub_b', {
    stripeCustomerId: 'cus_repro_b',
    stripeSubscriptionId: 'sub_repro_b',
    planType: 'monthly',
    status: 'canceled',
    linkedTenantId: 'salon-a',
    subscriptionCreatedAt: ts(100),
    stripeEventCreated: ts(112),
  });
  await store.upsertTenantBilling('salon-a', {
    stripeCustomerId: 'cus_repro_b',
    stripeSubscriptionId: 'sub_repro_b',
    checkoutSessionId: 'cs_test_repro_sub_b',
    planType: 'monthly',
    status: 'canceled',
    subscriptionCreatedAt: ts(100),
    stripeEventCreated: ts(112),
  });

  const baseMock = createMockStripeClient();
  const outageStripe = {
    ...baseMock,
    async getSubscription(subscriptionId) {
      if (subscriptionId === 'sub_repro_a') {
        throw new StripeApiError('http_error', 502, true);
      }
      if (subscriptionId === 'sub_repro_c') {
        return {
          id: 'sub_repro_c',
          customerId: 'cus_repro_c',
          status: 'active',
          priceId: TEST_PRICE_YEARLY,
          trialEnd: null,
          currentPeriodEnd: new Date('2027-12-20T00:00:00.000Z'),
          cancelAtPeriodEnd: false,
          createdAtSeconds: ts(105),
          metadataTenantId: 'salon-a',
          metadataPlanType: 'yearly',
        };
      }
      return baseMock.getSubscription(subscriptionId);
    },
  };

  const app = createPublicApp({
    getStore: () => store,
    stripeClient: outageStripe,
    verifyToken: createTestVerifyToken(),
    enqueueRefill: async () => {},
    enqueueTimeout: async () => {},
    enqueueAutoClose: async () => {},
    env: baseEnv(),
    now: () => BASE_NOW,
    logInfo: () => {},
    logError: () => {},
  });

  const postWebhook = (eventObj) => {
    const raw = JSON.stringify(eventObj);
    return app.request('https://akiume.sagaraka.jp/webhook/stripe', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'stripe-signature': signStripeWebhookPayload(raw, TEST_WEBHOOK_SECRET, BASE_NOW_SEC),
      },
      body: raw,
    });
  };

  // 2) Delayed invoice.payment_failed for old Sub A (event.created=110) arrives while getSubscription(sub_repro_a) fails 502
  //    Under unified error contract -> HTTP 503, claimToken released, 0 mutations!
  const pfRes = await postWebhook({
    id: 'evt_test_r4_a_pf_old_a',
    type: 'invoice.payment_failed',
    created: ts(110),
    data: {
      object: {
        id: 'in_repro_old_a',
        customer: 'cus_repro_a',
        subscription: 'sub_repro_a',
        subscription_details: { metadata: { tenantId: 'salon-a' } },
      },
    },
  });
  assert.equal(pfRes.status, 503);
  assert.equal(await store.getStripeWebhookEvent('evt_test_r4_a_pf_old_a'), undefined, 'claimToken must be released on 502');

  // Double-defense transaction layer check (without Stripe lookup): known canceled Sub A MUST STILL never revive/promote
  const directSync = await store.syncStripeBillingAtomically({
    mode: 'subscription_sync',
    stripeCustomerId: 'cus_repro_a',
    stripeSubscriptionId: 'sub_repro_a',
    metadataTenantId: 'salon-a',
    status: 'past_due',
    stripeEventCreated: ts(110),
    preserveCanceled: true,
  });
  assert.equal(directSync.status, 'synced');
  assert.equal(directSync.applied, false);
  assert.equal(directSync.skippedTenantReason, 'terminal_canceled');

  // Tenant MUST remain sub_repro_b (canceled, subscriptionCreatedAt=ts(100)); Sub A signup MUST remain canceled ts(50)
  const afterPfTenant = await store.getTenantBilling('salon-a');
  const afterPfSignupA = await store.getBillingSignup('cs_test_repro_sub_a');
  assert.equal(afterPfTenant?.stripeSubscriptionId, 'sub_repro_b');
  assert.equal(afterPfTenant?.status, 'canceled');
  assert.equal(afterPfTenant?.subscriptionCreatedAt, ts(100));
  assert.equal(afterPfSignupA?.status, 'canceled');
  assert.equal(afterPfSignupA?.subscriptionCreatedAt, ts(50));

  // 3) New Sub C (created=ts(105)) Checkout completes -> MUST switch cleanly to Sub C and allow slot posting (201)!
  const chkCRes = await postWebhook({
    id: 'evt_test_r4_a_chk_c',
    type: 'checkout.session.completed',
    created: ts(105),
    data: {
      object: {
        id: 'cs_test_repro_sub_c',
        customer: 'cus_repro_c',
        subscription: 'sub_repro_c',
        created: ts(105),
        payment_status: 'paid',
        metadata: { tenantId: 'salon-a', planType: 'yearly' },
      },
    },
  });
  assert.equal(chkCRes.status, 200);

  const afterCTenant = await store.getTenantBilling('salon-a');
  assert.equal(afterCTenant?.stripeSubscriptionId, 'sub_repro_c');
  assert.equal(afterCTenant?.stripeCustomerId, 'cus_repro_c');
  assert.equal(afterCTenant?.status, 'active');
  assert.equal(afterCTenant?.planType, 'yearly');
  assert.equal(afterCTenant?.subscriptionCreatedAt, ts(105));

  const slotRes = await app.request('https://akiume.sagaraka.jp/api/liff/salon-a/admin/slots', {
    method: 'POST',
    headers: { Authorization: 'Bearer staff-token', 'content-type': 'application/json' },
    body: JSON.stringify({ date: '2026-12-20', time: '16:00', durationMinutes: 60 }),
  });
  assert.equal(slotRes.status, 201);
});

test('R4-B [P1]: unknown different-subscription invoice.payment_failed during Stripe 502 returns 503, releases claimToken, leaves tenant untouched, and retries cleanly for both newer (promote) and older (reject) created timestamps', async () => {
  const ts = (offset) => BASE_NOW_SEC + offset;

  const runRetryScenario = async ({ recoveredCreatedAt, expectPromoted }) => {
    const store = createInMemoryFirestoreAdapter(() => BASE_NOW);
    await store.upsertBillingSignup('cs_test_r4_b_old01', {
      stripeCustomerId: 'cus_r4_b_old',
      stripeSubscriptionId: 'sub_r4_b_old',
      planType: 'monthly',
      status: 'canceled',
      linkedTenantId: 'salon-a',
      subscriptionCreatedAt: ts(100),
      stripeEventCreated: ts(101),
    });
    await store.upsertTenantBilling('salon-a', {
      stripeCustomerId: 'cus_r4_b_old',
      stripeSubscriptionId: 'sub_r4_b_old',
      checkoutSessionId: 'cs_test_r4_b_old01',
      planType: 'monthly',
      status: 'canceled',
      subscriptionCreatedAt: ts(100),
      stripeEventCreated: ts(101),
    });

    let failLookup = true;
    const baseMock = createMockStripeClient();
    const flakyStripe = {
      ...baseMock,
      async getSubscription(subscriptionId) {
        if (subscriptionId === 'sub_r4_b_unknown') {
          if (failLookup) {
            throw new StripeApiError('http_error', 502, true);
          }
          return {
            id: 'sub_r4_b_unknown',
            customerId: 'cus_r4_b_unknown',
            status: 'past_due',
            priceId: TEST_PRICE_YEARLY,
            trialEnd: null,
            currentPeriodEnd: new Date('2027-12-20T00:00:00.000Z'),
            cancelAtPeriodEnd: false,
            createdAtSeconds: recoveredCreatedAt,
            metadataTenantId: 'salon-a',
            metadataPlanType: 'yearly',
          };
        }
        return baseMock.getSubscription(subscriptionId);
      },
    };

    const app = createPublicApp({
      getStore: () => store,
      stripeClient: flakyStripe,
      verifyToken: createTestVerifyToken(),
      env: baseEnv(),
      now: () => BASE_NOW,
      logInfo: () => {},
      logError: () => {},
    });

    const eventObj = {
      id: 'evt_test_r4_b_unknown_pf',
      type: 'invoice.payment_failed',
      created: ts(110),
      data: {
        object: {
          id: 'in_r4_b_unknown',
          customer: 'cus_r4_b_unknown',
          subscription: 'sub_r4_b_unknown',
          subscription_details: { metadata: { tenantId: 'salon-a' } },
        },
      },
    };
    const postSameEvent = () => {
      const raw = JSON.stringify(eventObj);
      return app.request('https://akiume.sagaraka.jp/webhook/stripe', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'stripe-signature': signStripeWebhookPayload(raw, TEST_WEBHOOK_SECRET, BASE_NOW_SEC),
        },
        body: raw,
      });
    };

    // 1) First delivery while getSubscription fails 502 -> MUST return 503, release claimToken, and keep tenant unchanged
    const firstRes = await postSameEvent();
    assert.equal(firstRes.status, 503);
    const tenantDuringOutage = await store.getTenantBilling('salon-a');
    assert.equal(tenantDuringOutage?.stripeSubscriptionId, 'sub_r4_b_old');
    assert.equal(tenantDuringOutage?.status, 'canceled');
    assert.equal(tenantDuringOutage?.subscriptionCreatedAt, ts(100));

    // 2) Stripe recovers and redelivers the SAME eventId -> claim was released so retry executes cleanly
    failLookup = false;
    const retryRes = await postSameEvent();
    assert.equal(retryRes.status, 200);
    const retryJson = await retryRes.json();
    assert.equal(retryJson.received, true);
    assert.equal(retryJson.duplicate, undefined);

    const tenantAfterRetry = await store.getTenantBilling('salon-a');
    if (expectPromoted) {
      assert.equal(tenantAfterRetry?.stripeSubscriptionId, 'sub_r4_b_unknown');
      assert.equal(tenantAfterRetry?.stripeCustomerId, 'cus_r4_b_unknown');
      assert.equal(tenantAfterRetry?.status, 'past_due');
      assert.equal(tenantAfterRetry?.planType, 'yearly');
      assert.equal(tenantAfterRetry?.subscriptionCreatedAt, recoveredCreatedAt);
      assert.equal(tenantAfterRetry?.lastStripeEventCreated, ts(110));
    } else {
      assert.equal(tenantAfterRetry?.stripeSubscriptionId, 'sub_r4_b_old');
      assert.equal(tenantAfterRetry?.status, 'canceled');
      assert.equal(tenantAfterRetry?.subscriptionCreatedAt, ts(100));
    }
  };

  // Sub-case 1: recovered subscription created=ts(105) >= ts(100) -> promotes to past_due
  await runRetryScenario({ recoveredCreatedAt: ts(105), expectPromoted: true });
  // Sub-case 2: recovered subscription created=ts(90) < ts(100) -> rejected as older subscription
  await runRetryScenario({ recoveredCreatedAt: ts(90), expectPromoted: false });

  // Sub-case 3: permanent 404 on unknown different subscription never mutates tenant billing
  const store404 = createInMemoryFirestoreAdapter(() => BASE_NOW);
  await store404.upsertTenantBilling('salon-a', {
    stripeCustomerId: 'cus_r4_b_old',
    stripeSubscriptionId: 'sub_r4_b_old',
    planType: 'monthly',
    status: 'canceled',
    subscriptionCreatedAt: ts(100),
    stripeEventCreated: ts(101),
  });
  const app404 = createPublicApp({
    getStore: () => store404,
    stripeClient: createMockStripeClient(), // returns 404 (retryable=false) for unknown subscription
    env: baseEnv(),
    now: () => BASE_NOW,
    logInfo: () => {},
    logError: () => {},
  });
  const raw404 = JSON.stringify({
    id: 'evt_test_r4_b_404_pf',
    type: 'invoice.payment_failed',
    created: ts(110),
    data: {
      object: {
        id: 'in_r4_b_404',
        customer: 'cus_r4_b_missing',
        subscription: 'sub_r4_b_missing',
        subscription_details: { metadata: { tenantId: 'salon-a' } },
      },
    },
  });
  const res404 = await app404.request('https://akiume.sagaraka.jp/webhook/stripe', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'stripe-signature': signStripeWebhookPayload(raw404, TEST_WEBHOOK_SECRET, BASE_NOW_SEC),
    },
    body: raw404,
  });
  assert.equal(res404.status, 200);
  const tenant404 = await store404.getTenantBilling('salon-a');
  assert.equal(tenant404?.stripeSubscriptionId, 'sub_r4_b_old');
  assert.equal(tenant404?.status, 'canceled');
  assert.equal(tenant404?.subscriptionCreatedAt, ts(100));
});

test('R5-1 [P1]: Stripe 502 with tenant unresolved returns 503 and releases claimToken so identical eventId retry syncs invoice.payment_failed and invoice.paid, while unlinked/404 controls safely return 200', async () => {
  const ts = (offset) => BASE_NOW_SEC + offset;

  const runUnresolvedOutageRetry = async ({ eventType, expectedStatus, expectSlotStatus }) => {
    const store = createInMemoryFirestoreAdapter(() => BASE_NOW);
    // Tenant currently holds canceled Sub A (created=ts(50)); Sub B is NOT in Firestore yet and NOT in invoice payload
    await store.upsertBillingSignup('cs_test_r5_1_suba01', {
      stripeCustomerId: 'cus_r5_1_a',
      stripeSubscriptionId: 'sub_r5_1_a',
      planType: 'monthly',
      status: 'canceled',
      linkedTenantId: 'salon-a',
      subscriptionCreatedAt: ts(50),
      stripeEventCreated: ts(90),
    });
    await store.upsertTenantBilling('salon-a', {
      stripeCustomerId: 'cus_r5_1_a',
      stripeSubscriptionId: 'sub_r5_1_a',
      checkoutSessionId: 'cs_test_r5_1_suba01',
      planType: 'monthly',
      status: 'canceled',
      subscriptionCreatedAt: ts(50),
      stripeEventCreated: ts(90),
    });

    let failLookup = true;
    const baseMock = createMockStripeClient();
    const flakyStripe = {
      ...baseMock,
      async getSubscription(subscriptionId) {
        if (subscriptionId === 'sub_r5_1_b') {
          if (failLookup) {
            throw new StripeApiError('http_error', 502, true);
          }
          return {
            id: 'sub_r5_1_b',
            customerId: 'cus_r5_1_b',
            status: expectedStatus,
            priceId: TEST_PRICE_YEARLY,
            trialEnd: null,
            currentPeriodEnd: new Date('2027-12-20T00:00:00.000Z'),
            cancelAtPeriodEnd: false,
            createdAtSeconds: ts(100),
            metadataTenantId: 'salon-a', // tenantId exists ONLY on Stripe Subscription metadata
            metadataPlanType: 'yearly',
          };
        }
        return baseMock.getSubscription(subscriptionId);
      },
    };

    const app = createPublicApp({
      getStore: () => store,
      stripeClient: flakyStripe,
      verifyToken: createTestVerifyToken(),
      enqueueRefill: async () => {},
      enqueueTimeout: async () => {},
      enqueueAutoClose: async () => {},
      env: baseEnv(),
      now: () => BASE_NOW,
      logInfo: () => {},
      logError: () => {},
    });

    const eventId = eventType === 'invoice.payment_failed' ? 'evt_test_r5_1_pf_b01' : 'evt_test_r5_1_paid_b01';
    const eventObj = {
      id: eventId,
      type: eventType,
      created: ts(110),
      data: {
        object: {
          id: 'in_r5_1_b',
          customer: 'cus_r5_1_b',
          subscription: 'sub_r5_1_b',
          // Intentionally NO metadata.tenantId / subscription_details.metadata.tenantId in invoice payload
        },
      },
    };
    const postSameEvent = () => {
      const raw = JSON.stringify(eventObj);
      return app.request('https://akiume.sagaraka.jp/webhook/stripe', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'stripe-signature': signStripeWebhookPayload(raw, TEST_WEBHOOK_SECRET, BASE_NOW_SEC),
        },
        body: raw,
      });
    };

    // 1) Initial delivery while getSubscription(sub_r5_1_b) fails 502 -> MUST return 503, release claim, keep Sub A
    const res1 = await postSameEvent();
    assert.equal(res1.status, 503, `${eventType} must return 503 when Stripe 502 leaves tenant unresolved`);
    assert.equal(await store.getStripeWebhookEvent(eventId), undefined, 'claimToken must be released for retry');
    const tenantDuring502 = await store.getTenantBilling('salon-a');
    assert.equal(tenantDuring502?.stripeSubscriptionId, 'sub_r5_1_a');
    assert.equal(tenantDuring502?.status, 'canceled');

    // 2) Stripe recovers and redelivers the SAME eventId -> MUST NOT be duplicate, MUST sync Sub B!
    failLookup = false;
    const res2 = await postSameEvent();
    assert.equal(res2.status, 200);
    const json2 = await res2.json();
    assert.equal(json2.received, true);
    assert.equal(json2.duplicate, undefined);

    const tenantAfterRetry = await store.getTenantBilling('salon-a');
    assert.equal(tenantAfterRetry?.stripeSubscriptionId, 'sub_r5_1_b');
    assert.equal(tenantAfterRetry?.stripeCustomerId, 'cus_r5_1_b');
    assert.equal(tenantAfterRetry?.status, expectedStatus);
    assert.equal(tenantAfterRetry?.planType, 'yearly');
    assert.equal(tenantAfterRetry?.subscriptionCreatedAt, ts(100));

    const slotRes = await app.request('https://akiume.sagaraka.jp/api/liff/salon-a/admin/slots', {
      method: 'POST',
      headers: { Authorization: 'Bearer staff-token', 'content-type': 'application/json' },
      body: JSON.stringify({ date: '2026-12-20', time: '16:00', durationMinutes: 60 }),
    });
    assert.equal(slotRes.status, expectSlotStatus);
  };

  await runUnresolvedOutageRetry({
    eventType: 'invoice.payment_failed',
    expectedStatus: 'past_due',
    expectSlotStatus: 402,
  });
  await runUnresolvedOutageRetry({
    eventType: 'invoice.paid',
    expectedStatus: 'active',
    expectSlotStatus: 201,
  });

  // Control 1 & 2: genuinely unlinked subscription (Stripe lookup succeeds with metadataTenantId: null)
  // and permanent 404 both complete with HTTP 200 and preserve existing tenant Sub A
  const ctrlStore = createInMemoryFirestoreAdapter(() => BASE_NOW);
  await ctrlStore.upsertTenantBilling('salon-a', {
    stripeCustomerId: 'cus_r5_1_a',
    stripeSubscriptionId: 'sub_r5_1_a',
    planType: 'monthly',
    status: 'canceled',
    subscriptionCreatedAt: ts(50),
    stripeEventCreated: ts(90),
  });
  const ctrlStripe = createMockStripeClient();
  ctrlStripe.subscriptions.set('sub_r5_1_unlinked', {
    id: 'sub_r5_1_unlinked',
    customerId: 'cus_r5_1_unlinked',
    status: 'past_due',
    priceId: TEST_PRICE_MONTHLY,
    trialEnd: null,
    currentPeriodEnd: null,
    cancelAtPeriodEnd: false,
    createdAtSeconds: ts(105),
    metadataTenantId: null,
    metadataPlanType: 'monthly',
  });
  const ctrlApp = createPublicApp({
    getStore: () => ctrlStore,
    stripeClient: ctrlStripe,
    env: baseEnv(),
    now: () => BASE_NOW,
    logInfo: () => {},
    logError: () => {},
  });
  const postCtrl = (eventObj) => {
    const raw = JSON.stringify(eventObj);
    return ctrlApp.request('https://akiume.sagaraka.jp/webhook/stripe', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'stripe-signature': signStripeWebhookPayload(raw, TEST_WEBHOOK_SECRET, BASE_NOW_SEC),
      },
      body: raw,
    });
  };
  assert.equal((await postCtrl({
    id: 'evt_test_r5_1_ctrl_unlinked',
    type: 'invoice.payment_failed',
    created: ts(110),
    data: { object: { id: 'in_ctrl_1', customer: 'cus_r5_1_unlinked', subscription: 'sub_r5_1_unlinked' } },
  })).status, 200);
  assert.equal((await postCtrl({
    id: 'evt_test_r5_1_ctrl_404',
    type: 'invoice.payment_failed',
    created: ts(110),
    data: { object: { id: 'in_ctrl_2', customer: 'cus_r5_1_404', subscription: 'sub_r5_1_404' } },
  })).status, 200);
  const ctrlTenant = await ctrlStore.getTenantBilling('salon-a');
  assert.equal(ctrlTenant?.stripeSubscriptionId, 'sub_r5_1_a');
  assert.equal(ctrlTenant?.status, 'canceled');
});

test('R5-2 [P1]: CLI link re-run for past active signup A never reverts canceled current Sub B back to A (both dry-run and real run) with 0 Stripe metadata updates, while newer unlinked Sub C links and allows slots (201)', async () => {
  const store = createInMemoryFirestoreAdapter(() => BASE_NOW);
  const mockStripe = createMockStripeClient();
  const ts = (offset) => BASE_NOW_SEC + offset;
  await store.createMenuIfAbsent('salon-a', 'm1', { name: 'カット', durationMinutes: 60 });

  // 1) Link initial active Sub A (T1 = ts(50)) via CLI
  await store.upsertBillingSignup('cs_test_r5_2_suba01', {
    stripeCustomerId: 'cus_r5_2_a',
    stripeSubscriptionId: 'sub_r5_2_a',
    planType: 'monthly',
    status: 'active',
    linkedTenantId: null,
    subscriptionCreatedAt: ts(50),
    stripeEventCreated: ts(50),
  });
  const linkA = await linkBillingToTenant({
    store,
    stripeClient: mockStripe,
    sessionId: 'cs_test_r5_2_suba01',
    tenantId: 'salon-a',
    tenantExists: async () => true,
  });
  assert.equal(linkA.ok, true);
  assert.equal(mockStripe.calls.updateSubscriptionMetadata.length, 1);

  // 2) Switch salon-a to newer Sub B (T2 = ts(100)) via Checkout Webhook, then cancel Sub B (ts(105))
  mockStripe.subscriptions.set('sub_r5_2_b', {
    id: 'sub_r5_2_b',
    customerId: 'cus_r5_2_b',
    status: 'active',
    priceId: TEST_PRICE_MONTHLY,
    trialEnd: null,
    currentPeriodEnd: new Date('2027-02-20T00:00:00.000Z'),
    cancelAtPeriodEnd: false,
    createdAtSeconds: ts(100),
    metadataTenantId: 'salon-a',
    metadataPlanType: 'monthly',
  });
  const app = createPublicApp({
    getStore: () => store,
    stripeClient: mockStripe,
    verifyToken: createTestVerifyToken(),
    enqueueRefill: async () => {},
    enqueueTimeout: async () => {},
    enqueueAutoClose: async () => {},
    env: baseEnv(),
    now: () => BASE_NOW,
    logInfo: () => {},
    logError: () => {},
  });
  const postWebhook = (eventObj) => {
    const raw = JSON.stringify(eventObj);
    return app.request('https://akiume.sagaraka.jp/webhook/stripe', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'stripe-signature': signStripeWebhookPayload(raw, TEST_WEBHOOK_SECRET, BASE_NOW_SEC),
      },
      body: raw,
    });
  };
  assert.equal((await postWebhook({
    id: 'evt_test_r5_2_chk_b',
    type: 'checkout.session.completed',
    created: ts(100),
    data: {
      object: {
        id: 'cs_test_r5_2_subb01',
        customer: 'cus_r5_2_b',
        subscription: 'sub_r5_2_b',
        created: ts(100),
        payment_status: 'paid',
        metadata: { tenantId: 'salon-a', planType: 'monthly' },
      },
    },
  })).status, 200);
  assert.equal((await postWebhook({
    id: 'evt_test_r5_2_del_b',
    type: 'customer.subscription.deleted',
    created: ts(105),
    data: {
      object: {
        id: 'sub_r5_2_b',
        customer: 'cus_r5_2_b',
        status: 'canceled',
        created: ts(100),
        items: { data: [{ price: { id: TEST_PRICE_MONTHLY } }] },
        metadata: { tenantId: 'salon-a', planType: 'monthly' },
      },
    },
  })).status, 200);

  // Confirm slots are suspended (402) under canceled Sub B while Sub A signup is still active
  assert.equal((await store.getBillingSignup('cs_test_r5_2_suba01'))?.status, 'active');
  const suspendedSlotRes = await app.request('https://akiume.sagaraka.jp/api/liff/salon-a/admin/slots', {
    method: 'POST',
    headers: { Authorization: 'Bearer staff-token', 'content-type': 'application/json' },
    body: JSON.stringify({ date: '2026-12-20', time: '16:00', durationMinutes: 60 }),
  });
  assert.equal(suspendedSlotRes.status, 402);

  // 3) Re-run CLI for past active Sub A (BOTH dryRun: true and dryRun: false) -> MUST be rejected with 0 Stripe updates!
  mockStripe.calls.updateSubscriptionMetadata.length = 0;
  const dryRunA = await linkBillingToTenant({
    store,
    stripeClient: mockStripe,
    sessionId: 'cs_test_r5_2_suba01',
    tenantId: 'salon-a',
    dryRun: true,
    tenantExists: async () => true,
  });
  assert.equal(dryRunA.ok, false);
  assert.equal(dryRunA.code, 'stale_signup_for_tenant');

  const rerunA = await linkBillingToTenant({
    store,
    stripeClient: mockStripe,
    sessionId: 'cs_test_r5_2_suba01',
    tenantId: 'salon-a',
    dryRun: false,
    tenantExists: async () => true,
  });
  assert.equal(rerunA.ok, false);
  assert.equal(rerunA.code, 'stale_signup_for_tenant');
  assert.equal(mockStripe.calls.updateSubscriptionMetadata.length, 0, 'Must NOT call Stripe updateSubscriptionMetadata for stale Sub A');

  // Tenant billing MUST remain canceled Sub B (T2 = ts(100)) and slots MUST remain 402
  const afterRerunTenant = await store.getTenantBilling('salon-a');
  assert.equal(afterRerunTenant?.stripeSubscriptionId, 'sub_r5_2_b');
  assert.equal(afterRerunTenant?.status, 'canceled');
  assert.equal(afterRerunTenant?.subscriptionCreatedAt, ts(100));
  const stillSuspendedRes = await app.request('https://akiume.sagaraka.jp/api/liff/salon-a/admin/slots', {
    method: 'POST',
    headers: { Authorization: 'Bearer staff-token', 'content-type': 'application/json' },
    body: JSON.stringify({ date: '2026-12-20', time: '16:00', durationMinutes: 60 }),
  });
  assert.equal(stillSuspendedRes.status, 402);

  // 4) Control: brand-new unlinked Sub C created AFTER Sub B (T3 = ts(120) > ts(100)) succeeds in both dry-run and real run!
  await store.upsertBillingSignup('cs_test_r5_2_subc01', {
    stripeCustomerId: 'cus_r5_2_c',
    stripeSubscriptionId: 'sub_r5_2_c',
    planType: 'yearly',
    status: 'trialing',
    linkedTenantId: null,
    subscriptionCreatedAt: ts(120),
    stripeEventCreated: ts(120),
  });
  const dryRunC = await linkBillingToTenant({
    store,
    stripeClient: mockStripe,
    sessionId: 'cs_test_r5_2_subc01',
    tenantId: 'salon-a',
    dryRun: true,
    tenantExists: async () => true,
  });
  assert.equal(dryRunC.ok, true);
  assert.equal(dryRunC.status, 'dry_run');

  const linkC = await linkBillingToTenant({
    store,
    stripeClient: mockStripe,
    sessionId: 'cs_test_r5_2_subc01',
    tenantId: 'salon-a',
    dryRun: false,
    tenantExists: async () => true,
  });
  assert.equal(linkC.ok, true);
  assert.equal(mockStripe.calls.updateSubscriptionMetadata.length, 1);
  assert.equal(mockStripe.calls.updateSubscriptionMetadata[0].subscriptionId, 'sub_r5_2_c');

  const afterCTenant = await store.getTenantBilling('salon-a');
  assert.equal(afterCTenant?.stripeSubscriptionId, 'sub_r5_2_c');
  assert.equal(afterCTenant?.status, 'trialing');
  assert.equal(afterCTenant?.planType, 'yearly');
  assert.equal(afterCTenant?.subscriptionCreatedAt, ts(120));

  const activeSlotRes = await app.request('https://akiume.sagaraka.jp/api/liff/salon-a/admin/slots', {
    method: 'POST',
    headers: { Authorization: 'Bearer staff-token', 'content-type': 'application/json' },
    body: JSON.stringify({ date: '2026-12-20', time: '16:00', durationMinutes: 60 }),
  });
  assert.equal(activeSlotRes.status, 201);
});

test('R6-1 [P1]: unlinked billingSignups row B present during Stripe 502 returns 503, releases claimToken, mutates neither signup B nor current A, and identical eventId retry syncs BOTH invoice.payment_failed and invoice.paid', async () => {
  const ts = (offset) => BASE_NOW_SEC + offset;

  const runUnlinkedSignupOutage = async ({ eventType, expectedStatus, expectSlotStatus }) => {
    const store = createInMemoryFirestoreAdapter(() => BASE_NOW);
    // Current tenant billing is canceled Sub A (ts(50)); unlinked signup B exists in billingSignups with linkedTenantId: null
    await store.upsertBillingSignup('cs_test_r6_1_suba01', {
      stripeCustomerId: 'cus_r6_1_a',
      stripeSubscriptionId: 'sub_r6_1_a',
      planType: 'monthly',
      status: 'canceled',
      linkedTenantId: 'salon-a',
      subscriptionCreatedAt: ts(50),
      stripeEventCreated: ts(90),
    });
    await store.upsertTenantBilling('salon-a', {
      stripeCustomerId: 'cus_r6_1_a',
      stripeSubscriptionId: 'sub_r6_1_a',
      checkoutSessionId: 'cs_test_r6_1_suba01',
      planType: 'monthly',
      status: 'canceled',
      subscriptionCreatedAt: ts(50),
      stripeEventCreated: ts(90),
    });
    await store.upsertBillingSignup('cs_test_r6_1_subb01', {
      stripeCustomerId: 'cus_r6_1_b',
      stripeSubscriptionId: 'sub_r6_1_b',
      planType: 'yearly',
      status: 'trialing',
      linkedTenantId: null, // Unlinked in Firestore; tenantId exists ONLY on Stripe Subscription B metadata
      subscriptionCreatedAt: ts(100),
      stripeEventCreated: ts(100),
    });

    let failLookup = true;
    const baseMock = createMockStripeClient();
    const flakyStripe = {
      ...baseMock,
      async getSubscription(subscriptionId) {
        if (subscriptionId === 'sub_r6_1_b') {
          if (failLookup) {
            throw new StripeApiError('http_error', 502, true);
          }
          return {
            id: 'sub_r6_1_b',
            customerId: 'cus_r6_1_b',
            status: expectedStatus,
            priceId: TEST_PRICE_YEARLY,
            trialEnd: null,
            currentPeriodEnd: new Date('2027-12-20T00:00:00.000Z'),
            cancelAtPeriodEnd: false,
            createdAtSeconds: ts(100),
            metadataTenantId: 'salon-a',
            metadataPlanType: 'yearly',
          };
        }
        return baseMock.getSubscription(subscriptionId);
      },
    };

    const app = createPublicApp({
      getStore: () => store,
      stripeClient: flakyStripe,
      verifyToken: createTestVerifyToken(),
      enqueueRefill: async () => {},
      enqueueTimeout: async () => {},
      enqueueAutoClose: async () => {},
      env: baseEnv(),
      now: () => BASE_NOW,
      logInfo: () => {},
      logError: () => {},
    });

    const eventId = eventType === 'invoice.payment_failed' ? 'evt_test_r6_1_pf_b01' : 'evt_test_r6_1_paid_b01';
    const eventObj = {
      id: eventId,
      type: eventType,
      created: ts(110),
      data: {
        object: {
          id: 'in_r6_1_b',
          customer: 'cus_r6_1_b',
          subscription: 'sub_r6_1_b',
          // No metadata.tenantId in invoice payload
        },
      },
    };
    const postSameEvent = () => {
      const raw = JSON.stringify(eventObj);
      return app.request('https://akiume.sagaraka.jp/webhook/stripe', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'stripe-signature': signStripeWebhookPayload(raw, TEST_WEBHOOK_SECRET, BASE_NOW_SEC),
        },
        body: raw,
      });
    };

    // 1) Initial delivery during 502 -> MUST return 503, release claimToken, and leave BOTH signup B and tenant A untouched!
    const res1 = await postSameEvent();
    assert.equal(res1.status, 503, `${eventType} must return 503 when unlinked signup exists and Stripe 502 blocks tenant resolution`);
    assert.equal(await store.getStripeWebhookEvent(eventId), undefined, 'claimToken must be released');
    const signupDuring502 = await store.getBillingSignup('cs_test_r6_1_subb01');
    const tenantDuring502 = await store.getTenantBilling('salon-a');
    assert.equal(signupDuring502?.status, 'trialing', 'Unlinked signup B must NOT be mutated during 502 abort');
    assert.equal(signupDuring502?.linkedTenantId, null);
    assert.equal(signupDuring502?.lastStripeEventCreated, ts(100));
    assert.equal(tenantDuring502?.stripeSubscriptionId, 'sub_r6_1_a');
    assert.equal(tenantDuring502?.status, 'canceled');

    // 2) Recovery retry with SAME eventId -> HTTP 200 (not duplicate), syncs BOTH signup B and tenant billing!
    failLookup = false;
    const res2 = await postSameEvent();
    assert.equal(res2.status, 200);
    const json2 = await res2.json();
    assert.equal(json2.received, true);
    assert.equal(json2.duplicate, undefined);

    const signupAfter = await store.getBillingSignup('cs_test_r6_1_subb01');
    const tenantAfter = await store.getTenantBilling('salon-a');
    assert.equal(signupAfter?.linkedTenantId, 'salon-a');
    assert.equal(signupAfter?.status, expectedStatus);
    assert.equal(tenantAfter?.stripeSubscriptionId, 'sub_r6_1_b');
    assert.equal(tenantAfter?.status, expectedStatus);
    assert.equal(tenantAfter?.planType, 'yearly');

    const slotRes = await app.request('https://akiume.sagaraka.jp/api/liff/salon-a/admin/slots', {
      method: 'POST',
      headers: { Authorization: 'Bearer staff-token', 'content-type': 'application/json' },
      body: JSON.stringify({ date: '2026-12-20', time: '16:00', durationMinutes: 60 }),
    });
    assert.equal(slotRes.status, expectSlotStatus);
  };

  await runUnlinkedSignupOutage({
    eventType: 'invoice.payment_failed',
    expectedStatus: 'past_due',
    expectSlotStatus: 402,
  });
  await runUnlinkedSignupOutage({
    eventType: 'invoice.paid',
    expectedStatus: 'active',
    expectSlotStatus: 201,
  });
});

test('R6-2 [P1]: CLI link rejects switching canceled current Sub B missing subscriptionCreatedAt/checkoutSessionId to older unlinked Sub A in both dry-run and real run with 0 Stripe updates', async () => {
  const store = createInMemoryFirestoreAdapter(() => BASE_NOW);
  const mockStripe = createMockStripeClient();
  const ts = (offset) => BASE_NOW_SEC + offset;
  await store.createMenuIfAbsent('salon-a', 'm1', { name: 'カット', durationMinutes: 60 });

  // Canceled current Sub B has stripeSubscriptionId & lastStripeEventCreated, but NO subscriptionCreatedAt and NO checkoutSessionId
  await store.upsertTenantBilling('salon-a', {
    stripeCustomerId: 'cus_r6_2_b',
    stripeSubscriptionId: 'sub_r6_2_b',
    checkoutSessionId: null,
    planType: 'monthly',
    status: 'canceled',
    stripeEventCreated: ts(100),
  });
  // Older unlinked active signup A
  await store.upsertBillingSignup('cs_test_r6_2_suba01', {
    stripeCustomerId: 'cus_r6_2_a',
    stripeSubscriptionId: 'sub_r6_2_a',
    planType: 'monthly',
    status: 'active',
    linkedTenantId: null,
    subscriptionCreatedAt: ts(50),
    stripeEventCreated: ts(50),
  });

  const dryRunRes = await linkBillingToTenant({
    store,
    stripeClient: mockStripe,
    sessionId: 'cs_test_r6_2_suba01',
    tenantId: 'salon-a',
    dryRun: true,
    tenantExists: async () => true,
  });
  assert.equal(dryRunRes.ok, false);
  assert.equal(dryRunRes.code, 'stale_signup_for_tenant');

  const realRes = await linkBillingToTenant({
    store,
    stripeClient: mockStripe,
    sessionId: 'cs_test_r6_2_suba01',
    tenantId: 'salon-a',
    dryRun: false,
    tenantExists: async () => true,
  });
  assert.equal(realRes.ok, false);
  assert.equal(realRes.code, 'stale_signup_for_tenant');
  assert.equal(mockStripe.calls.updateSubscriptionMetadata.length, 0, 'Must NOT call Stripe updateSubscriptionMetadata when existing subscriptionCreatedAt is unknown');

  const current = await store.getTenantBilling('salon-a');
  assert.equal(current?.stripeSubscriptionId, 'sub_r6_2_b');
  assert.equal(current?.status, 'canceled');
  assert.equal((await store.getBillingSignup('cs_test_r6_2_suba01'))?.linkedTenantId, null);
});

test('R6-3 [P2]: different subscriptions A and B sharing the exact same subscriptionCreatedAt second never replace canceled current Sub B via invoice.paid, invoice.payment_failed, or checkout.session.completed (slots stay 402)', async () => {
  const store = createInMemoryFirestoreAdapter(() => BASE_NOW);
  const mockStripe = createMockStripeClient();
  const sameCreatedSec = BASE_NOW_SEC + 100;

  // Current tenant billing is canceled Sub B with subscriptionCreatedAt = sameCreatedSec
  await store.upsertBillingSignup('cs_test_r6_3_subb01', {
    stripeCustomerId: 'cus_r6_3_b',
    stripeSubscriptionId: 'sub_r6_3_b',
    planType: 'monthly',
    status: 'canceled',
    linkedTenantId: 'salon-a',
    subscriptionCreatedAt: sameCreatedSec,
    stripeEventCreated: sameCreatedSec + 10,
  });
  await store.upsertTenantBilling('salon-a', {
    stripeCustomerId: 'cus_r6_3_b',
    stripeSubscriptionId: 'sub_r6_3_b',
    checkoutSessionId: 'cs_test_r6_3_subb01',
    planType: 'monthly',
    status: 'canceled',
    subscriptionCreatedAt: sameCreatedSec,
    stripeEventCreated: sameCreatedSec + 10,
  });

  // Different Sub A has the EXACT SAME subscriptionCreatedAt second (sameCreatedSec) and active status
  mockStripe.subscriptions.set('sub_r6_3_a', {
    id: 'sub_r6_3_a',
    customerId: 'cus_r6_3_a',
    status: 'active',
    priceId: TEST_PRICE_YEARLY,
    trialEnd: null,
    currentPeriodEnd: new Date('2027-12-20T00:00:00.000Z'),
    cancelAtPeriodEnd: false,
    createdAtSeconds: sameCreatedSec,
    metadataTenantId: 'salon-a',
    metadataPlanType: 'yearly',
  });

  const app = createPublicApp({
    getStore: () => store,
    stripeClient: mockStripe,
    verifyToken: createTestVerifyToken(),
    enqueueRefill: async () => {},
    enqueueTimeout: async () => {},
    enqueueAutoClose: async () => {},
    env: baseEnv(),
    now: () => BASE_NOW,
    logInfo: () => {},
    logError: () => {},
  });

  const postWebhook = (eventObj) => {
    const raw = JSON.stringify(eventObj);
    return app.request('https://akiume.sagaraka.jp/webhook/stripe', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'stripe-signature': signStripeWebhookPayload(raw, TEST_WEBHOOK_SECRET, BASE_NOW_SEC),
      },
      body: raw,
    });
  };

  // 1) Sub A invoice.paid -> MUST NOT replace canceled Sub B
  assert.equal((await postWebhook({
    id: 'evt_test_r6_3_paid_a',
    type: 'invoice.paid',
    created: sameCreatedSec + 20,
    data: {
      object: {
        id: 'in_r6_3_paid_a',
        customer: 'cus_r6_3_a',
        subscription: 'sub_r6_3_a',
        subscription_details: { metadata: { tenantId: 'salon-a' } },
      },
    },
  })).status, 200);
  assert.equal((await store.getTenantBilling('salon-a'))?.stripeSubscriptionId, 'sub_r6_3_b');
  assert.equal((await store.getTenantBilling('salon-a'))?.status, 'canceled');

  // 2) Sub A invoice.payment_failed -> MUST NOT replace canceled Sub B
  assert.equal((await postWebhook({
    id: 'evt_test_r6_3_pf_a',
    type: 'invoice.payment_failed',
    created: sameCreatedSec + 21,
    data: {
      object: {
        id: 'in_r6_3_pf_a',
        customer: 'cus_r6_3_a',
        subscription: 'sub_r6_3_a',
        subscription_details: { metadata: { tenantId: 'salon-a' } },
      },
    },
  })).status, 200);
  assert.equal((await store.getTenantBilling('salon-a'))?.stripeSubscriptionId, 'sub_r6_3_b');
  assert.equal((await store.getTenantBilling('salon-a'))?.status, 'canceled');

  // 3) Sub A checkout.session.completed -> MUST NOT replace canceled Sub B
  assert.equal((await postWebhook({
    id: 'evt_test_r6_3_chk_a',
    type: 'checkout.session.completed',
    created: sameCreatedSec,
    data: {
      object: {
        id: 'cs_test_r6_3_suba01',
        customer: 'cus_r6_3_a',
        subscription: 'sub_r6_3_a',
        created: sameCreatedSec,
        payment_status: 'paid',
        metadata: { tenantId: 'salon-a', planType: 'yearly' },
      },
    },
  })).status, 200);

  const finalTenant = await store.getTenantBilling('salon-a');
  assert.equal(finalTenant?.stripeSubscriptionId, 'sub_r6_3_b');
  assert.equal(finalTenant?.status, 'canceled');

  const slotRes = await app.request('https://akiume.sagaraka.jp/api/liff/salon-a/admin/slots', {
    method: 'POST',
    headers: { Authorization: 'Bearer staff-token', 'content-type': 'application/json' },
    body: JSON.stringify({ date: '2026-12-20', time: '16:00', durationMinutes: 60 }),
  });
  assert.equal(slotRes.status, 402);
  assert.equal((await slotRes.json()).error, 'billing_suspended');
});

test('R6-4 [P2]: checkout.session.completed and syncWithSameSecondResolution classify Stripe 502 -> 503 (release claim & retry) and permanent 404 -> 200 (preserve existing billing)', async () => {
  const ts = (offset) => BASE_NOW_SEC + offset;

  // Part A: checkout.session.completed with tenantId ONLY on Stripe Subscription metadata
  {
    const store = createInMemoryFirestoreAdapter(() => BASE_NOW);
    await store.upsertTenantBilling('salon-a', {
      stripeCustomerId: 'cus_r6_4_old',
      stripeSubscriptionId: 'sub_r6_4_old',
      planType: 'monthly',
      status: 'canceled',
      subscriptionCreatedAt: ts(50),
      stripeEventCreated: ts(90),
    });

    let mode = '502'; // '502' | 'ok' | '404'
    const baseMock = createMockStripeClient();
    const controlledStripe = {
      ...baseMock,
      async getSubscription(subscriptionId) {
        if (mode === '502') {
          throw new StripeApiError('http_error', 502, true);
        }
        if (mode === '404') {
          throw new StripeApiError('http_error', 404, false);
        }
        return {
          id: subscriptionId,
          customerId: 'cus_r6_4_new',
          status: 'active',
          priceId: TEST_PRICE_YEARLY,
          trialEnd: null,
          currentPeriodEnd: new Date('2027-12-20T00:00:00.000Z'),
          cancelAtPeriodEnd: false,
          createdAtSeconds: ts(100),
          metadataTenantId: 'salon-a',
          metadataPlanType: 'yearly',
        };
      },
    };

    const logs = [];
    const app = createPublicApp({
      getStore: () => store,
      stripeClient: controlledStripe,
      env: baseEnv(),
      now: () => BASE_NOW,
      logInfo: (m) => logs.push(m),
      logError: (m) => logs.push(m),
    });

    const postWebhook = (eventObj) => {
      const raw = JSON.stringify(eventObj);
      return app.request('https://akiume.sagaraka.jp/webhook/stripe', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'stripe-signature': signStripeWebhookPayload(raw, TEST_WEBHOOK_SECRET, BASE_NOW_SEC),
        },
        body: raw,
      });
    };

    const checkoutEvt = {
      id: 'evt_test_r6_4_chk_502',
      type: 'checkout.session.completed',
      created: ts(100),
      data: {
        object: {
          id: 'cs_test_r6_4_new001',
          customer: 'cus_r6_4_new',
          subscription: 'sub_r6_4_new',
          created: ts(100),
          payment_status: 'paid',
          // tenantId NOT in checkout metadata; only on Stripe Subscription metadata
        },
      },
    };

    // 1) 502 -> HTTP 503, claim released, neither signup nor tenant mutated
    const res502 = await postWebhook(checkoutEvt);
    assert.equal(res502.status, 503);
    assert.equal(await store.getStripeWebhookEvent('evt_test_r6_4_chk_502'), undefined);
    assert.equal(await store.getBillingSignup('cs_test_r6_4_new001'), undefined);
    assert.equal((await store.getTenantBilling('salon-a'))?.stripeSubscriptionId, 'sub_r6_4_old');

    // 2) Retry after recovery -> HTTP 200 (not duplicate), syncs cleanly
    mode = 'ok';
    const resOk = await postWebhook(checkoutEvt);
    assert.equal(resOk.status, 200);
    const jsonOk = await resOk.json();
    assert.equal(jsonOk.received, true);
    assert.equal(jsonOk.duplicate, undefined);
    assert.equal((await store.getTenantBilling('salon-a'))?.stripeSubscriptionId, 'sub_r6_4_new');
    assert.equal((await store.getTenantBilling('salon-a'))?.status, 'active');

    // 3) Permanent 404 on nonexistent subscription -> HTTP 200 (no 500 retry loop), preserves existing tenant billing!
    mode = '404';
    const res404 = await postWebhook({
      id: 'evt_test_r6_4_chk_404',
      type: 'checkout.session.completed',
      created: ts(120),
      data: {
        object: {
          id: 'cs_test_r6_4_missing1',
          customer: 'cus_r6_4_missing',
          subscription: 'sub_r6_4_missing',
          created: ts(120),
          payment_status: 'paid',
          metadata: { tenantId: 'salon-a', planType: 'monthly' },
        },
      },
    });
    assert.equal(res404.status, 200);
    assert.equal(await store.getBillingSignup('cs_test_r6_4_missing1'), undefined);
    assert.equal((await store.getTenantBilling('salon-a'))?.stripeSubscriptionId, 'sub_r6_4_new');
    assert.equal((await store.getTenantBilling('salon-a'))?.status, 'active');
    assert.ok(logs.some((l) => l.includes('stripe_webhook_subscription_not_found')));
  }

  // Part B: syncWithSameSecondResolution 502 -> 503 (release claim) and 404 -> 200 (preserve existing billing)
  {
    const store = createInMemoryFirestoreAdapter(() => BASE_NOW);
    const sameSec = ts(200);
    await store.upsertBillingSignup('cs_test_r6_4_ss01', {
      stripeCustomerId: 'cus_r6_4_ss',
      stripeSubscriptionId: 'sub_r6_4_ss',
      planType: 'monthly',
      status: 'trialing',
      linkedTenantId: 'salon-a',
      subscriptionCreatedAt: ts(100),
      stripeEventCreated: sameSec,
    });
    await store.upsertTenantBilling('salon-a', {
      stripeCustomerId: 'cus_r6_4_ss',
      stripeSubscriptionId: 'sub_r6_4_ss',
      checkoutSessionId: 'cs_test_r6_4_ss01',
      planType: 'monthly',
      status: 'trialing',
      subscriptionCreatedAt: ts(100),
      stripeEventCreated: sameSec,
    });

    let mode = '502';
    const baseMock = createMockStripeClient();
    const conflictStripe = {
      ...baseMock,
      async getSubscription() {
        if (mode === '502') {
          throw new StripeApiError('http_error', 502, true);
        }
        throw new StripeApiError('http_error', 404, false);
      },
    };
    const app = createPublicApp({
      getStore: () => store,
      stripeClient: conflictStripe,
      env: baseEnv(),
      now: () => BASE_NOW,
      logInfo: () => {},
      logError: () => {},
    });
    const postWebhook = (eventObj) => {
      const raw = JSON.stringify(eventObj);
      return app.request('https://akiume.sagaraka.jp/webhook/stripe', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'stripe-signature': signStripeWebhookPayload(raw, TEST_WEBHOOK_SECRET, BASE_NOW_SEC),
        },
        body: raw,
      });
    };

    const conflictEvt = {
      id: 'evt_test_r6_4_ss_502',
      type: 'customer.subscription.updated',
      created: sameSec,
      data: {
        object: {
          id: 'sub_r6_4_ss',
          customer: 'cus_r6_4_ss',
          status: 'active',
          created: ts(100),
          items: { data: [{ price: { id: TEST_PRICE_MONTHLY } }] },
          metadata: { tenantId: 'salon-a', planType: 'monthly' },
        },
      },
    };

    // 502 during same-second resolution -> HTTP 503, claim released, status stays trialing
    const res502 = await postWebhook(conflictEvt);
    assert.equal(res502.status, 503);
    assert.equal(await store.getStripeWebhookEvent('evt_test_r6_4_ss_502'), undefined);
    assert.equal((await store.getTenantBilling('salon-a'))?.status, 'trialing');

    // 404 during same-second resolution -> HTTP 200, completes cleanly, preserves trialing
    mode = '404';
    const res404 = await postWebhook(conflictEvt);
    assert.equal(res404.status, 200);
    assert.equal((await store.getTenantBilling('salon-a'))?.status, 'trialing');
  }
});

test('R7-1 [P1]: invoice.payment_failed with Stripe 404 completes with HTTP 200 and 0 writes, preserving active tenant (planTypeResolved: false) with slots 201 and preserving unlinked signup', async () => {
  const ts = (offset) => BASE_NOW_SEC + offset;

  // Case A: Active tenant with planTypeResolved: false -> getSubscription returns 404 -> MUST NOT mark past_due or suspend slots (stays 201)
  {
    const store = createInMemoryFirestoreAdapter(() => BASE_NOW);
    await store.createMenuIfAbsent('salon-a', 'm1', { name: 'カット', durationMinutes: 60 });
    await store.syncStripeBillingAtomically({
      mode: 'subscription_sync',
      stripeCustomerId: 'cus_r7_1_act',
      stripeSubscriptionId: 'sub_r7_1_act',
      metadataTenantId: 'salon-a',
      planType: 'monthly',
      planTypeResolved: false,
      status: 'active',
      subscriptionCreatedAt: ts(50),
      stripeEventCreated: ts(60),
    });
    assert.equal((await store.getTenantBilling('salon-a'))?.planTypeResolved, false);

    const logs = [];
    const app = createPublicApp({
      getStore: () => store,
      stripeClient: createMockStripeClient(), // throws 404 for unregistered sub_r7_1_act
      verifyToken: createTestVerifyToken(),
      enqueueRefill: async () => {},
      enqueueTimeout: async () => {},
      enqueueAutoClose: async () => {},
      env: baseEnv(),
      now: () => BASE_NOW,
      logInfo: (m) => logs.push(m),
      logError: (m) => logs.push(m),
    });
    const raw = JSON.stringify({
      id: 'evt_test_r7_1_404_active',
      type: 'invoice.payment_failed',
      created: ts(100),
      data: {
        object: {
          id: 'in_r7_1_404_a',
          customer: 'cus_r7_1_act',
          subscription: 'sub_r7_1_act',
          subscription_details: { metadata: { tenantId: 'salon-a' } },
        },
      },
    });
    const res = await app.request('https://akiume.sagaraka.jp/webhook/stripe', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'stripe-signature': signStripeWebhookPayload(raw, TEST_WEBHOOK_SECRET, BASE_NOW_SEC),
      },
      body: raw,
    });
    assert.equal(res.status, 200);
    assert.ok(logs.some((l) => l.includes('stripe_webhook_subscription_not_found')));

    const billing = await store.getTenantBilling('salon-a');
    assert.equal(billing?.status, 'active');
    assert.equal(billing?.lastStripeEventCreated, ts(60));

    const slotRes = await app.request('https://akiume.sagaraka.jp/api/liff/salon-a/admin/slots', {
      method: 'POST',
      headers: { Authorization: 'Bearer staff-token', 'content-type': 'application/json' },
      body: JSON.stringify({ date: '2026-12-20', time: '16:00', durationMinutes: 60 }),
    });
    assert.equal(slotRes.status, 201);
  }

  // Case B: Unlinked billingSignups only -> getSubscription returns 404 -> HTTP 200, signup NOT changed to past_due
  {
    const store = createInMemoryFirestoreAdapter(() => BASE_NOW);
    await store.upsertBillingSignup('cs_test_r7_1_unlinked', {
      stripeCustomerId: 'cus_r7_1_u',
      stripeSubscriptionId: 'sub_r7_1_u',
      planType: 'monthly',
      status: 'trialing',
      linkedTenantId: null,
      subscriptionCreatedAt: ts(50),
      stripeEventCreated: ts(60),
    });

    const app = createPublicApp({
      getStore: () => store,
      stripeClient: createMockStripeClient(), // throws 404
      env: baseEnv(),
      now: () => BASE_NOW,
      logInfo: () => {},
      logError: () => {},
    });
    const raw = JSON.stringify({
      id: 'evt_test_r7_1_404_unlinked',
      type: 'invoice.payment_failed',
      created: ts(100),
      data: {
        object: {
          id: 'in_r7_1_404_u',
          customer: 'cus_r7_1_u',
          subscription: 'sub_r7_1_u',
        },
      },
    });
    const res = await app.request('https://akiume.sagaraka.jp/webhook/stripe', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'stripe-signature': signStripeWebhookPayload(raw, TEST_WEBHOOK_SECRET, BASE_NOW_SEC),
      },
      body: raw,
    });
    assert.equal(res.status, 200);
    const signup = await store.getBillingSignup('cs_test_r7_1_unlinked');
    assert.equal(signup?.status, 'trialing');
    assert.equal(signup?.lastStripeEventCreated, ts(60));
  }
});

test('R7-2 [P2]: invoice.payment_failed transient errors (502, 429, 408, network) return 503, release claimToken with 0 writes for active planTypeResolved:false tenant AND unlinked canceled signup, and retry cleanly with identical eventId', async () => {
  const ts = (offset) => BASE_NOW_SEC + offset;
  const transientErrors = [
    { label: '502', err: () => new StripeApiError('http_error', 502, true) },
    { label: '429', err: () => new StripeApiError('http_error', 429, true) },
    { label: '408', err: () => new StripeApiError('http_error', 408, true) },
    { label: 'network', err: () => new StripeApiError('network', undefined, true) },
  ];

  for (const { label, err } of transientErrors) {
    // Sub-case A: active tenant with planTypeResolved: false
    {
      const store = createInMemoryFirestoreAdapter(() => BASE_NOW);
      await store.syncStripeBillingAtomically({
        mode: 'subscription_sync',
        stripeCustomerId: 'cus_r7_2_a',
        stripeSubscriptionId: 'sub_r7_2_a',
        metadataTenantId: 'salon-a',
        planType: 'monthly',
        planTypeResolved: false,
        status: 'active',
        subscriptionCreatedAt: ts(50),
        stripeEventCreated: ts(60),
      });

      let shouldFail = true;
      const baseMock = createMockStripeClient();
      const flakyStripe = {
        ...baseMock,
        async getSubscription() {
          if (shouldFail) throw err();
          return {
            id: 'sub_r7_2_a',
            customerId: 'cus_r7_2_a',
            status: 'past_due',
            priceId: TEST_PRICE_YEARLY,
            trialEnd: null,
            currentPeriodEnd: new Date('2027-12-20T00:00:00.000Z'),
            cancelAtPeriodEnd: false,
            createdAtSeconds: ts(50),
            metadataTenantId: 'salon-a',
            metadataPlanType: 'yearly',
          };
        },
      };
      const app = createPublicApp({
        getStore: () => store,
        stripeClient: flakyStripe,
        env: baseEnv(),
        now: () => BASE_NOW,
        logInfo: () => {},
        logError: () => {},
      });
      const eventId = `evt_test_r7_2_a_${label}`;
      const post = () => {
        const raw = JSON.stringify({
          id: eventId,
          type: 'invoice.payment_failed',
          created: ts(100),
          data: {
            object: {
              id: `in_r7_2_a_${label}`,
              customer: 'cus_r7_2_a',
              subscription: 'sub_r7_2_a',
              subscription_details: { metadata: { tenantId: 'salon-a' } },
            },
          },
        });
        return app.request('https://akiume.sagaraka.jp/webhook/stripe', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'stripe-signature': signStripeWebhookPayload(raw, TEST_WEBHOOK_SECRET, BASE_NOW_SEC),
          },
          body: raw,
        });
      };

      const res1 = await post();
      assert.equal(res1.status, 503, `active/unresolved ${label} must return 503`);
      assert.equal(await store.getStripeWebhookEvent(eventId), undefined);
      assert.equal((await store.getTenantBilling('salon-a'))?.status, 'active');

      shouldFail = false;
      const res2 = await post();
      assert.equal(res2.status, 200);
      const json2 = await res2.json();
      assert.equal(json2.duplicate, undefined);
      assert.equal((await store.getTenantBilling('salon-a'))?.status, 'past_due');
      assert.equal((await store.getTenantBilling('salon-a'))?.planType, 'yearly');
    }

    // Sub-case B: linkedTenantId: null AND canceled signup
    {
      const store = createInMemoryFirestoreAdapter(() => BASE_NOW);
      await store.upsertBillingSignup('cs_test_r7_2_uc01', {
        stripeCustomerId: 'cus_r7_2_uc',
        stripeSubscriptionId: 'sub_r7_2_uc',
        planType: 'monthly',
        status: 'canceled',
        linkedTenantId: null,
        subscriptionCreatedAt: ts(50),
        stripeEventCreated: ts(80),
      });

      let shouldFail = true;
      const baseMock = createMockStripeClient();
      const flakyStripe = {
        ...baseMock,
        async getSubscription() {
          if (shouldFail) throw err();
          return {
            id: 'sub_r7_2_uc',
            customerId: 'cus_r7_2_uc',
            status: 'canceled',
            priceId: TEST_PRICE_MONTHLY,
            trialEnd: null,
            currentPeriodEnd: null,
            cancelAtPeriodEnd: false,
            createdAtSeconds: ts(50),
            metadataTenantId: null,
            metadataPlanType: 'monthly',
          };
        },
      };
      const app = createPublicApp({
        getStore: () => store,
        stripeClient: flakyStripe,
        env: baseEnv(),
        now: () => BASE_NOW,
        logInfo: () => {},
        logError: () => {},
      });
      const eventId = `evt_test_r7_2_uc_${label}`;
      const post = () => {
        const raw = JSON.stringify({
          id: eventId,
          type: 'invoice.payment_failed',
          created: ts(100),
          data: {
            object: {
              id: `in_r7_2_uc_${label}`,
              customer: 'cus_r7_2_uc',
              subscription: 'sub_r7_2_uc',
            },
          },
        });
        return app.request('https://akiume.sagaraka.jp/webhook/stripe', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'stripe-signature': signStripeWebhookPayload(raw, TEST_WEBHOOK_SECRET, BASE_NOW_SEC),
          },
          body: raw,
        });
      };

      const res1 = await post();
      assert.equal(res1.status, 503, `unlinked canceled ${label} must return 503`);
      assert.equal(await store.getStripeWebhookEvent(eventId), undefined);

      shouldFail = false;
      const res2 = await post();
      assert.equal(res2.status, 200);
      const json2 = await res2.json();
      assert.equal(json2.duplicate, undefined);
      assert.equal((await store.getBillingSignup('cs_test_r7_2_uc01'))?.status, 'canceled');
    }
  }
});

test('R7-3 [P2]: checkout_completed without true Stripe Subscription created never substitutes session.created/event.created to promote over canceled Sub A, while true created=115 (> 100) promotes cleanly', async () => {
  const ts = (offset) => BASE_NOW_SEC + offset;
  const store = createInMemoryFirestoreAdapter(() => BASE_NOW);
  await store.createMenuIfAbsent('salon-a', 'm1', { name: 'カット', durationMinutes: 60 });

  // Seed canceled Sub A with subscriptionCreatedAt = ts(100)
  await store.upsertBillingSignup('cs_test_r7_3_suba01', {
    stripeCustomerId: 'cus_r7_3_a',
    stripeSubscriptionId: 'sub_r7_3_a',
    planType: 'monthly',
    status: 'canceled',
    linkedTenantId: 'salon-a',
    subscriptionCreatedAt: ts(100),
    stripeEventCreated: ts(105),
  });
  await store.upsertTenantBilling('salon-a', {
    stripeCustomerId: 'cus_r7_3_a',
    stripeSubscriptionId: 'sub_r7_3_a',
    checkoutSessionId: 'cs_test_r7_3_suba01',
    planType: 'monthly',
    status: 'canceled',
    subscriptionCreatedAt: ts(100),
    stripeEventCreated: ts(105),
  });

  // (a) Direct syncStripeBillingAtomically({ mode: 'checkout_completed', stripeEventCreated: ts(120), subscriptionCreatedAt: undefined })
  const directRes = await store.syncStripeBillingAtomically({
    mode: 'checkout_completed',
    checkoutSessionId: 'cs_test_r7_3_subb01',
    stripeCustomerId: 'cus_r7_3_b',
    stripeSubscriptionId: 'sub_r7_3_b',
    metadataTenantId: 'salon-a',
    planType: 'yearly',
    planTypeResolved: true,
    status: 'active',
    stripeEventCreated: ts(120),
  });
  assert.equal(directRes.applied, false);
  assert.equal((await store.getTenantBilling('salon-a'))?.stripeSubscriptionId, 'sub_r7_3_a');
  assert.equal((await store.getTenantBilling('salon-a'))?.status, 'canceled');
  assert.equal((await store.getTenantBilling('salon-a'))?.subscriptionCreatedAt, ts(100));

  // (b) Signed checkout.session.completed WITHOUT stripeClient (secret key unset), string subscription ID + session.created = ts(115)
  const appNoClient = createPublicApp({
    getStore: () => store,
    stripeClient: null,
    verifyToken: createTestVerifyToken(),
    enqueueRefill: async () => {},
    enqueueTimeout: async () => {},
    enqueueAutoClose: async () => {},
    env: baseEnv({ STRIPE_SECRET_KEY: '' }),
    now: () => BASE_NOW,
    logInfo: () => {},
    logError: () => {},
  });
  const rawNoClient = JSON.stringify({
    id: 'evt_test_r7_3_no_client',
    type: 'checkout.session.completed',
    created: ts(115),
    data: {
      object: {
        id: 'cs_test_r7_3_subb02',
        customer: 'cus_r7_3_b',
        subscription: 'sub_r7_3_b',
        created: ts(115), // session.created MUST NOT be substituted as subscriptionCreatedAt
        payment_status: 'paid',
        metadata: { tenantId: 'salon-a', planType: 'yearly' },
      },
    },
  });
  const noClientRes = await appNoClient.request('https://akiume.sagaraka.jp/webhook/stripe', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'stripe-signature': signStripeWebhookPayload(rawNoClient, TEST_WEBHOOK_SECRET, BASE_NOW_SEC),
    },
    body: rawNoClient,
  });
  assert.equal(noClientRes.status, 200);
  assert.equal((await store.getTenantBilling('salon-a'))?.stripeSubscriptionId, 'sub_r7_3_a');
  assert.equal((await store.getTenantBilling('salon-a'))?.status, 'canceled');
  assert.equal((await store.getTenantBilling('salon-a'))?.subscriptionCreatedAt, ts(100));

  const suspendedSlotRes = await appNoClient.request('https://akiume.sagaraka.jp/api/liff/salon-a/admin/slots', {
    method: 'POST',
    headers: { Authorization: 'Bearer staff-token', 'content-type': 'application/json' },
    body: JSON.stringify({ date: '2026-12-20', time: '16:00', durationMinutes: 60 }),
  });
  assert.equal(suspendedSlotRes.status, 402);

  // (c) Control: true Stripe Subscription created = ts(115) (> ts(100)) via expanded subscription object promotes cleanly!
  const rawWithTrueCreated = JSON.stringify({
    id: 'evt_test_r7_3_true_sub',
    type: 'checkout.session.completed',
    created: ts(116),
    data: {
      object: {
        id: 'cs_test_r7_3_subb03',
        customer: 'cus_r7_3_b',
        subscription: {
          id: 'sub_r7_3_b',
          customer: 'cus_r7_3_b',
          status: 'active',
          created: ts(115),
          items: { data: [{ price: { id: TEST_PRICE_YEARLY } }] },
          metadata: { tenantId: 'salon-a', planType: 'yearly' },
        },
        created: ts(114),
        payment_status: 'paid',
        metadata: { tenantId: 'salon-a', planType: 'yearly' },
      },
    },
  });
  const okRes = await appNoClient.request('https://akiume.sagaraka.jp/webhook/stripe', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'stripe-signature': signStripeWebhookPayload(rawWithTrueCreated, TEST_WEBHOOK_SECRET, BASE_NOW_SEC),
    },
    body: rawWithTrueCreated,
  });
  assert.equal(okRes.status, 200);
  const promoted = await store.getTenantBilling('salon-a');
  assert.equal(promoted?.stripeSubscriptionId, 'sub_r7_3_b');
  assert.equal(promoted?.status, 'active');
  assert.equal(promoted?.planType, 'yearly');
  assert.equal(promoted?.subscriptionCreatedAt, ts(115));

  const activeSlotRes = await appNoClient.request('https://akiume.sagaraka.jp/api/liff/salon-a/admin/slots', {
    method: 'POST',
    headers: { Authorization: 'Bearer staff-token', 'content-type': 'application/json' },
    body: JSON.stringify({ date: '2026-12-20', time: '16:00', durationMinutes: 60 }),
  });
  assert.equal(activeSlotRes.status, 201);
});

test('R8-1 [P1]: non-subscription Checkout (mode=setup / subscription=null) and null-subscription Adapter calls never clear sub_current (past_due, 402) or allow old sub_old promotion', async () => {
  const ts = (offset) => BASE_NOW_SEC + offset;
  const store = createInMemoryFirestoreAdapter(() => BASE_NOW);
  const mockStripe = createMockStripeClient();
  await store.createMenuIfAbsent('salon-a', 'm1', { name: 'カット', durationMinutes: 60 });

  // Seed current past_due subscription sub_current (created=ts(200))
  await store.upsertBillingSignup('cs_test_r8_1_curr01', {
    stripeCustomerId: 'cus_r8_1_curr',
    stripeSubscriptionId: 'sub_r8_1_curr',
    planType: 'monthly',
    status: 'past_due',
    linkedTenantId: 'salon-a',
    subscriptionCreatedAt: ts(200),
    stripeEventCreated: ts(205),
  });
  await store.upsertTenantBilling('salon-a', {
    stripeCustomerId: 'cus_r8_1_curr',
    stripeSubscriptionId: 'sub_r8_1_curr',
    checkoutSessionId: 'cs_test_r8_1_curr01',
    planType: 'monthly',
    status: 'past_due',
    subscriptionCreatedAt: ts(200),
    stripeEventCreated: ts(205),
  });

  // Register old sub_old (created=ts(100)) in mock Stripe
  mockStripe.subscriptions.set('sub_r8_1_old', {
    id: 'sub_r8_1_old',
    customerId: 'cus_r8_1_old',
    status: 'active',
    priceId: TEST_PRICE_MONTHLY,
    trialEnd: null,
    currentPeriodEnd: new Date('2027-12-20T00:00:00.000Z'),
    cancelAtPeriodEnd: false,
    createdAtSeconds: ts(100),
    metadataTenantId: 'salon-a',
    metadataPlanType: 'monthly',
  });

  const app = createPublicApp({
    getStore: () => store,
    stripeClient: mockStripe,
    verifyToken: createTestVerifyToken(),
    enqueueRefill: async () => {},
    enqueueTimeout: async () => {},
    enqueueAutoClose: async () => {},
    env: baseEnv(),
    now: () => BASE_NOW,
    logInfo: () => {},
    logError: () => {},
  });

  const postWebhook = (eventObj) => {
    const raw = JSON.stringify(eventObj);
    return app.request('https://akiume.sagaraka.jp/webhook/stripe', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'stripe-signature': signStripeWebhookPayload(raw, TEST_WEBHOOK_SECRET, BASE_NOW_SEC),
      },
      body: raw,
    });
  };

  // 1) mode: 'setup', subscription: null Checkout -> accepted with HTTP 200, 0 writes to billingSignups or billing/current!
  const setupRes = await postWebhook({
    id: 'evt_test_r8_1_setup',
    type: 'checkout.session.completed',
    created: ts(210),
    data: {
      object: {
        id: 'cs_test_r8_1_setup1',
        mode: 'setup',
        customer: 'cus_r8_1_curr',
        subscription: null,
        payment_status: 'no_payment_required',
        metadata: { tenantId: 'salon-a' },
      },
    },
  });
  assert.equal(setupRes.status, 200);
  assert.equal(await store.getBillingSignup('cs_test_r8_1_setup1'), undefined);
  let current = await store.getTenantBilling('salon-a');
  assert.equal(current?.stripeSubscriptionId, 'sub_r8_1_curr');
  assert.equal(current?.status, 'past_due');
  assert.equal(current?.subscriptionCreatedAt, ts(200));

  // Slots MUST remain suspended (402)
  const slotAfterSetup = await app.request('https://akiume.sagaraka.jp/api/liff/salon-a/admin/slots', {
    method: 'POST',
    headers: { Authorization: 'Bearer staff-token', 'content-type': 'application/json' },
    body: JSON.stringify({ date: '2026-12-20', time: '16:00', durationMinutes: 60 }),
  });
  assert.equal(slotAfterSetup.status, 402);

  // 2) Delayed old sub_old (created=ts(100)) Checkout -> MUST be rejected, keeping sub_r8_1_curr (past_due, ts(200))
  const oldRes = await postWebhook({
    id: 'evt_test_r8_1_old_chk',
    type: 'checkout.session.completed',
    created: ts(100),
    data: {
      object: {
        id: 'cs_test_r8_1_old001',
        mode: 'subscription',
        customer: 'cus_r8_1_old',
        subscription: 'sub_r8_1_old',
        payment_status: 'paid',
        metadata: { tenantId: 'salon-a', planType: 'monthly' },
      },
    },
  });
  assert.equal(oldRes.status, 200);
  current = await store.getTenantBilling('salon-a');
  assert.equal(current?.stripeSubscriptionId, 'sub_r8_1_curr');
  assert.equal(current?.status, 'past_due');
  assert.equal(current?.subscriptionCreatedAt, ts(200));

  // 3) Direct Adapter defense: syncStripeBillingAtomically & upsertTenantBilling with stripeSubscriptionId: null MUST NOT clear sub_current
  const directSync = await store.syncStripeBillingAtomically({
    mode: 'checkout_completed',
    checkoutSessionId: 'cs_test_r8_1_null01',
    stripeCustomerId: 'cus_r8_1_curr',
    stripeSubscriptionId: null,
    metadataTenantId: 'salon-a',
    planType: 'monthly',
    status: 'active',
    stripeEventCreated: ts(220),
  });
  assert.equal(directSync.applied, false);
  assert.equal(await store.getBillingSignup('cs_test_r8_1_null01'), undefined);
  assert.equal((await store.getTenantBilling('salon-a'))?.stripeSubscriptionId, 'sub_r8_1_curr');
  assert.equal((await store.getTenantBilling('salon-a'))?.status, 'past_due');

  const directUpsert = await store.upsertTenantBilling('salon-a', {
    stripeSubscriptionId: null,
    status: 'active',
    stripeEventCreated: ts(230),
    allowSubscriptionSwitch: true,
  });
  assert.equal(directUpsert.applied, false);
  assert.equal((await store.getTenantBilling('salon-a'))?.stripeSubscriptionId, 'sub_r8_1_curr');
  assert.equal((await store.getTenantBilling('salon-a'))?.status, 'past_due');

  // 4) CLI eligibility defense: signup with stripeSubscriptionId: null MUST be rejected when tenant has sub_current
  await store.upsertBillingSignup('cs_test_r8_1_cli_null', {
    stripeCustomerId: 'cus_r8_1_curr',
    stripeSubscriptionId: null,
    planType: 'monthly',
    status: 'active',
    linkedTenantId: null,
    subscriptionCreatedAt: ts(300),
    stripeEventCreated: ts(300),
  });
  const cliNullRes = await linkBillingToTenant({
    store,
    stripeClient: mockStripe,
    sessionId: 'cs_test_r8_1_cli_null',
    tenantId: 'salon-a',
    tenantExists: async () => true,
  });
  assert.equal(cliNullRes.ok, false);
  assert.equal((await store.getTenantBilling('salon-a'))?.stripeSubscriptionId, 'sub_r8_1_curr');
});

test('R8-2 [P2]: createFetchStripeBillingClient classifies mid-body timeout as timeout (retryable -> 503), mid-body TCP destroy as network (retryable -> 503), and completed malformed JSON as invalid_response (non-retryable)', async () => {
  const ts = (offset) => BASE_NOW_SEC + offset;
  let stubMode = 'ok'; // 'body_timeout' | 'tcp_destroy' | 'bad_json' | 'ok'
  const openSockets = new Set();

  const server = http.createServer((req, res) => {
    openSockets.add(req.socket);
    req.socket.on('close', () => openSockets.delete(req.socket));

    if (stubMode === 'body_timeout') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.write('{"id":"sub_r8_2","status":');
      // Intentionally keep response open until client AbortSignal.timeout fires
      return;
    }
    if (stubMode === 'tcp_destroy') {
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': '200' });
      res.write('{"id":"sub_r8_2","status":');
      setTimeout(() => req.socket.destroy(), 15);
      return;
    }
    if (stubMode === 'bad_json') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('not-json');
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      id: 'sub_r8_2',
      customer: 'cus_r8_2',
      status: 'active',
      created: ts(100),
      cancel_at_period_end: false,
      items: { data: [{ price: { id: TEST_PRICE_YEARLY } }] },
      metadata: { tenantId: 'salon-a', planType: 'yearly' },
    }));
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const apiBaseUrl = `http://127.0.0.1:${address.port}`;

  try {
    const realClient = createFetchStripeBillingClient({
      secretKey: TEST_SECRET_KEY,
      apiBaseUrl,
      timeoutMs: 220,
    });

    // Case 1: Mid-body timeout -> StripeApiError('timeout', ..., retryable: true) -> Webhook 503 + claim released -> retry succeeds 200
    {
      const store = createInMemoryFirestoreAdapter(() => BASE_NOW);
      const app = createPublicApp({
        getStore: () => store,
        stripeClient: realClient,
        env: baseEnv(),
        now: () => BASE_NOW,
        logInfo: () => {},
        logError: () => {},
      });
      const evt = {
        id: 'evt_test_r8_2_timeout',
        type: 'checkout.session.completed',
        created: ts(100),
        data: {
          object: {
            id: 'cs_test_r8_2_to001',
            mode: 'subscription',
            customer: 'cus_r8_2',
            subscription: 'sub_r8_2',
            payment_status: 'paid',
          },
        },
      };
      const post = () => {
        const raw = JSON.stringify(evt);
        return app.request('https://akiume.sagaraka.jp/webhook/stripe', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'stripe-signature': signStripeWebhookPayload(raw, TEST_WEBHOOK_SECRET, BASE_NOW_SEC),
          },
          body: raw,
        });
      };

      stubMode = 'body_timeout';
      await assert.rejects(
        () => realClient.getSubscription('sub_r8_2'),
        (err) => err instanceof StripeApiError && err.kind === 'timeout' && err.retryable === true,
      );

      const res503 = await post();
      assert.equal(res503.status, 503);
      assert.equal(await store.getStripeWebhookEvent('evt_test_r8_2_timeout'), undefined);
      assert.equal(await store.getTenantBilling('salon-a'), undefined);

      stubMode = 'ok';
      const res200 = await post();
      assert.equal(res200.status, 200);
      assert.equal((await res200.json()).duplicate, undefined);
      assert.equal((await store.getTenantBilling('salon-a'))?.stripeSubscriptionId, 'sub_r8_2');
      assert.equal((await store.getTenantBilling('salon-a'))?.status, 'active');
    }

    // Case 2: Mid-body TCP destroy -> StripeApiError('network', ..., retryable: true) -> Webhook 503 + claim released -> retry succeeds 200
    {
      const store = createInMemoryFirestoreAdapter(() => BASE_NOW);
      const app = createPublicApp({
        getStore: () => store,
        stripeClient: realClient,
        env: baseEnv(),
        now: () => BASE_NOW,
        logInfo: () => {},
        logError: () => {},
      });
      const evt = {
        id: 'evt_test_r8_2_tcpkill',
        type: 'checkout.session.completed',
        created: ts(100),
        data: {
          object: {
            id: 'cs_test_r8_2_tcp01',
            mode: 'subscription',
            customer: 'cus_r8_2',
            subscription: 'sub_r8_2',
            payment_status: 'paid',
          },
        },
      };
      const post = () => {
        const raw = JSON.stringify(evt);
        return app.request('https://akiume.sagaraka.jp/webhook/stripe', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'stripe-signature': signStripeWebhookPayload(raw, TEST_WEBHOOK_SECRET, BASE_NOW_SEC),
          },
          body: raw,
        });
      };

      stubMode = 'tcp_destroy';
      await assert.rejects(
        () => realClient.getSubscription('sub_r8_2'),
        (err) => err instanceof StripeApiError && err.kind === 'network' && err.retryable === true,
      );

      const res503 = await post();
      assert.equal(res503.status, 503);
      assert.equal(await store.getStripeWebhookEvent('evt_test_r8_2_tcpkill'), undefined);
      assert.equal(await store.getTenantBilling('salon-a'), undefined);

      stubMode = 'ok';
      const res200 = await post();
      assert.equal(res200.status, 200);
      assert.equal((await res200.json()).duplicate, undefined);
      assert.equal((await store.getTenantBilling('salon-a'))?.stripeSubscriptionId, 'sub_r8_2');
      assert.equal((await store.getTenantBilling('salon-a'))?.status, 'active');
    }

    // Case 3: Completed HTTP 200 response with invalid JSON -> StripeApiError('invalid_response', 200, false)
    stubMode = 'bad_json';
    await assert.rejects(
      () => realClient.getSubscription('sub_r8_2'),
      (err) => err instanceof StripeApiError && err.kind === 'invalid_response' && err.status === 200 && err.retryable === false,
    );
  } finally {
    for (const sock of openSockets) {
      sock.destroy();
    }
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('R9-1 [P2]: non-subscription Checkout (mode=setup, mode=payment, missing subscription, subscription=null) returns HTTP 200 before claiming with 0 Firestore writes (including stripeWebhookEvents) and 0 Stripe calls', async () => {
  const ts = (offset) => BASE_NOW_SEC + offset;
  const store = createInMemoryFirestoreAdapter(() => BASE_NOW);
  const mockStripe = createMockStripeClient();

  await store.upsertTenantBilling('salon-a', {
    stripeCustomerId: 'cus_r9_1_curr',
    stripeSubscriptionId: 'sub_r9_1_curr',
    planType: 'monthly',
    status: 'past_due',
    subscriptionCreatedAt: ts(200),
    stripeEventCreated: ts(205),
  });

  const logs = [];
  const app = createPublicApp({
    getStore: () => store,
    stripeClient: mockStripe,
    env: baseEnv(),
    now: () => BASE_NOW,
    logInfo: (m) => logs.push(m),
    logError: (m) => logs.push(m),
  });

  const cases = [
    {
      eventId: 'evt_test_r9_1_setup',
      sessionObj: {
        id: 'cs_test_r9_1_setup1',
        mode: 'setup',
        customer: 'cus_r9_1_curr',
        subscription: null,
        payment_status: 'no_payment_required',
        metadata: { tenantId: 'salon-a' },
      },
    },
    {
      eventId: 'evt_test_r9_1_payment',
      sessionObj: {
        id: 'cs_test_r9_1_pay001',
        mode: 'payment',
        customer: 'cus_r9_1_curr',
        subscription: 'sub_r9_1_unexpected',
        payment_status: 'paid',
        metadata: { tenantId: 'salon-a' },
      },
    },
    {
      eventId: 'evt_test_r9_1_missing',
      sessionObj: {
        id: 'cs_test_r9_1_miss01',
        mode: 'subscription',
        customer: 'cus_r9_1_curr',
        payment_status: 'paid',
        metadata: { tenantId: 'salon-a' },
      },
    },
    {
      eventId: 'evt_test_r9_1_nullsub',
      sessionObj: {
        id: 'cs_test_r9_1_null01',
        mode: 'subscription',
        customer: 'cus_r9_1_curr',
        subscription: null,
        payment_status: 'paid',
        metadata: { tenantId: 'salon-a' },
      },
    },
  ];

  for (const { eventId, sessionObj } of cases) {
    const raw = JSON.stringify({
      id: eventId,
      type: 'checkout.session.completed',
      created: ts(220),
      data: { object: sessionObj },
    });
    const res = await app.request('https://akiume.sagaraka.jp/webhook/stripe', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'stripe-signature': signStripeWebhookPayload(raw, TEST_WEBHOOK_SECRET, BASE_NOW_SEC),
      },
      body: raw,
    });
    assert.equal(res.status, 200, `${eventId} must return HTTP 200`);
    assert.equal(
      await store.getStripeWebhookEvent(eventId),
      undefined,
      `${eventId} must NOT create stripeWebhookEvents document (0 Firestore writes)`,
    );
    assert.equal(await store.getBillingSignup(sessionObj.id), undefined);
  }

  assert.equal(mockStripe.calls.getSubscription.length, 0, 'Must make 0 Stripe API calls');
  const current = await store.getTenantBilling('salon-a');
  assert.equal(current?.stripeSubscriptionId, 'sub_r9_1_curr');
  assert.equal(current?.status, 'past_due');
  assert.equal(current?.subscriptionCreatedAt, ts(200));
  assert.ok(logs.some((l) => l.includes('stripe_webhook_non_subscription_checkout_ignored')));
});

test('R9-2, R9-3 & R9-4 [P2/P3]: omitted/null stripeSubscriptionId is rejected uniformly across upsertTenantBilling, syncStripeBillingAtomically (unlinked signup), upsertBillingSignup, and evaluateBillingSignupLinkEligibility', async () => {
  const ts = (offset) => BASE_NOW_SEC + offset;
  const store = createInMemoryFirestoreAdapter(() => BASE_NOW);

  // R9-2: upsertTenantBilling with omitted (undefined) stripeSubscriptionId MUST NOT mutate existing subscription
  await store.upsertTenantBilling('salon-a', {
    stripeCustomerId: 'cus_r9_2_curr',
    stripeSubscriptionId: 'sub_r9_2_curr',
    planType: 'yearly',
    status: 'past_due',
    subscriptionCreatedAt: ts(200),
    stripeEventCreated: ts(205),
  });
  const omitTenantRes = await store.upsertTenantBilling('salon-a', {
    stripeCustomerId: null,
    status: 'active',
    subscriptionCreatedAt: ts(100),
    stripeEventCreated: ts(300),
  });
  assert.equal(omitTenantRes.applied, false);
  const tenantAfterOmit = await store.getTenantBilling('salon-a');
  assert.equal(tenantAfterOmit?.stripeSubscriptionId, 'sub_r9_2_curr');
  assert.equal(tenantAfterOmit?.stripeCustomerId, 'cus_r9_2_curr');
  assert.equal(tenantAfterOmit?.status, 'past_due');
  assert.equal(tenantAfterOmit?.planType, 'yearly');
  assert.equal(tenantAfterOmit?.subscriptionCreatedAt, ts(200));
  assert.equal(tenantAfterOmit?.lastStripeEventCreated, ts(205));

  // R9-3: Unlinked billingSignups with existing stripeSubscriptionId MUST NOT be overwritten by null OR undefined stripeSubscriptionId
  await store.upsertBillingSignup('cs_test_r9_3_unlinked', {
    stripeCustomerId: 'cus_r9_3_sub',
    stripeSubscriptionId: 'sub_r9_3_sub',
    planType: 'yearly',
    status: 'past_due',
    linkedTenantId: null,
    subscriptionCreatedAt: ts(200),
    stripeEventCreated: ts(205),
  });

  // 3a) syncStripeBillingAtomically with stripeSubscriptionId: null
  const syncNullRes = await store.syncStripeBillingAtomically({
    mode: 'checkout_completed',
    checkoutSessionId: 'cs_test_r9_3_unlinked',
    stripeCustomerId: 'cus_r9_3_other',
    stripeSubscriptionId: null,
    planType: 'monthly',
    status: 'active',
    stripeEventCreated: ts(250),
  });
  assert.equal(syncNullRes.applied, false);

  // 3b) syncStripeBillingAtomically with omitted (undefined) stripeSubscriptionId
  const syncOmitRes = await store.syncStripeBillingAtomically({
    mode: 'checkout_completed',
    checkoutSessionId: 'cs_test_r9_3_unlinked',
    stripeCustomerId: 'cus_r9_3_other',
    planType: 'monthly',
    status: 'active',
    stripeEventCreated: ts(260),
  });
  assert.equal(syncOmitRes.applied, false);

  // 3c) upsertBillingSignup with stripeSubscriptionId: null and omitted (undefined)
  const upsertNullRes = await store.upsertBillingSignup('cs_test_r9_3_unlinked', {
    stripeCustomerId: 'cus_r9_3_other',
    stripeSubscriptionId: null,
    planType: 'monthly',
    status: 'active',
    stripeEventCreated: ts(270),
  });
  assert.equal(upsertNullRes.applied, false);

  const upsertOmitRes = await store.upsertBillingSignup('cs_test_r9_3_unlinked', {
    stripeCustomerId: 'cus_r9_3_other',
    planType: 'monthly',
    status: 'active',
    stripeEventCreated: ts(280),
  });
  assert.equal(upsertOmitRes.applied, false);

  const signupAfter = await store.getBillingSignup('cs_test_r9_3_unlinked');
  assert.equal(signupAfter?.stripeSubscriptionId, 'sub_r9_3_sub');
  assert.equal(signupAfter?.stripeCustomerId, 'cus_r9_3_sub');
  assert.equal(signupAfter?.status, 'past_due');
  assert.equal(signupAfter?.planType, 'yearly');
  assert.equal(signupAfter?.subscriptionCreatedAt, ts(200));
  assert.equal(signupAfter?.lastStripeEventCreated, ts(205));

  // R9-4: evaluateBillingSignupLinkEligibility rejects missing (undefined) stripeSubscriptionId identically to null
  const existingCanceled = {
    tenantId: 'salon-a',
    stripeCustomerId: 'cus_r9_4_curr',
    stripeSubscriptionId: 'sub_r9_4_curr',
    planType: 'monthly',
    status: 'canceled',
    trialEnd: null,
    currentPeriodEnd: null,
    cancelAtPeriodEnd: false,
    checkoutSessionId: 'cs_test_r9_4_curr01',
    subscriptionCreatedAt: ts(100),
    lastStripeEventCreated: ts(105),
    updatedAt: BASE_NOW,
  };
  const signupUndefinedSub = {
    checkoutSessionId: 'cs_test_r9_4_nosub1',
    stripeCustomerId: 'cus_r9_4_new',
    stripeSubscriptionId: undefined,
    planType: 'yearly',
    status: 'active',
    trialEnd: null,
    currentPeriodEnd: null,
    cancelAtPeriodEnd: false,
    storeName: null,
    customerEmail: null,
    linkedTenantId: null,
    subscriptionCreatedAt: ts(200),
    lastStripeEventCreated: ts(200),
    createdAt: BASE_NOW,
    updatedAt: BASE_NOW,
  };
  const eligUndefined = evaluateBillingSignupLinkEligibility({
    signup: signupUndefinedSub,
    tenantId: 'salon-a',
    existingBilling: existingCanceled,
  });
  assert.deepEqual(eligUndefined, {
    ok: false,
    status: 'stale_signup_for_tenant',
    existingSubscriptionId: 'sub_r9_4_curr',
  });

  const eligNull = evaluateBillingSignupLinkEligibility({
    signup: { ...signupUndefinedSub, stripeSubscriptionId: null },
    tenantId: 'salon-a',
    existingBilling: existingCanceled,
  });
  assert.deepEqual(eligNull, {
    ok: false,
    status: 'stale_signup_for_tenant',
    existingSubscriptionId: 'sub_r9_4_curr',
  });
});

test('Issue #189: Stripe 2026-12-16.endive cancel_at scheduled cancellation (trialing & active), undo, canceled transition, and invalid cancel_at validation', async () => {
  const store = createInMemoryFirestoreAdapter(() => BASE_NOW);
  const mockStripe = createMockStripeClient();
  const env = baseEnv();
  const app = createPublicApp({
    getStore: () => store,
    stripeClient: mockStripe,
    enqueueRefill: async () => {},
    enqueueAutoClose: async () => {},
    verifyToken: createTestVerifyToken(),
    now: () => BASE_NOW,
    env,
    logInfo: () => {},
    logError: () => {},
  });

  const staffHeaders = {
    Authorization: 'Bearer staff-token',
    'Content-Type': 'application/json',
  };

  const sendSignedWebhook = async (eventObj) => {
    const raw = JSON.stringify(eventObj);
    const sig = signStripeWebhookPayload(raw, TEST_WEBHOOK_SECRET, BASE_NOW_SEC);
    return app.request('https://akiume.sagaraka.jp/webhook/stripe', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Stripe-Signature': sig },
      body: raw,
    });
  };

  const cancelAtTrialSec = 1800245598; // 2027-01-17T12:13:18.000Z
  const cancelAtTrialIso = new Date(cancelAtTrialSec * 1000).toISOString();
  const cancelAtActiveSec = 1802923998; // 2027-02-17T12:13:18.000Z
  const cancelAtActiveIso = new Date(cancelAtActiveSec * 1000).toISOString();
  const trialEndSec = BASE_NOW_SEC + 30 * 86400;

  // 1) Initial trialing subscription via checkout.session.completed (tenant-bound)
  mockStripe.subscriptions.set('sub_endive_001', {
    id: 'sub_endive_001',
    customerId: 'cus_endive_001',
    status: 'trialing',
    priceId: TEST_PRICE_MONTHLY,
    trialEnd: new Date(trialEndSec * 1000),
    currentPeriodEnd: null,
    cancelAtPeriodEnd: false,
    cancelAt: null,
    createdAtSeconds: BASE_NOW_SEC,
    metadataTenantId: 'salon-a',
    metadataPlanType: 'monthly',
  });

  const checkoutRes = await sendSignedWebhook({
    id: 'evt_endive_checkout_001',
    type: 'checkout.session.completed',
    created: BASE_NOW_SEC + 1,
    data: {
      object: {
        id: 'cs_test_endive_session_01',
        mode: 'subscription',
        customer: 'cus_endive_001',
        subscription: 'sub_endive_001',
        payment_status: 'no_payment_required',
        metadata: { tenantId: 'salon-a', planType: 'monthly' },
      },
    },
  });
  assert.equal(checkoutRes.status, 200);

  // 2) Customer Portal at_period_end cancellation during trialing (cancel_at_period_end: false, cancel_at: <unix_ts>, current_period_end omitted)
  const trialingCancelRes = await sendSignedWebhook({
    id: 'evt_endive_trial_cancel_002',
    type: 'customer.subscription.updated',
    created: BASE_NOW_SEC + 10,
    data: {
      object: {
        id: 'sub_endive_001',
        customer: 'cus_endive_001',
        status: 'trialing',
        created: BASE_NOW_SEC,
        trial_end: trialEndSec,
        cancel_at_period_end: false,
        cancel_at: cancelAtTrialSec,
        canceled_at: BASE_NOW_SEC + 10,
        cancellation_details: { reason: 'cancellation_requested' },
        items: { data: [{ price: { id: TEST_PRICE_MONTHLY } }] },
        metadata: { tenantId: 'salon-a', planType: 'monthly' },
      },
    },
  });
  assert.equal(trialingCancelRes.status, 200);

  const trialBilling = await store.getTenantBilling('salon-a');
  assert.equal(trialBilling?.status, 'trialing');
  assert.equal(trialBilling?.cancelAtPeriodEnd, true);
  assert.equal(trialBilling?.cancelAt?.toISOString(), cancelAtTrialIso);
  assert.equal(trialBilling?.currentPeriodEnd, null);

  const trialSignup = await store.getBillingSignup('cs_test_endive_session_01');
  assert.equal(trialSignup?.cancelAtPeriodEnd, true);
  assert.equal(trialSignup?.cancelAt?.toISOString(), cancelAtTrialIso);

  const trialApiRes = await app.request('https://akiume.sagaraka.jp/api/liff/salon-a/admin/billing', {
    headers: staffHeaders,
  });
  assert.equal(trialApiRes.status, 200);
  const trialApiJson = await trialApiRes.json();
  assert.equal(trialApiJson.status, 'trialing');
  assert.equal(trialApiJson.cancelAtPeriodEnd, true);
  assert.equal(trialApiJson.cancelAt, cancelAtTrialIso);
  assert.equal(trialApiJson.canPostSlots, true);

  const trialSlotRes = await app.request('https://akiume.sagaraka.jp/api/liff/salon-a/admin/slots', {
    method: 'POST',
    headers: staffHeaders,
    body: JSON.stringify({ date: '2026-12-20', time: '14:00', durationMinutes: 60 }),
  });
  assert.equal(trialSlotRes.status, 201);

  // 3) Undo scheduled cancellation (cancel_at_period_end: false, cancel_at: null) -> MUST explicitly clear cancelAt and cancelAtPeriodEnd
  const undoRes = await sendSignedWebhook({
    id: 'evt_endive_trial_undo_003',
    type: 'customer.subscription.updated',
    created: BASE_NOW_SEC + 20,
    data: {
      object: {
        id: 'sub_endive_001',
        customer: 'cus_endive_001',
        status: 'trialing',
        created: BASE_NOW_SEC,
        trial_end: trialEndSec,
        cancel_at_period_end: false,
        cancel_at: null,
        items: { data: [{ price: { id: TEST_PRICE_MONTHLY } }] },
        metadata: { tenantId: 'salon-a', planType: 'monthly' },
      },
    },
  });
  assert.equal(undoRes.status, 200);

  const afterUndoBilling = await store.getTenantBilling('salon-a');
  assert.equal(afterUndoBilling?.cancelAtPeriodEnd, false);
  assert.equal(afterUndoBilling?.cancelAt, null);
  const afterUndoSignup = await store.getBillingSignup('cs_test_endive_session_01');
  assert.equal(afterUndoSignup?.cancelAtPeriodEnd, false);
  assert.equal(afterUndoSignup?.cancelAt, null);

  const undoApiJson = await (
    await app.request('https://akiume.sagaraka.jp/api/liff/salon-a/admin/billing', { headers: staffHeaders })
  ).json();
  assert.equal(undoApiJson.cancelAtPeriodEnd, false);
  assert.equal(undoApiJson.cancelAt, null);

  // 4) Customer Portal at_period_end cancellation during active (with current_period_end present)
  const activeCancelRes = await sendSignedWebhook({
    id: 'evt_endive_active_cancel_004',
    type: 'customer.subscription.updated',
    created: BASE_NOW_SEC + 30,
    data: {
      object: {
        id: 'sub_endive_001',
        customer: 'cus_endive_001',
        status: 'active',
        created: BASE_NOW_SEC,
        trial_end: trialEndSec,
        current_period_end: cancelAtActiveSec,
        cancel_at_period_end: false,
        cancel_at: cancelAtActiveSec,
        items: { data: [{ price: { id: TEST_PRICE_MONTHLY }, current_period_end: cancelAtActiveSec }] },
        metadata: { tenantId: 'salon-a', planType: 'monthly' },
      },
    },
  });
  assert.equal(activeCancelRes.status, 200);

  const activeApiJson = await (
    await app.request('https://akiume.sagaraka.jp/api/liff/salon-a/admin/billing', { headers: staffHeaders })
  ).json();
  assert.equal(activeApiJson.status, 'active');
  assert.equal(activeApiJson.cancelAtPeriodEnd, true);
  assert.equal(activeApiJson.cancelAt, cancelAtActiveIso);
  assert.equal(activeApiJson.currentPeriodEnd, cancelAtActiveIso);
  assert.equal(activeApiJson.canPostSlots, true);

  // 5) Invalid cancel_at values (0, negative, NaN/non-number, overflow) are safely treated as null
  let step = 40;
  for (const invalidVal of [0, -100, '1800245598', 1e20, null]) {
    const res = await sendSignedWebhook({
      id: `evt_endive_invalid_${step}`,
      type: 'customer.subscription.updated',
      created: BASE_NOW_SEC + step,
      data: {
        object: {
          id: 'sub_endive_001',
          customer: 'cus_endive_001',
          status: 'active',
          created: BASE_NOW_SEC,
          current_period_end: cancelAtActiveSec,
          cancel_at_period_end: false,
          cancel_at: invalidVal,
          items: { data: [{ price: { id: TEST_PRICE_MONTHLY } }] },
          metadata: { tenantId: 'salon-a', planType: 'monthly' },
        },
      },
    });
    assert.equal(res.status, 200);
    const cur = await store.getTenantBilling('salon-a');
    assert.equal(cur?.cancelAtPeriodEnd, false, `invalid cancel_at=${String(invalidVal)} must yield cancelAtPeriodEnd: false`);
    assert.equal(cur?.cancelAt, null, `invalid cancel_at=${String(invalidVal)} must yield cancelAt: null`);
    step += 1;
  }

  // Re-apply valid cancel_at before testing customer.subscription.deleted
  await sendSignedWebhook({
    id: 'evt_endive_reapply_cancel_050',
    type: 'customer.subscription.updated',
    created: BASE_NOW_SEC + 50,
    data: {
      object: {
        id: 'sub_endive_001',
        customer: 'cus_endive_001',
        status: 'active',
        created: BASE_NOW_SEC,
        current_period_end: cancelAtActiveSec,
        cancel_at_period_end: false,
        cancel_at: cancelAtActiveSec,
        items: { data: [{ price: { id: TEST_PRICE_MONTHLY } }] },
        metadata: { tenantId: 'salon-a', planType: 'monthly' },
      },
    },
  });
  assert.equal((await store.getTenantBilling('salon-a'))?.cancelAtPeriodEnd, true);

  // 6) customer.subscription.deleted WITH residual cancel_at still in payload -> MUST clear cancelAtPeriodEnd: false, cancelAt: null, canPostSlots: false (402)
  const deletedRes = await sendSignedWebhook({
    id: 'evt_endive_deleted_060',
    type: 'customer.subscription.deleted',
    created: BASE_NOW_SEC + 60,
    data: {
      object: {
        id: 'sub_endive_001',
        customer: 'cus_endive_001',
        status: 'canceled',
        created: BASE_NOW_SEC,
        current_period_end: cancelAtActiveSec,
        cancel_at_period_end: false,
        cancel_at: cancelAtActiveSec,
        items: { data: [{ price: { id: TEST_PRICE_MONTHLY } }] },
        metadata: { tenantId: 'salon-a', planType: 'monthly' },
      },
    },
  });
  assert.equal(deletedRes.status, 200);

  const deletedBilling = await store.getTenantBilling('salon-a');
  assert.equal(deletedBilling?.status, 'canceled');
  assert.equal(deletedBilling?.cancelAtPeriodEnd, false);
  assert.equal(deletedBilling?.cancelAt, null);

  const deletedSignup = await store.getBillingSignup('cs_test_endive_session_01');
  assert.equal(deletedSignup?.status, 'canceled');
  assert.equal(deletedSignup?.cancelAtPeriodEnd, false);
  assert.equal(deletedSignup?.cancelAt, null);

  const deletedApiJson = await (
    await app.request('https://akiume.sagaraka.jp/api/liff/salon-a/admin/billing', { headers: staffHeaders })
  ).json();
  assert.equal(deletedApiJson.status, 'canceled');
  assert.equal(deletedApiJson.cancelAtPeriodEnd, false);
  assert.equal(deletedApiJson.cancelAt, null);
  assert.equal(deletedApiJson.canPostSlots, false);

  const blockedSlotRes = await app.request('https://akiume.sagaraka.jp/api/liff/salon-a/admin/slots', {
    method: 'POST',
    headers: staffHeaders,
    body: JSON.stringify({ date: '2026-12-20', time: '15:00', durationMinutes: 60 }),
  });
  assert.equal(blockedSlotRes.status, 402);
  assert.equal((await blockedSlotRes.json()).error, 'billing_suspended');

  // 7) Also verify customer.subscription.deleted with cancel_at: null on a new subscription
  const sub2Sec = BASE_NOW_SEC + 100;
  await sendSignedWebhook({
    id: 'evt_endive_sub2_checkout',
    type: 'checkout.session.completed',
    created: sub2Sec,
    data: {
      object: {
        id: 'cs_test_endive_session_02',
        mode: 'subscription',
        customer: 'cus_endive_001',
        subscription: {
          id: 'sub_endive_002',
          customer: 'cus_endive_001',
          status: 'active',
          created: sub2Sec,
          cancel_at_period_end: false,
          cancel_at: cancelAtActiveSec,
          items: { data: [{ price: { id: TEST_PRICE_YEARLY } }] },
          metadata: { tenantId: 'salon-a', planType: 'yearly' },
        },
        payment_status: 'paid',
        metadata: { tenantId: 'salon-a', planType: 'yearly' },
      },
    },
  });
  const deletedNullRes = await sendSignedWebhook({
    id: 'evt_endive_sub2_deleted',
    type: 'customer.subscription.deleted',
    created: sub2Sec + 10,
    data: {
      object: {
        id: 'sub_endive_002',
        customer: 'cus_endive_001',
        status: 'canceled',
        created: sub2Sec,
        cancel_at_period_end: false,
        cancel_at: null,
        items: { data: [{ price: { id: TEST_PRICE_YEARLY } }] },
        metadata: { tenantId: 'salon-a', planType: 'yearly' },
      },
    },
  });
  assert.equal(deletedNullRes.status, 200);
  const sub2After = await store.getTenantBilling('salon-a');
  assert.equal(sub2After?.status, 'canceled');
  assert.equal(sub2After?.cancelAtPeriodEnd, false);
  assert.equal(sub2After?.cancelAt, null);
});

test('Issue #189: authoritative GET /v1/subscriptions/{id}, same-second cancel_at conflict, link-billing-tenant.mjs, and invoice.paid/payment_failed preservation & clearing', async () => {
  const cancelAtSec1 = 1800245598;
  const cancelAtIso1 = new Date(cancelAtSec1 * 1000).toISOString();
  const cancelAtSec2 = 1801000000;
  const cancelAtIso2 = new Date(cancelAtSec2 * 1000).toISOString();

  // 1) createFetchStripeBillingClient().getSubscription parses cancel_at_period_end: false + cancel_at
  const fetchedPayloads = new Map([
    [
      'sub_fetch_cancel_at',
      {
        id: 'sub_fetch_cancel_at',
        customer: 'cus_fetch_1',
        status: 'trialing',
        created: BASE_NOW_SEC,
        trial_end: cancelAtSec1,
        cancel_at_period_end: false,
        cancel_at: cancelAtSec1,
        items: { data: [{ price: { id: TEST_PRICE_MONTHLY } }] },
        metadata: { tenantId: 'salon-a', planType: 'monthly' },
      },
    ],
    [
      'sub_fetch_canceled_residual',
      {
        id: 'sub_fetch_canceled_residual',
        customer: 'cus_fetch_1',
        status: 'canceled',
        created: BASE_NOW_SEC,
        cancel_at_period_end: true,
        cancel_at: cancelAtSec1,
        items: { data: [{ price: { id: TEST_PRICE_MONTHLY } }] },
        metadata: { tenantId: 'salon-a', planType: 'monthly' },
      },
    ],
  ]);
  const fetchClient = createFetchStripeBillingClient({
    secretKey: TEST_SECRET_KEY,
    fetch: async (url) => {
      const subId = String(url).split('/').pop();
      const payload = fetchedPayloads.get(subId);
      if (!payload) {
        return new Response('not found', { status: 404 });
      }
      return new Response(JSON.stringify(payload), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    },
  });

  const parsedCancelAt = await fetchClient.getSubscription('sub_fetch_cancel_at');
  assert.equal(parsedCancelAt.cancelAtPeriodEnd, true);
  assert.equal(parsedCancelAt.cancelAt?.toISOString(), cancelAtIso1);

  const parsedCanceled = await fetchClient.getSubscription('sub_fetch_canceled_residual');
  assert.equal(parsedCanceled.cancelAtPeriodEnd, false);
  assert.equal(parsedCanceled.cancelAt, null);

  // 2) Unlinked checkout.session.completed (authoritative getSubscription has cancel_at) -> CLI link-billing-tenant.mjs carries cancelAt & cancelAtPeriodEnd to tenant
  const store = createInMemoryFirestoreAdapter(() => BASE_NOW);
  await store.createMenuIfAbsent('salon-a', 'm1', { name: 'カット', durationMinutes: 60 });
  const mockStripe = createMockStripeClient();
  mockStripe.subscriptions.set('sub_link_cancel_01', {
    id: 'sub_link_cancel_01',
    customerId: 'cus_link_cancel_01',
    status: 'trialing',
    priceId: TEST_PRICE_MONTHLY,
    trialEnd: new Date(cancelAtSec1 * 1000),
    currentPeriodEnd: null,
    cancelAtPeriodEnd: false, // Intentionally false with cancelAt set to verify normalization in checkout path
    cancelAt: new Date(cancelAtSec1 * 1000),
    createdAtSeconds: BASE_NOW_SEC,
    metadataTenantId: null,
    metadataPlanType: 'monthly',
  });

  const env = baseEnv();
  const app = createPublicApp({
    getStore: () => store,
    stripeClient: mockStripe,
    enqueueRefill: async () => {},
    enqueueAutoClose: async () => {},
    verifyToken: createTestVerifyToken(),
    now: () => BASE_NOW,
    env,
    logInfo: () => {},
    logError: () => {},
  });
  const sendSignedWebhook = async (targetApp, eventObj) => {
    const raw = JSON.stringify(eventObj);
    const sig = signStripeWebhookPayload(raw, TEST_WEBHOOK_SECRET, BASE_NOW_SEC);
    return targetApp.request('https://akiume.sagaraka.jp/webhook/stripe', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Stripe-Signature': sig },
      body: raw,
    });
  };

  const unlinkedCheckoutRes = await sendSignedWebhook(app, {
    id: 'evt_link_checkout_01',
    type: 'checkout.session.completed',
    created: BASE_NOW_SEC + 1,
    data: {
      object: {
        id: 'cs_test_link_cancel_0001',
        mode: 'subscription',
        customer: 'cus_link_cancel_01',
        subscription: 'sub_link_cancel_01',
        payment_status: 'no_payment_required',
        metadata: { planType: 'monthly' },
      },
    },
  });
  assert.equal(unlinkedCheckoutRes.status, 200);

  const linkRes = await linkBillingToTenant({
    store,
    stripeClient: mockStripe,
    sessionId: 'cs_test_link_cancel_0001',
    tenantId: 'salon-a',
    tenantExists: async () => true,
  });
  assert.equal(linkRes.ok, true);

  const linkedBilling = await store.getTenantBilling('salon-a');
  assert.equal(linkedBilling?.cancelAtPeriodEnd, true);
  assert.equal(linkedBilling?.cancelAt?.toISOString(), cancelAtIso1);

  // 3) Same-second conflict on cancel_at (both cancel_at change & cancel undo) triggers authoritative Stripe lookup
  const sameSec = BASE_NOW_SEC + 30;
  await sendSignedWebhook(app, {
    id: 'evt_same_sec_cancel_a',
    type: 'customer.subscription.updated',
    created: sameSec,
    data: {
      object: {
        id: 'sub_link_cancel_01',
        customer: 'cus_link_cancel_01',
        status: 'active',
        created: BASE_NOW_SEC,
        cancel_at_period_end: false,
        cancel_at: cancelAtSec1,
        items: { data: [{ price: { id: TEST_PRICE_MONTHLY } }] },
        metadata: { tenantId: 'salon-a', planType: 'monthly' },
      },
    },
  });
  assert.equal((await store.getTenantBilling('salon-a'))?.cancelAt?.toISOString(), cancelAtIso1);

  // Authoritative Stripe says cancel_at was updated to cancelAtSec2
  mockStripe.subscriptions.set('sub_link_cancel_01', {
    id: 'sub_link_cancel_01',
    customerId: 'cus_link_cancel_01',
    status: 'active',
    priceId: TEST_PRICE_MONTHLY,
    trialEnd: null,
    currentPeriodEnd: new Date(cancelAtSec2 * 1000),
    cancelAtPeriodEnd: false,
    cancelAt: new Date(cancelAtSec2 * 1000),
    createdAtSeconds: BASE_NOW_SEC,
    metadataTenantId: 'salon-a',
    metadataPlanType: 'monthly',
  });
  const callsBeforeDateDiff = mockStripe.calls.getSubscription.length;
  await sendSignedWebhook(app, {
    id: 'evt_same_sec_cancel_b',
    type: 'customer.subscription.updated',
    created: sameSec,
    data: {
      object: {
        id: 'sub_link_cancel_01',
        customer: 'cus_link_cancel_01',
        status: 'active',
        created: BASE_NOW_SEC,
        cancel_at_period_end: false,
        cancel_at: cancelAtSec2,
        items: { data: [{ price: { id: TEST_PRICE_MONTHLY } }] },
        metadata: { tenantId: 'salon-a', planType: 'monthly' },
      },
    },
  });
  assert.equal(mockStripe.calls.getSubscription.length, callsBeforeDateDiff + 1, 'cancelAt ms diff at same second must trigger authoritative lookup');
  assert.equal((await store.getTenantBilling('salon-a'))?.cancelAt?.toISOString(), cancelAtIso2);
  assert.equal((await store.getTenantBilling('salon-a'))?.cancelAtPeriodEnd, true);

  // Same-second undo conflict: authoritative Stripe says cancel_at is now null & cancel_at_period_end is false
  mockStripe.subscriptions.set('sub_link_cancel_01', {
    id: 'sub_link_cancel_01',
    customerId: 'cus_link_cancel_01',
    status: 'active',
    priceId: TEST_PRICE_MONTHLY,
    trialEnd: null,
    currentPeriodEnd: new Date(cancelAtSec2 * 1000),
    cancelAtPeriodEnd: false,
    cancelAt: null,
    createdAtSeconds: BASE_NOW_SEC,
    metadataTenantId: 'salon-a',
    metadataPlanType: 'monthly',
  });
  const callsBeforeUndo = mockStripe.calls.getSubscription.length;
  await sendSignedWebhook(app, {
    id: 'evt_same_sec_cancel_undo',
    type: 'customer.subscription.updated',
    created: sameSec,
    data: {
      object: {
        id: 'sub_link_cancel_01',
        customer: 'cus_link_cancel_01',
        status: 'active',
        created: BASE_NOW_SEC,
        cancel_at_period_end: false,
        cancel_at: null,
        items: { data: [{ price: { id: TEST_PRICE_MONTHLY } }] },
        metadata: { tenantId: 'salon-a', planType: 'monthly' },
      },
    },
  });
  assert.equal(mockStripe.calls.getSubscription.length, callsBeforeUndo + 1);
  assert.equal((await store.getTenantBilling('salon-a'))?.cancelAtPeriodEnd, false);
  assert.equal((await store.getTenantBilling('salon-a'))?.cancelAt, null);
  assert.equal((await store.getBillingSignup('cs_test_link_cancel_0001'))?.cancelAtPeriodEnd, false);
  assert.equal((await store.getBillingSignup('cs_test_link_cancel_0001'))?.cancelAt, null);

  // 4) invoice.payment_failed & invoice.paid WITHOUT stripeClient MUST preserve existing cancelAt / cancelAtPeriodEnd
  await sendSignedWebhook(app, {
    id: 'evt_set_cancel_before_invoice',
    type: 'customer.subscription.updated',
    created: BASE_NOW_SEC + 40,
    data: {
      object: {
        id: 'sub_link_cancel_01',
        customer: 'cus_link_cancel_01',
        status: 'active',
        created: BASE_NOW_SEC,
        cancel_at_period_end: false,
        cancel_at: cancelAtSec1,
        items: { data: [{ price: { id: TEST_PRICE_MONTHLY } }] },
        metadata: { tenantId: 'salon-a', planType: 'monthly' },
      },
    },
  });
  assert.equal((await store.getTenantBilling('salon-a'))?.cancelAt?.toISOString(), cancelAtIso1);

  const appNoStripeClient = createPublicApp({
    getStore: () => store,
    verifyToken: createTestVerifyToken(),
    now: () => BASE_NOW,
    env: baseEnv({ STRIPE_SECRET_KEY: '' }),
    logInfo: () => {},
    logError: () => {},
  });

  await sendSignedWebhook(appNoStripeClient, {
    id: 'evt_invoice_failed_no_client',
    type: 'invoice.payment_failed',
    created: BASE_NOW_SEC + 50,
    data: {
      object: {
        id: 'in_test_no_client_1',
        customer: 'cus_link_cancel_01',
        subscription: 'sub_link_cancel_01',
        subscription_details: { metadata: { tenantId: 'salon-a', planType: 'monthly' } },
      },
    },
  });
  const afterFailedNoClient = await store.getTenantBilling('salon-a');
  assert.equal(afterFailedNoClient?.status, 'past_due');
  assert.equal(afterFailedNoClient?.cancelAtPeriodEnd, true, 'invoice.payment_failed without subscription snapshot must preserve cancelAtPeriodEnd');
  assert.equal(afterFailedNoClient?.cancelAt?.toISOString(), cancelAtIso1, 'invoice.payment_failed without subscription snapshot must preserve cancelAt');

  await sendSignedWebhook(appNoStripeClient, {
    id: 'evt_invoice_paid_no_client',
    type: 'invoice.paid',
    created: BASE_NOW_SEC + 60,
    data: {
      object: {
        id: 'in_test_no_client_2',
        customer: 'cus_link_cancel_01',
        subscription: 'sub_link_cancel_01',
        amount_paid: 2980,
        subscription_details: { metadata: { tenantId: 'salon-a', planType: 'monthly' } },
      },
    },
  });
  const afterPaidNoClient = await store.getTenantBilling('salon-a');
  assert.equal(afterPaidNoClient?.status, 'active');
  assert.equal(afterPaidNoClient?.cancelAtPeriodEnd, true, 'invoice.paid without subscription snapshot must preserve cancelAtPeriodEnd');
  assert.equal(afterPaidNoClient?.cancelAt?.toISOString(), cancelAtIso1, 'invoice.paid without subscription snapshot must preserve cancelAt');

  // 5) invoice.paid WITH stripeClient returning cancel_at: null explicitly clears stale cancelAt
  mockStripe.subscriptions.set('sub_link_cancel_01', {
    id: 'sub_link_cancel_01',
    customerId: 'cus_link_cancel_01',
    status: 'active',
    priceId: TEST_PRICE_MONTHLY,
    trialEnd: null,
    currentPeriodEnd: new Date(cancelAtSec2 * 1000),
    cancelAtPeriodEnd: false,
    cancelAt: null,
    createdAtSeconds: BASE_NOW_SEC,
    metadataTenantId: 'salon-a',
    metadataPlanType: 'monthly',
  });
  await sendSignedWebhook(app, {
    id: 'evt_invoice_paid_with_client_clears',
    type: 'invoice.paid',
    created: BASE_NOW_SEC + 70,
    data: {
      object: {
        id: 'in_test_with_client_3',
        customer: 'cus_link_cancel_01',
        subscription: 'sub_link_cancel_01',
        amount_paid: 2980,
        subscription_details: { metadata: { tenantId: 'salon-a', planType: 'monthly' } },
      },
    },
  });
  const afterPaidWithClient = await store.getTenantBilling('salon-a');
  assert.equal(afterPaidWithClient?.status, 'active');
  assert.equal(afterPaidWithClient?.cancelAtPeriodEnd, false);
  assert.equal(afterPaidWithClient?.cancelAt, null);

  // 6) CLI link with canceled signup forces cancelAtPeriodEnd: false & cancelAt: null
  await store.createMenuIfAbsent('salon-b', 'm1', { name: 'カット', durationMinutes: 60 });
  await store.upsertBillingSignup('cs_test_link_canceled_02', {
    stripeCustomerId: 'cus_link_canceled_02',
    stripeSubscriptionId: 'sub_link_canceled_02',
    planType: 'monthly',
    status: 'canceled',
    cancelAtPeriodEnd: true,
    cancelAt: new Date(cancelAtSec1 * 1000),
    subscriptionCreatedAt: BASE_NOW_SEC,
    stripeEventCreated: BASE_NOW_SEC + 80,
  });
  const linkedCanceled = await store.linkBillingSignupToTenant('cs_test_link_canceled_02', 'salon-b');
  assert.equal(linkedCanceled.status, 'linked');
  assert.equal(linkedCanceled.billing.status, 'canceled');
  assert.equal(linkedCanceled.billing.cancelAtPeriodEnd, false);
  assert.equal(linkedCanceled.billing.cancelAt, null);
});

test('Issue #189: backward compatibility with legacy cancel_at_period_end: true and Firestore documents missing cancelAt field', async () => {
  const docs = new Map();
  // Legacy Firestore tenant billing doc with NO cancelAt field
  docs.set('tenants/salon-a/billing/current', {
    tenantId: 'salon-a',
    stripeCustomerId: 'cus_legacy_001',
    stripeSubscriptionId: 'sub_legacy_001',
    planType: 'monthly',
    status: 'active',
    trialEnd: null,
    currentPeriodEnd: new Date('2027-02-10T00:00:00.000Z'),
    cancelAtPeriodEnd: true,
    checkoutSessionId: 'cs_test_legacy_0001',
    subscriptionCreatedAt: BASE_NOW_SEC,
    lastStripeEventCreated: BASE_NOW_SEC,
    updatedAt: BASE_NOW,
  });
  // Legacy Firestore billingSignup doc with NO cancelAt field
  docs.set('billingSignups/cs_test_legacy_0002', {
    checkoutSessionId: 'cs_test_legacy_0002',
    stripeCustomerId: 'cus_legacy_002',
    stripeSubscriptionId: 'sub_legacy_002',
    planType: 'yearly',
    status: 'trialing',
    trialEnd: new Date('2027-01-20T00:00:00.000Z'),
    currentPeriodEnd: null,
    cancelAtPeriodEnd: true,
    storeName: null,
    customerEmail: null,
    linkedTenantId: null,
    subscriptionCreatedAt: BASE_NOW_SEC,
    lastStripeEventCreated: BASE_NOW_SEC,
    createdAt: BASE_NOW,
    updatedAt: BASE_NOW,
  });

  const makeDocRef = (path) => ({
    path,
    async get() {
      const data = docs.get(path);
      return { exists: data !== undefined, data: () => (data ? structuredClone(data) : undefined) };
    },
    async set(data) {
      docs.set(path, structuredClone(data));
    },
    async delete() {
      docs.delete(path);
    },
  });
  const fakeFirestore = {
    doc: makeDocRef,
    collection: (colPath) => ({
      where: () => ({
        async get() {
          return { docs: [] };
        },
      }),
      async get() {
        return { docs: [] };
      },
      async listDocuments() {
        return [];
      },
    }),
    async runTransaction(fn) {
      const tx = {
        async get(ref) {
          return ref.get();
        },
        set(ref, data) {
          docs.set(ref.path, structuredClone(data));
        },
        delete(ref) {
          docs.delete(ref.path);
        },
      };
      return fn(tx);
    },
  };

  const store = createFirestoreAdapter(fakeFirestore, () => BASE_NOW);
  const legacyBilling = await store.getTenantBilling('salon-a');
  assert.equal(legacyBilling?.cancelAtPeriodEnd, true);
  assert.equal(legacyBilling?.cancelAt, null);

  const legacySignup = await store.getBillingSignup('cs_test_legacy_0002');
  assert.equal(legacySignup?.cancelAtPeriodEnd, true);
  assert.equal(legacySignup?.cancelAt, null);

  const app = createPublicApp({
    getStore: () => store,
    verifyToken: createTestVerifyToken(),
    now: () => BASE_NOW,
    env: baseEnv(),
    logInfo: () => {},
    logError: () => {},
  });
  const res = await app.request('https://akiume.sagaraka.jp/api/liff/salon-a/admin/billing', {
    headers: { Authorization: 'Bearer staff-token' },
  });
  assert.equal(res.status, 200);
  const json = await res.json();
  assert.equal(json.cancelAtPeriodEnd, true);
  assert.equal(json.cancelAt, null);
  assert.equal(json.currentPeriodEnd, '2027-02-10T00:00:00.000Z');
  assert.equal(json.canPostSlots, true);

  // Linking legacy signup without cancelAt field carries cancelAtPeriodEnd: true, cancelAt: null cleanly
  const linkedLegacy = await store.linkBillingSignupToTenant('cs_test_legacy_0002', 'salon-b');
  assert.equal(linkedLegacy.status, 'linked');
  assert.equal(linkedLegacy.billing.cancelAtPeriodEnd, true);
  assert.equal(linkedLegacy.billing.cancelAt, null);
});

test('Issue #189: Admin LIFF UI prioritizes cancelAt over currentPeriodEnd/trialEnd and renders trialing/active cancel schedules accurately', async () => {
  const createFakeNode = (tag) => {
    const attrs = new Map();
    const listeners = new Map();
    return {
      tagName: String(tag).toUpperCase(),
      className: '',
      textContent: '',
      value: '',
      checked: false,
      disabled: false,
      readOnly: false,
      required: false,
      children: [],
      dataset: {},
      style: {},
      get firstChild() {
        return this.children[0] ?? null;
      },
      appendChild(child) {
        this.children.push(child);
        return child;
      },
      removeChild(child) {
        const idx = this.children.indexOf(child);
        if (idx >= 0) this.children.splice(idx, 1);
        return child;
      },
      setAttribute(k, v) {
        attrs.set(k, String(v));
      },
      getAttribute(k) {
        return attrs.has(k) ? attrs.get(k) : null;
      },
      removeAttribute(k) {
        attrs.delete(k);
      },
      addEventListener(type, fn) {
        const list = listeners.get(type) ?? [];
        list.push(fn);
        listeners.set(type, list);
      },
      classList: { toggle() {} },
    };
  };
  const collectNodes = (root, out = []) => {
    out.push(root);
    for (const child of root.children ?? []) {
      if (typeof child === 'object' && child !== null) collectNodes(child, out);
    }
    return out;
  };

  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  globalThis.document = {
    readyState: 'loading',
    addEventListener() {},
    createElement: createFakeNode,
    createTextNode: (t) => ({ nodeType: 3, textContent: String(t), children: [] }),
  };
  globalThis.window = {
    location: { search: '?view=admin', assign() {} },
  };

  const mountWithBilling = async (billingPayload) => {
    const { mountAdminView } = await import('../public/liff/admin.js');
    const root = createFakeNode('div');
    await mountAdminView({
      root,
      api: {
        async get(path) {
          if (path === '/me') return { userId: 'U_STAFF_A', isStaff: true };
          if (path === '/admin/billing') return billingPayload;
          if (path.startsWith('/admin/slots/preview?')) {
            return { dateWaitlistCount: 0, flexWaitlistCount: 0, totalEligibleCount: 0, totalAllWaitlistCount: 0, ignoreDurationFilter: false };
          }
          throw new Error(`Unexpected GET ${path}`);
        },
        async post() {
          return { url: 'https://billing.stripe.com/p/session/test' };
        },
      },
      route: { mode: 'admin', view: 'admin', section: 'register' },
      navigate: () => {},
    });
    return collectNodes(root);
  };

  try {
    // 1) trialing + cancelAt prioritized over currentPeriodEnd & trialEnd
    const nodesTrial = await mountWithBilling({
      planType: 'monthly',
      status: 'trialing',
      cancelAtPeriodEnd: true,
      cancelAt: '2027-01-17T03:00:00.000Z',
      trialEnd: '2027-01-25T03:00:00.000Z',
      currentPeriodEnd: '2027-02-20T03:00:00.000Z',
      canPostSlots: true,
      hasPortal: true,
    });
    const trialNote = nodesTrial.find((n) => n.getAttribute?.('data-billing-cancel-note') === 'true');
    assert.equal(trialNote?.textContent, '1月17日までご利用可能・解約予定');
    assert.ok(nodesTrial.some((n) => n.textContent === '無料お試し中（解約予定）'));

    // 2) active + cancelAt with missing currentPeriodEnd & trialEnd
    const nodesActiveOnlyCancelAt = await mountWithBilling({
      planType: 'yearly',
      status: 'active',
      cancelAtPeriodEnd: true,
      cancelAt: '2027-03-05T03:00:00.000Z',
      trialEnd: null,
      currentPeriodEnd: null,
      canPostSlots: true,
      hasPortal: true,
    });
    const activeNote = nodesActiveOnlyCancelAt.find((n) => n.getAttribute?.('data-billing-cancel-note') === 'true');
    assert.equal(activeNote?.textContent, '3月5日までご利用可能・解約予定');
    assert.ok(nodesActiveOnlyCancelAt.some((n) => n.textContent === '解約予定'));

    // 3) After cancel undo -> no cancel note, badge returns to ご利用中
    const nodesUndone = await mountWithBilling({
      planType: 'yearly',
      status: 'active',
      cancelAtPeriodEnd: false,
      cancelAt: null,
      trialEnd: null,
      currentPeriodEnd: '2027-03-05T03:00:00.000Z',
      canPostSlots: true,
      hasPortal: true,
    });
    assert.equal(nodesUndone.find((n) => n.getAttribute?.('data-billing-cancel-note') === 'true'), undefined);
    assert.ok(nodesUndone.some((n) => n.textContent === 'ご利用中'));
  } finally {
    if (prevDoc === undefined) delete globalThis.document;
    else globalThis.document = prevDoc;
    if (prevWin === undefined) delete globalThis.window;
    else globalThis.window = prevWin;
  }
});

test('Issue #189: docs/onboarding.md documents tax_code, Managed Payments, and Customer Portal pre-activation without real Stripe IDs or secrets', async () => {
  const doc = await readFile(new URL('../docs/onboarding.md', import.meta.url), 'utf8');
  assert.match(doc, /tax_code/);
  assert.match(doc, /txcd_10103001/);
  assert.match(doc, /Managed Payments/);
  assert.match(doc, /the product tax code is missing/);
  assert.match(doc, /Customer Portal/);
  assert.match(doc, /at_period_end/);
  assert.match(doc, /customer\.subscription\.created/);
  assert.equal(/acct_[A-Za-z0-9]+/.test(doc), false, 'docs/onboarding.md must NOT contain real Stripe account IDs');
  assert.equal(/(?:sk|rk)_(?:test|live)_[A-Za-z0-9]+/.test(doc), false, 'docs/onboarding.md must NOT contain real Stripe API keys');
  assert.equal(/whsec_[A-Za-z0-9]{6,}/.test(doc), false, 'docs/onboarding.md must NOT contain real Stripe webhook secrets');
});

test('Issue #189 R1-1: customer.subscription.created syncs cancel_at scheduled cancellation', async () => {
  const store = createInMemoryFirestoreAdapter(() => BASE_NOW);
  const env = baseEnv();
  const app = createPublicApp({
    getStore: () => store,
    verifyToken: createTestVerifyToken(),
    now: () => BASE_NOW,
    env,
    logInfo: () => {},
    logError: () => {},
  });

  const cancelAtSec = 1800245598;
  const cancelAtIso = new Date(cancelAtSec * 1000).toISOString();
  const raw = JSON.stringify({
    id: 'evt_r1_1_sub_created_01',
    type: 'customer.subscription.created',
    created: BASE_NOW_SEC + 5,
    data: {
      object: {
        id: 'sub_r1_1_created_01',
        customer: 'cus_r1_1_created_01',
        status: 'active',
        created: BASE_NOW_SEC + 5,
        cancel_at_period_end: false,
        cancel_at: cancelAtSec,
        items: { data: [{ price: { id: TEST_PRICE_MONTHLY } }] },
        metadata: { tenantId: 'salon-a', planType: 'monthly' },
      },
    },
  });
  const sig = signStripeWebhookPayload(raw, TEST_WEBHOOK_SECRET, BASE_NOW_SEC);
  const res = await app.request('https://akiume.sagaraka.jp/webhook/stripe', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Stripe-Signature': sig },
    body: raw,
  });
  assert.equal(res.status, 200);

  const billing = await store.getTenantBilling('salon-a');
  assert.equal(billing?.status, 'active');
  assert.equal(billing?.stripeSubscriptionId, 'sub_r1_1_created_01');
  assert.equal(billing?.cancelAtPeriodEnd, true);
  assert.equal(billing?.cancelAt?.toISOString(), cancelAtIso);
  assert.equal(billing?.subscriptionCreatedAt, BASE_NOW_SEC + 5);

  const apiRes = await app.request('https://akiume.sagaraka.jp/api/liff/salon-a/admin/billing', {
    headers: { Authorization: 'Bearer staff-token' },
  });
  assert.equal(apiRes.status, 200);
  const apiJson = await apiRes.json();
  assert.equal(apiJson.cancelAtPeriodEnd, true);
  assert.equal(apiJson.cancelAt, cancelAtIso);
  assert.equal(apiJson.canPostSlots, true);
});

test('Issue #189 R1-2: checkout.session.completed without subscription snapshot preserves existing cancel_at on same contract, while fetched cancel_at: null clears it', async () => {
  const store = createInMemoryFirestoreAdapter(() => BASE_NOW);
  const cancelAtSec = 1800245598;
  const cancelAtIso = new Date(cancelAtSec * 1000).toISOString();

  const appNoClient = createPublicApp({
    getStore: () => store,
    verifyToken: createTestVerifyToken(),
    now: () => BASE_NOW,
    env: baseEnv({ STRIPE_SECRET_KEY: '' }),
    logInfo: () => {},
    logError: () => {},
  });

  const sendSigned = async (targetApp, eventObj) => {
    const raw = JSON.stringify(eventObj);
    const sig = signStripeWebhookPayload(raw, TEST_WEBHOOK_SECRET, BASE_NOW_SEC);
    return targetApp.request('https://akiume.sagaraka.jp/webhook/stripe', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Stripe-Signature': sig },
      body: raw,
    });
  };

  // 1) customer.subscription.updated saves cancel_at on salon-a
  const updateRes = await sendSigned(appNoClient, {
    id: 'evt_r1_2_sub_updated_01',
    type: 'customer.subscription.updated',
    created: BASE_NOW_SEC + 10,
    data: {
      object: {
        id: 'sub_r1_2_same_01',
        customer: 'cus_r1_2_same_01',
        status: 'active',
        created: BASE_NOW_SEC,
        cancel_at_period_end: false,
        cancel_at: cancelAtSec,
        items: { data: [{ price: { id: TEST_PRICE_MONTHLY } }] },
        metadata: { tenantId: 'salon-a', planType: 'monthly' },
      },
    },
  });
  assert.equal(updateRes.status, 200);
  assert.equal((await store.getTenantBilling('salon-a'))?.cancelAt?.toISOString(), cancelAtIso);

  // 2) Newer checkout.session.completed with string subscription ID and NO stripeClient -> MUST preserve cancelAtPeriodEnd: true and cancelAt on BOTH tenant and signup
  const checkoutNoClientRes = await sendSigned(appNoClient, {
    id: 'evt_r1_2_checkout_noclient_02',
    type: 'checkout.session.completed',
    created: BASE_NOW_SEC + 20,
    data: {
      object: {
        id: 'cs_test_r1_2_noclient_01',
        mode: 'subscription',
        customer: 'cus_r1_2_same_01',
        subscription: 'sub_r1_2_same_01',
        payment_status: 'paid',
        metadata: { tenantId: 'salon-a', planType: 'monthly' },
      },
    },
  });
  assert.equal(checkoutNoClientRes.status, 200);

  const tenantAfterNoClient = await store.getTenantBilling('salon-a');
  assert.equal(tenantAfterNoClient?.cancelAtPeriodEnd, true);
  assert.equal(tenantAfterNoClient?.cancelAt?.toISOString(), cancelAtIso);

  const signupAfterNoClient = await store.getBillingSignup('cs_test_r1_2_noclient_01');
  assert.equal(signupAfterNoClient?.cancelAtPeriodEnd, true);
  assert.equal(signupAfterNoClient?.cancelAt?.toISOString(), cancelAtIso);

  // 3) Control: checkout.session.completed WITH stripeClient returning cancel_at: null & cancel_at_period_end: false explicitly clears both
  const mockStripe = createMockStripeClient();
  mockStripe.subscriptions.set('sub_r1_2_same_01', {
    id: 'sub_r1_2_same_01',
    customerId: 'cus_r1_2_same_01',
    status: 'active',
    priceId: TEST_PRICE_MONTHLY,
    trialEnd: null,
    currentPeriodEnd: new Date(cancelAtSec * 1000),
    cancelAtPeriodEnd: false,
    cancelAt: null,
    createdAtSeconds: BASE_NOW_SEC,
    metadataTenantId: 'salon-a',
    metadataPlanType: 'monthly',
  });
  const appWithClient = createPublicApp({
    getStore: () => store,
    stripeClient: mockStripe,
    verifyToken: createTestVerifyToken(),
    now: () => BASE_NOW,
    env: baseEnv(),
    logInfo: () => {},
    logError: () => {},
  });
  const checkoutWithClientRes = await sendSigned(appWithClient, {
    id: 'evt_r1_2_checkout_withclient_03',
    type: 'checkout.session.completed',
    created: BASE_NOW_SEC + 30,
    data: {
      object: {
        id: 'cs_test_r1_2_noclient_01',
        mode: 'subscription',
        customer: 'cus_r1_2_same_01',
        subscription: 'sub_r1_2_same_01',
        payment_status: 'paid',
        metadata: { tenantId: 'salon-a', planType: 'monthly' },
      },
    },
  });
  assert.equal(checkoutWithClientRes.status, 200);
  assert.equal((await store.getTenantBilling('salon-a'))?.cancelAtPeriodEnd, false);
  assert.equal((await store.getTenantBilling('salon-a'))?.cancelAt, null);
  assert.equal((await store.getBillingSignup('cs_test_r1_2_noclient_01'))?.cancelAtPeriodEnd, false);
  assert.equal((await store.getBillingSignup('cs_test_r1_2_noclient_01'))?.cancelAt, null);

  // 4) Brand-new contract without stripeClient initializes to cancelAtPeriodEnd: false, cancelAt: null
  const brandNewRes = await sendSigned(appNoClient, {
    id: 'evt_r1_2_brand_new_04',
    type: 'checkout.session.completed',
    created: BASE_NOW_SEC + 40,
    data: {
      object: {
        id: 'cs_test_r1_2_brandnew_02',
        mode: 'subscription',
        customer: 'cus_r1_2_new_02',
        subscription: 'sub_r1_2_new_02',
        payment_status: 'paid',
        metadata: { tenantId: 'salon-b', planType: 'yearly' },
      },
    },
  });
  assert.equal(brandNewRes.status, 200);
  const newTenantBilling = await store.getTenantBilling('salon-b');
  assert.equal(newTenantBilling?.cancelAtPeriodEnd, false);
  assert.equal(newTenantBilling?.cancelAt, null);
});

test('Issue #189 R1-3: invoice.payment_failed and invoice.paid preserve terminal canceled status (and clear cancel_at) when fetched Subscription is canceled', async () => {
  const cancelAtSec = 1800245598;
  const cancelAtDate = new Date(cancelAtSec * 1000);
  const staffHeaders = {
    Authorization: 'Bearer staff-token',
    'Content-Type': 'application/json',
  };

  for (const eventType of ['invoice.payment_failed', 'invoice.paid']) {
    const store = createInMemoryFirestoreAdapter(() => BASE_NOW);
    const mockStripe = createMockStripeClient();
    const subId = `sub_r1_3_${eventType.replace(/\./g, '_')}`;

    // Existing active contract with planTypeResolved: false and scheduled cancellation
    await store.syncStripeBillingAtomically({
      mode: 'subscription_sync',
      stripeCustomerId: 'cus_r1_3_01',
      stripeSubscriptionId: subId,
      metadataTenantId: 'salon-a',
      planType: 'monthly',
      planTypeResolved: false,
      status: 'active',
      cancelAtPeriodEnd: true,
      cancelAt: cancelAtDate,
      subscriptionCreatedAt: BASE_NOW_SEC,
      stripeEventCreated: BASE_NOW_SEC + 10,
    });
    const before = await store.getTenantBilling('salon-a');
    assert.equal(before?.status, 'active');
    assert.equal(before?.planTypeResolved, false);
    assert.equal(before?.cancelAtPeriodEnd, true);

    // Authoritative Stripe GET returns terminal canceled with residual cancel_at
    mockStripe.subscriptions.set(subId, {
      id: subId,
      customerId: 'cus_r1_3_01',
      status: 'canceled',
      priceId: TEST_PRICE_MONTHLY,
      trialEnd: null,
      currentPeriodEnd: cancelAtDate,
      cancelAtPeriodEnd: true,
      cancelAt: cancelAtDate,
      createdAtSeconds: BASE_NOW_SEC,
      metadataTenantId: 'salon-a',
      metadataPlanType: 'monthly',
    });

    const app = createPublicApp({
      getStore: () => store,
      stripeClient: mockStripe,
      enqueueRefill: async () => {},
      enqueueAutoClose: async () => {},
      verifyToken: createTestVerifyToken(),
      now: () => BASE_NOW,
      env: baseEnv(),
      logInfo: () => {},
      logError: () => {},
    });

    const raw = JSON.stringify({
      id: `evt_r1_3_${eventType.replace(/\./g, '_')}_01`,
      type: eventType,
      created: BASE_NOW_SEC + 20,
      data: {
        object: {
          id: `in_r1_3_${eventType.replace(/\./g, '_')}`,
          customer: 'cus_r1_3_01',
          subscription: subId,
          amount_paid: eventType === 'invoice.paid' ? 2980 : 0,
          subscription_details: { metadata: { tenantId: 'salon-a' } },
        },
      },
    });
    const sig = signStripeWebhookPayload(raw, TEST_WEBHOOK_SECRET, BASE_NOW_SEC);
    const res = await app.request('https://akiume.sagaraka.jp/webhook/stripe', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Stripe-Signature': sig },
      body: raw,
    });
    assert.equal(res.status, 200, `${eventType} must return HTTP 200`);

    const after = await store.getTenantBilling('salon-a');
    assert.equal(after?.status, 'canceled', `${eventType}: fetched canceled subscription must persist status=canceled`);
    assert.equal(after?.cancelAtPeriodEnd, false, `${eventType}: canceled must clear cancelAtPeriodEnd`);
    assert.equal(after?.cancelAt, null, `${eventType}: canceled must clear cancelAt`);

    const apiJson = await (
      await app.request('https://akiume.sagaraka.jp/api/liff/salon-a/admin/billing', { headers: staffHeaders })
    ).json();
    assert.equal(apiJson.status, 'canceled');
    assert.equal(apiJson.cancelAtPeriodEnd, false);
    assert.equal(apiJson.cancelAt, null);
    assert.equal(apiJson.canPostSlots, false);

    const slotRes = await app.request('https://akiume.sagaraka.jp/api/liff/salon-a/admin/slots', {
      method: 'POST',
      headers: staffHeaders,
      body: JSON.stringify({ date: '2026-12-20', time: '14:00', durationMinutes: 60 }),
    });
    assert.equal(slotRes.status, 402);
    assert.equal((await slotRes.json()).status, 'canceled');
  }
});

test('Issue #189 R1-4: unixSecondsToDate rejects UNIX seconds exceeding Firestore Timestamp max (253402300800) and accepts exact max (253402300799)', async () => {
  const store = createInMemoryFirestoreAdapter(() => BASE_NOW);
  const app = createPublicApp({
    getStore: () => store,
    verifyToken: createTestVerifyToken(),
    now: () => BASE_NOW,
    env: baseEnv(),
    logInfo: () => {},
    logError: () => {},
  });

  const sendSigned = async (eventObj) => {
    const raw = JSON.stringify(eventObj);
    const sig = signStripeWebhookPayload(raw, TEST_WEBHOOK_SECRET, BASE_NOW_SEC);
    return app.request('https://akiume.sagaraka.jp/webhook/stripe', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Stripe-Signature': sig },
      body: raw,
    });
  };

  // 1) Over Firestore Timestamp max (253402300800) -> treated as null
  const overMaxRes = await sendSigned({
    id: 'evt_r1_4_over_max_01',
    type: 'customer.subscription.updated',
    created: BASE_NOW_SEC + 10,
    data: {
      object: {
        id: 'sub_r1_4_bounds_01',
        customer: 'cus_r1_4_bounds_01',
        status: 'active',
        created: BASE_NOW_SEC,
        trial_end: 253402300800,
        current_period_end: 253402300800,
        cancel_at_period_end: false,
        cancel_at: 253402300800,
        items: { data: [{ price: { id: TEST_PRICE_MONTHLY } }] },
        metadata: { tenantId: 'salon-a', planType: 'monthly' },
      },
    },
  });
  assert.equal(overMaxRes.status, 200);
  const overMaxBilling = await store.getTenantBilling('salon-a');
  assert.equal(overMaxBilling?.cancelAtPeriodEnd, false);
  assert.equal(overMaxBilling?.cancelAt, null);
  assert.equal(overMaxBilling?.trialEnd, null);
  assert.equal(overMaxBilling?.currentPeriodEnd, null);

  // 2) Exact Firestore Timestamp max (253402300799 = 9999-12-31T23:59:59.000Z) -> accepted as valid Date
  const exactMaxRes = await sendSigned({
    id: 'evt_r1_4_exact_max_02',
    type: 'customer.subscription.updated',
    created: BASE_NOW_SEC + 20,
    data: {
      object: {
        id: 'sub_r1_4_bounds_01',
        customer: 'cus_r1_4_bounds_01',
        status: 'active',
        created: BASE_NOW_SEC,
        cancel_at_period_end: false,
        cancel_at: 253402300799,
        items: { data: [{ price: { id: TEST_PRICE_MONTHLY } }] },
        metadata: { tenantId: 'salon-a', planType: 'monthly' },
      },
    },
  });
  assert.equal(exactMaxRes.status, 200);
  const exactMaxBilling = await store.getTenantBilling('salon-a');
  assert.equal(exactMaxBilling?.cancelAtPeriodEnd, true);
  assert.equal(exactMaxBilling?.cancelAt?.toISOString(), '9999-12-31T23:59:59.000Z');
});

test('Issue #189 R2-1: older invoice.payment_failed and invoice.paid with live Stripe GET returning canceled transition same-sub tenant+signup to terminal canceled without rolling back lastStripeEventCreated, while preserving guards for non-authoritative and different-sub events', async () => {
  const cancelAtSec = 1800245598;
  const cancelAtDate = new Date(cancelAtSec * 1000);
  const t20 = BASE_NOW_SEC + 20;
  const t30 = BASE_NOW_SEC + 30;
  const staffHeaders = {
    Authorization: 'Bearer staff-token',
    'Content-Type': 'application/json',
  };

  for (const eventType of ['invoice.payment_failed', 'invoice.paid']) {
    const store = createInMemoryFirestoreAdapter(() => BASE_NOW);
    const mockStripe = createMockStripeClient();
    const subId = `sub_r2_1_${eventType.replace(/\./g, '_')}`;
    const sessionId = `cs_test_r2_1_${eventType === 'invoice.paid' ? 'paid0001' : 'fail0001'}`;

    // Both signup and tenant are active with cancelAt scheduled at T+30
    await store.syncStripeBillingAtomically({
      mode: 'checkout_completed',
      checkoutSessionId: sessionId,
      stripeCustomerId: 'cus_r2_1_01',
      stripeSubscriptionId: subId,
      metadataTenantId: 'salon-a',
      planType: 'monthly',
      planTypeResolved: eventType === 'invoice.payment_failed' ? false : true,
      status: 'active',
      cancelAtPeriodEnd: true,
      cancelAt: cancelAtDate,
      subscriptionCreatedAt: BASE_NOW_SEC,
      stripeEventCreated: t30,
    });
    assert.equal((await store.getTenantBilling('salon-a'))?.lastStripeEventCreated, t30);
    assert.equal((await store.getBillingSignup(sessionId))?.lastStripeEventCreated, t30);

    // Live Stripe GET returns terminal canceled with residual cancel_at
    mockStripe.subscriptions.set(subId, {
      id: subId,
      customerId: 'cus_r2_1_01',
      status: 'canceled',
      priceId: TEST_PRICE_MONTHLY,
      trialEnd: null,
      currentPeriodEnd: cancelAtDate,
      cancelAtPeriodEnd: true,
      cancelAt: cancelAtDate,
      createdAtSeconds: BASE_NOW_SEC,
      metadataTenantId: 'salon-a',
      metadataPlanType: 'monthly',
    });

    const app = createPublicApp({
      getStore: () => store,
      stripeClient: mockStripe,
      enqueueRefill: async () => {},
      enqueueAutoClose: async () => {},
      verifyToken: createTestVerifyToken(),
      now: () => BASE_NOW,
      env: baseEnv(),
      logInfo: () => {},
      logError: () => {},
    });

    // Delayed invoice.* webhook with event.created = T+20 (< T+30)
    const raw = JSON.stringify({
      id: `evt_r2_1_${eventType.replace(/\./g, '_')}_t20`,
      type: eventType,
      created: t20,
      data: {
        object: {
          id: `in_r2_1_${eventType.replace(/\./g, '_')}_t20`,
          customer: 'cus_r2_1_01',
          subscription: subId,
          amount_paid: eventType === 'invoice.paid' ? 2980 : 0,
          subscription_details: { metadata: { tenantId: 'salon-a' } },
        },
      },
    });
    const sig = signStripeWebhookPayload(raw, TEST_WEBHOOK_SECRET, BASE_NOW_SEC);
    const res = await app.request('https://akiume.sagaraka.jp/webhook/stripe', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Stripe-Signature': sig },
      body: raw,
    });
    assert.equal(res.status, 200);

    const tenantAfter = await store.getTenantBilling('salon-a');
    assert.equal(tenantAfter?.status, 'canceled', `${eventType}: tenant must transition to canceled`);
    assert.equal(tenantAfter?.cancelAtPeriodEnd, false);
    assert.equal(tenantAfter?.cancelAt, null);
    assert.equal(tenantAfter?.lastStripeEventCreated, t30, `${eventType}: tenant lastStripeEventCreated must NOT roll back`);

    const signupAfter = await store.getBillingSignup(sessionId);
    assert.equal(signupAfter?.status, 'canceled', `${eventType}: signup must transition to canceled`);
    assert.equal(signupAfter?.cancelAtPeriodEnd, false);
    assert.equal(signupAfter?.cancelAt, null);
    assert.equal(signupAfter?.lastStripeEventCreated, t30, `${eventType}: signup lastStripeEventCreated must NOT roll back`);

    const apiJson = await (
      await app.request('https://akiume.sagaraka.jp/api/liff/salon-a/admin/billing', { headers: staffHeaders })
    ).json();
    assert.equal(apiJson.status, 'canceled');
    assert.equal(apiJson.cancelAtPeriodEnd, false);
    assert.equal(apiJson.cancelAt, null);
    assert.equal(apiJson.canPostSlots, false);

    const slotRes = await app.request('https://akiume.sagaraka.jp/api/liff/salon-a/admin/slots', {
      method: 'POST',
      headers: staffHeaders,
      body: JSON.stringify({ date: '2026-12-20', time: '14:00', durationMinutes: 60 }),
    });
    assert.equal(slotRes.status, 402);
  }

  // Negative controls: older non-authoritative event & older different subscription MUST remain rejected
  const controlStore = createInMemoryFirestoreAdapter(() => BASE_NOW);
  const controlStripe = createMockStripeClient();
  await controlStore.syncStripeBillingAtomically({
    mode: 'checkout_completed',
    checkoutSessionId: 'cs_test_r2_1_ctrl_001',
    stripeCustomerId: 'cus_r2_1_ctrl',
    stripeSubscriptionId: 'sub_r2_1_curr',
    metadataTenantId: 'salon-a',
    planType: 'monthly',
    planTypeResolved: true,
    status: 'active',
    cancelAtPeriodEnd: true,
    cancelAt: cancelAtDate,
    subscriptionCreatedAt: BASE_NOW_SEC + 10,
    stripeEventCreated: t30,
  });

  // Live Stripe GET for OLD different sub_r2_1_old returns canceled
  controlStripe.subscriptions.set('sub_r2_1_old', {
    id: 'sub_r2_1_old',
    customerId: 'cus_r2_1_ctrl',
    status: 'canceled',
    priceId: TEST_PRICE_MONTHLY,
    trialEnd: null,
    currentPeriodEnd: null,
    cancelAtPeriodEnd: false,
    cancelAt: null,
    createdAtSeconds: BASE_NOW_SEC,
    metadataTenantId: 'salon-a',
    metadataPlanType: 'monthly',
  });

  const controlApp = createPublicApp({
    getStore: () => controlStore,
    stripeClient: controlStripe,
    enqueueRefill: async () => {},
    enqueueAutoClose: async () => {},
    verifyToken: createTestVerifyToken(),
    now: () => BASE_NOW,
    env: baseEnv(),
    logInfo: () => {},
    logError: () => {},
  });

  const sendCtrl = async (eventObj) => {
    const raw = JSON.stringify(eventObj);
    const sig = signStripeWebhookPayload(raw, TEST_WEBHOOK_SECRET, BASE_NOW_SEC);
    return controlApp.request('https://akiume.sagaraka.jp/webhook/stripe', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Stripe-Signature': sig },
      body: raw,
    });
  };

  // Control 1a: older non-terminal customer.subscription.updated (T+20 < T+30, past_due) on same sub -> rejected
  await sendCtrl({
    id: 'evt_r2_1_ctrl_older_nonterminal',
    type: 'customer.subscription.updated',
    created: t20,
    data: {
      object: {
        id: 'sub_r2_1_curr',
        customer: 'cus_r2_1_ctrl',
        status: 'past_due',
        created: BASE_NOW_SEC + 10,
        cancel_at_period_end: false,
        cancel_at: null,
        items: { data: [{ price: { id: TEST_PRICE_MONTHLY } }] },
        metadata: { tenantId: 'salon-a', planType: 'monthly' },
      },
    },
  });
  assert.equal((await controlStore.getTenantBilling('salon-a'))?.status, 'active');
  assert.equal((await controlStore.getTenantBilling('salon-a'))?.cancelAtPeriodEnd, true);

  // Control 1b: direct adapter call without authoritativeCanceledConfirmed (T+20 < T+30, canceled) on same sub -> rejected
  const nonAuthRes = await controlStore.syncStripeBillingAtomically({
    mode: 'subscription_sync',
    stripeCustomerId: 'cus_r2_1_ctrl',
    stripeSubscriptionId: 'sub_r2_1_curr',
    metadataTenantId: 'salon-a',
    planType: 'monthly',
    planTypeResolved: true,
    status: 'canceled',
    cancelAtPeriodEnd: false,
    cancelAt: null,
    subscriptionCreatedAt: BASE_NOW_SEC + 10,
    stripeEventCreated: t20,
  });
  assert.equal(nonAuthRes.status, 'synced');
  assert.equal(nonAuthRes.applied, false);
  assert.equal((await controlStore.getTenantBilling('salon-a'))?.status, 'active');
  assert.equal((await controlStore.getTenantBilling('salon-a'))?.cancelAtPeriodEnd, true);

  // Control 1c: older customer.subscription.deleted for DIFFERENT subscription (sub_r2_1_old) -> rejected
  await sendCtrl({
    id: 'evt_r2_1_ctrl_diff_sub_deleted',
    type: 'customer.subscription.deleted',
    created: t20,
    data: {
      object: {
        id: 'sub_r2_1_old',
        customer: 'cus_r2_1_ctrl',
        status: 'canceled',
        created: BASE_NOW_SEC,
        cancel_at_period_end: false,
        cancel_at: null,
        items: { data: [{ price: { id: TEST_PRICE_MONTHLY } }] },
        metadata: { tenantId: 'salon-a', planType: 'monthly' },
      },
    },
  });
  assert.equal((await controlStore.getTenantBilling('salon-a'))?.stripeSubscriptionId, 'sub_r2_1_curr');
  assert.equal((await controlStore.getTenantBilling('salon-a'))?.status, 'active');
  assert.equal((await controlStore.getTenantBilling('salon-a'))?.cancelAtPeriodEnd, true);

  // Control 2: older invoice.paid for DIFFERENT subscription (sub_r2_1_old) whose live GET is canceled -> rejected
  await sendCtrl({
    id: 'evt_r2_1_ctrl_diff_sub_paid',
    type: 'invoice.paid',
    created: t20,
    data: {
      object: {
        id: 'in_r2_1_ctrl_diff_sub',
        customer: 'cus_r2_1_ctrl',
        subscription: 'sub_r2_1_old',
        amount_paid: 2980,
        subscription_details: { metadata: { tenantId: 'salon-a' } },
      },
    },
  });
  const ctrlAfter = await controlStore.getTenantBilling('salon-a');
  assert.equal(ctrlAfter?.stripeSubscriptionId, 'sub_r2_1_curr');
  assert.equal(ctrlAfter?.status, 'active');
  assert.equal(ctrlAfter?.cancelAtPeriodEnd, true);
  assert.equal(ctrlAfter?.lastStripeEventCreated, t30);
});

test('Issue #189 R2-2: checkout.session.completed without subscription snapshot preserves existing currentPeriodEnd and trialEnd on same contract, while snapshot with explicit null clears them', async () => {
  const store = createInMemoryFirestoreAdapter(() => BASE_NOW);
  const existingTrialEnd = new Date('2027-01-20T00:00:00.000Z');
  const existingPeriodEnd = new Date('2027-02-20T00:00:00.000Z');

  // Seed same-contract tenant + signup with legacy cancelAtPeriodEnd: true, cancelAt: null, valid trialEnd & currentPeriodEnd
  await store.syncStripeBillingAtomically({
    mode: 'checkout_completed',
    checkoutSessionId: 'cs_test_r2_2_same_001',
    stripeCustomerId: 'cus_r2_2_01',
    stripeSubscriptionId: 'sub_r2_2_01',
    metadataTenantId: 'salon-a',
    planType: 'monthly',
    planTypeResolved: true,
    status: 'trialing',
    trialEnd: existingTrialEnd,
    currentPeriodEnd: existingPeriodEnd,
    cancelAtPeriodEnd: true,
    cancelAt: null,
    subscriptionCreatedAt: BASE_NOW_SEC,
    stripeEventCreated: BASE_NOW_SEC + 10,
  });

  const appNoClient = createPublicApp({
    getStore: () => store,
    verifyToken: createTestVerifyToken(),
    now: () => BASE_NOW,
    env: baseEnv({ STRIPE_SECRET_KEY: '' }),
    logInfo: () => {},
    logError: () => {},
  });

  const sendSigned = async (targetApp, eventObj) => {
    const raw = JSON.stringify(eventObj);
    const sig = signStripeWebhookPayload(raw, TEST_WEBHOOK_SECRET, BASE_NOW_SEC);
    return targetApp.request('https://akiume.sagaraka.jp/webhook/stripe', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Stripe-Signature': sig },
      body: raw,
    });
  };

  // 1) Newer checkout.session.completed with NO stripeClient and string subscription ID -> MUST preserve cancelAtPeriodEnd, trialEnd, currentPeriodEnd
  const resNoClient = await sendSigned(appNoClient, {
    id: 'evt_r2_2_checkout_noclient',
    type: 'checkout.session.completed',
    created: BASE_NOW_SEC + 20,
    data: {
      object: {
        id: 'cs_test_r2_2_same_001',
        mode: 'subscription',
        customer: 'cus_r2_2_01',
        subscription: 'sub_r2_2_01',
        payment_status: 'no_payment_required',
        metadata: { tenantId: 'salon-a', planType: 'monthly' },
      },
    },
  });
  assert.equal(resNoClient.status, 200);

  const tenantPreserved = await store.getTenantBilling('salon-a');
  assert.equal(tenantPreserved?.cancelAtPeriodEnd, true);
  assert.equal(tenantPreserved?.cancelAt, null);
  assert.equal(tenantPreserved?.trialEnd?.toISOString(), existingTrialEnd.toISOString());
  assert.equal(tenantPreserved?.currentPeriodEnd?.toISOString(), existingPeriodEnd.toISOString());

  const signupPreserved = await store.getBillingSignup('cs_test_r2_2_same_001');
  assert.equal(signupPreserved?.cancelAtPeriodEnd, true);
  assert.equal(signupPreserved?.cancelAt, null);
  assert.equal(signupPreserved?.trialEnd?.toISOString(), existingTrialEnd.toISOString());
  assert.equal(signupPreserved?.currentPeriodEnd?.toISOString(), existingPeriodEnd.toISOString());

  // 2) Control: checkout.session.completed WITH expanded subscription snapshot carrying explicit null trial_end/current_period_end clears them
  const resWithSnapshotNulls = await sendSigned(appNoClient, {
    id: 'evt_r2_2_checkout_snapshot_nulls',
    type: 'checkout.session.completed',
    created: BASE_NOW_SEC + 30,
    data: {
      object: {
        id: 'cs_test_r2_2_same_001',
        mode: 'subscription',
        customer: 'cus_r2_2_01',
        subscription: {
          id: 'sub_r2_2_01',
          customer: 'cus_r2_2_01',
          status: 'active',
          created: BASE_NOW_SEC,
          trial_end: null,
          current_period_end: null,
          cancel_at_period_end: false,
          cancel_at: null,
          items: { data: [{ price: { id: TEST_PRICE_MONTHLY } }] },
          metadata: { tenantId: 'salon-a', planType: 'monthly' },
        },
        payment_status: 'paid',
        metadata: { tenantId: 'salon-a', planType: 'monthly' },
      },
    },
  });
  assert.equal(resWithSnapshotNulls.status, 200);

  const tenantCleared = await store.getTenantBilling('salon-a');
  assert.equal(tenantCleared?.cancelAtPeriodEnd, false);
  assert.equal(tenantCleared?.cancelAt, null);
  assert.equal(tenantCleared?.trialEnd, null);
  assert.equal(tenantCleared?.currentPeriodEnd, null);

  const signupCleared = await store.getBillingSignup('cs_test_r2_2_same_001');
  assert.equal(signupCleared?.cancelAtPeriodEnd, false);
  assert.equal(signupCleared?.cancelAt, null);
  assert.equal(signupCleared?.trialEnd, null);
  assert.equal(signupCleared?.currentPeriodEnd, null);

  // 3) Brand-new contract without stripeClient initializes trialEnd/currentPeriodEnd/cancelAt to null and cancelAtPeriodEnd to false
  const resNew = await sendSigned(appNoClient, {
    id: 'evt_r2_2_checkout_brandnew',
    type: 'checkout.session.completed',
    created: BASE_NOW_SEC + 40,
    data: {
      object: {
        id: 'cs_test_r2_2_new_002',
        mode: 'subscription',
        customer: 'cus_r2_2_02',
        subscription: 'sub_r2_2_02',
        payment_status: 'paid',
        metadata: { tenantId: 'salon-b', planType: 'yearly' },
      },
    },
  });
  assert.equal(resNew.status, 200);
  const newBilling = await store.getTenantBilling('salon-b');
  assert.equal(newBilling?.trialEnd, null);
  assert.equal(newBilling?.currentPeriodEnd, null);
  assert.equal(newBilling?.cancelAtPeriodEnd, false);
  assert.equal(newBilling?.cancelAt, null);
});

test('Issue #189 R3-1: same_second_conflict live GET returning canceled applies terminal canceled even when a newer T+30 active update commits while GET is in flight (and checkout live GET does likewise)', async () => {
  const store = createInMemoryFirestoreAdapter(() => BASE_NOW);
  const cancelAtSec = 1800245598;
  const cancelAtDate = new Date(cancelAtSec * 1000);
  const t20 = BASE_NOW_SEC + 20;
  const t30 = BASE_NOW_SEC + 30;
  const staffHeaders = {
    Authorization: 'Bearer staff-token',
    'Content-Type': 'application/json',
  };

  // 1) Seed plan-resolved active contract with scheduled cancelAt at T+20
  await store.syncStripeBillingAtomically({
    mode: 'checkout_completed',
    checkoutSessionId: 'cs_test_r3_1_conflict_01',
    stripeCustomerId: 'cus_r3_1_01',
    stripeSubscriptionId: 'sub_r3_1_01',
    metadataTenantId: 'salon-a',
    planType: 'monthly',
    planTypeResolved: true,
    status: 'active',
    cancelAtPeriodEnd: true,
    cancelAt: cancelAtDate,
    subscriptionCreatedAt: BASE_NOW_SEC,
    stripeEventCreated: t20,
  });

  let releaseGetSub;
  const getSubStarted = new Promise((resolve) => {
    releaseGetSub = resolve;
  });
  let finishGetSub;
  const getSubGate = new Promise((resolve) => {
    finishGetSub = resolve;
  });

  const baseMockStripe = createMockStripeClient();
  let getSubCalls = 0;
  const controlledStripe = {
    ...baseMockStripe,
    async getSubscription(subId) {
      getSubCalls += 1;
      releaseGetSub();
      await getSubGate;
      return {
        id: subId,
        customerId: 'cus_r3_1_01',
        status: 'canceled',
        priceId: TEST_PRICE_MONTHLY,
        trialEnd: null,
        currentPeriodEnd: cancelAtDate,
        cancelAtPeriodEnd: true,
        cancelAt: cancelAtDate,
        createdAtSeconds: BASE_NOW_SEC,
        metadataTenantId: 'salon-a',
        metadataPlanType: 'monthly',
      };
    },
  };

  const app = createPublicApp({
    getStore: () => store,
    stripeClient: controlledStripe,
    enqueueRefill: async () => {},
    enqueueAutoClose: async () => {},
    verifyToken: createTestVerifyToken(),
    now: () => BASE_NOW,
    env: baseEnv(),
    logInfo: () => {},
    logError: () => {},
  });

  const sendSigned = async (eventObj) => {
    const raw = JSON.stringify(eventObj);
    const sig = signStripeWebhookPayload(raw, TEST_WEBHOOK_SECRET, BASE_NOW_SEC);
    return app.request('https://akiume.sagaraka.jp/webhook/stripe', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Stripe-Signature': sig },
      body: raw,
    });
  };

  // 2) Same-second (T+20) invoice.payment_failed hits same_second_conflict (status past_due != active) and launches live GET
  const paymentFailedPromise = sendSigned({
    id: 'evt_r3_1_payment_failed_t20',
    type: 'invoice.payment_failed',
    created: t20,
    data: {
      object: {
        id: 'in_r3_1_fail_t20',
        customer: 'cus_r3_1_01',
        subscription: 'sub_r3_1_01',
        subscription_details: { metadata: { tenantId: 'salon-a', planType: 'monthly' } },
      },
    },
  });

  await getSubStarted;
  assert.equal(getSubCalls, 1, 'same_second_conflict must launch live getSubscription');

  // 3) While live GET is in flight, a newer T+30 active update commits
  const newerActiveRes = await sendSigned({
    id: 'evt_r3_1_sub_updated_t30',
    type: 'customer.subscription.updated',
    created: t30,
    data: {
      object: {
        id: 'sub_r3_1_01',
        customer: 'cus_r3_1_01',
        status: 'active',
        created: BASE_NOW_SEC,
        cancel_at_period_end: false,
        cancel_at: cancelAtSec,
        items: { data: [{ price: { id: TEST_PRICE_MONTHLY } }] },
        metadata: { tenantId: 'salon-a', planType: 'monthly' },
      },
    },
  });
  assert.equal(newerActiveRes.status, 200);
  assert.equal((await store.getTenantBilling('salon-a'))?.lastStripeEventCreated, t30);
  assert.equal((await store.getTenantBilling('salon-a'))?.status, 'active');

  // 4) Now let the in-flight live GET return terminal canceled with residual cancel_at
  finishGetSub();
  const paymentFailedRes = await paymentFailedPromise;
  assert.equal(paymentFailedRes.status, 200);

  const tenantAfter = await store.getTenantBilling('salon-a');
  assert.equal(tenantAfter?.status, 'canceled');
  assert.equal(tenantAfter?.cancelAtPeriodEnd, false);
  assert.equal(tenantAfter?.cancelAt, null);
  assert.equal(tenantAfter?.lastStripeEventCreated, t30, 'lastStripeEventCreated must NOT roll back from T+30');

  const signupAfter = await store.getBillingSignup('cs_test_r3_1_conflict_01');
  assert.equal(signupAfter?.status, 'canceled');
  assert.equal(signupAfter?.cancelAtPeriodEnd, false);
  assert.equal(signupAfter?.cancelAt, null);
  assert.equal(signupAfter?.lastStripeEventCreated, t30, 'signup lastStripeEventCreated must NOT roll back from T+30');

  const apiJson = await (
    await app.request('https://akiume.sagaraka.jp/api/liff/salon-a/admin/billing', { headers: staffHeaders })
  ).json();
  assert.equal(apiJson.status, 'canceled');
  assert.equal(apiJson.cancelAtPeriodEnd, false);
  assert.equal(apiJson.cancelAt, null);
  assert.equal(apiJson.canPostSlots, false);

  const slotRes = await app.request('https://akiume.sagaraka.jp/api/liff/salon-a/admin/slots', {
    method: 'POST',
    headers: staffHeaders,
    body: JSON.stringify({ date: '2026-12-20', time: '14:00', durationMinutes: 60 }),
  });
  assert.equal(slotRes.status, 402);
  assert.equal((await slotRes.json()).status, 'canceled');

  // 5) Also verify checkout.session.completed live GET returning canceled applies monotonically over newer T+30 active
  const checkoutStore = createInMemoryFirestoreAdapter(() => BASE_NOW);
  await checkoutStore.syncStripeBillingAtomically({
    mode: 'subscription_sync',
    stripeCustomerId: 'cus_r3_1_02',
    stripeSubscriptionId: 'sub_r3_1_02',
    metadataTenantId: 'salon-a',
    planType: 'monthly',
    planTypeResolved: true,
    status: 'active',
    cancelAtPeriodEnd: true,
    cancelAt: cancelAtDate,
    subscriptionCreatedAt: BASE_NOW_SEC,
    stripeEventCreated: t30,
  });
  const checkoutMockStripe = createMockStripeClient();
  checkoutMockStripe.subscriptions.set('sub_r3_1_02', {
    id: 'sub_r3_1_02',
    customerId: 'cus_r3_1_02',
    status: 'canceled',
    priceId: TEST_PRICE_MONTHLY,
    trialEnd: null,
    currentPeriodEnd: cancelAtDate,
    cancelAtPeriodEnd: true,
    cancelAt: cancelAtDate,
    createdAtSeconds: BASE_NOW_SEC,
    metadataTenantId: 'salon-a',
    metadataPlanType: 'monthly',
  });
  const checkoutApp = createPublicApp({
    getStore: () => checkoutStore,
    stripeClient: checkoutMockStripe,
    verifyToken: createTestVerifyToken(),
    now: () => BASE_NOW,
    env: baseEnv(),
    logInfo: () => {},
    logError: () => {},
  });
  const checkoutRaw = JSON.stringify({
    id: 'evt_r3_1_checkout_live_canceled',
    type: 'checkout.session.completed',
    created: t20,
    data: {
      object: {
        id: 'cs_test_r3_1_live_cancel2',
        mode: 'subscription',
        customer: 'cus_r3_1_02',
        subscription: 'sub_r3_1_02',
        payment_status: 'paid',
        metadata: { tenantId: 'salon-a', planType: 'monthly' },
      },
    },
  });
  const checkoutSig = signStripeWebhookPayload(checkoutRaw, TEST_WEBHOOK_SECRET, BASE_NOW_SEC);
  const checkoutRes = await checkoutApp.request('https://akiume.sagaraka.jp/webhook/stripe', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Stripe-Signature': checkoutSig },
    body: checkoutRaw,
  });
  assert.equal(checkoutRes.status, 200);
  const checkoutTenant = await checkoutStore.getTenantBilling('salon-a');
  assert.equal(checkoutTenant?.status, 'canceled');
  assert.equal(checkoutTenant?.cancelAtPeriodEnd, false);
  assert.equal(checkoutTenant?.cancelAt, null);
  assert.equal(checkoutTenant?.lastStripeEventCreated, t30);
});

test('Issue #189 R4-1: needs_subscription_created_at live GET returning canceled preserves newer yearly planType and currentPeriodEnd (both Stripe GET layer and Firestore adapter layer)', async () => {
  const store = createInMemoryFirestoreAdapter(() => BASE_NOW);
  const t20 = BASE_NOW_SEC + 20;
  const t30 = BASE_NOW_SEC + 30;
  const oldPeriodEndIso = '2027-01-10T01:00:00.000Z';
  const oldPeriodEndSec = Math.floor(Date.parse(oldPeriodEndIso) / 1000);
  const newPeriodEndIso = '2027-01-20T01:00:00.000Z';
  const newPeriodEndSec = Math.floor(Date.parse(newPeriodEndIso) / 1000);
  const newPeriodEndDate = new Date(newPeriodEndIso);
  const staffHeaders = {
    Authorization: 'Bearer staff-token',
    'Content-Type': 'application/json',
  };

  // 1) Existing canceled contract A on salon-a, plus unlinked signup B without subscriptionCreatedAt
  await store.upsertTenantBilling('salon-a', {
    stripeCustomerId: 'cus_r4_1_a',
    stripeSubscriptionId: 'sub_r4_1_a',
    checkoutSessionId: 'cs_test_r4_1_old_a01',
    planType: 'monthly',
    status: 'canceled',
    cancelAtPeriodEnd: false,
    cancelAt: null,
    subscriptionCreatedAt: BASE_NOW_SEC,
    stripeEventCreated: BASE_NOW_SEC + 5,
  });
  await store.upsertBillingSignup('cs_test_r4_1_new_b01', {
    stripeCustomerId: 'cus_r4_1_b',
    stripeSubscriptionId: 'sub_r4_1_b',
    planType: 'monthly',
    status: 'trialing',
    cancelAtPeriodEnd: false,
    cancelAt: null,
    linkedTenantId: null,
    stripeEventCreated: BASE_NOW_SEC + 10,
  });

  let notifyGetStarted;
  const getStarted = new Promise((resolve) => {
    notifyGetStarted = resolve;
  });
  let releaseGet;
  const getGate = new Promise((resolve) => {
    releaseGet = resolve;
  });

  const baseMock = createMockStripeClient();
  let getCalls = 0;
  const controlledStripe = {
    ...baseMock,
    async getSubscription(subId) {
      getCalls += 1;
      notifyGetStarted();
      await getGate;
      return {
        id: subId,
        customerId: 'cus_r4_1_b',
        status: 'canceled',
        priceId: TEST_PRICE_YEARLY,
        trialEnd: null,
        currentPeriodEnd: newPeriodEndDate,
        cancelAtPeriodEnd: true,
        cancelAt: newPeriodEndDate,
        createdAtSeconds: BASE_NOW_SEC + 10,
        metadataTenantId: 'salon-a',
        metadataPlanType: 'yearly',
      };
    },
  };

  const app = createPublicApp({
    getStore: () => store,
    stripeClient: controlledStripe,
    enqueueRefill: async () => {},
    enqueueAutoClose: async () => {},
    verifyToken: createTestVerifyToken(),
    now: () => BASE_NOW,
    env: baseEnv(),
    logInfo: () => {},
    logError: () => {},
  });

  const sendSigned = async (eventObj) => {
    const raw = JSON.stringify(eventObj);
    const sig = signStripeWebhookPayload(raw, TEST_WEBHOOK_SECRET, BASE_NOW_SEC);
    return app.request('https://akiume.sagaraka.jp/webhook/stripe', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Stripe-Signature': sig },
      body: raw,
    });
  };

  // 2) T+20 customer.subscription.updated for B (missing created, monthly, 2027-01-10) -> triggers needs_subscription_created_at GET
  const staleUpdatePromise = sendSigned({
    id: 'evt_r4_1_sub_b_t20_nocreated',
    type: 'customer.subscription.updated',
    created: t20,
    data: {
      object: {
        id: 'sub_r4_1_b',
        customer: 'cus_r4_1_b',
        status: 'active',
        current_period_end: oldPeriodEndSec,
        cancel_at_period_end: false,
        cancel_at: oldPeriodEndSec,
        items: { data: [{ price: { id: TEST_PRICE_MONTHLY }, current_period_end: oldPeriodEndSec }] },
        metadata: { tenantId: 'salon-a', planType: 'monthly' },
      },
    },
  });

  await getStarted;
  assert.equal(getCalls, 1, 'needs_subscription_created_at must trigger live getSubscription');

  // 3) While GET is pending, T+30 update for B (with created, yearly, 2027-01-20) commits first
  const newerUpdateRes = await sendSigned({
    id: 'evt_r4_1_sub_b_t30_yearly',
    type: 'customer.subscription.updated',
    created: t30,
    data: {
      object: {
        id: 'sub_r4_1_b',
        customer: 'cus_r4_1_b',
        status: 'active',
        created: BASE_NOW_SEC + 10,
        current_period_end: newPeriodEndSec,
        cancel_at_period_end: false,
        cancel_at: newPeriodEndSec,
        items: { data: [{ price: { id: TEST_PRICE_YEARLY }, current_period_end: newPeriodEndSec }] },
        metadata: { tenantId: 'salon-a', planType: 'yearly' },
      },
    },
  });
  assert.equal(newerUpdateRes.status, 200);
  assert.equal((await store.getTenantBilling('salon-a'))?.planType, 'yearly');
  assert.equal((await store.getTenantBilling('salon-a'))?.currentPeriodEnd?.toISOString(), newPeriodEndIso);

  // 4) Release pending GET returning canceled + yearly + 2027-01-20
  releaseGet();
  const staleRes = await staleUpdatePromise;
  assert.equal(staleRes.status, 200);

  const tenantAfter = await store.getTenantBilling('salon-a');
  assert.equal(tenantAfter?.status, 'canceled');
  assert.equal(tenantAfter?.cancelAtPeriodEnd, false);
  assert.equal(tenantAfter?.cancelAt, null);
  assert.equal(tenantAfter?.planType, 'yearly');
  assert.equal(tenantAfter?.currentPeriodEnd?.toISOString(), newPeriodEndIso);
  assert.equal(tenantAfter?.lastStripeEventCreated, t30);

  const signupAfter = await store.getBillingSignup('cs_test_r4_1_new_b01');
  assert.equal(signupAfter?.status, 'canceled');
  assert.equal(signupAfter?.cancelAtPeriodEnd, false);
  assert.equal(signupAfter?.cancelAt, null);
  assert.equal(signupAfter?.planType, 'yearly');
  assert.equal(signupAfter?.currentPeriodEnd?.toISOString(), newPeriodEndIso);
  assert.equal(signupAfter?.lastStripeEventCreated, t30);

  const apiJson = await (
    await app.request('https://akiume.sagaraka.jp/api/liff/salon-a/admin/billing', { headers: staffHeaders })
  ).json();
  assert.equal(apiJson.status, 'canceled');
  assert.equal(apiJson.cancelAtPeriodEnd, false);
  assert.equal(apiJson.cancelAt, null);
  assert.equal(apiJson.planType, 'yearly');
  assert.equal(apiJson.currentPeriodEnd, newPeriodEndIso);
  assert.equal(apiJson.canPostSlots, false);

  const slotRes = await app.request('https://akiume.sagaraka.jp/api/liff/salon-a/admin/slots', {
    method: 'POST',
    headers: staffHeaders,
    body: JSON.stringify({ date: '2026-12-20', time: '14:00', durationMinutes: 60 }),
  });
  assert.equal(slotRes.status, 402);

  // 5) Direct adapter Layer-2 defense: even if an older authoritativeCanceledConfirmed call carries stale monthly/oldPeriodEnd,
  //    existing newer resolved planType (yearly), currentPeriodEnd, trialEnd, and lastStripeEventCreated MUST NOT roll back
  const layer2Store = createInMemoryFirestoreAdapter(() => BASE_NOW);
  const newerTrialEnd = new Date('2027-01-15T01:00:00.000Z');
  await layer2Store.syncStripeBillingAtomically({
    mode: 'checkout_completed',
    checkoutSessionId: 'cs_test_r4_1_layer2_1',
    stripeCustomerId: 'cus_r4_1_l2',
    stripeSubscriptionId: 'sub_r4_1_l2',
    metadataTenantId: 'salon-a',
    planType: 'yearly',
    planTypeResolved: true,
    status: 'active',
    trialEnd: newerTrialEnd,
    currentPeriodEnd: newPeriodEndDate,
    cancelAtPeriodEnd: true,
    cancelAt: newPeriodEndDate,
    subscriptionCreatedAt: BASE_NOW_SEC,
    stripeEventCreated: t30,
  });
  const l2Res = await layer2Store.syncStripeBillingAtomically({
    mode: 'subscription_sync',
    stripeCustomerId: 'cus_r4_1_l2',
    stripeSubscriptionId: 'sub_r4_1_l2',
    metadataTenantId: 'salon-a',
    planType: 'monthly',
    planTypeResolved: true,
    status: 'canceled',
    authoritativeCanceledConfirmed: true,
    trialEnd: new Date('2027-01-05T01:00:00.000Z'),
    currentPeriodEnd: new Date(oldPeriodEndIso),
    cancelAtPeriodEnd: false,
    cancelAt: null,
    subscriptionCreatedAt: BASE_NOW_SEC,
    stripeEventCreated: t20,
  });
  assert.equal(l2Res.status, 'synced');
  assert.equal(l2Res.applied, true);
  assert.equal(l2Res.billing?.status, 'canceled');
  assert.equal(l2Res.billing?.cancelAtPeriodEnd, false);
  assert.equal(l2Res.billing?.cancelAt, null);
  assert.equal(l2Res.billing?.planType, 'yearly');
  assert.equal(l2Res.billing?.currentPeriodEnd?.toISOString(), newPeriodEndIso);
  assert.equal(l2Res.billing?.trialEnd?.toISOString(), newerTrialEnd.toISOString());
  assert.equal(l2Res.billing?.lastStripeEventCreated, t30);
  assert.equal(l2Res.signup?.status, 'canceled');
  assert.equal(l2Res.signup?.cancelAtPeriodEnd, false);
  assert.equal(l2Res.signup?.cancelAt, null);
  assert.equal(l2Res.signup?.planType, 'yearly');
  assert.equal(l2Res.signup?.currentPeriodEnd?.toISOString(), newPeriodEndIso);
  assert.equal(l2Res.signup?.trialEnd?.toISOString(), newerTrialEnd.toISOString());
  assert.equal(l2Res.signup?.lastStripeEventCreated, t30);
});

test('Issue #189 R5-1: live GET plan resolution (empty items.data + metadata.planType=yearly) always takes precedence over older webhook/invoice monthly priceId', async () => {
  const store = createInMemoryFirestoreAdapter(() => BASE_NOW);

  // 1) Canceled contract A + unlinked signup B without subscriptionCreatedAt
  await store.upsertTenantBilling('salon-a', {
    stripeCustomerId: 'cus_r5_1_a',
    stripeSubscriptionId: 'sub_r5_1_a',
    checkoutSessionId: 'cs_test_r5_1_old_a01',
    planType: 'monthly',
    status: 'canceled',
    cancelAtPeriodEnd: false,
    cancelAt: null,
    subscriptionCreatedAt: BASE_NOW_SEC,
    stripeEventCreated: BASE_NOW_SEC + 5,
  });
  await store.upsertBillingSignup('cs_test_r5_1_new_b01', {
    stripeCustomerId: 'cus_r5_1_b',
    stripeSubscriptionId: 'sub_r5_1_b',
    planType: 'monthly',
    planTypeResolved: false,
    status: 'trialing',
    cancelAtPeriodEnd: false,
    cancelAt: null,
    linkedTenantId: null,
    stripeEventCreated: BASE_NOW_SEC + 10,
  });

  // Live GET returns empty items.data (priceId: null) + metadata.planType: 'yearly'
  const fetchClient = createFetchStripeBillingClient({
    secretKey: TEST_SECRET_KEY,
    fetch: async () => new Response(
      JSON.stringify({
        id: 'sub_r5_1_b',
        customer: 'cus_r5_1_b',
        status: 'active',
        created: BASE_NOW_SEC + 20,
        cancel_at_period_end: false,
        cancel_at: null,
        items: { data: [] },
        metadata: { tenantId: 'salon-a', planType: 'yearly' },
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    ),
  });

  const app = createPublicApp({
    getStore: () => store,
    stripeClient: fetchClient,
    verifyToken: createTestVerifyToken(),
    now: () => BASE_NOW,
    env: baseEnv(),
    logInfo: () => {},
    logError: () => {},
  });

  const sendSigned = async (eventObj) => {
    const raw = JSON.stringify(eventObj);
    const sig = signStripeWebhookPayload(raw, TEST_WEBHOOK_SECRET, BASE_NOW_SEC);
    return app.request('https://akiume.sagaraka.jp/webhook/stripe', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Stripe-Signature': sig },
      body: raw,
    });
  };

  // Webhook carries monthly priceId and omits created -> triggers needs_subscription_created_at live GET
  const res = await sendSigned({
    id: 'evt_r5_1_sub_b_nocreated',
    type: 'customer.subscription.updated',
    created: BASE_NOW_SEC + 25,
    data: {
      object: {
        id: 'sub_r5_1_b',
        customer: 'cus_r5_1_b',
        status: 'active',
        cancel_at_period_end: false,
        cancel_at: null,
        items: { data: [{ price: { id: TEST_PRICE_MONTHLY } }] },
        metadata: { tenantId: 'salon-a', planType: 'monthly' },
      },
    },
  });
  assert.equal(res.status, 200);

  const tenant = await store.getTenantBilling('salon-a');
  assert.equal(tenant?.stripeSubscriptionId, 'sub_r5_1_b');
  assert.equal(tenant?.planType, 'yearly');
  assert.notEqual(tenant?.planTypeResolved, false);

  const signup = await store.getBillingSignup('cs_test_r5_1_new_b01');
  assert.equal(signup?.planType, 'yearly');
  assert.notEqual(signup?.planTypeResolved, false);

  // Also verify invoice.paid carrying monthly invoice priceId yields yearly when live GET has priceId: null + metadata.planType: 'yearly'
  const invRes = await sendSigned({
    id: 'evt_r5_1_inv_paid_yearly',
    type: 'invoice.paid',
    created: BASE_NOW_SEC + 30,
    data: {
      object: {
        id: 'in_r5_1_paid_1',
        customer: 'cus_r5_1_b',
        subscription: 'sub_r5_1_b',
        amount_paid: 29800,
        lines: { data: [{ price: { id: TEST_PRICE_MONTHLY } }] },
        subscription_details: { metadata: { tenantId: 'salon-a', planType: 'monthly' } },
      },
    },
  });
  assert.equal(invRes.status, 200);
  assert.equal((await store.getTenantBilling('salon-a'))?.planType, 'yearly');
  assert.equal((await store.getBillingSignup('cs_test_r5_1_new_b01'))?.planType, 'yearly');
});

test('Issue #189 R5-2: stale authoritativeCanceledConfirmed never resurrects old trialEnd/currentPeriodEnd over newer explicit null dates (both invoice.paid live GET and direct adapter sync)', async () => {
  const t20 = BASE_NOW_SEC + 20;
  const t30 = BASE_NOW_SEC + 30;
  const oldPeriodSec = Math.floor(Date.parse('2027-01-10T01:00:00.000Z') / 1000);
  const oldPeriodDate = new Date(oldPeriodSec * 1000);
  const oldTrialDate = new Date('2027-01-05T01:00:00.000Z');
  const staffHeaders = {
    Authorization: 'Bearer staff-token',
    'Content-Type': 'application/json',
  };

  // (a) invoice.paid at T+20 (carrying old period_end) + live GET canceled with currentPeriodEnd: null
  const storeA = createInMemoryFirestoreAdapter(() => BASE_NOW);
  await storeA.syncStripeBillingAtomically({
    mode: 'checkout_completed',
    checkoutSessionId: 'cs_test_r5_2_inv_001',
    stripeCustomerId: 'cus_r5_2_a',
    stripeSubscriptionId: 'sub_r5_2_a',
    metadataTenantId: 'salon-a',
    planType: 'yearly',
    planTypeResolved: true,
    status: 'active',
    trialEnd: null,
    currentPeriodEnd: null,
    cancelAtPeriodEnd: true,
    cancelAt: oldPeriodDate,
    subscriptionCreatedAt: BASE_NOW_SEC,
    stripeEventCreated: t30,
  });

  const mockStripeA = createMockStripeClient();
  mockStripeA.subscriptions.set('sub_r5_2_a', {
    id: 'sub_r5_2_a',
    customerId: 'cus_r5_2_a',
    status: 'canceled',
    priceId: TEST_PRICE_YEARLY,
    trialEnd: null,
    currentPeriodEnd: null,
    cancelAtPeriodEnd: true,
    cancelAt: oldPeriodDate,
    createdAtSeconds: BASE_NOW_SEC,
    metadataTenantId: 'salon-a',
    metadataPlanType: 'yearly',
  });

  const appA = createPublicApp({
    getStore: () => storeA,
    stripeClient: mockStripeA,
    enqueueRefill: async () => {},
    enqueueAutoClose: async () => {},
    verifyToken: createTestVerifyToken(),
    now: () => BASE_NOW,
    env: baseEnv(),
    logInfo: () => {},
    logError: () => {},
  });

  const rawInv = JSON.stringify({
    id: 'evt_r5_2_stale_invoice_paid',
    type: 'invoice.paid',
    created: t20,
    data: {
      object: {
        id: 'in_r5_2_stale_1',
        customer: 'cus_r5_2_a',
        subscription: 'sub_r5_2_a',
        amount_paid: 29800,
        period_end: oldPeriodSec,
        lines: {
          data: [
            {
              price: { id: TEST_PRICE_YEARLY },
              period: { end: oldPeriodSec },
            },
          ],
        },
        subscription_details: { metadata: { tenantId: 'salon-a', planType: 'yearly' } },
      },
    },
  });
  const sigInv = signStripeWebhookPayload(rawInv, TEST_WEBHOOK_SECRET, BASE_NOW_SEC);
  const resInv = await appA.request('https://akiume.sagaraka.jp/webhook/stripe', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Stripe-Signature': sigInv },
    body: rawInv,
  });
  assert.equal(resInv.status, 200);

  const tenantA = await storeA.getTenantBilling('salon-a');
  assert.equal(tenantA?.status, 'canceled');
  assert.equal(tenantA?.cancelAtPeriodEnd, false);
  assert.equal(tenantA?.cancelAt, null);
  assert.equal(tenantA?.trialEnd, null);
  assert.equal(tenantA?.currentPeriodEnd, null);
  assert.equal(tenantA?.lastStripeEventCreated, t30);

  const signupA = await storeA.getBillingSignup('cs_test_r5_2_inv_001');
  assert.equal(signupA?.status, 'canceled');
  assert.equal(signupA?.cancelAtPeriodEnd, false);
  assert.equal(signupA?.cancelAt, null);
  assert.equal(signupA?.trialEnd, null);
  assert.equal(signupA?.currentPeriodEnd, null);
  assert.equal(signupA?.lastStripeEventCreated, t30);

  const apiA = await (
    await appA.request('https://akiume.sagaraka.jp/api/liff/salon-a/admin/billing', { headers: staffHeaders })
  ).json();
  assert.equal(apiA.status, 'canceled');
  assert.equal(apiA.cancelAtPeriodEnd, false);
  assert.equal(apiA.cancelAt, null);
  assert.equal(apiA.trialEnd, null);
  assert.equal(apiA.currentPeriodEnd, null);
  assert.equal(apiA.canPostSlots, false);

  // (b) Direct syncStripeBillingAtomically at T+20 with authoritativeCanceledConfirmed + non-null stale trialEnd/currentPeriodEnd
  const storeB = createInMemoryFirestoreAdapter(() => BASE_NOW);
  await storeB.syncStripeBillingAtomically({
    mode: 'checkout_completed',
    checkoutSessionId: 'cs_test_r5_2_dir_002',
    stripeCustomerId: 'cus_r5_2_b',
    stripeSubscriptionId: 'sub_r5_2_b',
    metadataTenantId: 'salon-a',
    planType: 'yearly',
    planTypeResolved: true,
    status: 'active',
    trialEnd: null,
    currentPeriodEnd: null,
    cancelAtPeriodEnd: true,
    cancelAt: oldPeriodDate,
    subscriptionCreatedAt: BASE_NOW_SEC,
    stripeEventCreated: t30,
  });

  const syncB = await storeB.syncStripeBillingAtomically({
    mode: 'subscription_sync',
    stripeCustomerId: 'cus_r5_2_b',
    stripeSubscriptionId: 'sub_r5_2_b',
    metadataTenantId: 'salon-a',
    planType: 'yearly',
    planTypeResolved: true,
    status: 'canceled',
    authoritativeCanceledConfirmed: true,
    trialEnd: oldTrialDate,
    currentPeriodEnd: oldPeriodDate,
    cancelAtPeriodEnd: false,
    cancelAt: null,
    subscriptionCreatedAt: BASE_NOW_SEC,
    stripeEventCreated: t20,
  });
  assert.equal(syncB.status, 'synced');
  assert.equal(syncB.applied, true);
  assert.equal(syncB.billing?.status, 'canceled');
  assert.equal(syncB.billing?.cancelAtPeriodEnd, false);
  assert.equal(syncB.billing?.cancelAt, null);
  assert.equal(syncB.billing?.trialEnd, null);
  assert.equal(syncB.billing?.currentPeriodEnd, null);
  assert.equal(syncB.billing?.lastStripeEventCreated, t30);
  assert.equal(syncB.signup?.status, 'canceled');
  assert.equal(syncB.signup?.cancelAtPeriodEnd, false);
  assert.equal(syncB.signup?.cancelAt, null);
  assert.equal(syncB.signup?.trialEnd, null);
  assert.equal(syncB.signup?.currentPeriodEnd, null);
  assert.equal(syncB.signup?.lastStripeEventCreated, t30);
});

test('Issue #189 R6-1: older events on an already-canceled contract never resurrect cleared null trialEnd/currentPeriodEnd onto tenant or signup (both repeated invoice.paid and direct adapter sync)', async () => {
  const t10 = BASE_NOW_SEC + 10;
  const t20 = BASE_NOW_SEC + 20;
  const t25 = BASE_NOW_SEC + 25;
  const t30 = BASE_NOW_SEC + 30;
  const oldTrialDate = new Date('2027-01-05T01:00:00.000Z');
  const oldPeriodDate = new Date('2027-01-15T01:00:00.000Z');
  const staffHeaders = {
    Authorization: 'Bearer staff-token',
    'Content-Type': 'application/json',
  };

  // Repro 1: T+10 with dates -> T+30 explicit null dates -> T+20 and T+25 invoice.paid whose live GET returns canceled + non-null trialEnd/currentPeriodEnd
  const store1 = createInMemoryFirestoreAdapter(() => BASE_NOW);
  await store1.syncStripeBillingAtomically({
    mode: 'checkout_completed',
    checkoutSessionId: 'cs_test_r6_1_repro_01',
    stripeCustomerId: 'cus_r6_1_a',
    stripeSubscriptionId: 'sub_r6_1_a',
    metadataTenantId: 'salon-a',
    planType: 'yearly',
    planTypeResolved: true,
    status: 'trialing',
    trialEnd: oldTrialDate,
    currentPeriodEnd: oldPeriodDate,
    cancelAtPeriodEnd: true,
    cancelAt: oldPeriodDate,
    subscriptionCreatedAt: BASE_NOW_SEC,
    stripeEventCreated: t10,
  });
  await store1.syncStripeBillingAtomically({
    mode: 'subscription_sync',
    stripeCustomerId: 'cus_r6_1_a',
    stripeSubscriptionId: 'sub_r6_1_a',
    metadataTenantId: 'salon-a',
    planType: 'yearly',
    planTypeResolved: true,
    status: 'active',
    trialEnd: null,
    currentPeriodEnd: null,
    cancelAtPeriodEnd: true,
    cancelAt: oldPeriodDate,
    subscriptionCreatedAt: BASE_NOW_SEC,
    stripeEventCreated: t30,
  });

  const mockStripe1 = createMockStripeClient();
  mockStripe1.subscriptions.set('sub_r6_1_a', {
    id: 'sub_r6_1_a',
    customerId: 'cus_r6_1_a',
    status: 'canceled',
    priceId: TEST_PRICE_YEARLY,
    trialEnd: oldTrialDate,
    currentPeriodEnd: oldPeriodDate,
    cancelAtPeriodEnd: true,
    cancelAt: oldPeriodDate,
    createdAtSeconds: BASE_NOW_SEC,
    metadataTenantId: 'salon-a',
    metadataPlanType: 'yearly',
  });

  const app1 = createPublicApp({
    getStore: () => store1,
    stripeClient: mockStripe1,
    enqueueRefill: async () => {},
    enqueueAutoClose: async () => {},
    verifyToken: createTestVerifyToken(),
    now: () => BASE_NOW,
    env: baseEnv(),
    logInfo: () => {},
    logError: () => {},
  });

  for (const [label, evtId, evtCreated] of [
    ['1st invoice.paid (T+20)', 'evt_r6_1_inv_t20', t20],
    ['2nd invoice.paid (T+25)', 'evt_r6_1_inv_t25', t25],
  ]) {
    const raw = JSON.stringify({
      id: evtId,
      type: 'invoice.paid',
      created: evtCreated,
      data: {
        object: {
          id: `in_${evtId}`,
          customer: 'cus_r6_1_a',
          subscription: 'sub_r6_1_a',
          amount_paid: 29800,
          subscription_details: { metadata: { tenantId: 'salon-a', planType: 'yearly' } },
        },
      },
    });
    const sig = signStripeWebhookPayload(raw, TEST_WEBHOOK_SECRET, BASE_NOW_SEC);
    const res = await app1.request('https://akiume.sagaraka.jp/webhook/stripe', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Stripe-Signature': sig },
      body: raw,
    });
    assert.equal(res.status, 200, `${label} must return HTTP 200`);

    const tenant = await store1.getTenantBilling('salon-a');
    assert.equal(tenant?.status, 'canceled', `${label}: tenant status`);
    assert.equal(tenant?.cancelAtPeriodEnd, false, `${label}: tenant cancelAtPeriodEnd`);
    assert.equal(tenant?.cancelAt, null, `${label}: tenant cancelAt`);
    assert.equal(tenant?.trialEnd, null, `${label}: tenant trialEnd must remain null`);
    assert.equal(tenant?.currentPeriodEnd, null, `${label}: tenant currentPeriodEnd must remain null`);
    assert.equal(tenant?.lastStripeEventCreated, t30, `${label}: tenant lastStripeEventCreated`);

    const signup = await store1.getBillingSignup('cs_test_r6_1_repro_01');
    assert.equal(signup?.status, 'canceled', `${label}: signup status`);
    assert.equal(signup?.cancelAtPeriodEnd, false, `${label}: signup cancelAtPeriodEnd`);
    assert.equal(signup?.cancelAt, null, `${label}: signup cancelAt`);
    assert.equal(signup?.trialEnd, null, `${label}: signup trialEnd must remain null`);
    assert.equal(signup?.currentPeriodEnd, null, `${label}: signup currentPeriodEnd must remain null`);
    assert.equal(signup?.lastStripeEventCreated, t30, `${label}: signup lastStripeEventCreated`);

    const apiJson = await (
      await app1.request('https://akiume.sagaraka.jp/api/liff/salon-a/admin/billing', { headers: staffHeaders })
    ).json();
    assert.equal(apiJson.status, 'canceled');
    assert.equal(apiJson.trialEnd, null);
    assert.equal(apiJson.currentPeriodEnd, null);
    assert.equal(apiJson.canPostSlots, false);
  }

  // Repro 2: Already canceled + null dates at T+30 -> T+20 direct syncStripeBillingAtomically with authoritativeCanceledConfirmed + non-null dates leaves both records untouched
  const store2 = createInMemoryFirestoreAdapter(() => BASE_NOW);
  await store2.syncStripeBillingAtomically({
    mode: 'checkout_completed',
    checkoutSessionId: 'cs_test_r6_1_repro_02',
    stripeCustomerId: 'cus_r6_1_b',
    stripeSubscriptionId: 'sub_r6_1_b',
    metadataTenantId: 'salon-a',
    planType: 'yearly',
    planTypeResolved: true,
    status: 'canceled',
    trialEnd: null,
    currentPeriodEnd: null,
    cancelAtPeriodEnd: false,
    cancelAt: null,
    subscriptionCreatedAt: BASE_NOW_SEC,
    stripeEventCreated: t30,
  });

  const res2 = await store2.syncStripeBillingAtomically({
    mode: 'subscription_sync',
    stripeCustomerId: 'cus_r6_1_b',
    stripeSubscriptionId: 'sub_r6_1_b',
    metadataTenantId: 'salon-a',
    planType: 'yearly',
    planTypeResolved: true,
    status: 'canceled',
    authoritativeCanceledConfirmed: true,
    trialEnd: oldTrialDate,
    currentPeriodEnd: oldPeriodDate,
    cancelAtPeriodEnd: false,
    cancelAt: null,
    subscriptionCreatedAt: BASE_NOW_SEC,
    stripeEventCreated: t20,
  });
  assert.equal(res2.status, 'synced');
  assert.equal(res2.applied, false);

  const tenant2 = await store2.getTenantBilling('salon-a');
  assert.equal(tenant2?.status, 'canceled');
  assert.equal(tenant2?.trialEnd, null);
  assert.equal(tenant2?.currentPeriodEnd, null);
  assert.equal(tenant2?.lastStripeEventCreated, t30);

  const signup2 = await store2.getBillingSignup('cs_test_r6_1_repro_02');
  assert.equal(signup2?.status, 'canceled');
  assert.equal(signup2?.trialEnd, null);
  assert.equal(signup2?.currentPeriodEnd, null);
  assert.equal(signup2?.lastStripeEventCreated, t30);
});

test('Issue #189 R7-1: same-second CAS conflictToken prevents stale GET #1 from resurrecting cancel_at after concurrent same-second undo Event B (with fixed now()), succeeds in 1 GET without interference, and returns 503 + releases claim after bounded CAS retries', async () => {
  const cancelAtSec = 1800245598;
  const cancelAtDate = new Date(cancelAtSec * 1000);
  const cancelAtIso = cancelAtDate.toISOString();
  const sameT = BASE_NOW_SEC + 50;
  const staffHeaders = {
    Authorization: 'Bearer staff-token',
    'Content-Type': 'application/json',
  };

  // 1) Main scenario: Event 0 (T, active/false/null) -> Event A (T, cancel_at) launches GET #1 -> Event B (T, active/false/null) completes while GET #1 paused -> GET #1 returns stale cancel_at -> CAS rejects & triggers GET #2 (false/null)
  const store1 = createInMemoryFirestoreAdapter(() => BASE_NOW);
  await store1.syncStripeBillingAtomically({
    mode: 'checkout_completed',
    checkoutSessionId: 'cs_test_r7_1_cas_001',
    stripeCustomerId: 'cus_r7_1_01',
    stripeSubscriptionId: 'sub_r7_1_01',
    metadataTenantId: 'salon-a',
    planType: 'monthly',
    planTypeResolved: true,
    status: 'active',
    trialEnd: null,
    currentPeriodEnd: cancelAtDate,
    cancelAtPeriodEnd: false,
    cancelAt: null,
    subscriptionCreatedAt: BASE_NOW_SEC,
    stripeEventCreated: sameT,
  });

  let notifyGet1Started;
  const get1Started = new Promise((resolve) => {
    notifyGet1Started = resolve;
  });
  let releaseGet1;
  const get1Gate = new Promise((resolve) => {
    releaseGet1 = resolve;
  });

  let getCount1 = 0;
  const baseMock1 = createMockStripeClient();
  const stagedStripe1 = {
    ...baseMock1,
    async getSubscription(subId) {
      getCount1 += 1;
      if (getCount1 === 1) {
        notifyGet1Started();
        await get1Gate;
        // Stale GET #1 response still carrying cancel_at from before Event B
        return {
          id: subId,
          customerId: 'cus_r7_1_01',
          status: 'active',
          priceId: TEST_PRICE_MONTHLY,
          trialEnd: null,
          currentPeriodEnd: cancelAtDate,
          cancelAtPeriodEnd: false,
          cancelAt: cancelAtDate,
          createdAtSeconds: BASE_NOW_SEC,
          metadataTenantId: 'salon-a',
          metadataPlanType: 'monthly',
        };
      }
      // Fresh GET #2 response reflecting Event B undo
      return {
        id: subId,
        customerId: 'cus_r7_1_01',
        status: 'active',
        priceId: TEST_PRICE_MONTHLY,
        trialEnd: null,
        currentPeriodEnd: cancelAtDate,
        cancelAtPeriodEnd: false,
        cancelAt: null,
        createdAtSeconds: BASE_NOW_SEC,
        metadataTenantId: 'salon-a',
        metadataPlanType: 'monthly',
      };
    },
  };

  const app1 = createPublicApp({
    getStore: () => store1,
    stripeClient: stagedStripe1,
    verifyToken: createTestVerifyToken(),
    now: () => BASE_NOW, // Fixed now() to verify syncRevision/lastStripeEventId CAS does not rely on clock tick
    env: baseEnv(),
    logInfo: () => {},
    logError: () => {},
  });

  const sendSigned = async (targetApp, eventObj) => {
    const raw = JSON.stringify(eventObj);
    const sig = signStripeWebhookPayload(raw, TEST_WEBHOOK_SECRET, BASE_NOW_SEC);
    return targetApp.request('https://akiume.sagaraka.jp/webhook/stripe', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Stripe-Signature': sig },
      body: raw,
    });
  };

  // Start Event A (same second T, scheduled cancel_at) -> pauses in GET #1
  const eventAPromise = sendSigned(app1, {
    id: 'evt_r7_1_event_a_cancel',
    type: 'customer.subscription.updated',
    created: sameT,
    data: {
      object: {
        id: 'sub_r7_1_01',
        customer: 'cus_r7_1_01',
        status: 'active',
        created: BASE_NOW_SEC,
        current_period_end: cancelAtSec,
        cancel_at_period_end: false,
        cancel_at: cancelAtSec,
        items: { data: [{ price: { id: TEST_PRICE_MONTHLY } }] },
        metadata: { tenantId: 'salon-a', planType: 'monthly' },
      },
    },
  });

  await get1Started;
  assert.equal(getCount1, 1);

  // While GET #1 is in flight, Event B (same second T, identical fields to Event 0: undo false/null) commits
  const eventBRes = await sendSigned(app1, {
    id: 'evt_r7_1_event_b_undo',
    type: 'customer.subscription.updated',
    created: sameT,
    data: {
      object: {
        id: 'sub_r7_1_01',
        customer: 'cus_r7_1_01',
        status: 'active',
        created: BASE_NOW_SEC,
        current_period_end: cancelAtSec,
        cancel_at_period_end: false,
        cancel_at: null,
        items: { data: [{ price: { id: TEST_PRICE_MONTHLY } }] },
        metadata: { tenantId: 'salon-a', planType: 'monthly' },
      },
    },
  });
  assert.equal(eventBRes.status, 200);

  // Release stale GET #1 -> CAS rejects stale write, triggers GET #2, and converges cleanly to undo state
  releaseGet1();
  const eventARes = await eventAPromise;
  assert.equal(eventARes.status, 200);
  assert.equal(getCount1, 2, 'CAS mismatch must trigger a second authoritative Stripe GET');

  const tenant1 = await store1.getTenantBilling('salon-a');
  assert.equal(tenant1?.status, 'active');
  assert.equal(tenant1?.cancelAtPeriodEnd, false);
  assert.equal(tenant1?.cancelAt, null);

  const signup1 = await store1.getBillingSignup('cs_test_r7_1_cas_001');
  assert.equal(signup1?.status, 'active');
  assert.equal(signup1?.cancelAtPeriodEnd, false);
  assert.equal(signup1?.cancelAt, null);

  const api1 = await (
    await app1.request('https://akiume.sagaraka.jp/api/liff/salon-a/admin/billing', { headers: staffHeaders })
  ).json();
  assert.equal(api1.status, 'active');
  assert.equal(api1.cancelAtPeriodEnd, false);
  assert.equal(api1.cancelAt, null);
  assert.equal('syncRevision' in api1, false, 'Public billing summary must not expose internal syncRevision');
  assert.equal('lastStripeEventId' in api1, false, 'Public billing summary must not expose internal lastStripeEventId');

  // 2) Control 1: Normal same-second conflict WITHOUT concurrent Event B succeeds in 1 GET and applies cancel_at
  const store2 = createInMemoryFirestoreAdapter(() => BASE_NOW);
  await store2.syncStripeBillingAtomically({
    mode: 'checkout_completed',
    checkoutSessionId: 'cs_test_r7_1_ctrl_002',
    stripeCustomerId: 'cus_r7_1_02',
    stripeSubscriptionId: 'sub_r7_1_02',
    metadataTenantId: 'salon-a',
    planType: 'monthly',
    planTypeResolved: true,
    status: 'active',
    trialEnd: null,
    currentPeriodEnd: cancelAtDate,
    cancelAtPeriodEnd: false,
    cancelAt: null,
    subscriptionCreatedAt: BASE_NOW_SEC,
    stripeEventCreated: sameT,
  });
  let getCount2 = 0;
  const mockStripe2 = {
    ...createMockStripeClient(),
    async getSubscription(subId) {
      getCount2 += 1;
      return {
        id: subId,
        customerId: 'cus_r7_1_02',
        status: 'active',
        priceId: TEST_PRICE_MONTHLY,
        trialEnd: null,
        currentPeriodEnd: cancelAtDate,
        cancelAtPeriodEnd: false,
        cancelAt: cancelAtDate,
        createdAtSeconds: BASE_NOW_SEC,
        metadataTenantId: 'salon-a',
        metadataPlanType: 'monthly',
      };
    },
  };
  const app2 = createPublicApp({
    getStore: () => store2,
    stripeClient: mockStripe2,
    verifyToken: createTestVerifyToken(),
    now: () => BASE_NOW,
    env: baseEnv(),
    logInfo: () => {},
    logError: () => {},
  });
  const res2 = await sendSigned(app2, {
    id: 'evt_r7_1_ctrl_single_get',
    type: 'customer.subscription.updated',
    created: sameT,
    data: {
      object: {
        id: 'sub_r7_1_02',
        customer: 'cus_r7_1_02',
        status: 'active',
        created: BASE_NOW_SEC,
        current_period_end: cancelAtSec,
        cancel_at_period_end: false,
        cancel_at: cancelAtSec,
        items: { data: [{ price: { id: TEST_PRICE_MONTHLY } }] },
        metadata: { tenantId: 'salon-a', planType: 'monthly' },
      },
    },
  });
  assert.equal(res2.status, 200);
  assert.equal(getCount2, 1);
  assert.equal((await store2.getTenantBilling('salon-a'))?.cancelAtPeriodEnd, true);
  assert.equal((await store2.getTenantBilling('salon-a'))?.cancelAt?.toISOString(), cancelAtIso);

  // 3) Control 2: Continuous same-second contention exceeding bounded CAS retries (3) returns HTTP 503, releases claimToken, and writes 0 stale cancel_at
  const store3 = createInMemoryFirestoreAdapter(() => BASE_NOW);
  await store3.syncStripeBillingAtomically({
    mode: 'checkout_completed',
    checkoutSessionId: 'cs_test_r7_1_exh_003',
    stripeCustomerId: 'cus_r7_1_03',
    stripeSubscriptionId: 'sub_r7_1_03',
    metadataTenantId: 'salon-a',
    planType: 'monthly',
    planTypeResolved: true,
    status: 'active',
    trialEnd: null,
    currentPeriodEnd: cancelAtDate,
    cancelAtPeriodEnd: false,
    cancelAt: null,
    subscriptionCreatedAt: BASE_NOW_SEC,
    stripeEventCreated: sameT,
  });
  let getCount3 = 0;
  let app3;
  const mockStripe3 = {
    ...createMockStripeClient(),
    async getSubscription(subId) {
      getCount3 += 1;
      // Simulate a concurrent same-second undo commit during every single GET attempt
      await sendSigned(app3, {
        id: `evt_r7_1_contend_${getCount3}`,
        type: 'customer.subscription.updated',
        created: sameT,
        data: {
          object: {
            id: subId,
            customer: 'cus_r7_1_03',
            status: 'active',
            created: BASE_NOW_SEC,
            current_period_end: cancelAtSec,
            cancel_at_period_end: false,
            cancel_at: null,
            items: { data: [{ price: { id: TEST_PRICE_MONTHLY } }] },
            metadata: { tenantId: 'salon-a', planType: 'monthly' },
          },
        },
      });
      return {
        id: subId,
        customerId: 'cus_r7_1_03',
        status: 'active',
        priceId: TEST_PRICE_MONTHLY,
        trialEnd: null,
        currentPeriodEnd: cancelAtDate,
        cancelAtPeriodEnd: false,
        cancelAt: cancelAtDate,
        createdAtSeconds: BASE_NOW_SEC,
        metadataTenantId: 'salon-a',
        metadataPlanType: 'monthly',
      };
    },
  };
  app3 = createPublicApp({
    getStore: () => store3,
    stripeClient: mockStripe3,
    verifyToken: createTestVerifyToken(),
    now: () => BASE_NOW,
    env: baseEnv(),
    logInfo: () => {},
    logError: () => {},
  });
  const exhaustRes = await sendSigned(app3, {
    id: 'evt_r7_1_exhaust_a',
    type: 'customer.subscription.updated',
    created: sameT,
    data: {
      object: {
        id: 'sub_r7_1_03',
        customer: 'cus_r7_1_03',
        status: 'active',
        created: BASE_NOW_SEC,
        current_period_end: cancelAtSec,
        cancel_at_period_end: false,
        cancel_at: cancelAtSec,
        items: { data: [{ price: { id: TEST_PRICE_MONTHLY } }] },
        metadata: { tenantId: 'salon-a', planType: 'monthly' },
      },
    },
  });
  assert.equal(exhaustRes.status, 503, 'Exhausted bounded CAS retries must return HTTP 503');
  assert.equal(getCount3, 3, 'Bounded CAS loop must cap Stripe GET retries at 3');
  assert.equal(await store3.getStripeWebhookEvent('evt_r7_1_exhaust_a'), undefined, 'Webhook claimToken must be released on 503');
  assert.equal((await store3.getTenantBilling('salon-a'))?.cancelAtPeriodEnd, false, 'Stale cancel_at must NOT be written on CAS exhaustion');
  assert.equal((await store3.getTenantBilling('salon-a'))?.cancelAt, null);
  assert.equal((await store3.getBillingSignup('cs_test_r7_1_exh_003'))?.cancelAtPeriodEnd, false);
  assert.equal((await store3.getBillingSignup('cs_test_r7_1_exh_003'))?.cancelAt, null);
});

test('Issue #189 R8-1: authoritative canceled GET after CAS mismatch skips already-canceled records (preserving yearly & syncRevision) and applies minimal terminal transition only on non-canceled records without overwriting resolved yearly/periodEnd', async () => {
  const sameT = BASE_NOW_SEC + 60;
  const periodEndYearly = new Date('2027-02-20T00:00:00.000Z');
  const periodEndYearlySec = Math.floor(periodEndYearly.getTime() / 1000);
  const stalePeriodEnd = new Date('2027-01-10T00:00:00.000Z');
  const staffHeaders = {
    Authorization: 'Bearer staff-token',
    'Content-Type': 'application/json',
  };

  const sendSigned = async (targetApp, eventObj) => {
    const raw = JSON.stringify(eventObj);
    const sig = signStripeWebhookPayload(raw, TEST_WEBHOOK_SECRET, BASE_NOW_SEC);
    return targetApp.request('https://akiume.sagaraka.jp/webhook/stripe', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Stripe-Signature': sig },
      body: raw,
    });
  };

  // Scenario 1: Yearly contract -> same-second invoice.payment_failed A (old monthly price) pauses GET ->
  // same-second customer.subscription.deleted B commits canceled/yearly (syncRevision: 2) ->
  // A's GET returns canceled with unmapped price & null metadata (falling back to monthly) ->
  // MUST NOT overwrite canceled/yearly or bump syncRevision!
  const store1 = createInMemoryFirestoreAdapter(() => BASE_NOW);
  await store1.syncStripeBillingAtomically({
    mode: 'checkout_completed',
    checkoutSessionId: 'cs_test_r8_1_cas_001',
    stripeCustomerId: 'cus_r8_1_01',
    stripeSubscriptionId: 'sub_r8_1_01',
    metadataTenantId: 'salon-a',
    planType: 'yearly',
    planTypeResolved: true,
    status: 'active',
    trialEnd: null,
    currentPeriodEnd: periodEndYearly,
    cancelAtPeriodEnd: false,
    cancelAt: null,
    subscriptionCreatedAt: BASE_NOW_SEC,
    stripeEventCreated: sameT,
  });

  let notifyGet1;
  const get1Started = new Promise((resolve) => {
    notifyGet1 = resolve;
  });
  let releaseGet1;
  const get1Gate = new Promise((resolve) => {
    releaseGet1 = resolve;
  });

  const mockStripe1 = {
    ...createMockStripeClient(),
    async getSubscription(subId) {
      notifyGet1();
      await get1Gate;
      return {
        id: subId,
        customerId: 'cus_r8_1_01',
        status: 'canceled',
        priceId: 'price_unmapped_legacy_unknown',
        trialEnd: null,
        currentPeriodEnd: stalePeriodEnd,
        cancelAtPeriodEnd: true,
        cancelAt: stalePeriodEnd,
        createdAtSeconds: BASE_NOW_SEC,
        metadataTenantId: 'salon-a',
        metadataPlanType: null,
      };
    },
  };

  const app1 = createPublicApp({
    getStore: () => store1,
    stripeClient: mockStripe1,
    verifyToken: createTestVerifyToken(),
    now: () => BASE_NOW,
    env: baseEnv(),
    logInfo: () => {},
    logError: () => {},
  });

  const eventAPromise1 = sendSigned(app1, {
    id: 'evt_r8_1_fail_a',
    type: 'invoice.payment_failed',
    created: sameT,
    data: {
      object: {
        id: 'in_r8_1_fail_a',
        customer: 'cus_r8_1_01',
        subscription: 'sub_r8_1_01',
        lines: { data: [{ price: { id: TEST_PRICE_MONTHLY } }] },
        subscription_details: { metadata: { tenantId: 'salon-a', planType: 'monthly' } },
      },
    },
  });

  await get1Started;

  // Event B: same-second customer.subscription.deleted commits canceled / yearly
  const eventBRes1 = await sendSigned(app1, {
    id: 'evt_r8_1_deleted_b',
    type: 'customer.subscription.deleted',
    created: sameT,
    data: {
      object: {
        id: 'sub_r8_1_01',
        customer: 'cus_r8_1_01',
        status: 'canceled',
        created: BASE_NOW_SEC,
        current_period_end: periodEndYearlySec,
        cancel_at_period_end: false,
        cancel_at: null,
        items: { data: [{ price: { id: TEST_PRICE_YEARLY } }] },
        metadata: { tenantId: 'salon-a', planType: 'yearly' },
      },
    },
  });
  assert.equal(eventBRes1.status, 200);

  const tenantAfterB1 = await store1.getTenantBilling('salon-a');
  const signupAfterB1 = await store1.getBillingSignup('cs_test_r8_1_cas_001');
  assert.equal(tenantAfterB1?.status, 'canceled');
  assert.equal(tenantAfterB1?.planType, 'yearly');
  assert.equal(signupAfterB1?.status, 'canceled');
  assert.equal(signupAfterB1?.planType, 'yearly');
  const expectedTenantRev1 = tenantAfterB1?.syncRevision;
  const expectedSignupRev1 = signupAfterB1?.syncRevision;

  // Release A's GET -> must skip writes on already cleanly canceled records
  releaseGet1();
  const eventARes1 = await eventAPromise1;
  assert.equal(eventARes1.status, 200);

  const tenantFinal1 = await store1.getTenantBilling('salon-a');
  assert.equal(tenantFinal1?.status, 'canceled');
  assert.equal(tenantFinal1?.planType, 'yearly');
  assert.equal(tenantFinal1?.cancelAtPeriodEnd, false);
  assert.equal(tenantFinal1?.cancelAt, null);
  assert.equal(tenantFinal1?.currentPeriodEnd?.toISOString(), periodEndYearly.toISOString());
  assert.equal(tenantFinal1?.syncRevision, expectedTenantRev1, 'already-canceled tenant syncRevision must stay unchanged');

  const signupFinal1 = await store1.getBillingSignup('cs_test_r8_1_cas_001');
  assert.equal(signupFinal1?.status, 'canceled');
  assert.equal(signupFinal1?.planType, 'yearly');
  assert.equal(signupFinal1?.cancelAtPeriodEnd, false);
  assert.equal(signupFinal1?.cancelAt, null);
  assert.equal(signupFinal1?.currentPeriodEnd?.toISOString(), periodEndYearly.toISOString());
  assert.equal(signupFinal1?.syncRevision, expectedSignupRev1, 'already-canceled signup syncRevision must stay unchanged');

  const api1 = await (
    await app1.request('https://akiume.sagaraka.jp/api/liff/salon-a/admin/billing', { headers: staffHeaders })
  ).json();
  assert.equal(api1.status, 'canceled');
  assert.equal(api1.planType, 'yearly');
  assert.equal(api1.cancelAtPeriodEnd, false);
  assert.equal(api1.cancelAt, null);
  assert.equal(api1.canPostSlots, false);

  // Scenario 2: B is non-terminal same-second update (active / yearly / periodEndYearly), then A's late GET returns
  // canceled + unmapped price (fallback monthly) + stalePeriodEnd -> MUST transition to canceled while preserving yearly & periodEndYearly!
  const store2 = createInMemoryFirestoreAdapter(() => BASE_NOW);
  await store2.syncStripeBillingAtomically({
    mode: 'checkout_completed',
    checkoutSessionId: 'cs_test_r8_1_cas_002',
    stripeCustomerId: 'cus_r8_1_02',
    stripeSubscriptionId: 'sub_r8_1_02',
    metadataTenantId: 'salon-a',
    planType: 'monthly',
    planTypeResolved: true,
    status: 'trialing',
    trialEnd: null,
    currentPeriodEnd: stalePeriodEnd,
    cancelAtPeriodEnd: false,
    cancelAt: null,
    subscriptionCreatedAt: BASE_NOW_SEC,
    stripeEventCreated: sameT,
  });

  let notifyGet2;
  const get2Started = new Promise((resolve) => {
    notifyGet2 = resolve;
  });
  let releaseGet2;
  const get2Gate = new Promise((resolve) => {
    releaseGet2 = resolve;
  });

  const mockStripe2 = {
    ...createMockStripeClient(),
    async getSubscription(subId) {
      notifyGet2();
      await get2Gate;
      return {
        id: subId,
        customerId: 'cus_r8_1_02',
        status: 'canceled',
        priceId: 'price_unmapped_legacy_unknown',
        trialEnd: null,
        currentPeriodEnd: stalePeriodEnd,
        cancelAtPeriodEnd: true,
        cancelAt: stalePeriodEnd,
        createdAtSeconds: BASE_NOW_SEC,
        metadataTenantId: 'salon-a',
        metadataPlanType: null,
      };
    },
  };

  const app2 = createPublicApp({
    getStore: () => store2,
    stripeClient: mockStripe2,
    verifyToken: createTestVerifyToken(),
    now: () => BASE_NOW,
    env: baseEnv(),
    logInfo: () => {},
    logError: () => {},
  });

  const eventAPromise2 = sendSigned(app2, {
    id: 'evt_r8_1_fail_a2',
    type: 'invoice.payment_failed',
    created: sameT,
    data: {
      object: {
        id: 'in_r8_1_fail_a2',
        customer: 'cus_r8_1_02',
        subscription: 'sub_r8_1_02',
        lines: { data: [{ price: { id: TEST_PRICE_MONTHLY } }] },
        subscription_details: { metadata: { tenantId: 'salon-a', planType: 'monthly' } },
      },
    },
  });

  await get2Started;

  // B commits active / yearly / periodEndYearly at same second T (simulating concurrent subscription update)
  await store2.syncStripeBillingAtomically({
    mode: 'subscription_event',
    stripeCustomerId: 'cus_r8_1_02',
    stripeSubscriptionId: 'sub_r8_1_02',
    metadataTenantId: 'salon-a',
    planType: 'yearly',
    planTypeResolved: true,
    status: 'active',
    trialEnd: null,
    currentPeriodEnd: periodEndYearly,
    cancelAtPeriodEnd: false,
    cancelAt: null,
    subscriptionCreatedAt: BASE_NOW_SEC,
    stripeEventCreated: sameT,
    authoritativeSnapshot: true,
  });
  assert.equal((await store2.getTenantBilling('salon-a'))?.planType, 'yearly');
  assert.equal((await store2.getBillingSignup('cs_test_r8_1_cas_002'))?.planType, 'yearly');

  // Release A's late GET (canceled + fallback monthly + stalePeriodEnd) -> minimal terminal transition preserves yearly & periodEndYearly!
  releaseGet2();
  const eventARes2 = await eventAPromise2;
  assert.equal(eventARes2.status, 200);

  const tenantFinal2 = await store2.getTenantBilling('salon-a');
  assert.equal(tenantFinal2?.status, 'canceled');
  assert.equal(tenantFinal2?.planType, 'yearly');
  assert.equal(tenantFinal2?.cancelAtPeriodEnd, false);
  assert.equal(tenantFinal2?.cancelAt, null);
  assert.equal(tenantFinal2?.currentPeriodEnd?.toISOString(), periodEndYearly.toISOString());

  const signupFinal2 = await store2.getBillingSignup('cs_test_r8_1_cas_002');
  assert.equal(signupFinal2?.status, 'canceled');
  assert.equal(signupFinal2?.planType, 'yearly');
  assert.equal(signupFinal2?.cancelAtPeriodEnd, false);
  assert.equal(signupFinal2?.cancelAt, null);
  assert.equal(signupFinal2?.currentPeriodEnd?.toISOString(), periodEndYearly.toISOString());
});

test('Issue #189 R9-1: same-second invoice.paid initial GET returning canceled with fallback monthly/old date never overwrites already-canceled yearly/2027-02-20 records (0 writes, 1 GET, syncRevision unchanged)', async () => {
  const sameT = BASE_NOW_SEC + 70;
  const periodEndYearly = new Date('2027-02-20T00:00:00.000Z');
  const periodEndYearlySec = Math.floor(periodEndYearly.getTime() / 1000);
  const stalePeriodEnd = new Date('2027-01-10T00:00:00.000Z');

  const store = createInMemoryFirestoreAdapter(() => BASE_NOW);
  await store.syncStripeBillingAtomically({
    mode: 'checkout_completed',
    checkoutSessionId: 'cs_test_r9_1_inv_001',
    stripeCustomerId: 'cus_r9_1_01',
    stripeSubscriptionId: 'sub_r9_1_01',
    metadataTenantId: 'salon-a',
    planType: 'yearly',
    planTypeResolved: true,
    status: 'active',
    trialEnd: null,
    currentPeriodEnd: periodEndYearly,
    cancelAtPeriodEnd: false,
    cancelAt: null,
    subscriptionCreatedAt: BASE_NOW_SEC,
    stripeEventCreated: sameT,
  });

  let notifyGetStarted;
  const getStarted = new Promise((resolve) => {
    notifyGetStarted = resolve;
  });
  let releaseGet;
  const getGate = new Promise((resolve) => {
    releaseGet = resolve;
  });

  let getCount = 0;
  const mockStripe = {
    ...createMockStripeClient(),
    async getSubscription(subId) {
      getCount += 1;
      notifyGetStarted();
      await getGate;
      return {
        id: subId,
        customerId: 'cus_r9_1_01',
        status: 'canceled',
        priceId: 'price_unmapped_unknown',
        trialEnd: null,
        currentPeriodEnd: stalePeriodEnd,
        cancelAtPeriodEnd: false,
        cancelAt: null,
        createdAtSeconds: BASE_NOW_SEC,
        metadataTenantId: 'salon-a',
        metadataPlanType: null,
      };
    },
  };

  const app = createPublicApp({
    getStore: () => store,
    stripeClient: mockStripe,
    verifyToken: createTestVerifyToken(),
    now: () => BASE_NOW,
    env: baseEnv(),
    logInfo: () => {},
    logError: () => {},
  });

  const sendSigned = async (eventObj) => {
    const raw = JSON.stringify(eventObj);
    const sig = signStripeWebhookPayload(raw, TEST_WEBHOOK_SECRET, BASE_NOW_SEC);
    return app.request('https://akiume.sagaraka.jp/webhook/stripe', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Stripe-Signature': sig },
      body: raw,
    });
  };

  // Start same-second invoice.paid A (with old monthly price) -> pauses in initial GET
  const eventAPromise = sendSigned({
    id: 'evt_r9_1_inv_paid_a',
    type: 'invoice.paid',
    created: sameT,
    data: {
      object: {
        id: 'in_r9_1_paid_a',
        customer: 'cus_r9_1_01',
        subscription: 'sub_r9_1_01',
        amount_paid: 2980,
        lines: { data: [{ price: { id: TEST_PRICE_MONTHLY } }] },
        subscription_details: { metadata: { tenantId: 'salon-a', planType: 'monthly' } },
      },
    },
  });

  await getStarted;
  assert.equal(getCount, 1);

  // While A's initial GET is in flight, same-second customer.subscription.deleted B commits canceled / yearly / 2027-02-20
  const eventBRes = await sendSigned({
    id: 'evt_r9_1_deleted_b',
    type: 'customer.subscription.deleted',
    created: sameT,
    data: {
      object: {
        id: 'sub_r9_1_01',
        customer: 'cus_r9_1_01',
        status: 'canceled',
        created: BASE_NOW_SEC,
        current_period_end: periodEndYearlySec,
        cancel_at_period_end: false,
        cancel_at: null,
        items: { data: [{ price: { id: TEST_PRICE_YEARLY } }] },
        metadata: { tenantId: 'salon-a', planType: 'yearly' },
      },
    },
  });
  assert.equal(eventBRes.status, 200);

  const tenantAfterB = await store.getTenantBilling('salon-a');
  const signupAfterB = await store.getBillingSignup('cs_test_r9_1_inv_001');
  assert.equal(tenantAfterB?.syncRevision, 2);
  assert.equal(signupAfterB?.syncRevision, 2);

  // Release A's initial GET -> must complete HTTP 200 with 1 GET and 0 billing writes
  releaseGet();
  const eventARes = await eventAPromise;
  assert.equal(eventARes.status, 200);
  assert.equal(getCount, 1);

  const tenantFinal = await store.getTenantBilling('salon-a');
  assert.equal(tenantFinal?.status, 'canceled');
  assert.equal(tenantFinal?.planType, 'yearly');
  assert.equal(tenantFinal?.currentPeriodEnd?.toISOString(), periodEndYearly.toISOString());
  assert.equal(tenantFinal?.cancelAtPeriodEnd, false);
  assert.equal(tenantFinal?.cancelAt, null);
  assert.equal(tenantFinal?.syncRevision, 2, 'tenant syncRevision must stay 2 (0 writes)');

  const signupFinal = await store.getBillingSignup('cs_test_r9_1_inv_001');
  assert.equal(signupFinal?.status, 'canceled');
  assert.equal(signupFinal?.planType, 'yearly');
  assert.equal(signupFinal?.currentPeriodEnd?.toISOString(), periodEndYearly.toISOString());
  assert.equal(signupFinal?.cancelAtPeriodEnd, false);
  assert.equal(signupFinal?.cancelAt, null);
  assert.equal(signupFinal?.syncRevision, 2, 'signup syncRevision must stay 2 (0 writes)');
});

test('Issue #189 R9-2: raw Firestore canceled doc with dirty cancelAtPeriodEnd/cancelAt is minimally cleaned while preserving yearly/periodEnd, and second identical call performs 0 writes with unchanged syncRevision', async () => {
  const sameT = BASE_NOW_SEC + 80;
  const periodEndYearly = new Date('2027-02-20T00:00:00.000Z');
  const stalePeriodEnd = new Date('2027-01-10T00:00:00.000Z');
  const dirtyCancelAt = new Date('2027-02-01T00:00:00.000Z');

  for (const modeLabel of ['cas_mismatch', 'same_second_no_token']) {
    const docs = new Map();
    let setCount = 0;

    docs.set('tenants/salon-a/billing/current', {
      tenantId: 'salon-a',
      stripeCustomerId: 'cus_r9_2_01',
      stripeSubscriptionId: 'sub_r9_2_01',
      planType: 'yearly',
      status: 'canceled',
      trialEnd: null,
      currentPeriodEnd: periodEndYearly,
      cancelAtPeriodEnd: true,
      cancelAt: dirtyCancelAt,
      checkoutSessionId: 'cs_test_r9_2_dirty_01',
      subscriptionCreatedAt: BASE_NOW_SEC,
      lastStripeEventCreated: sameT,
      syncRevision: 2,
      updatedAt: BASE_NOW,
    });
    docs.set('billingSignups/cs_test_r9_2_dirty_01', {
      checkoutSessionId: 'cs_test_r9_2_dirty_01',
      stripeCustomerId: 'cus_r9_2_01',
      stripeSubscriptionId: 'sub_r9_2_01',
      planType: 'yearly',
      status: 'canceled',
      trialEnd: null,
      currentPeriodEnd: periodEndYearly,
      cancelAtPeriodEnd: true,
      cancelAt: dirtyCancelAt,
      storeName: null,
      customerEmail: null,
      linkedTenantId: 'salon-a',
      subscriptionCreatedAt: BASE_NOW_SEC,
      lastStripeEventCreated: sameT,
      syncRevision: 2,
      createdAt: BASE_NOW,
      updatedAt: BASE_NOW,
    });

    const makeDocRef = (path) => ({
      path,
      async get() {
        const data = docs.get(path);
        return { exists: data !== undefined, data: () => (data ? structuredClone(data) : undefined) };
      },
      async set(data) {
        setCount += 1;
        docs.set(path, structuredClone(data));
      },
      async delete() {
        docs.delete(path);
      },
    });
    const fakeFirestore = {
      doc: makeDocRef,
      collection: (colPath) => ({
        where: (field, _op, val) => ({
          async get() {
            const matched = [];
            for (const [k, v] of docs.entries()) {
              if (k.startsWith(`${colPath}/`) && v && v[field] === val) {
                matched.push({ id: k.slice(colPath.length + 1), data: () => structuredClone(v) });
              }
            }
            return { docs: matched };
          },
        }),
        async get() {
          return { docs: [] };
        },
        async listDocuments() {
          return [];
        },
      }),
      async runTransaction(fn) {
        const tx = {
          async get(refOrQuery) {
            return refOrQuery.get();
          },
          set(ref, data) {
            setCount += 1;
            docs.set(ref.path, structuredClone(data));
          },
          delete(ref) {
            docs.delete(ref.path);
          },
        };
        return fn(tx);
      },
    };

    const store = createFirestoreAdapter(fakeFirestore, () => BASE_NOW);
    const syncPayload = {
      mode: 'subscription_sync',
      stripeCustomerId: 'cus_r9_2_01',
      stripeSubscriptionId: 'sub_r9_2_01',
      metadataTenantId: 'salon-a',
      planType: 'monthly',
      planTypeResolved: true,
      status: 'canceled',
      trialEnd: null,
      currentPeriodEnd: stalePeriodEnd,
      cancelAtPeriodEnd: false,
      cancelAt: null,
      subscriptionCreatedAt: BASE_NOW_SEC,
      stripeEventCreated: sameT,
      authoritativeCanceledConfirmed: true,
      ...(modeLabel === 'cas_mismatch'
        ? { authoritativeSnapshot: true, expectedConflictToken: 'stale_mismatch_token' }
        : {}),
    };

    // 1st call: cleans dirty raw cancelAtPeriodEnd/cancelAt while preserving yearly & 2027-02-20
    const res1 = await store.syncStripeBillingAtomically(syncPayload);
    assert.equal(res1.status, 'synced', `${modeLabel} 1st call status`);
    assert.equal(res1.applied, true, `${modeLabel} 1st call must clean dirty raw fields`);
    assert.equal(setCount, 2, `${modeLabel} 1st call writes both dirty raw docs`);

    const rawTenant1 = docs.get('tenants/salon-a/billing/current');
    assert.equal(rawTenant1.cancelAtPeriodEnd, false, `${modeLabel}: raw tenant cancelAtPeriodEnd cleared`);
    assert.equal(rawTenant1.cancelAt, null, `${modeLabel}: raw tenant cancelAt cleared`);
    assert.equal(rawTenant1.planType, 'yearly', `${modeLabel}: tenant planType preserved`);
    assert.equal(rawTenant1.currentPeriodEnd.toISOString(), periodEndYearly.toISOString());
    assert.equal(rawTenant1.syncRevision, 3);

    const rawSignup1 = docs.get('billingSignups/cs_test_r9_2_dirty_01');
    assert.equal(rawSignup1.cancelAtPeriodEnd, false, `${modeLabel}: raw signup cancelAtPeriodEnd cleared`);
    assert.equal(rawSignup1.cancelAt, null, `${modeLabel}: raw signup cancelAt cleared`);
    assert.equal(rawSignup1.planType, 'yearly', `${modeLabel}: signup planType preserved`);
    assert.equal(rawSignup1.currentPeriodEnd.toISOString(), periodEndYearly.toISOString());
    assert.equal(rawSignup1.syncRevision, 3);

    // 2nd identical call: raw docs are now clean -> 0 writes and syncRevision stays 3
    const res2 = await store.syncStripeBillingAtomically(syncPayload);
    assert.equal(res2.status, 'synced', `${modeLabel} 2nd call status`);
    assert.equal(res2.applied, false, `${modeLabel} 2nd call must skip cleanly`);
    assert.equal(setCount, 2, `${modeLabel} 2nd call must perform 0 writes`);
    assert.equal(docs.get('tenants/salon-a/billing/current').syncRevision, 3);
    assert.equal(docs.get('billingSignups/cs_test_r9_2_dirty_01').syncRevision, 3);
  }
});

test('Issue #189 R10-1: when same-second invoice.paid commits canceled first with fallback monthly/stale date, subsequent same-second customer.subscription.deleted updates both records to yearly/final periodEnd (and duplicate delivery performs 0 writes)', async () => {
  const store = createInMemoryFirestoreAdapter(() => BASE_NOW);
  const sameT = BASE_NOW_SEC + 90;
  const stalePeriodEnd = new Date('2027-01-10T00:00:00.000Z');
  const periodEndYearly = new Date('2027-02-20T00:00:00.000Z');
  const periodEndYearlySec = Math.floor(periodEndYearly.getTime() / 1000);

  await store.syncStripeBillingAtomically({
    mode: 'checkout_completed',
    checkoutSessionId: 'cs_test_r10_1_sub_001',
    stripeCustomerId: 'cus_r10_1_01',
    stripeSubscriptionId: 'sub_r10_1_01',
    metadataTenantId: 'salon-a',
    planType: 'monthly',
    planTypeResolved: false,
    status: 'active',
    trialEnd: null,
    currentPeriodEnd: stalePeriodEnd,
    cancelAtPeriodEnd: false,
    cancelAt: null,
    subscriptionCreatedAt: BASE_NOW_SEC,
    stripeEventCreated: sameT - 10,
  });

  const mockStripe = {
    ...createMockStripeClient(),
    async getSubscription(subId) {
      return {
        id: subId,
        customerId: 'cus_r10_1_01',
        status: 'canceled',
        priceId: 'price_unmapped_unknown',
        trialEnd: null,
        currentPeriodEnd: stalePeriodEnd,
        cancelAtPeriodEnd: false,
        cancelAt: null,
        createdAtSeconds: BASE_NOW_SEC,
        metadataTenantId: 'salon-a',
        metadataPlanType: null,
      };
    },
  };

  const app = createPublicApp({
    getStore: () => store,
    stripeClient: mockStripe,
    verifyToken: createTestVerifyToken(),
    now: () => BASE_NOW,
    env: baseEnv(),
    logInfo: () => {},
    logError: () => {},
  });

  const sendSigned = async (eventObj) => {
    const raw = JSON.stringify(eventObj);
    const sig = signStripeWebhookPayload(raw, TEST_WEBHOOK_SECRET, BASE_NOW_SEC);
    return app.request('https://akiume.sagaraka.jp/webhook/stripe', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Stripe-Signature': sig },
      body: raw,
    });
  };

  // 1. Same-second invoice.paid A (with old monthly price) finishes FIRST -> commits canceled / monthly / 2027-01-10 / syncRevision: 2
  const eventARes = await sendSigned({
    id: 'evt_r10_1_inv_paid_a',
    type: 'invoice.paid',
    created: sameT,
    data: {
      object: {
        id: 'in_r10_1_paid_a',
        customer: 'cus_r10_1_01',
        subscription: 'sub_r10_1_01',
        amount_paid: 2980,
        lines: { data: [{ price: { id: TEST_PRICE_MONTHLY } }] },
        subscription_details: { metadata: { tenantId: 'salon-a', planType: 'monthly' } },
      },
    },
  });
  assert.equal(eventARes.status, 200);

  const tenantAfterA = await store.getTenantBilling('salon-a');
  const signupAfterA = await store.getBillingSignup('cs_test_r10_1_sub_001');
  assert.equal(tenantAfterA?.status, 'canceled');
  assert.equal(tenantAfterA?.planType, 'monthly');
  assert.equal(tenantAfterA?.currentPeriodEnd?.toISOString(), stalePeriodEnd.toISOString());
  assert.equal(tenantAfterA?.syncRevision, 2);
  assert.equal(signupAfterA?.status, 'canceled');
  assert.equal(signupAfterA?.planType, 'monthly');
  assert.equal(signupAfterA?.currentPeriodEnd?.toISOString(), stalePeriodEnd.toISOString());
  assert.equal(signupAfterA?.syncRevision, 2);

  // 2. Same-second customer.subscription.deleted B arrives SECOND with yearly price & 2027-02-20
  const eventBRes = await sendSigned({
    id: 'evt_r10_1_deleted_b',
    type: 'customer.subscription.deleted',
    created: sameT,
    data: {
      object: {
        id: 'sub_r10_1_01',
        customer: 'cus_r10_1_01',
        status: 'canceled',
        created: BASE_NOW_SEC,
        current_period_end: periodEndYearlySec,
        cancel_at_period_end: false,
        cancel_at: null,
        items: { data: [{ price: { id: TEST_PRICE_YEARLY } }] },
        metadata: { tenantId: 'salon-a', planType: 'yearly' },
      },
    },
  });
  assert.equal(eventBRes.status, 200);

  const tenantAfterB = await store.getTenantBilling('salon-a');
  const signupAfterB = await store.getBillingSignup('cs_test_r10_1_sub_001');
  assert.equal(tenantAfterB?.status, 'canceled');
  assert.equal(tenantAfterB?.planType, 'yearly');
  assert.equal(tenantAfterB?.currentPeriodEnd?.toISOString(), periodEndYearly.toISOString());
  assert.equal(tenantAfterB?.cancelAtPeriodEnd, false);
  assert.equal(tenantAfterB?.cancelAt, null);
  assert.equal(tenantAfterB?.syncRevision, 3);

  assert.equal(signupAfterB?.status, 'canceled');
  assert.equal(signupAfterB?.planType, 'yearly');
  assert.equal(signupAfterB?.currentPeriodEnd?.toISOString(), periodEndYearly.toISOString());
  assert.equal(signupAfterB?.cancelAtPeriodEnd, false);
  assert.equal(signupAfterB?.cancelAt, null);
  assert.equal(signupAfterB?.syncRevision, 3);

  // 3. Another identical same-second customer.subscription.deleted event must perform 0 writes (syncRevision stays 3)
  const eventB2Res = await sendSigned({
    id: 'evt_r10_1_deleted_b2',
    type: 'customer.subscription.deleted',
    created: sameT,
    data: {
      object: {
        id: 'sub_r10_1_01',
        customer: 'cus_r10_1_01',
        status: 'canceled',
        created: BASE_NOW_SEC,
        current_period_end: periodEndYearlySec,
        cancel_at_period_end: false,
        cancel_at: null,
        items: { data: [{ price: { id: TEST_PRICE_YEARLY } }] },
        metadata: { tenantId: 'salon-a', planType: 'yearly' },
      },
    },
  });
  assert.equal(eventB2Res.status, 200);
  assert.equal((await store.getTenantBilling('salon-a'))?.syncRevision, 3);
  assert.equal((await store.getBillingSignup('cs_test_r10_1_sub_001'))?.syncRevision, 3);
});

test('Issue #189 R10-2: delayed checkout.session.completed after leading unknown-plan customer.subscription.deleted backfills checkoutSessionId & yearly plan while preserving canceled status, lastStripeEventCreated, and existing/null dates', async () => {
  const deletedPeriodEnd = new Date('2027-02-20T00:00:00.000Z');
  const deletedPeriodEndSec = Math.floor(deletedPeriodEnd.getTime() / 1000);
  const checkoutLivePeriodEnd = new Date('2027-03-15T00:00:00.000Z');
  const checkoutLiveTrialEnd = new Date('2027-01-25T00:00:00.000Z');

  for (const scenario of [
    { label: 'explicit_period_end', deletedPeriodEndSec, expectedPeriodEndIso: deletedPeriodEnd.toISOString() },
    { label: 'null_dates_preserved', deletedPeriodEndSec: null, expectedPeriodEndIso: null },
  ]) {
    const store = createInMemoryFirestoreAdapter(() => BASE_NOW);
    const tCheckout = BASE_NOW_SEC + 100;
    const tDeleted = tCheckout + 1;
    const subId = `sub_r10_2_${scenario.label}`;
    const sessionId = `cs_test_r10_2_${scenario.label}`;

    const mockStripe = {
      ...createMockStripeClient(),
      async getSubscription(requestedSubId) {
        return {
          id: requestedSubId,
          customerId: 'cus_r10_2_01',
          status: 'canceled',
          priceId: TEST_PRICE_YEARLY,
          trialEnd: checkoutLiveTrialEnd,
          currentPeriodEnd: checkoutLivePeriodEnd,
          cancelAtPeriodEnd: false,
          cancelAt: null,
          createdAtSeconds: BASE_NOW_SEC,
          metadataTenantId: 'salon-a',
          metadataPlanType: 'yearly',
        };
      },
    };

    const app = createPublicApp({
      getStore: () => store,
      stripeClient: mockStripe,
      verifyToken: createTestVerifyToken(),
      now: () => BASE_NOW,
      env: baseEnv(),
      logInfo: () => {},
      logError: () => {},
    });

    const sendSigned = async (eventObj) => {
      const raw = JSON.stringify(eventObj);
      const sig = signStripeWebhookPayload(raw, TEST_WEBHOOK_SECRET, BASE_NOW_SEC);
      return app.request('https://akiume.sagaraka.jp/webhook/stripe', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Stripe-Signature': sig },
        body: raw,
      });
    };

    // 1. Leading customer.subscription.deleted (T+1) with unknown price, no plan metadata, no checkoutSessionId, no created
    const delRes = await sendSigned({
      id: `evt_r10_2_del_${scenario.label}`,
      type: 'customer.subscription.deleted',
      created: tDeleted,
      data: {
        object: {
          id: subId,
          customer: 'cus_r10_2_01',
          status: 'canceled',
          trial_end: null,
          current_period_end: scenario.deletedPeriodEndSec,
          cancel_at_period_end: false,
          cancel_at: null,
          items: { data: [{ price: { id: 'price_unknown_unmapped' } }] },
          metadata: { tenantId: 'salon-a' },
        },
      },
    });
    assert.equal(delRes.status, 200, `${scenario.label}: deleted webhook HTTP 200`);

    const tenantBeforeCheckout = await store.getTenantBilling('salon-a');
    assert.equal(tenantBeforeCheckout?.status, 'canceled');
    assert.equal(tenantBeforeCheckout?.planType, 'monthly');
    assert.equal(tenantBeforeCheckout?.planTypeResolved, false);
    assert.equal(tenantBeforeCheckout?.checkoutSessionId, null);
    assert.equal(tenantBeforeCheckout?.lastStripeEventCreated, tDeleted);
    assert.equal(tenantBeforeCheckout?.trialEnd, null);
    assert.equal(
      tenantBeforeCheckout?.currentPeriodEnd ? tenantBeforeCheckout.currentPeriodEnd.toISOString() : null,
      scenario.expectedPeriodEndIso,
    );

    // 2. Delayed checkout.session.completed (T < T+1) whose live GET returns canceled + yearly price + non-null dates
    const checkoutRes = await sendSigned({
      id: `evt_r10_2_chk_${scenario.label}`,
      type: 'checkout.session.completed',
      created: tCheckout,
      data: {
        object: {
          id: sessionId,
          mode: 'subscription',
          payment_status: 'paid',
          customer: 'cus_r10_2_01',
          subscription: subId,
          metadata: { tenantId: 'salon-a' },
        },
      },
    });
    assert.equal(checkoutRes.status, 200, `${scenario.label}: delayed checkout webhook HTTP 200`);

    const tenantAfterCheckout = await store.getTenantBilling('salon-a');
    assert.equal(tenantAfterCheckout?.status, 'canceled', `${scenario.label}: tenant stays canceled`);
    assert.equal(tenantAfterCheckout?.cancelAtPeriodEnd, false);
    assert.equal(tenantAfterCheckout?.cancelAt, null);
    assert.equal(tenantAfterCheckout?.checkoutSessionId, sessionId, `${scenario.label}: checkoutSessionId backfilled`);
    assert.equal(tenantAfterCheckout?.planType, 'yearly', `${scenario.label}: planType backfilled to yearly`);
    assert.equal(tenantAfterCheckout?.planTypeResolved, undefined, `${scenario.label}: planTypeResolved cleared (resolved=true)`);
    assert.equal(tenantAfterCheckout?.subscriptionCreatedAt, BASE_NOW_SEC, `${scenario.label}: subscriptionCreatedAt backfilled`);
    assert.equal(tenantAfterCheckout?.lastStripeEventCreated, tDeleted, `${scenario.label}: lastStripeEventCreated stays T+1`);
    assert.equal(tenantAfterCheckout?.trialEnd, null, `${scenario.label}: null trialEnd never resurrected`);
    assert.equal(
      tenantAfterCheckout?.currentPeriodEnd ? tenantAfterCheckout.currentPeriodEnd.toISOString() : null,
      scenario.expectedPeriodEndIso,
      `${scenario.label}: existing/null currentPeriodEnd preserved`,
    );

    const signupAfterCheckout = await store.getBillingSignup(sessionId);
    assert.equal(signupAfterCheckout?.status, 'canceled', `${scenario.label}: signup converged to canceled`);
    assert.equal(signupAfterCheckout?.cancelAtPeriodEnd, false);
    assert.equal(signupAfterCheckout?.cancelAt, null);
    assert.equal(signupAfterCheckout?.planType, 'yearly');
    assert.equal(signupAfterCheckout?.planTypeResolved, undefined);
    assert.equal(signupAfterCheckout?.lastStripeEventCreated, tDeleted);
    assert.equal(signupAfterCheckout?.trialEnd, null, `${scenario.label}: signup null trialEnd preserved`);
    assert.equal(
      signupAfterCheckout?.currentPeriodEnd ? signupAfterCheckout.currentPeriodEnd.toISOString() : null,
      scenario.expectedPeriodEndIso,
      `${scenario.label}: signup existing/null currentPeriodEnd preserved`,
    );

    // 3. Repeating the delayed checkout sync after backfill completes must perform 0 writes (syncRevision unchanged)
    const revTenantBeforeRepeat = tenantAfterCheckout?.syncRevision;
    const revSignupBeforeRepeat = signupAfterCheckout?.syncRevision;
    const repeatRes = await sendSigned({
      id: `evt_r10_2_chk_repeat_${scenario.label}`,
      type: 'checkout.session.completed',
      created: tCheckout,
      data: {
        object: {
          id: sessionId,
          mode: 'subscription',
          payment_status: 'paid',
          customer: 'cus_r10_2_01',
          subscription: subId,
          metadata: { tenantId: 'salon-a' },
        },
      },
    });
    assert.equal(repeatRes.status, 200);
    assert.equal((await store.getTenantBilling('salon-a'))?.syncRevision, revTenantBeforeRepeat, `${scenario.label}: repeat checkout performs 0 tenant writes`);
    assert.equal((await store.getBillingSignup(sessionId))?.syncRevision, revSignupBeforeRepeat, `${scenario.label}: repeat checkout performs 0 signup writes`);
  }
});

test('Issue #189 R10-3: raw Firestore dirty-cancel cleanup preserves unrelated non-model fields on both tenant and signup docs while clearing cancelAtPeriodEnd/cancelAt, and second call performs 0 writes', async () => {
  const sameT = BASE_NOW_SEC + 110;
  const periodEndYearly = new Date('2027-02-20T00:00:00.000Z');
  const stalePeriodEnd = new Date('2027-01-10T00:00:00.000Z');
  const dirtyCancelAt = new Date('2027-02-01T00:00:00.000Z');

  for (const modeLabel of ['cas_mismatch', 'same_second_no_token']) {
    const docs = new Map();
    let setCount = 0;

    docs.set('tenants/salon-a/billing/current', {
      tenantId: 'salon-a',
      stripeCustomerId: 'cus_r10_3_01',
      stripeSubscriptionId: 'sub_r10_3_01',
      planType: 'yearly',
      status: 'canceled',
      trialEnd: null,
      currentPeriodEnd: periodEndYearly,
      cancelAtPeriodEnd: true,
      cancelAt: dirtyCancelAt,
      checkoutSessionId: 'cs_test_r10_3_dirty_01',
      subscriptionCreatedAt: BASE_NOW_SEC,
      lastStripeEventCreated: sameT,
      syncRevision: 2,
      updatedAt: BASE_NOW,
      legacyOperatorNote: 'preserve-me',
    });
    docs.set('billingSignups/cs_test_r10_3_dirty_01', {
      checkoutSessionId: 'cs_test_r10_3_dirty_01',
      stripeCustomerId: 'cus_r10_3_01',
      stripeSubscriptionId: 'sub_r10_3_01',
      planType: 'yearly',
      status: 'canceled',
      trialEnd: null,
      currentPeriodEnd: periodEndYearly,
      cancelAtPeriodEnd: true,
      cancelAt: dirtyCancelAt,
      storeName: null,
      customerEmail: null,
      linkedTenantId: 'salon-a',
      subscriptionCreatedAt: BASE_NOW_SEC,
      lastStripeEventCreated: sameT,
      syncRevision: 2,
      createdAt: BASE_NOW,
      updatedAt: BASE_NOW,
      legacyOperatorNote: 'preserve-me',
    });

    const makeDocRef = (path) => ({
      path,
      async get() {
        const data = docs.get(path);
        return { exists: data !== undefined, data: () => (data ? structuredClone(data) : undefined) };
      },
      async set(data) {
        setCount += 1;
        docs.set(path, structuredClone(data));
      },
      async delete() {
        docs.delete(path);
      },
    });
    const fakeFirestore = {
      doc: makeDocRef,
      collection: (colPath) => ({
        where: (field, _op, val) => ({
          async get() {
            const matched = [];
            for (const [k, v] of docs.entries()) {
              if (k.startsWith(`${colPath}/`) && v && v[field] === val) {
                matched.push({ id: k.slice(colPath.length + 1), data: () => structuredClone(v) });
              }
            }
            return { docs: matched };
          },
        }),
        async get() {
          return { docs: [] };
        },
        async listDocuments() {
          return [];
        },
      }),
      async runTransaction(fn) {
        const tx = {
          async get(refOrQuery) {
            return refOrQuery.get();
          },
          set(ref, data) {
            setCount += 1;
            docs.set(ref.path, structuredClone(data));
          },
          delete(ref) {
            docs.delete(ref.path);
          },
        };
        return fn(tx);
      },
    };

    const store = createFirestoreAdapter(fakeFirestore, () => BASE_NOW);
    const syncPayload = {
      mode: 'subscription_sync',
      stripeCustomerId: 'cus_r10_3_01',
      stripeSubscriptionId: 'sub_r10_3_01',
      metadataTenantId: 'salon-a',
      planType: 'monthly',
      planTypeResolved: true,
      status: 'canceled',
      trialEnd: null,
      currentPeriodEnd: stalePeriodEnd,
      cancelAtPeriodEnd: false,
      cancelAt: null,
      subscriptionCreatedAt: BASE_NOW_SEC,
      stripeEventCreated: sameT,
      authoritativeCanceledConfirmed: true,
      ...(modeLabel === 'cas_mismatch'
        ? { authoritativeSnapshot: true, expectedConflictToken: 'stale_mismatch_token' }
        : {}),
    };

    // 1st call: cleans dirty cancel fields while preserving legacyOperatorNote and yearly/2027-02-20
    const res1 = await store.syncStripeBillingAtomically(syncPayload);
    assert.equal(res1.status, 'synced', `${modeLabel} 1st call status`);
    assert.equal(res1.applied, true, `${modeLabel} 1st call applied`);
    assert.equal(setCount, 2, `${modeLabel} 1st call writes both dirty docs`);

    const rawTenant1 = docs.get('tenants/salon-a/billing/current');
    assert.equal(rawTenant1.cancelAtPeriodEnd, false, `${modeLabel}: raw tenant cancelAtPeriodEnd cleared`);
    assert.equal(rawTenant1.cancelAt, null, `${modeLabel}: raw tenant cancelAt cleared`);
    assert.equal(rawTenant1.legacyOperatorNote, 'preserve-me', `${modeLabel}: raw tenant unrelated field preserved`);
    assert.equal(rawTenant1.planType, 'yearly', `${modeLabel}: raw tenant planType preserved`);
    assert.equal(rawTenant1.currentPeriodEnd.toISOString(), periodEndYearly.toISOString());
    assert.equal(rawTenant1.syncRevision, 3);

    const rawSignup1 = docs.get('billingSignups/cs_test_r10_3_dirty_01');
    assert.equal(rawSignup1.cancelAtPeriodEnd, false, `${modeLabel}: raw signup cancelAtPeriodEnd cleared`);
    assert.equal(rawSignup1.cancelAt, null, `${modeLabel}: raw signup cancelAt cleared`);
    assert.equal(rawSignup1.legacyOperatorNote, 'preserve-me', `${modeLabel}: raw signup unrelated field preserved`);
    assert.equal(rawSignup1.planType, 'yearly', `${modeLabel}: raw signup planType preserved`);
    assert.equal(rawSignup1.currentPeriodEnd.toISOString(), periodEndYearly.toISOString());
    assert.equal(rawSignup1.syncRevision, 3);

    // 2nd identical call: raw docs are now clean -> 0 writes, syncRevision stays 3, unrelated field still intact
    const res2 = await store.syncStripeBillingAtomically(syncPayload);
    assert.equal(res2.status, 'synced', `${modeLabel} 2nd call status`);
    assert.equal(res2.applied, false, `${modeLabel} 2nd call skips cleanly`);
    assert.equal(setCount, 2, `${modeLabel} 2nd call performs 0 writes`);
    assert.equal(docs.get('tenants/salon-a/billing/current').syncRevision, 3);
    assert.equal(docs.get('tenants/salon-a/billing/current').legacyOperatorNote, 'preserve-me');
    assert.equal(docs.get('billingSignups/cs_test_r10_3_dirty_01').syncRevision, 3);
    assert.equal(docs.get('billingSignups/cs_test_r10_3_dirty_01').legacyOperatorNote, 'preserve-me');
  }
});

const createRawHarness = (initialDocs) => {
  const docs = new Map(initialDocs);
  let setCount = 0;
  const writeBatches = [];
  const makeDocRef = (path) => ({
    path,
    async get() {
      const data = docs.get(path);
      return { exists: data !== undefined, data: () => (data ? structuredClone(data) : undefined) };
    },
    async set(data) {
      setCount += 1;
      docs.set(path, structuredClone(data));
    },
    async delete() {
      docs.delete(path);
    },
  });
  const fakeFirestore = {
    doc: makeDocRef,
    collection: (colPath) => ({
      where: (field, _op, val) => ({
        async get() {
          const matched = [];
          for (const [k, v] of docs.entries()) {
            if (k.startsWith(`${colPath}/`) && v && v[field] === val) {
              matched.push({ id: k.slice(colPath.length + 1), data: () => structuredClone(v) });
            }
          }
          return { docs: matched };
        },
      }),
      async get() {
        return { docs: [] };
      },
      async listDocuments() {
        return [];
      },
    }),
    async runTransaction(fn) {
      const paths = [];
      const tx = {
        async get(refOrQuery) {
          return refOrQuery.get();
        },
        create(ref, data) {
          assert.equal(docs.has(ref.path), false);
          this.set(ref, data);
        },
        set(ref, data) {
          paths.push(ref.path);
          setCount += 1;
          docs.set(ref.path, structuredClone(data));
        },
        delete(ref) {
          docs.delete(ref.path);
        },
      };
      const result = await fn(tx);
      if (paths.length) writeBatches.push(paths);
      return result;
    },
  };
  return {
    docs,
    writeBatches,
    getSetCount: () => setCount,
    store: createFirestoreAdapter(fakeFirestore, () => BASE_NOW),
  };
};

test('Issue #189 R11-1: raw Firestore non-model fields (legacyOperatorNote) are preserved during simultaneous dirty-cancel cleanup + (a) same-second subscription_event update and (b) delayed checkout_completed backfill, with 0 writes on repeat delivery', async () => {
  const periodEndYearly = new Date('2027-02-20T00:00:00.000Z');
  const stalePeriodEnd = new Date('2027-01-10T00:00:00.000Z');
  const otherPeriodEnd = new Date('2027-03-15T00:00:00.000Z');
  const otherTrialEnd = new Date('2027-01-25T00:00:00.000Z');
  const dirtyCancelAt = new Date('2027-02-01T00:00:00.000Z');

  // (a) Same-second subscription_event updating planType & currentPeriodEnd while cleaning dirty cancel fields
  {
    const sameT = BASE_NOW_SEC + 120;
    const { docs, getSetCount, store } = createRawHarness([
      ['tenants/salon-a/billing/current', {
        tenantId: 'salon-a',
        stripeCustomerId: 'cus_r11_1a_01',
        stripeSubscriptionId: 'sub_r11_1a_01',
        planType: 'monthly',
        planTypeResolved: false,
        status: 'canceled',
        trialEnd: null,
        currentPeriodEnd: stalePeriodEnd,
        cancelAtPeriodEnd: true,
        cancelAt: dirtyCancelAt,
        checkoutSessionId: 'cs_test_r11_1a_01',
        subscriptionCreatedAt: BASE_NOW_SEC,
        lastStripeEventCreated: sameT,
        syncRevision: 2,
        updatedAt: BASE_NOW,
        legacyOperatorNote: 'keep-me',
      }],
      ['billingSignups/cs_test_r11_1a_01', {
        checkoutSessionId: 'cs_test_r11_1a_01',
        stripeCustomerId: 'cus_r11_1a_01',
        stripeSubscriptionId: 'sub_r11_1a_01',
        planType: 'monthly',
        planTypeResolved: false,
        status: 'canceled',
        trialEnd: null,
        currentPeriodEnd: stalePeriodEnd,
        cancelAtPeriodEnd: true,
        cancelAt: dirtyCancelAt,
        storeName: null,
        customerEmail: null,
        linkedTenantId: 'salon-a',
        subscriptionCreatedAt: BASE_NOW_SEC,
        lastStripeEventCreated: sameT,
        syncRevision: 2,
        createdAt: BASE_NOW,
        updatedAt: BASE_NOW,
        legacyOperatorNote: 'keep-me',
      }],
    ]);

    const payload = {
      mode: 'subscription_event',
      stripeCustomerId: 'cus_r11_1a_01',
      stripeSubscriptionId: 'sub_r11_1a_01',
      metadataTenantId: 'salon-a',
      planType: 'yearly',
      planTypeResolved: true,
      status: 'canceled',
      trialEnd: null,
      currentPeriodEnd: periodEndYearly,
      cancelAtPeriodEnd: false,
      cancelAt: null,
      subscriptionCreatedAt: BASE_NOW_SEC,
      stripeEventCreated: sameT,
    };

    const res1 = await store.syncStripeBillingAtomically(payload);
    assert.equal(res1.status, 'synced');
    assert.equal(res1.applied, true);
    assert.equal(getSetCount(), 2);

    const rawTenant1 = docs.get('tenants/salon-a/billing/current');
    assert.equal(rawTenant1.planType, 'yearly');
    assert.equal('planTypeResolved' in rawTenant1, false);
    assert.equal(rawTenant1.currentPeriodEnd.toISOString(), periodEndYearly.toISOString());
    assert.equal(rawTenant1.cancelAtPeriodEnd, false);
    assert.equal(rawTenant1.cancelAt, null);
    assert.equal(rawTenant1.legacyOperatorNote, 'keep-me');
    assert.equal(rawTenant1.syncRevision, 3);

    const rawSignup1 = docs.get('billingSignups/cs_test_r11_1a_01');
    assert.equal(rawSignup1.planType, 'yearly');
    assert.equal('planTypeResolved' in rawSignup1, false);
    assert.equal(rawSignup1.currentPeriodEnd.toISOString(), periodEndYearly.toISOString());
    assert.equal(rawSignup1.cancelAtPeriodEnd, false);
    assert.equal(rawSignup1.cancelAt, null);
    assert.equal(rawSignup1.legacyOperatorNote, 'keep-me');
    assert.equal(rawSignup1.syncRevision, 3);

    const res2 = await store.syncStripeBillingAtomically(payload);
    assert.equal(res2.status, 'synced');
    assert.equal(res2.applied, false);
    assert.equal(getSetCount(), 2, 'repeat subscription_event must perform 0 writes');
    assert.equal(docs.get('tenants/salon-a/billing/current').legacyOperatorNote, 'keep-me');
    assert.equal(docs.get('billingSignups/cs_test_r11_1a_01').legacyOperatorNote, 'keep-me');
  }

  // (b) Delayed checkout_completed backfilling unresolved planType & checkoutSessionId while cleaning dirty cancel fields
  {
    const tCheckout = BASE_NOW_SEC + 130;
    const tDeleted = tCheckout + 1;
    const { docs, getSetCount, store } = createRawHarness([
      ['tenants/salon-a/billing/current', {
        tenantId: 'salon-a',
        stripeCustomerId: 'cus_r11_1b_01',
        stripeSubscriptionId: 'sub_r11_1b_01',
        planType: 'monthly',
        planTypeResolved: false,
        status: 'canceled',
        trialEnd: null,
        currentPeriodEnd: periodEndYearly,
        cancelAtPeriodEnd: true,
        cancelAt: dirtyCancelAt,
        checkoutSessionId: null,
        lastStripeEventCreated: tDeleted,
        syncRevision: 2,
        updatedAt: BASE_NOW,
        legacyOperatorNote: 'keep-me',
      }],
      ['billingSignups/cs_test_r11_1b_01', {
        checkoutSessionId: 'cs_test_r11_1b_01',
        stripeCustomerId: 'cus_r11_1b_01',
        stripeSubscriptionId: 'sub_r11_1b_01',
        planType: 'monthly',
        planTypeResolved: false,
        status: 'canceled',
        trialEnd: null,
        currentPeriodEnd: periodEndYearly,
        cancelAtPeriodEnd: true,
        cancelAt: dirtyCancelAt,
        storeName: null,
        customerEmail: null,
        linkedTenantId: 'salon-a',
        lastStripeEventCreated: tDeleted,
        syncRevision: 2,
        createdAt: BASE_NOW,
        updatedAt: BASE_NOW,
        legacyOperatorNote: 'keep-me',
      }],
    ]);

    const payload = {
      mode: 'checkout_completed',
      checkoutSessionId: 'cs_test_r11_1b_01',
      stripeCustomerId: 'cus_r11_1b_01',
      stripeSubscriptionId: 'sub_r11_1b_01',
      metadataTenantId: 'salon-a',
      planType: 'yearly',
      planTypeResolved: true,
      status: 'canceled',
      trialEnd: otherTrialEnd,
      currentPeriodEnd: otherPeriodEnd,
      cancelAtPeriodEnd: false,
      cancelAt: null,
      subscriptionCreatedAt: BASE_NOW_SEC,
      stripeEventCreated: tCheckout,
      authoritativeCanceledConfirmed: true,
    };

    const res1 = await store.syncStripeBillingAtomically(payload);
    assert.equal(res1.status, 'synced');
    assert.equal(res1.applied, true);
    assert.equal(getSetCount(), 2);

    const rawTenant1 = docs.get('tenants/salon-a/billing/current');
    assert.equal(rawTenant1.status, 'canceled');
    assert.equal(rawTenant1.checkoutSessionId, 'cs_test_r11_1b_01');
    assert.equal(rawTenant1.planType, 'yearly');
    assert.equal('planTypeResolved' in rawTenant1, false);
    assert.equal(rawTenant1.subscriptionCreatedAt, BASE_NOW_SEC);
    assert.equal(rawTenant1.trialEnd, null);
    assert.equal(rawTenant1.currentPeriodEnd.toISOString(), periodEndYearly.toISOString());
    assert.equal(rawTenant1.lastStripeEventCreated, tDeleted);
    assert.equal(rawTenant1.cancelAtPeriodEnd, false);
    assert.equal(rawTenant1.cancelAt, null);
    assert.equal(rawTenant1.legacyOperatorNote, 'keep-me');
    assert.equal(rawTenant1.syncRevision, 3);

    const rawSignup1 = docs.get('billingSignups/cs_test_r11_1b_01');
    assert.equal(rawSignup1.status, 'canceled');
    assert.equal(rawSignup1.planType, 'yearly');
    assert.equal('planTypeResolved' in rawSignup1, false);
    assert.equal(rawSignup1.subscriptionCreatedAt, BASE_NOW_SEC);
    assert.equal(rawSignup1.trialEnd, null);
    assert.equal(rawSignup1.currentPeriodEnd.toISOString(), periodEndYearly.toISOString());
    assert.equal(rawSignup1.lastStripeEventCreated, tDeleted);
    assert.equal(rawSignup1.cancelAtPeriodEnd, false);
    assert.equal(rawSignup1.cancelAt, null);
    assert.equal(rawSignup1.legacyOperatorNote, 'keep-me');
    assert.equal(rawSignup1.syncRevision, 3);

    const res2 = await store.syncStripeBillingAtomically(payload);
    assert.equal(res2.status, 'synced');
    assert.equal(res2.applied, false);
    assert.equal(getSetCount(), 2, 'repeat delayed checkout_completed must perform 0 writes');
    assert.equal(docs.get('tenants/salon-a/billing/current').legacyOperatorNote, 'keep-me');
    assert.equal(docs.get('billingSignups/cs_test_r11_1b_01').legacyOperatorNote, 'keep-me');
  }
});

test('Issue #189 R11-2: post-cancellation invoice.paid / invoice.payment_failed created at T+1/T+2 never overwrites already-canceled yearly plan or final periodEnd (0 writes, syncRevision unchanged)', async () => {
  const store = createInMemoryFirestoreAdapter(() => BASE_NOW);
  const tDeleted = BASE_NOW_SEC + 140;
  const periodEndYearly = new Date('2027-02-20T00:00:00.000Z');
  const periodEndYearlySec = Math.floor(periodEndYearly.getTime() / 1000);
  const stalePeriodEnd = new Date('2027-01-10T00:00:00.000Z');

  await store.syncStripeBillingAtomically({
    mode: 'checkout_completed',
    checkoutSessionId: 'cs_test_r11_2_001',
    stripeCustomerId: 'cus_r11_2_01',
    stripeSubscriptionId: 'sub_r11_2_01',
    metadataTenantId: 'salon-a',
    planType: 'yearly',
    planTypeResolved: true,
    status: 'active',
    trialEnd: null,
    currentPeriodEnd: periodEndYearly,
    cancelAtPeriodEnd: false,
    cancelAt: null,
    subscriptionCreatedAt: BASE_NOW_SEC,
    stripeEventCreated: tDeleted - 10,
  });

  const mockStripe = {
    ...createMockStripeClient(),
    async getSubscription(subId) {
      return {
        id: subId,
        customerId: 'cus_r11_2_01',
        status: 'canceled',
        priceId: 'price_unmapped_unknown',
        trialEnd: null,
        currentPeriodEnd: stalePeriodEnd,
        cancelAtPeriodEnd: false,
        cancelAt: null,
        createdAtSeconds: BASE_NOW_SEC,
        metadataTenantId: 'salon-a',
        metadataPlanType: null,
      };
    },
  };

  const app = createPublicApp({
    getStore: () => store,
    stripeClient: mockStripe,
    verifyToken: createTestVerifyToken(),
    now: () => BASE_NOW,
    env: baseEnv(),
    logInfo: () => {},
    logError: () => {},
  });

  const sendSigned = async (eventObj) => {
    const raw = JSON.stringify(eventObj);
    const sig = signStripeWebhookPayload(raw, TEST_WEBHOOK_SECRET, BASE_NOW_SEC);
    return app.request('https://akiume.sagaraka.jp/webhook/stripe', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Stripe-Signature': sig },
      body: raw,
    });
  };

  // 1. customer.subscription.deleted B at T commits canceled / yearly / 2027-02-20 / syncRevision: 2
  const delRes = await sendSigned({
    id: 'evt_r11_2_deleted_b',
    type: 'customer.subscription.deleted',
    created: tDeleted,
    data: {
      object: {
        id: 'sub_r11_2_01',
        customer: 'cus_r11_2_01',
        status: 'canceled',
        created: BASE_NOW_SEC,
        current_period_end: periodEndYearlySec,
        cancel_at_period_end: false,
        cancel_at: null,
        items: { data: [{ price: { id: TEST_PRICE_YEARLY } }] },
        metadata: { tenantId: 'salon-a', planType: 'yearly' },
      },
    },
  });
  assert.equal(delRes.status, 200);
  assert.equal((await store.getTenantBilling('salon-a'))?.syncRevision, 2);
  assert.equal((await store.getBillingSignup('cs_test_r11_2_001'))?.syncRevision, 2);

  // 2. Post-cancel invoice.paid A at T+1 (old monthly price, live GET unmapped price + 2027-01-10) -> 0 writes
  const paidRes = await sendSigned({
    id: 'evt_r11_2_inv_paid_a',
    type: 'invoice.paid',
    created: tDeleted + 1,
    data: {
      object: {
        id: 'in_r11_2_paid_a',
        customer: 'cus_r11_2_01',
        subscription: 'sub_r11_2_01',
        amount_paid: 2980,
        lines: { data: [{ price: { id: TEST_PRICE_MONTHLY } }] },
        subscription_details: { metadata: { tenantId: 'salon-a', planType: 'monthly' } },
      },
    },
  });
  assert.equal(paidRes.status, 200);

  // 3. Post-cancel invoice.payment_failed C at T+2 (plan already resolved on tenant/invoice -> 0 GETs, status past_due) -> 0 writes
  const failedRes = await sendSigned({
    id: 'evt_r11_2_inv_failed_c',
    type: 'invoice.payment_failed',
    created: tDeleted + 2,
    data: {
      object: {
        id: 'in_r11_2_failed_c',
        customer: 'cus_r11_2_01',
        subscription: 'sub_r11_2_01',
        lines: { data: [{ price: { id: TEST_PRICE_MONTHLY } }] },
        subscription_details: { metadata: { tenantId: 'salon-a', planType: 'monthly' } },
      },
    },
  });
  assert.equal(failedRes.status, 200);

  const tenantFinal = await store.getTenantBilling('salon-a');
  assert.equal(tenantFinal?.status, 'canceled');
  assert.equal(tenantFinal?.planType, 'yearly');
  assert.equal(tenantFinal?.currentPeriodEnd?.toISOString(), periodEndYearly.toISOString());
  assert.equal(tenantFinal?.cancelAtPeriodEnd, false);
  assert.equal(tenantFinal?.cancelAt, null);
  assert.equal(tenantFinal?.lastStripeEventCreated, tDeleted);
  assert.equal(tenantFinal?.syncRevision, 2, 'tenant syncRevision stays 2 (0 billing writes)');

  const signupFinal = await store.getBillingSignup('cs_test_r11_2_001');
  assert.equal(signupFinal?.status, 'canceled');
  assert.equal(signupFinal?.planType, 'yearly');
  assert.equal(signupFinal?.currentPeriodEnd?.toISOString(), periodEndYearly.toISOString());
  assert.equal(signupFinal?.cancelAtPeriodEnd, false);
  assert.equal(signupFinal?.cancelAt, null);
  assert.equal(signupFinal?.lastStripeEventCreated, tDeleted);
  assert.equal(signupFinal?.syncRevision, 2, 'signup syncRevision stays 2 (0 billing writes)');
});

test('Issue #189 R12-1: when both signup and tenant are already canceled for the same subscription, non-terminal events (GET-skipped invoice.payment_failed and stripeClient-less delayed checkout.session.completed) converge both records without reviving status or dropping non-model fields', async () => {
  const periodEndYearly = new Date('2027-02-20T00:00:00.000Z');
  const dirtyCancelAt = new Date('2027-02-01T00:00:00.000Z');

  const createWebhookRawHarness = (initialDocs) => {
    const docs = new Map(initialDocs);
    let billingSetCount = 0;
    const trackBillingWrite = (path) => {
      if (path.startsWith('billingSignups/') || path.includes('/billing/')) {
        billingSetCount += 1;
      }
    };
    const makeDocRef = (path) => ({
      path,
      async get() {
        const data = docs.get(path);
        return { exists: data !== undefined, data: () => (data ? structuredClone(data) : undefined) };
      },
      async set(data) {
        trackBillingWrite(path);
        docs.set(path, structuredClone(data));
      },
      async create(data) {
        if (docs.has(path)) throw new Error('Document already exists');
        trackBillingWrite(path);
        docs.set(path, structuredClone(data));
      },
      async delete() {
        docs.delete(path);
      },
    });
    const fakeFirestore = {
      doc: makeDocRef,
      collection: (colPath) => ({
        where: (field, _op, val) => ({
          async get() {
            const matched = [];
            for (const [k, v] of docs.entries()) {
              if (k.startsWith(`${colPath}/`) && v && v[field] === val) {
                matched.push({ id: k.slice(colPath.length + 1), data: () => structuredClone(v) });
              }
            }
            return { docs: matched };
          },
        }),
        async get() {
          return { docs: [] };
        },
        async listDocuments() {
          return [];
        },
      }),
      async runTransaction(fn) {
        const tx = {
          async get(refOrQuery) {
            return refOrQuery.get();
          },
          set(ref, data) {
            trackBillingWrite(ref.path);
            docs.set(ref.path, structuredClone(data));
          },
          create(ref, data) {
            if (docs.has(ref.path)) throw new Error('Document already exists');
            trackBillingWrite(ref.path);
            docs.set(ref.path, structuredClone(data));
          },
          delete(ref) {
            docs.delete(ref.path);
          },
        };
        return fn(tx);
      },
    };
    return {
      docs,
      getBillingSetCount: () => billingSetCount,
      store: createFirestoreAdapter(fakeFirestore, () => BASE_NOW),
    };
  };

  // Case 1: GET-skipped invoice.payment_failed (input.status = 'past_due') cleans dirty raw cancel fields on BOTH signup & tenant while preserving canceled/yearly/2027-02-20/legacyOperatorNote, and 2nd delivery does 0 billing writes
  {
    const tDeleted = BASE_NOW_SEC + 150;
    const { docs, getBillingSetCount, store } = createWebhookRawHarness([
      ['tenants/salon-a/billing/current', {
        tenantId: 'salon-a',
        stripeCustomerId: 'cus_r12_1a_01',
        stripeSubscriptionId: 'sub_r12_1a_01',
        planType: 'yearly',
        status: 'canceled',
        trialEnd: null,
        currentPeriodEnd: periodEndYearly,
        cancelAtPeriodEnd: true,
        cancelAt: dirtyCancelAt,
        checkoutSessionId: 'cs_test_r12_1a_01',
        subscriptionCreatedAt: BASE_NOW_SEC,
        lastStripeEventCreated: tDeleted,
        syncRevision: 2,
        updatedAt: BASE_NOW,
        legacyOperatorNote: 'keep-me',
      }],
      ['billingSignups/cs_test_r12_1a_01', {
        checkoutSessionId: 'cs_test_r12_1a_01',
        stripeCustomerId: 'cus_r12_1a_01',
        stripeSubscriptionId: 'sub_r12_1a_01',
        planType: 'yearly',
        status: 'canceled',
        trialEnd: null,
        currentPeriodEnd: periodEndYearly,
        cancelAtPeriodEnd: true,
        cancelAt: dirtyCancelAt,
        storeName: null,
        customerEmail: null,
        linkedTenantId: 'salon-a',
        subscriptionCreatedAt: BASE_NOW_SEC,
        lastStripeEventCreated: tDeleted,
        syncRevision: 2,
        createdAt: BASE_NOW,
        updatedAt: BASE_NOW,
        legacyOperatorNote: 'keep-me',
      }],
    ]);

    let getCount = 0;
    const mockStripe = {
      ...createMockStripeClient(),
      async getSubscription() {
        getCount += 1;
        throw new Error('invoice.payment_failed should not call getSubscription in this scenario');
      },
    };

    const app = createPublicApp({
      getStore: () => store,
      stripeClient: mockStripe,
      verifyToken: createTestVerifyToken(),
      now: () => BASE_NOW,
      env: baseEnv(),
      logInfo: () => {},
      logError: () => {},
    });

    const sendSigned = async (eventObj) => {
      const raw = JSON.stringify(eventObj);
      const sig = signStripeWebhookPayload(raw, TEST_WEBHOOK_SECRET, BASE_NOW_SEC);
      return app.request('https://akiume.sagaraka.jp/webhook/stripe', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Stripe-Signature': sig },
        body: raw,
      });
    };

    const res1 = await sendSigned({
      id: 'evt_r12_1a_failed_1',
      type: 'invoice.payment_failed',
      created: tDeleted + 1,
      data: {
        object: {
          id: 'in_r12_1a_1',
          customer: 'cus_r12_1a_01',
          subscription: 'sub_r12_1a_01',
          lines: { data: [{ price: { id: TEST_PRICE_MONTHLY } }] },
          subscription_details: { metadata: { tenantId: 'salon-a', planType: 'monthly' } },
        },
      },
    });
    assert.equal(res1.status, 200);
    assert.equal(getCount, 0, 'Case 1: 0 Stripe GET calls');
    assert.equal(getBillingSetCount(), 2, 'Case 1: 1st event cleans both signup and tenant');

    const rawTenant1 = docs.get('tenants/salon-a/billing/current');
    assert.equal(rawTenant1.status, 'canceled');
    assert.equal(rawTenant1.planType, 'yearly');
    assert.equal(rawTenant1.currentPeriodEnd.toISOString(), periodEndYearly.toISOString());
    assert.equal(rawTenant1.cancelAtPeriodEnd, false);
    assert.equal(rawTenant1.cancelAt, null);
    assert.equal(rawTenant1.lastStripeEventCreated, tDeleted);
    assert.equal(rawTenant1.legacyOperatorNote, 'keep-me');
    assert.equal(rawTenant1.syncRevision, 3);

    const rawSignup1 = docs.get('billingSignups/cs_test_r12_1a_01');
    assert.equal(rawSignup1.status, 'canceled');
    assert.equal(rawSignup1.planType, 'yearly');
    assert.equal(rawSignup1.currentPeriodEnd.toISOString(), periodEndYearly.toISOString());
    assert.equal(rawSignup1.cancelAtPeriodEnd, false);
    assert.equal(rawSignup1.cancelAt, null);
    assert.equal(rawSignup1.lastStripeEventCreated, tDeleted);
    assert.equal(rawSignup1.legacyOperatorNote, 'keep-me');
    assert.equal(rawSignup1.syncRevision, 3);

    // 2nd distinct invoice.payment_failed -> 0 billing writes
    const res2 = await sendSigned({
      id: 'evt_r12_1a_failed_2',
      type: 'invoice.payment_failed',
      created: tDeleted + 2,
      data: {
        object: {
          id: 'in_r12_1a_2',
          customer: 'cus_r12_1a_01',
          subscription: 'sub_r12_1a_01',
          lines: { data: [{ price: { id: TEST_PRICE_MONTHLY } }] },
          subscription_details: { metadata: { tenantId: 'salon-a', planType: 'monthly' } },
        },
      },
    });
    assert.equal(res2.status, 200);
    assert.equal(getCount, 0);
    assert.equal(getBillingSetCount(), 2, 'Case 1: 2nd event performs 0 billing writes');
    assert.equal(docs.get('tenants/salon-a/billing/current').syncRevision, 3);
    assert.equal(docs.get('billingSignups/cs_test_r12_1a_01').syncRevision, 3);
  }

  // Case 2: stripeClient-less delayed checkout.session.completed (input.status = 'active') at T-1 backfills yearly plan & tenant checkoutSessionId and cleans dirty raw cancel fields on BOTH signup & tenant while preserving canceled/dates/legacyOperatorNote, and 2nd delivery does 0 billing writes
  {
    const tDeleted = BASE_NOW_SEC + 160;
    const { docs, getBillingSetCount, store } = createWebhookRawHarness([
      ['tenants/salon-a/billing/current', {
        tenantId: 'salon-a',
        stripeCustomerId: 'cus_r12_1b_01',
        stripeSubscriptionId: 'sub_r12_1b_01',
        planType: 'monthly',
        planTypeResolved: false,
        status: 'canceled',
        trialEnd: null,
        currentPeriodEnd: periodEndYearly,
        cancelAtPeriodEnd: true,
        cancelAt: dirtyCancelAt,
        checkoutSessionId: null,
        subscriptionCreatedAt: BASE_NOW_SEC,
        lastStripeEventCreated: tDeleted,
        syncRevision: 2,
        updatedAt: BASE_NOW,
        legacyOperatorNote: 'keep-me',
      }],
      ['billingSignups/cs_test_r12_1b_01', {
        checkoutSessionId: 'cs_test_r12_1b_01',
        stripeCustomerId: 'cus_r12_1b_01',
        stripeSubscriptionId: 'sub_r12_1b_01',
        planType: 'monthly',
        planTypeResolved: false,
        status: 'canceled',
        trialEnd: null,
        currentPeriodEnd: periodEndYearly,
        cancelAtPeriodEnd: true,
        cancelAt: dirtyCancelAt,
        storeName: null,
        customerEmail: null,
        linkedTenantId: 'salon-a',
        subscriptionCreatedAt: BASE_NOW_SEC,
        lastStripeEventCreated: tDeleted,
        syncRevision: 2,
        createdAt: BASE_NOW,
        updatedAt: BASE_NOW,
        legacyOperatorNote: 'keep-me',
      }],
    ]);

    const app = createPublicApp({
      getStore: () => store,
      stripeClient: null,
      verifyToken: createTestVerifyToken(),
      now: () => BASE_NOW,
      env: baseEnv({ STRIPE_SECRET_KEY: '' }),
      logInfo: () => {},
      logError: () => {},
    });

    const sendSigned = async (eventObj) => {
      const raw = JSON.stringify(eventObj);
      const sig = signStripeWebhookPayload(raw, TEST_WEBHOOK_SECRET, BASE_NOW_SEC);
      return app.request('https://akiume.sagaraka.jp/webhook/stripe', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Stripe-Signature': sig },
        body: raw,
      });
    };

    const res1 = await sendSigned({
      id: 'evt_r12_1b_chk_1',
      type: 'checkout.session.completed',
      created: tDeleted - 1,
      data: {
        object: {
          id: 'cs_test_r12_1b_01',
          mode: 'subscription',
          payment_status: 'paid',
          customer: 'cus_r12_1b_01',
          subscription: 'sub_r12_1b_01',
          metadata: { tenantId: 'salon-a', planType: 'yearly' },
        },
      },
    });
    assert.equal(res1.status, 200);
    assert.equal(getBillingSetCount(), 2, 'Case 2: 1st delayed checkout updates both signup and tenant');

    const rawTenant1 = docs.get('tenants/salon-a/billing/current');
    assert.equal(rawTenant1.status, 'canceled');
    assert.equal(rawTenant1.checkoutSessionId, 'cs_test_r12_1b_01');
    assert.equal(rawTenant1.planType, 'yearly');
    assert.equal('planTypeResolved' in rawTenant1, false);
    assert.equal(rawTenant1.trialEnd, null);
    assert.equal(rawTenant1.currentPeriodEnd.toISOString(), periodEndYearly.toISOString());
    assert.equal(rawTenant1.lastStripeEventCreated, tDeleted);
    assert.equal(rawTenant1.cancelAtPeriodEnd, false);
    assert.equal(rawTenant1.cancelAt, null);
    assert.equal(rawTenant1.legacyOperatorNote, 'keep-me');
    assert.equal(rawTenant1.syncRevision, 3);

    const rawSignup1 = docs.get('billingSignups/cs_test_r12_1b_01');
    assert.equal(rawSignup1.status, 'canceled');
    assert.equal(rawSignup1.planType, 'yearly');
    assert.equal('planTypeResolved' in rawSignup1, false);
    assert.equal(rawSignup1.trialEnd, null);
    assert.equal(rawSignup1.currentPeriodEnd.toISOString(), periodEndYearly.toISOString());
    assert.equal(rawSignup1.lastStripeEventCreated, tDeleted);
    assert.equal(rawSignup1.cancelAtPeriodEnd, false);
    assert.equal(rawSignup1.cancelAt, null);
    assert.equal(rawSignup1.legacyOperatorNote, 'keep-me');
    assert.equal(rawSignup1.syncRevision, 3);

    // 2nd distinct delayed checkout delivery -> 0 billing writes
    const res2 = await sendSigned({
      id: 'evt_r12_1b_chk_2',
      type: 'checkout.session.completed',
      created: tDeleted - 1,
      data: {
        object: {
          id: 'cs_test_r12_1b_01',
          mode: 'subscription',
          payment_status: 'paid',
          customer: 'cus_r12_1b_01',
          subscription: 'sub_r12_1b_01',
          metadata: { tenantId: 'salon-a', planType: 'yearly' },
        },
      },
    });
    assert.equal(res2.status, 200);
    assert.equal(getBillingSetCount(), 2, 'Case 2: 2nd event performs 0 billing writes');
    assert.equal(docs.get('tenants/salon-a/billing/current').syncRevision, 3);
    assert.equal(docs.get('billingSignups/cs_test_r12_1b_01').syncRevision, 3);
  }
});

test('Issue #189 R13-1: out-of-order customer.subscription.deleted at T after GET-skipped invoice.payment_failed at T+1 converges same-sub signup+tenant+public summary to canceled/false/null without rolling back T+1, yearly plan, periodEnd, or non-model fields, while rejecting older non-terminal and different-sub events', async () => {
  const tCancel = BASE_NOW_SEC + 180;
  const cancelAtDate = new Date(tCancel * 1000);
  const periodEndYearly = new Date('2027-02-20T00:00:00.000Z');
  const stalePeriodEndSec = Math.floor(new Date('2027-01-10T00:00:00.000Z').getTime() / 1000);
  const staffHeaders = {
    Authorization: 'Bearer staff-token',
    'Content-Type': 'application/json',
  };

  // Raw Firestore harness so we can verify legacyOperatorNote preservation end-to-end
  const docs = new Map([
    ['tenants/salon-a/billing/current', {
      tenantId: 'salon-a',
      stripeCustomerId: 'cus_r13_1_01',
      stripeSubscriptionId: 'sub_r13_1_01',
      planType: 'yearly',
      status: 'active',
      trialEnd: null,
      currentPeriodEnd: periodEndYearly,
      cancelAtPeriodEnd: true,
      cancelAt: cancelAtDate,
      checkoutSessionId: 'cs_test_r13_1_01',
      subscriptionCreatedAt: BASE_NOW_SEC + 10,
      lastStripeEventCreated: tCancel - 10,
      syncRevision: 1,
      updatedAt: BASE_NOW,
      legacyOperatorNote: 'keep-me',
    }],
    ['billingSignups/cs_test_r13_1_01', {
      checkoutSessionId: 'cs_test_r13_1_01',
      stripeCustomerId: 'cus_r13_1_01',
      stripeSubscriptionId: 'sub_r13_1_01',
      planType: 'yearly',
      status: 'active',
      trialEnd: null,
      currentPeriodEnd: periodEndYearly,
      cancelAtPeriodEnd: true,
      cancelAt: cancelAtDate,
      storeName: null,
      customerEmail: null,
      linkedTenantId: 'salon-a',
      subscriptionCreatedAt: BASE_NOW_SEC + 10,
      lastStripeEventCreated: tCancel - 10,
      syncRevision: 1,
      createdAt: BASE_NOW,
      updatedAt: BASE_NOW,
      legacyOperatorNote: 'keep-me',
    }],
  ]);

  const makeDocRef = (path) => ({
    path,
    async get() {
      const data = docs.get(path);
      return { exists: data !== undefined, data: () => (data ? structuredClone(data) : undefined) };
    },
    async set(data) {
      docs.set(path, structuredClone(data));
    },
    async create(data) {
      if (docs.has(path)) throw new Error('Document already exists');
      docs.set(path, structuredClone(data));
    },
    async delete() {
      docs.delete(path);
    },
  });
  const fakeFirestore = {
    doc: makeDocRef,
    collection: (colPath) => ({
      where: (field, _op, val) => ({
        async get() {
          const matched = [];
          for (const [k, v] of docs.entries()) {
            if (k.startsWith(`${colPath}/`) && v && v[field] === val) {
              matched.push({ id: k.slice(colPath.length + 1), data: () => structuredClone(v) });
            }
          }
          return { docs: matched };
        },
      }),
      async get() {
        return { docs: [] };
      },
      async listDocuments() {
        return [];
      },
    }),
    async runTransaction(fn) {
      const tx = {
        async get(refOrQuery) {
          return refOrQuery.get();
        },
        set(ref, data) {
          docs.set(ref.path, structuredClone(data));
        },
        create(ref, data) {
          if (docs.has(ref.path)) throw new Error('Document already exists');
          docs.set(ref.path, structuredClone(data));
        },
        delete(ref) {
          docs.delete(ref.path);
        },
      };
      return fn(tx);
    },
  };

  const store = createFirestoreAdapter(fakeFirestore, () => BASE_NOW);
  let getCount = 0;
  const mockStripe = {
    ...createMockStripeClient(),
    async getSubscription() {
      getCount += 1;
      throw new Error('invoice.payment_failed should skip GET when tenant and plan are already resolved');
    },
  };

  const app = createPublicApp({
    getStore: () => store,
    stripeClient: mockStripe,
    enqueueRefill: async () => {},
    enqueueAutoClose: async () => {},
    verifyToken: createTestVerifyToken(),
    now: () => BASE_NOW,
    env: baseEnv(),
    logInfo: () => {},
    logError: () => {},
  });

  const sendSigned = async (eventObj) => {
    const raw = JSON.stringify(eventObj);
    const sig = signStripeWebhookPayload(raw, TEST_WEBHOOK_SECRET, BASE_NOW_SEC);
    return app.request('https://akiume.sagaraka.jp/webhook/stripe', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Stripe-Signature': sig },
      body: raw,
    });
  };

  // 1. Out-of-order T+1 invoice.payment_failed arrives FIRST (0 GETs) -> past_due + residual cancelAt=T + lastStripeEventCreated=T+1
  const failRes = await sendSigned({
    id: 'evt_r13_1_inv_failed_t1',
    type: 'invoice.payment_failed',
    created: tCancel + 1,
    data: {
      object: {
        id: 'in_r13_1_failed_1',
        customer: 'cus_r13_1_01',
        subscription: 'sub_r13_1_01',
        lines: { data: [{ price: { id: TEST_PRICE_YEARLY } }] },
        subscription_details: { metadata: { tenantId: 'salon-a', planType: 'yearly' } },
      },
    },
  });
  assert.equal(failRes.status, 200);
  assert.equal(getCount, 0);

  const rawTenantAfterFail = docs.get('tenants/salon-a/billing/current');
  const rawSignupAfterFail = docs.get('billingSignups/cs_test_r13_1_01');
  assert.equal(rawTenantAfterFail.status, 'past_due');
  assert.equal(rawTenantAfterFail.cancelAtPeriodEnd, true);
  assert.equal(rawTenantAfterFail.cancelAt.toISOString(), cancelAtDate.toISOString());
  assert.equal(rawTenantAfterFail.lastStripeEventCreated, tCancel + 1);
  assert.equal(rawTenantAfterFail.legacyOperatorNote, 'keep-me');
  assert.equal(rawSignupAfterFail.status, 'past_due');
  assert.equal(rawSignupAfterFail.cancelAtPeriodEnd, true);
  assert.equal(rawSignupAfterFail.cancelAt.toISOString(), cancelAtDate.toISOString());
  assert.equal(rawSignupAfterFail.lastStripeEventCreated, tCancel + 1);
  assert.equal(rawSignupAfterFail.legacyOperatorNote, 'keep-me');

  // 2. Older T customer.subscription.deleted (carrying older monthly plan & older 2027-01-10 date & residual cancel_at) arrives SECOND
  const delRes = await sendSigned({
    id: 'evt_r13_1_sub_deleted_t0',
    type: 'customer.subscription.deleted',
    created: tCancel,
    data: {
      object: {
        id: 'sub_r13_1_01',
        customer: 'cus_r13_1_01',
        status: 'canceled',
        created: BASE_NOW_SEC + 10,
        current_period_end: stalePeriodEndSec,
        cancel_at_period_end: false,
        cancel_at: tCancel,
        items: { data: [{ price: { id: TEST_PRICE_MONTHLY } }] },
        metadata: { tenantId: 'salon-a', planType: 'monthly' },
      },
    },
  });
  assert.equal(delRes.status, 200);

  const rawTenantFinal = docs.get('tenants/salon-a/billing/current');
  assert.equal(rawTenantFinal.status, 'canceled');
  assert.equal(rawTenantFinal.cancelAtPeriodEnd, false);
  assert.equal(rawTenantFinal.cancelAt, null);
  assert.equal(rawTenantFinal.lastStripeEventCreated, tCancel + 1, 'tenant lastStripeEventCreated must stay T+1');
  assert.equal(rawTenantFinal.planType, 'yearly', 'tenant resolved yearly plan must not roll back to monthly');
  assert.equal(rawTenantFinal.currentPeriodEnd.toISOString(), periodEndYearly.toISOString(), 'tenant periodEnd must not roll back');
  assert.equal(rawTenantFinal.trialEnd, null);
  assert.equal(rawTenantFinal.legacyOperatorNote, 'keep-me', 'tenant non-model field preserved');

  const rawSignupFinal = docs.get('billingSignups/cs_test_r13_1_01');
  assert.equal(rawSignupFinal.status, 'canceled');
  assert.equal(rawSignupFinal.cancelAtPeriodEnd, false);
  assert.equal(rawSignupFinal.cancelAt, null);
  assert.equal(rawSignupFinal.lastStripeEventCreated, tCancel + 1, 'signup lastStripeEventCreated must stay T+1');
  assert.equal(rawSignupFinal.planType, 'yearly', 'signup resolved yearly plan must not roll back to monthly');
  assert.equal(rawSignupFinal.currentPeriodEnd.toISOString(), periodEndYearly.toISOString(), 'signup periodEnd must not roll back');
  assert.equal(rawSignupFinal.trialEnd, null);
  assert.equal(rawSignupFinal.legacyOperatorNote, 'keep-me', 'signup non-model field preserved');

  // Public billing summary & slot creation gate
  const summaryRes = await app.request('https://akiume.sagaraka.jp/api/liff/salon-a/admin/billing', {
    headers: staffHeaders,
  });
  assert.equal(summaryRes.status, 200);
  const summaryJson = await summaryRes.json();
  assert.equal(summaryJson.status, 'canceled');
  assert.equal(summaryJson.cancelAtPeriodEnd, false);
  assert.equal(summaryJson.cancelAt, null);
  assert.equal(summaryJson.canPostSlots, false);

  const slotRes = await app.request('https://akiume.sagaraka.jp/api/liff/salon-a/admin/slots', {
    method: 'POST',
    headers: staffHeaders,
    body: JSON.stringify({ date: '2026-12-20', time: '14:00', durationMinutes: 60 }),
  });
  assert.equal(slotRes.status, 402);

  // 3. Negative controls: older different-sub customer.subscription.deleted & older same-sub non-terminal customer.subscription.updated stay rejected
  const ctrlStore = createInMemoryFirestoreAdapter(() => BASE_NOW);
  await ctrlStore.syncStripeBillingAtomically({
    mode: 'checkout_completed',
    checkoutSessionId: 'cs_test_r13_1_ctrl_01',
    stripeCustomerId: 'cus_r13_1_ctrl',
    stripeSubscriptionId: 'sub_r13_1_curr',
    metadataTenantId: 'salon-a',
    planType: 'yearly',
    planTypeResolved: true,
    status: 'active',
    trialEnd: null,
    currentPeriodEnd: periodEndYearly,
    cancelAtPeriodEnd: false,
    cancelAt: null,
    subscriptionCreatedAt: BASE_NOW_SEC + 20,
    stripeEventCreated: tCancel + 1,
  });

  const ctrlApp = createPublicApp({
    getStore: () => ctrlStore,
    stripeClient: createMockStripeClient(),
    verifyToken: createTestVerifyToken(),
    now: () => BASE_NOW,
    env: baseEnv(),
    logInfo: () => {},
    logError: () => {},
  });

  const sendCtrl = async (eventObj) => {
    const raw = JSON.stringify(eventObj);
    const sig = signStripeWebhookPayload(raw, TEST_WEBHOOK_SECRET, BASE_NOW_SEC);
    return ctrlApp.request('https://akiume.sagaraka.jp/webhook/stripe', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Stripe-Signature': sig },
      body: raw,
    });
  };

  // (a) Older customer.subscription.deleted for DIFFERENT subscription -> rejected
  assert.equal((await sendCtrl({
    id: 'evt_r13_1_ctrl_diff_del',
    type: 'customer.subscription.deleted',
    created: tCancel,
    data: {
      object: {
        id: 'sub_r13_1_old',
        customer: 'cus_r13_1_ctrl',
        status: 'canceled',
        created: BASE_NOW_SEC + 5,
        cancel_at_period_end: false,
        cancel_at: null,
        items: { data: [{ price: { id: TEST_PRICE_MONTHLY } }] },
        metadata: { tenantId: 'salon-a', planType: 'monthly' },
      },
    },
  })).status, 200);

  // (b) Older non-terminal customer.subscription.updated (past_due) for SAME subscription -> rejected
  assert.equal((await sendCtrl({
    id: 'evt_r13_1_ctrl_same_past_due',
    type: 'customer.subscription.updated',
    created: tCancel,
    data: {
      object: {
        id: 'sub_r13_1_curr',
        customer: 'cus_r13_1_ctrl',
        status: 'past_due',
        created: BASE_NOW_SEC + 20,
        cancel_at_period_end: true,
        cancel_at: tCancel,
        items: { data: [{ price: { id: TEST_PRICE_MONTHLY } }] },
        metadata: { tenantId: 'salon-a', planType: 'monthly' },
      },
    },
  })).status, 200);

  const ctrlAfter = await ctrlStore.getTenantBilling('salon-a');
  assert.equal(ctrlAfter?.stripeSubscriptionId, 'sub_r13_1_curr');
  assert.equal(ctrlAfter?.status, 'active');
  assert.equal(ctrlAfter?.planType, 'yearly');
  assert.equal(ctrlAfter?.cancelAtPeriodEnd, false);
  assert.equal(ctrlAfter?.cancelAt, null);
  assert.equal(ctrlAfter?.lastStripeEventCreated, tCancel + 1);
  assert.equal(ctrlAfter?.syncRevision, 1);
});

test('Issue #189 R14-1: GET-skipped invoice.payment_failed carrying old monthly plan and/or stale line period.end never overwrites resolved yearly plan or currentPeriodEnd, and subsequent T customer.subscription.deleted converges to canceled/false/null/T+1', async () => {
  const periodEndDate = new Date('2026-12-20T01:03:00.000Z');
  const tCancel = Math.floor(periodEndDate.getTime() / 1000);
  const staleLinePeriodEnd = new Date('2026-12-01T00:00:00.000Z');
  const staleLinePeriodEndSec = Math.floor(staleLinePeriodEnd.getTime() / 1000);
  const staffHeaders = {
    Authorization: 'Bearer staff-token',
    'Content-Type': 'application/json',
  };

  for (const scenario of [
    { label: 'old_monthly_and_stale_period', invoicePriceId: TEST_PRICE_MONTHLY, invoicePlanType: 'monthly' },
    { label: 'yearly_with_stale_period', invoicePriceId: TEST_PRICE_YEARLY, invoicePlanType: 'yearly' },
  ]) {
    const store = createInMemoryFirestoreAdapter(() => BASE_NOW);
    const subId = `sub_r14_1_${scenario.label}`;
    const sessionId = `cs_test_r14_1_${scenario.label}`;

    // Seed resolved yearly active contract with cancelAt = currentPeriodEnd = T (2026-12-20T01:03:00.000Z)
    await store.syncStripeBillingAtomically({
      mode: 'checkout_completed',
      checkoutSessionId: sessionId,
      stripeCustomerId: 'cus_r14_1_01',
      stripeSubscriptionId: subId,
      metadataTenantId: 'salon-a',
      planType: 'yearly',
      planTypeResolved: true,
      status: 'active',
      trialEnd: null,
      currentPeriodEnd: periodEndDate,
      cancelAtPeriodEnd: true,
      cancelAt: periodEndDate,
      subscriptionCreatedAt: BASE_NOW_SEC,
      stripeEventCreated: tCancel - 60,
    });

    let getCount = 0;
    const mockStripe = {
      ...createMockStripeClient(),
      async getSubscription() {
        getCount += 1;
        throw new Error('GET should be skipped when existing subscription already has resolved plan');
      },
    };

    const app = createPublicApp({
      getStore: () => store,
      stripeClient: mockStripe,
      enqueueRefill: async () => {},
      enqueueAutoClose: async () => {},
      verifyToken: createTestVerifyToken(),
      now: () => BASE_NOW,
      env: baseEnv(),
      logInfo: () => {},
      logError: () => {},
    });

    const sendSigned = async (eventObj) => {
      const raw = JSON.stringify(eventObj);
      const sig = signStripeWebhookPayload(raw, TEST_WEBHOOK_SECRET, BASE_NOW_SEC);
      return app.request('https://akiume.sagaraka.jp/webhook/stripe', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Stripe-Signature': sig },
        body: raw,
      });
    };

    // 1. Out-of-order T+1 invoice.payment_failed with Stripe 2026 parent.subscription_details & lines[].pricing + stale period.end
    const failRes = await sendSigned({
      id: `evt_r14_1_fail_${scenario.label}`,
      type: 'invoice.payment_failed',
      created: tCancel + 1,
      data: {
        object: {
          id: `in_r14_1_${scenario.label}`,
          customer: 'cus_r14_1_01',
          parent: {
            subscription_details: {
              subscription: subId,
              metadata: {
                tenantId: 'salon-a',
                planType: scenario.invoicePlanType,
              },
            },
          },
          lines: {
            data: [
              {
                period: { start: staleLinePeriodEndSec - 2592000, end: staleLinePeriodEndSec },
                pricing: { price_details: { price: scenario.invoicePriceId } },
              },
            ],
          },
        },
      },
    });
    assert.equal(failRes.status, 200, `${scenario.label}: invoice.payment_failed HTTP 200`);
    assert.equal(getCount, 0, `${scenario.label}: 0 Stripe GET calls`);

    const tenantAfterFail = await store.getTenantBilling('salon-a');
    assert.equal(tenantAfterFail?.status, 'past_due');
    assert.equal(tenantAfterFail?.planType, 'yearly', `${scenario.label}: tenant keeps yearly`);
    assert.equal(tenantAfterFail?.currentPeriodEnd?.toISOString(), periodEndDate.toISOString(), `${scenario.label}: tenant keeps periodEnd`);
    assert.equal(tenantAfterFail?.cancelAtPeriodEnd, true);
    assert.equal(tenantAfterFail?.cancelAt?.toISOString(), periodEndDate.toISOString());
    assert.equal(tenantAfterFail?.lastStripeEventCreated, tCancel + 1);

    const signupAfterFail = await store.getBillingSignup(sessionId);
    assert.equal(signupAfterFail?.status, 'past_due');
    assert.equal(signupAfterFail?.planType, 'yearly', `${scenario.label}: signup keeps yearly`);
    assert.equal(signupAfterFail?.currentPeriodEnd?.toISOString(), periodEndDate.toISOString(), `${scenario.label}: signup keeps periodEnd`);
    assert.equal(signupAfterFail?.cancelAtPeriodEnd, true);
    assert.equal(signupAfterFail?.cancelAt?.toISOString(), periodEndDate.toISOString());
    assert.equal(signupAfterFail?.lastStripeEventCreated, tCancel + 1);

    // 2. Subsequent T customer.subscription.deleted converges both records to canceled/yearly/2026-12-20/false/null/T+1
    const delRes = await sendSigned({
      id: `evt_r14_1_del_${scenario.label}`,
      type: 'customer.subscription.deleted',
      created: tCancel,
      data: {
        object: {
          id: subId,
          customer: 'cus_r14_1_01',
          status: 'canceled',
          created: BASE_NOW_SEC,
          current_period_end: tCancel,
          cancel_at_period_end: false,
          cancel_at: tCancel,
          items: { data: [{ price: { id: TEST_PRICE_YEARLY } }] },
          metadata: { tenantId: 'salon-a', planType: 'yearly' },
        },
      },
    });
    assert.equal(delRes.status, 200, `${scenario.label}: customer.subscription.deleted HTTP 200`);

    const tenantFinal = await store.getTenantBilling('salon-a');
    assert.equal(tenantFinal?.status, 'canceled');
    assert.equal(tenantFinal?.planType, 'yearly');
    assert.equal(tenantFinal?.currentPeriodEnd?.toISOString(), periodEndDate.toISOString());
    assert.equal(tenantFinal?.cancelAtPeriodEnd, false);
    assert.equal(tenantFinal?.cancelAt, null);
    assert.equal(tenantFinal?.lastStripeEventCreated, tCancel + 1);

    const signupFinal = await store.getBillingSignup(sessionId);
    assert.equal(signupFinal?.status, 'canceled');
    assert.equal(signupFinal?.planType, 'yearly');
    assert.equal(signupFinal?.currentPeriodEnd?.toISOString(), periodEndDate.toISOString());
    assert.equal(signupFinal?.cancelAtPeriodEnd, false);
    assert.equal(signupFinal?.cancelAt, null);
    assert.equal(signupFinal?.lastStripeEventCreated, tCancel + 1);

    const summaryJson = await (
      await app.request('https://akiume.sagaraka.jp/api/liff/salon-a/admin/billing', { headers: staffHeaders })
    ).json();
    assert.equal(summaryJson.status, 'canceled');
    assert.equal(summaryJson.planType, 'yearly');
    assert.equal(summaryJson.cancelAtPeriodEnd, false);
    assert.equal(summaryJson.cancelAt, null);
    assert.equal(summaryJson.canPostSlots, false);

    const slotRes = await app.request('https://akiume.sagaraka.jp/api/liff/salon-a/admin/slots', {
      method: 'POST',
      headers: staffHeaders,
      body: JSON.stringify({ date: '2026-12-20', time: '14:00', durationMinutes: 60 }),
    });
    assert.equal(slotRes.status, 402);
  }

  // Layer 2 direct adapter verification: non-authoritative subscription_sync cannot overwrite resolved yearly plan or roll back currentPeriodEnd
  const directStore = createInMemoryFirestoreAdapter(() => BASE_NOW);
  await directStore.syncStripeBillingAtomically({
    mode: 'checkout_completed',
    checkoutSessionId: 'cs_test_r14_1_direct',
    stripeCustomerId: 'cus_r14_1_direct',
    stripeSubscriptionId: 'sub_r14_1_direct',
    metadataTenantId: 'salon-a',
    planType: 'yearly',
    planTypeResolved: true,
    status: 'active',
    trialEnd: null,
    currentPeriodEnd: periodEndDate,
    cancelAtPeriodEnd: false,
    cancelAt: null,
    subscriptionCreatedAt: BASE_NOW_SEC,
    stripeEventCreated: tCancel,
  });
  const directSync = await directStore.syncStripeBillingAtomically({
    mode: 'subscription_sync',
    stripeCustomerId: 'cus_r14_1_direct',
    stripeSubscriptionId: 'sub_r14_1_direct',
    metadataTenantId: 'salon-a',
    planType: 'monthly',
    planTypeResolved: true,
    status: 'past_due',
    currentPeriodEnd: staleLinePeriodEnd,
    stripeEventCreated: tCancel + 1,
  });
  assert.equal(directSync.status, 'synced');
  assert.equal(directSync.applied, true);
  assert.equal(directSync.billing?.status, 'past_due');
  assert.equal(directSync.billing?.planType, 'yearly');
  assert.equal(directSync.billing?.currentPeriodEnd?.toISOString(), periodEndDate.toISOString());
  assert.equal(directSync.signup?.status, 'past_due');
  assert.equal(directSync.signup?.planType, 'yearly');
  assert.equal(directSync.signup?.currentPeriodEnd?.toISOString(), periodEndDate.toISOString());
});

test('Issue #189 R15-1: live Stripe GET on invoice.paid applies confirmed plan change and shortened currentPeriodEnd (Repro 1 & Repro 2), while unmapped-price invoice fallback still protects existing resolved plan', async () => {
  const periodDec = new Date('2027-12-01T00:00:00.000Z');
  const periodJan = new Date('2027-01-01T00:00:00.000Z');
  const periodJanSec = Math.floor(periodJan.getTime() / 1000);
  const staffHeaders = {
    Authorization: 'Bearer staff-token',
    'Content-Type': 'application/json',
  };

  // Repro 1: yearly / past_due / 2027-12-01 -> T+1 invoice.paid with live GET returning active / monthly / 2027-01-01 -> T customer.subscription.updated
  {
    const store = createInMemoryFirestoreAdapter(() => BASE_NOW);
    const tBase = BASE_NOW_SEC + 200;

    await store.syncStripeBillingAtomically({
      mode: 'checkout_completed',
      checkoutSessionId: 'cs_test_r15_1_repro1',
      stripeCustomerId: 'cus_r15_1_r1',
      stripeSubscriptionId: 'sub_r15_1_r1',
      metadataTenantId: 'salon-a',
      planType: 'yearly',
      planTypeResolved: true,
      status: 'past_due',
      trialEnd: null,
      currentPeriodEnd: periodDec,
      cancelAtPeriodEnd: false,
      cancelAt: null,
      subscriptionCreatedAt: BASE_NOW_SEC,
      stripeEventCreated: tBase - 10,
    });

    const mockStripe = createMockStripeClient();
    mockStripe.subscriptions.set('sub_r15_1_r1', {
      id: 'sub_r15_1_r1',
      customerId: 'cus_r15_1_r1',
      status: 'active',
      priceId: TEST_PRICE_MONTHLY,
      trialEnd: null,
      currentPeriodEnd: periodJan,
      cancelAtPeriodEnd: false,
      cancelAt: null,
      createdAtSeconds: BASE_NOW_SEC,
      metadataTenantId: 'salon-a',
      metadataPlanType: 'monthly',
    });

    const app = createPublicApp({
      getStore: () => store,
      stripeClient: mockStripe,
      verifyToken: createTestVerifyToken(),
      now: () => BASE_NOW,
      env: baseEnv(),
      logInfo: () => {},
      logError: () => {},
    });

    const sendSigned = async (eventObj) => {
      const raw = JSON.stringify(eventObj);
      const sig = signStripeWebhookPayload(raw, TEST_WEBHOOK_SECRET, BASE_NOW_SEC);
      return app.request('https://akiume.sagaraka.jp/webhook/stripe', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Stripe-Signature': sig },
        body: raw,
      });
    };

    const paidRes = await sendSigned({
      id: 'evt_r15_1_r1_paid',
      type: 'invoice.paid',
      created: tBase + 1,
      data: {
        object: {
          id: 'in_r15_1_r1_paid',
          customer: 'cus_r15_1_r1',
          subscription: 'sub_r15_1_r1',
          amount_paid: 2980,
          lines: { data: [{ price: { id: TEST_PRICE_MONTHLY } }] },
          subscription_details: { metadata: { tenantId: 'salon-a', planType: 'monthly' } },
        },
      },
    });
    assert.equal(paidRes.status, 200);

    // Older T customer.subscription.updated arrives after T+1 invoice.paid
    const updRes = await sendSigned({
      id: 'evt_r15_1_r1_upd',
      type: 'customer.subscription.updated',
      created: tBase,
      data: {
        object: {
          id: 'sub_r15_1_r1',
          customer: 'cus_r15_1_r1',
          status: 'active',
          created: BASE_NOW_SEC,
          current_period_end: periodJanSec,
          cancel_at_period_end: false,
          cancel_at: null,
          items: { data: [{ price: { id: TEST_PRICE_MONTHLY } }] },
          metadata: { tenantId: 'salon-a', planType: 'monthly' },
        },
      },
    });
    assert.equal(updRes.status, 200);

    const tenant = await store.getTenantBilling('salon-a');
    assert.equal(tenant?.status, 'active');
    assert.equal(tenant?.planType, 'monthly');
    assert.equal(tenant?.currentPeriodEnd?.toISOString(), periodJan.toISOString());
    assert.equal(tenant?.lastStripeEventCreated, tBase + 1);

    const signup = await store.getBillingSignup('cs_test_r15_1_repro1');
    assert.equal(signup?.status, 'active');
    assert.equal(signup?.planType, 'monthly');
    assert.equal(signup?.currentPeriodEnd?.toISOString(), periodJan.toISOString());
    assert.equal(signup?.lastStripeEventCreated, tBase + 1);

    const summary = await (
      await app.request('https://akiume.sagaraka.jp/api/liff/salon-a/admin/billing', { headers: staffHeaders })
    ).json();
    assert.equal(summary.status, 'active');
    assert.equal(summary.planType, 'monthly');
    assert.equal(summary.currentPeriodEnd, periodJan.toISOString());
    assert.equal(summary.canPostSlots, true);
  }

  // Repro 2: yearly / active / 2027-12-01 (with cancelAtPeriodEnd) -> T+1 invoice.paid with live GET returning canceled / yearly / 2027-01-01 -> T customer.subscription.deleted
  {
    const store = createInMemoryFirestoreAdapter(() => BASE_NOW);
    const tBase = BASE_NOW_SEC + 220;

    await store.syncStripeBillingAtomically({
      mode: 'checkout_completed',
      checkoutSessionId: 'cs_test_r15_1_repro2',
      stripeCustomerId: 'cus_r15_1_r2',
      stripeSubscriptionId: 'sub_r15_1_r2',
      metadataTenantId: 'salon-a',
      planType: 'yearly',
      planTypeResolved: true,
      status: 'active',
      trialEnd: null,
      currentPeriodEnd: periodDec,
      cancelAtPeriodEnd: true,
      cancelAt: periodDec,
      subscriptionCreatedAt: BASE_NOW_SEC,
      stripeEventCreated: tBase - 10,
    });

    const mockStripe = createMockStripeClient();
    mockStripe.subscriptions.set('sub_r15_1_r2', {
      id: 'sub_r15_1_r2',
      customerId: 'cus_r15_1_r2',
      status: 'canceled',
      priceId: TEST_PRICE_YEARLY,
      trialEnd: null,
      currentPeriodEnd: periodJan,
      cancelAtPeriodEnd: false,
      cancelAt: periodJan,
      createdAtSeconds: BASE_NOW_SEC,
      metadataTenantId: 'salon-a',
      metadataPlanType: 'yearly',
    });

    const app = createPublicApp({
      getStore: () => store,
      stripeClient: mockStripe,
      verifyToken: createTestVerifyToken(),
      now: () => BASE_NOW,
      env: baseEnv(),
      logInfo: () => {},
      logError: () => {},
    });

    const sendSigned = async (eventObj) => {
      const raw = JSON.stringify(eventObj);
      const sig = signStripeWebhookPayload(raw, TEST_WEBHOOK_SECRET, BASE_NOW_SEC);
      return app.request('https://akiume.sagaraka.jp/webhook/stripe', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Stripe-Signature': sig },
        body: raw,
      });
    };

    const paidRes = await sendSigned({
      id: 'evt_r15_1_r2_paid',
      type: 'invoice.paid',
      created: tBase + 1,
      data: {
        object: {
          id: 'in_r15_1_r2_paid',
          customer: 'cus_r15_1_r2',
          subscription: 'sub_r15_1_r2',
          amount_paid: 29800,
          lines: { data: [{ price: { id: TEST_PRICE_YEARLY } }] },
          subscription_details: { metadata: { tenantId: 'salon-a', planType: 'yearly' } },
        },
      },
    });
    assert.equal(paidRes.status, 200);

    const delRes = await sendSigned({
      id: 'evt_r15_1_r2_del',
      type: 'customer.subscription.deleted',
      created: tBase,
      data: {
        object: {
          id: 'sub_r15_1_r2',
          customer: 'cus_r15_1_r2',
          status: 'canceled',
          created: BASE_NOW_SEC,
          current_period_end: periodJanSec,
          cancel_at_period_end: false,
          cancel_at: null,
          items: { data: [{ price: { id: TEST_PRICE_YEARLY } }] },
          metadata: { tenantId: 'salon-a', planType: 'yearly' },
        },
      },
    });
    assert.equal(delRes.status, 200);

    const tenant = await store.getTenantBilling('salon-a');
    assert.equal(tenant?.status, 'canceled');
    assert.equal(tenant?.planType, 'yearly');
    assert.equal(tenant?.currentPeriodEnd?.toISOString(), periodJan.toISOString());
    assert.equal(tenant?.cancelAtPeriodEnd, false);
    assert.equal(tenant?.cancelAt, null);
    assert.equal(tenant?.lastStripeEventCreated, tBase + 1);

    const signup = await store.getBillingSignup('cs_test_r15_1_repro2');
    assert.equal(signup?.status, 'canceled');
    assert.equal(signup?.planType, 'yearly');
    assert.equal(signup?.currentPeriodEnd?.toISOString(), periodJan.toISOString());
    assert.equal(signup?.cancelAtPeriodEnd, false);
    assert.equal(signup?.cancelAt, null);
    assert.equal(signup?.lastStripeEventCreated, tBase + 1);

    const summary = await (
      await app.request('https://akiume.sagaraka.jp/api/liff/salon-a/admin/billing', { headers: staffHeaders })
    ).json();
    assert.equal(summary.status, 'canceled');
    assert.equal(summary.planType, 'yearly');
    assert.equal(summary.currentPeriodEnd, periodJan.toISOString());
    assert.equal(summary.cancelAtPeriodEnd, false);
    assert.equal(summary.cancelAt, null);
    assert.equal(summary.canPostSlots, false);
  }

  // Control: live GET has unmapped price + null metadataPlanType -> falls back to old monthly invoice price -> liveSubscriptionPlanConfirmed=false -> existing resolved yearly plan stays protected
  {
    const store = createInMemoryFirestoreAdapter(() => BASE_NOW);
    const tBase = BASE_NOW_SEC + 240;

    await store.syncStripeBillingAtomically({
      mode: 'checkout_completed',
      checkoutSessionId: 'cs_test_r15_1_ctrl',
      stripeCustomerId: 'cus_r15_1_ctrl',
      stripeSubscriptionId: 'sub_r15_1_ctrl',
      metadataTenantId: 'salon-a',
      planType: 'yearly',
      planTypeResolved: true,
      status: 'active',
      trialEnd: null,
      currentPeriodEnd: periodDec,
      cancelAtPeriodEnd: false,
      cancelAt: null,
      subscriptionCreatedAt: BASE_NOW_SEC,
      stripeEventCreated: tBase - 10,
    });

    const mockStripe = createMockStripeClient();
    mockStripe.subscriptions.set('sub_r15_1_ctrl', {
      id: 'sub_r15_1_ctrl',
      customerId: 'cus_r15_1_ctrl',
      status: 'active',
      priceId: 'price_unmapped_unknown',
      trialEnd: null,
      currentPeriodEnd: periodDec,
      cancelAtPeriodEnd: false,
      cancelAt: null,
      createdAtSeconds: BASE_NOW_SEC,
      metadataTenantId: 'salon-a',
      metadataPlanType: null,
    });

    const app = createPublicApp({
      getStore: () => store,
      stripeClient: mockStripe,
      verifyToken: createTestVerifyToken(),
      now: () => BASE_NOW,
      env: baseEnv(),
      logInfo: () => {},
      logError: () => {},
    });

    const raw = JSON.stringify({
      id: 'evt_r15_1_ctrl_paid',
      type: 'invoice.paid',
      created: tBase + 1,
      data: {
        object: {
          id: 'in_r15_1_ctrl_paid',
          customer: 'cus_r15_1_ctrl',
          subscription: 'sub_r15_1_ctrl',
          amount_paid: 2980,
          lines: { data: [{ price: { id: TEST_PRICE_MONTHLY } }] },
          subscription_details: { metadata: { tenantId: 'salon-a', planType: 'monthly' } },
        },
      },
    });
    const sig = signStripeWebhookPayload(raw, TEST_WEBHOOK_SECRET, BASE_NOW_SEC);
    const res = await app.request('https://akiume.sagaraka.jp/webhook/stripe', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Stripe-Signature': sig },
      body: raw,
    });
    assert.equal(res.status, 200);

    const tenant = await store.getTenantBilling('salon-a');
    const signup = await store.getBillingSignup('cs_test_r15_1_ctrl');
    assert.equal(tenant?.planType, 'yearly', 'unmapped live GET falling back to monthly invoice must NOT overwrite resolved yearly');
    assert.equal(signup?.planType, 'yearly', 'signup resolved yearly must stay protected');
    assert.equal(tenant?.currentPeriodEnd?.toISOString(), periodDec.toISOString());
    assert.equal(signup?.currentPeriodEnd?.toISOString(), periodDec.toISOString());
  }
});

test('Issue #189 R16-1: same-second invoice.paid with unmapped live GET never overwrites resolved yearly plan with invoice monthly fallback, both when no other field differs and when same_second_conflict re-GET runs', async () => {
  const periodDec = new Date('2027-12-01T00:00:00.000Z');
  const periodDecSec = Math.floor(periodDec.getTime() / 1000);
  const periodNov = new Date('2027-11-01T00:00:00.000Z');
  const cancelAtNov = new Date('2027-11-01T00:00:00.000Z');
  const staffHeaders = {
    Authorization: 'Bearer staff-token',
    'Content-Type': 'application/json',
  };

  // Case 1: exact Round 16 repro — active / yearly / 2027-12-01 -> same-second T unmapped-price customer.subscription.updated -> same-second T invoice.paid (old monthly price, live GET returns unmapped price & 2027-12-01) -> no unnecessary re-GET, yearly preserved everywhere
  {
    const store = createInMemoryFirestoreAdapter(() => BASE_NOW);
    const sameT = BASE_NOW_SEC + 260;

    await store.syncStripeBillingAtomically({
      mode: 'checkout_completed',
      checkoutSessionId: 'cs_test_r16_1_case1',
      stripeCustomerId: 'cus_r16_1_c1',
      stripeSubscriptionId: 'sub_r16_1_c1',
      metadataTenantId: 'salon-a',
      planType: 'yearly',
      planTypeResolved: true,
      status: 'active',
      trialEnd: null,
      currentPeriodEnd: periodDec,
      cancelAtPeriodEnd: false,
      cancelAt: null,
      subscriptionCreatedAt: BASE_NOW_SEC,
      stripeEventCreated: sameT - 10,
    });

    let getCount = 0;
    const mockStripe = {
      ...createMockStripeClient(),
      async getSubscription(subId) {
        getCount += 1;
        return {
          id: subId,
          customerId: 'cus_r16_1_c1',
          status: 'active',
          priceId: 'price_unmapped_unknown',
          trialEnd: null,
          currentPeriodEnd: periodDec,
          cancelAtPeriodEnd: false,
          cancelAt: null,
          createdAtSeconds: BASE_NOW_SEC,
          metadataTenantId: 'salon-a',
          metadataPlanType: null,
        };
      },
    };

    const app = createPublicApp({
      getStore: () => store,
      stripeClient: mockStripe,
      verifyToken: createTestVerifyToken(),
      now: () => BASE_NOW,
      env: baseEnv(),
      logInfo: () => {},
      logError: () => {},
    });

    const sendSigned = async (eventObj) => {
      const raw = JSON.stringify(eventObj);
      const sig = signStripeWebhookPayload(raw, TEST_WEBHOOK_SECRET, BASE_NOW_SEC);
      return app.request('https://akiume.sagaraka.jp/webhook/stripe', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Stripe-Signature': sig },
        body: raw,
      });
    };

    // Same-second T unmapped-price customer.subscription.updated (preserves yearly)
    assert.equal((await sendSigned({
      id: 'evt_r16_1_c1_upd',
      type: 'customer.subscription.updated',
      created: sameT,
      data: {
        object: {
          id: 'sub_r16_1_c1',
          customer: 'cus_r16_1_c1',
          status: 'active',
          created: BASE_NOW_SEC,
          current_period_end: periodDecSec,
          cancel_at_period_end: false,
          cancel_at: null,
          items: { data: [{ price: { id: 'price_unmapped_unknown' } }] },
          metadata: { tenantId: 'salon-a' },
        },
      },
    })).status, 200);

    // Same-second T invoice.paid carrying old monthly price -> live GET returns unmapped price & same active/2027-12-01
    assert.equal((await sendSigned({
      id: 'evt_r16_1_c1_paid',
      type: 'invoice.paid',
      created: sameT,
      data: {
        object: {
          id: 'in_r16_1_c1_paid',
          customer: 'cus_r16_1_c1',
          subscription: 'sub_r16_1_c1',
          amount_paid: 2980,
          lines: { data: [{ price: { id: TEST_PRICE_MONTHLY } }] },
          subscription_details: { metadata: { tenantId: 'salon-a', planType: 'monthly' } },
        },
      },
    })).status, 200);

    assert.equal(getCount, 1, 'Case 1: only initial invoice.paid GET runs (no spurious same_second_conflict re-GET)');

    const tenant = await store.getTenantBilling('salon-a');
    assert.equal(tenant?.status, 'active');
    assert.equal(tenant?.planType, 'yearly');
    assert.equal(tenant?.currentPeriodEnd?.toISOString(), periodDec.toISOString());

    const signup = await store.getBillingSignup('cs_test_r16_1_case1');
    assert.equal(signup?.status, 'active');
    assert.equal(signup?.planType, 'yearly');
    assert.equal(signup?.currentPeriodEnd?.toISOString(), periodDec.toISOString());

    const summary = await (
      await app.request('https://akiume.sagaraka.jp/api/liff/salon-a/admin/billing', { headers: staffHeaders })
    ).json();
    assert.equal(summary.status, 'active');
    assert.equal(summary.planType, 'yearly');
    assert.equal(summary.currentPeriodEnd, periodDec.toISOString());
  }

  // Case 2: real same-second conflict on status + cancelAt + currentPeriodEnd triggers same_second_conflict re-GET (2 GETs total) returning unmapped price -> preserves resolved yearly while applying live GET's new status, currentPeriodEnd, and cancelAt
  {
    const store = createInMemoryFirestoreAdapter(() => BASE_NOW);
    const sameT = BASE_NOW_SEC + 280;

    await store.syncStripeBillingAtomically({
      mode: 'checkout_completed',
      checkoutSessionId: 'cs_test_r16_1_case2',
      stripeCustomerId: 'cus_r16_1_c2',
      stripeSubscriptionId: 'sub_r16_1_c2',
      metadataTenantId: 'salon-a',
      planType: 'yearly',
      planTypeResolved: true,
      status: 'past_due',
      trialEnd: null,
      currentPeriodEnd: periodDec,
      cancelAtPeriodEnd: false,
      cancelAt: null,
      subscriptionCreatedAt: BASE_NOW_SEC,
      stripeEventCreated: sameT,
    });

    let getCount = 0;
    const mockStripe = {
      ...createMockStripeClient(),
      async getSubscription(subId) {
        getCount += 1;
        return {
          id: subId,
          customerId: 'cus_r16_1_c2',
          status: 'active',
          priceId: 'price_unmapped_unknown',
          trialEnd: null,
          currentPeriodEnd: periodNov,
          cancelAtPeriodEnd: false,
          cancelAt: cancelAtNov,
          createdAtSeconds: BASE_NOW_SEC,
          metadataTenantId: 'salon-a',
          metadataPlanType: null,
        };
      },
    };

    const app = createPublicApp({
      getStore: () => store,
      stripeClient: mockStripe,
      verifyToken: createTestVerifyToken(),
      now: () => BASE_NOW,
      env: baseEnv(),
      logInfo: () => {},
      logError: () => {},
    });

    const raw = JSON.stringify({
      id: 'evt_r16_1_c2_paid',
      type: 'invoice.paid',
      created: sameT,
      data: {
        object: {
          id: 'in_r16_1_c2_paid',
          customer: 'cus_r16_1_c2',
          subscription: 'sub_r16_1_c2',
          amount_paid: 2980,
          lines: { data: [{ price: { id: TEST_PRICE_MONTHLY } }] },
          subscription_details: { metadata: { tenantId: 'salon-a', planType: 'monthly' } },
        },
      },
    });
    const sig = signStripeWebhookPayload(raw, TEST_WEBHOOK_SECRET, BASE_NOW_SEC);
    const res = await app.request('https://akiume.sagaraka.jp/webhook/stripe', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Stripe-Signature': sig },
      body: raw,
    });
    assert.equal(res.status, 200);
    assert.equal(getCount, 2, 'Case 2: initial GET + same_second_conflict re-GET both executed');

    const tenant = await store.getTenantBilling('salon-a');
    assert.equal(tenant?.status, 'active');
    assert.equal(tenant?.planType, 'yearly', 'Case 2: resolved yearly preserved through same_second_conflict re-GET');
    assert.equal(tenant?.planTypeResolved, undefined);
    assert.equal(tenant?.currentPeriodEnd?.toISOString(), periodNov.toISOString(), 'Case 2: live GET periodEnd applied');
    assert.equal(tenant?.cancelAtPeriodEnd, true);
    assert.equal(tenant?.cancelAt?.toISOString(), cancelAtNov.toISOString());

    const signup = await store.getBillingSignup('cs_test_r16_1_case2');
    assert.equal(signup?.status, 'active');
    assert.equal(signup?.planType, 'yearly');
    assert.equal(signup?.planTypeResolved, undefined);
    assert.equal(signup?.currentPeriodEnd?.toISOString(), periodNov.toISOString());
    assert.equal(signup?.cancelAtPeriodEnd, true);
    assert.equal(signup?.cancelAt?.toISOString(), cancelAtNov.toISOString());

    const summary = await (
      await app.request('https://akiume.sagaraka.jp/api/liff/salon-a/admin/billing', { headers: staffHeaders })
    ).json();
    assert.equal(summary.status, 'active');
    assert.equal(summary.planType, 'yearly');
    assert.equal(summary.currentPeriodEnd, periodNov.toISOString());
    assert.equal(summary.cancelAtPeriodEnd, true);
    assert.equal(summary.cancelAt, cancelAtNov.toISOString());
  }
});

async function readAdminBilling(store) {
  const app = createPublicApp({ getStore: () => store, verifyToken: createTestVerifyToken(), env: baseEnv() });
  const res = await app.request('/api/liff/salon-a/admin/billing', { headers: { Authorization: 'Bearer staff-token' } });
  assert.equal(res.status, 200);
  return res.json();
}

test('Legacy unbilled records upgrade through Checkout sync and manual linking without losing revisions', async () => {
  const path = 'tenants/salon-a/billing/current';
  const checkoutSessionId = 'cs_test_upgrade001';
  for (const manual of [false, true]) {
    const { store, docs } = createRawHarness([[path, {
      status: 'free_monitor', planType: 'free_monitor', syncRevision: 3, updatedAt: BASE_NOW,
    }]]);
    const legacy = await readAdminBilling(store);
    assert.equal(legacy.canPostSlots, true);
    assert.equal(legacy.hasPortal, false);
    assert.equal(legacy.status, 'unbilled');
    assert.equal(legacy.planType, 'unbilled');
    const event = {
      mode: 'checkout_completed', checkoutSessionId,
      stripeCustomerId: 'cus_fixture', stripeSubscriptionId: 'sub_fixture',
      planType: 'yearly', status: 'trialing', stripeEventCreated: BASE_NOW_SEC,
      metadataTenantId: manual ? null : 'salon-a',
    };
    await store.syncStripeBillingAtomically(event);
    if (manual) {
      assert.equal((await store.linkBillingSignupToTenant(checkoutSessionId, 'salon-a')).status, 'linked');
    }
    const billing = docs.get(path);
    assert.equal(billing.status, 'trialing');
    assert.equal(billing.planType, 'yearly');
    assert.equal(billing.planTypeResolved, undefined);
    assert.equal(billing.syncRevision, 4);
    await store.syncStripeBillingAtomically({ ...event, status: 'past_due', stripeEventCreated: BASE_NOW_SEC - 1 });
    assert.deepEqual(docs.get(path), billing);
  }
});

test('Retired and unknown plans preserve billing restrictions and can be resolved by Stripe', async () => {
  for (const planType of ['monitor', 'unknown']) {
    const record = {
      planType, status: 'past_due', stripeCustomerId: 'cus_fixture', stripeSubscriptionId: 'sub_fixture',
      checkoutSessionId: 'cs_test_upgrade001', createdAt: BASE_NOW, updatedAt: BASE_NOW,
      lastStripeEventCreated: BASE_NOW_SEC, syncRevision: 2,
    };
    const { store } = createRawHarness([
      ['tenants/salon-a/billing/current', record],
      ['billingSignups/cs_test_upgrade001', { ...record, linkedTenantId: 'salon-a' }],
    ]);
    const summary = await readAdminBilling(store);
    assert.equal(summary.status, 'past_due');
    assert.equal(summary.planType, 'unbilled');
    assert.equal(summary.canPostSlots, false);
    assert.equal(summary.hasPortal, true);
    const signup = await store.getBillingSignup(record.checkoutSessionId);
    assert.equal(signup.planType, 'unbilled');
    assert.equal(signup.planTypeResolved, false);
    await store.syncStripeBillingAtomically({
      mode: 'subscription_event', stripeCustomerId: record.stripeCustomerId,
      stripeSubscriptionId: record.stripeSubscriptionId, stripeEventCreated: BASE_NOW_SEC + 1,
      planType: 'monthly', status: 'active',
    });
    assert.equal((await store.getTenantBilling('salon-a')).planType, 'monthly');
    assert.equal((await store.getBillingSignup(record.checkoutSessionId)).planType, 'monthly');
  }
});

test('Unmapped subscription Webhooks keep retired plans neutral in both records and in the admin API', async () => {
  const tenantPath = 'tenants/salon-a/billing/current';
  const signupPath = 'billingSignups/cs_test_retired01';
  for (const [status, sameSecond] of [
    ['active', false], ['trialing', false], ['past_due', false], ['canceled', false], ['past_due', true],
  ]) {
    const record = {
      planType: 'monitor', status: 'active', stripeCustomerId: 'cus_fixture', stripeSubscriptionId: 'sub_fixture',
      checkoutSessionId: 'cs_test_retired01', createdAt: BASE_NOW, updatedAt: BASE_NOW,
      lastStripeEventCreated: sameSecond ? BASE_NOW_SEC : BASE_NOW_SEC - 1, syncRevision: 5,
    };
    const { store, docs } = createRawHarness([
      [tenantPath, record],
      [signupPath, { ...record, linkedTenantId: 'salon-a' }],
    ]);
    const stripeClient = createMockStripeClient();
    stripeClient.subscriptions.set(record.stripeSubscriptionId, {
      id: record.stripeSubscriptionId, customerId: record.stripeCustomerId,
      status, priceId: 'price_retired', metadataPlanType: null, metadataTenantId: 'salon-a',
      trialEnd: null, currentPeriodEnd: null, cancelAtPeriodEnd: false, cancelAt: null,
    });
    const app = createPublicApp({
      getStore: () => store, stripeClient, now: () => BASE_NOW, env: baseEnv(),
      logInfo: () => {}, logError: () => {},
    });
    const postUpdate = async (priceId, created) => {
      const body = JSON.stringify({
        id: `evt_update_${created}`, type: 'customer.subscription.updated', created,
        data: { object: {
          id: record.stripeSubscriptionId, customer: record.stripeCustomerId, status,
          items: { data: [{ price: { id: priceId } }] },
          metadata: { tenantId: 'salon-a', planType: 'monitor' },
        } },
      });
      const res = await app.request('/webhook/stripe', {
        method: 'POST', body,
        headers: {
          'content-type': 'application/json',
          'stripe-signature': signStripeWebhookPayload(body, TEST_WEBHOOK_SECRET, BASE_NOW_SEC),
        },
      });
      assert.equal(res.status, 200);
    };
    await postUpdate('price_retired', BASE_NOW_SEC);
    assert.equal(stripeClient.calls.getSubscription.length, sameSecond ? 1 : 0);
    for (const path of [tenantPath, signupPath]) {
      const saved = docs.get(path);
      assert.equal(saved.status, status);
      assert.equal(saved.planType, 'unbilled');
      assert.equal(saved.planTypeResolved, false);
      assert.equal(saved.syncRevision, 6);
      assert.equal(saved.lastStripeEventCreated, BASE_NOW_SEC);
    }
    const summary = await readAdminBilling(store);
    assert.equal(summary.status, status);
    assert.equal(summary.planType, 'unbilled');
    assert.equal(summary.canPostSlots, status === 'active' || status === 'trialing');
    assert.equal(summary.hasPortal, true);

    const yearly = status === 'trialing' || sameSecond;
    await postUpdate(yearly ? TEST_PRICE_YEARLY : TEST_PRICE_MONTHLY, BASE_NOW_SEC + 1);
    for (const path of [tenantPath, signupPath]) {
      assert.equal(docs.get(path).planType, yearly ? 'yearly' : 'monthly');
      assert.equal(docs.get(path).planTypeResolved, undefined);
    }
    assert.equal((await readAdminBilling(store)).planType, yearly ? 'yearly' : 'monthly');
  }
});

test('An unresolved event reconciles mismatched provisional plans without confirming either price', async () => {
  const checkoutSessionId = 'cs_test_mismatch01';
  const record = {
    stripeCustomerId: 'cus_fixture', stripeSubscriptionId: 'sub_fixture', checkoutSessionId,
    status: 'active', planTypeResolved: false, createdAt: BASE_NOW, updatedAt: BASE_NOW,
  };
  for (const [tenantPlan, signupPlan] of [['monthly', 'unbilled'], ['unbilled', 'monthly']]) {
    const { store } = createRawHarness([
      ['tenants/salon-a/billing/current', { ...record, planType: tenantPlan }],
      [`billingSignups/${checkoutSessionId}`, { ...record, planType: signupPlan, linkedTenantId: 'salon-a' }],
    ]);
    await store.syncStripeBillingAtomically({
      mode: 'subscription_event', stripeCustomerId: record.stripeCustomerId, stripeSubscriptionId: record.stripeSubscriptionId,
      planType: 'monthly', planTypeResolved: false, status: 'past_due', stripeEventCreated: BASE_NOW_SEC,
    });
    for (const saved of [await store.getTenantBilling('salon-a'), await store.getBillingSignup(checkoutSessionId)]) {
      assert.equal(saved.status, 'past_due');
      assert.equal(saved.planType, 'unbilled');
      assert.equal(saved.planTypeResolved, false);
    }
  }
});

test('Manual linking reports and writes only confirmed Stripe plans (dry run and commit)', async () => {
  const checkoutSessionId = 'cs_test_linkplan01';
  for (const [fields, confirmed] of [
    [{ planType: 'monitor' }, null],
    [{ planType: 'monthly', planTypeResolved: false }, null],
    [{ planType: 'unbilled' }, null],
    [{ planType: 'monthly' }, 'monthly'],
    [{ planType: 'yearly', planTypeResolved: true }, 'yearly'],
  ]) {
    const { store } = createRawHarness([[`billingSignups/${checkoutSessionId}`, {
      ...fields, checkoutSessionId, stripeCustomerId: 'cus_fixture', stripeSubscriptionId: 'sub_fixture',
      status: 'active', createdAt: BASE_NOW, updatedAt: BASE_NOW,
    }]]);
    const stripeClient = createMockStripeClient();
    for (const dryRun of [true, false]) {
      const lines = [];
      const code = await runLinkCli(
        ['--session', checkoutSessionId, '--tenant', 'salon-a', ...(dryRun ? ['--dry-run'] : [])],
        {
          store, stripeClient, env: baseEnv(), tenantExists: async () => true,
          stdout: (line) => lines.push(line), stderr: (line) => lines.push(line),
        },
      );
      assert.equal(code, 0);
      assertNoSecretsOrPii(lines);
      const result = JSON.parse(lines.join('\n'));
      assert.equal(result.status, dryRun ? 'dry_run' : 'linked');
      assert.equal(result.planType, confirmed ?? 'unbilled');
      assert.deepEqual(stripeClient.calls.updateSubscriptionMetadata, dryRun ? [] : [{
        subscriptionId: 'sub_fixture',
        metadata: { tenantId: 'salon-a', ...(confirmed && { planType: confirmed }) },
      }]);
    }
    const summary = await readAdminBilling(store);
    assert.equal(summary.planType, confirmed ?? 'unbilled');
    assert.equal(summary.status, 'active');
    assert.equal(summary.canPostSlots, true);
    assert.equal(summary.hasPortal, true);
  }
});

test('Standalone tenant and signup upserts retain provisional plans until confirmation', async () => {
  const store = createInMemoryFirestoreAdapter(() => BASE_NOW);
  const checkoutSessionId = 'cs_test_upsert001';
  const update = async (fields, expectedPlan, resolved) => {
    const input = { stripeSubscriptionId: 'sub_fixture', stripeCustomerId: 'cus_fixture', status: 'active', ...fields };
    const tenant = await store.upsertTenantBilling('salon-a', input);
    const signup = await store.upsertBillingSignup(checkoutSessionId, input);
    assert.equal(tenant.applied, true);
    assert.equal(signup.applied, true);
    for (const saved of [
      tenant.billing, signup.signup, await store.getTenantBilling('salon-a'), await store.getBillingSignup(checkoutSessionId),
    ]) {
      assert.equal(saved.planType, expectedPlan);
      assert.equal(saved.planTypeResolved !== false, resolved);
    }
    assert.equal((await readAdminBilling(store)).planType, resolved ? expectedPlan : 'unbilled');
  };
  await update({ planType: 'monthly', planTypeResolved: false }, 'monthly', false);
  await update({ status: 'past_due' }, 'monthly', false);
  await update({ planType: 'monthly' }, 'monthly', false);
  await update({ planTypeResolved: true }, 'monthly', true);
  await update({ planTypeResolved: false }, 'monthly', false);
  await update({ planType: 'yearly' }, 'yearly', true);
  await update({ planType: 'yearly', planTypeResolved: false }, 'yearly', false);
  await update({ planType: 'yearly', planTypeResolved: true }, 'yearly', true);
});

async function prepareRetiredSubscription({ canceled = false, empty = false } = {}) {
  const checkoutSessionId = 'cs_test_retired02';
  const tenantPath = 'tenants/salon-a/billing/current';
  const signupPath = `billingSignups/${checkoutSessionId}`;
  const paths = [signupPath, tenantPath];
  const record = {
    checkoutSessionId, stripeCustomerId: 'cus_fixture', stripeSubscriptionId: 'sub_fixture',
    planType: 'monitor', status: 'active', lastStripeEventCreated: BASE_NOW_SEC,
    syncRevision: 5, updatedAt: BASE_NOW, legacyOperatorNote: 'preserve',
  };
  const { docs, store, writeBatches } = createRawHarness(empty ? [] : [
    [tenantPath, { ...record, tenantId: 'salon-a' }],
    [signupPath, { ...record, linkedTenantId: 'salon-a', createdAt: BASE_NOW }],
  ]);
  const stripeClient = createMockStripeClient();
  const app = createPublicApp({
    getStore: () => store, stripeClient, now: () => BASE_NOW, env: baseEnv(),
    logInfo: () => {}, logError: () => {},
  });
  const post = async (type, offset, object) => {
    writeBatches.length = 0;
    const body = JSON.stringify({
      id: `evt_fixture_${offset}`, type, created: BASE_NOW_SEC + offset, data: { object },
    });
    const res = await app.request('/webhook/stripe', {
      method: 'POST', body,
      headers: {
        'content-type': 'application/json',
        'stripe-signature': signStripeWebhookPayload(body, TEST_WEBHOOK_SECRET, BASE_NOW_SEC),
      },
    });
    assert.equal(res.status, 200);
  };
  const status = canceled ? 'canceled' : 'past_due';
  const update = (offset) => post(canceled ? 'customer.subscription.deleted' : 'customer.subscription.updated', offset, {
    id: record.stripeSubscriptionId, customer: record.stripeCustomerId, status,
    metadata: { tenantId: 'salon-a', planType: 'monitor' },
    items: { data: [{ price: { id: 'price_retired' } }] },
    trial_end: BASE_NOW_SEC + 1000, current_period_end: BASE_NOW_SEC + 2000,
    cancel_at_period_end: !canceled, cancel_at: canceled ? null : BASE_NOW_SEC + 2000,
  });
  const invoice = async (type, offset, livePrice, linePrice, liveStatus = status) => {
    stripeClient.subscriptions.set(record.stripeSubscriptionId, {
      id: record.stripeSubscriptionId, customerId: record.stripeCustomerId,
      status: liveStatus, priceId: livePrice, metadataTenantId: 'salon-a', metadataPlanType: null,
      trialEnd: null, currentPeriodEnd: BASE_NOW, cancelAtPeriodEnd: false, cancelAt: null,
    });
    await post(type, offset, {
      id: 'in_fixture', subscription: record.stripeSubscriptionId, customer: record.stripeCustomerId,
      subscription_details: { metadata: { tenantId: 'salon-a' } },
      lines: { data: [{ price: { id: linePrice } }] },
    });
  };
  const records = () => paths.map((path) => structuredClone(docs.get(path)));
  const billingWrites = () => writeBatches.map((batch) => batch.filter((path) => paths.includes(path)))
    .filter((batch) => batch.length);
  const fixture = { store, stripeClient, paths, docs, checkoutSessionId, records, billingWrites, post, update, invoice };
  if (empty) return fixture;
  await update(canceled ? 1 : 10);
  for (const saved of records()) {
    assert.equal(saved.status, status);
    assert.equal(saved.planType, 'unbilled');
    assert.equal(saved.planTypeResolved, false);
    assert.equal(saved.syncRevision, 6);
    assert.equal(saved.lastStripeEventCreated, BASE_NOW_SEC + (canceled ? 1 : 10));
  }
  writeBatches.length = 0; // Exclude setup writes from direct adapter assertions.
  return fixture;
}

function assertOnlyPlanBackfilled(fixture, before, planType) {
  assert.deepEqual(fixture.billingWrites(), [fixture.paths], 'one transaction updates both records');
  const expected = before.map((record) => {
    const next = { ...record, planType, syncRevision: record.syncRevision + 1 };
    delete next.planTypeResolved;
    return next;
  });
  assert.deepEqual(fixture.records(), expected);
}

async function assertRetiredPriceIgnored(fixture, before) {
  const { store, stripeClient, checkoutSessionId } = fixture;
  assert.deepEqual(fixture.billingWrites(), []);
  assert.deepEqual(fixture.records(), before);
  const summary = await readAdminBilling(store);
  assert.equal(summary.planType, 'unbilled');
  assert.equal(summary.status, 'past_due');
  assert.equal(summary.canPostSlots, false);
  assert.equal(summary.hasPortal, true);
  await fixture.update(11);
  for (const saved of fixture.records()) {
    assert.equal(saved.planType, 'unbilled');
    assert.equal(saved.planTypeResolved, false);
    assert.equal(saved.lastStripeEventCreated, BASE_NOW_SEC + 11);
  }
  const lines = [];
  const code = await runLinkCli(['--session', checkoutSessionId, '--tenant', 'salon-a'], {
    store, stripeClient, env: baseEnv(), tenantExists: async () => true,
    stdout: (line) => lines.push(line), stderr: (line) => lines.push(line),
  });
  assert.equal(code, 0);
  assert.equal(JSON.parse(lines.join('\n')).planType, 'unbilled');
  assert.deepEqual(stripeClient.calls.updateSubscriptionMetadata, [
    { subscriptionId: 'sub_fixture', metadata: { tenantId: 'salon-a' } },
  ]);
}

for (const type of ['invoice.paid', 'invoice.payment_failed']) {
  test(`${type}: delayed historical price cannot confirm a retired plan or reach Stripe metadata`, async () => {
    const fixture = await prepareRetiredSubscription();
    const { stripeClient } = fixture;
    const before = fixture.records();
    await fixture.invoice(type, 5, 'price_unmapped', TEST_PRICE_YEARLY);
    assert.equal(stripeClient.calls.getSubscription.length, 1);
    await assertRetiredPriceIgnored(fixture, before);

    // A newer invoice still cannot promote a line price when the live subscription is unmapped.
    await fixture.invoice(type, 12, 'price_unmapped', TEST_PRICE_YEARLY);
    for (const saved of fixture.records()) {
      assert.equal(saved.planType, 'unbilled');
      assert.equal(saved.planTypeResolved, false);
    }
  });

  test(`${type}: delayed live price resolves both records without replaying stale state`, async () => {
    const fixture = await prepareRetiredSubscription();
    const before = fixture.records();
    await fixture.invoice(type, 5, TEST_PRICE_MONTHLY, 'price_unmapped');
    assertOnlyPlanBackfilled(fixture, before, 'monthly');
    assert.equal((await readAdminBilling(fixture.store)).planType, 'monthly');
  });

  test(`${type}: only a live price can fill a missing terminal plan, and only once`, async () => {
    const fixture = await prepareRetiredSubscription({ canceled: true });
    const before = fixture.records();
    await fixture.invoice(type, 2, 'price_unmapped', TEST_PRICE_YEARLY);
    assert.deepEqual(fixture.billingWrites(), []);
    assert.deepEqual(fixture.records(), before);
    await fixture.invoice(type, 3, TEST_PRICE_YEARLY, 'price_unmapped');
    assertOnlyPlanBackfilled(fixture, before, 'yearly');
    const summary = await readAdminBilling(fixture.store);
    assert.equal(summary.status, 'canceled');
    assert.equal(summary.planType, 'yearly');
    assert.equal(summary.canPostSlots, false);
    assert.equal(summary.cancelAtPeriodEnd, false);
    assert.equal(summary.cancelAt, null);
    const confirmed = fixture.records();
    await fixture.invoice(type, 4, TEST_PRICE_MONTHLY, TEST_PRICE_MONTHLY);
    assert.deepEqual(fixture.billingWrites(), []);
    assert.deepEqual(fixture.records(), confirmed);
  });
}

test('Delayed Checkout fills the unresolved plan on an existing signup as well as its tenant', async () => {
  const fixture = await prepareRetiredSubscription();
  const before = fixture.records();
  await fixture.store.syncStripeBillingAtomically({
    mode: 'checkout_completed', checkoutSessionId: fixture.checkoutSessionId,
    stripeSubscriptionId: 'sub_fixture', stripeCustomerId: 'cus_fixture', metadataTenantId: 'salon-a',
    planType: 'yearly', status: 'active', stripeEventCreated: BASE_NOW_SEC + 5,
  });
  assertOnlyPlanBackfilled(fixture, before, 'yearly');
});

test('Terminal price backfill cleans dirty cancellation fields and leaves the confirmed side untouched', async () => {
  const fixture = await prepareRetiredSubscription({ canceled: true });
  const [signupPath, tenantPath] = fixture.paths;
  const signup = fixture.docs.get(signupPath);
  signup.cancelAtPeriodEnd = true;
  signup.cancelAt = BASE_NOW;
  const tenant = fixture.docs.get(tenantPath);
  tenant.planType = 'yearly';
  delete tenant.planTypeResolved;
  const [beforeSignup, beforeTenant] = fixture.records();
  await fixture.invoice('invoice.paid', 2, TEST_PRICE_YEARLY, 'price_unmapped');
  assert.deepEqual(fixture.billingWrites(), [[signupPath]]);
  delete beforeSignup.planTypeResolved;
  assert.deepEqual(fixture.records(), [{
    ...beforeSignup, planType: 'yearly', cancelAtPeriodEnd: false, cancelAt: null, syncRevision: 7,
  }, beforeTenant]);
});

for (const type of ['customer.subscription.created', 'customer.subscription.updated', 'customer.subscription.deleted']) {
  test(`${type}: an older subscription price cannot resolve a retired plan`, async () => {
    const fixture = await prepareRetiredSubscription();
    const before = fixture.records();
    const deleted = type === 'customer.subscription.deleted';
    await fixture.post(type, 5, {
      id: 'sub_fixture', customer: 'cus_fixture', status: deleted ? 'canceled' : 'active',
      metadata: { tenantId: 'salon-a' },
      items: { data: [{ price: { id: TEST_PRICE_YEARLY } }] },
    });
    assert.equal(fixture.stripeClient.calls.getSubscription.length, 0);
    if (!deleted) {
      await assertRetiredPriceIgnored(fixture, before);
      return;
    }
    assert.deepEqual(fixture.billingWrites(), [fixture.paths]);
    for (const saved of fixture.records()) {
      assert.equal(saved.status, 'canceled');
      assert.equal(saved.planType, 'unbilled');
      assert.equal(saved.planTypeResolved, false);
      assert.equal(saved.lastStripeEventCreated, BASE_NOW_SEC + 10);
      assert.equal(saved.syncRevision, 7);
      assert.equal(saved.cancelAtPeriodEnd, false);
      assert.equal(saved.cancelAt, null);
      assert.deepEqual(saved.currentPeriodEnd, before[0].currentPeriodEnd);
      assert.deepEqual(saved.trialEnd, before[0].trialEnd);
    }
    const summary = await readAdminBilling(fixture.store);
    assert.equal(summary.status, 'canceled');
    assert.equal(summary.planType, 'unbilled');
    assert.equal(summary.canPostSlots, false);
    assert.equal(summary.hasPortal, true);
  });
}

test('A live subscription lookup can resolve both provisional plans on a delayed subscription event', async () => {
  const fixture = await prepareRetiredSubscription();
  const before = fixture.records();
  await fixture.store.syncStripeBillingAtomically({
    mode: 'subscription_event', stripeSubscriptionId: 'sub_fixture', metadataTenantId: 'salon-a',
    planType: 'monthly', liveSubscriptionPlanConfirmed: true, status: 'active',
    stripeEventCreated: BASE_NOW_SEC + 5,
  });
  assertOnlyPlanBackfilled(fixture, before, 'monthly');
});

test('A subscription price older than either linked record cannot resolve the other provisional plan', async () => {
  for (const laggingIndex of [0, 1]) {
    const fixture = await prepareRetiredSubscription();
    fixture.docs.get(fixture.paths[laggingIndex]).lastStripeEventCreated = BASE_NOW_SEC + 2;
    await fixture.post('customer.subscription.updated', 5, {
      id: 'sub_fixture', customer: 'cus_fixture', status: 'past_due',
      metadata: { tenantId: 'salon-a', planType: 'yearly' },
    });
    for (const saved of fixture.records()) {
      assert.equal(saved.planType, 'unbilled');
      assert.equal(saved.planTypeResolved, false);
    }
  }
});

async function assertPostingStatus(store, expected) {
  const app = createPublicApp({
    getStore: () => store, verifyToken: createTestVerifyToken(), env: baseEnv(), now: () => BASE_NOW,
    enqueueRefill: async () => {}, enqueueAutoClose: async () => {},
  });
  const res = await app.request('/api/liff/salon-a/admin/slots', {
    method: 'POST',
    headers: { Authorization: 'Bearer staff-token', 'Content-Type': 'application/json' },
    body: JSON.stringify({ date: '2026-12-20', time: '16:00', durationMinutes: 60 }),
  });
  assert.equal(res.status, expected);
  if (expected === 402) assert.equal((await res.json()).error, 'billing_suspended');
  assert.equal((await readAdminBilling(store)).canPostSlots, expected === 201);
}

for (const laggingIndex of [0, 1]) {
  const lagging = laggingIndex === 0 ? 'signup' : 'tenant';
  test(`An older active event cannot reopen posting when the ${lagging} clock lags`, async () => {
    for (const type of ['customer.subscription.created', 'customer.subscription.updated', 'invoice.paid', 'invoice.payment_failed']) {
      const fixture = await prepareRetiredSubscription();
      fixture.docs.get(fixture.paths[laggingIndex]).lastStripeEventCreated = BASE_NOW_SEC + 2;
      const before = fixture.records();
      await assertPostingStatus(fixture.store, 402);
      if (type.startsWith('invoice.')) {
        await fixture.invoice(type, 5, 'price_unmapped', TEST_PRICE_YEARLY, 'active');
      } else {
        await fixture.post(type, 5, {
          id: 'sub_fixture', customer: 'cus_fixture', status: 'active',
          metadata: { tenantId: 'salon-a' }, items: { data: [{ price: { id: TEST_PRICE_YEARLY } }] },
        });
      }
      await assertPostingStatus(fixture.store, 402);
      assert.deepEqual(fixture.billingWrites(), [], type);
      assert.deepEqual(fixture.records(), before, type);
    }
  });

  test(`Delayed live invoice and terminal cancellation preserve the ${lagging} lifecycle fields`, async () => {
    const fixture = await prepareRetiredSubscription();
    fixture.docs.get(fixture.paths[laggingIndex]).lastStripeEventCreated = BASE_NOW_SEC + 2;
    const before = fixture.records();
    await fixture.invoice('invoice.paid', 5, TEST_PRICE_MONTHLY, TEST_PRICE_YEARLY, 'active');
    assertOnlyPlanBackfilled(fixture, before, 'monthly');
    await assertPostingStatus(fixture.store, 402);
    await fixture.post('customer.subscription.deleted', 6, {
      id: 'sub_fixture', customer: 'cus_fixture', status: 'canceled',
      metadata: { tenantId: 'salon-a' }, items: { data: [{ price: { id: TEST_PRICE_YEARLY } }] },
    });
    for (const [i, saved] of fixture.records().entries()) {
      assert.equal(saved.status, 'canceled');
      assert.equal(saved.planType, 'monthly');
      assert.equal(saved.cancelAtPeriodEnd, false);
      assert.equal(saved.cancelAt, null);
      assert.deepEqual(saved.currentPeriodEnd, before[i].currentPeriodEnd);
      assert.deepEqual(saved.trialEnd, before[i].trialEnd);
      assert.ok(saved.lastStripeEventCreated >= before[i].lastStripeEventCreated);
    }
  });
}

const checkoutDates = {
  trialEnd: new Date('2027-01-20T00:00:00Z'),
  currentPeriodEnd: new Date('2027-02-20T00:00:00Z'),
  createdAtSeconds: BASE_NOW_SEC,
};

async function sendDelayedCheckout(fixture, priceId, offset = 5, planType = 'yearly') {
  fixture.stripeClient.subscriptions.set('sub_fixture', {
    id: 'sub_fixture', customerId: 'cus_fixture', status: 'past_due', priceId,
    metadataTenantId: 'salon-a', metadataPlanType: null,
    cancelAtPeriodEnd: false, cancelAt: null, ...checkoutDates,
  });
  await fixture.post('checkout.session.completed', offset, {
    id: fixture.checkoutSessionId, customer: 'cus_fixture', subscription: 'sub_fixture',
    mode: 'subscription', metadata: { tenantId: 'salon-a', planType },
  });
}

async function relinkAndCheckPlan(fixture, planType) {
  const lines = [];
  const code = await runLinkCli(['--session', fixture.checkoutSessionId, '--tenant', 'salon-a'], {
    store: fixture.store, stripeClient: fixture.stripeClient, env: baseEnv(), tenantExists: async () => true,
    stdout: (line) => lines.push(line), stderr: (line) => lines.push(line),
  });
  assert.equal(code, 0);
  assert.equal(JSON.parse(lines.join('\n')).planType, planType);
  assert.deepEqual(fixture.stripeClient.calls.updateSubscriptionMetadata, [
    { subscriptionId: 'sub_fixture', metadata: { tenantId: 'salon-a', planType } },
  ]);
  for (const saved of fixture.records()) assert.equal(saved.planType, planType);
}

test('Delayed Checkout uses the existing confirmed price on either side before re-linking', async () => {
  for (const confirmedIndex of [0, 1, null]) {
    for (const signupTime of [10, 11]) {
      for (const priceId of ['price_unmapped', TEST_PRICE_YEARLY]) {
        const fixture = await prepareRetiredSubscription();
        fixture.docs.get(fixture.paths[0]).lastStripeEventCreated = BASE_NOW_SEC + signupTime;
        if (confirmedIndex !== null) {
          const known = fixture.docs.get(fixture.paths[confirmedIndex]);
          known.planType = 'monthly';
          delete known.planTypeResolved;
        }
        await sendDelayedCheckout(fixture, priceId);
        const expectedPlan = confirmedIndex === null ? 'yearly' : 'monthly';
        for (const saved of fixture.records()) {
          assert.equal(saved.planType, expectedPlan);
          assert.equal(saved.planTypeResolved, undefined);
          assert.equal(saved.status, 'past_due');
        }
        await relinkAndCheckPlan(fixture, expectedPlan);
      }
    }
  }
});

test('Delayed Checkout fills missing dates on both existing records exactly once and survives re-linking', async () => {
  for (const [signupTime, tenantTime] of [[10, 8], [10, 10], [2, 10], [10, 2]]) {
    const fixture = await prepareRetiredSubscription();
    const times = [signupTime, tenantTime];
    for (const [i, path] of fixture.paths.entries()) {
      const saved = fixture.docs.get(path);
      saved.lastStripeEventCreated = BASE_NOW_SEC + times[i];
      saved.trialEnd = null;
      saved.currentPeriodEnd = null;
      delete saved.subscriptionCreatedAt;
      saved.checkoutSessionId = null;
    }
    await sendDelayedCheckout(fixture, TEST_PRICE_YEARLY);
    assert.deepEqual(fixture.billingWrites(), [fixture.paths]);
    const after = fixture.records();
    const checkDates = (saved) => {
      assert.equal(saved.checkoutSessionId, fixture.checkoutSessionId);
      assert.equal(saved.subscriptionCreatedAt, BASE_NOW_SEC);
      assert.deepEqual(saved.trialEnd, checkoutDates.trialEnd);
      assert.deepEqual(saved.currentPeriodEnd, checkoutDates.currentPeriodEnd);
      assert.equal(saved.status, 'past_due');
      assert.equal(saved.cancelAtPeriodEnd, true);
      assert.equal(saved.planType, 'yearly');
      assert.equal(saved.planTypeResolved, undefined);
    };
    for (const [i, saved] of after.entries()) {
      checkDates(saved);
      assert.equal(saved.lastStripeEventCreated, BASE_NOW_SEC + times[i]);
      assert.equal(saved.syncRevision, 7);
    }
    await sendDelayedCheckout(fixture, TEST_PRICE_YEARLY, 4);
    assert.deepEqual(fixture.billingWrites(), []);
    assert.deepEqual(fixture.records(), after);
    await relinkAndCheckPlan(fixture, 'yearly');
    fixture.records().forEach(checkDates);
  }
});

test('Delayed Checkout preserves populated dates and never restores cleared terminal dates', async () => {
  for (const canceled of [false, true]) {
    const fixture = await prepareRetiredSubscription({ canceled });
    for (const path of fixture.paths) {
      const saved = fixture.docs.get(path);
      saved.lastStripeEventCreated = BASE_NOW_SEC + 10;
      saved.subscriptionCreatedAt = BASE_NOW_SEC + 1;
      if (canceled) {
        saved.trialEnd = null;
        saved.currentPeriodEnd = null;
      }
    }
    const before = fixture.records();
    await sendDelayedCheckout(fixture, TEST_PRICE_YEARLY);
    assertOnlyPlanBackfilled(fixture, before, 'yearly');
    await sendDelayedCheckout(fixture, TEST_PRICE_YEARLY, 4);
    assert.deepEqual(fixture.billingWrites(), []);
  }
});

async function prepareDivergentBilling(laggingIndex, planType, latestStatus = 'past_due', laggingStatus = 'active') {
  const fixture = await prepareRetiredSubscription({ empty: true });
  const common = {
    stripeCustomerId: 'cus_fixture', stripeSubscriptionId: 'sub_fixture',
    planType, subscriptionCreatedAt: BASE_NOW_SEC,
  };
  const latest = {
    ...common, status: latestStatus, stripeEventCreated: BASE_NOW_SEC + 10,
    trialEnd: new Date(BASE_NOW.getTime() + 500000), currentPeriodEnd: new Date(BASE_NOW.getTime() + 900000),
    cancelAtPeriodEnd: true, cancelAt: new Date(BASE_NOW.getTime() + 800000),
  };
  const lagging = {
    ...common, status: laggingStatus, stripeEventCreated: BASE_NOW_SEC + 2,
    trialEnd: null, currentPeriodEnd: BASE_NOW,
  };
  await fixture.store.upsertTenantBilling('salon-a', {
    ...(laggingIndex === 1 ? lagging : latest), checkoutSessionId: fixture.checkoutSessionId,
  });
  await fixture.store.upsertBillingSignup(fixture.checkoutSessionId, {
    ...(laggingIndex === 0 ? lagging : latest), linkedTenantId: 'salon-a',
  });
  return fixture;
}

for (const laggingIndex of [0, 1]) {
  const lagging = laggingIndex === 0 ? 'signup' : 'tenant';
  for (const kind of ['invoice.payment_failed', 'customer.subscription.updated', 'checkout.session.completed']) {
    test(`Delayed ${kind} advances an active ${lagging} to the saved past_due state until a new payment`, async () => {
      for (const plan of ['monthly', 'unbilled']) {
        const fixture = await prepareDivergentBilling(laggingIndex, plan);
        const latest = fixture.records()[1 - laggingIndex];
        const price = plan === 'monthly' ? TEST_PRICE_MONTHLY : 'price_unmapped';
        if (kind === 'invoice.payment_failed') {
          await fixture.invoice(kind, 5, price, TEST_PRICE_YEARLY);
        } else if (kind === 'customer.subscription.updated') {
          await fixture.update(5);
        } else {
          await sendDelayedCheckout(fixture, price, 5, null);
        }
        await assertPostingStatus(fixture.store, 402);
        assert.deepEqual(fixture.billingWrites(), [[fixture.paths[laggingIndex]]]);
        for (const saved of fixture.records()) {
          for (const key of ['status', 'trialEnd', 'currentPeriodEnd', 'cancelAtPeriodEnd', 'cancelAt',
            'lastStripeEventCreated', 'planType', 'planTypeResolved']) {
            assert.deepEqual(saved[key], latest[key], key);
          }
        }
        await fixture.post('customer.subscription.updated', 12, {
          id: 'sub_fixture', customer: 'cus_fixture', status: 'active',
          metadata: { tenantId: 'salon-a' }, items: { data: [{ price: { id: TEST_PRICE_MONTHLY } }] },
        });
        for (const saved of fixture.records()) {
          assert.equal(saved.status, 'active');
          assert.equal(saved.lastStripeEventCreated, BASE_NOW_SEC + 12);
        }
        await assertPostingStatus(fixture.store, 201);
      }
    });
  }

  test(`A late past_due notification uses the newer active state and confirmed plan for the ${lagging}`, async () => {
    const fixture = await prepareDivergentBilling(laggingIndex, 'monthly', 'active', 'past_due');
    fixture.docs.get(fixture.paths[laggingIndex]).planType = 'yearly';
    await fixture.update(5);
    for (const saved of fixture.records()) {
      assert.equal(saved.status, 'active');
      assert.equal(saved.planType, 'monthly');
      assert.equal(saved.lastStripeEventCreated, BASE_NOW_SEC + 10);
    }
    await assertPostingStatus(fixture.store, 201);
    await fixture.update(6);
    assert.deepEqual(fixture.billingWrites(), []);
  });

  test(`Delayed events cannot revive a canceled subscription when the ${lagging} lags`, async () => {
    for (const statuses of [['canceled', 'active'], ['active', 'canceled']]) {
      const fixture = await prepareDivergentBilling(laggingIndex, 'monthly', ...statuses);
      await fixture.update(5);
      await assertPostingStatus(fixture.store, 402);
      for (const saved of fixture.records()) {
        assert.equal(saved.status, 'canceled');
        assert.equal(saved.cancelAtPeriodEnd, false);
        assert.equal(saved.cancelAt, null);
      }
    }
  });
}

test('Re-linking cannot revive a canceled signup from a newer active tenant on the same subscription', async () => {
  const fixture = await prepareDivergentBilling(0, 'monthly', 'active', 'canceled');
  await relinkAndCheckPlan(fixture, 'monthly');
  for (const saved of fixture.records()) {
    assert.equal(saved.status, 'canceled');
    assert.equal(saved.lastStripeEventCreated, BASE_NOW_SEC + 10);
  }
  await assertPostingStatus(fixture.store, 402);
});

test('Link preview, committed plans and Stripe metadata agree across both billing records', async () => {
  for (const [signupPlan, tenantPlan, signupTime, differentSub, expected, provisional = false] of [
    ['unbilled', 'monthly', 10, false, 'monthly'],
    ['unbilled', 'monthly', 11, false, 'monthly'],
    ['yearly', 'monthly', 10, false, 'monthly'],
    ['yearly', 'monthly', 11, false, 'yearly'],
    ['yearly', 'monthly', 10, true, 'yearly'],
    ['unbilled', 'monthly', 10, true, 'unbilled'],
    ['unbilled', 'unbilled', 10, false, 'unbilled'],
    ['monthly', 'monthly', 10, false, 'unbilled', true],
  ]) {
    const { store, stripeClient, checkoutSessionId, records } = await prepareRetiredSubscription({ empty: true });
    await store.upsertTenantBilling('salon-a', {
      stripeSubscriptionId: differentSub ? 'sub_previous' : 'sub_fixture',
      status: differentSub ? 'canceled' : 'active', planType: tenantPlan, planTypeResolved: !provisional,
      stripeEventCreated: BASE_NOW_SEC + 10, subscriptionCreatedAt: BASE_NOW_SEC - 1,
    });
    await store.upsertBillingSignup(checkoutSessionId, {
      stripeSubscriptionId: 'sub_fixture', stripeCustomerId: 'cus_fixture',
      status: 'active', planType: signupPlan, planTypeResolved: !provisional, stripeEventCreated: BASE_NOW_SEC + signupTime,
      subscriptionCreatedAt: BASE_NOW_SEC,
    });
    const before = records();
    for (const dryRun of [true, false]) {
      const lines = [];
      const code = await runLinkCli(
        ['--session', checkoutSessionId, '--tenant', 'salon-a', ...(dryRun ? ['--dry-run'] : [])],
        { store, stripeClient, env: baseEnv(), tenantExists: async () => true,
          stdout: (line) => lines.push(line), stderr: (line) => lines.push(line) },
      );
      assert.equal(code, 0);
      const result = JSON.parse(lines.join('\n'));
      assert.equal(result.planType, expected);
      if (dryRun) {
        assert.deepEqual(records(), before);
        assert.deepEqual(stripeClient.calls.updateSubscriptionMetadata, []);
      } else {
        for (const saved of records()) {
          assert.equal(saved.planType, expected);
          assert.equal(saved.planTypeResolved === false, expected === 'unbilled');
        }
        assert.deepEqual(stripeClient.calls.updateSubscriptionMetadata, [{
          subscriptionId: 'sub_fixture',
          metadata: { tenantId: 'salon-a', ...(expected !== 'unbilled' && { planType: expected }) },
        }]);
      }
    }
  }
});

for (const [tenantStatus, signupStatus, signupTime, expected, differentSub = false] of [
  ['past_due', 'active', 2, 'past_due'],
  ['active', 'past_due', 2, 'active'],
  ['canceled', 'active', 2, 'canceled'],
  ['active', 'canceled', 2, 'canceled'],
  ['canceled', 'active', 12, 'canceled'],
  ['active', 'past_due', 12, 'past_due'],
  ['past_due', 'active', 12, 'active'],
  ['active', 'past_due', 10, 'past_due'],
  ['canceled', 'active', 2, 'active', true],
]) {
  const contract = differentSub ? 'different subscriptions' : 'same subscription';
  test(`Link status preview: ${tenantStatus} tenant at +10, ${signupStatus} signup at +${signupTime}, ${contract}`, async () => {
    const { store, stripeClient, checkoutSessionId, records, billingWrites } =
      await prepareRetiredSubscription({ empty: true });
    await store.upsertTenantBilling('salon-a', {
      checkoutSessionId: differentSub ? 'cs_test_previous01' : checkoutSessionId,
      stripeSubscriptionId: differentSub ? 'sub_previous' : 'sub_fixture',
      status: tenantStatus, planType: 'monthly',
      stripeEventCreated: BASE_NOW_SEC + 10, subscriptionCreatedAt: BASE_NOW_SEC - 1,
    });
    await store.upsertBillingSignup(checkoutSessionId, {
      stripeSubscriptionId: 'sub_fixture', stripeCustomerId: 'cus_fixture',
      status: signupStatus, planType: 'unbilled',
      stripeEventCreated: BASE_NOW_SEC + signupTime, subscriptionCreatedAt: BASE_NOW_SEC,
    });
    const before = records();
    const writesBefore = billingWrites();
    const expectedPlan = differentSub ? 'unbilled' : 'monthly';
    for (const dryRun of [true, false]) {
      const lines = [];
      const code = await runLinkCli(
        ['--session', checkoutSessionId, '--tenant', 'salon-a', ...(dryRun ? ['--dry-run'] : [])],
        { store, stripeClient, env: baseEnv(), tenantExists: async () => true,
          stdout: (line) => lines.push(line), stderr: (line) => lines.push(line) },
      );
      assert.equal(code, 0);
      const result = JSON.parse(lines.join('\n'));
      assert.equal(result.status, dryRun ? 'dry_run' : 'linked');
      assert.equal(result.billingStatus, expected);
      assert.equal(result.planType, expectedPlan);
      if (dryRun) {
        assert.deepEqual(billingWrites(), writesBefore);
        assert.deepEqual(records(), before);
        assert.deepEqual(stripeClient.calls.updateSubscriptionMetadata, []);
      }
    }
    for (const saved of records()) {
      assert.equal(saved.status, expected);
      assert.equal(saved.planType, expectedPlan);
      assert.equal(saved.lastStripeEventCreated, BASE_NOW_SEC + (differentSub ? signupTime : Math.max(10, signupTime)));
    }
    assert.deepEqual(stripeClient.calls.updateSubscriptionMetadata, [{
      subscriptionId: 'sub_fixture',
      metadata: { tenantId: 'salon-a', ...(!differentSub && { planType: 'monthly' }) },
    }]);
    assert.equal((await readAdminBilling(store)).status, expected);
    await assertPostingStatus(store, expected === 'active' ? 201 : 402);
  });
}

function prepareRawLink(signupFields, tenantFields) {
  const checkoutSessionId = 'cs_test_rawlink01';
  const signupPath = `billingSignups/${checkoutSessionId}`;
  const tenantPath = 'tenants/salon-a/billing/current';
  const common = {
    checkoutSessionId, stripeCustomerId: 'cus_fixture', stripeSubscriptionId: 'sub_fixture',
    status: 'active', lastStripeEventCreated: BASE_NOW_SEC, updatedAt: BASE_NOW,
  };
  const signupExtras = { legacyOperatorNote: 'signup', signupOnly: { flags: [false, true] } };
  const tenantExtras = { legacyOperatorNote: 'tenant', tenantOnly: { count: 0, note: null } };
  const { docs, store, writeBatches } = createRawHarness([
    [signupPath, { ...common, ...signupExtras, createdAt: BASE_NOW, syncRevision: 4, ...signupFields }],
    [tenantPath, { ...common, ...tenantExtras, tenantId: 'salon-a', syncRevision: 8, ...tenantFields }],
  ]);
  const link = async (expectedStatus, attempt = 1) => {
    const result = await store.linkBillingSignupToTenant(checkoutSessionId, 'salon-a');
    assert.equal(result.status, expectedStatus);
    assert.deepEqual(writeBatches[attempt - 1], [signupPath, tenantPath]);
    const signup = docs.get(signupPath);
    const tenant = docs.get(tenantPath);
    assert.equal(signup.syncRevision, 4 + attempt);
    assert.equal(tenant.syncRevision, 8 + attempt);
    assert.deepEqual(signup, { ...result.signup, ...signupExtras });
    assert.deepEqual(tenant, { ...result.billing, ...tenantExtras });
    for (const model of [result.signup, result.billing]) {
      for (const key of ['legacyOperatorNote', 'signupOnly', 'tenantOnly']) assert.equal(Object.hasOwn(model, key), false);
    }
    return [signup, tenant];
  };
  return { link, checkoutSessionId, rawSignup: docs.get(signupPath) };
}

test('Raw link preserves both documents when recovering a missing session ID and an unknown or absent plan', async () => {
  for (const plan of [{}, { planType: 'retired' }]) {
    const { link, checkoutSessionId, rawSignup } = prepareRawLink(
      { ...plan, subscriptionCreatedAt: -1, lastStripeEventId: 'invalid' },
      { checkoutSessionId: null, stripeSubscriptionId: null, status: 'unbilled', planType: 'unbilled',
        subscriptionCreatedAt: BASE_NOW_SEC - 99, lastStripeEventId: 'evt_previous01' },
    );
    delete rawSignup.checkoutSessionId;
    for (const raw of await link('linked')) {
      assert.equal(raw.checkoutSessionId, checkoutSessionId);
      assert.equal(raw.planType, 'unbilled');
      assert.equal(raw.planTypeResolved, false);
      assert.equal(Object.hasOwn(raw, 'lastStripeEventId'), false);
      assert.equal(Object.hasOwn(raw, 'subscriptionCreatedAt'), false);
    }
  }
});

test('Raw link retains document-specific fields on repeat linking and fills missing period data', async () => {
  const { link } = prepareRawLink(
    { planType: 'monthly', currentPeriodEnd: null, lastStripeEventId: 'evt_signup001' },
    { planType: 'monthly', currentPeriodEnd: BASE_NOW, lastStripeEventId: 'evt_tenant001' },
  );
  for (const [status, attempt] of [['linked', 1], ['already_linked_same_tenant', 2]]) {
    const [signup, tenant] = await link(status, attempt);
    assert.equal(signup.lastStripeEventId, 'evt_signup001');
    assert.equal(Object.hasOwn(tenant, 'lastStripeEventId'), false);
    assert.deepEqual(signup.currentPeriodEnd, BASE_NOW);
    assert.deepEqual(tenant.currentPeriodEnd, BASE_NOW);
  }
});

test('Raw link replaces the old canceled subscription without inheriting its managed fields', async () => {
  const { link, checkoutSessionId } = prepareRawLink(
    { planType: 'yearly', subscriptionCreatedAt: BASE_NOW_SEC },
    { stripeSubscriptionId: 'sub_previous', checkoutSessionId: 'cs_test_previous01',
      status: 'canceled', planType: 'monthly', planTypeResolved: false, subscriptionCreatedAt: BASE_NOW_SEC - 50,
      lastStripeEventId: 'evt_previous01', lastStripeEventCreated: BASE_NOW_SEC + 10,
      cancelAt: BASE_NOW, cancelAtPeriodEnd: true, trialEnd: BASE_NOW, currentPeriodEnd: BASE_NOW },
  );
  for (const raw of await link('linked')) {
    assert.equal(raw.stripeSubscriptionId, 'sub_fixture');
    assert.equal(raw.checkoutSessionId, checkoutSessionId);
    assert.equal(raw.status, 'active');
    assert.equal(raw.planType, 'yearly');
    assert.equal(raw.subscriptionCreatedAt, BASE_NOW_SEC);
    assert.equal(raw.lastStripeEventCreated, BASE_NOW_SEC);
    assert.equal(raw.cancelAtPeriodEnd, false);
    for (const key of ['cancelAt', 'trialEnd', 'currentPeriodEnd']) assert.equal(raw[key], null);
    for (const key of ['lastStripeEventId', 'planTypeResolved']) assert.equal(Object.hasOwn(raw, key), false);
  }
});

test('Raw link removes provisional flags from either side when the other document confirms the plan', async () => {
  const known = { planType: 'monthly' };
  const pending = { planType: 'unbilled', planTypeResolved: false };
  for (const [signup, tenant] of [[known, pending], [pending, known]]) {
    const { link } = prepareRawLink(signup, tenant);
    for (const raw of await link('linked')) {
      assert.equal(raw.planType, 'monthly');
      assert.equal(Object.hasOwn(raw, 'planTypeResolved'), false);
    }
  }
});
