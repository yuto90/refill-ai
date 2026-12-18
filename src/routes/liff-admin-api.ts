import { Hono, type Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { getRuntimeFirestoreAdapter, type FirestoreAdapter } from '../data/firestore-adapter.js';
import {
  DEFAULT_SLOT_DURATION_MINUTES,
  effectiveSlotDuration,
  isAmountYen,
  isScheduleDate,
  isScheduleDocumentId,
  isTenantId,
  isYearMonth,
  jstYearMonth,
  refillTargetDate,
  shiftYearMonth,
  type Recovery,
  type ReportSettings,
  type Slot,
  type StoredApplication,
  type StoredMenu,
} from '../data/types.js';
import {
  enqueueApplicationTimeout,
  enqueueRefillNotify,
  enqueueSlotAutoClose,
  resolveApplicationTimeoutMinutes,
  type EnqueueApplicationTimeoutInput,
  type EnqueueSlotAutoCloseInput,
  type RefillTask,
} from '../refill-task.js';
import { createApplicationFlow, type ApplicationFlow } from '../services/application-flow.js';
import {
  requireLiffAuth,
  requireStaffAuth,
  type LiffAuthEnv,
  type LiffAuthMiddlewareOptions,
} from '../services/liff-auth.js';
import { buildLiffAdminUrl, tryResolveLiffConfig } from '../services/liff-config.js';
import { LineMessagingError, pushMessage as defaultPushMessage } from '../services/line-messaging.js';
import {
  createStaffNotifier,
  formatVisitTypeLabel,
  type StaffNotifier,
} from '../services/staff-notifier.js';
import {
  buildPublicBillingSummary,
  canTenantPostSlots,
  createFetchStripeBillingClient,
  parseSafeHttpsUrlString,
  resolveBillingPublicOrigin,
  resolveStripeBillingConfig,
  StripeApiError,
  type StripeBillingClient,
} from '../services/stripe-billing.js';
import {
  createStoreAdmin,
  formatSlotTimeRange,
  parseSlotRegistrationSpec,
  StoreAdminError,
} from '../services/store-admin.js';
import {
  createNextRefillBatchTrigger,
  previewSlotRefillRecipients,
  resolveRefillNotifyLimit,
} from '../services/waitlist-refill.js';

const MAX_JSON_BODY_BYTES = 64 * 1024;

export interface LiffAdminApiOptions {
  getStore?: () => FirestoreAdapter;
  pushMessage?: typeof defaultPushMessage;
  enqueueRefill?: (input: RefillTask) => Promise<void>;
  enqueueTimeout?: (input: EnqueueApplicationTimeoutInput) => Promise<void>;
  enqueueAutoClose?: (input: EnqueueSlotAutoCloseInput) => Promise<void>;
  staffNotifier?: StaffNotifier;
  applicationFlow?: ApplicationFlow;
  stripeClient?: StripeBillingClient;
  now?: () => Date;
  env?: NodeJS.ProcessEnv;
  logError?: (message: string) => void;
  verifyToken?: LiffAuthMiddlewareOptions['verifyToken'];
  fetch?: LiffAuthMiddlewareOptions['fetch'];
  verifyUrl?: LiffAuthMiddlewareOptions['verifyUrl'];
  timeoutMs?: LiffAuthMiddlewareOptions['timeoutMs'];
}

class TaskEnqueueError extends Error {
  constructor() {
    super('Failed to enqueue slot background task');
    this.name = 'TaskEnqueueError';
  }
}

type ErrorStatus = 400 | 401 | 402 | 403 | 404 | 409 | 413 | 500 | 503;
type JsonStatus = 200 | 201 | ErrorStatus;

function applySecurityHeaders(c: Context): void {
  c.header('Cache-Control', 'no-store');
  c.header('X-Content-Type-Options', 'nosniff');
}

function jsonResponse(c: Context, payload: Record<string, unknown>, status: JsonStatus = 200): Response {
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

function serializeSlot(slotId: string, slot: Slot) {
  const durationMinutes = effectiveSlotDuration(slot) ?? DEFAULT_SLOT_DURATION_MINUTES;
  return {
    id: slotId,
    status: slot.status,
    ...(slot.startAt !== undefined && {
      startAt: slot.startAt.toISOString(),
      date: refillTargetDate(slot.startAt),
      timeRange: formatSlotTimeRange(slot.startAt, durationMinutes),
    }),
    durationMinutes,
    ...(slot.ignoreDurationFilter === true && { ignoreDurationFilter: true }),
    ...(slot.label !== undefined && { label: slot.label }),
    ...(slot.reviewingApplicationId !== undefined && {
      reviewingApplicationId: slot.reviewingApplicationId,
    }),
    ...(slot.approvedApplicationId !== undefined && {
      approvedApplicationId: slot.approvedApplicationId,
    }),
    ...(slot.closedReason !== undefined && { closedReason: slot.closedReason }),
    ...(slot.closedAt !== undefined && { closedAt: slot.closedAt.toISOString() }),
  };
}

function serializeApplication(app: StoredApplication, menuNameOverride?: string) {
  const resolvedMenuName = menuNameOverride?.trim() || app.menuName?.trim() || undefined;
  return {
    id: app.id,
    slotId: app.slotId,
    customerName: app.customerName,
    visitType: app.visitType,
    visitTypeLabel: formatVisitTypeLabel(app.visitType),
    ...(app.menuId !== undefined && { menuId: app.menuId }),
    ...(resolvedMenuName !== undefined && { menuName: resolvedMenuName }),
    ...(app.freeTextMenu !== undefined && { freeTextMenu: app.freeTextMenu }),
    status: app.status,
    queueOrder: app.queueOrder,
    createdAt: app.createdAt.toISOString(),
    ...(app.reviewStartedAt !== undefined && {
      reviewStartedAt: app.reviewStartedAt.toISOString(),
    }),
    ...(app.reviewDeadlineAt !== undefined && {
      reviewDeadlineAt: app.reviewDeadlineAt.toISOString(),
    }),
    ...(app.decidedAt !== undefined && { decidedAt: app.decidedAt.toISOString() }),
  };
}

function serializeMenu(menu: StoredMenu) {
  return {
    id: menu.id,
    name: menu.name,
    durationMinutes: menu.durationMinutes,
    active: menu.active !== false,
    ...(menu.priceYen !== undefined && { priceYen: menu.priceYen }),
  };
}

function serializeRecovery(recovery: Recovery) {
  return {
    slotId: recovery.slotId,
    startAt: recovery.startAt.toISOString(),
    date: refillTargetDate(recovery.startAt),
    timeRange: formatSlotTimeRange(recovery.startAt, recovery.durationMinutes),
    month: recovery.month,
    durationMinutes: recovery.durationMinutes,
    ...(recovery.menuId !== undefined && { menuId: recovery.menuId }),
    menuLabel: recovery.menuLabel,
    visitType: recovery.visitType,
    visitTypeLabel: formatVisitTypeLabel(recovery.visitType),
    amountYen: recovery.amountYen,
    amountSource: recovery.amountSource,
    approvedAt: recovery.approvedAt.toISOString(),
    updatedAt: recovery.updatedAt.toISOString(),
  };
}

function serializeReportSettings(settings: ReportSettings) {
  return {
    monthlyPushEnabled: settings.monthlyPushEnabled,
    ...(settings.updatedAt !== undefined && { updatedAt: settings.updatedAt.toISOString() }),
  };
}

export function createLiffAdminApi({
  getStore = getRuntimeFirestoreAdapter,
  pushMessage = defaultPushMessage,
  enqueueRefill = enqueueRefillNotify,
  enqueueTimeout = enqueueApplicationTimeout,
  enqueueAutoClose = enqueueSlotAutoClose,
  staffNotifier,
  applicationFlow,
  stripeClient,
  now = () => new Date(),
  env = process.env,
  logError = console.error,
  verifyToken,
  fetch: fetchRequest,
  verifyUrl,
  timeoutMs,
}: LiffAdminApiOptions = {}) {
  const notifier = staffNotifier ?? createStaffNotifier({
    pushMessage,
    env,
    logError,
  });

  const triggerNextBatch = createNextRefillBatchTrigger({
    getStore,
    enqueue: enqueueRefill,
    now,
  });

  const reviewTimeoutMinutes = env.APPLICATION_REVIEW_TIMEOUT_MINUTES?.trim()
    ? undefined
    : env.APPLICATION_TIMEOUT_MINUTES?.trim()
      ? resolveApplicationTimeoutMinutes(undefined, env)
      : undefined;
  const refillNotifyLimit = resolveRefillNotifyLimit(undefined, env);

  const flow = applicationFlow ?? createApplicationFlow({
    getStore,
    pushMessage,
    staffNotifier: notifier,
    scheduleApplicationTimeout: async ({ tenantId, slotId, applicationId, reviewDeadlineAt }) => {
      await enqueueTimeout({
        tenantId,
        slotId,
        applicationId,
        scheduleTime: reviewDeadlineAt,
      });
    },
    enqueueNextRefillBatch: async ({ tenantId, slotId, triggerApplicationId, targetBatchNumber }) => {
      await triggerNextBatch({
        tenantId,
        slotId,
        triggerApplicationId,
        ...(targetBatchNumber !== undefined && { targetBatchNumber }),
      });
    },
    ...(reviewTimeoutMinutes !== undefined && { reviewTimeoutMinutes }),
    now,
    env,
    logError,
  });

  const storeAdmin = createStoreAdmin({
    getAdmin: getStore,
    now,
    onSlotCreated: async ({ tenantId, slotId, startAt }) => {
      const [refillResult, autoCloseResult] = await Promise.allSettled([
        enqueueRefill({ tenantId, slotId, batchNumber: 1 }),
        enqueueAutoClose({ tenantId, slotId, startAt }),
      ]);
      if (refillResult.status === 'rejected') {
        logError(JSON.stringify({
          event: 'liff_admin_refill_notify_enqueue_failed',
          tenantId,
          slotId,
          ...describeError(refillResult.reason),
        }));
      }
      if (autoCloseResult.status === 'rejected') {
        logError(JSON.stringify({
          event: 'liff_admin_slot_auto_close_enqueue_failed',
          tenantId,
          slotId,
          ...describeError(autoCloseResult.reason),
        }));
      }
      if (refillResult.status === 'rejected' || autoCloseResult.status === 'rejected') {
        throw new TaskEnqueueError();
      }
    },
  });

  const app = new Hono<LiffAuthEnv>();

  app.use('/api/liff/:tenantId/admin/*', async (c, next) => {
    applySecurityHeaders(c);
    await next();
    applySecurityHeaders(c);
  });

  const authMiddleware = requireLiffAuth({
    env,
    ...(verifyToken !== undefined && { verifyToken }),
    ...(fetchRequest !== undefined && { fetch: fetchRequest }),
    ...(verifyUrl !== undefined && { verifyUrl }),
    ...(timeoutMs !== undefined && { timeoutMs }),
  });
  const staffMiddleware = requireStaffAuth({ env });
  const jsonBodyLimit = bodyLimit({
    maxSize: MAX_JSON_BODY_BYTES,
    onError: (c) => jsonResponse(c, { error: 'payload_too_large' }, 413),
  });

  app.use('/api/liff/:tenantId/admin/*', authMiddleware, staffMiddleware);

  // 1. Daily summary of slots, applications, and waitlists
  app.get('/api/liff/:tenantId/admin/summary', async (c) => {
    const auth = c.get('liffAuth');
    const rawDate = c.req.query('date');
    const targetDate = rawDate === undefined ? refillTargetDate(now()) : rawDate;
    if (!isScheduleDate(targetDate)) {
      return jsonResponse(
        c,
        {
          error: 'invalid_date',
          message: '日付は実在する YYYY-MM-DD 形式で指定してください。',
        },
        400,
      );
    }

    const summary = await storeAdmin.getDailyScheduleSummary(auth.tenantId, targetDate);

    const needsMenuLookup = summary.slotStatuses.some(({ applications }) =>
      applications.some((appItem) => appItem.menuId !== undefined && !appItem.menuName?.trim()));
    const menuNameById = new Map<string, string>();
    if (needsMenuLookup) {
      try {
        const menus = await getStore().listMenus(auth.tenantId);
        for (const menu of menus) {
          const trimmed = menu.name?.trim();
          if (trimmed) menuNameById.set(menu.id, trimmed);
        }
      } catch (error) {
        logError(JSON.stringify({
          event: 'liff_admin_summary_menu_lookup_failed',
          tenantId: auth.tenantId,
          ...describeError(error),
        }));
      }
    }
    const resolveMenuName = (appItem: StoredApplication) =>
      appItem.menuName?.trim() || (appItem.menuId ? menuNameById.get(appItem.menuId) : undefined);

    return jsonResponse(c, {
      date: summary.targetDate,
      targetDate: summary.targetDate,
      waitingCount: summary.waitingCount,
      counts: {
        totalSlots: summary.slots.length,
        open: summary.openCount,
        reserved: summary.reservedCount,
        blocked: summary.blockedCount,
        closed: summary.closedCount,
        totalApplications: summary.totalApplicationCount,
        reviewingApplications: summary.reviewingApplicationCount,
        queuedApplications: summary.queuedApplicationCount,
      },
      openCount: summary.openCount,
      reservedCount: summary.reservedCount,
      blockedCount: summary.blockedCount,
      closedCount: summary.closedCount,
      totalApplicationCount: summary.totalApplicationCount,
      reviewingApplicationCount: summary.reviewingApplicationCount,
      queuedApplicationCount: summary.queuedApplicationCount,
      slots: summary.slotStatuses.map(({ slot, applications, activeApplicationCount, approvedApplication }) => ({
        ...serializeSlot(slot.id, slot),
        applications: applications.map((appItem) =>
          serializeApplication(appItem, resolveMenuName(appItem))),
        activeApplicationCount,
        ...(approvedApplication !== undefined && {
          approvedApplication: serializeApplication(
            approvedApplication,
            resolveMenuName(approvedApplication),
          ),
        }),
      })),
    });
  });

  // 2a. Preview refill recipient counts before registering a slot (PII-free)
  app.get('/api/liff/:tenantId/admin/slots/preview', async (c) => {
    const auth = c.get('liffAuth');
    const date = c.req.query('date');
    const time = c.req.query('time');
    const rawDuration = c.req.query('durationMinutes');
    const rawIgnoreDurationFilter = c.req.query('ignoreDurationFilter');

    if (typeof date !== 'string') {
      return jsonResponse(
        c,
        { error: 'invalid_date', message: '日付は実在する YYYY-MM-DD 形式で指定してください。' },
        400,
      );
    }
    if (typeof time !== 'string') {
      return jsonResponse(
        c,
        { error: 'invalid_time', message: '時刻は HH:MM 形式で指定してください。' },
        400,
      );
    }
    if (typeof rawDuration !== 'string' || !/^\d+$/.test(rawDuration)) {
      return jsonResponse(
        c,
        { error: 'invalid_duration', message: '枠長は 15〜480 分の整数で指定してください。' },
        400,
      );
    }
    let ignoreDurationFilter = false;
    if (rawIgnoreDurationFilter !== undefined) {
      if (rawIgnoreDurationFilter === 'true') {
        ignoreDurationFilter = true;
      } else if (rawIgnoreDurationFilter === 'false') {
        ignoreDurationFilter = false;
      } else {
        return jsonResponse(
          c,
          { error: 'invalid_request', message: 'ignoreDurationFilter は true または false で指定してください。' },
          400,
        );
      }
    }

    const durationMinutes = Number(rawDuration);
    const currentNow = now();
    let spec: ReturnType<typeof parseSlotRegistrationSpec>;
    try {
      spec = parseSlotRegistrationSpec(
        { date, time, durationMinutes },
        { now: currentNow, requireLeadTime: true },
      );
    } catch (error) {
      if (error instanceof StoreAdminError) {
        return jsonResponse(c, { error: error.code, message: error.message }, 400);
      }
      throw error;
    }

    const store = getStore();
    const existingSlot = await store.getSlot(auth.tenantId, spec.slotId);
    if (existingSlot !== undefined) {
      return jsonResponse(c, {
        dateWaitlistCount: 0,
        flexWaitlistCount: 0,
        totalEligibleCount: 0,
        totalAllWaitlistCount: 0,
        ignoreDurationFilter,
      });
    }

    const preview = await previewSlotRefillRecipients(store, {
      tenantId: auth.tenantId,
      startAt: spec.startAt,
      slotDurationMinutes: spec.durationMinutes,
      ignoreDurationFilter,
      slotId: spec.slotId,
      now: currentNow,
      limit: refillNotifyLimit,
      env,
    });

    return jsonResponse(c, {
      dateWaitlistCount: preview.dateWaitlistCount,
      flexWaitlistCount: preview.flexWaitlistCount,
      totalEligibleCount: preview.totalEligibleCount,
      totalAllWaitlistCount: preview.totalAllWaitlistCount,
      ignoreDurationFilter: preview.ignoreDurationFilter,
    });
  });

  // 2. Register a cancellation slot -> triggers refill notify + auto-close tasks
  app.post('/api/liff/:tenantId/admin/slots', jsonBodyLimit, async (c) => {
    const auth = c.get('liffAuth');
    const billing = await getStore().getTenantBilling(auth.tenantId);
    if (!canTenantPostSlots(billing)) {
      const suspendedStatus = billing?.status ?? 'canceled';
      const suspendedMessage = suspendedStatus === 'canceled'
        ? 'ご契約期間が終了しているため、新規キャンセル枠の募集を停止しています。再開をご希望の場合は運営までご連絡ください。'
        : 'お支払いが確認できていないため、新規キャンセル枠の募集を停止しています。お支払い方法を更新してください。';
      return jsonResponse(
        c,
        {
          error: 'billing_suspended',
          status: suspendedStatus,
          message: suspendedMessage,
        },
        402,
      );
    }

    const parsed = await readJsonObject(c);
    if (!parsed.ok) {
      return jsonResponse(c, { error: 'invalid_json', message: 'JSON 形式で指定してください。' }, 400);
    }

    const { date, time, durationMinutes, ignoreDurationFilter } = parsed.body;
    if (typeof date !== 'string') {
      return jsonResponse(
        c,
        { error: 'invalid_date', message: '日付は実在する YYYY-MM-DD 形式で指定してください。' },
        400,
      );
    }
    if (typeof time !== 'string') {
      return jsonResponse(
        c,
        { error: 'invalid_time', message: '時刻は HH:MM 形式で指定してください。' },
        400,
      );
    }
    if (durationMinutes !== undefined && typeof durationMinutes !== 'number') {
      return jsonResponse(
        c,
        { error: 'invalid_duration', message: '枠長は 15〜480 分の整数で指定してください。' },
        400,
      );
    }
    if (ignoreDurationFilter !== undefined && typeof ignoreDurationFilter !== 'boolean') {
      return jsonResponse(
        c,
        { error: 'invalid_request', message: 'ignoreDurationFilter は真偽値で指定してください。' },
        400,
      );
    }

    try {
      const result = await storeAdmin.registerSlot(auth.tenantId, {
        date,
        time,
        ...(durationMinutes !== undefined && { durationMinutes }),
        ...(ignoreDurationFilter !== undefined && { ignoreDurationFilter }),
        requireLeadTime: true,
      });

      const slotPayload = {
        id: result.slotId,
        status: 'open' as const,
        startAt: result.startAt.toISOString(),
        date: refillTargetDate(result.startAt),
        timeRange: formatSlotTimeRange(result.startAt, result.durationMinutes),
        durationMinutes: result.durationMinutes,
        ignoreDurationFilter: result.ignoreDurationFilter,
        autoCloseAt: result.autoCloseAt.toISOString(),
      };

      if (result.status === 'exists') {
        return jsonResponse(
          c,
          {
            error: 'slot_exists',
            status: 'exists',
            message: '指定された日時のキャンセル枠はすでに登録済みです。',
            slotId: result.slotId,
            startAt: result.startAt.toISOString(),
            durationMinutes: result.durationMinutes,
            autoCloseAt: result.autoCloseAt.toISOString(),
          },
          409,
        );
      }

      return jsonResponse(
        c,
        {
          status: 'created',
          slotId: result.slotId,
          startAt: result.startAt.toISOString(),
          durationMinutes: result.durationMinutes,
          ignoreDurationFilter: result.ignoreDurationFilter,
          autoCloseAt: result.autoCloseAt.toISOString(),
          slot: slotPayload,
        },
        201,
      );
    } catch (error) {
      if (error instanceof StoreAdminError) {
        return jsonResponse(c, { error: error.code, message: error.message }, 400);
      }
      if (error instanceof TaskEnqueueError) {
        return jsonResponse(
          c,
          {
            error: 'task_enqueue_failed',
            message: '枠は登録されましたが、通知または自動締切タスクの投入に失敗しました。',
          },
          503,
        );
      }
      throw error;
    }
  });

  // 3. Toggle slot blocked / open
  app.post('/api/liff/:tenantId/admin/slots/:slotId/block', jsonBodyLimit, async (c) => {
    const auth = c.get('liffAuth');
    const slotId = c.req.param('slotId');
    if (!isScheduleDocumentId(slotId)) {
      return jsonResponse(c, { error: 'not_found', status: 'not_found' }, 404);
    }

    const parsed = await readJsonObject(c);
    if (!parsed.ok) {
      return jsonResponse(c, { error: 'invalid_json', message: 'JSON 形式で指定してください。' }, 400);
    }
    const { blocked } = parsed.body;
    if (typeof blocked !== 'boolean') {
      return jsonResponse(
        c,
        { error: 'invalid_request', message: 'blocked は真偽値で指定してください。' },
        400,
      );
    }

    const result = await storeAdmin.setSlotBlocked(auth.tenantId, slotId, blocked);
    switch (result.status) {
      case 'updated':
      case 'unchanged':
        return jsonResponse(c, {
          status: result.status,
          slotId,
          blocked,
          slotStatus: blocked ? 'blocked' : 'open',
        });
      case 'not_found':
        return jsonResponse(c, { error: 'not_found', status: 'not_found' }, 404);
      case 'reserved':
        return jsonResponse(
          c,
          {
            error: 'slot_reserved',
            status: 'reserved',
            message: 'すでに予約確定済みの枠は変更できません。',
          },
          409,
        );
      case 'closed':
        return jsonResponse(
          c,
          {
            error: 'slot_closed',
            status: 'closed',
            message: 'すでに募集終了した枠は変更できません。',
          },
          409,
        );
    }
  });

  // 4. Cancel slot recruitment + notify applicants
  app.post('/api/liff/:tenantId/admin/slots/:slotId/cancel', async (c) => {
    const auth = c.get('liffAuth');
    const slotId = c.req.param('slotId');
    if (!isScheduleDocumentId(slotId)) {
      return jsonResponse(c, { error: 'not_found', status: 'not_found' }, 404);
    }

    const result = await storeAdmin.cancelSlot(auth.tenantId, slotId);
    switch (result.status) {
      case 'closed': {
        const notification = await flow.notifySlotCancelledApplicants({
          tenantId: auth.tenantId,
          slotId,
          slot: result.slot,
          applications: result.applications,
        });
        return jsonResponse(c, {
          status: 'closed',
          slotId,
          closedReason: 'staff_cancelled',
          slot: serializeSlot(slotId, result.slot),
          notifiedApplicants: notification,
        });
      }
      case 'already_closed':
        return jsonResponse(
          c,
          {
            error: 'already_closed',
            status: 'already_closed',
            message: 'この枠の募集はすでに終了しています。',
            ...(result.closedReason !== undefined && { closedReason: result.closedReason }),
          },
          409,
        );
      case 'already_reserved':
        return jsonResponse(
          c,
          {
            error: 'already_reserved',
            status: 'already_reserved',
            message: 'この枠はすでに予約確定済みのため取り消せません。',
            ...(result.approvedApplicationId !== undefined && {
              approvedApplicationId: result.approvedApplicationId,
            }),
          },
          409,
        );
      case 'not_found':
        return jsonResponse(c, { error: 'not_found', status: 'not_found' }, 404);
    }
  });

  // 5. Get application review card detail
  app.get('/api/liff/:tenantId/admin/slots/:slotId/applications/:applicationId', async (c) => {
    const auth = c.get('liffAuth');
    const slotId = c.req.param('slotId');
    const applicationId = c.req.param('applicationId');
    if (!isScheduleDocumentId(slotId) || !isScheduleDocumentId(applicationId)) {
      return jsonResponse(c, { error: 'not_found' }, 404);
    }

    const store = getStore();
    const [slot, application] = await Promise.all([
      store.getSlot(auth.tenantId, slotId),
      store.getApplication(auth.tenantId, applicationId),
    ]);
    if (!slot || !application || application.slotId !== slotId) {
      return jsonResponse(c, { error: 'not_found' }, 404);
    }

    let menuName = application.menuName?.trim() || undefined;
    if (!menuName && application.menuId && isScheduleDocumentId(application.menuId)) {
      try {
        const menu = await store.getMenu(auth.tenantId, application.menuId);
        menuName = menu?.name?.trim() || undefined;
      } catch (error) {
        logError(JSON.stringify({
          event: 'liff_admin_application_menu_lookup_failed',
          tenantId: auth.tenantId,
          ...describeError(error),
        }));
      }
    }

    const canAct = slot.status === 'open' && application.status === 'reviewing';
    let unavailableReason: string | undefined;
    if (!canAct) {
      if (
        application.status === 'approved' &&
        slot.status === 'reserved' &&
        slot.approvedApplicationId === application.id
      ) {
        unavailableReason = 'already_approved';
      } else if (slot.status === 'reserved') {
        unavailableReason = 'already_filled';
      } else if (slot.status !== 'open') {
        unavailableReason = 'slot_closed';
      } else {
        unavailableReason = 'not_reviewing';
      }
    }

    const serializedSlot = serializeSlot(slotId, slot);
    return jsonResponse(c, {
      slot: serializedSlot,
      application: serializeApplication(application, menuName),
      durationMinutes: serializedSlot.durationMinutes,
      ...(serializedSlot.timeRange !== undefined && { timeRange: serializedSlot.timeRange }),
      canApprove: canAct,
      canReject: canAct,
      ...(unavailableReason !== undefined && { unavailableReason }),
      reviewTimeoutMinutes: flow.timeoutMinutes,
    });
  });

  // 6. Approve application (exclusive reservation confirmation + notifications)
  app.post('/api/liff/:tenantId/admin/slots/:slotId/applications/:applicationId/approve', async (c) => {
    const auth = c.get('liffAuth');
    const slotId = c.req.param('slotId');
    const applicationId = c.req.param('applicationId');
    if (!isScheduleDocumentId(slotId) || !isScheduleDocumentId(applicationId)) {
      return jsonResponse(c, { error: 'not_found', status: 'not_found' }, 404);
    }

    const result = await flow.approveApplication({
      tenantId: auth.tenantId,
      slotId,
      applicationId,
      staffUserId: auth.userId,
    });

    switch (result.status) {
      case 'approved':
        return jsonResponse(c, {
          status: 'approved',
          slot: serializeSlot(slotId, result.slot),
          application: serializeApplication(result.application, result.menuName),
          otherApplicationCount: result.otherApplications.length,
          durationMinutes: result.durationMinutes,
          timeRange: result.timeRange,
          ...(result.menuName !== undefined && { menuName: result.menuName }),
        });
      case 'already_approved':
        return jsonResponse(
          c,
          {
            error: 'already_approved',
            status: 'already_approved',
            message: 'この応募はすでに確定済みです。',
            slot: serializeSlot(slotId, result.slot),
            application: serializeApplication(result.application),
          },
          409,
        );
      case 'already_filled':
        return jsonResponse(
          c,
          {
            error: 'already_filled',
            status: 'already_filled',
            message: 'この枠はすでに別の方の応募で確定しています。',
            ...(result.approvedApplicationId !== undefined && {
              approvedApplicationId: result.approvedApplicationId,
            }),
          },
          409,
        );
      case 'not_reviewing':
        return jsonResponse(
          c,
          {
            error: 'not_reviewing',
            status: 'not_reviewing',
            message: 'この応募は現在確認対象ではありません。',
            currentStatus: result.currentStatus,
          },
          409,
        );
      case 'slot_closed':
        return jsonResponse(
          c,
          {
            error: 'slot_closed',
            status: 'slot_closed',
            message: 'この枠の募集はすでに終了しています。',
          },
          409,
        );
      case 'not_found':
        return jsonResponse(c, { error: 'not_found', status: 'not_found' }, 404);
      case 'forbidden':
        return jsonResponse(c, { error: 'forbidden', status: 'forbidden' }, 403);
    }
  });

  // 7. Reject application (+ auto-promote next applicant or trigger next refill batch)
  app.post('/api/liff/:tenantId/admin/slots/:slotId/applications/:applicationId/reject', async (c) => {
    const auth = c.get('liffAuth');
    const slotId = c.req.param('slotId');
    const applicationId = c.req.param('applicationId');
    if (!isScheduleDocumentId(slotId) || !isScheduleDocumentId(applicationId)) {
      return jsonResponse(c, { error: 'not_found', status: 'not_found' }, 404);
    }

    const result = await flow.rejectApplication({
      tenantId: auth.tenantId,
      slotId,
      applicationId,
      staffUserId: auth.userId,
    });

    switch (result.status) {
      case 'promoted':
        return jsonResponse(c, {
          status: 'promoted',
          application: serializeApplication(result.application),
          nextApplication: serializeApplication(result.nextApplication),
        });
      case 'exhausted':
        if (result.nextBatchPending) {
          return jsonResponse(
            c,
            {
              error: 'refill_resume_retryable',
              status: 'exhausted',
              message: '次のご案内処理の登録に失敗しました。時間をおいて再度お試しください。',
              application: serializeApplication(result.application),
              nextBatchRequested: false,
              nextBatchPending: true,
            },
            503,
          );
        }
        return jsonResponse(c, {
          status: 'exhausted',
          application: serializeApplication(result.application),
          nextBatchRequested: result.nextBatchRequested,
        });
      case 'already_decided':
        if (result.nextBatchPending) {
          return jsonResponse(
            c,
            {
              error: 'refill_resume_retryable',
              status: 'already_decided',
              message: '次のご案内処理の登録に失敗しました。時間をおいて再度お試しください。',
              currentStatus: result.currentStatus,
              nextBatchPending: true,
            },
            503,
          );
        }
        if (result.nextBatchRequested) {
          return jsonResponse(c, {
            status: 'already_decided',
            currentStatus: result.currentStatus,
            nextBatchRequested: true,
          });
        }
        return jsonResponse(
          c,
          {
            error: 'already_decided',
            status: 'already_decided',
            message: 'この応募はすでに処理済みです。',
            currentStatus: result.currentStatus,
          },
          409,
        );
      case 'slot_closed':
        return jsonResponse(
          c,
          {
            error: 'slot_closed',
            status: 'slot_closed',
            message: 'この枠はすでに確定または募集終了しています。',
          },
          409,
        );
      case 'not_found':
        return jsonResponse(c, { error: 'not_found', status: 'not_found' }, 404);
      case 'forbidden':
        return jsonResponse(c, { error: 'forbidden', status: 'forbidden' }, 403);
    }
  });

  // 8. List store menus
  app.get('/api/liff/:tenantId/admin/menus', async (c) => {
    const auth = c.get('liffAuth');
    const menus = await getStore().listMenus(auth.tenantId);
    return jsonResponse(c, {
      menus: menus.map(serializeMenu),
    });
  });

  // 9. Add a menu
  app.post('/api/liff/:tenantId/admin/menus', jsonBodyLimit, async (c) => {
    const auth = c.get('liffAuth');
    const parsed = await readJsonObject(c);
    if (!parsed.ok) {
      return jsonResponse(c, { error: 'invalid_json', message: 'JSON 形式で指定してください。' }, 400);
    }

    const { name, durationMinutes, menuId, priceYen } = parsed.body;
    if (typeof name !== 'string') {
      return jsonResponse(
        c,
        {
          error: 'invalid_menu_name',
          message: 'メニュー名は前後の空白を除いて 1〜40 文字で指定してください。',
        },
        400,
      );
    }
    if (typeof durationMinutes !== 'number') {
      return jsonResponse(
        c,
        { error: 'invalid_duration', message: '所要時間は 15〜480 分の整数で指定してください。' },
        400,
      );
    }
    if (menuId !== undefined && typeof menuId !== 'string') {
      return jsonResponse(
        c,
        {
          error: 'invalid_menu_id',
          message: 'メニュー ID は安全な英数字・ハイフン・アンダースコアで指定してください。',
        },
        400,
      );
    }
    if (priceYen !== undefined && priceYen !== null && !isAmountYen(priceYen)) {
      return jsonResponse(
        c,
        {
          error: 'invalid_price',
          message: '単価は 0〜1,000,000 円の整数で指定してください。',
        },
        400,
      );
    }

    try {
      const result = await storeAdmin.addMenu(auth.tenantId, {
        name,
        durationMinutes,
        ...(menuId !== undefined && { menuId }),
        ...(typeof priceYen === 'number' && { priceYen }),
      });

      if (result.status === 'exists') {
        return jsonResponse(
          c,
          {
            error: 'menu_exists',
            status: 'exists',
            message: '同じ ID のメニューはすでに登録済みです。',
            menuId: result.menuId,
            menu: serializeMenu({ id: result.menuId, ...result.menu }),
          },
          409,
        );
      }

      return jsonResponse(
        c,
        {
          status: 'created',
          menuId: result.menuId,
          menu: serializeMenu({ id: result.menuId, ...result.menu }),
        },
        201,
      );
    } catch (error) {
      if (error instanceof StoreAdminError) {
        return jsonResponse(c, { error: error.code, message: error.message }, 400);
      }
      throw error;
    }
  });

  // 10. Update menu (active status and/or optional priceYen)
  app.patch('/api/liff/:tenantId/admin/menus/:menuId', jsonBodyLimit, async (c) => {
    const auth = c.get('liffAuth');
    const menuId = c.req.param('menuId');
    if (!isScheduleDocumentId(menuId)) {
      return jsonResponse(c, { error: 'not_found', status: 'not_found' }, 404);
    }

    const parsed = await readJsonObject(c);
    if (!parsed.ok) {
      return jsonResponse(c, { error: 'invalid_json', message: 'JSON 形式で指定してください。' }, 400);
    }

    const { active, priceYen } = parsed.body;
    const hasActive = Object.prototype.hasOwnProperty.call(parsed.body, 'active') && active !== undefined;
    const hasPriceYen = Object.prototype.hasOwnProperty.call(parsed.body, 'priceYen') && priceYen !== undefined;
    if (!hasActive && !hasPriceYen) {
      return jsonResponse(
        c,
        { error: 'invalid_request', message: 'active または priceYen を指定してください。' },
        400,
      );
    }
    if (hasActive && typeof active !== 'boolean') {
      return jsonResponse(
        c,
        { error: 'invalid_request', message: 'active は真偽値で指定してください。' },
        400,
      );
    }
    if (hasPriceYen && priceYen !== null && !isAmountYen(priceYen)) {
      return jsonResponse(
        c,
        { error: 'invalid_price', message: '単価は 0〜1,000,000 円の整数で指定してください。' },
        400,
      );
    }

    try {
      const result = await storeAdmin.updateMenu(auth.tenantId, menuId, {
        ...(hasActive && { active: active as boolean }),
        ...(hasPriceYen && { priceYen: priceYen as number | null }),
      });
      if (result.status === 'not_found') {
        return jsonResponse(c, { error: 'not_found', status: 'not_found' }, 404);
      }

      return jsonResponse(c, {
        status: 'updated',
        menuId,
        menu: serializeMenu({ id: menuId, ...result.menu }),
      });
    } catch (error) {
      if (error instanceof StoreAdminError) {
        return jsonResponse(c, { error: error.code, message: error.message }, 400);
      }
      throw error;
    }
  });

  // 11. Monthly recovery report + 6-month trend + report settings
  app.get('/api/liff/:tenantId/admin/report', async (c) => {
    const auth = c.get('liffAuth');
    const currentMonth = jstYearMonth(now());
    const rawMonth = c.req.query('month');
    const month = rawMonth === undefined ? currentMonth : rawMonth;
    if (!isYearMonth(month)) {
      return jsonResponse(
        c,
        {
          error: 'invalid_month',
          message: '月は YYYY-MM 形式で指定してください。',
        },
        400,
      );
    }

    let fromMonth: string;
    try {
      fromMonth = shiftYearMonth(month, -5);
    } catch {
      return jsonResponse(
        c,
        {
          error: 'invalid_month',
          message: '月は YYYY-MM 形式で指定してください。',
        },
        400,
      );
    }

    const store = getStore();
    const [history, settings] = await Promise.all([
      store.listMonthlyReports(auth.tenantId, fromMonth, month),
      store.getReportSettings(auth.tenantId),
    ]);
    const report = history.find((item) => item.month === month)
      ?? await store.getMonthlyReport(auth.tenantId, month);

    return jsonResponse(c, {
      month,
      currentMonth,
      report,
      history,
      settings: serializeReportSettings(settings),
    });
  });

  // 12. List confirmed recoveries for a month (no customerName or userId)
  app.get('/api/liff/:tenantId/admin/recoveries', async (c) => {
    const auth = c.get('liffAuth');
    const rawMonth = c.req.query('month');
    const month = rawMonth === undefined ? jstYearMonth(now()) : rawMonth;
    if (!isYearMonth(month)) {
      return jsonResponse(
        c,
        {
          error: 'invalid_month',
          message: '月は YYYY-MM 形式で指定してください。',
        },
        400,
      );
    }

    const recoveries = await getStore().listRecoveries(auth.tenantId, month);
    return jsonResponse(c, {
      month,
      recoveries: recoveries.map(serializeRecovery),
    });
  });

  // 13. Update or clear recovery amount for a confirmed slot
  app.patch('/api/liff/:tenantId/admin/recoveries/:slotId', jsonBodyLimit, async (c) => {
    const auth = c.get('liffAuth');
    const slotId = c.req.param('slotId');
    if (!isScheduleDocumentId(slotId)) {
      return jsonResponse(c, { error: 'not_found', status: 'not_found' }, 404);
    }

    const parsed = await readJsonObject(c);
    if (!parsed.ok) {
      return jsonResponse(c, { error: 'invalid_json', message: 'JSON 形式で指定してください。' }, 400);
    }

    const hasAmountYen = Object.prototype.hasOwnProperty.call(parsed.body, 'amountYen')
      && parsed.body.amountYen !== undefined;
    const amountYen = parsed.body.amountYen;
    if (!hasAmountYen || (amountYen !== null && !isAmountYen(amountYen))) {
      return jsonResponse(
        c,
        {
          error: 'invalid_amount',
          message: '金額は 0〜1,000,000 円の整数または null で指定してください。',
        },
        400,
      );
    }

    const result = await getStore().updateRecoveryAmount(
      auth.tenantId,
      slotId,
      amountYen as number | null,
    );
    if (result.status === 'not_found') {
      return jsonResponse(c, { error: 'not_found', status: 'not_found' }, 404);
    }

    return jsonResponse(c, {
      status: 'updated',
      slotId,
      recovery: serializeRecovery(result.recovery),
    });
  });

  // 14. Update monthly report push setting
  app.put('/api/liff/:tenantId/admin/report-settings', jsonBodyLimit, async (c) => {
    const auth = c.get('liffAuth');
    const parsed = await readJsonObject(c);
    if (!parsed.ok) {
      return jsonResponse(c, { error: 'invalid_json', message: 'JSON 形式で指定してください。' }, 400);
    }

    const { monthlyPushEnabled } = parsed.body;
    if (typeof monthlyPushEnabled !== 'boolean') {
      return jsonResponse(
        c,
        {
          error: 'invalid_request',
          message: 'monthlyPushEnabled は真偽値で指定してください。',
        },
        400,
      );
    }

    const updated = await getStore().setReportSettings(auth.tenantId, { monthlyPushEnabled });
    return jsonResponse(c, {
      status: 'updated',
      settings: serializeReportSettings(updated),
    });
  });

  // 15. Get tenant billing summary (staff-only, no internal Stripe IDs or PII)
  app.get('/api/liff/:tenantId/admin/billing', async (c) => {
    const auth = c.get('liffAuth');
    const billing = await getStore().getTenantBilling(auth.tenantId);
    return jsonResponse(c, { ...buildPublicBillingSummary(billing) });
  });

  // 16. Create Stripe Customer Portal session URL for staff billing management
  app.post('/api/liff/:tenantId/admin/billing/portal', async (c) => {
    const auth = c.get('liffAuth');
    const config = resolveStripeBillingConfig(env);
    const client = stripeClient ?? (config.secretKey
      ? createFetchStripeBillingClient({
          secretKey: config.secretKey,
          ...(fetchRequest !== undefined && { fetch: fetchRequest }),
        })
      : null);

    if (!config.secretKey || !client) {
      return jsonResponse(
        c,
        {
          error: 'billing_not_configured',
          message: 'お支払い管理画面は現在ご利用いただけません。運営までお問い合わせください。',
        },
        503,
      );
    }

    const billing = await getStore().getTenantBilling(auth.tenantId);
    if (!billing || !billing.stripeCustomerId) {
      return jsonResponse(
        c,
        {
          error: 'no_billing_customer',
          message: 'この店舗にはお支払い管理画面の対象となる契約情報がありません。',
        },
        400,
      );
    }

    const liffRes = tryResolveLiffConfig(auth.tenantId, env);
    let returnUrl: string;
    if (liffRes.ok) {
      returnUrl = buildLiffAdminUrl(liffRes.config.liffId);
    } else {
      const publicOrigin = resolveBillingPublicOrigin(env);
      if (!publicOrigin) {
        return jsonResponse(
          c,
          {
            error: 'billing_not_configured',
            message: 'お支払い管理画面の戻り先 URL が未設定です。運営までお問い合わせください。',
          },
          503,
        );
      }
      returnUrl = new URL(`/liff/${encodeURIComponent(auth.tenantId)}?view=admin`, publicOrigin).toString();
    }

    try {
      const portal = await client.createBillingPortalSession({
        customerId: billing.stripeCustomerId,
        returnUrl,
      });
      const safeUrl = parseSafeHttpsUrlString(portal.url);
      if (!safeUrl) {
        logError(JSON.stringify({
          event: 'liff_admin_billing_portal_invalid_url',
          tenantId: auth.tenantId,
        }));
        return jsonResponse(
          c,
          {
            error: 'billing_provider_unavailable',
            message: 'お支払い管理画面の起動に失敗しました。時間をおいて再度お試しください。',
          },
          503,
        );
      }
      return jsonResponse(c, { url: safeUrl });
    } catch (error) {
      const kind = error instanceof StripeApiError
        ? error.kind
        : (error instanceof Error ? error.name : 'unknown');
      const httpStatus = error instanceof StripeApiError ? (error.status ?? null) : null;
      logError(JSON.stringify({
        event: 'liff_admin_billing_portal_failed',
        tenantId: auth.tenantId,
        kind,
        ...(httpStatus !== null && { status: httpStatus }),
      }));
      return jsonResponse(
        c,
        {
          error: 'billing_provider_unavailable',
          message: 'お支払い管理画面の起動に失敗しました。時間をおいて再度お試しください。',
        },
        503,
      );
    }
  });

  app.notFound((c) => jsonResponse(c, { error: 'not_found' }, 404));

  app.onError((error, c) => {
    const tenantId = c.get('liffAuth')?.tenantId;
    logError(JSON.stringify({
      event: 'liff_admin_api_error',
      ...(isTenantId(tenantId) && { tenantId }),
      method: c.req.method,
      route: c.req.routePath,
      ...describeError(error),
    }));
    return jsonResponse(c, { error: 'internal_error' }, 500);
  });

  return app;
}
