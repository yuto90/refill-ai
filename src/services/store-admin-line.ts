import { createHash } from 'node:crypto';
import {
  DEFAULT_MENU_NAME,
  DEFAULT_SLOT_DURATION_MINUTES,
  effectiveSlotDuration,
  isScheduleDate,
  isScheduleDocumentId,
  refillTargetDate,
  type AdminRepository,
  type BookingRepository,
  type DailyScheduleSummary,
  type ScheduledSlot,
  type StoredMenu,
  type WebhookEventData,
} from '../data/types.js';
import type { LineMessage, replyMessage } from './line-messaging.js';
import { isStaffUser } from './staff-auth.js';
import { createStoreAdmin, StoreAdminError } from './store-admin.js';

const MAX_DISPLAY_SLOTS = 24;
const SLOTS_PER_BUBBLE = 12;
const MAX_DISPLAY_MENUS = 20;
const MENUS_PER_BUBBLE = 10;
const MAX_SUMMARY_RESERVATIONS = 50;

const SLOT_FORMAT_GUIDE = [
  '【空き枠の登録方法】',
  '以下の1行形式で送信してください（所要分を省略すると30分枠になります）。',
  '',
  '・一括登録：枠追加 YYYY-MM-DD HH:MM-HH:MM [所要分]',
  '・単発登録：枠追加 YYYY-MM-DD HH:MM [所要分]',
  '',
  '入力例：',
  '枠追加 2026-05-01 10:00-13:00',
  '枠追加 2026-05-01 10:00-13:00 60',
  '枠追加 2026-05-01 14:30 45',
].join('\n');

const MENU_FORMAT_EXAMPLE = [
  '入力形式：メニュー追加 <メニュー名> <所要分>',
  '例：メニュー追加 カット 45',
].join('\n');

const jstTimeFormat = new Intl.DateTimeFormat('ja-JP', {
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
  timeZone: 'Asia/Tokyo',
});

function formatJstTime(startAt: Date): string {
  return jstTimeFormat.format(startAt);
}

function shiftScheduleDate(date: string, days: number): string {
  return new Date(Date.parse(date) + days * 86_400_000).toISOString().slice(0, 10);
}

function adminDateRange(now: Date) {
  const initial = refillTargetDate(now);
  return {
    initial,
    min: shiftScheduleDate(initial, -30),
    max: shiftScheduleDate(initial, 365),
  };
}

function truncateText(text: string, maxChars: number): string {
  let result = text.slice(0, maxChars);
  if (/[\uD800-\uDBFF]$/.test(result)) result = result.slice(0, -1);
  return result;
}

function actionData(parameters: Record<string, string>): string | undefined {
  const data = new URLSearchParams(parameters).toString();
  return Buffer.byteLength(data) <= 300 ? data : undefined;
}

function postbackAction(label: string, data: string) {
  return { type: 'postback', label: truncateText(label, 20), data };
}

function datePickerAction(label: string, data: string, range: ReturnType<typeof adminDateRange>) {
  return { type: 'datetimepicker', label: truncateText(label, 20), data, mode: 'date', ...range };
}

function parseBooleanFlag(value: string | null): boolean | undefined {
  if (value === '1' || value === 'true') return true;
  if (value === '0' || value === 'false') return false;
  return undefined;
}

function chunkItems<T>(items: readonly T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}

export function isStoreAdminEvent(event: WebhookEventData): boolean {
  if (event.eventType === 'message' && typeof event.text === 'string') {
    const trimmed = event.text.trim();
    return trimmed === '管理' ||
      /^枠追加(?=$|[\s\u3000])/.test(trimmed) ||
      /^メニュー追加(?=$|[\s\u3000])/.test(trimmed);
  }
  if (event.eventType === 'postback' && typeof event.postbackData === 'string') {
    const action = new URLSearchParams(event.postbackData).get('action') ?? '';
    return action.startsWith('admin_');
  }
  return false;
}

function adminMenuCard(range: ReturnType<typeof adminDateRange>): LineMessage {
  return {
    type: 'flex',
    altText: '店舗管理メニュー',
    contents: {
      type: 'bubble',
      body: {
        type: 'box',
        layout: 'vertical',
        spacing: 'sm',
        contents: [
          { type: 'text', text: '店舗管理メニュー', weight: 'bold', size: 'md', wrap: true },
          { type: 'text', text: '操作を選択してください。', size: 'sm', wrap: true },
          { type: 'button', style: 'primary', action: datePickerAction('予約・待機を確認', 'action=admin_daily_summary', range) },
          { type: 'button', style: 'secondary', action: datePickerAction('空き枠を停止・再開', 'action=admin_list_slots', range) },
          { type: 'button', style: 'secondary', action: postbackAction('空き枠を登録', 'action=admin_slot_help') },
          { type: 'button', style: 'secondary', action: postbackAction('メニュー管理', 'action=admin_list_menus') },
        ],
      },
    },
  };
}

function dailySummaryCard(summary: DailyScheduleSummary, range: ReturnType<typeof adminDateRange>): LineMessage {
  const openCount = summary.slots.filter((slot) => slot.status === 'open').length;
  const blockedCount = summary.slots.filter((slot) => slot.status === 'blocked').length;
  const displayedReservations = summary.reservations.slice(0, MAX_SUMMARY_RESERVATIONS);
  const reservationLines = displayedReservations.length === 0
    ? '確定予約はありません。'
    : [
        ...displayedReservations.map((reservation) =>
          `・${formatJstTime(reservation.startAt)} ${reservation.menuName}`),
        ...(summary.reservations.length > MAX_SUMMARY_RESERVATIONS
          ? [`…他 ${summary.reservations.length - MAX_SUMMARY_RESERVATIONS} 件`]
          : []),
      ].join('\n');

  const summaryText = [
    `確定予約：${summary.reservations.length}件`,
    `キャンセル待ち：${summary.waitingCount}件`,
    `空き枠：${openCount}件 / 停止枠：${blockedCount}件`,
  ].join('\n');

  const listSlotsData = actionData({ action: 'admin_list_slots', date: summary.targetDate });
  const altText = truncateText(
    `${summary.targetDate} 予約${summary.reservations.length}件・待機${summary.waitingCount}件・空き${openCount}件・停止${blockedCount}件`,
    400,
  );

  return {
    type: 'flex',
    altText,
    contents: {
      type: 'bubble',
      body: {
        type: 'box',
        layout: 'vertical',
        spacing: 'sm',
        contents: [
          { type: 'text', text: `${summary.targetDate} の予約・待機状況`, weight: 'bold', size: 'md', wrap: true },
          { type: 'text', text: summaryText, size: 'sm', wrap: true },
          { type: 'separator' },
          { type: 'text', text: '【確定予約一覧】', weight: 'bold', size: 'sm', wrap: true },
          { type: 'text', text: reservationLines, size: 'sm', wrap: true },
          ...(listSlotsData
            ? [{ type: 'button', style: 'secondary', height: 'sm', action: postbackAction('この日の枠を停止・再開', listSlotsData) }]
            : []),
          { type: 'button', style: 'secondary', height: 'sm', action: datePickerAction('別の日を確認', 'action=admin_daily_summary', range) },
        ],
      },
    },
  };
}

function slotRow(targetDate: string, slot: ScheduledSlot) {
  const time = formatJstTime(slot.startAt);
  const duration = effectiveSlotDuration(slot) ?? DEFAULT_SLOT_DURATION_MINUTES;
  const statusLabel = slot.status === 'open' ? '空き' : slot.status === 'blocked' ? '停止中' : '予約済';
  const rowText = { type: 'text', text: `${time} (${duration}分) ${statusLabel}`, size: 'sm', flex: 1, wrap: true };

  if (slot.status === 'reserved') {
    return {
      type: 'box',
      layout: 'horizontal',
      spacing: 'sm',
      alignItems: 'center',
      contents: [rowText],
    };
  }

  const nextBlocked = slot.status === 'open' ? '1' : '0';
  const data = actionData({ action: 'admin_toggle_slot', slotId: slot.id, blocked: nextBlocked, date: targetDate });
  return {
    type: 'box',
    layout: 'horizontal',
    spacing: 'sm',
    alignItems: 'center',
    contents: [
      rowText,
      ...(data
        ? [{
            type: 'button',
            style: 'secondary',
            height: 'sm',
            flex: 0,
            action: postbackAction(slot.status === 'open' ? '停止する' : '再開する', data),
          }]
        : []),
    ],
  };
}

function slotListCard(targetDate: string, slots: readonly ScheduledSlot[]): LineMessage {
  const displayed = slots.slice(0, MAX_DISPLAY_SLOTS);
  const chunks = chunkItems(displayed, SLOTS_PER_BUBBLE);
  const bubbles = chunks.map((chunk, index) => {
    const title = chunks.length > 1
      ? `${targetDate} の枠一覧 (${index + 1}/${chunks.length})`
      : `${targetDate} の枠一覧`;
    return {
      type: 'bubble',
      body: {
        type: 'box',
        layout: 'vertical',
        spacing: 'sm',
        contents: [
          { type: 'text', text: title, weight: 'bold', size: 'md', wrap: true },
          ...(slots.length > MAX_DISPLAY_SLOTS
            ? [{ type: 'text', text: `全${slots.length}件中 先頭${MAX_DISPLAY_SLOTS}件を表示`, size: 'xs', wrap: true }]
            : []),
          ...chunk.map((slot) => slotRow(targetDate, slot)),
        ],
      },
    };
  });

  return {
    type: 'flex',
    altText: truncateText(`${targetDate} の枠一覧（${slots.length}件）`, 400),
    contents: bubbles.length === 1 ? bubbles[0]! : { type: 'carousel', contents: bubbles },
  };
}

function slotToggleResultCard(
  message: string,
  targetDate: string | undefined,
  range: ReturnType<typeof adminDateRange>,
): LineMessage {
  const relistData = targetDate ? actionData({ action: 'admin_list_slots', date: targetDate }) : undefined;
  return {
    type: 'flex',
    altText: truncateText(message, 400),
    contents: {
      type: 'bubble',
      body: {
        type: 'box',
        layout: 'vertical',
        spacing: 'sm',
        contents: [
          { type: 'text', text: message, wrap: true },
          {
            type: 'button',
            style: 'secondary',
            height: 'sm',
            action: relistData
              ? postbackAction('枠一覧を再表示', relistData)
              : datePickerAction('日付を選んで枠一覧を見る', 'action=admin_list_slots', range),
          },
        ],
      },
    },
  };
}

function menuRow(menu: StoredMenu) {
  const isActive = menu.active !== false;
  const name = menu.name?.trim() || 'メニュー';
  const statusLabel = isActive ? '受付中' : '休止中';
  const data = actionData({ action: 'admin_toggle_menu', menuId: menu.id, active: isActive ? '0' : '1' });
  return {
    type: 'box',
    layout: 'horizontal',
    spacing: 'sm',
    alignItems: 'center',
    contents: [
      { type: 'text', text: `${name} (${menu.durationMinutes}分) ${statusLabel}`, size: 'sm', flex: 1, wrap: true },
      ...(data
        ? [{
            type: 'button',
            style: 'secondary',
            height: 'sm',
            flex: 0,
            action: postbackAction(isActive ? '休止にする' : '受付中にする', data),
          }]
        : []),
    ],
  };
}

function menuListCard(menus: readonly StoredMenu[]): LineMessage {
  const displayed = menus.slice(0, MAX_DISPLAY_MENUS);
  const chunks = chunkItems(displayed, MENUS_PER_BUBBLE);
  const bubbles = chunks.map((chunk, index) => {
    const title = chunks.length > 1
      ? `メニュー管理 (${index + 1}/${chunks.length})`
      : 'メニュー管理';
    return {
      type: 'bubble',
      body: {
        type: 'box',
        layout: 'vertical',
        spacing: 'sm',
        contents: [
          { type: 'text', text: title, weight: 'bold', size: 'md', wrap: true },
          ...(menus.length > MAX_DISPLAY_MENUS
            ? [{ type: 'text', text: `全${menus.length}件中 先頭${MAX_DISPLAY_MENUS}件を表示`, size: 'xs', wrap: true }]
            : []),
          ...chunk.map((menu) => menuRow(menu)),
          { type: 'separator' },
          { type: 'text', text: MENU_FORMAT_EXAMPLE, size: 'xs', wrap: true },
        ],
      },
    };
  });

  return {
    type: 'flex',
    altText: truncateText(`メニュー一覧（${menus.length}件）`, 400),
    contents: bubbles.length === 1 ? bubbles[0]! : { type: 'carousel', contents: bubbles },
  };
}

function menuToggleResultCard(message: string): LineMessage {
  return {
    type: 'flex',
    altText: truncateText(message, 400),
    contents: {
      type: 'bubble',
      body: {
        type: 'box',
        layout: 'vertical',
        spacing: 'sm',
        contents: [
          { type: 'text', text: message, wrap: true },
          { type: 'button', style: 'secondary', height: 'sm', action: postbackAction('メニュー一覧を見る', 'action=admin_list_menus') },
        ],
      },
    },
  };
}

export type StoreAdminLineRepository = AdminRepository & Pick<BookingRepository, 'listMenus' | 'getSlot'>;

export interface StoreAdminLineOptions {
  getStore: () => StoreAdminLineRepository;
  replyMessage: typeof replyMessage;
  now?: () => Date;
  env?: NodeJS.ProcessEnv;
}

export function createStoreAdminLine({
  getStore,
  replyMessage: reply,
  now = () => new Date(),
  env = process.env,
}: StoreAdminLineOptions) {
  const admin = createStoreAdmin({ getAdmin: getStore });

  async function handleEvent(
    event: WebhookEventData,
    { tenantId, eventId }: { tenantId: string; eventId: string },
  ): Promise<void> {
    const { userId, replyToken } = event;
    if (!userId || !replyToken || !isStaffUser(tenantId, userId, env)) return;

    const send = (...messages: LineMessage[]) => reply(tenantId, replyToken, messages);
    const say = (text: string) => send({ type: 'text', text });
    const range = adminDateRange(now());

    if (event.eventType === 'message' && typeof event.text === 'string') {
      const trimmed = event.text.trim();
      if (trimmed === '管理') {
        await send(adminMenuCard(range));
        return;
      }

      if (/^枠追加(?=$|[\s\u3000])/.test(trimmed)) {
        const tokens = trimmed.split(/[\s\u3000]+/);
        if (tokens.length !== 3 && tokens.length !== 4) {
          await say(`入力形式が正しくありません。\n\n${SLOT_FORMAT_GUIDE}`);
          return;
        }
        const date = tokens[1]!;
        const time = tokens[2]!;
        let durationMinutes: number | undefined;
        if (tokens.length === 4) {
          if (!/^\d+$/.test(tokens[3]!)) {
            await say(`所要分は 15〜480 の整数で指定してください。\n\n${SLOT_FORMAT_GUIDE}`);
            return;
          }
          durationMinutes = Number(tokens[3]!);
        }
        const effectiveDuration = durationMinutes ?? DEFAULT_SLOT_DURATION_MINUTES;
        try {
          const { createdCount, skippedCount } = await admin.registerSlots(tenantId, {
            date,
            time,
            ...(durationMinutes !== undefined && { durationMinutes }),
          });
          if (createdCount === 0 && skippedCount === 0) {
            await say(`指定された時間帯に ${effectiveDuration} 分枠を収められませんでした。\n\n${SLOT_FORMAT_GUIDE}`);
            return;
          }
          await say(
            `${date} ${time}（${effectiveDuration}分枠）の登録が完了しました。\n追加：${createdCount}件 / スキップ：${skippedCount}件`,
          );
        } catch (error) {
          if (error instanceof StoreAdminError) {
            await say(`${error.message}\n\n${SLOT_FORMAT_GUIDE}`);
            return;
          }
          throw error;
        }
        return;
      }

      if (/^メニュー追加(?=$|[\s\u3000])/.test(trimmed)) {
        const rest = trimmed.replace(/^メニュー追加[\s\u3000]+/, '');
        const match = rest !== trimmed ? /^(.+?)[\s\u3000]+([^\s\u3000]+)$/.exec(rest) : null;
        if (!match || !/^\d+$/.test(match[2]!)) {
          await say(`入力形式が正しくありません。\n${MENU_FORMAT_EXAMPLE}`);
          return;
        }
        const name = match[1]!.trim();
        const durationMinutes = Number(match[2]!);
        const menuKey = createHash('sha256').update(eventId).digest('hex');
        try {
          const result = await admin.addMenu(tenantId, { name, durationMinutes, menuId: menuKey });
          const suffix = result.status === 'created' ? 'を追加しました。' : 'は登録済みです。';
          await say(`メニュー「${result.menu.name}」（${result.menu.durationMinutes}分）${suffix}`);
        } catch (error) {
          if (error instanceof StoreAdminError) {
            await say(`${error.message}\n${MENU_FORMAT_EXAMPLE}`);
            return;
          }
          throw error;
        }
        return;
      }
      return;
    }

    if (event.eventType !== 'postback' || typeof event.postbackData !== 'string') return;
    const parameters = new URLSearchParams(event.postbackData);
    const action = parameters.get('action');

    if (action === 'admin_slot_help') {
      await say(SLOT_FORMAT_GUIDE);
      return;
    }

    if (action === 'admin_daily_summary') {
      const targetDate = event.postbackDate ?? parameters.get('date');
      if (!isScheduleDate(targetDate)) {
        await say('日付は YYYY-MM-DD 形式で選択してください。');
        return;
      }
      const summary = await admin.getDailyScheduleSummary(tenantId, targetDate);
      await send(dailySummaryCard(summary, range));
      return;
    }

    if (action === 'admin_list_slots') {
      const targetDate = event.postbackDate ?? parameters.get('date');
      if (!isScheduleDate(targetDate)) {
        await say('日付は YYYY-MM-DD 形式で選択してください。');
        return;
      }
      const slots = await getStore().listSlotsByDate(tenantId, targetDate);
      if (slots.length === 0) {
        await say(`${targetDate} に登録されている枠はありません。\n「枠追加 ${targetDate} 10:00-13:00」のように登録できます。`);
        return;
      }
      await send(slotListCard(targetDate, slots));
      return;
    }

    if (action === 'admin_toggle_slot') {
      const slotId = parameters.get('slotId');
      const blocked = parseBooleanFlag(parameters.get('blocked'));
      const rawDate = parameters.get('date');
      let targetDate = isScheduleDate(rawDate) ? rawDate : undefined;
      if (!isScheduleDocumentId(slotId) || blocked === undefined) {
        await say('指定された枠の操作を処理できませんでした。');
        return;
      }
      const result = await admin.setSlotBlocked(tenantId, slotId, blocked);
      if (!targetDate) {
        const slot = await getStore().getSlot(tenantId, slotId);
        if (slot?.startAt) targetDate = refillTargetDate(slot.startAt);
      }
      const message = result.status === 'updated'
        ? (blocked ? '空き枠を停止しました。' : '停止中の枠を再開しました。')
        : result.status === 'unchanged'
          ? (blocked ? 'この枠はすでに停止中です。' : 'この枠はすでに受付中（空き）です。')
          : result.status === 'reserved'
            ? 'この枠は予約済みのため、停止・再開できません。'
            : '指定された枠が見つかりませんでした。';
      await send(slotToggleResultCard(message, targetDate, range));
      return;
    }

    if (action === 'admin_list_menus') {
      const menus = await getStore().listMenus(tenantId);
      if (menus.length === 0) {
        await say(
          `現在登録されているメニューはありません。\n現在はデフォルトの「${DEFAULT_MENU_NAME}」で動作中です。\n\n${MENU_FORMAT_EXAMPLE}`,
        );
        return;
      }
      await send(menuListCard(menus));
      return;
    }

    if (action === 'admin_toggle_menu') {
      const menuId = parameters.get('menuId');
      const active = parseBooleanFlag(parameters.get('active'));
      if (!isScheduleDocumentId(menuId) || active === undefined) {
        await say('指定されたメニューの操作を処理できませんでした。');
        return;
      }
      const result = await admin.setMenuActive(tenantId, menuId, active);
      if (result.status === 'not_found') {
        await send(menuToggleResultCard('指定されたメニューが見つかりませんでした。'));
        return;
      }
      await send(menuToggleResultCard(
        `「${result.menu.name}」（${result.menu.durationMinutes}分）を${active ? '受付中' : '休止中'}に変更しました。`,
      ));
    }
  }

  return { handleEvent };
}
