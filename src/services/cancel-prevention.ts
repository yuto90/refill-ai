import { createHash, randomUUID } from 'node:crypto';
import { type FirestoreAdapter } from '../data/firestore-adapter.js';
import { formatRefillTime } from './waitlist-refill.js';
import {
  effectiveSlotDuration,
  hasRefillLeadTime,
  isDuration,
  isScheduleDocumentId,
  refillTargetDate,
  type ActiveReservation,
  type ScheduleRepository,
  type ScheduledSlot,
  type WebhookEventData,
} from '../data/types.js';
import { isActionableCancelIntent, type IntentClassificationResult, type IntentClassifier } from './intent-classifier.js';
import { replyMessage, type LineMessage } from './line-messaging.js';
import { isStaffUser } from './staff-auth.js';
import type { StaffNotifier } from './staff-notifier.js';

interface CancelIntent {
  tenantId: string;
  userId: string;
  replyToken: string;
}

interface Options {
  getSchedule: () => ScheduleRepository & Partial<Pick<
    FirestoreAdapter,
    'getReservation' | 'claimRefillSlot' | 'getSlot' | 'getMenu' | 'listMatchingWaitlists'
  >>;
  retryCancelledEnqueue?: boolean;
  replyMessage: typeof replyMessage;
  now?: () => Date;
  onReservationCancelled?: (event: {
    tenantId: string;
    userId: string;
    reservationId: string;
    slotId: string;
  }) => Promise<void> | void;
  staffNotifier?: StaffNotifier;
  intentClassifier?: IntentClassifier;
  env?: NodeJS.ProcessEnv;
}

const noReservation = '現在変更できる予約が見つかりませんでした';
const slotTaken = '申し訳ありません。選択した枠は埋まってしまいました。';
const slotTooShort = '選択した枠は施術に必要な時間が足りません。';
const formatDate = new Intl.DateTimeFormat('ja-JP', {
  dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Tokyo',
});

function slotTime(slot: ScheduledSlot) {
  return formatDate.format(slot.startAt);
}

function postbackButton(label: string, parameters: Record<string, string>) {
  return {
    type: 'button',
    action: { type: 'postback', label, data: new URLSearchParams(parameters).toString() },
  };
}

function proposal(reservationId: string, slots: ScheduledSlot[]): LineMessage {
  return {
    type: 'flex',
    altText: '予約日時の変更・キャンセル',
    contents: {
      type: 'bubble',
      body: {
        type: 'box',
        layout: 'vertical',
        spacing: 'sm',
        contents: [
          {
            type: 'text',
            text: slots.length ? '変更できる日時をお選びください。' : '現在ご案内できる空き枠はありません。',
            wrap: true,
          },
          ...slots.map((slot) => postbackButton(
            [...(slot.label || slotTime(slot))].slice(0, 20).join(''),
            { action: 'reschedule', reservationId, slotId: slot.id },
          )),
          postbackButton('このままキャンセルする', { action: 'confirm_cancel', reservationId }),
        ],
      },
    },
  };
}

export function createCancelPrevention({
  getSchedule,
  replyMessage: reply,
  now = () => new Date(),
  onReservationCancelled,
  retryCancelledEnqueue = false,
  staffNotifier,
  intentClassifier,
  env = process.env,
}: Options) {
  const text = (message: string): LineMessage => ({ type: 'text', text: message });

  async function notifySafely(tenantId: string, flow: string, work: () => Promise<void>) {
    try {
      await work();
    } catch {
      console.error(JSON.stringify({ event: 'staff_notify_failed', tenantId, flow }));
    }
  }

  async function offer(intent: CancelIntent, reservation: ActiveReservation, notice?: string) {
    const minDurationMinutes = reservation.menu?.durationMinutes;
    const slots = reservation.menuId !== undefined && minDurationMinutes === undefined
      ? []
      : await getSchedule().listOpenSlots(intent.tenantId, {
        after: now(), limit: 3, ...(minDurationMinutes !== undefined && { minDurationMinutes }),
      });
    await reply(intent.tenantId, intent.replyToken, [
      ...(notice ? [text(notice)] : []),
      proposal(reservation.id, slots),
    ]);
  }

  async function handleCancelIntent(intent: CancelIntent): Promise<void> {
    const reservation = await getSchedule().findActiveReservationByUser(intent.tenantId, intent.userId);
    if (reservation) await offer(intent, reservation);
    else await reply(intent.tenantId, intent.replyToken, [text(noReservation)]);
  }

  async function handleEvent(event: WebhookEventData, { tenantId, eventId }: { tenantId: string; eventId?: string }): Promise<void> {
    const { userId, replyToken, postbackData } = event;
    if (!userId || !replyToken) return;
    const intent = { tenantId, userId, replyToken };

    if (event.eventType === 'message') {
      if (!intentClassifier || typeof event.text !== 'string' || !event.text.trim()) return;
      if (isStaffUser(tenantId, userId, env)) return;
      if (!intentClassifier.isEnabled()) return;
      const reservation = await getSchedule().findActiveReservationByUser(tenantId, userId);
      if (!reservation) return;
      let result: IntentClassificationResult;
      try {
        result = await intentClassifier.classify(event.text);
      } catch {
        console.error(JSON.stringify({ event: 'intent_classification_failed', reason: 'classifier_error' }));
        return;
      }
      if (!isActionableCancelIntent(result)) return;
      return handleCancelIntent(intent);
    }

    if (event.eventType !== 'postback' || !postbackData) return;
    if (postbackData === 'action=start_cancel') return handleCancelIntent(intent);

    const parameters = new URLSearchParams(postbackData);
    const action = parameters.get('action');
    if (action === 'claim_slot') {
      const slotId = parameters.get('slotId');
      const menuId = parameters.get('menuId');
      if (!isScheduleDocumentId(slotId) || !isScheduleDocumentId(menuId)) return;
      const reservationId = 'refill-' + (eventId
        ? createHash('sha256').update(eventId).digest('hex')
        : randomUUID());
      const schedule = getSchedule();
      let alreadyCommitted = false;
      if (staffNotifier && schedule.getReservation) {
        try {
          alreadyCommitted = (await schedule.getReservation(tenantId, reservationId)) !== undefined;
        } catch {
          console.error(JSON.stringify({ event: 'staff_notify_lookup_failed', tenantId, flow: 'refill_claim' }));
        }
      }
      const result = await schedule.claimRefillSlot?.(tenantId, { slotId, menuId, userId, reservationId });
      if (!result) return;
      if (result.status === 'reserved' && !alreadyCommitted && staffNotifier) {
        await notifySafely(tenantId, 'refill_claim', async () => {
          const [slot, menu] = await Promise.all([
            schedule.getSlot?.(tenantId, slotId),
            schedule.getMenu?.(tenantId, menuId),
          ]);
          await staffNotifier.notify(tenantId, {
            type: 'refill_claimed',
            startAt: result.startAt,
            durationMinutes: effectiveSlotDuration(slot) ?? menu?.durationMinutes,
            menuName: menu?.name,
          }, { dedupeKey: `refill_claim:${reservationId}` });
        });
      }
      const message = result.status === 'reserved'
        ? `${formatRefillTime(result.startAt)} に予約が確定しました。`
        : result.status === 'already_taken'
          ? '申し訳ありません、この空き枠は先着で埋まってしまいました。また空きが出た際にご案内します。'
          : 'この空き枠の受付は終了しました。';
      await reply(tenantId, replyToken, [text(message)]);
      return;
    }
    const reservationId = parameters.get('reservationId');
    if (!isScheduleDocumentId(reservationId)) return;
    const owner = { reservationId, userId };

    if (action === 'reschedule') {
      const newSlotId = parameters.get('slotId');
      if (!isScheduleDocumentId(newSlotId)) return;
      const schedule = getSchedule();
      let previousReservation: ActiveReservation | undefined;
      if (staffNotifier) {
        try {
          previousReservation = await schedule.findActiveReservationByUser(tenantId, userId, reservationId);
        } catch {
          console.error(JSON.stringify({ event: 'staff_notify_lookup_failed', tenantId, flow: 'reschedule' }));
        }
      }
      const result = await schedule.rescheduleReservation(tenantId, { ...owner, newSlotId });
      if (result.status === 'already_taken' || result.status === 'duration_too_short') {
        const reservation = await schedule.findActiveReservationByUser(tenantId, userId, reservationId);
        if (reservation?.id === reservationId) {
          return offer(intent, reservation, result.status === 'already_taken' ? slotTaken : slotTooShort);
        }
      }
      if (
        result.status === 'rescheduled' &&
        staffNotifier &&
        previousReservation &&
        previousReservation.slotId !== newSlotId
      ) {
        await notifySafely(tenantId, 'reschedule', async () => {
          const menuName = previousReservation.menu?.name ??
            (previousReservation.menuId && isScheduleDocumentId(previousReservation.menuId)
              ? (await schedule.getMenu?.(tenantId, previousReservation.menuId))?.name
              : undefined);
          await staffNotifier.notify(tenantId, {
            type: 'reservation_rescheduled',
            previousStartAt: previousReservation.slot.startAt,
            previousDurationMinutes:
              effectiveSlotDuration(previousReservation.slot) ?? previousReservation.menu?.durationMinutes,
            startAt: result.slot.startAt,
            durationMinutes: effectiveSlotDuration(result.slot) ?? previousReservation.menu?.durationMinutes,
            menuName,
          }, {
            dedupeKey: eventId
              ? `reschedule:${eventId}`
              : `reschedule:${reservationId}:${previousReservation.slotId}:${newSlotId}`,
          });
        });
      }
      await reply(tenantId, replyToken, [text(result.status === 'rescheduled'
        ? `${slotTime(result.slot)} に予約を変更しました。`
        : noReservation)]);
    } else if (action === 'confirm_cancel') {
      const schedule = getSchedule();
      const result = await schedule.cancelReservation(tenantId, owner);
      if (onReservationCancelled) {
        // A receipt retry must recover an enqueue failure after cancellation committed.
        const slotId = result.status === 'cancelled' ? result.slotId
          : result.status === 'already_cancelled' && retryCancelledEnqueue
            ? (await schedule.getReservation?.(tenantId, reservationId))?.slotId
            : undefined;
        if (slotId) await onReservationCancelled({ tenantId, ...owner, slotId });
      }
      if (result.status === 'cancelled' && staffNotifier) {
        await notifySafely(tenantId, 'cancel', async () => {
          const [slot, reservation] = await Promise.all([
            schedule.getSlot?.(tenantId, result.slotId),
            schedule.getReservation?.(tenantId, reservationId),
          ]);
          const menu = reservation?.menuId && isScheduleDocumentId(reservation.menuId)
            ? await schedule.getMenu?.(tenantId, reservation.menuId)
            : undefined;
          const slotDuration = effectiveSlotDuration(slot);
          let waitlistCount = 0;
          if (slot?.startAt && slotDuration !== undefined && schedule.listMatchingWaitlists) {
            const matching = await schedule.listMatchingWaitlists(tenantId, {
              slotId: result.slotId,
              targetDate: refillTargetDate(slot.startAt),
              slotDurationMinutes: slotDuration,
              excludeUserId: userId,
            });
            const eligibleUsers = new Set<string>();
            for (const entry of matching) {
              if (!entry.userId || !entry.menuId || eligibleUsers.has(entry.userId)) continue;
              const entryMenu = await schedule.getMenu?.(tenantId, entry.menuId);
              if (
                entryMenu !== undefined &&
                (!entryMenu.name?.trim() || !isDuration(entryMenu.durationMinutes) || entryMenu.durationMinutes > slotDuration)
              ) {
                continue;
              }
              eligibleUsers.add(entry.userId);
            }
            waitlistCount = eligibleUsers.size;
          }
          const refillStarted = Boolean(
            onReservationCancelled &&
            waitlistCount > 0 &&
            slot?.startAt &&
            slotDuration !== undefined &&
            hasRefillLeadTime(slot.startAt, now()),
          );
          await staffNotifier.notify(tenantId, {
            type: 'reservation_cancelled',
            startAt: slot?.startAt,
            durationMinutes: slotDuration ?? menu?.durationMinutes,
            menuName: menu?.name,
            waitlistCount,
            refillStarted,
          }, { dedupeKey: `cancel:${reservationId}` });
        });
      }
      await reply(tenantId, replyToken, [text(result.status === 'not_found'
        ? noReservation
        : '予約をキャンセルしました。')]);
    }
  }

  return { handleCancelIntent, handleEvent };
}
