import fs from 'node:fs';
import path from 'node:path';
import { test, expect } from '@playwright/test';
import {
  assertLiffActionUri,
  assertNoPiiInPushLog,
  createStagingE2eClient,
  extractTextsFromMessages,
  extractUrisFromMessages,
  loadE2eConfig,
  pickSafeE2eSlotPlan,
  shiftJstDate,
  signE2ePayload,
  todayJst,
} from './helpers/liff-test-client.mjs';

// Disable Playwright trace recording for this authenticated suite so signed e2e.* Bearer tokens
// in Authorization headers and mocked sdk.js responses are never persisted on failure.
test.use({ trace: 'off' });

const CUSTOMER_A = {
  userId: 'Ue2e_cust_a',
  name: 'E2Eテスト花子',
  visitType: 'returning',
};

const CUSTOMER_B = {
  userId: 'Ue2e_cust_b',
  name: 'E2Eテスト太郎',
  visitType: 'new',
};

const CUSTOMER_C = {
  userId: 'Ue2e_cust_c',
  name: 'E2Eテスト美咲',
  visitType: 'returning',
};

// Positive-control customer used only if JST midnight rolls over between Slot 1 and Slot 2.
const CUSTOMER_D = {
  userId: 'Ue2e_cust_d',
  name: 'E2Eテスト健太',
  visitType: 'new',
};

const ALL_FLEX_BANDS = [
  'weekday_morning',
  'weekday_afternoon',
  'weekday_evening',
  'holiday_morning',
  'holiday_afternoon',
  'holiday_evening',
];

const VISUAL_BREAKPOINTS = [
  { label: '390x844', width: 390, height: 844 },
  { label: '1280x800', width: 1280, height: 800 },
];

const FLEX_WAITLIST_TTL_MS = 60 * 86_400_000;
const CLOCK_SKEW_SYNC_THRESHOLD_MS = 60_000;
const clockInstalledPages = new WeakSet();

async function syncBrowserClockIfSkewed(page, client) {
  if (Math.abs(client.getServerClockOffsetMs()) <= CLOCK_SKEW_SYNC_THRESHOLD_MS) {
    return;
  }
  const targetTime = client.serverNow();
  if (!clockInstalledPages.has(page)) {
    await page.clock.install({ time: targetTime });
    clockInstalledPages.add(page);
  } else {
    await page.clock.setSystemTime(targetTime);
  }
}

function attachRuntimeCollectors(page) {
  const consoleErrors = [];
  const pageErrors = [];
  const httpErrors = [];
  const failedRequests = [];

  const onConsole = (msg) => {
    if (msg.type() === 'error') {
      consoleErrors.push(msg.text());
    }
  };

  const onPageError = (error) => {
    pageErrors.push(error?.message ?? String(error));
  };

  const onResponse = (response) => {
    const status = response.status();
    if (status >= 400) {
      httpErrors.push(`${status} ${response.url()}`);
    }
  };

  const onRequestFailed = (request) => {
    const errorText = request.failure()?.errorText ?? 'unknown';
    failedRequests.push(`${request.url()} (${errorText})`);
  };

  page.on('console', onConsole);
  page.on('pageerror', onPageError);
  page.on('response', onResponse);
  page.on('requestfailed', onRequestFailed);

  return {
    consoleErrors,
    pageErrors,
    httpErrors,
    failedRequests,
    dispose() {
      page.off('console', onConsole);
      page.off('pageerror', onPageError);
      page.off('response', onResponse);
      page.off('requestfailed', onRequestFailed);
    },
  };
}

function assertNoRuntimeErrors(collectors, label) {
  expect(collectors.consoleErrors, `${label}: console.error must be empty`).toEqual([]);
  expect(collectors.pageErrors, `${label}: pageerror must be empty`).toEqual([]);
  expect(collectors.httpErrors, `${label}: HTTP 4xx/5xx responses must be empty`).toEqual([]);
  expect(collectors.failedRequests, `${label}: failed network requests must be empty`).toEqual([]);
}

async function waitForLiffReady(page) {
  await expect(page.locator('.loading-card')).toHaveCount(0, { timeout: 20_000 });
  await page.evaluate(async () => {
    if (document.fonts && typeof document.fonts.ready?.then === 'function') {
      await document.fonts.ready;
    }
    await new Promise((resolve) => requestAnimationFrame(() => resolve()));
  });
}

function logHasUriParam(log, key, value) {
  const uris = extractUrisFromMessages(log?.messages ?? []);
  return uris.some((rawUri) => {
    try {
      const parsed = new URL(rawUri);
      return parsed.searchParams.get(key) === value;
    } catch {
      return false;
    }
  });
}

function logHasTextContaining(log, needle) {
  const texts = extractTextsFromMessages(log?.messages ?? []);
  return texts.some((txt) => txt.includes(needle));
}

async function gotoLiff(page, client, query, label) {
  const targetUrl = await client.buildLiffUrl(query);
  const response = await page.goto(targetUrl, { waitUntil: 'load' });
  await client.assertPageOrigin(page, label);
  await waitForLiffReady(page);
  return response;
}

async function assertAdminToCustomerTitle(page, buttonName) {
  await expect(page).toHaveTitle('キャンセル待ち | refill-ai');
  const adminDocument = await page.evaluateHandle(() => document);
  await page.getByRole('button', { name: buttonName, exact: true }).click();
  await expect(page).toHaveURL(/\?tab=register$/);
  await expect(page).toHaveTitle('キャンセル待ち | アキウメ');
  await expect(page.getByRole('heading', { name: 'キャンセル待ち', exact: true })).toBeVisible();
  expect(await adminDocument.evaluate((original) => original === document)).toBe(true);
  await adminDocument.dispose();
}

async function holdAdminMenusDuring(page, whilePending) {
  const menuPath = /\/admin\/menus$/;
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  let menuReads = 0;
  const holdMenuResponse = async (route) => {
    menuReads += 1;
    const response = await route.fetch();
    started.resolve();
    await release.promise;
    await route.fulfill({ response });
  };
  await page.route(menuPath, holdMenuResponse);
  try {
    await page.getByRole('tab', { name: 'メニュー管理' }).click();
    await started.promise;
    await whilePending();
    const responsePromise = page.waitForResponse((res) => menuPath.test(res.url()) && res.request().method() === 'GET');
    release.resolve();
    const response = await responsePromise;
    expect(response.ok()).toBe(true);
    await response.finished();
    await page.waitForLoadState('networkidle');
    expect(menuReads).toBe(1);
  } finally {
    release.resolve();
    await page.unroute(menuPath, holdMenuResponse);
  }
}

function assertValidSixtyDayExpiry(flexWaitlist, label, serverReferenceMs = null) {
  expect(flexWaitlist, `${label}: flexWaitlist must exist`).toBeTruthy();
  const updatedMs = Date.parse(flexWaitlist.updatedAt);
  const expiresMs = Date.parse(flexWaitlist.expiresAt);
  expect(Number.isFinite(updatedMs), `${label}: updatedAt must be valid ISO timestamp`).toBe(true);
  expect(Number.isFinite(expiresMs), `${label}: expiresAt must be valid ISO timestamp`).toBe(true);
  expect(expiresMs - updatedMs, `${label}: expiresAt must be updatedAt + 60 days`).toBe(FLEX_WAITLIST_TTL_MS);

  const expectedFromUpdatedAt = shiftJstDate(todayJst(new Date(updatedMs)), 60);
  expect(
    flexWaitlist.expiresAtDate,
    `${label}: expiresAtDate must match JST updatedAt + 60 days`,
  ).toBe(expectedFromUpdatedAt);

  if (typeof serverReferenceMs === 'number' && Number.isFinite(serverReferenceMs)) {
    expect(
      Math.abs(updatedMs - serverReferenceMs),
      `${label}: updatedAt must reflect actual server time (not frozen)`,
    ).toBeLessThanOrEqual(15_000);

    // Compute expected JST expiry directly from the server Date header at extend time.
    // Allow +/-2s tolerance only across an exact JST midnight boundary due to 1s HTTP Date rounding.
    const validExpectedDates = new Set([
      shiftJstDate(todayJst(new Date(serverReferenceMs)), 60),
      shiftJstDate(todayJst(new Date(serverReferenceMs - 2_000)), 60),
      shiftJstDate(todayJst(new Date(serverReferenceMs + 2_000)), 60),
    ]);
    expect(
      validExpectedDates.has(flexWaitlist.expiresAtDate),
      `${label}: expiresAtDate (${flexWaitlist.expiresAtDate}) must match server Date + 60 JST days`,
    ).toBe(true);
  }
}

async function runFlexWaitlistLifecycle(page, client, { customer, menuId, displayName }) {
  const collectors = attachRuntimeCollectors(page);
  await syncBrowserClockIfSkewed(page, client);
  await client.installLiffMock(page, { userId: customer.userId, displayName });
  await gotoLiff(page, client, '?tab=register&mode=flex', `${displayName} flex register`);

  await page.locator('#profile-customer-name').fill(customer.name);
  await page.locator(`button[data-visit-type="${customer.visitType}"]`).click();
  await page.locator(`button.choice-card[data-menu-id="${menuId}"]`).click();
  for (const band of ALL_FLEX_BANDS) {
    const bandBtn = page.locator(`button.flex-band-btn[data-band="${band}"]`);
    await bandBtn.click();
    await expect(bandBtn).toHaveAttribute('aria-pressed', 'true');
  }
  await page.getByRole('button', { name: 'この内容で待つ' }).click();
  await expect(page.locator('.banner-success')).toContainText('ゆる登録を保存しました');
  await page.waitForLoadState('networkidle');

  const meInitial = await client.apiFetch('/me', { userId: customer.userId, expectStatus: 200 });
  const initialFlex = meInitial.json.flexWaitlist;
  expect(initialFlex?.bands, `${displayName}: initial flex must have 6 bands`).toHaveLength(6);
  assertValidSixtyDayExpiry(initialFlex, `${displayName} initial registration`, client.serverNow().getTime());

  // Ensure server time advances strictly past initialFlex.updatedAt (and past 1s HTTP Date resolution)
  // before extending so stale updatedAt/expiresAt bugs are guaranteed to fail strict `>` assertions.
  await sleep(1_100);

  // Switch to Manage tab and extend 60 days
  await page.getByRole('tab', { name: /確認・解除/ }).click();
  const flexCard = page.locator('[data-flex-waitlist-card="true"]');
  await expect(flexCard).toBeVisible();

  const extendResponsePromise = page.waitForResponse(
    (res) => res.url().includes('/flex-waitlist/extend') && res.request().method() === 'POST',
  );
  await flexCard.getByRole('button', { name: '延長（今日から60日）' }).click();
  const extendResponse = await extendResponsePromise;
  expect(extendResponse.status(), `${displayName}: extend API must return 200`).toBe(200);
  const extendHeaders = extendResponse.headers();
  const extendServerDateMs = extendHeaders.date && Number.isFinite(Date.parse(extendHeaders.date))
    ? Date.parse(extendHeaders.date)
    : client.serverNow().getTime();
  const extendPayload = await extendResponse.json();
  await expect(page.locator('.banner-success')).toContainText('ゆる登録の有効期限を');
  await page.waitForLoadState('networkidle');

  const extendedFlex = extendPayload?.flexWaitlist;
  assertValidSixtyDayExpiry(extendedFlex, `${displayName} extend API response`, extendServerDateMs);
  expect(
    extendedFlex.version,
    `${displayName}: extend must increment flexWaitlist version`,
  ).toBe(initialFlex.version + 1);
  expect(
    Date.parse(extendedFlex.updatedAt),
    `${displayName}: extend must strictly advance updatedAt`,
  ).toBeGreaterThan(Date.parse(initialFlex.updatedAt));
  expect(
    Date.parse(extendedFlex.expiresAt),
    `${displayName}: extend must strictly advance expiresAt`,
  ).toBeGreaterThan(Date.parse(initialFlex.expiresAt));

  const meExtended = await client.apiFetch('/me', { userId: customer.userId, expectStatus: 200 });
  expect(meExtended.json.flexWaitlist?.bands).toHaveLength(6);
  expect(meExtended.json.flexWaitlist?.updatedAt).toBe(extendedFlex.updatedAt);
  expect(meExtended.json.flexWaitlist?.expiresAt).toBe(extendedFlex.expiresAt);
  expect(meExtended.json.flexWaitlist?.expiresAtDate).toBe(extendedFlex.expiresAtDate);
  expect(meExtended.json.flexWaitlist?.version).toBe(extendedFlex.version);
  assertValidSixtyDayExpiry(meExtended.json.flexWaitlist, `${displayName} /me after extend`, extendServerDateMs);

  // Cancel via ?flex=stop URL
  await gotoLiff(page, client, '?flex=stop', `${displayName} ?flex=stop`);
  await expect(page.locator('[data-flex-stop-view="confirm"]')).toBeVisible();
  await page.getByRole('button', { name: '止める' }).click();
  await expect(page.locator('[data-flex-stop-view="stopped"]')).toBeVisible();
  await page.waitForLoadState('networkidle');

  const meStopped = await client.apiFetch('/me', { userId: customer.userId, expectStatus: 200 });
  expect(meStopped.json.flexWaitlist, `${displayName}: ?flex=stop must delete flex waitlist`).toBeNull();

  // Re-register all 6 bands via UI
  await page.getByRole('button', { name: 'キャンセル待ち画面を開く' }).click();
  await page.locator('button[data-register-mode="flex"]').click();
  for (const band of ALL_FLEX_BANDS) {
    await page.locator(`button.flex-band-btn[data-band="${band}"]`).click();
  }
  await page.getByRole('button', { name: 'この内容で待つ' }).click();
  await expect(page.locator('.banner-success')).toContainText('ゆる登録を保存しました');
  await page.waitForLoadState('networkidle');

  assertNoRuntimeErrors(collectors, `${displayName} flex lifecycle`);
  collectors.dispose();

  const meReRegistered = await client.apiFetch('/me', { userId: customer.userId, expectStatus: 200 });
  expect(meReRegistered.json.flexWaitlist?.bands).toHaveLength(6);
  expect(meReRegistered.json.profile?.menuId).toBe(menuId);
  assertValidSixtyDayExpiry(meReRegistered.json.flexWaitlist, `${displayName} re-registration`, client.serverNow().getTime());
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

test.describe.serial('Staging multi-actor E2E flow & LIFF visual verification', () => {
  /** @type {ReturnType<typeof createStagingE2eClient>} */
  let client;
  /** @type {ReturnType<typeof pickSafeE2eSlotPlan>} */
  let slotPlan;
  /** @type {string} */
  let expectedLiffId = '';
  /** @type {string[]} */
  let allPiiValues = [];
  /** @type {string[]} */
  let allUserIds = [];

  /** @type {{ id: string, name: string } | null} */
  let menu1 = null;
  /** @type {{ id: string, name: string } | null} */
  let menu2 = null;
  /** @type {string} */
  let slot1Id = '';
  /** @type {string} */
  let slot2Id = '';
  /** @type {string} */
  let slot3Id = '';
  /** @type {string} */
  let appCId = '';
  /** @type {string} */
  let flexNotifiedJstDateB = '';

  test.beforeAll(async () => {
    test.setTimeout(90_000);
    const config = loadE2eConfig();
    client = createStagingE2eClient(config);

    await client.resolveEffectiveBaseUrl();
    slotPlan = pickSafeE2eSlotPlan(client.serverNow());
    allUserIds = [
      config.staffUserId,
      CUSTOMER_A.userId,
      CUSTOMER_B.userId,
      CUSTOMER_C.userId,
      CUSTOMER_D.userId,
    ];
    allPiiValues = [
      CUSTOMER_A.name,
      CUSTOMER_B.name,
      CUSTOMER_C.name,
      CUSTOMER_D.name,
      ...allUserIds,
    ];

    const resetResult = await client.resetTenant();
    expect(resetResult.ok).toBe(true);
    expect(resetResult.tenantId).toBe(config.tenantId);

    const cfgRes = await client.apiFetch('/config', { expectStatus: 200 });
    expect(typeof cfgRes.json?.liffId).toBe('string');
    expectedLiffId = cfgRes.json.liffId;
  });

  test.afterAll(async () => {
    test.setTimeout(90_000);
    if (client) {
      await client.resetTenant();
    }
  });

  test('1. Auth and authorization boundaries (401 unauthenticated, 403 non-staff, 401 protected tenant)', async ({
    page,
  }) => {
    test.setTimeout(60_000);
    const { config } = client;

    // Unauthenticated API requests -> 401
    const unauthMe = await client.apiFetch('/me');
    expect(unauthMe.status, 'Unauthenticated GET /me must return 401').toBe(401);

    const unauthSummary = await client.apiFetch('/admin/summary');
    expect(unauthSummary.status, 'Unauthenticated GET /admin/summary must return 401').toBe(401);

    const unauthReset = await client.apiFetch('/_e2e/reset', { method: 'POST' });
    expect(unauthReset.status, 'Unauthenticated POST /_e2e/reset must return 401').toBe(401);

    // Tampered e2e token -> 401
    const validToken = client.issueToken(CUSTOMER_A.userId);
    const tamperedToken = `${validToken.slice(0, -4)}AAAA`;
    const tamperedRes = await client.apiFetch('/me', { token: tamperedToken });
    expect(tamperedRes.status, 'Tampered e2e token must return 401').toBe(401);

    // Non-staff customer -> 403 on /admin/* and /_e2e/*
    const custAdminSummary = await client.apiFetch('/admin/summary', { userId: CUSTOMER_A.userId });
    expect(custAdminSummary.status, 'Non-staff GET /admin/summary must return 403').toBe(403);

    const custAdminMenus = await client.apiFetch('/admin/menus', { userId: CUSTOMER_A.userId });
    expect(custAdminMenus.status, 'Non-staff GET /admin/menus must return 403').toBe(403);

    const custReset = await client.apiFetch('/_e2e/reset', {
      method: 'POST',
      userId: CUSTOMER_A.userId,
    });
    expect(custReset.status, 'Non-staff POST /_e2e/reset must return 403').toBe(403);

    const custPushLogs = await client.apiFetch('/_e2e/push-logs', { userId: CUSTOMER_A.userId });
    expect(custPushLogs.status, 'Non-staff GET /_e2e/push-logs must return 403').toBe(403);

    const custTrigger = await client.apiFetch('/_e2e/trigger', {
      method: 'POST',
      userId: CUSTOMER_A.userId,
      body: { action: 'slot-auto-close', slotId: 'slot-dummy' },
    });
    expect(custTrigger.status, 'Non-staff POST /_e2e/trigger must return 403').toBe(403);

    // Protected / other tenant (demo-salon) with E2E test tokens -> 401
    const staffTokenForTestTenant = client.issueToken(config.staffUserId);
    const crossTenantMe = await client.apiFetch('/api/liff/demo-salon/me', {
      token: staffTokenForTestTenant,
    });
    expect(crossTenantMe.status, 'E2E token against demo-salon /me must return 401').toBe(401);

    const crossTenantAdmin = await client.apiFetch('/api/liff/demo-salon/admin/summary', {
      token: staffTokenForTestTenant,
    });
    expect(crossTenantAdmin.status, 'E2E token against demo-salon /admin/summary must return 401').toBe(401);

    const nowSec = Math.floor(client.serverNow().getTime() / 1000);
    const forgedDemoToken = signE2ePayload({
      secret: config.authSecret,
      payload: {
        sub: config.staffUserId,
        tenantId: 'demo-salon',
        iat: nowSec,
        exp: nowSec + 300,
      },
    });
    const forgedDemoRes = await client.apiFetch('/api/liff/demo-salon/me', {
      token: forgedDemoToken,
    });
    expect(forgedDemoRes.status, 'Signed demo-salon e2e token must return 401').toBe(401);

    const demoE2eReset = await client.apiFetch('/api/liff/demo-salon/_e2e/reset', {
      method: 'POST',
      token: staffTokenForTestTenant,
    });
    expect(demoE2eReset.status, 'POST /api/liff/demo-salon/_e2e/reset must return 404').toBe(404);

    // Real LIFF admin page for non-staff renders staff-ID fallback (never dashboard)
    await page.setViewportSize({ width: 390, height: 844 });
    const collectors = attachRuntimeCollectors(page);
    await syncBrowserClockIfSkewed(page, client);
    await client.installLiffMock(page, { userId: CUSTOMER_A.userId, displayName: 'Customer A' });
    await gotoLiff(page, client, '?tab=register', 'Non-staff customer LIFF view');
    await expect(page).toHaveTitle('キャンセル待ち | アキウメ');
    await gotoLiff(page, client, '?view=admin', 'Non-staff admin LIFF view');
    await expect(page.getByRole('heading', { name: 'スタッフ権限が未登録です' })).toBeVisible();
    await assertAdminToCustomerTitle(page, 'お客さま画面へ戻る');
    assertNoRuntimeErrors(collectors, 'Non-staff admin LIFF view');
    collectors.dispose();
  });

  test('2. Profile registration (0-menu free-text mode) and staff menu management (add, price, active toggle)', async ({
    page,
  }) => {
    test.setTimeout(90_000);
    await page.setViewportSize({ width: 390, height: 844 });

    // Confirm 0 menus initially
    const initialConfig = await client.apiFetch('/config', { expectStatus: 200 });
    expect(initialConfig.json.hasMenus).toBe(false);
    expect(initialConfig.json.menus).toEqual([]);

    // Customer A registers profile + waitlist in 0-menu free-text mode via real LIFF
    const custCollectors = attachRuntimeCollectors(page);
    await syncBrowserClockIfSkewed(page, client);
    await client.installLiffMock(page, { userId: CUSTOMER_A.userId, displayName: 'Customer A' });
    await gotoLiff(page, client, '?tab=register', 'Customer A 0-menu registration');

    await expect(page.locator('#profile-free-text')).toBeVisible();
    await page.locator('#profile-customer-name').fill(CUSTOMER_A.name);
    await page.locator(`button[data-visit-type="${CUSTOMER_A.visitType}"]`).click();
    await page.locator('#profile-free-text').fill('カット＋トリートメント希望');
    await page.locator('#waitlist-target-date').fill(slotPlan.slot1Date);
    await page.getByRole('button', { name: 'この内容でキャンセル待ちを登録' }).click();

    await expect(page.locator('.banner-success')).toContainText('キャンセル待ちを登録しました');
    await page.waitForLoadState('networkidle');
    assertNoRuntimeErrors(custCollectors, 'Customer A 0-menu registration');
    custCollectors.dispose();

    const meA = await client.apiFetch('/me', { userId: CUSTOMER_A.userId, expectStatus: 200 });
    expect(meA.json.profile.customerName).toBe(CUSTOMER_A.name);
    expect(meA.json.profile.freeTextMenu).toBe('カット＋トリートメント希望');
    expect(meA.json.waitlists.length).toBe(1);
    expect(meA.json.waitlists[0].freeTextMenu).toBe('カット＋トリートメント希望');

    // Clean up temporary free-text waitlist so Scenario 3 registers cleanly with a menu
    await client.apiFetch(`/waitlists/${encodeURIComponent(meA.json.waitlists[0].id)}`, {
      method: 'DELETE',
      userId: CUSTOMER_A.userId,
      expectStatus: 200,
    });

    // Staff manages menus via real Admin LIFF (?view=admin&section=menus)
    const adminCollectors = attachRuntimeCollectors(page);
    await syncBrowserClockIfSkewed(page, client);
    await client.installLiffMock(page, { userId: client.config.staffUserId, displayName: 'Staff' });
    await gotoLiff(page, client, '?view=admin&section=menus', 'Staff menu management');

    await expect(page.getByText('登録されているメニューはありません')).toBeVisible();

    // Add Menu 1 (60 min, 9800 yen)
    await page.locator('#admin-menu-name').fill('カット＋カラー');
    await page.locator('button[data-minutes="60"]').click();
    await page.locator('#admin-menu-price').fill('9800');
    await page.getByRole('button', { name: 'メニューを追加' }).click();
    await expect(page.locator('.banner-success')).toContainText('メニュー「カット＋カラー」を追加しました。');

    // Add Menu 2 (30 min, initially unpriced)
    await page.locator('#admin-menu-name').fill('ヘッドスパ');
    await page.locator('button[data-minutes="30"]').click();
    await page.locator('#admin-menu-price').fill('');
    await page.getByRole('button', { name: 'メニューを追加' }).click();
    await expect(page.locator('.banner-success')).toContainText('メニュー「ヘッドスパ」を追加しました。');

    const adminMenusRes = await client.apiFetch('/admin/menus', {
      userId: client.config.staffUserId,
      expectStatus: 200,
    });
    const m1 = adminMenusRes.json.menus.find((m) => m.name === 'カット＋カラー');
    const m2 = adminMenusRes.json.menus.find((m) => m.name === 'ヘッドスパ');
    expect(m1, 'Menu 1 must be created').toBeTruthy();
    expect(m2, 'Menu 2 must be created').toBeTruthy();
    expect(m1.priceYen).toBe(9800);
    expect(m2.priceYen).toBeUndefined();
    menu1 = { id: m1.id, name: m1.name };
    menu2 = { id: m2.id, name: m2.name };

    // Set Menu 2 price via UI, verify update, then clear price so Scenario 5 can test manual post-entry
    const menu2Card = page.locator('article.list-item', { hasText: 'ヘッドスパ' });
    await menu2Card.locator(`#admin-menu-price-${menu2.id}`).fill('4500');
    await menu2Card.getByRole('button', { name: '単価を保存' }).click();
    await expect(page.locator('.banner-success')).toContainText('4,500円 に更新しました');

    await menu2Card.getByRole('button', { name: 'クリア' }).click();
    await expect(page.locator('.banner-success')).toContainText('単価をクリアしました');

    // Toggle Menu 2 inactive -> verify excluded from public /config -> toggle active again
    await menu2Card.getByRole('button', { name: '休止にする' }).click();
    await expect(page.locator('.banner-success')).toContainText('休止中にしました');
    await expect(menu2Card.locator('.badge-inactive')).toHaveText('休止中');

    const configWhilePaused = await client.apiFetch('/config', { expectStatus: 200 });
    expect(configWhilePaused.json.menus.map((m) => m.id)).toEqual([menu1.id]);

    await menu2Card.getByRole('button', { name: '受付中にする' }).click();
    await expect(page.locator('.banner-success')).toContainText('受付中にしました');
    await expect(menu2Card.locator('.badge-active')).toHaveText('受付中');

    const configAfterReenable = await client.apiFetch('/config', { expectStatus: 200 });
    expect(configAfterReenable.json.menus.map((m) => m.id).sort()).toEqual([menu1.id, menu2.id].sort());

    const adminUrl = await client.buildLiffUrl('?view=admin');
    const menusUrl = await client.buildLiffUrl('?view=admin&section=menus');
    const customerUrl = await client.buildLiffUrl('?tab=register');
    const adminDocument = await page.evaluateHandle(() => document);

    await page.getByRole('tab', { name: '枠登録' }).click();
    await expect(page).toHaveURL(adminUrl);
    await holdAdminMenusDuring(page, async () => {
      await expect(page).toHaveURL(menusUrl);
      await page.evaluate(() => history.pushState(null, '', '#review'));
      await page.goBack();
      await expect(page).toHaveURL(menusUrl);
      await expect(page).toHaveTitle('キャンセル待ち | refill-ai');
    });
    await expect(page.getByRole('tab', { name: 'メニュー管理' })).toHaveAttribute('aria-selected', 'true');
    await expect(menu2Card).toBeVisible();

    await page.getByRole('tab', { name: '枠登録' }).click();
    await expect(page).toHaveURL(adminUrl);
    await page.evaluate(() => history.pushState(null, '', '#review'));
    await assertAdminToCustomerTitle(page, 'お客さま画面');
    await page.goBack();
    await expect(page).toHaveURL(adminUrl);
    await expect(page).toHaveTitle('キャンセル待ち | refill-ai');
    await expect(page.getByRole('heading', { name: 'スタッフ管理メニュー' })).toBeVisible();
    await expect(page.getByRole('tab', { name: '枠登録' })).toHaveAttribute('aria-selected', 'true');
    const customerHeading = page.getByRole('heading', { name: 'キャンセル待ち', exact: true });
    await holdAdminMenusDuring(page, async () => {
      await expect(page).toHaveURL(menusUrl);
      await page.goForward();
      await expect(page).toHaveURL(customerUrl);
      await expect(page).toHaveTitle('キャンセル待ち | アキウメ');
      await expect(customerHeading).toBeVisible();
    });
    await expect(page).toHaveURL(customerUrl);
    await expect(page).toHaveTitle('キャンセル待ち | アキウメ');
    await expect(customerHeading).toBeVisible();
    await expect(page.getByRole('heading', { name: 'スタッフ管理メニュー' })).toHaveCount(0);
    expect(await adminDocument.evaluate((original) => original === document)).toBe(true);
    await adminDocument.dispose();

    await page.getByRole('tab', { name: '曜日・時間帯でゆるく待つ' }).click();
    const flexUrl = await client.buildLiffUrl('?tab=register&mode=flex');
    await expect(page).toHaveURL(flexUrl);
    const originalHeading = await customerHeading.elementHandle();
    await page.evaluate(() => history.pushState(null, '', '#details'));
    await page.goBack();
    await expect(page).toHaveURL(flexUrl);
    await page.waitForLoadState('networkidle');
    expect(await originalHeading.evaluate((heading) => heading.isConnected)).toBe(true);
    await originalHeading.dispose();
    assertNoRuntimeErrors(adminCollectors, 'Staff menu management');
    adminCollectors.dispose();
  });

  test('3. Date waitlist (Customer A) and full Flex waitlist lifecycle (Customer B & Customer C: 6-cell -> 60d extend -> ?flex=stop -> re-register)', async ({
    page,
  }) => {
    test.setTimeout(120_000);
    await page.setViewportSize({ width: 390, height: 844 });
    expect(menu1).toBeTruthy();
    expect(menu2).toBeTruthy();

    // Customer A: repair profile to Menu 1 and register date waitlist for slot1Date
    const collectorsA = attachRuntimeCollectors(page);
    await syncBrowserClockIfSkewed(page, client);
    await client.installLiffMock(page, { userId: CUSTOMER_A.userId, displayName: 'Customer A' });
    await gotoLiff(page, client, '?tab=register', 'Customer A date waitlist');

    await expect(page.locator('.banner-warning')).toContainText('メニュー設定が更新されました');
    await page.locator(`button.choice-card[data-menu-id="${menu1.id}"]`).click();
    await page.getByRole('button', { name: 'プロフィールを保存する' }).click();
    await expect(page.locator('.banner-success')).toContainText('プロフィールを保存しました');
    await page.waitForLoadState('networkidle');

    const modeSwitch = page.getByRole('tablist', { name: '待ち方の切替' });
    const flexTab = modeSwitch.getByRole('tab', { name: '曜日・時間帯でゆるく待つ' });
    const dateTab = modeSwitch.getByRole('tab', { name: '日付で待つ', exact: true });
    await flexTab.click();
    await expect(flexTab).toHaveAttribute('aria-selected', 'true');
    await expect(page.locator('#waitlist-target-date')).toHaveCount(0);
    await expect(modeSwitch).not.toContainText('今まで通り');
    await dateTab.click();
    await expect(dateTab).toHaveAttribute('aria-selected', 'true');

    await page.locator('#waitlist-target-date').fill(slotPlan.slot1Date);
    await page.getByRole('button', { name: 'この希望日でキャンセル待ちを登録' }).click();
    await expect(page.locator('.banner-success')).toContainText('キャンセル待ちを登録しました');
    await page.waitForLoadState('networkidle');
    assertNoRuntimeErrors(collectorsA, 'Customer A date waitlist');
    collectorsA.dispose();

    const meA = await client.apiFetch('/me', { userId: CUSTOMER_A.userId, expectStatus: 200 });
    expect(meA.json.waitlists.some((w) => w.targetDate === slotPlan.slot1Date && w.menuId === menu1.id)).toBe(true);
    expect(meA.json.flexWaitlist).toBeNull();

    // Customer B full flex waitlist lifecycle (Menu 1)
    await runFlexWaitlistLifecycle(page, client, {
      customer: CUSTOMER_B,
      menuId: menu1.id,
      displayName: 'Customer B',
    });

    // Customer C full flex waitlist lifecycle (Menu 2: 30 min, unpriced)
    await runFlexWaitlistLifecycle(page, client, {
      customer: CUSTOMER_C,
      menuId: menu2.id,
      displayName: 'Customer C',
    });
  });

  test('4. Slot registration -> worker initial Push -> refill-escalate -> applications -> staff reject & application-timeout promotion', async ({
    page,
  }) => {
    test.setTimeout(240_000);
    await page.setViewportSize({ width: 390, height: 844 });

    // Staff registers Slot 1 via Admin LIFF UI
    const sinceSlot1 = client.sinceNow();
    const adminCollectors = attachRuntimeCollectors(page);
    await syncBrowserClockIfSkewed(page, client);
    await client.installLiffMock(page, { userId: client.config.staffUserId, displayName: 'Staff' });
    await gotoLiff(page, client, '?view=admin', 'Staff register Slot 1');

    await page.locator('#admin-slot-date').fill(slotPlan.slot1Date);
    await page.locator('#admin-slot-time').fill(slotPlan.slot1Time);
    await page.locator('button[data-minutes="60"]').click();
    await expect(page.locator('#admin-slot-preview')).toHaveAttribute('data-preview-state', 'eligible', {
      timeout: 15_000,
    });
    await expect(page.locator('#admin-slot-preview')).toContainText('日付指定 1 人');
    await expect(page.locator('#admin-slot-preview')).toContainText('ゆる登録 2 人');

    await page.getByRole('button', { name: 'キャンセル枠を登録して募集開始' }).click();
    await expect(page.locator('.banner-success')).toContainText('キャンセル枠を登録し、募集を開始しました');
    await page.waitForLoadState('networkidle');
    assertNoRuntimeErrors(adminCollectors, 'Staff register Slot 1');
    adminCollectors.dispose();

    const summaryAfterSlot1 = await client.apiFetch(
      `/admin/summary?date=${encodeURIComponent(slotPlan.slot1Date)}`,
      { userId: client.config.staffUserId, expectStatus: 200 },
    );
    expect(summaryAfterSlot1.json.slots.length).toBeGreaterThanOrEqual(1);
    const createdSlot1 = summaryAfterSlot1.json.slots.find((s) => s.status === 'open');
    expect(createdSlot1, 'Slot 1 must be open in admin summary').toBeTruthy();
    slot1Id = createdSlot1.id;

    // Wait for worker initial refill Push to Customer A (date waitlist)
    const pushA = await client.waitForPushLog({
      toUserId: CUSTOMER_A.userId,
      since: sinceSlot1,
      predicate: (log) => logHasUriParam(log, 'view', 'apply') && logHasUriParam(log, 'slotId', slot1Id),
      timeoutMs: 75_000,
      description: 'initial date-waitlist refill push to Customer A',
    });
    expect(pushA.source, 'Initial refill push must come from worker (/internal/refill-notify)').toBe('worker');
    expect(pushA.messages[0]?.type).toBe('flex');
    expect(pushA.messages[0]?.altText).toBe('キャンセル待ちの空き枠が出ました');
    expect(logHasTextContaining(pushA, 'ゆる登録')).toBe(false);
    assertLiffActionUri(pushA.messages, {
      expectedLiffId,
      expectedLabel: 'この枠に応募する',
      expectedParams: { view: 'apply', slotId: slot1Id },
      label: 'Customer A initial refill push apply URI',
    });
    assertNoPiiInPushLog(pushA, {
      forbiddenValues: allPiiValues,
      checkFullPayload: true,
      label: 'Customer A initial refill push',
    });

    // Verify B and C have NOT been notified for Slot 1 yet
    const earlyLogsB = await client.getPushLogs({ toUserId: CUSTOMER_B.userId, since: sinceSlot1 });
    const earlyLogsC = await client.getPushLogs({ toUserId: CUSTOMER_C.userId, since: sinceSlot1 });
    expect(earlyLogsB.some((log) => logHasUriParam(log, 'slotId', slot1Id))).toBe(false);
    expect(earlyLogsC.some((log) => logHasUriParam(log, 'slotId', slot1Id))).toBe(false);

    // Trigger refill-escalate: the E2E harness preserves active worker leases and returns
    // { status: 'busy' } until completeRefillDispatch commits (applied: true), so polling
    // deterministically waits for batch 1 completion without clobbering the worker's lease.
    const sinceEscalate = client.sinceNow();
    const escalateRes = await client.triggerE2eAction(
      { action: 'refill-escalate', slotId: slot1Id },
      { retryOnBusy: true, retryOnNotFound: true, maxRetries: 80, retryDelayMs: 500 },
    );
    expect(escalateRes.ok).toBe(true);
    expect(escalateRes.result.status).toBe('enqueued');

    const [pushB, pushC] = await Promise.all([
      client.waitForPushLog({
        toUserId: CUSTOMER_B.userId,
        since: sinceEscalate,
        predicate: (log) => logHasUriParam(log, 'view', 'apply') && logHasUriParam(log, 'slotId', slot1Id),
        timeoutMs: 75_000,
        description: 'flex escalation push to Customer B',
      }),
      client.waitForPushLog({
        toUserId: CUSTOMER_C.userId,
        since: sinceEscalate,
        predicate: (log) => logHasUriParam(log, 'view', 'apply') && logHasUriParam(log, 'slotId', slot1Id),
        timeoutMs: 75_000,
        description: 'flex escalation push to Customer C',
      }),
    ]);

    flexNotifiedJstDateB = todayJst(new Date(pushB.createdAt));

    for (const [label, pushLog] of [
      ['Customer B flex escalation push', pushB],
      ['Customer C flex escalation push', pushC],
    ]) {
      expect(pushLog.source, `${label}: must come from worker`).toBe('worker');
      expect(pushLog.messages[0]?.type, `${label}: must be flex`).toBe('flex');
      expect(logHasTextContaining(pushLog, 'ゆる登録'), `${label}: must contain flex notice copy`).toBe(true);
      assertLiffActionUri(pushLog.messages, {
        expectedLiffId,
        expectedLabel: 'この枠に応募する',
        expectedParams: { view: 'apply', slotId: slot1Id },
        label: `${label} apply URI`,
      });
      assertLiffActionUri(pushLog.messages, {
        expectedLiffId,
        expectedLabel: 'この案内を止める',
        expectedParams: { flex: 'stop' },
        label: `${label} flex stop URI`,
      });
      assertNoPiiInPushLog(pushLog, {
        forbiddenValues: allPiiValues,
        checkFullPayload: true,
        label,
      });
    }

    // Also give Customer C a date waitlist on slot1Date so Scenario 5 proves BOTH date & flex auto-clear on approval
    const custCDateWaitlist = await client.apiFetch('/waitlists', {
      method: 'POST',
      userId: CUSTOMER_C.userId,
      body: { targetDate: slotPlan.slot1Date },
      expectStatus: 201,
    });
    expect(custCDateWaitlist.json.openSlots.some((s) => s.slotId === slot1Id)).toBe(true);

    // Customers B, A, C apply via real Customer LIFF apply view
    const encodedSlot1 = encodeURIComponent(slot1Id);
    const sinceApplyB = client.sinceNow();
    for (const [idx, customer] of [CUSTOMER_B, CUSTOMER_A, CUSTOMER_C].entries()) {
      const applyCollectors = attachRuntimeCollectors(page);
      await syncBrowserClockIfSkewed(page, client);
      await client.installLiffMock(page, { userId: customer.userId, displayName: `Customer ${idx}` });
      await gotoLiff(page, client, `?view=apply&slotId=${encodedSlot1}`, `Customer apply #${idx + 1}`);

      await expect(page.getByRole('heading', { name: '募集中のキャンセル枠' })).toBeVisible();
      await page.getByRole('button', { name: 'この内容で応募する' }).click();
      await expect(page.getByRole('heading', { name: 'ご応募を受け付けました' })).toBeVisible();
      await page.waitForLoadState('networkidle');
      assertNoRuntimeErrors(applyCollectors, `Customer apply #${idx + 1}`);
      applyCollectors.dispose();
    }

    // Read queue order from admin summary
    const summaryWithApps = await client.apiFetch(
      `/admin/summary?date=${encodeURIComponent(slotPlan.slot1Date)}`,
      { userId: client.config.staffUserId, expectStatus: 200 },
    );
    const slot1Summary = summaryWithApps.json.slots.find((s) => s.id === slot1Id);
    expect(slot1Summary.applications).toHaveLength(3);
    const appB = slot1Summary.applications.find((a) => a.customerName === CUSTOMER_B.name);
    const appA = slot1Summary.applications.find((a) => a.customerName === CUSTOMER_A.name);
    const appC = slot1Summary.applications.find((a) => a.customerName === CUSTOMER_C.name);
    expect(appB.status).toBe('reviewing');
    expect(appA.status).toBe('queued');
    expect(appC.status).toBe('queued');
    appCId = appC.id;

    // Verify staff received application review push for B (from flex waitlist)
    const staffPushB = await client.waitForPushLog({
      toUserId: client.config.staffUserId,
      since: sinceApplyB,
      predicate: (log) => logHasUriParam(log, 'applicationId', appB.id),
      timeoutMs: 30_000,
      description: 'staff application review push for first applicant',
    });
    expect(logHasTextContaining(staffPushB, 'ゆる登録から')).toBe(true);
    assertLiffActionUri(staffPushB.messages, {
      expectedLiffId,
      expectedLabel: '応募を確認する（OK / 見送り）',
      expectedParams: { view: 'admin-review', slotId: slot1Id, applicationId: appB.id },
      label: 'Staff review push URI (applicant B)',
    });
    assertNoPiiInPushLog(staffPushB, {
      forbiddenValues: allPiiValues,
      checkFullPayload: false,
      label: 'Staff review card altText/URI (applicant B)',
    });
    assertNoPiiInPushLog(staffPushB, {
      forbiddenValues: allUserIds,
      checkFullPayload: true,
      label: 'Staff review card userId check (applicant B)',
    });

    // Staff rejects appB via Admin Review LIFF -> auto-promotes appA
    const sinceRejectB = client.sinceNow();
    const rejectCollectors = attachRuntimeCollectors(page);
    await syncBrowserClockIfSkewed(page, client);
    await client.installLiffMock(page, { userId: client.config.staffUserId, displayName: 'Staff' });
    await gotoLiff(
      page,
      client,
      `?view=admin-review&slotId=${encodedSlot1}&applicationId=${encodeURIComponent(appB.id)}`,
      'Staff reject appB',
    );

    await expect(page.getByText(CUSTOMER_B.name)).toBeVisible();
    await page.getByRole('button', { name: '見送り（次の候補へ）' }).click();
    await page.getByRole('button', { name: '見送りを確定' }).click();
    await expect(
      page.locator('.banner-info', { hasText: '次の応募者へ繰り上げました' }),
    ).toBeVisible();
    await page.waitForLoadState('networkidle');
    assertNoRuntimeErrors(rejectCollectors, 'Staff reject appB');
    rejectCollectors.dispose();

    const staffPushA = await client.waitForPushLog({
      toUserId: client.config.staffUserId,
      since: sinceRejectB,
      predicate: (log) => logHasUriParam(log, 'applicationId', appA.id),
      timeoutMs: 30_000,
      description: 'staff promotion review push for second applicant after reject',
    });
    assertLiffActionUri(staffPushA.messages, {
      expectedLiffId,
      expectedLabel: '応募を確認する（OK / 見送り）',
      expectedParams: { view: 'admin-review', slotId: slot1Id, applicationId: appA.id },
      label: 'Staff review push URI (applicant A)',
    });
    assertNoPiiInPushLog(staffPushA, {
      forbiddenValues: allPiiValues,
      checkFullPayload: false,
      label: 'Staff review card altText/URI (applicant A)',
    });
    assertNoPiiInPushLog(staffPushA, {
      forbiddenValues: allUserIds,
      checkFullPayload: true,
      label: 'Staff review card userId check (applicant A)',
    });

    // Trigger application-timeout on appA -> auto-promotes appC
    const sinceTimeoutA = client.sinceNow();
    const timeoutRes = await client.triggerE2eAction({
      action: 'application-timeout',
      slotId: slot1Id,
      applicationId: appA.id,
    });
    expect(timeoutRes.ok).toBe(true);
    expect(timeoutRes.result.status).toBe('promoted');
    expect(timeoutRes.result.applicationId).toBe(appA.id);
    expect(timeoutRes.result.nextApplicationId).toBe(appC.id);

    const staffPushC = await client.waitForPushLog({
      toUserId: client.config.staffUserId,
      since: sinceTimeoutA,
      predicate: (log) => logHasUriParam(log, 'applicationId', appC.id),
      timeoutMs: 30_000,
      description: 'staff promotion review push for third applicant after application-timeout',
    });
    assertLiffActionUri(staffPushC.messages, {
      expectedLiffId,
      expectedLabel: '応募を確認する（OK / 見送り）',
      expectedParams: { view: 'admin-review', slotId: slot1Id, applicationId: appC.id },
      label: 'Staff review push URI (applicant C)',
    });
    assertNoPiiInPushLog(staffPushC, {
      forbiddenValues: allPiiValues,
      checkFullPayload: false,
      label: 'Staff review card altText/URI (applicant C)',
    });
    assertNoPiiInPushLog(staffPushC, {
      forbiddenValues: allUserIds,
      checkFullPayload: true,
      label: 'Staff review card userId check (applicant C)',
    });
  });

  test('5. Staff OK approve -> winner/loser pushes & auto-clear -> JST daily flex limit -> recovery sales & browser UI amount entry', async ({
    page,
    browser,
  }) => {
    test.setTimeout(240_000);
    await page.setViewportSize({ width: 390, height: 844 });
    expect(slot1Id).toBeTruthy();
    expect(appCId).toBeTruthy();
    expect(flexNotifiedJstDateB).toBeTruthy();

    // Staff approves appC via real Admin Review LIFF UI
    const sinceApprove = client.sinceNow();
    const approveCollectors = attachRuntimeCollectors(page);
    await syncBrowserClockIfSkewed(page, client);
    await client.installLiffMock(page, { userId: client.config.staffUserId, displayName: 'Staff' });
    await gotoLiff(
      page,
      client,
      `?view=admin-review&slotId=${encodeURIComponent(slot1Id)}&applicationId=${encodeURIComponent(appCId)}`,
      'Staff approve appC',
    );

    await expect(page.getByText(CUSTOMER_C.name)).toBeVisible();
    await page.getByRole('button', { name: 'OK（予約を確定する）' }).click();
    await page.getByRole('button', { name: 'OK で確定する' }).click();
    await expect(page.locator('.banner-success')).toContainText('予約を確定しました');
    await page.waitForLoadState('networkidle');
    assertNoRuntimeErrors(approveCollectors, 'Staff approve appC');
    approveCollectors.dispose();

    // Verify winner push (Customer C) with 「またゆるく待つ」 button and PII-free payload
    const winnerPush = await client.waitForPushLog({
      toUserId: CUSTOMER_C.userId,
      since: sinceApprove,
      predicate: (log) => logHasTextContaining(log, 'キャンセル枠のご予約が確定しました'),
      timeoutMs: 30_000,
      description: 'booking confirmed push to winner Customer C',
    });
    expect(winnerPush.messages[0]?.type).toBe('flex');
    assertLiffActionUri(winnerPush.messages, {
      expectedLiffId,
      expectedLabel: 'またゆるく待つ',
      expectedParams: { tab: 'register', mode: 'flex' },
      label: 'Winner booking confirmed flex-register URI',
    });
    assertNoPiiInPushLog(winnerPush, {
      forbiddenValues: allPiiValues,
      checkFullPayload: true,
      label: 'Winner booking confirmed push',
    });

    // Verify loser pushes (Customer B & Customer A)
    const [loserPushB, loserPushA] = await Promise.all([
      client.waitForPushLog({
        toUserId: CUSTOMER_B.userId,
        since: sinceApprove,
        predicate: (log) => logHasTextContaining(log, 'は埋まりました'),
        timeoutMs: 30_000,
        description: 'slot filled push to Customer B',
      }),
      client.waitForPushLog({
        toUserId: CUSTOMER_A.userId,
        since: sinceApprove,
        predicate: (log) => logHasTextContaining(log, 'は埋まりました'),
        timeoutMs: 30_000,
        description: 'slot filled push to Customer A',
      }),
    ]);
    assertNoPiiInPushLog(loserPushB, {
      forbiddenValues: allPiiValues,
      checkFullPayload: true,
      label: 'Loser filled push (Customer B)',
    });
    assertNoPiiInPushLog(loserPushA, {
      forbiddenValues: allPiiValues,
      checkFullPayload: true,
      label: 'Loser filled push (Customer A)',
    });

    // Verify auto-clear of winner's date waitlist AND flex waitlist
    const meCAfterApprove = await client.apiFetch('/me', { userId: CUSTOMER_C.userId, expectStatus: 200 });
    expect(
      meCAfterApprove.json.waitlists.some((w) => w.targetDate === slotPlan.slot1Date),
      'Winner date waitlist for slot1Date must be auto-cleared',
    ).toBe(false);
    expect(meCAfterApprove.json.flexWaitlist, 'Winner flex waitlist must be auto-cleared').toBeNull();

    // JST 1-day-1-push limit verification:
    // - Customer B still has an active flex waitlist AND was notified on flexNotifiedJstDateB in Scenario 4.
    // - Customer A has NOT received a flex push yet -> register flex waitlist for Customer A as positive control.
    const meBBeforeSlot2 = await client.apiFetch('/me', { userId: CUSTOMER_B.userId, expectStatus: 200 });
    expect(meBBeforeSlot2.json.flexWaitlist, 'Customer B must still have active flex waitlist').not.toBeNull();

    await client.apiFetch('/flex-waitlist', {
      method: 'PUT',
      userId: CUSTOMER_A.userId,
      body: { bands: ALL_FLEX_BANDS },
      expectStatus: 200,
    });

    const sinceSlot2 = client.sinceNow();
    const slot2Res = await client.apiFetch('/admin/slots', {
      method: 'POST',
      userId: client.config.staffUserId,
      body: {
        date: slotPlan.slot2Date,
        time: slotPlan.slot2Time,
        durationMinutes: 60,
      },
      expectStatus: 201,
    });
    slot2Id = slot2Res.json.slotId;

    // Positive control: Customer A receives Flex Push for Slot 2 from worker
    const slot2PushA = await client.waitForPushLog({
      toUserId: CUSTOMER_A.userId,
      since: sinceSlot2,
      predicate: (log) => logHasUriParam(log, 'view', 'apply') && logHasUriParam(log, 'slotId', slot2Id),
      timeoutMs: 75_000,
      description: 'Slot 2 flex push to Customer A (positive control for JST daily limit)',
    });
    expect(slot2PushA.source, 'Slot 2 flex push must come from worker').toBe('worker');
    expect(logHasTextContaining(slot2PushA, 'ゆる登録')).toBe(true);
    assertLiffActionUri(slot2PushA.messages, {
      expectedLiffId,
      expectedLabel: 'この枠に応募する',
      expectedParams: { view: 'apply', slotId: slot2Id },
      label: 'Slot 2 flex push apply URI',
    });
    assertLiffActionUri(slot2PushA.messages, {
      expectedLiffId,
      expectedLabel: 'この案内を止める',
      expectedParams: { flex: 'stop' },
      label: 'Slot 2 flex push stop URI',
    });
    assertNoPiiInPushLog(slot2PushA, {
      forbiddenValues: allPiiValues,
      checkFullPayload: true,
      label: 'Slot 2 flex push to Customer A',
    });

    // Wait deterministically for Slot 2 batch 1 worker completion (completeRefillDispatch -> applied: true)
    // via active-lease-safe refill-escalate polling.
    const slot2Escalate = await client.triggerE2eAction(
      { action: 'refill-escalate', slotId: slot2Id },
      { retryOnBusy: true, retryOnNotFound: true, maxRetries: 80, retryDelayMs: 500 },
    );
    expect(slot2Escalate.ok).toBe(true);

    const slot2InitialJstDate = todayJst(new Date(slot2PushA.createdAt));
    expect(
      ['no_more_recipients', 'enqueued'].includes(slot2Escalate.result.status),
      `Unexpected Slot 2 escalate status: ${slot2Escalate.result.status}`,
    ).toBe(true);

    if (slot2InitialJstDate === flexNotifiedJstDateB && slot2Escalate.result.status === 'no_more_recipients') {
      // Both Slot 2 batch 1 and escalation evaluated on the same JST date and excluded Customer B
      // (even if the HTTP response Date header crossed 00:00:00 JST after candidate selection).
      const slot2LogsB = await client.getPushLogs({ toUserId: CUSTOMER_B.userId, since: sinceSlot2 });
      expect(
        slot2LogsB.some((log) => logHasUriParam(log, 'slotId', slot2Id)),
        'Customer B must not receive a second flex push on the same JST date',
      ).toBe(false);
    } else {
      if (slot2Escalate.result.status === 'enqueued') {
        // Before waiting for batch 2 delivery, prove escalation itself evaluated strictly after
        // JST midnight rollover using BOTH evaluatedAt AND the final trigger HTTP response's own
        // Date header (without body-streaming elapsed time or fallback to prior clock offsets).
        expect(
          typeof slot2Escalate.evaluatedAt,
          'refill-escalate response must include evaluatedAt ISO timestamp',
        ).toBe('string');
        const slot2EscalateEvaluatedMs = Date.parse(slot2Escalate.evaluatedAt);
        expect(
          Number.isFinite(slot2EscalateEvaluatedMs),
          `refill-escalate evaluatedAt must be a valid ISO timestamp (got ${String(slot2Escalate.evaluatedAt)})`,
        ).toBe(true);
        const slot2EscalateEvaluatedJstDate = todayJst(new Date(slot2EscalateEvaluatedMs));
        expect(
          slot2EscalateEvaluatedJstDate > flexNotifiedJstDateB,
          `Slot 2 escalation evaluatedAt JST date (${slot2EscalateEvaluatedJstDate}) must be strictly after Slot 1 (${flexNotifiedJstDateB}) when enqueued`,
        ).toBe(true);

        expect(
          typeof slot2Escalate.responseDateHeader === 'string' && slot2Escalate.responseDateHeader.length > 0,
          'refill-escalate final HTTP response must include a Date header',
        ).toBe(true);
        expect(
          typeof slot2Escalate.responseDateMs === 'number' && Number.isFinite(slot2Escalate.responseDateMs),
          `refill-escalate final HTTP response Date header must be parseable (got ${String(slot2Escalate.responseDateHeader)})`,
        ).toBe(true);
        const slot2EscalateResponseJstDate = todayJst(new Date(slot2Escalate.responseDateMs));
        expect(
          slot2EscalateResponseJstDate > flexNotifiedJstDateB,
          `Slot 2 escalation HTTP response Date header JST date (${slot2EscalateResponseJstDate}) must be strictly after Slot 1 (${flexNotifiedJstDateB}) when enqueued`,
        ).toBe(true);
      }

      // Either Slot 2 batch 1 ran on the new JST day, or JST midnight crossed before escalation
      // causing batch 2 to be enqueued for Customer B on the new JST day.
      const slot2PushB = await client.waitForPushLog({
        toUserId: CUSTOMER_B.userId,
        since: sinceSlot2,
        predicate: (log) => logHasUriParam(log, 'view', 'apply') && logHasUriParam(log, 'slotId', slot2Id),
        timeoutMs: 75_000,
        description: 'Slot 2 new-JST-day first flex push to Customer B',
      });
      expect(slot2PushB.source).toBe('worker');
      assertNoPiiInPushLog(slot2PushB, {
        forbiddenValues: allPiiValues,
        checkFullPayload: true,
        label: 'Slot 2 new-JST-day flex push (Customer B)',
      });
      const newJstDate = todayJst(new Date(slot2PushB.createdAt));
      expect(
        newJstDate > flexNotifiedJstDateB,
        `Customer B Slot 2 push JST date (${newJstDate}) must be strictly after Slot 1 (${flexNotifiedJstDateB})`,
      ).toBe(true);

      if (slot2Escalate.result.status === 'enqueued') {
        const slot2Batch2Done = await client.triggerE2eAction(
          { action: 'refill-escalate', slotId: slot2Id },
          { retryOnBusy: true, retryOnNotFound: true, maxRetries: 80, retryDelayMs: 500 },
        );
        expect(slot2Batch2Done.ok).toBe(true);
        expect(slot2Batch2Done.result.status).toBe('no_more_recipients');
      }

      // Register fresh Customer D flex waitlist as positive control for Slot 2b on the SAME new JST date
      await client.apiFetch('/flex-waitlist', {
        method: 'PUT',
        userId: CUSTOMER_D.userId,
        body: {
          profile: {
            customerName: CUSTOMER_D.name,
            visitType: CUSTOMER_D.visitType,
            menuId: menu1.id,
          },
          bands: ALL_FLEX_BANDS,
        },
        expectStatus: 200,
      });

      const sinceSlot2b = client.sinceNow();
      const slot2bRes = await client.apiFetch('/admin/slots', {
        method: 'POST',
        userId: client.config.staffUserId,
        body: {
          date: slotPlan.slot2bDate,
          time: slotPlan.slot2bTime,
          durationMinutes: 60,
        },
        expectStatus: 201,
      });
      const slot2bId = slot2bRes.json.slotId;

      const slot2bPushD = await client.waitForPushLog({
        toUserId: CUSTOMER_D.userId,
        since: sinceSlot2b,
        predicate: (log) => logHasUriParam(log, 'view', 'apply') && logHasUriParam(log, 'slotId', slot2bId),
        timeoutMs: 75_000,
        description: 'Slot 2b flex push to positive-control Customer D after JST midnight rollover',
      });
      expect(slot2bPushD.source).toBe('worker');
      assertNoPiiInPushLog(slot2bPushD, {
        forbiddenValues: allPiiValues,
        checkFullPayload: true,
        label: 'Slot 2b flex push (Customer D)',
      });

      const slot2bEscalate = await client.triggerE2eAction(
        { action: 'refill-escalate', slotId: slot2bId },
        { retryOnBusy: true, retryOnNotFound: true, maxRetries: 80, retryDelayMs: 500 },
      );
      expect(slot2bEscalate.ok).toBe(true);
      expect(slot2bEscalate.result.status).toBe('no_more_recipients');

      const slot2bLogsB = await client.getPushLogs({ toUserId: CUSTOMER_B.userId, since: sinceSlot2b });
      expect(
        slot2bLogsB.some((log) => logHasUriParam(log, 'slotId', slot2bId)),
        'Customer B must not receive a second flex push on the new JST date (Slot 2b)',
      ).toBe(false);
    }

    // Recovery report & browser UI post-entry amount verification (never skipped via API fallback)
    const reportBefore = await client.apiFetch(
      `/admin/report?month=${encodeURIComponent(slotPlan.slot1Month)}`,
      { userId: client.config.staffUserId, expectStatus: 200 },
    );
    const serverCurrentMonth = reportBefore.json.currentMonth;
    expect(reportBefore.json.report.filled).toBe(1);
    expect(reportBefore.json.report.unpricedCount).toBe(1);
    expect(reportBefore.json.report.amountTotalYen).toBe(0);

    const recoveriesBefore = await client.apiFetch(
      `/admin/recoveries?month=${encodeURIComponent(slotPlan.slot1Month)}`,
      { userId: client.config.staffUserId, expectStatus: 200 },
    );
    const slot1Recovery = recoveriesBefore.json.recoveries.find((r) => r.slotId === slot1Id);
    expect(slot1Recovery, 'Recovery record must exist for approved Slot 1').toBeTruthy();
    expect(slot1Recovery.amountYen).toBeNull();

    // Open Admin LIFF Report screen on slot1Month and verify UI recovery display, amount entry, save, and KPI update
    let reportContext = null;
    let reportPage = page;
    try {
      if (slotPlan.slot1Month > serverCurrentMonth) {
        // Month-end late night (e.g. Dec 31 23:30 JST) where Slot 1 falls into next month while
        // admin.js disables the "翌月" button past serverCurrentMonth: open a dedicated browser
        // context whose browser clock starts on slot1Month so real admin.js fetches real
        // /admin/report?month=<slot1Month> and /admin/recoveries?month=<slot1Month>.
        reportContext = await browser.newContext({ viewport: { width: 390, height: 844 } });
        reportPage = await reportContext.newPage();
        await reportPage.clock.install({ time: new Date(`${slotPlan.slot1Month}-01T12:00:00+09:00`) });
      } else {
        await syncBrowserClockIfSkewed(reportPage, client);
      }

      const reportCollectors = attachRuntimeCollectors(reportPage);
      await client.installLiffMock(reportPage, { userId: client.config.staffUserId, displayName: 'Staff' });
      await gotoLiff(reportPage, client, '?view=admin&section=report', 'Admin report UI amount entry');

      if (slotPlan.slot1Month < serverCurrentMonth) {
        // Mid-test month rollover: navigate back via the real "前月" button
        for (let step = 0; step < 2; step += 1) {
          if (await reportPage.locator(`.report-recovery-item[data-slot-id="${slot1Id}"]`).count() > 0) {
            break;
          }
          await reportPage.getByRole('button', { name: '前月' }).click();
          await reportPage.waitForLoadState('networkidle');
        }
      }

      const recItem = reportPage.locator(`.report-recovery-item[data-slot-id="${slot1Id}"]`);
      await expect(recItem, 'Slot 1 recovery item must be visible in Admin Report UI').toBeVisible();
      await expect(reportPage.locator('.report-kpi-amount')).toHaveText('¥0');
      await expect(reportPage.locator('.report-unpriced-count')).toContainText('金額未入力：1件');

      await recItem.locator(`#report-recovery-amount-${slot1Id}`).fill('5500');
      await recItem.getByRole('button', { name: '保存' }).click();
      await expect(reportPage.locator('.banner-success')).toContainText('¥5,500 に保存しました');
      await expect(reportPage.locator('.report-kpi-amount')).toHaveText('¥5,500');
      await expect(reportPage.locator('.report-unpriced-count')).toContainText('金額未入力：0件');
      await reportPage.waitForLoadState('networkidle');

      assertNoRuntimeErrors(reportCollectors, 'Admin report UI amount entry');
      reportCollectors.dispose();
    } finally {
      if (reportContext) {
        await reportContext.close();
      }
    }

    const reportAfter = await client.apiFetch(
      `/admin/report?month=${encodeURIComponent(slotPlan.slot1Month)}`,
      { userId: client.config.staffUserId, expectStatus: 200 },
    );
    expect(reportAfter.json.report.filled).toBe(1);
    expect(reportAfter.json.report.unpricedCount).toBe(0);
    expect(reportAfter.json.report.amountTotalYen).toBe(5500);

    const recoveriesAfter = await client.apiFetch(
      `/admin/recoveries?month=${encodeURIComponent(slotPlan.slot1Month)}`,
      { userId: client.config.staffUserId, expectStatus: 200 },
    );
    const updatedRec = recoveriesAfter.json.recoveries.find((r) => r.slotId === slot1Id);
    expect(updatedRec.amountYen).toBe(5500);
    expect(updatedRec.amountSource).toBe('manual');
  });

  test('6. Slot auto-close 1 hour before start via /_e2e/trigger (slot-auto-close)', async () => {
    test.setTimeout(120_000);

    const slot3Res = await client.apiFetch('/admin/slots', {
      method: 'POST',
      userId: client.config.staffUserId,
      body: {
        date: slotPlan.slot3Date,
        time: slotPlan.slot3Time,
        durationMinutes: 60,
      },
      expectStatus: 201,
    });
    slot3Id = slot3Res.json.slotId;

    // Customer B applies to Slot 3 so auto-close also verifies pending application closure + notifications
    await client.apiFetch(`/slots/${encodeURIComponent(slot3Id)}/apply`, {
      method: 'POST',
      userId: CUSTOMER_B.userId,
      body: { idempotencyKey: `e2e-autoclose-${slot3Id}` },
      expectStatus: 201,
    });

    const sinceAutoClose = client.sinceNow();
    const autoCloseRes = await client.triggerE2eAction({
      action: 'slot-auto-close',
      slotId: slot3Id,
    });
    expect(autoCloseRes.ok).toBe(true);
    expect(autoCloseRes.result.status).toBe('closed');
    expect(autoCloseRes.result.closedReason).toBe('auto_closed');
    expect(autoCloseRes.result.closedApplicationCount).toBe(1);

    // /_e2e/trigger (slot-auto-close) shifts slot.startAt into [now + leadMinutes - 1m] before closing,
    // so the closed slot appears in the admin summary for the shifted JST date (~serverNow + 59m).
    const nowServer = client.serverNow();
    const shiftedDateCandidates = Array.from(new Set([
      todayJst(new Date(nowServer.getTime() + 59 * 60_000)),
      todayJst(nowServer),
      slotPlan.slot3Date,
    ]));
    let closedSlot3 = null;
    for (const candidateDate of shiftedDateCandidates) {
      const summaryAfterClose = await client.apiFetch(
        `/admin/summary?date=${encodeURIComponent(candidateDate)}`,
        { userId: client.config.staffUserId, expectStatus: 200 },
      );
      const found = summaryAfterClose.json.slots.find((s) => s.id === slot3Id);
      if (found) {
        closedSlot3 = found;
        break;
      }
    }
    expect(closedSlot3, 'Auto-closed Slot 3 must appear in admin summary').toBeTruthy();
    expect(closedSlot3.status).toBe('closed');
    expect(closedSlot3.closedReason).toBe('auto_closed');

    // Customer apply context also reports slot_closed
    const applyCtxClosed = await client.apiFetch(`/slots/${encodeURIComponent(slot3Id)}/apply`, {
      userId: CUSTOMER_C.userId,
      expectStatus: 200,
    });
    expect(applyCtxClosed.json.canApply).toBe(false);
    expect(applyCtxClosed.json.reason).toBe('slot_closed');

    // Verify auto-close push to applicant B (PII-free) and staff
    const [closedPushB, closedPushStaff] = await Promise.all([
      client.waitForPushLog({
        toUserId: CUSTOMER_B.userId,
        since: sinceAutoClose,
        predicate: (log) => logHasTextContaining(log, '募集を終了しました'),
        timeoutMs: 30_000,
        description: 'slot auto-closed push to Customer B',
      }),
      client.waitForPushLog({
        toUserId: client.config.staffUserId,
        since: sinceAutoClose,
        predicate: (log) => logHasTextContaining(log, '自動締切') || logHasTextContaining(log, '募集を終了'),
        timeoutMs: 30_000,
        description: 'slot auto-closed push to Staff',
      }),
    ]);

    assertNoPiiInPushLog(closedPushB, {
      forbiddenValues: allPiiValues,
      checkFullPayload: true,
      label: 'Slot auto-closed push (Customer B)',
    });
    assertNoPiiInPushLog(closedPushStaff, {
      forbiddenValues: allPiiValues,
      checkFullPayload: true,
      label: 'Slot auto-closed push (Staff)',
    });
  });

  test('7. LIFF visual and UI checks (desktop & mobile, 0px horizontal overflow, 0 errors, screenshots saved)', async ({
    page,
  }) => {
    test.setTimeout(150_000);
    expect(slot2Id, 'Open Slot 2 must exist for apply view visual check').toBeTruthy();

    const artifactDir = client.ensureLiffArtifactDir();
    const views = [
      {
        name: 'customer-register',
        query: '?tab=register',
        userId: CUSTOMER_A.userId,
        expectedText: 'ご希望日を選択',
        breakpoints: [...VISUAL_BREAKPOINTS, { label: '375x812', width: 375, height: 812 }],
      },
      {
        name: 'customer-flex',
        query: '?tab=register&mode=flex',
        userId: CUSTOMER_A.userId,
        expectedText: '曜日・時間帯でゆるく待つ',
      },
      {
        name: 'customer-manage',
        query: '?tab=manage',
        userId: CUSTOMER_A.userId,
        expectedText: '登録中のキャンセル待ち',
      },
      {
        name: 'customer-apply',
        query: `?view=apply&slotId=${encodeURIComponent(slot2Id)}`,
        userId: CUSTOMER_C.userId,
        expectedText: '募集中のキャンセル枠',
      },
      {
        name: 'admin-summary',
        query: '?view=admin&section=summary',
        userId: client.config.staffUserId,
        expectedText: '登録済みの枠',
      },
      {
        name: 'admin-menus',
        query: '?view=admin&section=menus',
        userId: client.config.staffUserId,
        expectedText: '登録済みメニュー',
      },
      {
        name: 'admin-report',
        query: '?view=admin&section=report',
        userId: client.config.staffUserId,
        expectedText: '回復金額の合計',
      },
    ];

    for (const view of views) {
      for (const bp of view.breakpoints ?? VISUAL_BREAKPOINTS) {
        const label = `${view.name} @ ${bp.label}`;
        await page.setViewportSize({ width: bp.width, height: bp.height });
        const collectors = attachRuntimeCollectors(page);
        await syncBrowserClockIfSkewed(page, client);
        await client.installLiffMock(page, { userId: view.userId, displayName: 'E2E Visual User' });

        const response = await gotoLiff(page, client, view.query, label);
        expect(response, `${label}: page.goto must return a response`).not.toBeNull();
        expect(response.status(), `${label}: must return HTTP 200`).toBe(200);
        await expect(page.getByText(view.expectedText).first(), `${label}: expected UI content visible`).toBeVisible();
        const expectedBrand = view.name.startsWith('admin-') ? 'refill-ai' : 'アキウメ';
        await expect(page).toHaveTitle(`キャンセル待ち | ${expectedBrand}`);

        if (view.name === 'customer-register') {
          const modeSwitch = page.getByRole('tablist', { name: '待ち方の切替' });
          const dateTab = modeSwitch.getByRole('tab', { name: '日付で待つ', exact: true });
          const flexTab = modeSwitch.getByRole('tab', { name: '曜日・時間帯でゆるく待つ' });
          await expect(dateTab).toBeVisible();
          await expect(flexTab).toBeVisible();
          await expect(dateTab.locator('.mode-switch-sub')).toHaveCount(0);
          const [dateBox, flexBox] = await Promise.all([dateTab.boundingBox(), flexTab.boundingBox()]);
          expect(dateBox.height, `${label}: tab heights`).toBe(flexBox.height);
          expect(dateBox.y, `${label}: tab alignment`).toBe(flexBox.y);
        }

        const metrics = await page.evaluate(() => ({
          scrollWidth: document.documentElement.scrollWidth,
          clientWidth: document.documentElement.clientWidth,
        }));
        expect(
          metrics.scrollWidth,
          `${label}: horizontal overflow detected (scrollWidth=${metrics.scrollWidth}, clientWidth=${metrics.clientWidth})`,
        ).toBeLessThanOrEqual(metrics.clientWidth);

        const screenshotPath = path.join(artifactDir, `${view.name}-${bp.label}.png`);
        await page.screenshot({ path: screenshotPath, fullPage: true });
        expect(fs.existsSync(screenshotPath), `${label}: screenshot must exist`).toBe(true);
        expect(fs.statSync(screenshotPath).size, `${label}: screenshot must be non-empty`).toBeGreaterThan(0);

        assertNoRuntimeErrors(collectors, label);
        collectors.dispose();
      }
    }
  });
});
