import { createHash } from 'node:crypto';
import {
  DEFAULT_MENU_NAME,
  DEFAULT_SLOT_DURATION_MINUTES,
  isDuration,
} from '../data/types.js';
import { LineMessagingError, pushMessage } from './line-messaging.js';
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
    };

export interface StaffNotificationDelivery {
  tenantId: string;
  text: string;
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

export function formatStaffNotification(event: StaffNotificationEvent): string {
  const menu = formatMenuName(event.menuName);

  switch (event.type) {
    case 'booking_confirmed':
      return [
        '【新規予約が確定しました】',
        `日時：${formatStaffTimeRange(event.startAt, event.durationMinutes)}`,
        `メニュー：${menu}`,
      ].join('\n');

    case 'reservation_rescheduled': {
      const before = formatStaffTimeRange(event.previousStartAt, event.previousDurationMinutes);
      const after = formatStaffTimeRange(event.startAt, event.durationMinutes);
      return [
        '【予約日時が変更されました】',
        `日時：${before} → ${after}`,
        `メニュー：${menu}`,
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
        `メニュー：${menu}`,
        waitlistLine,
      ].join('\n');
    }

    case 'refill_claimed':
      return [
        '【空き枠が埋まりました】',
        `日時：${formatStaffTimeRange(event.startAt, event.durationMinutes)}`,
        `メニュー：${menu}`,
        'キャンセル待ちからの自動再販で確定しました',
      ].join('\n');
  }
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
    async send({ tenantId, text, dedupeKey }) {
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

      await Promise.all(recipients.map(async (staffUserId) => {
        try {
          const retryKey = dedupeKey ? staffRetryKey(tenantId, dedupeKey, staffUserId) : undefined;
          await push(tenantId, staffUserId, [{ type: 'text', text }], retryKey);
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
      try {
        text = formatStaffNotification(event);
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
          await channel.send({ tenantId, text, dedupeKey });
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
