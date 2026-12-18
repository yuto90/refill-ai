import { createHash } from 'node:crypto';
import {
  assertTenantId,
  DEFAULT_SLOT_DURATION_MINUTES,
  isDuration,
  type CustomerVisitType,
  type RefillNotificationSource,
} from '../data/types.js';
import {
  buildLiffAdminReviewUrl,
  buildTenantLiffUrl,
  LIFF_BASE_URL,
  LiffConfigError,
} from './liff-config.js';
import { LineMessagingError, pushMessage, type LineMessage } from './line-messaging.js';
import {
  getE2eExecutionScope,
  isStaleE2eEpochError,
  StaleE2eEpochError,
} from './e2e-auth.js';
import { getStaffUserIds } from './staff-auth.js';

export const MAX_STAFF_RECIPIENTS = 5;
const MAX_SEEN_DEDUPE_KEYS = 10_000;
const MAX_LINE_URI_LENGTH = 1000;

export type StaffNotificationEvent =
  | {
      type: 'application_received';
      slotId: string;
      applicationId: string;
      startAt?: Date;
      durationMinutes?: number;
      customerName: string;
      visitType: CustomerVisitType;
      menuName?: string;
      freeTextMenu?: string;
      reviewTimeoutMinutes?: number;
      source?: RefillNotificationSource;
    }
  | {
      type: 'slot_auto_closed';
      startAt?: Date;
      durationMinutes?: number;
      applicantCount?: number;
    };

export type ApplicationReceivedStaffEvent = Extract<StaffNotificationEvent, { type: 'application_received' }>;

export interface StaffNotificationDelivery {
  tenantId: string;
  text: string;
  messages?: readonly LineMessage[];
  dedupeKey?: string;
}

export interface StaffNotificationChannel {
  send(delivery: StaffNotificationDelivery): Promise<boolean | void>;
}

export interface StaffNotifier {
  notify(
    tenantId: string,
    event: StaffNotificationEvent,
    options?: { dedupeKey?: string },
  ): Promise<void>;
  clearDedupeForTenant?(tenantId: string): void;
}

export interface LineStaffNotificationChannelOptions {
  pushMessage?: typeof pushMessage;
  env?: NodeJS.ProcessEnv;
  maxRecipients?: number;
  logError?: (message: string) => void;
}

export interface StaffNotifierOptions extends LineStaffNotificationChannelOptions {
  channels?: readonly StaffNotificationChannel[];
  resolveReviewUri?: (tenantId: string, slotId: string, applicationId: string) => string;
  resolveResetEpoch?: (tenantId: string) => Promise<string | null | undefined>;
}

export interface BuildApplicationReviewCardOptions {
  tenantId?: string;
  liffId?: string;
  reviewUri?: string;
  env?: NodeJS.ProcessEnv;
}

const jstPartsFormat = new Intl.DateTimeFormat('en-US', {
  month: 'numeric',
  day: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
  timeZone: 'Asia/Tokyo',
});

function extractJstParts(date: Date): { month: string; day: string; hour: string; minute: string } {
  const parts = jstPartsFormat.formatToParts(date);
  let month = '';
  let day = '';
  let hour = '';
  let minute = '';
  for (const part of parts) {
    if (part.type === 'month') month = part.value;
    else if (part.type === 'day') day = part.value;
    else if (part.type === 'hour') hour = part.value.padStart(2, '0');
    else if (part.type === 'minute') minute = part.value.padStart(2, '0');
  }
  return { month, day, hour, minute };
}

export function formatStaffTimeRange(startAt: Date | undefined, durationMinutes?: number): string {
  if (!(startAt instanceof Date) || !Number.isFinite(startAt.getTime())) {
    return '日時未設定';
  }
  const effectiveMinutes = isDuration(durationMinutes)
    ? durationMinutes
    : DEFAULT_SLOT_DURATION_MINUTES;
  const endAt = new Date(startAt.getTime() + effectiveMinutes * 60_000);
  const start = extractJstParts(startAt);
  const end = extractJstParts(endAt);
  return `${start.month}/${start.day} ${start.hour}:${start.minute}〜${end.hour}:${end.minute}`;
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

export function buildStaffAdminReviewUri(
  tenantId: string,
  slotId: string,
  applicationId: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  return buildTenantLiffUrl(
    tenantId,
    { view: 'admin-review', slotId, applicationId },
    env,
  );
}

function resolveApplicationReviewUri(
  event: ApplicationReceivedStaffEvent,
  options: BuildApplicationReviewCardOptions = {},
): string {
  let uri: string;
  if (options.reviewUri !== undefined) {
    uri = options.reviewUri;
  } else if (options.liffId !== undefined) {
    uri = buildLiffAdminReviewUrl(options.liffId, event.slotId, event.applicationId);
  } else {
    uri = buildStaffAdminReviewUri(
      options.tenantId ?? 'default',
      event.slotId,
      event.applicationId,
      options.env ?? process.env,
    );
  }
  if (!uri.startsWith(`${LIFF_BASE_URL}/`) || uri.length > MAX_LINE_URI_LENGTH) {
    throw new LiffConfigError('invalid_url_param');
  }
  return uri;
}

export function formatVisitTypeLabel(visitType: CustomerVisitType): string {
  return visitType === 'new' ? '新規' : '再来';
}

function resolveRequestedServiceLine(event: Pick<ApplicationReceivedStaffEvent, 'menuName' | 'freeTextMenu'>): string {
  const menuName = event.menuName?.replace(/[\r\n]+/g, ' ').trim();
  if (menuName) return `メニュー：${menuName}`;
  const freeText = event.freeTextMenu?.replace(/[\r\n]+/g, ' ').trim();
  if (freeText) return `希望施術：${freeText}`;
  return 'メニュー：未指定';
}

export function buildApplicationReviewCard(
  event: ApplicationReceivedStaffEvent,
  options: BuildApplicationReviewCardOptions = {},
): LineMessage {
  const effectiveMinutes = isDuration(event.durationMinutes)
    ? event.durationMinutes
    : DEFAULT_SLOT_DURATION_MINUTES;
  const timeRange = formatStaffTimeRange(event.startAt, effectiveMinutes);
  const customerName = sanitizeInlineText(event.customerName, 'お名前未設定');
  const serviceLine = resolveRequestedServiceLine(event);
  const visitTypeLabel = formatVisitTypeLabel(event.visitType);
  const reviewUri = resolveApplicationReviewUri(event, options);

  const bodyContents: Record<string, unknown>[] = [
    { type: 'text', text: 'キャンセル枠への応募が届きました', weight: 'bold', size: 'md', wrap: true },
    ...(event.source === 'flex'
      ? [{ type: 'text', text: 'ゆる登録から', size: 'xs', weight: 'bold', color: '#0F766E', wrap: true }]
      : []),
    { type: 'separator' },
    { type: 'text', text: `日時：${timeRange}`, size: 'sm', wrap: true },
    { type: 'text', text: `枠長：${effectiveMinutes}分`, size: 'sm', wrap: true },
    { type: 'text', text: `お名前：${customerName}`, size: 'sm', wrap: true },
    { type: 'text', text: serviceLine, size: 'sm', wrap: true },
    { type: 'text', text: `ご来店区分：${visitTypeLabel}`, size: 'sm', wrap: true },
  ];

  if (isDuration(event.reviewTimeoutMinutes)) {
    bodyContents.push({
      type: 'text',
      text: `※${event.reviewTimeoutMinutes}分以内にご回答がない場合は次の応募者へ自動で繰り上がります。`,
      size: 'xs',
      color: '#666666',
      wrap: true,
    });
  }

  return {
    type: 'flex',
    // Keep altText PII-free so customer names / free-text notes do not appear on lock-screen previews.
    altText: truncateText(`キャンセル枠への応募が届きました（${timeRange}）`, 400),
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
              label: '応募を確認する（OK / 見送り）',
              uri: reviewUri,
            },
          },
        ],
      },
    },
  };
}

export function formatStaffNotification(event: StaffNotificationEvent): string {
  switch (event.type) {
    case 'application_received': {
      const effectiveMinutes = isDuration(event.durationMinutes)
        ? event.durationMinutes
        : DEFAULT_SLOT_DURATION_MINUTES;
      return [
        '【キャンセル枠への応募が届きました】',
        ...(event.source === 'flex' ? ['経路：ゆる登録から'] : []),
        `日時：${formatStaffTimeRange(event.startAt, effectiveMinutes)}（${effectiveMinutes}分）`,
        `お名前：${sanitizeInlineText(event.customerName, 'お名前未設定')}`,
        resolveRequestedServiceLine(event),
        `ご来店区分：${formatVisitTypeLabel(event.visitType)}`,
      ].join('\n');
    }

    case 'slot_auto_closed': {
      const effectiveMinutes = isDuration(event.durationMinutes)
        ? event.durationMinutes
        : DEFAULT_SLOT_DURATION_MINUTES;
      return [
        '【誰も決まらず募集が終わりました】',
        `日時：${formatStaffTimeRange(event.startAt, effectiveMinutes)}（${effectiveMinutes}分）`,
        '開始1時間前の締切時刻になったため、募集を終了しました。',
      ].join('\n');
    }
  }
}

export function buildStaffNotificationMessages(
  event: StaffNotificationEvent,
  options: BuildApplicationReviewCardOptions = {},
): LineMessage[] {
  if (event.type === 'application_received') {
    return [buildApplicationReviewCard(event, options)];
  }
  return [{ type: 'text', text: formatStaffNotification(event) }];
}

function staffRetryKey(tenantId: string, dedupeKey: string, userId: string): string {
  const bytes = createHash('sha256')
    .update(JSON.stringify(['staff-notify', tenantId, dedupeKey, userId]))
    .digest();
  // LINE X-Line-Retry-Key requires a UUID.
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.subarray(0, 16).toString('hex');
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
}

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

export function createLineStaffNotificationChannel({
  pushMessage: push = pushMessage,
  env = process.env,
  maxRecipients = MAX_STAFF_RECIPIENTS,
  logError = console.error,
}: LineStaffNotificationChannelOptions = {}): StaffNotificationChannel {
  const recipientCap = Number.isInteger(maxRecipients) && maxRecipients > 0
    ? maxRecipients
    : MAX_STAFF_RECIPIENTS;

  return {
    async send({ tenantId, text, messages, dedupeKey }) {
      let recipients: string[];
      try {
        recipients = [...getStaffUserIds(tenantId, env)].slice(0, recipientCap);
      } catch (error) {
        logError(JSON.stringify({
          event: 'staff_notify_recipients_failed',
          tenantId,
          ...describeError(error),
        }));
        return false;
      }
      if (recipients.length === 0) return;

      const payload: readonly LineMessage[] = messages && messages.length > 0
        ? messages
        : [{ type: 'text', text }];

      let succeededCount = 0;
      await Promise.all(recipients.map(async (staffUserId) => {
        try {
          const retryKey = dedupeKey ? staffRetryKey(tenantId, dedupeKey, staffUserId) : undefined;
          await push(tenantId, staffUserId, payload, retryKey);
          succeededCount++;
        } catch (error) {
          if (isStaleE2eEpochError(error)) throw error;
          logError(JSON.stringify({
            event: 'staff_notify_push_failed',
            tenantId,
            ...describeError(error),
          }));
        }
      }));
      return succeededCount > 0;
    },
  };
}

export function createStaffNotifier({
  channels,
  pushMessage: push = pushMessage,
  env = process.env,
  maxRecipients = MAX_STAFF_RECIPIENTS,
  logError = console.error,
  resolveReviewUri,
  resolveResetEpoch,
}: StaffNotifierOptions = {}): StaffNotifier {
  const activeChannels = channels ?? [
    createLineStaffNotificationChannel({ pushMessage: push, env, maxRecipients, logError }),
  ];
  const seenKeys = new Set<string>();

  async function claimDedupeKey(
    tenantId: string,
    dedupeKey: string | undefined,
  ): Promise<{ claimed: true; scopedKey?: string } | { claimed: false }> {
    const scope = getE2eExecutionScope();
    const scopedExpectedEpoch = scope && scope.tenantId === tenantId
      ? scope.expectedResetEpoch
      : undefined;

    let currentResetEpoch: string | null | undefined;
    if (resolveResetEpoch) {
      try {
        currentResetEpoch = await resolveResetEpoch(tenantId);
      } catch {
        currentResetEpoch = undefined;
      }
    }

    // If running inside an E2E worker/cron execution scope, verify epoch BEFORE touching seenKeys
    // so a stale task from E1 can NEVER register or pollute E2's dedupe key.
    if (scopedExpectedEpoch !== undefined) {
      if (resolveResetEpoch && currentResetEpoch !== undefined && currentResetEpoch !== scopedExpectedEpoch) {
        throw new StaleE2eEpochError();
      }
      if (!dedupeKey) return { claimed: true };
      const scopedKey = scopedExpectedEpoch
        ? `${tenantId}\0${scopedExpectedEpoch}\0${dedupeKey}`
        : `${tenantId}\0${dedupeKey}`;
      if (seenKeys.has(scopedKey)) return { claimed: false };
      seenKeys.add(scopedKey);
      if (seenKeys.size > MAX_SEEN_DEDUPE_KEYS) {
        const oldest = seenKeys.values().next().value;
        if (oldest !== undefined) seenKeys.delete(oldest);
      }
      return { claimed: true, scopedKey };
    }

    if (!dedupeKey) return { claimed: true };
    const scopedKey = currentResetEpoch
      ? `${tenantId}\0${currentResetEpoch}\0${dedupeKey}`
      : `${tenantId}\0${dedupeKey}`;
    if (seenKeys.has(scopedKey)) return { claimed: false };
    seenKeys.add(scopedKey);
    if (seenKeys.size > MAX_SEEN_DEDUPE_KEYS) {
      const oldest = seenKeys.values().next().value;
      if (oldest !== undefined) seenKeys.delete(oldest);
    }
    return { claimed: true, scopedKey };
  }

  return {
    clearDedupeForTenant(tenantId: string) {
      assertTenantId(tenantId);
      const prefix = `${tenantId}\0`;
      for (const key of [...seenKeys]) {
        if (key.startsWith(prefix)) {
          seenKeys.delete(key);
        }
      }
    },

    async notify(tenantId, event, { dedupeKey } = {}) {
      const claim = await claimDedupeKey(tenantId, dedupeKey);
      if (!claim.claimed) return;

      let text: string;
      let messages: LineMessage[];
      try {
        text = formatStaffNotification(event);
        const cardOptions: BuildApplicationReviewCardOptions =
          event.type === 'application_received' && resolveReviewUri
            ? { reviewUri: resolveReviewUri(tenantId, event.slotId, event.applicationId) }
            : { tenantId, env };
        messages = buildStaffNotificationMessages(event, cardOptions);
      } catch (error) {
        logError(JSON.stringify({
          event: 'staff_notify_format_failed',
          tenantId,
          eventType: event.type,
          ...describeError(error),
        }));
        return;
      }

      let staleError: unknown;
      let anyChannelSucceeded = false;
      let anyChannelFailed = false;
      await Promise.all(activeChannels.map(async (channel) => {
        try {
          const delivered = await channel.send({ tenantId, text, messages, dedupeKey });
          if (delivered === false) {
            anyChannelFailed = true;
          } else {
            anyChannelSucceeded = true;
          }
        } catch (error) {
          anyChannelFailed = true;
          if (isStaleE2eEpochError(error)) {
            staleError ??= error;
            return;
          }
          logError(JSON.stringify({
            event: 'staff_notify_channel_failed',
            tenantId,
            eventType: event.type,
            ...describeError(error),
          }));
        }
      }));

      if (staleError !== undefined) {
        if (claim.scopedKey !== undefined) {
          seenKeys.delete(claim.scopedKey);
        }
        throw staleError;
      }
      if (anyChannelFailed && !anyChannelSucceeded && claim.scopedKey !== undefined) {
        seenKeys.delete(claim.scopedKey);
      }
    },
  };
}
