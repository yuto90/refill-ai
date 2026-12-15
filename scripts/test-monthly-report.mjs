import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createInMemoryFirestoreAdapter } from '../dist/data/firestore-adapter.js';
import { createPublicApp } from '../dist/index.js';
import { createLineWorker } from '../dist/routes/line-worker.js';
import {
  DEFAULT_PROD_SCHEDULER_JOB_NAME,
  DEFAULT_STAGING_SCHEDULER_JOB_NAME,
  isValidSchedulerJobNameHeader,
  resolveMonthlyReportSchedulerJobName,
} from '../dist/routes/monthly-report-worker.js';
import { LineMessagingError } from '../dist/services/line-messaging.js';
import {
  buildMonthlyReportFlexMessage,
  createInMemoryMonthlyReportDispatchStore,
  createMonthlyReportService,
  previousJstYearMonth,
} from '../dist/services/monthly-report.js';
import {
  collectMonthlyReportRows,
  createReadOnlyFirestoreFacade,
  escapeCsvField,
  formatReportCsv,
  formatReportTable,
  parseCliArgs,
  runCli,
} from './monthly-report.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SCHEDULER_SCRIPT = join(REPO_ROOT, 'scripts', 'setup-monthly-report-scheduler.sh');
const WORKER_QUEUE = 'fixture-monthly-report-queue';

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

async function seedTenantMonthlyActivity(store, tenantId, {
  month = '2026-03',
  slots = [],
  waitlistCount = 0,
  pushEnabled = true,
} = {}) {
  await store.setReportSettings(tenantId, { monthlyPushEnabled: pushEnabled });
  await store.createMenu(tenantId, 'menu-cut', {
    name: 'カット',
    durationMinutes: 60,
    priceYen: 6000,
    active: true,
  });
  await store.createMenu(tenantId, 'menu-unpriced', {
    name: '相談メニュー',
    durationMinutes: 30,
    active: true,
  });

  const [year, monthNum] = month.split('-').map(Number);
  for (let i = 0; i < waitlistCount; i++) {
    const day = String(10 + (i % 15)).padStart(2, '0');
    await store.registerWaitlist(tenantId, {
      waitlistId: `wl-${month}-${i + 1}`,
      targetDate: `${year}-${String(monthNum).padStart(2, '0')}-${day}`,
      userId: `U_CUSTOMER_WAIT_${tenantId}_${i + 1}`,
      menuId: 'menu-cut',
    });
  }

  for (let i = 0; i < slots.length; i++) {
    const spec = slots[i];
    const slotId = `slot-${month}-${i + 1}`;
    const day = String(5 + i).padStart(2, '0');
    const startAt = new Date(`${year}-${String(monthNum).padStart(2, '0')}-${day}T05:00:00Z`); // 14:00 JST
    await store.createSlot(tenantId, slotId, {
      startAt,
      durationMinutes: 60,
    });
    if (spec.applications) {
      let approveAppId;
      for (let j = 0; j < spec.applications.length; j++) {
        const appSpec = spec.applications[j];
        const appId = `app-${month}-${i + 1}-${j + 1}`;
        await store.submitApplication(tenantId, {
          applicationId: appId,
          slotId,
          userId: appSpec.userId,
          customerName: appSpec.customerName,
          visitType: appSpec.visitType,
          ...(appSpec.menuId ? { menuId: appSpec.menuId } : { freeTextMenu: appSpec.freeTextMenu ?? '自由希望' }),
        });
        if (appSpec.approve) {
          approveAppId = appId;
        }
      }
      if (approveAppId) {
        await store.approveApplication(tenantId, { slotId, applicationId: approveAppId });
      }
    }
  }
}

test('previousJstYearMonth handles year rollover and midnight JST / UTC boundary accurately', () => {
  // 2026-01-01 09:00 JST (2026-01-01 00:00 UTC) -> 2025-12
  assert.equal(previousJstYearMonth(new Date('2026-01-01T00:00:00Z')), '2025-12');
  // 2026-01-01 00:00 JST (2025-12-31 15:00 UTC) -> 2025-12
  assert.equal(previousJstYearMonth(new Date('2025-12-31T15:00:00Z')), '2025-12');
  // 2025-12-31 23:59:59 JST (2025-12-31 14:59:59 UTC) -> 2025-11
  assert.equal(previousJstYearMonth(new Date('2025-12-31T14:59:59Z')), '2025-11');
  // 2026-04-01 00:00 JST (2026-03-31 15:00 UTC) -> 2026-03
  assert.equal(previousJstYearMonth(new Date('2026-03-31T15:00:00Z')), '2026-03');
  // 2026-03-31 23:59:59 JST (2026-03-31 14:59:59 UTC) -> 2026-02
  assert.equal(previousJstYearMonth(new Date('2026-03-31T14:59:59Z')), '2026-02');
});

test('POST /internal/monthly-report returns 404 on public app, validates scheduler header & params on worker', async () => {
  const clock = new Date('2026-04-01T00:00:00Z'); // 2026-04-01 09:00 JST -> target month 2026-03
  const now = () => clock;
  const store = createInMemoryFirestoreAdapter(now);
  const dispatchStore = createInMemoryMonthlyReportDispatchStore();
  const pushes = [];
  const env = {
    APP_ENV: 'staging',
    GOOGLE_CLOUD_PROJECT: 'refill-staging-fixture',
    TASKS_REGION: 'asia-northeast1',
    LINE_TENANT_LIFF_ID_SALON_A: '2000000001-SalonALiff',
    LINE_TENANT_STAFF_USER_IDS_SALON_A: 'U_STAFF_A1',
    LINE_TENANT_ACCESS_TOKEN_SALON_A: 'secret-token-salon-a',
  };

  const publicApp = createPublicApp({
    getStore: () => store,
    pushMessage: async () => {},
    enqueueRefill: async () => {},
    enqueueTimeout: async () => {},
    enqueueAutoClose: async () => {},
    now,
    env,
  });

  const worker = createLineWorker(WORKER_QUEUE, {
    getStore: () => store,
    monthlyReportDispatchStore: dispatchStore,
    push: async (tenantId, userId, messages, retryKey) => {
      pushes.push({ tenantId, userId, messages, retryKey });
    },
    enqueue: async () => {},
    enqueueTimeout: async () => {},
    now,
    env,
    logInfo: () => {},
    logError: () => {},
  });

  // Public app must return 404 even with a valid scheduler header
  const pubRes = await publicApp.request('/internal/monthly-report', {
    method: 'POST',
    headers: { 'X-CloudScheduler-JobName': DEFAULT_STAGING_SCHEDULER_JOB_NAME },
  });
  assert.equal(pubRes.status, 404);

  // Missing header -> 400
  const missingHeader = await worker.request('/internal/monthly-report', { method: 'POST' });
  assert.equal(missingHeader.status, 400);

  // Unexpected job name -> 400
  const wrongJob = await worker.request('/internal/monthly-report', {
    method: 'POST',
    headers: { 'X-CloudScheduler-JobName': 'unexpected-job-name' },
  });
  assert.equal(wrongJob.status, 400);

  // Full path with wrong project -> 400
  const wrongProjectPath = await worker.request('/internal/monthly-report', {
    method: 'POST',
    headers: {
      'X-CloudScheduler-JobName':
        `projects/other-project-999/locations/asia-northeast1/jobs/${DEFAULT_STAGING_SCHEDULER_JOB_NAME}`,
    },
  });
  assert.equal(wrongProjectPath.status, 400);

  // Invalid month -> 400
  const badMonth = await worker.request('/internal/monthly-report', {
    method: 'POST',
    headers: {
      'X-CloudScheduler-JobName': DEFAULT_STAGING_SCHEDULER_JOB_NAME,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ month: '2026-13' }),
  });
  assert.equal(badMonth.status, 400);

  // Invalid dryRun -> 400
  const badDryRun = await worker.request('/internal/monthly-report?dryRun=maybe', {
    method: 'POST',
    headers: { 'X-CloudScheduler-JobName': DEFAULT_STAGING_SCHEDULER_JOB_NAME },
  });
  assert.equal(badDryRun.status, 400);

  // Invalid JSON body -> 400
  const badJson = await worker.request('/internal/monthly-report', {
    method: 'POST',
    headers: {
      'X-CloudScheduler-JobName': DEFAULT_STAGING_SCHEDULER_JOB_NAME,
      'Content-Type': 'application/json',
    },
    body: '{invalid-json',
  });
  assert.equal(badJson.status, 400);

  // Valid short job name -> 200
  const okShort = await worker.request('/internal/monthly-report', {
    method: 'POST',
    headers: { 'X-CloudScheduler-JobName': DEFAULT_STAGING_SCHEDULER_JOB_NAME },
  });
  assert.equal(okShort.status, 200);
  const shortJson = await okShort.json();
  assert.equal(shortJson.month, '2026-03');
  assert.equal(shortJson.dryRun, false);

  // Valid full resource path matching project & region -> 200
  const okFull = await worker.request('/internal/monthly-report?dryRun=true', {
    method: 'POST',
    headers: {
      'X-CloudScheduler-JobName':
        `projects/refill-staging-fixture/locations/asia-northeast1/jobs/${DEFAULT_STAGING_SCHEDULER_JOB_NAME}`,
    },
  });
  assert.equal(okFull.status, 200);
  assert.equal((await okFull.json()).dryRun, true);

  // Prod default job name resolution
  assert.equal(resolveMonthlyReportSchedulerJobName({ APP_ENV: 'prod' }), DEFAULT_PROD_SCHEDULER_JOB_NAME);
  assert.equal(
    resolveMonthlyReportSchedulerJobName({ APP_ENV: 'prod', MONTHLY_REPORT_SCHEDULER_JOB_NAME: 'custom-job' }),
    'custom-job',
  );
  assert.equal(isValidSchedulerJobNameHeader('custom-job', 'custom-job'), true);
  assert.equal(isValidSchedulerJobNameHeader('other-job', 'custom-job'), false);
});

test('sends 1 Flex card per staff (max 5, never customers), matches getMonthlyReport numbers, and skips ineligible tenants without halting others', async () => {
  let clock = new Date('2026-03-01T01:00:00Z');
  const now = () => clock;
  const store = createInMemoryFirestoreAdapter(now);
  const dispatchStore = createInMemoryMonthlyReportDispatchStore();

  // salon-a: ON, 6 staff configured (only first 5 must receive), 3 slots posted, 2 filled (1 priced 6000 + 1 unpriced), 3 applications, 2 waitlist added
  await seedTenantMonthlyActivity(store, 'salon-a', {
    month: '2026-03',
    pushEnabled: true,
    waitlistCount: 2,
    slots: [
      {
        applications: [
          { userId: 'U_CUST_SECRET_1', customerName: '山田 花子', visitType: 'new', menuId: 'menu-cut', approve: true },
          { userId: 'U_CUST_SECRET_2', customerName: '佐藤 健太', visitType: 'returning', menuId: 'menu-cut', approve: false },
        ],
      },
      {
        applications: [
          { userId: 'U_CUST_SECRET_3', customerName: '鈴木 美咲', visitType: 'returning', freeTextMenu: '前髪カット', approve: true },
        ],
      },
      { applications: [] },
    ],
  });

  // salon-off: push disabled
  await seedTenantMonthlyActivity(store, 'salon-off', { month: '2026-03', pushEnabled: false });

  // salon-no-staff: ON, no staff user IDs
  await seedTenantMonthlyActivity(store, 'salon-no-staff', { month: '2026-03', pushEnabled: true });

  // salon-no-token: ON, staff configured, missing access token
  await seedTenantMonthlyActivity(store, 'salon-no-token', { month: '2026-03', pushEnabled: true });

  // salon-no-liff: ON, staff & token configured, missing LIFF ID
  await seedTenantMonthlyActivity(store, 'salon-no-liff', { month: '2026-03', pushEnabled: true });

  // salon-zero: ON, completely 0 month -> should still send encouraging message
  await seedTenantMonthlyActivity(store, 'salon-zero', { month: '2026-03', pushEnabled: true });

  // Advance clock to 2026-04-01 09:00 JST (2026-04-01 00:00 UTC)
  clock = new Date('2026-04-01T00:00:00Z');

  const env = {
    LINE_TENANT_LIFF_ID_SALON_A: '2000000001-SalonALiff',
    LINE_TENANT_STAFF_USER_IDS_SALON_A: 'U_S1, U_S2, U_S3, U_S4, U_S5, U_S6',
    LINE_TENANT_ACCESS_TOKEN_SALON_A: 'TOK_SUPER_SECRET_A',

    LINE_TENANT_LIFF_ID_SALON_OFF: '2000000002-SalonOffLiff',
    LINE_TENANT_STAFF_USER_IDS_SALON_OFF: 'U_OFF_STAFF',
    LINE_TENANT_ACCESS_TOKEN_SALON_OFF: 'TOK_SUPER_SECRET_OFF',

    LINE_TENANT_LIFF_ID_SALON_NO_STAFF: '2000000003-NoStaffLiff',
    LINE_TENANT_ACCESS_TOKEN_SALON_NO_STAFF: 'TOK_SUPER_SECRET_NO_STAFF',

    LINE_TENANT_LIFF_ID_SALON_NO_TOKEN: '2000000004-NoTokenLiff',
    LINE_TENANT_STAFF_USER_IDS_SALON_NO_TOKEN: 'U_NOTOK_STAFF',

    LINE_TENANT_STAFF_USER_IDS_SALON_NO_LIFF: 'U_NOLIFF_STAFF',
    LINE_TENANT_ACCESS_TOKEN_SALON_NO_LIFF: 'TOK_SUPER_SECRET_NO_LIFF',

    LINE_TENANT_LIFF_ID_SALON_ZERO: '2000000006-SalonZeroLiff',
    LINE_TENANT_STAFF_USER_IDS_SALON_ZERO: 'U_ZERO_STAFF',
    LINE_TENANT_ACCESS_TOKEN_SALON_ZERO: 'TOK_SUPER_SECRET_ZERO',
  };

  const pushes = [];
  const infoLogs = [];
  const errorLogs = [];

  const service = createMonthlyReportService({
    getStore: () => store,
    dispatchStore,
    pushMessage: async (tenantId, userId, messages, retryKey) => {
      pushes.push({ tenantId, userId, messages, retryKey });
    },
    now,
    env,
    logInfo: (msg) => infoLogs.push(msg),
    logError: (msg) => errorLogs.push(msg),
  });

  const expectedReportA = await store.getMonthlyReport('salon-a', '2026-03');
  assert.equal(expectedReportA.filled, 2);
  assert.equal(expectedReportA.amountTotalYen, 6000);
  assert.equal(expectedReportA.unpricedCount, 1);
  assert.equal(expectedReportA.slotsPosted, 3);
  assert.equal(expectedReportA.applications, 3);
  assert.equal(expectedReportA.newCount, 1);
  assert.equal(expectedReportA.returningCount, 1);
  assert.equal(expectedReportA.waitlistAdded, 2);

  const summary = await service.run();
  assert.equal(summary.month, '2026-03');
  assert.equal(summary.dryRun, false);
  assert.equal(summary.sentTenants, 2); // salon-a & salon-zero
  assert.equal(summary.skippedTenants, 4); // off, no-staff, no-token, no-liff
  assert.equal(summary.failedTenants, 0);
  assert.equal(summary.errorTenants, 0);
  assert.equal(summary.sentDeliveries, 6); // 5 for salon-a + 1 for salon-zero

  // Verify salon-a recipients: exactly first 5 staff, 6th excluded, ZERO customers
  const salonAPushes = pushes.filter((p) => p.tenantId === 'salon-a');
  assert.deepEqual(salonAPushes.map((p) => p.userId), ['U_S1', 'U_S2', 'U_S3', 'U_S4', 'U_S5']);
  assert.equal(pushes.some((p) => p.userId.startsWith('U_CUST_')), false);

  // Verify 1 Flex message per staff and exact report figures + LIFF report URL
  for (const p of salonAPushes) {
    assert.equal(p.messages.length, 1);
    const msg = p.messages[0];
    assert.equal(msg.type, 'flex');
    assert.match(msg.altText, /3月レポート/);
    assert.match(msg.altText, /2件/);
    assert.match(msg.altText, /6,000円/);
    assert.match(msg.altText, /金額未入力 1件/);

    const texts = collectTexts(msg.contents).join('\n');
    assert.match(texts, /先月（3月）に埋まった枠：2件／回復金額：6,000円（金額未入力 1件）/);
    assert.match(texts, /募集した枠：3件（埋まり率 67%）・応募：3件/);
    assert.match(texts, /新規 1人／再来 1人/);
    assert.match(texts, /キャンセル待ち登録：＋2人/);

    const actions = collectActions(msg.contents);
    assert.deepEqual(actions, [
      {
        type: 'uri',
        label: '詳しく見る',
        uri: 'https://liff.line.me/2000000001-SalonALiff?view=admin&section=report',
      },
    ]);
  }

  // Verify skip reasons
  const byTenant = new Map(summary.results.map((r) => [r.tenantId, r]));
  assert.equal(byTenant.get('salon-off')?.reason, 'push_disabled');
  assert.equal(byTenant.get('salon-no-staff')?.reason, 'no_staff_recipients');
  assert.equal(byTenant.get('salon-no-token')?.reason, 'missing_access_token');
  assert.equal(byTenant.get('salon-no-liff')?.reason, 'missing_liff_config');

  // Verify PII & secrets NEVER appear in logs or summary JSON
  const combinedLogsAndSummary = JSON.stringify({ infoLogs, errorLogs, summary });
  for (const forbidden of [
    '山田 花子',
    '佐藤 健太',
    '鈴木 美咲',
    'U_CUST_SECRET_1',
    'U_S1',
    'U_S2',
    'U_ZERO_STAFF',
    'TOK_SUPER_SECRET_A',
    'TOK_SUPER_SECRET_OFF',
  ]) {
    assert.equal(
      combinedLogsAndSummary.includes(forbidden),
      false,
      `Logs/summary must not contain PII or secret: ${forbidden}`,
    );
  }
});

test('builds encouraging copy for zero-filled months (waitlist added, slots only, and all-zero)', () => {
  const uri = 'https://liff.line.me/2000000001-SalonALiff?view=admin&section=report';

  // Case 1: filled === 0, waitlistAdded > 0
  const msgWithWaitlist = buildMonthlyReportFlexMessage({
    month: '2026-03',
    slotsPosted: 0,
    applications: 0,
    filled: 0,
    fillRate: null,
    amountTotalYen: 0,
    unpricedCount: 0,
    newCount: 0,
    returningCount: 0,
    waitlistAdded: 4,
  }, uri);
  const text1 = collectTexts(msgWithWaitlist.contents).join('\n');
  assert.match(text1, /キャンセル待ち登録が＋4人増えました/);
  assert.match(text1, /すぐお知らせできます/);
  assert.match(text1, /埋まり率 —/);
  assert.match(msgWithWaitlist.altText, /＋4人/);

  // Case 2: filled === 0, slotsPosted > 0, waitlistAdded === 0
  const msgSlotsOnly = buildMonthlyReportFlexMessage({
    month: '2026-03',
    slotsPosted: 2,
    applications: 0,
    filled: 0,
    fillRate: 0,
    amountTotalYen: 0,
    unpricedCount: 0,
    newCount: 0,
    returningCount: 0,
    waitlistAdded: 0,
  }, uri);
  const text2 = collectTexts(msgSlotsOnly.contents).join('\n');
  assert.match(text2, /募集の準備が整っています/);
  assert.match(text2, /埋まり率 0%/);

  // Case 3: all 0 month (slotsPosted === 0, filled === 0, waitlistAdded === 0)
  const msgAllZero = buildMonthlyReportFlexMessage({
    month: '2026-03',
    slotsPosted: 0,
    applications: 0,
    filled: 0,
    fillRate: null,
    amountTotalYen: 0,
    unpricedCount: 0,
    newCount: 0,
    returningCount: 0,
    waitlistAdded: 0,
  }, uri);
  const text3 = collectTexts(msgAllZero.contents).join('\n');
  assert.match(text3, /先月は空き枠の発生がありませんでした/);
  assert.match(text3, /管理画面から枠を登録するだけ/);
  assert.deepEqual(collectActions(msgAllZero.contents), [
    { type: 'uri', label: '詳しく見る', uri },
  ]);
});

test('prevents duplicate pushes on rerun, retries only failed staff, and isolates tenant errors', async () => {
  const clock = new Date('2026-04-01T00:00:00Z');
  const now = () => clock;
  const store = createInMemoryFirestoreAdapter(now);
  const dispatchStore = createInMemoryMonthlyReportDispatchStore();

  await seedTenantMonthlyActivity(store, 'salon-a', { month: '2026-03', pushEnabled: true });
  await seedTenantMonthlyActivity(store, 'salon-b', { month: '2026-03', pushEnabled: true });

  const env = {
    LINE_TENANT_LIFF_ID_SALON_A: '2000000001-SalonALiff',
    LINE_TENANT_STAFF_USER_IDS_SALON_A: 'U_A1,U_A2,U_A3',
    LINE_TENANT_ACCESS_TOKEN_SALON_A: 'TOK_A',
    LINE_TENANT_LIFF_ID_SALON_B: '2000000002-SalonBLiff',
    LINE_TENANT_STAFF_USER_IDS_SALON_B: 'U_B1',
    LINE_TENANT_ACCESS_TOKEN_SALON_B: 'TOK_B',
  };

  let failA2 = true;
  const attempts = [];
  const errorLogs = [];

  const worker = createLineWorker(WORKER_QUEUE, {
    getStore: () => store,
    monthlyReportDispatchStore: dispatchStore,
    push: async (tenantId, userId, _messages, retryKey) => {
      attempts.push({ tenantId, userId, retryKey });
      if (tenantId === 'salon-a' && userId === 'U_A2' && failA2) {
        throw new LineMessagingError('http', 500);
      }
    },
    enqueue: async () => {},
    enqueueTimeout: async () => {},
    now,
    env,
    logInfo: () => {},
    logError: (msg) => errorLogs.push(msg),
  });

  // Run 1: U_A2 fails -> salon-b still succeeds, worker returns 503 so Scheduler retries
  const res1 = await worker.request('/internal/monthly-report', {
    method: 'POST',
    headers: { 'X-CloudScheduler-JobName': DEFAULT_STAGING_SCHEDULER_JOB_NAME },
  });
  assert.equal(res1.status, 503);
  const body1 = await res1.json();
  assert.equal(body1.sentTenants, 1); // salon-b
  assert.equal(body1.failedTenants, 1); // salon-a partial_failure
  assert.equal(body1.sentDeliveries, 3); // U_A1, U_A3, U_B1
  assert.equal(body1.failedDeliveries, 1); // U_A2

  const dispatchA1 = await dispatchStore.getDispatch('salon-a', '2026-03');
  assert.equal(dispatchA1?.status, 'partial');
  assert.deepEqual(dispatchA1?.notifiedUserIds, ['U_A1', 'U_A3']);
  assert.deepEqual(dispatchA1?.failedUserIds, ['U_A2']);

  const dispatchB1 = await dispatchStore.getDispatch('salon-b', '2026-03');
  assert.equal(dispatchB1?.status, 'completed');
  assert.deepEqual(dispatchB1?.notifiedUserIds, ['U_B1']);

  // Verify error log does NOT leak staff userId or token
  assert.equal(errorLogs.join('\n').includes('U_A2'), false);
  assert.equal(errorLogs.join('\n').includes('TOK_A'), false);

  // Run 2 (retry): ONLY U_A2 is pushed; U_A1, U_A3, U_B1 are NOT pushed again
  failA2 = false;
  attempts.length = 0;
  const res2 = await worker.request('/internal/monthly-report', {
    method: 'POST',
    headers: { 'X-CloudScheduler-JobName': DEFAULT_STAGING_SCHEDULER_JOB_NAME },
  });
  assert.equal(res2.status, 200);
  assert.deepEqual(
    attempts.map((a) => `${a.tenantId}:${a.userId}`),
    ['salon-a:U_A2'],
  );

  const dispatchA2 = await dispatchStore.getDispatch('salon-a', '2026-03');
  assert.equal(dispatchA2?.status, 'completed');
  assert.deepEqual(dispatchA2?.notifiedUserIds.sort(), ['U_A1', 'U_A2', 'U_A3']);
  assert.deepEqual(dispatchA2?.failedUserIds, []);

  // Run 3 (duplicate rerun): zero pushes at all
  attempts.length = 0;
  const res3 = await worker.request('/internal/monthly-report', {
    method: 'POST',
    headers: { 'X-CloudScheduler-JobName': DEFAULT_STAGING_SCHEDULER_JOB_NAME },
  });
  assert.equal(res3.status, 200);
  assert.equal(attempts.length, 0);
  const body3 = await res3.json();
  assert.equal(body3.skippedTenants, 2);
  assert.equal(body3.results.every((r) => r.reason === 'already_sent'), true);
});

test('dryRun sends nothing, writes no dispatch records, and returns planned Flex message summary', async () => {
  const clock = new Date('2026-04-01T00:00:00Z');
  const now = () => clock;
  const store = createInMemoryFirestoreAdapter(now);
  const dispatchStore = createInMemoryMonthlyReportDispatchStore();
  let dispatchWriteCalls = 0;
  const guardedDispatchStore = {
    getDispatch: (...args) => dispatchStore.getDispatch(...args),
    recordStaffDelivery: async (...args) => {
      dispatchWriteCalls++;
      return dispatchStore.recordStaffDelivery(...args);
    },
    markCompleted: async (...args) => {
      dispatchWriteCalls++;
      return dispatchStore.markCompleted(...args);
    },
  };

  await seedTenantMonthlyActivity(store, 'salon-a', { month: '2026-03', pushEnabled: true, waitlistCount: 1 });
  const pushes = [];
  const env = {
    LINE_TENANT_LIFF_ID_SALON_A: '2000000001-SalonALiff',
    LINE_TENANT_STAFF_USER_IDS_SALON_A: 'U_S1,U_S2',
    LINE_TENANT_ACCESS_TOKEN_SALON_A: 'TOK_SECRET_DRY',
  };

  const worker = createLineWorker(WORKER_QUEUE, {
    getStore: () => store,
    monthlyReportDispatchStore: guardedDispatchStore,
    push: async (tenantId, userId, messages) => {
      pushes.push({ tenantId, userId, messages });
    },
    enqueue: async () => {},
    enqueueTimeout: async () => {},
    now,
    env,
    logInfo: () => {},
    logError: () => {},
  });

  const res = await worker.request('/internal/monthly-report', {
    method: 'POST',
    headers: {
      'X-CloudScheduler-JobName': DEFAULT_STAGING_SCHEDULER_JOB_NAME,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ month: '2026-03', dryRun: true }),
  });
  assert.equal(res.status, 200);
  const json = await res.json();

  assert.equal(pushes.length, 0);
  assert.equal(dispatchWriteCalls, 0);
  assert.equal(await dispatchStore.getDispatch('salon-a', '2026-03'), undefined);
  assert.equal(json.dryRun, true);
  assert.equal(json.dryRunTenants, 1);
  assert.equal(json.sentDeliveries, 0);
  assert.equal(json.results[0].status, 'dry_run');
  assert.equal(json.results[0].pendingRecipientCount, 2);
  assert.equal(json.results[0].reportUri, 'https://liff.line.me/2000000001-SalonALiff?view=admin&section=report');
  assert.equal(json.results[0].message.type, 'flex');

  // No staff userIds or access tokens in dryRun response
  const rawJson = JSON.stringify(json);
  assert.equal(rawJson.includes('U_S1'), false);
  assert.equal(rawJson.includes('TOK_SECRET_DRY'), false);
});

test('setup-monthly-report-scheduler.sh is idempotent across 2 runs and enforces env safety guards', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'refill-scheduler-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const binDir = join(dir, 'bin');
  const stateFile = join(dir, 'state.json');
  const callsFile = join(dir, 'calls.jsonl');
  mkdirSync(binDir, { recursive: true });
  writeFileSync(join(binDir, 'package.json'), '{"type":"module"}\n');

  const initialState = {
    services: {
      'refill-staging-smoke': {
        url: 'https://refill-staging-smoke-abc.a.run.app',
        iamBindings: [],
      },
      'refill-line-worker': {
        url: 'https://refill-line-worker-xyz.a.run.app',
        iamBindings: [],
      },
    },
    jobs: {},
  };
  writeFileSync(stateFile, JSON.stringify(initialState, null, 2));
  writeFileSync(callsFile, '');

  const mockGcloud = `#!/usr/bin/env node
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';

const stateFile = process.env.MOCK_SCHEDULER_STATE;
const callsFile = process.env.MOCK_SCHEDULER_CALLS;
const args = process.argv.slice(2);
const state = JSON.parse(readFileSync(stateFile, 'utf8'));
appendFileSync(callsFile, JSON.stringify({ args }) + '\\n');

function getFlag(prefix) {
  const found = args.find((a) => a.startsWith(prefix));
  return found ? found.slice(prefix.length) : undefined;
}
function save() {
  writeFileSync(stateFile, JSON.stringify(state, null, 2));
}

if (args[0] === 'run' && args[1] === 'services' && args[2] === 'describe') {
  const svc = state.services[args[3]];
  if (!svc) process.exit(1);
  if (getFlag('--format=') === 'value(status.url)') {
    process.stdout.write(svc.url + '\\n');
    process.exit(0);
  }
  process.exit(1);
}

if (args[0] === 'run' && args[1] === 'services' && args[2] === 'add-iam-policy-binding') {
  const svc = state.services[args[3]];
  if (!svc) process.exit(1);
  const member = getFlag('--member=');
  const role = getFlag('--role=');
  const key = role + ':' + member;
  if (!svc.iamBindings.includes(key)) svc.iamBindings.push(key);
  save();
  process.exit(0);
}

if (args[0] === 'scheduler' && args[1] === 'jobs' && args[2] === 'describe') {
  const name = args[3];
  const project = getFlag('--project=');
  const location = getFlag('--location=');
  const fullKey = project + '/' + location + '/' + name;
  if (!state.jobs[fullKey]) process.exit(1);
  process.stdout.write(JSON.stringify(state.jobs[fullKey]) + '\\n');
  process.exit(0);
}

if (args[0] === 'scheduler' && args[1] === 'jobs' && (args[2] === 'create' || args[2] === 'update') && args[3] === 'http') {
  const mode = args[2];
  const name = args[4];
  const project = getFlag('--project=');
  const location = getFlag('--location=');
  const fullKey = project + '/' + location + '/' + name;
  if (mode === 'create' && state.jobs[fullKey]) {
    process.stderr.write('Job already exists\\n');
    process.exit(1);
  }
  if (mode === 'update' && !state.jobs[fullKey]) {
    process.stderr.write('Job does not exist\\n');
    process.exit(1);
  }
  if (mode === 'create' && !getFlag('--headers=')) {
    process.stderr.write('create must pass --headers\\n');
    process.exit(1);
  }
  if (mode === 'update' && !getFlag('--update-headers=')) {
    process.stderr.write('update must pass --update-headers\\n');
    process.exit(1);
  }
  state.jobs[fullKey] = {
    name,
    project,
    location,
    schedule: getFlag('--schedule='),
    timeZone: getFlag('--time-zone='),
    uri: getFlag('--uri='),
    httpMethod: getFlag('--http-method='),
    headers: getFlag('--headers=') ?? getFlag('--update-headers='),
    messageBody: getFlag('--message-body='),
    oidcServiceAccountEmail: getFlag('--oidc-service-account-email='),
    oidcTokenAudience: getFlag('--oidc-token-audience='),
    maxRetryAttempts: getFlag('--max-retry-attempts='),
    minBackoff: getFlag('--min-backoff='),
    maxBackoff: getFlag('--max-backoff='),
    attemptDeadline: getFlag('--attempt-deadline='),
  };
  save();
  process.exit(0);
}

process.stderr.write('Unhandled mock gcloud call: ' + args.join(' ') + '\\n');
process.exit(1);
`;
  const gcloudPath = join(binDir, 'gcloud');
  writeFileSync(gcloudPath, mockGcloud);
  chmodSync(gcloudPath, 0o755);

  const baseEnv = {
    PATH: `${binDir}:${process.env.PATH}`,
    MOCK_SCHEDULER_STATE: stateFile,
    MOCK_SCHEDULER_CALLS: callsFile,
  };

  // --help exits 0
  const helpRes = spawnSync('bash', [SCHEDULER_SCRIPT, '--help'], { env: baseEnv, encoding: 'utf8' });
  assert.equal(helpRes.status, 0);
  assert.match(helpRes.stdout, /0 9 1 \* \*/);

  // Missing env fails
  const missingEnvRes = spawnSync('bash', [SCHEDULER_SCRIPT], { env: baseEnv, encoding: 'utf8' });
  assert.notEqual(missingEnvRes.status, 0);

  // Cross-env guard: staging rejects prod project name
  const crossEnvRes = spawnSync('bash', [SCHEDULER_SCRIPT, 'staging', '--project', 'refill-prod-999'], {
    env: baseEnv,
    encoding: 'utf8',
  });
  assert.notEqual(crossEnvRes.status, 0);
  assert.match(crossEnvRes.stderr, /誤爆防止/);

  // Cross-env guard: prod rejects staging worker service name
  const crossEnvProdRes = spawnSync(
    'bash',
    [SCHEDULER_SCRIPT, 'prod', '--project', 'refill-prod-123', '--worker-service', 'refill-staging-smoke'],
    { env: baseEnv, encoding: 'utf8' },
  );
  assert.notEqual(crossEnvProdRes.status, 0);
  assert.match(crossEnvProdRes.stderr, /誤爆防止/);

  // Staging Run 1: creates 1 job + grants service-scoped run.invoker
  const stgEnv = { ...baseEnv, STAGING_GCP_PROJECT_ID: 'refill-staging-123' };
  const run1 = spawnSync('bash', [SCHEDULER_SCRIPT, 'staging'], { env: stgEnv, encoding: 'utf8' });
  assert.equal(run1.status, 0, run1.stderr);
  assert.match(run1.stdout, /created/);

  const stateAfter1 = JSON.parse(readFileSync(stateFile, 'utf8'));
  assert.deepEqual(Object.keys(stateAfter1.jobs), ['refill-staging-123/asia-northeast1/refill-staging-monthly-report']);
  assert.deepEqual(stateAfter1.services['refill-staging-smoke'].iamBindings, [
    'roles/run.invoker:serviceAccount:refill-smoke-dispatch@refill-staging-123.iam.gserviceaccount.com',
  ]);
  assert.deepEqual(stateAfter1.jobs['refill-staging-123/asia-northeast1/refill-staging-monthly-report'], {
    name: 'refill-staging-monthly-report',
    project: 'refill-staging-123',
    location: 'asia-northeast1',
    schedule: '0 9 1 * *',
    timeZone: 'Asia/Tokyo',
    uri: 'https://refill-staging-smoke-abc.a.run.app/internal/monthly-report',
    httpMethod: 'POST',
    headers: 'Content-Type=application/json',
    messageBody: '{}',
    oidcServiceAccountEmail: 'refill-smoke-dispatch@refill-staging-123.iam.gserviceaccount.com',
    oidcTokenAudience: 'https://refill-staging-smoke-abc.a.run.app',
    maxRetryAttempts: '3',
    minBackoff: '30s',
    maxBackoff: '300s',
    attemptDeadline: '180s',
  });

  // Staging Run 2: updates in place without creating duplicates; resulting state is identical
  const run2 = spawnSync('bash', [SCHEDULER_SCRIPT, 'staging'], { env: stgEnv, encoding: 'utf8' });
  assert.equal(run2.status, 0, run2.stderr);
  assert.match(run2.stdout, /updated/);

  const stateAfter2 = JSON.parse(readFileSync(stateFile, 'utf8'));
  assert.deepEqual(stateAfter2, stateAfter1);

  // Prod Run 1 & Run 2: idempotent prod job
  const prodEnv = { ...baseEnv, PROD_GCP_PROJECT_ID: 'refill-prod-123' };
  const prodRun1 = spawnSync('bash', [SCHEDULER_SCRIPT, 'prod'], { env: prodEnv, encoding: 'utf8' });
  assert.equal(prodRun1.status, 0, prodRun1.stderr);
  const prodState1 = JSON.parse(readFileSync(stateFile, 'utf8'));
  assert.equal(Object.keys(prodState1.jobs).length, 2);
  assert.equal(
    prodState1.jobs['refill-prod-123/asia-northeast1/refill-prod-monthly-report'].oidcServiceAccountEmail,
    'refill-line-dispatch@refill-prod-123.iam.gserviceaccount.com',
  );
  const prodRun2 = spawnSync('bash', [SCHEDULER_SCRIPT, 'prod'], { env: prodEnv, encoding: 'utf8' });
  assert.equal(prodRun2.status, 0, prodRun2.stderr);
  const prodState2 = JSON.parse(readFileSync(stateFile, 'utf8'));
  assert.deepEqual(prodState2, prodState1);
});

test('scripts/monthly-report.mjs renders table & CSV, stays strictly read-only, and never leaks PII', async () => {
  // Argument parsing & validation
  assert.equal(parseCliArgs(['--help']).help, true);
  assert.deepEqual(
    parseCliArgs(['--project', 'refill-staging-123'], { now: () => new Date('2026-01-01T00:00:00Z') }),
    { help: false, projectId: 'refill-staging-123', month: '2025-12', csv: false },
  );
  assert.throws(() => parseCliArgs(['--project', 'refill-staging-123', '--month', '2026-99']), /YYYY-MM/);
  assert.throws(() => parseCliArgs([]), /--project/);

  // CSV escaping
  assert.equal(escapeCsvField('plain'), 'plain');
  assert.equal(escapeCsvField('a,b'), '"a,b"');
  assert.equal(escapeCsvField('a"b'), '"a""b"');
  assert.equal(escapeCsvField('line1\nline2'), '"line1\nline2"');

  // Read-only Firestore facade blocks all writes
  const facade = createReadOnlyFirestoreFacade({
    collection: () => ({
      get: async () => ({ docs: [] }),
      listDocuments: async () => [],
      where: () => ({ get: async () => ({ docs: [] }) }),
    }),
    doc: () => ({ get: async () => ({ data: () => undefined }) }),
    runTransaction: () => {
      throw new Error('should not reach underlying firestore');
    },
  });
  assert.throws(() => facade.runTransaction(), /Read-only/);
  assert.equal('set' in facade.doc('tenants/salon-a/reportDispatches/2026-03'), false);
  assert.equal('create' in facade.doc('tenants/salon-a/reportDispatches/2026-03'), false);

  // Seed data with customer names & userIds to verify zero PII leakage
  let clock = new Date('2026-03-01T01:00:00Z');
  const store = createInMemoryFirestoreAdapter(() => clock);
  const dispatchStore = createInMemoryMonthlyReportDispatchStore();

  await seedTenantMonthlyActivity(store, 'salon-alpha', {
    month: '2026-03',
    pushEnabled: true,
    waitlistCount: 3,
    slots: [
      {
        applications: [
          { userId: 'U_CUST_ALPHA_1', customerName: '田中 秘密', visitType: 'new', menuId: 'menu-cut', approve: true },
        ],
      },
      {
        applications: [
          { userId: 'U_CUST_ALPHA_2', customerName: '高橋 太郎', visitType: 'returning', freeTextMenu: 'ケア', approve: true },
        ],
      },
    ],
  });
  await dispatchStore.recordStaffDelivery('salon-alpha', '2026-03', {
    recipientCount: 1,
    userId: 'U_STAFF_ALPHA_SECRET',
    succeeded: true,
    now: new Date('2026-04-01T00:00:00Z'),
  });
  await dispatchStore.markCompleted('salon-alpha', '2026-03', {
    recipientCount: 1,
    now: new Date('2026-04-01T00:00:00Z'),
  });

  await seedTenantMonthlyActivity(store, 'salon-beta', {
    month: '2026-03',
    pushEnabled: false,
    waitlistCount: 0,
    slots: [],
  });

  // Guarded read-only reader
  let writeAttempted = false;
  const readOnlyStore = {
    listTenantIds: () => store.listTenantIds(),
    getMonthlyReport: (t, m) => store.getMonthlyReport(t, m),
    getReportSettings: (t) => store.getReportSettings(t),
  };
  const readOnlyDispatchStore = {
    getDispatch: (t, m) => dispatchStore.getDispatch(t, m),
    recordStaffDelivery: () => {
      writeAttempted = true;
      throw new Error('write forbidden');
    },
    markCompleted: () => {
      writeAttempted = true;
      throw new Error('write forbidden');
    },
  };

  const rows = await collectMonthlyReportRows({
    store: readOnlyStore,
    dispatchStore: readOnlyDispatchStore,
    month: '2026-03',
  });
  assert.equal(writeAttempted, false);
  assert.equal(rows.length, 2);
  assert.deepEqual(rows[0], {
    tenantId: 'salon-alpha',
    month: '2026-03',
    slotsPosted: 2,
    filled: 2,
    fillRate: 1,
    amountTotalYen: 6000,
    unpricedCount: 1,
    applications: 2,
    newCount: 1,
    returningCount: 1,
    waitlistAdded: 3,
    monthlyPushEnabled: true,
    dispatchStatus: 'sent',
  });
  assert.deepEqual(rows[1], {
    tenantId: 'salon-beta',
    month: '2026-03',
    slotsPosted: 0,
    filled: 0,
    fillRate: null,
    amountTotalYen: 0,
    unpricedCount: 0,
    applications: 0,
    newCount: 0,
    returningCount: 0,
    waitlistAdded: 0,
    monthlyPushEnabled: false,
    dispatchStatus: 'unsent',
  });

  // Table CLI execution
  const tableOut = [];
  const tableErr = [];
  const tableExit = await runCli(['--project', 'refill-staging-123', '--month', '2026-03'], {
    stdout: (line) => tableOut.push(line),
    stderr: (line) => tableErr.push(line),
    createReader: async () => ({ store: readOnlyStore, dispatchStore: readOnlyDispatchStore }),
  });
  assert.equal(tableExit, 0);
  assert.equal(tableErr.length, 0);
  const tableText = tableOut.join('\n');
  assert.match(tableText, /salon-alpha/);
  assert.match(tableText, /salon-beta/);
  assert.match(tableText, /6,000円/);
  assert.match(tableText, /100%/);
  assert.match(tableText, /送信済/);
  assert.match(tableText, /未送信/);
  assert.match(tableText, /OFF/);

  // CSV CLI execution
  const csvOut = [];
  const csvExit = await runCli(['--project', 'refill-staging-123', '--month', '2026-03', '--csv'], {
    stdout: (line) => csvOut.push(line),
    stderr: () => {},
    createReader: async () => ({ store: readOnlyStore, dispatchStore: readOnlyDispatchStore }),
  });
  assert.equal(csvExit, 0);
  const csvText = csvOut.join('\n');
  const csvLines = csvText.split('\n');
  assert.equal(
    csvLines[0],
    'tenant_id,month,slots_posted,filled,fill_rate_pct,amount_total_yen,unpriced_count,applications,new_count,returning_count,waitlist_added,monthly_push_enabled,dispatch_status',
  );
  assert.equal(csvLines[1], 'salon-alpha,2026-03,2,2,100,6000,1,2,1,1,3,ON,sent');
  assert.equal(csvLines[2], 'salon-beta,2026-03,0,0,,0,0,0,0,0,0,OFF,unsent');

  // Verify zero PII in table or CSV output
  for (const forbidden of ['田中 秘密', '高橋 太郎', 'U_CUST_ALPHA_1', 'U_CUST_ALPHA_2', 'U_STAFF_ALPHA_SECRET']) {
    assert.equal(tableText.includes(forbidden), false, `Table must not leak ${forbidden}`);
    assert.equal(csvText.includes(forbidden), false, `CSV must not leak ${forbidden}`);
  }

  // Invalid month via CLI exits non-zero
  const badExit = await runCli(['--project', 'refill-staging-123', '--month', 'invalid'], {
    stdout: () => {},
    stderr: () => {},
    createReader: async () => {
      throw new Error('must not connect to Firestore on invalid args');
    },
  });
  assert.equal(badExit, 1);

  // Format empty table gracefully
  assert.match(formatReportTable([], { month: '2026-03', projectId: 'refill-staging-123' }), /対象店舗なし/);
  assert.equal(formatReportCsv([]).split('\n').length, 1);
});
