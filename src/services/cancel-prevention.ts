import { createHash, randomUUID } from 'node:crypto';
import { type FirestoreAdapter } from '../data/firestore-adapter.js';
import { formatRefillTime } from './waitlist-refill.js';
import {
  isScheduleDocumentId,
  type ActiveReservation,
  type ScheduleRepository,
  type ScheduledSlot,
  type WebhookEventData,
} from '../data/types.js';
import { replyMessage, type LineMessage } from './line-messaging.js';

interface CancelIntent {
  tenantId: string;
  userId: string;
  replyToken: string;
}

interface Options {
  getSchedule: () => ScheduleRepository & Partial<Pick<FirestoreAdapter, 'getReservation' | 'claimRefillSlot'>>;
  retryCancelledEnqueue?: boolean;
  replyMessage: typeof replyMessage;
  now?: () => Date;
  onReservationCancelled?: (event: {
    tenantId: string;
    userId: string;
    reservationId: string;
    slotId: string;
  }) => Promise<void> | void;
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
}: Options) {
  const text = (message: string): LineMessage => ({ type: 'text', text: message });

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
    if (event.eventType !== 'postback' || !userId || !replyToken || !postbackData) return;
    const intent = { tenantId, userId, replyToken };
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
      const result = await getSchedule().claimRefillSlot?.(tenantId, { slotId, menuId, userId, reservationId });
      if (!result) return;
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
      const result = await getSchedule().rescheduleReservation(tenantId, { ...owner, newSlotId });
      if (result.status === 'already_taken' || result.status === 'duration_too_short') {
        const reservation = await getSchedule().findActiveReservationByUser(tenantId, userId, reservationId);
        if (reservation?.id === reservationId) {
          return offer(intent, reservation, result.status === 'already_taken' ? slotTaken : slotTooShort);
        }
      }
      await reply(tenantId, replyToken, [text(result.status === 'rescheduled'
        ? `${slotTime(result.slot)} に予約を変更しました。`
        : noReservation)]);
    } else if (action === 'confirm_cancel') {
      const result = await getSchedule().cancelReservation(tenantId, owner);
      if (onReservationCancelled) {
        // A receipt retry must recover an enqueue failure after cancellation committed.
        const slotId = result.status === 'cancelled' ? result.slotId
          : result.status === 'already_cancelled' && retryCancelledEnqueue
            ? (await getSchedule().getReservation?.(tenantId, reservationId))?.slotId
            : undefined;
        if (slotId) await onReservationCancelled({ tenantId, ...owner, slotId });
      }
      await reply(tenantId, replyToken, [text(result.status === 'not_found'
        ? noReservation
        : '予約をキャンセルしました。')]);
    }
  }

  return { handleCancelIntent, handleEvent };
}
