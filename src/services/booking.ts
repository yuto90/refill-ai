import { createHash } from 'node:crypto';
import { type FirestoreAdapter } from '../data/firestore-adapter.js';
import {
  DEFAULT_MENU, DEFAULT_MENU_ID, effectiveSlotDuration, isBookableMenu, isScheduleDate, isScheduleDocumentId, refillTargetDate,
  type ActiveReservation, type BookingRepository, type Menu, type WebhookEventData,
} from '../data/types.js';
import type { LineMessage, replyMessage } from './line-messaging.js';
import type { StaffNotifier } from './staff-notifier.js';
import { formatRefillTime } from './waitlist-refill.js';

const bookingActions = new Set(['start_booking', 'select_menu', 'select_date', 'confirm_booking', 'join_waitlist']);
const unavailable = '選択したメニューまたは予約枠は現在受付できません。';
const taken = '選択した枠は埋まってしまいました。';
const limit = 10;

export function isBookingEvent(event: WebhookEventData): boolean {
  return event.eventType === 'postback' &&
    bookingActions.has(new URLSearchParams(event.postbackData).get('action') ?? '');
}

function dateRange(now: Date) {
  const min = refillTargetDate(now);
  const max = new Date(Date.parse(min) + 30 * 86_400_000).toISOString().slice(0, 10);
  return { initial: min, min, max };
}

function labelText(label: string) {
  let result = label.slice(0, 20);
  if (/[\uD800-\uDBFF]$/.test(result)) result = result.slice(0, -1);
  return result;
}

function actionData(parameters: Record<string, string>) {
  const data = new URLSearchParams(parameters).toString();
  return Buffer.byteLength(data) <= 300 ? data : undefined;
}

function selectMenuAction(menuId: string) {
  return actionData({ action: 'select_menu', menuId });
}

function selectDateAction(menuId: string) {
  return actionData({ action: 'select_date', menuId });
}

function waitlistAction(menuId: string, targetDate: string) {
  return actionData({ action: 'join_waitlist', menuId, targetDate });
}

function postback(label: string, data: string) {
  return { type: 'postback', label: labelText(label), data };
}

function datePicker(label: string, data: string, range: ReturnType<typeof dateRange>) {
  return { type: 'datetimepicker', label, data, mode: 'date', ...range };
}

function selection(prompt: string, actions: (ReturnType<typeof postback> | ReturnType<typeof datePicker>)[]): LineMessage {
  return {
    type: 'flex', altText: prompt,
    contents: {
      type: 'bubble',
      body: {
        type: 'box', layout: 'vertical', spacing: 'sm',
        contents: [
          { type: 'text', text: prompt, wrap: true },
          ...actions.map((action) => ({ type: 'button', action })),
        ],
      },
    },
  };
}

function reservationNotice(reservation?: ActiveReservation) {
  const time = reservation?.slot.startAt;
  return `すでに予約が入っています。${time ? `予約日時は ${formatRefillTime(time)} です。` : ''}変更・キャンセルはメニューから操作してください。`;
}

interface Options {
  getSchedule: () => BookingRepository & Partial<Pick<FirestoreAdapter, 'getReservation'>>;
  replyMessage: typeof replyMessage;
  now?: () => Date;
  staffNotifier?: StaffNotifier;
}

export function createBooking({ getSchedule, replyMessage: reply, now = () => new Date(), staffNotifier }: Options) {
  async function handleEvent(event: WebhookEventData, { tenantId, eventId }: { tenantId: string; eventId: string }) {
    const { userId, replyToken } = event;
    if (event.eventType !== 'postback' || !userId || !replyToken) return;
    const parameters = new URLSearchParams(event.postbackData);
    const action = parameters.get('action');
    const schedule = getSchedule();
    const send = (...messages: LineMessage[]) => reply(tenantId, replyToken, messages);
    const say = (text: string) => send({ type: 'text', text });
    const currentTime = now();
    const range = dateRange(currentTime);
    const validDate = (date: unknown): date is string => isScheduleDate(date) && date >= range.min && date <= range.max;

    async function resolveBookableMenu(menuId: string): Promise<Menu | undefined> {
      if (menuId === DEFAULT_MENU_ID) {
        return (await schedule.listMenus(tenantId)).length === 0 ? DEFAULT_MENU : undefined;
      }
      const menu = await schedule.getMenu(tenantId, menuId);
      return isBookableMenu(menu) ? menu : undefined;
    }

    if (action === 'start_booking') {
      const existing = await schedule.findUpcomingReservationByUser(tenantId, userId);
      if (existing) return say(reservationNotice(existing));
      const menus = await schedule.listMenus(tenantId);
      if (menus.length === 0) {
        const defaultPickerData = selectDateAction(DEFAULT_MENU_ID);
        if (!defaultPickerData || !waitlistAction(DEFAULT_MENU_ID, range.min)) return say(unavailable);
        return send(selection(`${DEFAULT_MENU.name}のご希望の日付をお選びください。`, [
          datePicker('日付を選ぶ', defaultPickerData, range),
        ]));
      }
      const options = menus.flatMap((menu) => {
        const data = selectMenuAction(menu.id);
        return isBookableMenu(menu) && data && waitlistAction(menu.id, range.min)
          ? [postback(menu.name?.trim() || 'メニュー', data)]
          : [];
      }).slice(0, limit);
      return options.length ? send(selection('ご希望のメニューをお選びください。', options))
        : say('現在受付中のメニューはありません。');
    }

    const menuId = parameters.get('menuId');
    if (!isScheduleDocumentId(menuId)) return say(unavailable);
    const pickerData = selectDateAction(menuId);
    if (!pickerData || !waitlistAction(menuId, range.min)) return say(unavailable);

    async function offerSlots(menuId: string, menu: Menu, targetDate: string, notice = '') {
      const slots = await schedule.listOpenSlots(tenantId, {
        targetDate, after: now(), minDurationMinutes: menu.durationMinutes, limit: Infinity,
      });
      const actions = slots.flatMap((slot) => {
        const data = actionData({ action: 'confirm_booking', slotId: slot.id, menuId });
        return data ? [postback(formatRefillTime(slot.startAt), data)] : [];
      }).slice(0, limit);
      const available = actions.length > 0;
      const waitData = waitlistAction(menuId, targetDate);
      if (!waitData || !pickerData) return say(unavailable);
      const menuPrefix = menuId === DEFAULT_MENU_ID ? `「${DEFAULT_MENU.name}」` : '';
      return send(selection(notice + (available
        ? `${targetDate} の${menuPrefix ? `${menuPrefix}の` : ''}空き時間をお選びください。`
        : `${targetDate} ${menuPrefix ? `の${menuPrefix}` : ''}は満席です。`), [
        ...actions,
        postback(available ? '希望の時間がなければキャンセル待ち' : 'この日のキャンセル待ちに登録する', waitData),
        ...(!available ? [datePicker('別の日付を選ぶ', pickerData, range)] : []),
      ]));
    }

    if (action === 'confirm_booking') {
      const slotId = parameters.get('slotId');
      if (!isScheduleDocumentId(slotId)) return say(unavailable);
      const reservationId = 'booking-' + createHash('sha256').update(eventId).digest('hex');
      let alreadyCommitted = false;
      if (staffNotifier && schedule.getReservation) {
        try {
          alreadyCommitted = (await schedule.getReservation(tenantId, reservationId)) !== undefined;
        } catch {
          console.error(JSON.stringify({ event: 'staff_notify_lookup_failed', tenantId, flow: 'booking' }));
        }
      }
      const result = await schedule.bookOpenSlot(tenantId, { reservationId, userId, slotId, menuId });
      if (result.status === 'already_has_reservation') {
        return say(reservationNotice(await schedule.findUpcomingReservationByUser(tenantId, userId)));
      }
      if (result.status === 'duration_too_short') return say('選択した枠は施術に必要な時間が足りません。');
      if (result.status === 'not_found') return say(unavailable);
      if (result.status === 'reserved') {
        const menu = await schedule.getMenu(tenantId, menuId);
        if (!alreadyCommitted && staffNotifier) {
          try {
            const slot = await schedule.getSlot(tenantId, slotId);
            await staffNotifier.notify(tenantId, {
              type: 'booking_confirmed',
              startAt: result.startAt,
              durationMinutes: effectiveSlotDuration(slot) ?? menu?.durationMinutes,
              menuName: menu?.name,
            }, { dedupeKey: `booking:${reservationId}` });
          } catch {
            console.error(JSON.stringify({ event: 'staff_notify_failed', tenantId, flow: 'booking' }));
          }
        }
        return say(`${formatRefillTime(result.startAt)} に「${menu?.name ?? 'ご希望のメニュー'}」の予約が確定しました。`);
      }
      const menu = await resolveBookableMenu(menuId);
      const slot = await schedule.getSlot(tenantId, slotId);
      const date = slot?.startAt && refillTargetDate(slot.startAt);
      return menu && validDate(date) ? offerSlots(menuId, menu, date, taken) : say(taken);
    }

    if (action === 'join_waitlist') {
      const targetDate = parameters.get('targetDate');
      if (!validDate(targetDate)) return say('受付期間内の日付をお選びください。');
      const waitlistId = 'waitlist-' + createHash('sha256').update(eventId).digest('hex');
      const { status } = await schedule.registerWaitlist(tenantId, { waitlistId, targetDate, userId, menuId });
      if (status === 'registered') {
        return say(menuId === DEFAULT_MENU_ID
          ? `「${DEFAULT_MENU.name}」のキャンセル待ちに登録しました。空きが出たらLINEでお知らせします。`
          : 'キャンセル待ちに登録しました。空きが出たらLINEでお知らせします。');
      }
      if (status === 'already_waiting') return say('この日のキャンセル待ちにはすでに登録されています。');
      return say(status === 'invalid_date' ? '受付期間内の日付をお選びください。' : unavailable);
    }

    const menu = await resolveBookableMenu(menuId);
    if (!menu) return say(unavailable);
    if (action === 'select_menu') {
      const prompt = menuId === DEFAULT_MENU_ID
        ? `${DEFAULT_MENU.name}のご希望の日付をお選びください。`
        : 'ご希望の日付をお選びください。';
      return send(selection(prompt, [datePicker('日付を選ぶ', pickerData, range)]));
    }
    if (action === 'select_date') {
      if (!validDate(event.postbackDate)) return say('受付期間内の日付をお選びください。');
      return offerSlots(menuId, menu, event.postbackDate);
    }
  }

  return { handleEvent };
}
