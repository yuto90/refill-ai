import { createHash, randomUUID } from 'node:crypto';
import { type FirestoreAdapter } from '../data/firestore-adapter.js';
import {
  DEFAULT_APPLICATION_TIMEOUT_MINUTES,
  DEFAULT_SLOT_DURATION_MINUTES,
  effectiveSlotDuration,
  hasRefillLeadTime,
  isDuration,
  isScheduleDocumentId,
  REFILL_LEAD_MINUTES,
  type ApplicationStatus,
  type Slot,
  type SlotCloseReason,
  type StoredApplication,
  type WaitlistProfile,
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
>;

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
      if (!isStaffUser(tenantId, userId, env)) return;

      const slotId = parameters.get('slotId');
      const applicationId = parameters.get('applicationId');
      if (!isScheduleDocumentId(slotId) || !isScheduleDocumentId(applicationId)) {
        await say('指定された応募または枠が見つかりませんでした。');
        return;
      }

      const store = getStore();

      if (action === 'approve_application') {
        const result = await store.approveApplication(tenantId, { slotId, applicationId });
        if (result.status === 'approved') {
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

          await say([
            '応募を確定しました。',
            `日時：${timeRange}（${durationMinutes}分）`,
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
      const result = await store.rejectApplication(tenantId, {
        slotId,
        applicationId,
        reviewTimeoutMinutes: timeoutMinutes,
      });

      if (result.status === 'rejected') {
        // Never notify the rejected applicant immediately; they are notified in bulk on fill/close.
        if (!result.exhausted && result.nextApplication) {
          await notifyAndScheduleReview(store, tenantId, slotId, result.nextApplication);
          await say('応募を見送りました。次の応募者の確認カードをお送りしました。');
          return;
        }
        const nextBatchRequested = await triggerNextRefillBatch(store, tenantId, slotId, applicationId);
        await say(nextBatchRequested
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

    const store = getStore();
    const currentTime = now();

    if (action === 'apply_slot') {
      const slot = await store.getSlot(tenantId, slotId);
      if (!slot) {
        await say('指定された空き枠が見つかりませんでした。');
        return;
      }
      if (slot.status !== 'open') {
        await say('申し訳ありません。この枠はすでに埋まっているか、募集を終了しています。');
        return;
      }
      if (slot.startAt !== undefined && !hasRefillLeadTime(slot.startAt, currentTime, leadMinutes)) {
        await say('申し訳ありません。開始時刻が近いため、この枠の応募受付は終了しました。');
        return;
      }

      const existingApplications = await store.listApplicationsBySlot(tenantId, slotId);
      if (existingApplications.some((app) => app.userId === userId)) {
        await say('この枠にはすでに応募済みです。店舗からの確認結果をお待ちください。');
        return;
      }

      const profile = await store.getWaitlistProfile(tenantId, userId);
      if (!profile) {
        await say('ご登録済みのプロフィール情報が見つかりませんでした。先にキャンセル待ち登録からプロフィールをご登録ください。');
        return;
      }

      const menuName = await resolveMenuName(store, tenantId, profile.menuId);
      const card = buildApplicationConfirmCard({ slotId, slot, profile, menuName });
      if (!card) {
        await say('この枠の応募確認画面を表示できませんでした。');
        return;
      }
      await send(card);
      return;
    }

    // action === 'confirm_apply'
    const profile = await store.getWaitlistProfile(tenantId, userId);
    if (!profile) {
      await say('ご登録済みのプロフィール情報が見つかりませんでした。先にキャンセル待ち登録からプロフィールをご登録ください。');
      return;
    }

    const menuName = await resolveMenuName(store, tenantId, profile.menuId);
    const applicationId = 'app-' + (eventId
      ? createHash('sha256').update(eventId).digest('hex').slice(0, 24)
      : randomUUID().replaceAll('-', '').slice(0, 24));

    const result = await store.submitApplication(tenantId, {
      applicationId,
      slotId,
      userId,
      customerName: profile.customerName,
      visitType: profile.visitType,
      ...(profile.menuId !== undefined
        ? { menuId: profile.menuId, ...(menuName !== undefined && { menuName }) }
        : { freeTextMenu: profile.freeTextMenu }),
      reviewTimeoutMinutes: timeoutMinutes,
      leadMinutes,
    });

    if (result.status === 'submitted') {
      if (result.promotedToReview) {
        await notifyAndScheduleReview(store, tenantId, slotId, result.application);
      }
      await say('応募を受け付けました。店舗で確認のうえ、結果をお知らせいたします。');
      return;
    }

    if (result.status === 'already_applied') {
      if (result.application.id === applicationId) {
        // Retry of the exact same webhook event after commit: ensure review dispatch is idempotently completed.
        if (result.application.status === 'reviewing') {
          await notifyAndScheduleReview(store, tenantId, slotId, result.application);
        }
        await say('応募を受け付けました。店舗で確認のうえ、結果をお知らせいたします。');
        return;
      }
      await say('この枠にはすでに応募済みです。店舗からの確認結果をお待ちください。');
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
    handleEvent,
    handleApplicationTimeout,
    handleSlotAutoClose,
  };
}
