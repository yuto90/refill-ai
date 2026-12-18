import { createHash, randomUUID } from 'node:crypto';
import { type FirestoreAdapter } from '../data/firestore-adapter.js';
import { isStaleE2eEpochError } from './e2e-auth.js';
import {
  APPLICATION_REVIEW_TIMEOUT_ENV_KEY,
  assertTenantId,
  DEFAULT_APPLICATION_TIMEOUT_MINUTES,
  DEFAULT_SLOT_DURATION_MINUTES,
  effectiveSlotDuration,
  hasRefillLeadTime,
  isBookableMenu,
  isCustomerVisitType,
  isDuration,
  isScheduleDocumentId,
  parsePositiveDurationEnv,
  REFILL_LEAD_MINUTES,
  refillTargetDate,
  type ApplicationStatus,
  type RefillNotificationSource,
  type Slot,
  type SlotCloseReason,
  type StoredApplication,
  type WaitlistProfile,
  type WaitlistProfileInput,
} from '../data/types.js';
import {
  getLiffId,
  LIFF_BASE_URL,
  LiffConfigError,
} from './liff-config.js';
import {
  LineMessagingError,
  pushMessage as defaultPushMessage,
  type LineMessage,
} from './line-messaging.js';
import { isStaffUser } from './staff-auth.js';
import {
  createStaffNotifier,
  formatStaffTimeRange,
  type StaffNotifier,
} from './staff-notifier.js';
import { formatSlotClosedApplicantMessage } from './store-admin.js';

const MAX_CUSTOMER_NAME_LENGTH = 100;
const MAX_FREE_TEXT_MENU_LENGTH = 200;
const MAX_LINE_URI_LENGTH = 1000;

function isValidFlexUri(uri: unknown): uri is string {
  return (
    typeof uri === 'string' &&
    uri.length > 0 &&
    uri.length <= MAX_LINE_URI_LENGTH &&
    uri.startsWith(`${LIFF_BASE_URL}/`)
  );
}

export function buildFlexWaitlistRegisterUri(
  tenantId: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const liffId = getLiffId(tenantId, env);
  return `${LIFF_BASE_URL}/${liffId}?tab=register&mode=flex`;
}

export { APPLICATION_REVIEW_TIMEOUT_ENV_KEY };

export function resolveApplicationTimeoutMinutes({
  reviewTimeoutMinutes,
  env = process.env,
}: {
  reviewTimeoutMinutes?: number;
  env?: NodeJS.ProcessEnv;
} = {}): number {
  if (reviewTimeoutMinutes !== undefined) {
    if (!isDuration(reviewTimeoutMinutes)) {
      throw new RangeError('reviewTimeoutMinutes must be a positive integer');
    }
    return reviewTimeoutMinutes;
  }
  return (
    parsePositiveDurationEnv(
      env[APPLICATION_REVIEW_TIMEOUT_ENV_KEY],
      APPLICATION_REVIEW_TIMEOUT_ENV_KEY,
    ) ?? DEFAULT_APPLICATION_TIMEOUT_MINUTES
  );
}

export interface ScheduleApplicationTimeoutInput {
  tenantId: string;
  slotId: string;
  applicationId: string;
  reviewDeadlineAt: Date;
  timeoutMinutes: number;
}

export interface NextRefillBatchInput {
  tenantId: string;
  slotId: string;
  reason: 'applicants_exhausted';
  triggerApplicationId: string;
  targetBatchNumber?: number;
}

export type ApplicationFlowRepository = Pick<
  FirestoreAdapter,
  | 'getSlot'
  | 'getMenu'
  | 'getWaitlistProfile'
  | 'submitApplication'
  | 'approveApplication'
  | 'rejectApplication'
  | 'timeoutApplication'
  | 'getApplication'
  | 'listApplicationsBySlot'
  | 'closeSlot'
> & Partial<Pick<
  FirestoreAdapter,
  | 'upsertWaitlistProfile'
  | 'listMenus'
  | 'deleteFlexWaitlist'
  | 'getFlexWaitlist'
  | 'listRefillDispatchesBySlot'
  | 'listWaitlistsByUser'
  | 'clearSlotNextBatchPending'
  | 'releaseSlotNextBatchLease'
>>;

export interface ApplicationFlowOptions {
  getStore: () => ApplicationFlowRepository;
  pushMessage?: typeof defaultPushMessage;
  staffNotifier?: StaffNotifier;
  scheduleApplicationTimeout?: (input: ScheduleApplicationTimeoutInput) => Promise<void> | void;
  enqueueNextRefillBatch?: (input: NextRefillBatchInput) => Promise<void> | void;
  resolveFlexRegisterUri?: (tenantId: string) => string;
  reviewTimeoutMinutes?: number;
  leadMinutes?: number;
  now?: () => Date;
  env?: NodeJS.ProcessEnv;
  logError?: (message: string) => void;
}

export type ApplyUnavailableReason =
  | 'slot_not_found'
  | 'slot_closed'
  | 'too_close'
  | 'already_applied'
  | 'profile_required';

export interface GetApplyContextInput {
  tenantId: string;
  slotId: string;
  userId: string;
}

export type GetApplyContextResult =
  | {
      canApply: true;
      slotId: string;
      slot: Slot;
      durationMinutes: number;
      timeRange: string;
      profile: WaitlistProfile;
      menuName?: string;
    }
  | {
      canApply: false;
      reason: ApplyUnavailableReason;
      slotId: string;
      slot?: Slot;
      durationMinutes?: number;
      timeRange?: string;
      profile?: WaitlistProfile;
      menuName?: string;
      existingApplication?: StoredApplication;
    };

export type ApplicationProfileValidationErrorCode =
  | 'invalid_customer_name'
  | 'invalid_visit_type'
  | 'menu_or_free_text_conflict'
  | 'menu_required'
  | 'invalid_menu'
  | 'free_text_required'
  | 'invalid_free_text_menu';

export interface SubmitApplicationDirectInput {
  tenantId: string;
  slotId: string;
  userId: string;
  /** Optional profile to save/update and use for this application. When omitted, uses the saved WaitlistProfile. */
  profile?: WaitlistProfileInput;
  /** Optional caller-supplied idempotency key (e.g. client request key). */
  idempotencyKey?: string;
}

export type SubmitApplicationDirectResult =
  | {
      status: 'submitted';
      application: StoredApplication;
      promotedToReview: boolean;
      profile: WaitlistProfile;
      menuName?: string;
    }
  | {
      status: 'already_applied';
      application: StoredApplication;
      retried: boolean;
    }
  | {
      status: 'profile_required';
    }
  | {
      status: 'invalid_profile';
      code: ApplicationProfileValidationErrorCode;
    }
  | {
      status: 'slot_closed' | 'too_close' | 'not_found';
    };

export interface ApproveApplicationDirectInput {
  tenantId: string;
  slotId: string;
  applicationId: string;
  staffUserId: string;
}

export type ApproveApplicationDirectResult =
  | {
      status: 'approved';
      application: StoredApplication;
      otherApplications: StoredApplication[];
      slot: Slot;
      durationMinutes: number;
      timeRange: string;
      menuName?: string;
    }
  | { status: 'already_approved'; application: StoredApplication; slot: Slot }
  | { status: 'already_filled'; approvedApplicationId?: string }
  | { status: 'not_reviewing'; currentStatus: ApplicationStatus }
  | { status: 'slot_closed' | 'not_found' | 'forbidden' };

export interface RejectApplicationDirectInput {
  tenantId: string;
  slotId: string;
  applicationId: string;
  staffUserId: string;
}

export type RejectApplicationDirectResult =
  | {
      status: 'promoted';
      application: StoredApplication;
      nextApplication: StoredApplication;
    }
  | {
      status: 'exhausted';
      application: StoredApplication;
      nextBatchRequested: boolean;
      nextBatchPending?: boolean;
    }
  | {
      status: 'already_decided';
      currentStatus: ApplicationStatus;
      nextBatchRequested?: boolean;
      nextBatchPending?: boolean;
    }
  | { status: 'slot_closed' | 'not_found' | 'forbidden' };

export interface NotifySlotCancelledApplicantsInput {
  tenantId: string;
  slotId: string;
  slot?: Slot;
  applications?: readonly StoredApplication[];
}

export interface NotifySlotCancelledApplicantsResult {
  total: number;
  notified: number;
  failed: number;
}

export type HandleApplicationTimeoutResult =
  | { status: 'promoted'; application: StoredApplication; nextApplication: StoredApplication }
  | { status: 'exhausted'; application: StoredApplication; nextBatchRequested: boolean }
  | { status: 'retry' }
  | { status: 'not_due'; reviewDeadlineAt: Date }
  | { status: 'already_decided'; currentStatus: ApplicationStatus; nextBatchRequested?: boolean }
  | { status: 'slot_closed' | 'not_found' };

export type HandleSlotAutoCloseResult =
  | { status: 'closed'; slot: Slot; applications: StoredApplication[] }
  | { status: 'not_due'; closeAt: Date }
  | { status: 'already_closed'; closedReason?: SlotCloseReason }
  | { status: 'already_reserved'; approvedApplicationId?: string }
  | { status: 'not_found' };

export type ApplicationFlow = ReturnType<typeof createApplicationFlow>;

function describeError(error: unknown): { kind: string; status?: number | null } {
  if (error instanceof LineMessagingError) {
    return { kind: error.kind, status: error.status };
  }
  if (error instanceof LiffConfigError) {
    return { kind: error.kind };
  }
  if (error instanceof Error) {
    return { kind: error.name || 'Error' };
  }
  return { kind: 'unknown' };
}

function truncateText(text: string, maxChars: number): string {
  let result = text.slice(0, maxChars);
  if (/[\uD800-\uDBFF]$/.test(result)) result = result.slice(0, -1);
  return result;
}

function customerPushRetryKey(
  kind: 'approved' | 'filled' | 'closed',
  tenantId: string,
  slotId: string,
  applicationId: string,
  userId: string,
): string {
  const bytes = createHash('sha256')
    .update(JSON.stringify(['application-customer', kind, tenantId, slotId, applicationId, userId]))
    .digest();
  // LINE X-Line-Retry-Key requires a UUID.
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.subarray(0, 16).toString('hex');
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
}

function slotCancelledApplicantRetryKey(tenantId: string, slotId: string, userId: string): string {
  const bytes = createHash('sha256')
    .update(JSON.stringify(['admin-slot-closed', tenantId, slotId, userId]))
    .digest();
  // LINE X-Line-Retry-Key requires a UUID.
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.subarray(0, 16).toString('hex');
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
}

function normalizeInlineInput(value: unknown): string {
  return typeof value === 'string' ? value.replace(/[\r\n\t]+/g, ' ').trim() : '';
}

function formatServiceLine({ menuName, freeTextMenu }: { menuName?: string; freeTextMenu?: string }): string {
  const normalizedMenu = menuName?.replace(/[\r\n]+/g, ' ').trim();
  if (normalizedMenu) return `メニュー：${normalizedMenu}`;
  const normalizedFreeText = freeTextMenu?.replace(/[\r\n]+/g, ' ').trim();
  if (normalizedFreeText) return `希望施術：${normalizedFreeText}`;
  return 'メニュー：登録済みメニュー';
}

export function buildBookingConfirmedCard({
  timeRange,
  durationMinutes,
  menuName,
  freeTextMenu,
  flexRegisterUri,
}: {
  timeRange: string;
  durationMinutes: number;
  menuName?: string;
  freeTextMenu?: string;
  flexRegisterUri?: string;
}): LineMessage {
  const serviceLine = formatServiceLine({ menuName, freeTextMenu });
  const bodyContents: Record<string, unknown>[] = [
    { type: 'text', text: 'キャンセル枠のご予約が確定しました。', weight: 'bold', size: 'md', wrap: true },
    { type: 'separator' },
    { type: 'text', text: `日時：${timeRange}（${durationMinutes}分）`, size: 'sm', wrap: true },
    { type: 'text', text: serviceLine, size: 'sm', wrap: true },
    { type: 'text', text: 'ご来店をお待ちしております。', size: 'sm', wrap: true },
  ];

  const bubble: Record<string, unknown> = {
    type: 'bubble',
    body: {
      type: 'box',
      layout: 'vertical',
      spacing: 'sm',
      contents: bodyContents,
    },
  };

  if (flexRegisterUri && isValidFlexUri(flexRegisterUri)) {
    bubble.footer = {
      type: 'box',
      layout: 'vertical',
      spacing: 'sm',
      contents: [
        {
          type: 'button',
          style: 'secondary',
          action: {
            type: 'uri',
            label: 'またゆるく待つ',
            uri: flexRegisterUri,
          },
        },
      ],
    };
  }

  return {
    type: 'flex',
    // Keep altText PII-free so customer names / free-text notes do not appear on lock-screen previews.
    altText: truncateText(`キャンセル枠のご予約が確定しました（${timeRange}）`, 400),
    contents: bubble,
  };
}

export function createApplicationFlow({
  getStore,
  pushMessage: push = defaultPushMessage,
  staffNotifier,
  scheduleApplicationTimeout,
  enqueueNextRefillBatch,
  resolveFlexRegisterUri,
  reviewTimeoutMinutes,
  leadMinutes = REFILL_LEAD_MINUTES,
  now = () => new Date(),
  env = process.env,
  logError = console.error,
}: ApplicationFlowOptions) {
  const timeoutMinutes = resolveApplicationTimeoutMinutes({ reviewTimeoutMinutes, env });
  if (typeof leadMinutes !== 'number' || !Number.isFinite(leadMinutes) || leadMinutes < 0) {
    throw new RangeError('leadMinutes must be a non-negative finite number');
  }
  const notifier = staffNotifier ?? createStaffNotifier({ pushMessage: push, env, logError });

  async function resolveMenuName(
    store: ApplicationFlowRepository,
    tenantId: string,
    menuId: string | undefined,
    fallbackName?: string,
  ): Promise<string | undefined> {
    const normalizedFallback = fallbackName?.trim();
    if (normalizedFallback) return truncateText(normalizedFallback, 100);
    if (!menuId || !isScheduleDocumentId(menuId)) return undefined;
    try {
      const menu = await store.getMenu(tenantId, menuId);
      const name = menu?.name?.trim();
      return name && name.length > 0 ? truncateText(name, 100) : undefined;
    } catch (error) {
      logError(JSON.stringify({
        event: 'application_menu_lookup_failed',
        tenantId,
        ...describeError(error),
      }));
      return undefined;
    }
  }

  async function resolveApplicationSource(
    store: ApplicationFlowRepository,
    tenantId: string,
    slotId: string,
    userId: string,
    options: { providedSlot?: Slot; throwOnError?: boolean } = {},
  ): Promise<RefillNotificationSource | undefined> {
    try {
      if (store.listRefillDispatchesBySlot) {
        const dispatches = await store.listRefillDispatchesBySlot(tenantId, slotId);
        let matchedDate = false;
        for (const dispatch of dispatches) {
          const recipient = dispatch.recipients.find((item) => item.userId === userId);
          const inDispatch = recipient !== undefined || dispatch.notifiedUserIds.includes(userId);
          if (!inDispatch) continue;
          const source = recipient?.source ?? dispatch.source;
          if (source === 'flex') return 'flex';
          matchedDate = true;
        }
        if (matchedDate) return 'date';
      }

      if (store.listWaitlistsByUser) {
        const slot = options.providedSlot ?? await store.getSlot(tenantId, slotId);
        const targetDate = slot?.startAt ? refillTargetDate(slot.startAt) : undefined;
        const waitlists = await store.listWaitlistsByUser(tenantId, userId, { status: 'waiting' });
        const hasDateWaitlist = waitlists.some((waitlist) =>
          waitlist.slotId === slotId || (targetDate !== undefined && waitlist.targetDate === targetDate));
        if (hasDateWaitlist) return 'date';
      }

      if (store.getFlexWaitlist) {
        const flex = await store.getFlexWaitlist(tenantId, userId, now());
        if (flex !== null) return 'flex';
      }
      return 'date';
    } catch (error) {
      logError(JSON.stringify({
        event: 'application_source_lookup_failed',
        tenantId,
        slotId,
        ...describeError(error),
      }));
      if (options.throwOnError) {
        throw error;
      }
      return undefined;
    }
  }

  async function pushCustomerSafely(
    kind: 'approved' | 'filled' | 'closed',
    tenantId: string,
    slotId: string,
    applicationId: string,
    userId: string,
    messages: readonly LineMessage[],
  ): Promise<void> {
    try {
      const retryKey = customerPushRetryKey(kind, tenantId, slotId, applicationId, userId);
      await push(tenantId, userId, messages, retryKey);
    } catch (error) {
      if (isStaleE2eEpochError(error)) throw error;
      logError(JSON.stringify({
        event: 'application_customer_push_failed',
        tenantId,
        flow: kind,
        ...describeError(error),
      }));
    }
  }

  async function notifyApplicantsBulk(
    kind: 'filled' | 'closed',
    tenantId: string,
    slotId: string,
    slot: Slot,
    applications: readonly StoredApplication[],
    excludeUserId?: string,
  ): Promise<void> {
    const durationMinutes = effectiveSlotDuration(slot) ?? DEFAULT_SLOT_DURATION_MINUTES;
    const timeRange = formatStaffTimeRange(slot.startAt, durationMinutes);
    const text = kind === 'filled'
      ? [
          `ご案内していたキャンセル枠（${timeRange}）は埋まりました。`,
          'また空きが出た際にご案内いたします。',
        ].join('\n')
      : [
          `ご案内していたキャンセル枠（${timeRange}）は募集を終了しました。`,
          'また空きが出た際にご案内いたします。',
        ].join('\n');

    const seenUsers = new Set<string>();
    if (excludeUserId) seenUsers.add(excludeUserId);
    const targets: StoredApplication[] = [];
    for (const app of applications) {
      if (!app.userId || seenUsers.has(app.userId)) continue;
      seenUsers.add(app.userId);
      targets.push(app);
    }

    await Promise.all(targets.map((app) =>
      pushCustomerSafely(kind, tenantId, slotId, app.id, app.userId, [{ type: 'text', text }])));
  }

  async function notifyAndScheduleReview(
    store: ApplicationFlowRepository,
    tenantId: string,
    slotId: string,
    application: StoredApplication,
    providedSlot?: Slot,
  ): Promise<void> {
    let slot = providedSlot;
    if (!slot) {
      try {
        slot = await store.getSlot(tenantId, slotId);
      } catch (error) {
        logError(JSON.stringify({
          event: 'application_slot_lookup_failed',
          tenantId,
          ...describeError(error),
        }));
      }
    }

    const menuName = await resolveMenuName(store, tenantId, application.menuId, application.menuName);
    const source = application.source !== undefined
      ? application.source
      : await resolveApplicationSource(store, tenantId, slotId, application.userId, { providedSlot: slot });

    try {
      await notifier.notify(tenantId, {
        type: 'application_received',
        slotId,
        applicationId: application.id,
        startAt: slot?.startAt,
        durationMinutes: effectiveSlotDuration(slot),
        customerName: application.customerName,
        visitType: application.visitType,
        ...(menuName !== undefined && { menuName }),
        ...(application.freeTextMenu !== undefined && { freeTextMenu: application.freeTextMenu }),
        ...(source === 'flex' && { source }),
        reviewTimeoutMinutes: timeoutMinutes,
      }, {
        dedupeKey: `application_review:${slotId}:${application.id}`,
      });
    } catch (error) {
      if (isStaleE2eEpochError(error)) throw error;
      logError(JSON.stringify({
        event: 'application_staff_notify_failed',
        tenantId,
        ...describeError(error),
      }));
    }

    if (scheduleApplicationTimeout) {
      const reviewDeadlineAt = application.reviewDeadlineAt
        ?? new Date(now().getTime() + timeoutMinutes * 60_000);
      try {
        await scheduleApplicationTimeout({
          tenantId,
          slotId,
          applicationId: application.id,
          reviewDeadlineAt,
          timeoutMinutes,
        });
      } catch (error) {
        logError(JSON.stringify({
          event: 'application_timeout_schedule_failed',
          tenantId,
          ...describeError(error),
        }));
      }
    }
  }

  async function clearNextBatchPendingSafely(
    store: ApplicationFlowRepository,
    tenantId: string,
    slotId: string,
    triggerApplicationId: string,
  ): Promise<void> {
    if (!store.clearSlotNextBatchPending) return;
    try {
      await store.clearSlotNextBatchPending(tenantId, slotId, triggerApplicationId);
    } catch (error) {
      logError(JSON.stringify({
        event: 'application_next_batch_clear_failed',
        tenantId,
        slotId,
        ...describeError(error),
      }));
    }
  }

  async function hasOpenPausedRefillDispatch(
    store: ApplicationFlowRepository,
    tenantId: string,
    slotId: string,
  ): Promise<boolean> {
    if (!store.listRefillDispatchesBySlot) return false;
    const slot = await store.getSlot(tenantId, slotId);
    if (!slot || slot.status !== 'open') return false;
    if (slot.startAt !== undefined && !hasRefillLeadTime(slot.startAt, now(), leadMinutes)) return false;
    const [dispatches, apps] = await Promise.all([
      store.listRefillDispatchesBySlot(tenantId, slotId),
      store.listApplicationsBySlot(tenantId, slotId),
    ]);
    if (apps.some((a) => a.status === 'reviewing' || a.status === 'queued' || a.status === 'approved')) {
      return false;
    }
    return dispatches.some((d) => d.pausedForReview === true && d.dispatchedAt === undefined);
  }

  async function triggerNextRefillBatch(
    store: ApplicationFlowRepository,
    tenantId: string,
    slotId: string,
    triggerApplicationId: string,
    targetBatchNumber?: number,
  ): Promise<'enqueued' | 'skipped' | 'failed'> {
    if (!enqueueNextRefillBatch) return 'skipped';
    let slot: Slot | undefined;
    try {
      slot = await store.getSlot(tenantId, slotId);
    } catch (error) {
      logError(JSON.stringify({
        event: 'application_next_batch_slot_lookup_failed',
        tenantId,
        ...describeError(error),
      }));
      if (store.releaseSlotNextBatchLease) {
        try {
          await store.releaseSlotNextBatchLease(tenantId, slotId, triggerApplicationId);
        } catch {
          // Lease will expire naturally.
        }
      }
      return 'failed';
    }
    if (!slot || slot.status !== 'open') {
      await clearNextBatchPendingSafely(store, tenantId, slotId, triggerApplicationId);
      return 'skipped';
    }
    if (slot.startAt !== undefined && !hasRefillLeadTime(slot.startAt, now(), leadMinutes)) {
      await clearNextBatchPendingSafely(store, tenantId, slotId, triggerApplicationId);
      return 'skipped';
    }
    try {
      await enqueueNextRefillBatch({
        tenantId,
        slotId,
        reason: 'applicants_exhausted',
        triggerApplicationId,
        ...(targetBatchNumber !== undefined && { targetBatchNumber }),
      });
      await clearNextBatchPendingSafely(store, tenantId, slotId, triggerApplicationId);
      return 'enqueued';
    } catch (error) {
      logError(JSON.stringify({
        event: 'application_next_batch_enqueue_failed',
        tenantId,
        ...describeError(error),
      }));
      if (store.releaseSlotNextBatchLease) {
        try {
          await store.releaseSlotNextBatchLease(tenantId, slotId, triggerApplicationId);
        } catch {
          // Lease will expire naturally.
        }
      }
      return 'failed';
    }
  }

  async function validateProfileInput(
    store: ApplicationFlowRepository,
    tenantId: string,
    profile: WaitlistProfileInput,
  ): Promise<
    | { ok: true; profileInput: WaitlistProfileInput; menuName?: string }
    | { ok: false; code: ApplicationProfileValidationErrorCode }
  > {
    const customerName = normalizeInlineInput(profile.customerName);
    if (customerName.length < 1 || customerName.length > MAX_CUSTOMER_NAME_LENGTH) {
      return { ok: false, code: 'invalid_customer_name' };
    }
    if (!isCustomerVisitType(profile.visitType)) {
      return { ok: false, code: 'invalid_visit_type' };
    }

    const rawMenuId = typeof profile.menuId === 'string' ? profile.menuId.trim() : undefined;
    const hasMenuId = rawMenuId !== undefined && rawMenuId.length > 0;
    const hasRawFreeText = profile.freeTextMenu !== undefined;
    const normalizedFreeText = normalizeInlineInput(profile.freeTextMenu);
    const hasFreeText = normalizedFreeText.length > 0;

    if (hasMenuId && hasFreeText) {
      return { ok: false, code: 'menu_or_free_text_conflict' };
    }

    const activeMenus = store.listMenus
      ? (await store.listMenus(tenantId)).filter((menu) => isBookableMenu(menu))
      : undefined;

    if (activeMenus !== undefined && activeMenus.length > 0) {
      if (!hasMenuId) {
        return { ok: false, code: 'menu_required' };
      }
      if (!isScheduleDocumentId(rawMenuId)) {
        return { ok: false, code: 'invalid_menu' };
      }
      const matchedMenu = activeMenus.find((menu) => menu.id === rawMenuId);
      if (!matchedMenu) {
        return { ok: false, code: 'invalid_menu' };
      }
      const trimmedName = matchedMenu.name.trim();
      const menuName = trimmedName.length > 0 ? truncateText(trimmedName, 100) : undefined;
      return {
        ok: true,
        profileInput: {
          customerName,
          visitType: profile.visitType,
          menuId: rawMenuId,
        },
        ...(menuName !== undefined && { menuName }),
      };
    }

    if (activeMenus !== undefined && activeMenus.length === 0) {
      if (hasMenuId) {
        return { ok: false, code: 'invalid_menu' };
      }
      if (!hasRawFreeText) {
        return { ok: false, code: 'free_text_required' };
      }
      if (normalizedFreeText.length < 1 || normalizedFreeText.length > MAX_FREE_TEXT_MENU_LENGTH) {
        return { ok: false, code: 'invalid_free_text_menu' };
      }
      return {
        ok: true,
        profileInput: {
          customerName,
          visitType: profile.visitType,
          freeTextMenu: normalizedFreeText,
        },
      };
    }

    // Fallback when store.listMenus is unavailable (minimal repository mock).
    if (hasMenuId) {
      if (!isScheduleDocumentId(rawMenuId)) {
        return { ok: false, code: 'invalid_menu' };
      }
      const menu = await store.getMenu(tenantId, rawMenuId);
      if (!isBookableMenu(menu)) {
        return { ok: false, code: 'invalid_menu' };
      }
      const trimmedName = menu.name.trim();
      const menuName = trimmedName.length > 0 ? truncateText(trimmedName, 100) : undefined;
      return {
        ok: true,
        profileInput: {
          customerName,
          visitType: profile.visitType,
          menuId: rawMenuId,
        },
        ...(menuName !== undefined && { menuName }),
      };
    }

    if (hasRawFreeText) {
      if (normalizedFreeText.length < 1 || normalizedFreeText.length > MAX_FREE_TEXT_MENU_LENGTH) {
        return { ok: false, code: 'invalid_free_text_menu' };
      }
      return {
        ok: true,
        profileInput: {
          customerName,
          visitType: profile.visitType,
          freeTextMenu: normalizedFreeText,
        },
      };
    }

    return { ok: false, code: 'menu_or_free_text_conflict' };
  }

  async function getApplyContext({
    tenantId,
    slotId,
    userId,
  }: GetApplyContextInput): Promise<GetApplyContextResult> {
    assertTenantId(tenantId);
    const store = getStore();
    const validUserId = isScheduleDocumentId(userId);
    const profile = validUserId ? await store.getWaitlistProfile(tenantId, userId) : undefined;
    const menuName = profile ? await resolveMenuName(store, tenantId, profile.menuId) : undefined;

    if (!isScheduleDocumentId(slotId)) {
      return {
        canApply: false,
        reason: 'slot_not_found',
        slotId,
        ...(profile && { profile }),
        ...(menuName !== undefined && { menuName }),
      };
    }

    const slot = await store.getSlot(tenantId, slotId);
    if (!slot) {
      return {
        canApply: false,
        reason: 'slot_not_found',
        slotId,
        ...(profile && { profile }),
        ...(menuName !== undefined && { menuName }),
      };
    }

    const durationMinutes = effectiveSlotDuration(slot) ?? DEFAULT_SLOT_DURATION_MINUTES;
    const timeRange = formatStaffTimeRange(slot.startAt, durationMinutes);
    const existingApplications = await store.listApplicationsBySlot(tenantId, slotId);
    const existingApplication = validUserId
      ? existingApplications.find((app) => app.userId === userId)
      : undefined;

    if (slot.status !== 'open') {
      return {
        canApply: false,
        reason: 'slot_closed',
        slotId,
        slot,
        durationMinutes,
        timeRange,
        ...(profile && { profile }),
        ...(menuName !== undefined && { menuName }),
        ...(existingApplication && { existingApplication }),
      };
    }

    if (slot.startAt !== undefined && !hasRefillLeadTime(slot.startAt, now(), leadMinutes)) {
      return {
        canApply: false,
        reason: 'too_close',
        slotId,
        slot,
        durationMinutes,
        timeRange,
        ...(profile && { profile }),
        ...(menuName !== undefined && { menuName }),
        ...(existingApplication && { existingApplication }),
      };
    }

    if (existingApplication) {
      return {
        canApply: false,
        reason: 'already_applied',
        slotId,
        slot,
        durationMinutes,
        timeRange,
        ...(profile && { profile }),
        ...(menuName !== undefined && { menuName }),
        existingApplication,
      };
    }

    if (!profile) {
      return {
        canApply: false,
        reason: 'profile_required',
        slotId,
        slot,
        durationMinutes,
        timeRange,
      };
    }

    return {
      canApply: true,
      slotId,
      slot,
      durationMinutes,
      timeRange,
      profile,
      ...(menuName !== undefined && { menuName }),
    };
  }

  async function submitApplication({
    tenantId,
    slotId,
    userId,
    profile: profileOverride,
    idempotencyKey,
  }: SubmitApplicationDirectInput): Promise<SubmitApplicationDirectResult> {
    assertTenantId(tenantId);
    if (!isScheduleDocumentId(userId)) {
      throw new TypeError('Invalid userId');
    }
    if (!isScheduleDocumentId(slotId)) {
      return { status: 'not_found' };
    }

    const store = getStore();
    let profileInput: WaitlistProfileInput;
    let savedProfile: WaitlistProfile | undefined;
    let menuName: string | undefined;

    if (profileOverride !== undefined) {
      const validated = await validateProfileInput(store, tenantId, profileOverride);
      if (!validated.ok) {
        return { status: 'invalid_profile', code: validated.code };
      }
      profileInput = validated.profileInput;
      menuName = validated.menuName;
    } else {
      savedProfile = await store.getWaitlistProfile(tenantId, userId);
      if (!savedProfile) {
        return { status: 'profile_required' };
      }
      profileInput = {
        customerName: savedProfile.customerName,
        visitType: savedProfile.visitType,
        ...(savedProfile.menuId !== undefined
          ? { menuId: savedProfile.menuId }
          : { freeTextMenu: savedProfile.freeTextMenu }),
      };
      menuName = await resolveMenuName(store, tenantId, savedProfile.menuId);
    }

    const applicationId = 'app-' + (idempotencyKey
      ? createHash('sha256').update(idempotencyKey).digest('hex').slice(0, 24)
      : randomUUID().replaceAll('-', '').slice(0, 24));
    const source = (await resolveApplicationSource(store, tenantId, slotId, userId, { throwOnError: true })) ?? 'date';

    const result = await store.submitApplication(tenantId, {
      applicationId,
      slotId,
      userId,
      customerName: profileInput.customerName,
      visitType: profileInput.visitType,
      ...(profileInput.menuId !== undefined
        ? { menuId: profileInput.menuId, ...(menuName !== undefined && { menuName }) }
        : { freeTextMenu: profileInput.freeTextMenu }),
      source,
      reviewTimeoutMinutes: timeoutMinutes,
      leadMinutes,
    });

    if (result.status === 'submitted') {
      let persistedProfile: WaitlistProfile;
      if (profileOverride !== undefined) {
        if (store.upsertWaitlistProfile) {
          try {
            persistedProfile = await store.upsertWaitlistProfile(tenantId, userId, profileInput);
          } catch (error) {
            logError(JSON.stringify({
              event: 'application_profile_upsert_failed',
              tenantId,
              ...describeError(error),
            }));
            persistedProfile = { ...profileInput, updatedAt: now() };
          }
        } else {
          persistedProfile = { ...profileInput, updatedAt: now() };
        }
      } else {
        persistedProfile = savedProfile!;
      }

      if (result.promotedToReview) {
        await notifyAndScheduleReview(store, tenantId, slotId, result.application);
      }

      return {
        status: 'submitted',
        application: result.application,
        promotedToReview: result.promotedToReview,
        profile: persistedProfile,
        ...(menuName !== undefined && { menuName }),
      };
    }

    if (result.status === 'already_applied') {
      const retried = result.application.id === applicationId;
      if (retried && result.application.status === 'reviewing') {
        // Retry of the exact same request/event after commit: ensure review dispatch is idempotently completed.
        await notifyAndScheduleReview(store, tenantId, slotId, result.application);
      }
      return {
        status: 'already_applied',
        application: result.application,
        retried,
      };
    }

    return result;
  }

  async function approveApplication({
    tenantId,
    slotId,
    applicationId,
    staffUserId,
  }: ApproveApplicationDirectInput): Promise<ApproveApplicationDirectResult> {
    assertTenantId(tenantId);
    if (!staffUserId || !isStaffUser(tenantId, staffUserId, env)) {
      return { status: 'forbidden' };
    }
    if (!isScheduleDocumentId(slotId) || !isScheduleDocumentId(applicationId)) {
      return { status: 'not_found' };
    }

    const store = getStore();
    const result = await store.approveApplication(tenantId, { slotId, applicationId });
    if (result.status !== 'approved') {
      return result;
    }

    const durationMinutes = effectiveSlotDuration(result.slot) ?? DEFAULT_SLOT_DURATION_MINUTES;
    const timeRange = formatStaffTimeRange(result.slot.startAt, durationMinutes);
    const menuName = await resolveMenuName(
      store,
      tenantId,
      result.application.menuId,
      result.application.menuName,
    );

    let flexRegisterUri: string | undefined;
    try {
      const resolved = resolveFlexRegisterUri
        ? resolveFlexRegisterUri(tenantId)
        : buildFlexWaitlistRegisterUri(tenantId, env);
      if (isValidFlexUri(resolved)) {
        flexRegisterUri = resolved;
      } else {
        logError(JSON.stringify({
          event: 'application_approved_flex_uri_failed',
          tenantId,
          slotId,
          kind: 'invalid_uri',
        }));
      }
    } catch (error) {
      logError(JSON.stringify({
        event: 'application_approved_flex_uri_failed',
        tenantId,
        slotId,
        ...describeError(error),
      }));
    }

    const winnerCard = buildBookingConfirmedCard({
      timeRange,
      durationMinutes,
      menuName,
      freeTextMenu: result.application.freeTextMenu,
      flexRegisterUri,
    });

    await Promise.all([
      pushCustomerSafely(
        'approved',
        tenantId,
        slotId,
        result.application.id,
        result.application.userId,
        [winnerCard],
      ),
      notifyApplicantsBulk(
        'filled',
        tenantId,
        slotId,
        result.slot,
        result.otherApplications,
        result.application.userId,
      ),
    ]);

    return {
      status: 'approved',
      application: result.application,
      otherApplications: result.otherApplications,
      slot: result.slot,
      durationMinutes,
      timeRange,
      ...(menuName !== undefined && { menuName }),
    };
  }

  async function rejectApplication({
    tenantId,
    slotId,
    applicationId,
    staffUserId,
  }: RejectApplicationDirectInput): Promise<RejectApplicationDirectResult> {
    assertTenantId(tenantId);
    if (!staffUserId || !isStaffUser(tenantId, staffUserId, env)) {
      return { status: 'forbidden' };
    }
    if (!isScheduleDocumentId(slotId) || !isScheduleDocumentId(applicationId)) {
      return { status: 'not_found' };
    }

    const store = getStore();
    const result = await store.rejectApplication(tenantId, {
      slotId,
      applicationId,
      reviewTimeoutMinutes: timeoutMinutes,
    });

    if (result.status === 'rejected' || result.status === 'timed_out') {
      // Never notify the rejected applicant immediately; they are notified in bulk on fill/close.
      if (!result.exhausted && result.nextApplication) {
        await notifyAndScheduleReview(store, tenantId, slotId, result.nextApplication);
        return {
          status: 'promoted',
          application: result.application,
          nextApplication: result.nextApplication,
        };
      }
      const outcome = await triggerNextRefillBatch(
        store,
        tenantId,
        slotId,
        applicationId,
        result.nextBatchTargetNumber,
      );
      return {
        status: 'exhausted',
        application: result.application,
        nextBatchRequested: outcome === 'enqueued',
        ...(outcome === 'failed' && { nextBatchPending: true }),
      };
    }

    if (result.status === 'already_decided') {
      if (result.nextBatchBusy) {
        return {
          status: 'already_decided',
          currentStatus: result.currentStatus,
          nextBatchPending: true,
        };
      }
      let hasPausedDispatch = false;
      if (!result.nextBatchPending && enqueueNextRefillBatch) {
        try {
          hasPausedDispatch = await hasOpenPausedRefillDispatch(store, tenantId, slotId);
        } catch (error) {
          logError(JSON.stringify({
            event: 'application_paused_dispatch_lookup_failed',
            tenantId,
            slotId,
            ...describeError(error),
          }));
          return {
            status: 'already_decided',
            currentStatus: result.currentStatus,
            nextBatchPending: true,
          };
        }
      }
      if (result.nextBatchPending || hasPausedDispatch) {
        const outcome = await triggerNextRefillBatch(
          store,
          tenantId,
          slotId,
          applicationId,
          result.nextBatchTargetNumber,
        );
        return {
          status: 'already_decided',
          currentStatus: result.currentStatus,
          ...(outcome === 'enqueued' && { nextBatchRequested: true }),
          ...(outcome === 'failed' && { nextBatchPending: true }),
        };
      }
      return { status: 'already_decided', currentStatus: result.currentStatus };
    }
    if (result.status === 'slot_closed') {
      return { status: 'slot_closed' };
    }
    return { status: 'not_found' };
  }

  async function notifySlotCancelledApplicants({
    tenantId,
    slotId,
    slot: providedSlot,
    applications: providedApplications,
  }: NotifySlotCancelledApplicantsInput): Promise<NotifySlotCancelledApplicantsResult> {
    assertTenantId(tenantId);
    if (!isScheduleDocumentId(slotId)) {
      return { total: 0, notified: 0, failed: 0 };
    }

    const store = getStore();
    const slot = providedSlot ?? await store.getSlot(tenantId, slotId);
    if (!slot) {
      return { total: 0, notified: 0, failed: 0 };
    }

    const applications = providedApplications ?? await store.listApplicationsBySlot(tenantId, slotId);
    const applicantUserIds: string[] = [];
    const seen = new Set<string>();
    for (const app of applications) {
      if (app.status === 'approved' || !app.userId || seen.has(app.userId)) continue;
      seen.add(app.userId);
      applicantUserIds.push(app.userId);
    }

    if (applicantUserIds.length === 0) {
      return { total: 0, notified: 0, failed: 0 };
    }

    const messageText = formatSlotClosedApplicantMessage(slot);
    let notified = 0;
    let failed = 0;

    await Promise.all(applicantUserIds.map(async (applicantUserId) => {
      try {
        const retryKey = slotCancelledApplicantRetryKey(tenantId, slotId, applicantUserId);
        await push(tenantId, applicantUserId, [{ type: 'text', text: messageText }], retryKey);
        notified++;
      } catch (error) {
        if (isStaleE2eEpochError(error)) throw error;
        failed++;
        logError(JSON.stringify({
          event: 'application_slot_cancel_applicant_push_failed',
          tenantId,
          slotId,
          ...describeError(error),
        }));
      }
    }));

    return {
      total: applicantUserIds.length,
      notified,
      failed,
    };
  }

  async function handleApplicationTimeout({
    tenantId,
    slotId,
    applicationId,
  }: {
    tenantId: string;
    slotId: string;
    applicationId: string;
  }): Promise<HandleApplicationTimeoutResult> {
    if (!isScheduleDocumentId(slotId) || !isScheduleDocumentId(applicationId)) {
      return { status: 'not_found' };
    }
    const store = getStore();
    const result = await store.timeoutApplication(tenantId, {
      slotId,
      applicationId,
      reviewTimeoutMinutes: timeoutMinutes,
    });

    switch (result.status) {
      case 'timed_out':
      case 'rejected': {
        // Never notify the timed-out applicant immediately; they are notified in bulk on fill/close.
        if (!result.exhausted && result.nextApplication) {
          await notifyAndScheduleReview(store, tenantId, slotId, result.nextApplication);
          return {
            status: 'promoted',
            application: result.application,
            nextApplication: result.nextApplication,
          };
        }
        const outcome = await triggerNextRefillBatch(
          store,
          tenantId,
          slotId,
          applicationId,
          result.nextBatchTargetNumber,
        );
        if (outcome === 'failed') {
          return { status: 'retry' };
        }
        return {
          status: 'exhausted',
          application: result.application,
          nextBatchRequested: outcome === 'enqueued',
        };
      }
      case 'not_due':
        return { status: 'not_due', reviewDeadlineAt: result.reviewDeadlineAt };
      case 'already_decided': {
        if (result.nextBatchBusy) {
          return { status: 'retry' };
        }
        if (
          result.nextBatchPending
          || (enqueueNextRefillBatch && await hasOpenPausedRefillDispatch(store, tenantId, slotId))
        ) {
          const outcome = await triggerNextRefillBatch(
            store,
            tenantId,
            slotId,
            applicationId,
            result.nextBatchTargetNumber,
          );
          if (outcome === 'failed') {
            return { status: 'retry' };
          }
          return {
            status: 'already_decided',
            currentStatus: result.currentStatus,
            ...(outcome === 'enqueued' && { nextBatchRequested: true }),
          };
        }
        return { status: 'already_decided', currentStatus: result.currentStatus };
      }
      case 'slot_closed':
        return { status: 'slot_closed' };
      case 'not_found':
        return { status: 'not_found' };
    }
  }

  async function handleSlotAutoClose({
    tenantId,
    slotId,
  }: {
    tenantId: string;
    slotId: string;
  }): Promise<HandleSlotAutoCloseResult> {
    if (!isScheduleDocumentId(slotId)) {
      return { status: 'not_found' };
    }
    const store = getStore();
    const slot = await store.getSlot(tenantId, slotId);
    if (!slot) return { status: 'not_found' };
    if (slot.status === 'reserved') {
      return { status: 'already_reserved', approvedApplicationId: slot.approvedApplicationId };
    }
    if (slot.status === 'closed') {
      return { status: 'already_closed', closedReason: slot.closedReason };
    }
    if (slot.startAt !== undefined) {
      const closeAt = new Date(slot.startAt.getTime() - leadMinutes * 60_000);
      if (now().getTime() < closeAt.getTime()) {
        return { status: 'not_due', closeAt };
      }
    }

    const closed = await store.closeSlot(tenantId, { slotId, reason: 'auto_closed' });
    if (closed.status !== 'closed') return closed;

    await Promise.all([
      notifyApplicantsBulk('closed', tenantId, slotId, closed.slot, closed.applications),
      (async () => {
        try {
          await notifier.notify(tenantId, {
            type: 'slot_auto_closed',
            startAt: closed.slot.startAt,
            durationMinutes: effectiveSlotDuration(closed.slot),
            applicantCount: closed.applications.length,
          }, {
            dedupeKey: `slot_auto_closed:${slotId}`,
          });
        } catch (error) {
          if (isStaleE2eEpochError(error)) throw error;
          logError(JSON.stringify({
            event: 'application_auto_close_staff_notify_failed',
            tenantId,
            ...describeError(error),
          }));
        }
      })(),
    ]);

    return closed;
  }

  return {
    timeoutMinutes,
    getApplyContext,
    submitApplication,
    approveApplication,
    rejectApplication,
    notifySlotCancelledApplicants,
    handleApplicationTimeout,
    handleSlotAutoClose,
  };
}
