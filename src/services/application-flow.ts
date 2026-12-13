import { createHash, randomUUID } from 'node:crypto';
import { type FirestoreAdapter } from '../data/firestore-adapter.js';
import {
  assertTenantId,
  DEFAULT_APPLICATION_TIMEOUT_MINUTES,
  DEFAULT_SLOT_DURATION_MINUTES,
  effectiveSlotDuration,
  hasRefillLeadTime,
  isBookableMenu,
  isCustomerVisitType,
  isDuration,
  isScheduleDocumentId,
  REFILL_LEAD_MINUTES,
  type ApplicationStatus,
  type Slot,
  type SlotCloseReason,
  type StoredApplication,
  type WaitlistProfile,
  type WaitlistProfileInput,
  type WebhookEventData,
} from '../data/types.js';
import {
  LineMessagingError,
  pushMessage as defaultPushMessage,
  replyMessage as defaultReplyMessage,
  type LineMessage,
} from './line-messaging.js';
import { isStaffUser } from './staff-auth.js';
import {
  createStaffNotifier,
  formatStaffTimeRange,
  formatVisitTypeLabel,
  type StaffNotifier,
} from './staff-notifier.js';
import { formatSlotClosedApplicantMessage } from './store-admin.js';

const MAX_CUSTOMER_NAME_LENGTH = 100;
const MAX_FREE_TEXT_MENU_LENGTH = 200;

export const APPLICATION_REVIEW_TIMEOUT_ENV_KEY = 'APPLICATION_REVIEW_TIMEOUT_MINUTES';

export const APPLICATION_FLOW_ACTIONS: ReadonlySet<string> = new Set([
  'apply_slot',
  'confirm_apply',
  'cancel_apply',
  'approve_application',
  'reject_application',
]);

export function isApplicationFlowEvent(event: WebhookEventData): boolean {
  if (event.eventType !== 'postback' || typeof event.postbackData !== 'string') return false;
  const action = new URLSearchParams(event.postbackData).get('action') ?? '';
  return APPLICATION_FLOW_ACTIONS.has(action);
}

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
  const raw = env[APPLICATION_REVIEW_TIMEOUT_ENV_KEY]?.trim();
  if (!raw) return DEFAULT_APPLICATION_TIMEOUT_MINUTES;
  if (!/^\d+$/.test(raw)) {
    throw new RangeError(`${APPLICATION_REVIEW_TIMEOUT_ENV_KEY} must be a positive integer`);
  }
  const parsed = Number(raw);
  if (!isDuration(parsed)) {
    throw new RangeError(`${APPLICATION_REVIEW_TIMEOUT_ENV_KEY} must be a positive integer`);
  }
  return parsed;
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
> & Partial<Pick<FirestoreAdapter, 'upsertWaitlistProfile' | 'listMenus'>>;

export interface ApplicationFlowOptions {
  getStore: () => ApplicationFlowRepository;
  replyMessage?: typeof defaultReplyMessage;
  pushMessage?: typeof defaultPushMessage;
  staffNotifier?: StaffNotifier;
  scheduleApplicationTimeout?: (input: ScheduleApplicationTimeoutInput) => Promise<void> | void;
  enqueueNextRefillBatch?: (input: NextRefillBatchInput) => Promise<void> | void;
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
  /** Optional caller-supplied idempotency key (e.g. webhook eventId or client request key). */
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
    }
  | { status: 'already_decided'; currentStatus: ApplicationStatus }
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
  | { status: 'not_due'; reviewDeadlineAt: Date }
  | { status: 'already_decided'; currentStatus: ApplicationStatus }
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
  if (error instanceof Error) {
    return { kind: error.name || 'Error' };
  }
  return { kind: 'unknown' };
}

function sanitizeInlineText(value: string | undefined, fallback: string): string {
  const normalized = value?.replace(/[\r\n]+/g, ' ').trim();
  return normalized && normalized.length > 0 ? normalized : fallback;
}

function truncateText(text: string, maxChars: number): string {
  let result = text.slice(0, maxChars);
  if (/[\uD800-\uDBFF]$/.test(result)) result = result.slice(0, -1);
  return result;
}

function actionData(parameters: Record<string, string>): string | undefined {
  const data = new URLSearchParams(parameters).toString();
  return Buffer.byteLength(data, 'utf8') <= 300 ? data : undefined;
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

export function buildApplicationConfirmCard({
  slotId,
  slot,
  profile,
  menuName,
}: {
  slotId: string;
  slot: Slot;
  profile: WaitlistProfile;
  menuName?: string;
}): LineMessage | undefined {
  const confirmData = actionData({ action: 'confirm_apply', slotId });
  const cancelData = actionData({ action: 'cancel_apply', slotId });
  if (!confirmData || !cancelData) return undefined;

  const durationMinutes = effectiveSlotDuration(slot) ?? DEFAULT_SLOT_DURATION_MINUTES;
  const timeRange = formatStaffTimeRange(slot.startAt, durationMinutes);
  const customerName = sanitizeInlineText(profile.customerName, 'お名前未設定');
  const serviceLine = formatServiceLine({ menuName, freeTextMenu: profile.freeTextMenu });
  const visitTypeLabel = formatVisitTypeLabel(profile.visitType);

  return {
    type: 'flex',
    // Keep altText PII-free so names / free-text notes do not appear on lock-screen previews.
    altText: truncateText(`応募内容の確認（${timeRange}）`, 400),
    contents: {
      type: 'bubble',
      body: {
        type: 'box',
        layout: 'vertical',
        spacing: 'sm',
        contents: [
          { type: 'text', text: '応募内容の確認', weight: 'bold', size: 'md', wrap: true },
          {
            type: 'text',
            text: '以下のご登録内容でこのキャンセル枠に応募しますか？',
            size: 'sm',
            wrap: true,
          },
          { type: 'separator' },
          { type: 'text', text: `日時：${timeRange}`, size: 'sm', wrap: true },
          { type: 'text', text: `枠長：${durationMinutes}分`, size: 'sm', wrap: true },
          { type: 'text', text: `お名前：${customerName}`, size: 'sm', wrap: true },
          { type: 'text', text: serviceLine, size: 'sm', wrap: true },
          { type: 'text', text: `ご来店区分：${visitTypeLabel}`, size: 'sm', wrap: true },
        ],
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
              type: 'postback',
              label: 'この内容で応募する',
              data: confirmData,
            },
          },
          {
            type: 'button',
            style: 'secondary',
            action: {
              type: 'postback',
              label: 'キャンセル',
              data: cancelData,
            },
          },
        ],
      },
    },
  };
}

export function createApplicationFlow({
  getStore,
  replyMessage: reply = defaultReplyMessage,
  pushMessage: push = defaultPushMessage,
  staffNotifier,
  scheduleApplicationTimeout,
  enqueueNextRefillBatch,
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

  async function pushCustomerSafely(
    kind: 'approved' | 'filled' | 'closed',
    tenantId: string,
    slotId: string,
    applicationId: string,
    userId: string,
    text: string,
  ): Promise<void> {
    try {
      const retryKey = customerPushRetryKey(kind, tenantId, slotId, applicationId, userId);
      await push(tenantId, userId, [{ type: 'text', text }], retryKey);
    } catch (error) {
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
      pushCustomerSafely(kind, tenantId, slotId, app.id, app.userId, text)));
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
        reviewTimeoutMinutes: timeoutMinutes,
      }, {
        dedupeKey: `application_review:${slotId}:${application.id}`,
      });
    } catch (error) {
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

  async function triggerNextRefillBatch(
    store: ApplicationFlowRepository,
    tenantId: string,
    slotId: string,
    triggerApplicationId: string,
  ): Promise<boolean> {
    if (!enqueueNextRefillBatch) return false;
    let slot: Slot | undefined;
    try {
      slot = await store.getSlot(tenantId, slotId);
    } catch (error) {
      logError(JSON.stringify({
        event: 'application_next_batch_slot_lookup_failed',
        tenantId,
        ...describeError(error),
      }));
      return false;
    }
    if (!slot || slot.status !== 'open') return false;
    if (slot.startAt !== undefined && !hasRefillLeadTime(slot.startAt, now(), leadMinutes)) {
      return false;
    }
    try {
      await enqueueNextRefillBatch({
        tenantId,
        slotId,
        reason: 'applicants_exhausted',
        triggerApplicationId,
      });
      return true;
    } catch (error) {
      logError(JSON.stringify({
        event: 'application_next_batch_enqueue_failed',
        tenantId,
        ...describeError(error),
      }));
      return false;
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

    const result = await store.submitApplication(tenantId, {
      applicationId,
      slotId,
      userId,
      customerName: profileInput.customerName,
      visitType: profileInput.visitType,
      ...(profileInput.menuId !== undefined
        ? { menuId: profileInput.menuId, ...(menuName !== undefined && { menuName }) }
        : { freeTextMenu: profileInput.freeTextMenu }),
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
    const serviceLine = formatServiceLine({
      menuName,
      freeTextMenu: result.application.freeTextMenu,
    });
    const winnerText = [
      'キャンセル枠のご予約が確定しました。',
      `日時：${timeRange}（${durationMinutes}分）`,
      serviceLine,
      'ご来店をお待ちしております。',
    ].join('\n');

    await Promise.all([
      pushCustomerSafely(
        'approved',
        tenantId,
        slotId,
        result.application.id,
        result.application.userId,
        winnerText,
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
      const nextBatchRequested = await triggerNextRefillBatch(store, tenantId, slotId, applicationId);
      return {
        status: 'exhausted',
        application: result.application,
        nextBatchRequested,
      };
    }

    if (result.status === 'already_decided') {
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

  async function handleEvent(
    event: WebhookEventData,
    { tenantId, eventId }: { tenantId: string; eventId?: string },
  ): Promise<void> {
    const { userId, replyToken, postbackData } = event;
    if (event.eventType !== 'postback' || !userId || !replyToken || !postbackData) return;

    const parameters = new URLSearchParams(postbackData);
    const action = parameters.get('action');
    if (!action || !APPLICATION_FLOW_ACTIONS.has(action)) return;

    const send = (...messages: LineMessage[]) => reply(tenantId, replyToken, messages);
    const say = (text: string) => send({ type: 'text', text });

    // Staff-only operations: non-staff users must not trigger any state change or reply.
    if (action === 'approve_application' || action === 'reject_application') {
      const slotId = parameters.get('slotId') ?? '';
      const applicationId = parameters.get('applicationId') ?? '';

      if (action === 'approve_application') {
        const result = await approveApplication({
          tenantId,
          slotId,
          applicationId,
          staffUserId: userId,
        });
        if (result.status === 'forbidden') return;

        if (result.status === 'approved') {
          const serviceLine = formatServiceLine({
            menuName: result.menuName,
            freeTextMenu: result.application.freeTextMenu,
          });
          await say([
            '応募を確定しました。',
            `日時：${result.timeRange}（${result.durationMinutes}分）`,
            `お名前：${sanitizeInlineText(result.application.customerName, 'お名前未設定')}`,
            serviceLine,
            `ご来店区分：${formatVisitTypeLabel(result.application.visitType)}`,
          ].join('\n'));
          return;
        }

        if (result.status === 'already_approved') {
          await say('この応募はすでに確定済みです。');
          return;
        }
        if (result.status === 'already_filled') {
          await say('この枠はすでに別の方の応募で確定しています。');
          return;
        }
        if (result.status === 'slot_closed') {
          await say('この枠の募集はすでに終了しています。');
          return;
        }
        if (result.status === 'not_reviewing') {
          const message = result.currentStatus === 'rejected'
            ? 'この応募はすでに見送り済みです。'
            : result.currentStatus === 'timed_out'
              ? 'この応募はすでに時間切れ（無回答）で次の応募者へ繰り上がっています。'
              : 'この応募は現在確認対象ではありません。';
          await say(message);
          return;
        }
        await say('指定された応募または枠が見つかりませんでした。');
        return;
      }

      // action === 'reject_application'
      const result = await rejectApplication({
        tenantId,
        slotId,
        applicationId,
        staffUserId: userId,
      });
      if (result.status === 'forbidden') return;

      if (result.status === 'promoted') {
        await say('応募を見送りました。次の応募者の確認カードをお送りしました。');
        return;
      }
      if (result.status === 'exhausted') {
        await say(result.nextBatchRequested
          ? '応募を見送りました。他の応募者がいないため、次のキャンセル待ちの方へ自動で案内をお送りします。'
          : '応募を見送りました。現在ほかに待機中の応募者はいません。');
        return;
      }
      if (result.status === 'already_decided') {
        const message = result.currentStatus === 'approved'
          ? 'この応募はすでに確定済みです。'
          : result.currentStatus === 'rejected'
            ? 'この応募はすでに見送り済みです。'
            : result.currentStatus === 'timed_out'
              ? 'この応募はすでに時間切れ（無回答）で次の応募者へ繰り上がっています。'
              : 'この応募はすでに処理済みです。';
        await say(message);
        return;
      }
      if (result.status === 'slot_closed') {
        await say('この枠はすでに確定または募集終了しています。');
        return;
      }
      await say('指定された応募または枠が見つかりませんでした。');
      return;
    }

    // Customer-facing operations
    const slotId = parameters.get('slotId');
    if (!isScheduleDocumentId(slotId)) {
      await say('指定された空き枠が見つかりませんでした。');
      return;
    }

    if (action === 'cancel_apply') {
      await say('応募をキャンセルしました。また空き枠のご案内をお待ちください。');
      return;
    }

    if (action === 'apply_slot') {
      const ctx = await getApplyContext({ tenantId, slotId, userId });
      if (!ctx.canApply) {
        switch (ctx.reason) {
          case 'slot_not_found':
            await say('指定された空き枠が見つかりませんでした。');
            return;
          case 'slot_closed':
            await say('申し訳ありません。この枠はすでに埋まっているか、募集を終了しています。');
            return;
          case 'too_close':
            await say('申し訳ありません。開始時刻が近いため、この枠の応募受付は終了しました。');
            return;
          case 'already_applied':
            await say('この枠にはすでに応募済みです。店舗からの確認結果をお待ちください。');
            return;
          case 'profile_required':
            await say('ご登録済みのプロフィール情報が見つかりませんでした。先にキャンセル待ち登録からプロフィールをご登録ください。');
            return;
        }
      }

      const card = buildApplicationConfirmCard({
        slotId,
        slot: ctx.slot,
        profile: ctx.profile,
        menuName: ctx.menuName,
      });
      if (!card) {
        await say('この枠の応募確認画面を表示できませんでした。');
        return;
      }
      await send(card);
      return;
    }

    // action === 'confirm_apply'
    const result = await submitApplication({
      tenantId,
      slotId,
      userId,
      ...(eventId !== undefined && { idempotencyKey: eventId }),
    });

    if (result.status === 'submitted') {
      await say('応募を受け付けました。店舗で確認のうえ、結果をお知らせいたします。');
      return;
    }
    if (result.status === 'already_applied') {
      await say(result.retried
        ? '応募を受け付けました。店舗で確認のうえ、結果をお知らせいたします。'
        : 'この枠にはすでに応募済みです。店舗からの確認結果をお待ちください。');
      return;
    }
    if (result.status === 'profile_required') {
      await say('ご登録済みのプロフィール情報が見つかりませんでした。先にキャンセル待ち登録からプロフィールをご登録ください。');
      return;
    }
    if (result.status === 'too_close') {
      await say('申し訳ありません。開始時刻が近いため、この枠の応募受付は終了しました。');
      return;
    }
    if (result.status === 'slot_closed') {
      await say('申し訳ありません。この枠はすでに埋まっているか、募集を終了しています。');
      return;
    }
    await say('指定された空き枠が見つかりませんでした。');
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
        const nextBatchRequested = await triggerNextRefillBatch(store, tenantId, slotId, applicationId);
        return {
          status: 'exhausted',
          application: result.application,
          nextBatchRequested,
        };
      }
      case 'not_due':
        return { status: 'not_due', reviewDeadlineAt: result.reviewDeadlineAt };
      case 'already_decided':
        return { status: 'already_decided', currentStatus: result.currentStatus };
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
    handleEvent,
    handleApplicationTimeout,
    handleSlotAutoClose,
  };
}
