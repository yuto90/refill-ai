import { Hono, type Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { getRuntimeFirestoreAdapter, type FirestoreAdapter } from '../data/firestore-adapter.js';
import {
  isScheduleDocumentId,
  isYearMonth,
  REFILL_LEAD_MINUTES,
} from '../data/types.js';
import {
  refillTaskId,
  resolveRefillEscalationDelayMinutes,
  type RefillTask,
} from '../refill-task.js';
import type { ApplicationFlow } from '../services/application-flow.js';
import { isE2eTenantAllowed } from '../services/e2e-auth.js';
import { createE2eAwareEnqueueRefill } from '../services/e2e-push-capture.js';
import {
  getLiffAuth,
  requireLiffAuth,
  requireStaffAuth,
  type LiffAuthEnv,
  type LiffAuthMiddlewareOptions,
} from '../services/liff-auth.js';
import { LineMessagingError, type PushMessageFn } from '../services/line-messaging.js';
import {
  createMonthlyReportService,
  type MonthlyReportDispatchStore,
  type MonthlyReportStore,
} from '../services/monthly-report.js';
import type { StaffNotifier } from '../services/staff-notifier.js';
import { createRefillEscalationProcessor } from '../services/waitlist-refill.js';

const MAX_JSON_BODY_BYTES = 64 * 1024;
const MAX_USER_ID_QUERY_LENGTH = 128;
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/;
const EPOCH_MS_PATTERN = /^\d{1,16}(?![\s\S])/;
const ISO_DATE_ONLY_PATTERN = /^(\d{4})-(\d{2})-(\d{2})(?![\s\S])/;
const ISO_DATETIME_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(Z|([+-])(\d{2}):(\d{2}))(?![\s\S])/;

type JsonStatus = 200 | 400 | 401 | 403 | 404 | 413 | 500;

export interface E2eHarnessApiOptions {
  getStore?: () => FirestoreAdapter;
  applicationFlow: ApplicationFlow;
  pushMessage: PushMessageFn;
  enqueueRefill: (input: RefillTask) => Promise<void>;
  staffNotifier?: StaffNotifier;
  monthlyReportDispatchStore?: MonthlyReportDispatchStore;
  leadMinutes?: number;
  escalationDelayMinutes?: number;
  authOptions?: LiffAuthMiddlewareOptions;
  now?: () => Date;
  env?: NodeJS.ProcessEnv;
  logInfo?: (message: string) => void;
  logError?: (message: string) => void;
}

function applySecurityHeaders(c: Context): void {
  c.header('Cache-Control', 'no-store');
  c.header('X-Content-Type-Options', 'nosniff');
  c.header('Referrer-Policy', 'no-referrer');
}

function jsonResponse(
  c: Context,
  payload: Record<string, unknown>,
  status: JsonStatus = 200,
): Response {
  applySecurityHeaders(c);
  return c.json(payload, status);
}

function describeError(error: unknown): { kind: string; status?: number | null } {
  if (error instanceof LineMessagingError) {
    return {
      kind: error.kind,
      status: typeof error.status === 'number' ? error.status : null,
    };
  }
  if (error instanceof Error) {
    return { kind: error.name || 'Error' };
  }
  return { kind: 'unknown' };
}

function isValidCalendarDate(year: number, month: number, day: number): boolean {
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const check = new Date(Date.UTC(year, month - 1, day));
  return (
    check.getUTCFullYear() === year &&
    check.getUTCMonth() === month - 1 &&
    check.getUTCDate() === day
  );
}

function parseSinceParam(raw: string): Date | undefined {
  if (EPOCH_MS_PATTERN.test(raw)) {
    const ms = Number(raw);
    if (!Number.isSafeInteger(ms)) return undefined;
    const date = new Date(ms);
    return Number.isFinite(date.getTime()) ? date : undefined;
  }

  const dateOnlyMatch = ISO_DATE_ONLY_PATTERN.exec(raw);
  if (dateOnlyMatch) {
    const year = Number(dateOnlyMatch[1]);
    const month = Number(dateOnlyMatch[2]);
    const day = Number(dateOnlyMatch[3]);
    if (!isValidCalendarDate(year, month, day)) return undefined;
    return new Date(Date.UTC(year, month - 1, day));
  }

  const dtMatch = ISO_DATETIME_PATTERN.exec(raw);
  if (!dtMatch) {
    return undefined;
  }
  const year = Number(dtMatch[1]);
  const month = Number(dtMatch[2]);
  const day = Number(dtMatch[3]);
  const hour = Number(dtMatch[4]);
  const minute = Number(dtMatch[5]);
  const second = dtMatch[6] !== undefined ? Number(dtMatch[6]) : 0;
  const fracRaw = dtMatch[7];
  const tzToken = dtMatch[8]!;
  const tzSign = dtMatch[9];
  const tzHour = dtMatch[10] !== undefined ? Number(dtMatch[10]) : 0;
  const tzMinute = dtMatch[11] !== undefined ? Number(dtMatch[11]) : 0;

  if (!isValidCalendarDate(year, month, day)) return undefined;
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59 || second < 0 || second > 59) {
    return undefined;
  }
  if (tzToken !== 'Z' && (tzHour < 0 || tzHour > 23 || tzMinute < 0 || tzMinute > 59)) {
    return undefined;
  }

  const fracMs = fracRaw !== undefined ? Number(fracRaw.slice(0, 3).padEnd(3, '0')) : 0;
  const offsetMinutes = tzToken === 'Z'
    ? 0
    : (tzSign === '+' ? 1 : -1) * (tzHour * 60 + tzMinute);
  const utcMs = Date.UTC(year, month - 1, day, hour, minute, second, fracMs) - offsetMinutes * 60_000;
  if (!Number.isFinite(utcMs)) return undefined;
  return new Date(utcMs);
}

async function readJsonObject(
  c: Context,
): Promise<{ ok: true; body: Record<string, unknown> } | { ok: false }> {
  let parsed: unknown;
  try {
    parsed = await c.req.json();
  } catch {
    return { ok: false };
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { ok: false };
  }
  return { ok: true, body: parsed as Record<string, unknown> };
}

export function createE2eHarnessApi({
  getStore = getRuntimeFirestoreAdapter,
  applicationFlow,
  pushMessage,
  enqueueRefill,
  staffNotifier,
  monthlyReportDispatchStore,
  leadMinutes,
  escalationDelayMinutes,
  authOptions,
  now = () => new Date(),
  env = process.env,
  logInfo = console.log,
  logError = console.error,
}: E2eHarnessApiOptions) {
  const effectiveLeadMinutes =
    typeof leadMinutes === 'number' && Number.isFinite(leadMinutes) && leadMinutes >= 0
      ? leadMinutes
      : REFILL_LEAD_MINUTES;
  const delayMinutes = resolveRefillEscalationDelayMinutes(escalationDelayMinutes, env);
  const effectiveEnqueueRefill = createE2eAwareEnqueueRefill({
    getStore,
    fallbackEnqueue: enqueueRefill,
    env,
  });

  const liffAuth = requireLiffAuth({
    ...authOptions,
    env,
    now,
  });
  const staffAuth = requireStaffAuth({ env });
  const jsonBodyLimit = bodyLimit({
    maxSize: MAX_JSON_BODY_BYTES,
    onError: (c) => jsonResponse(c, { error: 'payload_too_large' }, 413),
  });

  const app = new Hono<LiffAuthEnv>();

  // Guard 1: Security headers + strict E2E tenant allowlist (non-allowed -> 404)
  app.use('/api/liff/:tenantId/_e2e/*', async (c, next) => {
    applySecurityHeaders(c);
    const tenantId = c.req.param('tenantId');
    if (!isE2eTenantAllowed(tenantId, env)) {
      return jsonResponse(c, { error: 'not_found' }, 404);
    }
    await next();
    applySecurityHeaders(c);
  });

  // Guard 2: requireLiffAuth (401 on missing/invalid token)
  app.use('/api/liff/:tenantId/_e2e/*', liffAuth);

  // Guard 3: Must be an E2E test token (normal LIFF token -> 403)
  app.use('/api/liff/:tenantId/_e2e/*', async (c, next) => {
    const auth = getLiffAuth(c);
    if (!auth) {
      return jsonResponse(c, { error: 'unauthorized' }, 401);
    }
    if (!auth.isE2eAuth || auth.authSource !== 'e2e') {
      return jsonResponse(c, { error: 'forbidden' }, 403);
    }
    await next();
  });

  // Guard 4: Must be an authorized staff member for the test tenant (non-staff -> 403)
  app.use('/api/liff/:tenantId/_e2e/*', staffAuth);

  // 1. POST /api/liff/:tenantId/_e2e/reset
  app.post('/api/liff/:tenantId/_e2e/reset', async (c) => {
    const auth = getLiffAuth(c)!;
    const tenantId = auth.tenantId;
    try {
      const store = getStore();
      const summary = await store.resetTenantForE2e(tenantId);
      staffNotifier?.clearDedupeForTenant?.(tenantId);
      if (typeof monthlyReportDispatchStore?.clearTenant === 'function') {
        const clearedDispatches = await monthlyReportDispatchStore.clearTenant(tenantId);
        if (clearedDispatches > 0 && summary.deletedCollections.reportDispatches === 0) {
          summary.deletedCollections.reportDispatches = clearedDispatches;
          summary.totalDeleted += clearedDispatches;
        }
      }
      return jsonResponse(c, {
        ok: true,
        tenantId,
        deletedCollections: summary.deletedCollections,
        totalDeleted: summary.totalDeleted,
        reportSettings: {
          monthlyPushEnabled: summary.reportSettings.monthlyPushEnabled,
        },
        resetEpoch: summary.resetEpoch,
      });
    } catch (error) {
      logError(JSON.stringify({
        event: 'e2e_harness_error',
        endpoint: 'reset',
        tenantId,
        ...describeError(error),
      }));
      return jsonResponse(c, { error: 'internal_error' }, 500);
    }
  });

  // 2. GET /api/liff/:tenantId/_e2e/push-logs
  app.get('/api/liff/:tenantId/_e2e/push-logs', async (c) => {
    const auth = getLiffAuth(c)!;
    const tenantId = auth.tenantId;

    const rawToUserId = c.req.query('toUserId');
    let toUserId: string | undefined;
    if (rawToUserId !== undefined) {
      if (
        rawToUserId.length === 0 ||
        rawToUserId.length > MAX_USER_ID_QUERY_LENGTH ||
        CONTROL_CHAR_PATTERN.test(rawToUserId)
      ) {
        return jsonResponse(c, { error: 'invalid_to_user_id' }, 400);
      }
      toUserId = rawToUserId;
    }

    const rawSince = c.req.query('since');
    let since: Date | undefined;
    if (rawSince !== undefined) {
      since = parseSinceParam(rawSince);
      if (!since) {
        return jsonResponse(c, { error: 'invalid_since' }, 400);
      }
    }

    try {
      const store = getStore();
      const logs = await store.listE2ePushLogs(tenantId, {
        ...(toUserId !== undefined && { toUserId }),
        ...(since !== undefined && { since }),
      });
      return jsonResponse(c, {
        logs: logs.map((entry) => ({
          id: entry.id,
          toUserId: entry.toUserId,
          messages: entry.messages,
          ...(entry.retryKey !== undefined && { retryKey: entry.retryKey }),
          createdAt: entry.createdAt.toISOString(),
          source: entry.source,
        })),
      });
    } catch (error) {
      logError(JSON.stringify({
        event: 'e2e_harness_error',
        endpoint: 'push-logs',
        tenantId,
        ...describeError(error),
      }));
      return jsonResponse(c, { error: 'internal_error' }, 500);
    }
  });

  // 3. POST /api/liff/:tenantId/_e2e/trigger
  app.post('/api/liff/:tenantId/_e2e/trigger', jsonBodyLimit, async (c) => {
    const auth = getLiffAuth(c)!;
    const tenantId = auth.tenantId;

    const parsed = await readJsonObject(c);
    if (!parsed.ok) {
      return jsonResponse(c, { error: 'invalid_json' }, 400);
    }
    const body = parsed.body;
    const action = body.action;

    try {
      const store = getStore();

      if (action === 'application-timeout') {
        const { slotId, applicationId } = body;
        if (!isScheduleDocumentId(slotId) || !isScheduleDocumentId(applicationId)) {
          return jsonResponse(c, { error: 'invalid_params' }, 400);
        }
        const pastDeadline = new Date(now().getTime() - 60_000);
        await store.backdateApplicationReviewDeadlineForE2e(
          tenantId,
          slotId,
          applicationId,
          pastDeadline,
        );
        const result = await applicationFlow.handleApplicationTimeout({
          tenantId,
          slotId,
          applicationId,
        });
        return jsonResponse(c, {
          ok: true,
          action,
          result: {
            status: result.status,
            ...('application' in result && result.application ? { applicationId: result.application.id } : {}),
            ...('nextApplication' in result && result.nextApplication ? { nextApplicationId: result.nextApplication.id } : {}),
            ...('nextBatchRequested' in result && result.nextBatchRequested !== undefined ? { nextBatchRequested: result.nextBatchRequested } : {}),
            ...('currentStatus' in result && result.currentStatus !== undefined ? { currentStatus: result.currentStatus } : {}),
          },
        });
      }

      if (action === 'refill-escalate') {
        const { slotId, batchNumber: rawBatchNumber } = body;
        if (!isScheduleDocumentId(slotId)) {
          return jsonResponse(c, { error: 'invalid_params' }, 400);
        }
        let batchNumber: number;
        if (rawBatchNumber !== undefined) {
          if (typeof rawBatchNumber !== 'number' || !Number.isSafeInteger(rawBatchNumber) || rawBatchNumber < 1) {
            return jsonResponse(c, { error: 'invalid_params' }, 400);
          }
          batchNumber = rawBatchNumber;
        } else {
          const [dispatches, slot] = await Promise.all([
            store.listRefillDispatchesBySlot(tenantId, slotId),
            store.getSlot(tenantId, slotId),
          ]);
          let latestBatch = 0;
          for (const d of dispatches) {
            latestBatch = Math.max(latestBatch, d.batchNumber ?? 1);
          }
          batchNumber = latestBatch > 0 ? latestBatch : Math.max(1, slot?.refillBatchSequence ?? 1);
        }

        const dispatchId = refillTaskId({ tenantId, slotId, batchNumber });
        const pastDate = new Date(now().getTime() - (delayMinutes + 5) * 60_000);
        const backdateResult = await store.backdateRefillDispatchEscalationForE2e(
          tenantId,
          dispatchId,
          pastDate,
        );
        if (backdateResult === 'busy') {
          return jsonResponse(c, {
            ok: true,
            action,
            batchNumber,
            evaluatedAt: now().toISOString(),
            result: { status: 'busy' },
          });
        }

        const fallbackEvaluatedAt = now();
        let candidateEvaluatedAt: Date | undefined;
        const trackedEscalate = createRefillEscalationProcessor({
          getStore,
          enqueue: effectiveEnqueueRefill,
          escalationDelayMinutes: delayMinutes,
          now: () => {
            const current = now();
            if (!candidateEvaluatedAt) {
              candidateEvaluatedAt = current;
            }
            return current;
          },
          env,
        });
        const result = await trackedEscalate({
          tenantId,
          slotId,
          batchNumber,
        });
        const evaluatedAt = (candidateEvaluatedAt ?? fallbackEvaluatedAt).toISOString();
        return jsonResponse(c, {
          ok: true,
          action,
          batchNumber,
          evaluatedAt,
          result,
        });
      }

      if (action === 'slot-auto-close') {
        const { slotId } = body;
        if (!isScheduleDocumentId(slotId)) {
          return jsonResponse(c, { error: 'invalid_params' }, 400);
        }
        const adjustedStartAt = new Date(now().getTime() + effectiveLeadMinutes * 60_000 - 60_000);
        await store.moveSlotStartAtIntoAutoCloseWindowForE2e(
          tenantId,
          slotId,
          adjustedStartAt,
          effectiveLeadMinutes,
        );
        const result = await applicationFlow.handleSlotAutoClose({
          tenantId,
          slotId,
        });
        return jsonResponse(c, {
          ok: true,
          action,
          result: {
            status: result.status,
            ...(result.status === 'closed'
              ? {
                  closedReason: result.slot.closedReason,
                  closedApplicationCount: result.applications.length,
                }
              : {}),
            ...(result.status === 'already_closed' ? { closedReason: result.closedReason } : {}),
            ...(result.status === 'already_reserved'
              ? { approvedApplicationId: result.approvedApplicationId }
              : {}),
          },
        });
      }

      if (action === 'monthly-report') {
        const { targetMonth, dryRun } = body;
        if (!isYearMonth(targetMonth)) {
          return jsonResponse(c, { error: 'invalid_params' }, 400);
        }
        if (dryRun !== undefined && typeof dryRun !== 'boolean') {
          return jsonResponse(c, { error: 'invalid_params' }, 400);
        }

        const singleTenantStore: MonthlyReportStore = {
          listTenantIds: async () => [tenantId],
          getMonthlyReport: (tId, month) => store.getMonthlyReport(tId, month),
          getReportSettings: (tId) => store.getReportSettings(tId),
          getE2eResetEpoch: (tId) => store.getE2eResetEpoch(tId),
        };
        const reportService = createMonthlyReportService({
          getStore: () => singleTenantStore,
          ...(monthlyReportDispatchStore !== undefined && {
            dispatchStore: monthlyReportDispatchStore,
          }),
          pushMessage,
          now,
          env,
          logInfo,
          logError,
        });
        const summary = await reportService.run({
          month: targetMonth,
          dryRun: dryRun === true,
          bypassE2eCronGuard: true,
        });
        return jsonResponse(c, {
          ok: true,
          action,
          result: summary,
        });
      }

      return jsonResponse(c, { error: 'invalid_action' }, 400);
    } catch (error) {
      logError(JSON.stringify({
        event: 'e2e_harness_error',
        endpoint: 'trigger',
        tenantId,
        ...describeError(error),
      }));
      return jsonResponse(c, { error: 'internal_error' }, 500);
    }
  });

  return app;
}
