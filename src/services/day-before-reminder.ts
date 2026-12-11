import { createHash } from 'node:crypto';
import {
  DEFAULT_MENU_NAME,
  isScheduleDate,
  refillTargetDate,
  type DayBeforeReminderRepository,
} from '../data/types.js';
import { LineMessagingError, pushMessage } from './line-messaging.js';
import { formatStaffTimeRange } from './staff-notifier.js';

const DAY_MS = 24 * 60 * 60 * 1000;

export interface DayBeforeReminderSummary {
  targetDate: string;
  targetCount: number;
  sentCount: number;
  skippedCount: number;
  failedCount: number;
}

export interface DayBeforeReminderServiceOptions {
  getStore: () => DayBeforeReminderRepository;
  push?: typeof pushMessage;
  now?: () => Date;
  leaseMs?: number;
  logInfo?: (message: string) => void;
  logError?: (message: string) => void;
}

export function getJstTomorrowDate(now: Date): string {
  return refillTargetDate(new Date(now.getTime() + DAY_MS));
}

function formatMenuName(menuName?: string): string {
  const normalized = menuName?.replace(/[\r\n]+/g, ' ').trim();
  return normalized && normalized.length > 0 ? normalized : DEFAULT_MENU_NAME;
}

export function formatDayBeforeReminderMessage({
  startAt,
  durationMinutes,
  menuName,
}: {
  startAt: Date;
  durationMinutes?: number;
  menuName?: string;
}): string {
  return [
    '【明日のご予約のお知らせ】',
    `日時：${formatStaffTimeRange(startAt, durationMinutes)}`,
    `メニュー：${formatMenuName(menuName)}`,
    '変更・キャンセルはメニューの「予約キャンセル」からどうぞ',
  ].join('\n');
}

function reminderRetryKey(tenantId: string, reservationId: string, slotId: string, startAt: Date): string {
  const bytes = createHash('sha256')
    .update(JSON.stringify(['day-before-reminder', tenantId, reservationId, slotId, startAt.toISOString()]))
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

export function createDayBeforeReminderService({
  getStore,
  push = pushMessage,
  now = () => new Date(),
  leaseMs,
  logInfo = console.log,
  logError = console.error,
}: DayBeforeReminderServiceOptions) {
  async function run({ targetDate }: { targetDate?: string } = {}): Promise<DayBeforeReminderSummary> {
    if (targetDate !== undefined && !isScheduleDate(targetDate)) {
      throw new TypeError('Invalid targetDate');
    }
    const resolvedDate = targetDate ?? getJstTomorrowDate(now());
    const store = getStore();
    const tenantIds = await store.listTenantIds();

    let targetCount = 0;
    let sentCount = 0;
    let skippedCount = 0;
    let failedCount = 0;

    for (const tenantId of tenantIds) {
      const targets = await store.listDayBeforeReminderTargets(tenantId, resolvedDate);
      for (const target of targets) {
        targetCount++;
        const acquisition = await store.acquireDayBeforeReminder(tenantId, target.reservationId, {
          expectedStartAt: target.startAt,
          ...(leaseMs !== undefined && { leaseMs }),
        });
        if (acquisition.status !== 'acquired') {
          skippedCount++;
          continue;
        }

        const text = formatDayBeforeReminderMessage({
          startAt: acquisition.startAt,
          durationMinutes: acquisition.durationMinutes,
          menuName: acquisition.menuName,
        });
        const retryKey = reminderRetryKey(tenantId, target.reservationId, acquisition.slotId, acquisition.startAt);

        try {
          await push(tenantId, acquisition.userId, [{ type: 'text', text }], retryKey);
        } catch (error) {
          logError(JSON.stringify({
            event: 'day_before_reminder_push_failed',
            tenantId,
            targetDate: resolvedDate,
            ...describeError(error),
          }));
          try {
            await store.releaseDayBeforeReminder(tenantId, target.reservationId, {
              leaseToken: acquisition.leaseToken,
            });
          } catch (releaseError) {
            logError(JSON.stringify({
              event: 'day_before_reminder_release_failed',
              tenantId,
              targetDate: resolvedDate,
              ...describeError(releaseError),
            }));
          }
          failedCount++;
          continue;
        }

        try {
          await store.completeDayBeforeReminder(tenantId, target.reservationId, {
            leaseToken: acquisition.leaseToken,
            sentForStartAt: acquisition.startAt,
          });
        } catch (completeError) {
          logError(JSON.stringify({
            event: 'day_before_reminder_complete_failed',
            tenantId,
            targetDate: resolvedDate,
            ...describeError(completeError),
          }));
        }
        sentCount++;
      }
    }

    const summary: DayBeforeReminderSummary = {
      targetDate: resolvedDate,
      targetCount,
      sentCount,
      skippedCount,
      failedCount,
    };
    logInfo(JSON.stringify({ event: 'day_before_reminder_complete', ...summary }));
    return summary;
  }

  return { run };
}
