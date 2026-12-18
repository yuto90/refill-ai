import { createHash } from 'node:crypto';
import { Firestore, Timestamp } from '@google-cloud/firestore';
import { getRuntimeFirestoreAdapter, type FirestoreAdapter } from '../data/firestore-adapter.js';
import {
  assertTenantId,
  isScheduleDocumentId,
  isYearMonth,
  jstYearMonth,
  shiftYearMonth,
  type E2eTenantSettings,
  type MonthlyReport,
  type ReportSettings,
} from '../data/types.js';
import {
  buildLiffAdminUrl,
  LIFF_BASE_URL,
  LiffConfigError,
  tryResolveLiffConfig,
} from './liff-config.js';
import { LineMessagingError, pushMessage as defaultPushMessage, type LineMessage } from './line-messaging.js';
import {
  getE2eExecutionScope,
  isE2eTenantAllowed,
  isStaleE2eEpochError,
  runWithE2eExecutionScope,
  StaleE2eEpochError,
} from './e2e-auth.js';
import { getStaffUserIds } from './staff-auth.js';
import { MAX_STAFF_RECIPIENTS } from './staff-notifier.js';

const MAX_LINE_URI_LENGTH = 1000;
const MAX_ALT_TEXT_LENGTH = 400;

export type MonthlyReportDispatchStatus = 'partial' | 'completed';

export interface MonthlyReportDispatchRecord {
  month: string;
  notifiedUserIds: string[];
  failedUserIds: string[];
  status: MonthlyReportDispatchStatus;
  recipientCount: number;
  dispatchedAt?: Date;
  updatedAt: Date;
}

export interface MonthlyReportDispatchStore {
  getDispatch(tenantId: string, month: string): Promise<MonthlyReportDispatchRecord | undefined>;
  recordStaffDelivery(
    tenantId: string,
    month: string,
    update: {
      recipientCount: number;
      userId: string;
      succeeded: boolean;
      now: Date;
      verifyE2eGuard?: () => Promise<boolean>;
    },
  ): Promise<MonthlyReportDispatchRecord>;
  markCompleted(
    tenantId: string,
    month: string,
    update: {
      recipientCount: number;
      now: Date;
      verifyE2eGuard?: () => Promise<boolean>;
    },
  ): Promise<MonthlyReportDispatchRecord>;
  clearTenant?(tenantId: string): Promise<number>;
}

export type MonthlyReportSkipReason =
  | 'push_disabled'
  | 'no_staff_recipients'
  | 'missing_access_token'
  | 'missing_liff_config'
  | 'already_sent';

export interface MonthlyReportTenantResult {
  tenantId: string;
  month: string;
  status: 'sent' | 'partial_failure' | 'failed' | 'skipped' | 'dry_run' | 'error';
  reason?: MonthlyReportSkipReason | string;
  recipientCount: number;
  pendingRecipientCount: number;
  sentCount: number;
  alreadySentCount: number;
  failedCount: number;
  report?: MonthlyReport;
  reportUri?: string;
  message?: LineMessage;
}

export interface MonthlyReportRunOptions {
  month?: string;
  dryRun?: boolean;
  bypassE2eCronGuard?: boolean;
}

export interface MonthlyReportRunSummary {
  month: string;
  dryRun: boolean;
  tenantCount: number;
  sentTenants: number;
  skippedTenants: number;
  failedTenants: number;
  errorTenants: number;
  dryRunTenants: number;
  sentDeliveries: number;
  failedDeliveries: number;
  results: MonthlyReportTenantResult[];
}

export type MonthlyReportStore = Pick<
  FirestoreAdapter,
  'listTenantIds' | 'getMonthlyReport' | 'getReportSettings'
> & Partial<Pick<FirestoreAdapter, 'getE2eResetEpoch'>>;

export interface MonthlyReportServiceOptions {
  getStore?: () => MonthlyReportStore;
  dispatchStore?: MonthlyReportDispatchStore;
  getDispatchStore?: () => MonthlyReportDispatchStore;
  pushMessage?: typeof defaultPushMessage;
  now?: () => Date;
  env?: NodeJS.ProcessEnv;
  maxRecipients?: number;
  logInfo?: (message: string) => void;
  logError?: (message: string) => void;
}

export function previousJstYearMonth(now: Date = new Date()): string {
  return shiftYearMonth(jstYearMonth(now), -1);
}

export function lineAccessTokenEnvKey(tenantId: string): string {
  assertTenantId(tenantId);
  return tenantId === 'default'
    ? 'LINE_CHANNEL_ACCESS_TOKEN'
    : 'LINE_TENANT_ACCESS_TOKEN_' + tenantId.toUpperCase().replaceAll('-', '_');
}

export function hasLineAccessToken(
  tenantId: string,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const token = env[lineAccessTokenEnvKey(tenantId)];
  return typeof token === 'string' && token.trim().length > 0;
}

export function monthlyReportRetryKey(tenantId: string, month: string, userId: string): string {
  const bytes = createHash('sha256')
    .update(JSON.stringify(['monthly-report', tenantId, month, userId]))
    .digest();
  // LINE X-Line-Retry-Key requires a UUID.
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.subarray(0, 16).toString('hex');
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
}

function dispatchDocumentPath(tenantId: string, month: string): string {
  assertTenantId(tenantId);
  if (!isYearMonth(month)) {
    throw new TypeError('Invalid month');
  }
  return `tenants/${tenantId}/reportDispatches/${month}`;
}

function asDate(value: Date | Timestamp): Date {
  return value instanceof Timestamp ? value.toDate() : value;
}

function readDispatchRecord(value: unknown): MonthlyReportDispatchRecord | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const raw = value as Partial<Omit<MonthlyReportDispatchRecord, 'dispatchedAt' | 'updatedAt'>> & {
    dispatchedAt?: Date | Timestamp;
    updatedAt?: Date | Timestamp;
  };
  if (typeof raw.month !== 'string' || !isYearMonth(raw.month)) return undefined;
  const notifiedUserIds = Array.isArray(raw.notifiedUserIds)
    ? raw.notifiedUserIds.filter((id): id is string => typeof id === 'string' && id.length > 0)
    : [];
  const failedUserIds = Array.isArray(raw.failedUserIds)
    ? raw.failedUserIds.filter((id): id is string => typeof id === 'string' && id.length > 0)
    : [];
  const status: MonthlyReportDispatchStatus = raw.status === 'completed' ? 'completed' : 'partial';
  const recipientCount = typeof raw.recipientCount === 'number' && Number.isInteger(raw.recipientCount) && raw.recipientCount >= 0
    ? raw.recipientCount
    : notifiedUserIds.length + failedUserIds.length;
  const updatedAt = raw.updatedAt ? asDate(raw.updatedAt) : new Date(0);
  return {
    month: raw.month,
    notifiedUserIds,
    failedUserIds,
    status,
    recipientCount,
    ...(raw.dispatchedAt ? { dispatchedAt: asDate(raw.dispatchedAt) } : {}),
    updatedAt,
  };
}

function applyStaffDelivery(
  existing: MonthlyReportDispatchRecord | undefined,
  month: string,
  update: { recipientCount: number; userId: string; succeeded: boolean; now: Date },
): MonthlyReportDispatchRecord {
  const notified = new Set<string>(existing?.notifiedUserIds ?? []);
  const failed = new Set<string>(existing?.failedUserIds ?? []);
  if (update.succeeded) {
    notified.add(update.userId);
    failed.delete(update.userId);
  } else if (!notified.has(update.userId)) {
    failed.add(update.userId);
  }
  const keepCompleted = existing?.status === 'completed' && failed.size === 0 && existing.dispatchedAt !== undefined;
  return {
    month,
    notifiedUserIds: [...notified],
    failedUserIds: [...failed],
    status: keepCompleted ? 'completed' : 'partial',
    recipientCount: update.recipientCount,
    ...(keepCompleted && existing?.dispatchedAt ? { dispatchedAt: existing.dispatchedAt } : {}),
    updatedAt: update.now,
  };
}

function applyCompleted(
  existing: MonthlyReportDispatchRecord | undefined,
  month: string,
  update: { recipientCount: number; now: Date },
): MonthlyReportDispatchRecord {
  return {
    month,
    notifiedUserIds: [...(existing?.notifiedUserIds ?? [])],
    failedUserIds: [],
    status: 'completed',
    recipientCount: update.recipientCount,
    dispatchedAt: existing?.dispatchedAt ?? update.now,
    updatedAt: update.now,
  };
}

async function assertE2eScopeInFirestoreTransaction(
  firestore: Pick<Firestore, 'doc'>,
  transaction: FirebaseFirestore.Transaction,
  tenantId: string,
): Promise<void> {
  const scope = getE2eExecutionScope();
  if (!scope || scope.tenantId !== tenantId) return;

  if (scope.expectedResetEpoch !== undefined) {
    const e2eSnap = await transaction.get(firestore.doc(`tenants/${tenantId}/settings/e2e`));
    const raw = e2eSnap.data();
    const currentEpoch =
      raw && typeof raw === 'object' && isScheduleDocumentId((raw as Partial<E2eTenantSettings>).resetEpoch)
        ? (raw as E2eTenantSettings).resetEpoch
        : null;
    if (currentEpoch !== scope.expectedResetEpoch) {
      throw new StaleE2eEpochError();
    }
  }

  if (scope.requireMonthlyPushEnabled === true) {
    const reportSnap = await transaction.get(firestore.doc(`tenants/${tenantId}/settings/report`));
    const raw = reportSnap.data();
    if (raw && typeof raw === 'object' && (raw as Partial<ReportSettings>).monthlyPushEnabled === false) {
      throw new StaleE2eEpochError();
    }
  }
}

export function createFirestoreMonthlyReportDispatchStore(
  firestore: Pick<Firestore, 'doc' | 'runTransaction'>,
): MonthlyReportDispatchStore {
  return {
    async getDispatch(tenantId, month) {
      const path = dispatchDocumentPath(tenantId, month);
      const snapshot = await firestore.doc(path).get();
      return readDispatchRecord(snapshot.data());
    },

    async recordStaffDelivery(tenantId, month, update) {
      const path = dispatchDocumentPath(tenantId, month);
      return firestore.runTransaction(async (transaction) => {
        await assertE2eScopeInFirestoreTransaction(firestore, transaction, tenantId);
        const ref = firestore.doc(path);
        const existing = readDispatchRecord((await transaction.get(ref)).data());
        const next = applyStaffDelivery(existing, month, update);
        transaction.set(ref, next);
        return next;
      });
    },

    async markCompleted(tenantId, month, update) {
      const path = dispatchDocumentPath(tenantId, month);
      return firestore.runTransaction(async (transaction) => {
        await assertE2eScopeInFirestoreTransaction(firestore, transaction, tenantId);
        const ref = firestore.doc(path);
        const existing = readDispatchRecord((await transaction.get(ref)).data());
        const next = applyCompleted(existing, month, update);
        transaction.set(ref, next);
        return next;
      });
    },
  };
}

let runtimeDispatchStore: MonthlyReportDispatchStore | undefined;

export function getRuntimeMonthlyReportDispatchStore(): MonthlyReportDispatchStore {
  return runtimeDispatchStore ??= createFirestoreMonthlyReportDispatchStore(new Firestore());
}

export function createInMemoryMonthlyReportDispatchStore(): MonthlyReportDispatchStore {
  const records = new Map<string, MonthlyReportDispatchRecord>();
  let tail = Promise.resolve();

  function serialize<T>(operation: () => Promise<T>): Promise<T> {
    const result = tail.then(operation);
    tail = result.then(() => undefined, () => undefined);
    return result;
  }

  return {
    async getDispatch(tenantId, month) {
      const path = dispatchDocumentPath(tenantId, month);
      const existing = records.get(path);
      return existing ? structuredClone(existing) : undefined;
    },

    recordStaffDelivery(tenantId, month, update) {
      const path = dispatchDocumentPath(tenantId, month);
      return serialize(async () => {
        if (update.verifyE2eGuard && !(await update.verifyE2eGuard())) {
          throw new StaleE2eEpochError();
        }
        const existing = records.get(path);
        const next = applyStaffDelivery(existing, month, update);
        records.set(path, structuredClone(next));
        return structuredClone(next);
      });
    },

    markCompleted(tenantId, month, update) {
      const path = dispatchDocumentPath(tenantId, month);
      return serialize(async () => {
        if (update.verifyE2eGuard && !(await update.verifyE2eGuard())) {
          throw new StaleE2eEpochError();
        }
        const existing = records.get(path);
        const next = applyCompleted(existing, month, update);
        records.set(path, structuredClone(next));
        return structuredClone(next);
      });
    },

    clearTenant(tenantId) {
      assertTenantId(tenantId);
      const prefix = `tenants/${tenantId}/reportDispatches/`;
      return serialize(async () => {
        let deleted = 0;
        for (const key of [...records.keys()]) {
          if (key.startsWith(prefix)) {
            records.delete(key);
            deleted++;
          }
        }
        return deleted;
      });
    },
  };
}

function truncateText(text: string, maxChars: number): string {
  let result = text.slice(0, maxChars);
  if (/[\uD800-\uDBFF]$/.test(result)) result = result.slice(0, -1);
  return result;
}

function formatYen(amountYen: number): string {
  return `${amountYen.toLocaleString('en-US')}円`;
}

function buildPositiveZeroFilledNote(report: MonthlyReport): string | undefined {
  if (report.filled > 0) return undefined;
  if (report.waitlistAdded > 0) {
    return `先月は埋まった枠はありませんでしたが、キャンセル待ち登録が＋${report.waitlistAdded}人増えました。キャンセルが出たら枠を登録するだけで、すぐお知らせできます。`;
  }
  if (report.slotsPosted > 0) {
    return '先月は埋まった枠はありませんでしたが、募集の準備が整っています。急なキャンセルが出たときも、枠を登録するだけですぐお知らせできます。';
  }
  return '先月は空き枠の発生がありませんでした。急にキャンセルが出たときは、管理画面から枠を登録するだけでキャンセル待ちのお客さまへすぐお知らせできます。';
}

export function buildMonthlyReportFlexMessage(
  report: MonthlyReport,
  reportUri: string,
): LineMessage {
  if (!isYearMonth(report.month)) {
    throw new TypeError('Invalid report month');
  }
  if (!reportUri.startsWith(`${LIFF_BASE_URL}/`) || reportUri.length > MAX_LINE_URI_LENGTH) {
    throw new LiffConfigError('invalid_url_param');
  }

  const year = Number(report.month.slice(0, 4));
  const monthNumber = Number(report.month.slice(5, 7));
  const amountText = formatYen(report.amountTotalYen);
  const unpricedSuffix = report.unpricedCount > 0 ? `（金額未入力 ${report.unpricedCount}件）` : '';
  const fillRateText = report.fillRate === null ? '—' : `${Math.round(report.fillRate * 100)}%`;
  const positiveNote = buildPositiveZeroFilledNote(report);

  const bodyContents: Record<string, unknown>[] = [
    {
      type: 'text',
      text: `${year}年${monthNumber}月の回復売上レポート`,
      weight: 'bold',
      size: 'md',
      wrap: true,
    },
    { type: 'separator' },
  ];

  if (positiveNote) {
    bodyContents.push({
      type: 'text',
      text: positiveNote,
      size: 'sm',
      color: '#1E6B52',
      wrap: true,
    });
  }

  bodyContents.push(
    {
      type: 'text',
      text: `先月（${monthNumber}月）に埋まった枠：${report.filled}件／回復金額：${amountText}${unpricedSuffix}`,
      size: 'sm',
      weight: 'bold',
      wrap: true,
    },
    {
      type: 'text',
      text: `募集した枠：${report.slotsPosted}件（埋まり率 ${fillRateText}）・応募：${report.applications}件`,
      size: 'sm',
      wrap: true,
    },
    {
      type: 'text',
      text: `新規 ${report.newCount}人／再来 ${report.returningCount}人`,
      size: 'sm',
      wrap: true,
    },
    {
      type: 'text',
      text: `キャンセル待ち登録：＋${report.waitlistAdded}人`,
      size: 'sm',
      wrap: true,
    },
  );

  const altTextRaw = report.filled > 0
    ? `【${monthNumber}月レポート】埋まった枠 ${report.filled}件／回復金額 ${amountText}${unpricedSuffix}`
    : report.waitlistAdded > 0
      ? `【${monthNumber}月レポート】キャンセル待ち登録が＋${report.waitlistAdded}人増えました`
      : `【${monthNumber}月レポート】空き枠が出たら管理画面からすぐお知らせできます`;

  return {
    type: 'flex',
    altText: truncateText(altTextRaw, MAX_ALT_TEXT_LENGTH),
    contents: {
      type: 'bubble',
      body: {
        type: 'box',
        layout: 'vertical',
        spacing: 'sm',
        contents: bodyContents,
      },
      footer: {
        type: 'box',
        layout: 'vertical',
        spacing: 'sm',
        contents: [
          {
            type: 'button',
            style: 'primary',
            action: {
              type: 'uri',
              label: '詳しく見る',
              uri: reportUri,
            },
          },
        ],
      },
    },
  };
}

function describeError(error: unknown): { kind: string; status?: number | null } {
  if (error instanceof LineMessagingError) {
    return {
      kind: error.kind,
      status: typeof error.status === 'number' ? error.status : null,
    };
  }
  if (error instanceof LiffConfigError) {
    return { kind: error.kind };
  }
  if (error instanceof Error) {
    return { kind: error.name || 'Error' };
  }
  return { kind: 'unknown' };
}

export function createMonthlyReportService({
  getStore = getRuntimeFirestoreAdapter,
  dispatchStore,
  getDispatchStore = getRuntimeMonthlyReportDispatchStore,
  pushMessage = defaultPushMessage,
  now = () => new Date(),
  env = process.env,
  maxRecipients = MAX_STAFF_RECIPIENTS,
  logInfo = console.log,
  logError = console.error,
}: MonthlyReportServiceOptions = {}) {
  const recipientCap = Number.isInteger(maxRecipients) && maxRecipients > 0
    ? maxRecipients
    : MAX_STAFF_RECIPIENTS;

  function resolveDispatchStore(): MonthlyReportDispatchStore {
    return dispatchStore ?? getDispatchStore();
  }

  async function processTenant(
    store: MonthlyReportStore,
    dispatches: MonthlyReportDispatchStore,
    tenantId: string,
    month: string,
    dryRun: boolean,
    bypassE2eCronGuard: boolean,
  ): Promise<MonthlyReportTenantResult> {
    const isE2eTenant = isE2eTenantAllowed(tenantId, env);
    const enforceE2eCronGuard = isE2eTenant && !bypassE2eCronGuard;
    const initialE2eEpoch = isE2eTenant && typeof store.getE2eResetEpoch === 'function'
      ? (await store.getE2eResetEpoch(tenantId)) ?? null
      : undefined;

    const settings: ReportSettings = await store.getReportSettings(tenantId);
    if (!settings.monthlyPushEnabled && !(isE2eTenant && bypassE2eCronGuard)) {
      logInfo(JSON.stringify({
        event: 'monthly_report_tenant_skipped',
        tenantId,
        month,
        dryRun,
        reason: 'push_disabled',
      }));
      return {
        tenantId,
        month,
        status: 'skipped',
        reason: 'push_disabled',
        recipientCount: 0,
        pendingRecipientCount: 0,
        sentCount: 0,
        alreadySentCount: 0,
        failedCount: 0,
      };
    }

    const recipients = [...getStaffUserIds(tenantId, env)].slice(0, recipientCap);
    if (recipients.length === 0) {
      logInfo(JSON.stringify({
        event: 'monthly_report_tenant_skipped',
        tenantId,
        month,
        dryRun,
        reason: 'no_staff_recipients',
      }));
      return {
        tenantId,
        month,
        status: 'skipped',
        reason: 'no_staff_recipients',
        recipientCount: 0,
        pendingRecipientCount: 0,
        sentCount: 0,
        alreadySentCount: 0,
        failedCount: 0,
      };
    }

    if (!hasLineAccessToken(tenantId, env) && !isE2eTenantAllowed(tenantId, env)) {
      logInfo(JSON.stringify({
        event: 'monthly_report_tenant_skipped',
        tenantId,
        month,
        dryRun,
        reason: 'missing_access_token',
      }));
      return {
        tenantId,
        month,
        status: 'skipped',
        reason: 'missing_access_token',
        recipientCount: recipients.length,
        pendingRecipientCount: 0,
        sentCount: 0,
        alreadySentCount: 0,
        failedCount: 0,
      };
    }

    const liffResolution = tryResolveLiffConfig(tenantId, env);
    if (!liffResolution.ok) {
      logInfo(JSON.stringify({
        event: 'monthly_report_tenant_skipped',
        tenantId,
        month,
        dryRun,
        reason: 'missing_liff_config',
        detail: liffResolution.kind,
      }));
      return {
        tenantId,
        month,
        status: 'skipped',
        reason: 'missing_liff_config',
        recipientCount: recipients.length,
        pendingRecipientCount: 0,
        sentCount: 0,
        alreadySentCount: 0,
        failedCount: 0,
      };
    }

    const reportUri = buildLiffAdminUrl(liffResolution.config.liffId, 'report');
    const [report, existingDispatch] = await Promise.all([
      store.getMonthlyReport(tenantId, month),
      dispatches.getDispatch(tenantId, month),
    ]);
    const message = buildMonthlyReportFlexMessage(report, reportUri);

    const notifiedSet = new Set<string>(existingDispatch?.notifiedUserIds ?? []);
    const pendingRecipients = recipients.filter((userId) => !notifiedSet.has(userId));
    const alreadySentCount = recipients.length - pendingRecipients.length;

    if (pendingRecipients.length === 0) {
      logInfo(JSON.stringify({
        event: 'monthly_report_tenant_skipped',
        tenantId,
        month,
        dryRun,
        reason: 'already_sent',
        recipientCount: recipients.length,
      }));
      return {
        tenantId,
        month,
        status: 'skipped',
        reason: 'already_sent',
        recipientCount: recipients.length,
        pendingRecipientCount: 0,
        sentCount: 0,
        alreadySentCount,
        failedCount: 0,
        report,
      };
    }

    if (dryRun) {
      logInfo(JSON.stringify({
        event: 'monthly_report_tenant_dry_run',
        tenantId,
        month,
        recipientCount: recipients.length,
        pendingRecipientCount: pendingRecipients.length,
        alreadySentCount,
      }));
      return {
        tenantId,
        month,
        status: 'dry_run',
        recipientCount: recipients.length,
        pendingRecipientCount: pendingRecipients.length,
        sentCount: 0,
        alreadySentCount,
        failedCount: 0,
        report,
        reportUri,
        message,
      };
    }

    const verifyE2eGuard = isE2eTenant
      ? async (): Promise<boolean> => {
          if (initialE2eEpoch !== undefined && typeof store.getE2eResetEpoch === 'function') {
            const currentEpoch = (await store.getE2eResetEpoch(tenantId)) ?? null;
            if (currentEpoch !== initialE2eEpoch) return false;
          }
          if (enforceE2eCronGuard) {
            const latestSettings = await store.getReportSettings(tenantId);
            if (!latestSettings.monthlyPushEnabled) return false;
          }
          return true;
        }
      : undefined;

    if (verifyE2eGuard && !(await verifyE2eGuard())) {
      logInfo(JSON.stringify({
        event: 'monthly_report_tenant_skipped',
        tenantId,
        month,
        dryRun,
        reason: 'push_disabled',
      }));
      return {
        tenantId,
        month,
        status: 'skipped',
        reason: 'push_disabled',
        recipientCount: recipients.length,
        pendingRecipientCount: 0,
        sentCount: 0,
        alreadySentCount,
        failedCount: 0,
        report,
      };
    }

    const executeDelivery = async (): Promise<MonthlyReportTenantResult> => {
      let sentCount = 0;
      let failedCount = 0;

      for (const staffUserId of pendingRecipients) {
        const retryKey = monthlyReportRetryKey(tenantId, month, staffUserId);
        let succeeded = false;
        try {
          await pushMessage(tenantId, staffUserId, [message], retryKey);
          succeeded = true;
          sentCount++;
        } catch (error) {
          if (isStaleE2eEpochError(error)) {
            logInfo(JSON.stringify({
              event: 'monthly_report_tenant_skipped',
              tenantId,
              month,
              dryRun,
              reason: 'push_disabled',
            }));
            return {
              tenantId,
              month,
              status: 'skipped',
              reason: 'push_disabled',
              recipientCount: recipients.length,
              pendingRecipientCount: 0,
              sentCount,
              alreadySentCount,
              failedCount: 0,
              report,
            };
          }
          failedCount++;
          logError(JSON.stringify({
            event: 'monthly_report_push_failed',
            tenantId,
            month,
            ...describeError(error),
          }));
        }

        try {
          await dispatches.recordStaffDelivery(tenantId, month, {
            recipientCount: recipients.length,
            userId: staffUserId,
            succeeded,
            now: now(),
            ...(verifyE2eGuard !== undefined && { verifyE2eGuard }),
          });
        } catch (error) {
          if (isStaleE2eEpochError(error)) {
            logInfo(JSON.stringify({
              event: 'monthly_report_tenant_skipped',
              tenantId,
              month,
              dryRun,
              reason: 'push_disabled',
            }));
            return {
              tenantId,
              month,
              status: 'skipped',
              reason: 'push_disabled',
              recipientCount: recipients.length,
              pendingRecipientCount: 0,
              sentCount,
              alreadySentCount,
              failedCount: 0,
              report,
            };
          }
          logError(JSON.stringify({
            event: 'monthly_report_dispatch_record_failed',
            tenantId,
            month,
            ...describeError(error),
          }));
        }
      }

      if (failedCount === 0) {
        try {
          await dispatches.markCompleted(tenantId, month, {
            recipientCount: recipients.length,
            now: now(),
            ...(verifyE2eGuard !== undefined && { verifyE2eGuard }),
          });
        } catch (error) {
          if (isStaleE2eEpochError(error)) {
            logInfo(JSON.stringify({
              event: 'monthly_report_tenant_skipped',
              tenantId,
              month,
              dryRun,
              reason: 'push_disabled',
            }));
            return {
              tenantId,
              month,
              status: 'skipped',
              reason: 'push_disabled',
              recipientCount: recipients.length,
              pendingRecipientCount: 0,
              sentCount,
              alreadySentCount,
              failedCount: 0,
              report,
            };
          }
          throw error;
        }
      }

      const status = failedCount === 0
        ? 'sent'
        : sentCount > 0 || alreadySentCount > 0
          ? 'partial_failure'
          : 'failed';

      logInfo(JSON.stringify({
        event: 'monthly_report_tenant_completed',
        tenantId,
        month,
        status,
        recipientCount: recipients.length,
        sentCount,
        alreadySentCount,
        failedCount,
      }));

      return {
        tenantId,
        month,
        status,
        recipientCount: recipients.length,
        pendingRecipientCount: pendingRecipients.length,
        sentCount,
        alreadySentCount,
        failedCount,
        report,
      };
    };

    if (isE2eTenant) {
      return runWithE2eExecutionScope(
        {
          tenantId,
          ...(initialE2eEpoch !== undefined && { expectedResetEpoch: initialE2eEpoch }),
          ...(enforceE2eCronGuard && { requireMonthlyPushEnabled: true }),
        },
        executeDelivery,
      );
    }

    return executeDelivery();
  }

  async function run({
    month,
    dryRun = false,
    bypassE2eCronGuard = false,
  }: MonthlyReportRunOptions = {}): Promise<MonthlyReportRunSummary> {
    const targetMonth = month ?? previousJstYearMonth(now());
    if (!isYearMonth(targetMonth)) {
      throw new TypeError('Invalid month');
    }

    const store = getStore();
    const dispatches = resolveDispatchStore();
    const tenantIds = await store.listTenantIds();

    const results: MonthlyReportTenantResult[] = [];
    let sentTenants = 0;
    let skippedTenants = 0;
    let failedTenants = 0;
    let errorTenants = 0;
    let dryRunTenants = 0;
    let sentDeliveries = 0;
    let failedDeliveries = 0;

    for (const tenantId of tenantIds) {
      try {
        const result = await processTenant(
          store,
          dispatches,
          tenantId,
          targetMonth,
          dryRun,
          bypassE2eCronGuard,
        );
        results.push(result);
        sentDeliveries += result.sentCount;
        failedDeliveries += result.failedCount;
        if (result.status === 'sent') sentTenants++;
        else if (result.status === 'skipped') skippedTenants++;
        else if (result.status === 'dry_run') dryRunTenants++;
        else if (result.status === 'partial_failure' || result.status === 'failed') failedTenants++;
      } catch (error) {
        errorTenants++;
        const described = describeError(error);
        logError(JSON.stringify({
          event: 'monthly_report_tenant_error',
          tenantId,
          month: targetMonth,
          dryRun,
          ...described,
        }));
        results.push({
          tenantId,
          month: targetMonth,
          status: 'error',
          reason: described.kind,
          recipientCount: 0,
          pendingRecipientCount: 0,
          sentCount: 0,
          alreadySentCount: 0,
          failedCount: 0,
        });
      }
    }

    return {
      month: targetMonth,
      dryRun,
      tenantCount: tenantIds.length,
      sentTenants,
      skippedTenants,
      failedTenants,
      errorTenants,
      dryRunTenants,
      sentDeliveries,
      failedDeliveries,
      results,
    };
  }

  return { run };
}
