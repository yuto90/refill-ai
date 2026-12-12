import { createHash } from 'node:crypto';
import {
  DEFAULT_MENU_NAME,
  DEFAULT_SLOT_DURATION_MINUTES,
  isDuration,
  type CustomerVisitType,
} from '../data/types.js';
import { LineMessagingError, pushMessage, type LineMessage } from './line-messaging.js';
import { getStaffUserIds } from './staff-auth.js';

export const MAX_STAFF_RECIPIENTS = 5;
const MAX_SEEN_DEDUPE_KEYS = 10_000;

export type StaffNotificationEvent =
  | {
      type: 'booking_confirmed';
      startAt: Date;
      durationMinutes?: number;
      menuName?: string;
    }
  | {
      type: 'reservation_rescheduled';
      previousStartAt?: Date;
      previousDurationMinutes?: number;
      startAt: Date;
      durationMinutes?: number;
      menuName?: string;
    }
  | {
      type: 'reservation_cancelled';
      startAt?: Date;
      durationMinutes?: number;
      menuName?: string;
      waitlistCount: number;
      refillStarted: boolean;
    }
  | {
      type: 'refill_claimed';
      startAt: Date;
      durationMinutes?: number;
      menuName?: string;
    }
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
  send(delivery: StaffNotificationDelivery): Promise<void>;
}

export interface StaffNotifier {
  notify(
    tenantId: string,
    event: StaffNotificationEvent,
    options?: { dedupeKey?: string },
  ): Promise<void>;
}

export interface LineStaffNotificationChannelOptions {
  pushMessage?: typeof pushMessage;
  env?: NodeJS.ProcessEnv;
  maxRecipients?: number;
  logError?: (message: string) => void;
}

export interface StaffNotifierOptions extends LineStaffNotificationChannelOptions {
  channels?: readonly StaffNotificationChannel[];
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

function formatMenuName(menuName?: string): string {
  const normalized = menuName?.replace(/[\r\n]+/g, ' ').trim();
  return normalized && normalized.length > 0 ? normalized : DEFAULT_MENU_NAME;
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

function postbackDataOrThrow(parameters: Record<string, string>): string {
  const data = new URLSearchParams(parameters).toString();
  if (Buffer.byteLength(data, 'utf8') > 300) {
    throw new RangeError('LINE postback data exceeds 300 bytes');
  }
  return data;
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

export function buildApplicationReviewCard(event: ApplicationReceivedStaffEvent): LineMessage {
  const effectiveMinutes = isDuration(event.durationMinutes)
    ? event.durationMinutes
    : DEFAULT_SLOT_DURATION_MINUTES;
  const timeRange = formatStaffTimeRange(event.startAt, effectiveMinutes);
  const customerName = sanitizeInlineText(event.customerName, 'お名前未設定');
  const serviceLine = resolveRequestedServiceLine(event);
  const visitTypeLabel = formatVisitTypeLabel(event.visitType);
  const approveData = postbackDataOrThrow({
    action: 'approve_application',
    slotId: event.slotId,
    applicationId: event.applicationId,
  });
  const rejectData = postbackDataOrThrow({
    action: 'reject_application',
    slotId: event.slotId,
    applicationId: event.applicationId,
  });

  const bodyContents: Record<string, unknown>[] = [
    { type: 'text', text: 'キャンセル枠への応募が届きました', weight: 'bold', size: 'md', wrap: true },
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
        layout: 'horizontal',
        spacing: 'sm',
        contents: [
          {
            type: 'button',
            style: 'primary',
            action: {
              type: 'postback',
              label: 'OK（確定）',
              data: approveData,
            },
          },
          {
            type: 'button',
            style: 'secondary',
            action: {
              type: 'postback',
              label: '見送り',
              data: rejectData,
            },
          },
        ],
      },
    },
  };
}

export function formatStaffNotification(event: StaffNotificationEvent): string {
  switch (event.type) {
    case 'booking_confirmed':
      return [
        '【新規予約が確定しました】',
        `日時：${formatStaffTimeRange(event.startAt, event.durationMinutes)}`,
        `メニュー：${formatMenuName(event.menuName)}`,
      ].join('\n');

    case 'reservation_rescheduled': {
      const before = formatStaffTimeRange(event.previousStartAt, event.previousDurationMinutes);
      const after = formatStaffTimeRange(event.startAt, event.durationMinutes);
      return [
        '【予約日時が変更されました】',
        `日時：${before} → ${after}`,
        `メニュー：${formatMenuName(event.menuName)}`,
      ].join('\n');
    }

    case 'reservation_cancelled': {
      const count = Number.isInteger(event.waitlistCount) && event.waitlistCount > 0
        ? event.waitlistCount
        : 0;
      const waitlistLine = count === 0
        ? 'キャンセル待ちなし（空き枠再販の案内なし）'
        : event.refillStarted
          ? `キャンセル待ち：${count}名（空き枠再販の案内を開始しました）`
          : `キャンセル待ち：${count}名（空き枠再販の案内は行っていません）`;
      return [
        '【予約がキャンセルされました】',
        `日時：${formatStaffTimeRange(event.startAt, event.durationMinutes)}`,
        `メニュー：${formatMenuName(event.menuName)}`,
        waitlistLine,
      ].join('\n');
    }

    case 'refill_claimed':
      return [
        '【空き枠が埋まりました】',
        `日時：${formatStaffTimeRange(event.startAt, event.durationMinutes)}`,
        `メニュー：${formatMenuName(event.menuName)}`,
        'キャンセル待ちからの自動再販で確定しました',
      ].join('\n');

    case 'application_received': {
      const effectiveMinutes = isDuration(event.durationMinutes)
        ? event.durationMinutes
        : DEFAULT_SLOT_DURATION_MINUTES;
      return [
        '【キャンセル枠への応募が届きました】',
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

export function buildStaffNotificationMessages(event: StaffNotificationEvent): LineMessage[] {
  if (event.type === 'application_received') {
    return [buildApplicationReviewCard(event)];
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
        return;
      }
      if (recipients.length === 0) return;

      const payload: readonly LineMessage[] = messages && messages.length > 0
        ? messages
        : [{ type: 'text', text }];

      await Promise.all(recipients.map(async (staffUserId) => {
        try {
          const retryKey = dedupeKey ? staffRetryKey(tenantId, dedupeKey, staffUserId) : undefined;
          await push(tenantId, staffUserId, payload, retryKey);
        } catch (error) {
          logError(JSON.stringify({
            event: 'staff_notify_push_failed',
            tenantId,
            ...describeError(error),
          }));
        }
      }));
    },
  };
}

export function createStaffNotifier({
  channels,
  pushMessage: push = pushMessage,
  env = process.env,
  maxRecipients = MAX_STAFF_RECIPIENTS,
  logError = console.error,
}: StaffNotifierOptions = {}): StaffNotifier {
  const activeChannels = channels ?? [
    createLineStaffNotificationChannel({ pushMessage: push, env, maxRecipients, logError }),
  ];
  const seenKeys = new Set<string>();

  function claimDedupeKey(tenantId: string, dedupeKey: string | undefined): boolean {
    if (!dedupeKey) return true;
    const scopedKey = `${tenantId}\0${dedupeKey}`;
    if (seenKeys.has(scopedKey)) return false;
    seenKeys.add(scopedKey);
    if (seenKeys.size > MAX_SEEN_DEDUPE_KEYS) {
      const oldest = seenKeys.values().next().value;
      if (oldest !== undefined) seenKeys.delete(oldest);
    }
    return true;
  }

  return {
    async notify(tenantId, event, { dedupeKey } = {}) {
      if (!claimDedupeKey(tenantId, dedupeKey)) return;

      let text: string;
      let messages: LineMessage[];
      try {
        text = formatStaffNotification(event);
        messages = buildStaffNotificationMessages(event);
      } catch (error) {
        logError(JSON.stringify({
          event: 'staff_notify_format_failed',
          tenantId,
          eventType: event.type,
          ...describeError(error),
        }));
        return;
      }

      await Promise.all(activeChannels.map(async (channel) => {
        try {
          await channel.send({ tenantId, text, messages, dedupeKey });
        } catch (error) {
          logError(JSON.stringify({
            event: 'staff_notify_channel_failed',
            tenantId,
            eventType: event.type,
            ...describeError(error),
          }));
        }
      }));
    },
  };
}
