import { createHash } from 'node:crypto';
import {
  DEFAULT_SLOT_DURATION_MINUTES,
  effectiveSlotDuration,
  hasRefillLeadTime,
  isScheduleDate,
  isScheduleDocumentId,
  refillTargetDate,
  type ConversationState,
  type ScheduledSlot,
  type SetConversationStateInput,
  type Slot,
  type StoredMenu,
  type WebhookEventData,
} from '../data/types.js';
import {
  createLineMessagingClient,
  LineMessagingError,
  type LineMessage,
  type pushMessage,
  type replyMessage,
} from './line-messaging.js';
import { isStaffUser } from './staff-auth.js';
import {
  AUTO_CLOSE_BEFORE_START_MINUTES,
  computeSlotAutoCloseAt,
  createStoreAdmin,
  formatSlotClosedApplicantMessage,
  formatSlotTimeRange,
  StoreAdminError,
  type DailySlotSummary,
  type SlotCancelledEvent,
  type SlotCreatedEvent,
  type StoreAdminRepository,
} from './store-admin.js';

export const SLOT_DURATION_OPTIONS = [30, 45, 60, 90, 120] as const;

const MAX_DISPLAY_SLOTS = 24;
const SLOTS_PER_BUBBLE = 12;
const MAX_DISPLAY_MENUS = 20;
const MENUS_PER_BUBBLE = 10;
const MAX_SUMMARY_SLOTS = 30;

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

const jstDatetimePartsFormat = new Intl.DateTimeFormat('en-US', {
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
  timeZone: 'Asia/Tokyo',
});

function formatJstTime(startAt: Date): string {
  return jstTimeFormat.format(startAt);
}

function extractJstDatetimeParts(date: Date) {
  const parts = jstDatetimePartsFormat.formatToParts(date);
  let year = '';
  let month = '';
  let day = '';
  let hour = '';
  let minute = '';
  for (const part of parts) {
    if (part.type === 'year') year = part.value;
    else if (part.type === 'month') month = part.value.padStart(2, '0');
    else if (part.type === 'day') day = part.value.padStart(2, '0');
    else if (part.type === 'hour') hour = part.value.padStart(2, '0');
    else if (part.type === 'minute') minute = part.value.padStart(2, '0');
  }
  return { year, month, day, hour, minute };
}

function formatJstDatetimeValue(date: Date): string {
  const { year, month, day, hour, minute } = extractJstDatetimeParts(date);
  return `${year}-${month}-${day}T${hour}:${minute}`;
}

function formatJstDatetimeDisplay(date: Date): string {
  const { year, month, day, hour, minute } = extractJstDatetimeParts(date);
  return `${year}-${month}-${day} ${hour}:${minute}`;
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

function adminDatetimeRange(now: Date) {
  const min = formatJstDatetimeValue(now);
  const max = `${shiftScheduleDate(refillTargetDate(now), 365)}T23:59`;
  const suggested = formatJstDatetimeValue(new Date(now.getTime() + AUTO_CLOSE_BEFORE_START_MINUTES * 60_000));
  const initial = suggested <= max ? suggested : max;
  return { initial, min, max };
}

function parseSlotDatetime(value: string | null | undefined): {
  date: string;
  time: string;
  normalized: string;
  startAt: Date;
} | undefined {
  if (typeof value !== 'string') return undefined;
  const match = /^(\d{4}-\d{2}-\d{2})[Tt]([01]\d|2[0-3]):([0-5]\d)$/.exec(value.trim());
  if (!match) return undefined;
  const date = match[1]!;
  if (!isScheduleDate(date)) return undefined;
  const hour = Number(match[2]!);
  const minute = Number(match[3]!);
  const time = `${match[2]!}:${match[3]!}`;
  const [year, month, day] = [Number(date.slice(0, 4)), Number(date.slice(5, 7)), Number(date.slice(8, 10))];
  const startAt = new Date(Date.UTC(year, month - 1, day, hour - 9, minute));
  return { date, time, normalized: `${date}T${time}`, startAt };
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

function datetimePickerAction(label: string, data: string, range: ReturnType<typeof adminDatetimeRange>) {
  return { type: 'datetimepicker', label: truncateText(label, 20), data, mode: 'datetime', ...range };
}

function parseBooleanFlag(value: string | null): boolean | undefined {
  if (value === '1' || value === 'true') return true;
  if (value === '0' || value === 'false') return false;
  return undefined;
}

function parseDurationParam(value: string | null): number | undefined {
  if (!value || !/^\d+$/.test(value)) return undefined;
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed >= 15 && parsed <= 480 ? parsed : undefined;
}

function chunkItems<T>(items: readonly T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}

function closedSlotStatusLabel(slot: Pick<Slot, 'closedReason'>): string {
  if (slot.closedReason === 'auto_closed') return '自動締切';
  if (slot.closedReason === 'staff_cancelled') return '募集取消';
  return '募集終了';
}

function slotStatusLabel(slot: Pick<Slot, 'status' | 'closedReason'>): string {
  if (slot.status === 'open') return '募集中';
  if (slot.status === 'blocked') return '停止中';
  if (slot.status === 'reserved') return '確定済';
  return closedSlotStatusLabel(slot);
}

function applicantClosedRetryKey(tenantId: string, slotId: string, userId: string): string {
  const bytes = createHash('sha256')
    .update(JSON.stringify(['admin-slot-closed', tenantId, slotId, userId]))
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

export function isStoreAdminEvent(event: WebhookEventData): boolean {
  if (event.eventType === 'message' && typeof event.text === 'string') {
    const trimmed = event.text.trim();
    return trimmed === '管理' ||
      /^メニュー追加(?=$|[\s\u3000])/.test(trimmed);
  }
  if (event.eventType === 'postback' && typeof event.postbackData === 'string') {
    const action = new URLSearchParams(event.postbackData).get('action') ?? '';
    return action.startsWith('admin_');
  }
  return false;
}

function adminMenuCard(
  dateRange: ReturnType<typeof adminDateRange>,
  datetimeRange: ReturnType<typeof adminDatetimeRange>,
): LineMessage {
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
          {
            type: 'button',
            style: 'primary',
            action: datetimePickerAction('キャンセル枠を登録', 'action=admin_slot_pick_datetime', datetimeRange),
          },
          {
            type: 'button',
            style: 'secondary',
            action: datePickerAction('枠・応募・待機を確認', 'action=admin_daily_summary', dateRange),
          },
          {
            type: 'button',
            style: 'secondary',
            action: datePickerAction('空き枠の管理・取消', 'action=admin_list_slots', dateRange),
          },
          {
            type: 'button',
            style: 'secondary',
            action: postbackAction('メニュー管理', 'action=admin_list_menus'),
          },
        ],
      },
    },
  };
}

function slotPickPromptCard(
  title: string,
  message: string,
  buttonLabel: string,
  datetimeRange: ReturnType<typeof adminDatetimeRange>,
): LineMessage {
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
          { type: 'text', text: title, weight: 'bold', size: 'md', wrap: true },
          { type: 'text', text: message, size: 'sm', wrap: true },
          {
            type: 'button',
            style: 'primary',
            height: 'sm',
            action: datetimePickerAction(buttonLabel, 'action=admin_slot_pick_datetime', datetimeRange),
          },
        ],
      },
    },
  };
}

function slotDurationCard(
  date: string,
  time: string,
  normalizedDatetime: string,
  datetimeRange: ReturnType<typeof adminDatetimeRange>,
): LineMessage {
  const durationButtons = SLOT_DURATION_OPTIONS.flatMap((duration) => {
    const data = actionData({
      action: 'admin_slot_pick_duration',
      datetime: normalizedDatetime,
      duration: String(duration),
    });
    return data
      ? [{ type: 'button', style: 'secondary', height: 'sm', action: postbackAction(`${duration}分`, data) }]
      : [];
  });

  return {
    type: 'flex',
    altText: truncateText(`${date} ${time} の枠長を選択`, 400),
    contents: {
      type: 'bubble',
      body: {
        type: 'box',
        layout: 'vertical',
        spacing: 'sm',
        contents: [
          { type: 'text', text: '枠長を選択してください', weight: 'bold', size: 'md', wrap: true },
          { type: 'text', text: `開始日時：${date} ${time}`, size: 'sm', wrap: true },
          ...durationButtons,
          { type: 'separator' },
          {
            type: 'button',
            style: 'secondary',
            height: 'sm',
            action: datetimePickerAction('日時を選び直す', 'action=admin_slot_pick_datetime', datetimeRange),
          },
          {
            type: 'button',
            style: 'secondary',
            height: 'sm',
            action: postbackAction('キャンセル', 'action=admin_slot_cancel_register'),
          },
        ],
      },
    },
  };
}

function slotConfirmCard(
  normalizedDatetime: string,
  startAt: Date,
  durationMinutes: number,
  autoCloseAt: Date,
  datetimeRange: ReturnType<typeof adminDatetimeRange>,
): LineMessage {
  const confirmData = actionData({
    action: 'admin_slot_confirm_register',
    datetime: normalizedDatetime,
    duration: String(durationMinutes),
  });
  const backDurationData = actionData({
    action: 'admin_slot_pick_datetime',
    datetime: normalizedDatetime,
  });
  const rangeText = formatSlotTimeRange(startAt, durationMinutes);
  const autoCloseText = formatJstDatetimeDisplay(autoCloseAt);

  return {
    type: 'flex',
    altText: truncateText(`キャンセル枠の登録確認 ${rangeText}（${durationMinutes}分）`, 400),
    contents: {
      type: 'bubble',
      body: {
        type: 'box',
        layout: 'vertical',
        spacing: 'sm',
        contents: [
          { type: 'text', text: 'キャンセル枠の登録確認', weight: 'bold', size: 'md', wrap: true },
          {
            type: 'text',
            text: [
              `日時：${rangeText}（${durationMinutes}分）`,
              `自動締切：${autoCloseText}（開始1時間前）`,
              '確定するとキャンセル待ちのお客さまへ順次お知らせが届きます。',
            ].join('\n'),
            size: 'sm',
            wrap: true,
          },
          ...(confirmData
            ? [{ type: 'button', style: 'primary', height: 'sm', action: postbackAction('登録を確定する', confirmData) }]
            : []),
          ...(backDurationData
            ? [{ type: 'button', style: 'secondary', height: 'sm', action: postbackAction('枠長を変更する', backDurationData) }]
            : []),
          {
            type: 'button',
            style: 'secondary',
            height: 'sm',
            action: datetimePickerAction('日時を選び直す', 'action=admin_slot_pick_datetime', datetimeRange),
          },
          {
            type: 'button',
            style: 'secondary',
            height: 'sm',
            action: postbackAction('キャンセル', 'action=admin_slot_cancel_register'),
          },
        ],
      },
    },
  };
}

function slotRegisteredCard(
  targetDate: string,
  slotId: string,
  startAt: Date,
  durationMinutes: number,
  autoCloseAt: Date,
): LineMessage {
  const rangeText = formatSlotTimeRange(startAt, durationMinutes);
  const autoCloseText = formatJstDatetimeDisplay(autoCloseAt);
  const cancelData = actionData({ action: 'admin_cancel_slot_confirm', slotId, date: targetDate });
  const listData = actionData({ action: 'admin_list_slots', date: targetDate });

  return {
    type: 'flex',
    altText: truncateText(`キャンセル枠を登録しました ${rangeText}（${durationMinutes}分）`, 400),
    contents: {
      type: 'bubble',
      body: {
        type: 'box',
        layout: 'vertical',
        spacing: 'sm',
        contents: [
          { type: 'text', text: 'キャンセル枠を登録しました', weight: 'bold', size: 'md', wrap: true },
          {
            type: 'text',
            text: [
              `日時：${rangeText}（${durationMinutes}分）`,
              `自動締切：${autoCloseText}（開始1時間前）`,
              'キャンセル待ちのお客さまへ順次お知らせします。開始1時間前までに決まらない場合は自動で募集を終了します。',
            ].join('\n'),
            size: 'sm',
            wrap: true,
          },
          ...(cancelData
            ? [{ type: 'button', style: 'secondary', height: 'sm', action: postbackAction('募集の取り消し', cancelData) }]
            : []),
          ...(listData
            ? [{ type: 'button', style: 'secondary', height: 'sm', action: postbackAction('この日の枠を確認', listData) }]
            : []),
        ],
      },
    },
  };
}

function dailySummaryCard(
  summary: DailySlotSummary,
  dateRange: ReturnType<typeof adminDateRange>,
  datetimeRange: ReturnType<typeof adminDatetimeRange>,
): LineMessage {
  const displayedSlots = summary.slotStatuses.slice(0, MAX_SUMMARY_SLOTS);
  const slotLines = displayedSlots.length === 0
    ? '登録されているキャンセル枠はありません。'
    : [
        ...displayedSlots.map(({ slot, activeApplicationCount }) => {
          const duration = effectiveSlotDuration(slot) ?? DEFAULT_SLOT_DURATION_MINUTES;
          const status = slotStatusLabel(slot);
          const appNote = slot.status === 'open' && activeApplicationCount > 0
            ? `（応募${activeApplicationCount}件）`
            : '';
          return `・${formatJstTime(slot.startAt)} (${duration}分) ${status}${appNote}`;
        }),
        ...(summary.slotStatuses.length > MAX_SUMMARY_SLOTS
          ? [`…他 ${summary.slotStatuses.length - MAX_SUMMARY_SLOTS} 件`]
          : []),
      ].join('\n');

  const summaryText = [
    `募集中：${summary.openCount}件 / 確定済：${summary.reservedCount}件`,
    `停止中：${summary.blockedCount}件 / 募集終了：${summary.closedCount}件`,
    `応募（確認中/待機）：${summary.reviewingApplicationCount}件 / ${summary.queuedApplicationCount}件`,
    `キャンセル待ち：${summary.waitingCount}件`,
  ].join('\n');

  const listSlotsData = summary.slots.length > 0
    ? actionData({ action: 'admin_list_slots', date: summary.targetDate })
    : undefined;
  const altText = truncateText(
    `${summary.targetDate} 募集中${summary.openCount}件・確定${summary.reservedCount}件・応募${summary.reviewingApplicationCount + summary.queuedApplicationCount}件・待機${summary.waitingCount}件`,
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
          { type: 'text', text: `${summary.targetDate} の枠・応募・待機状況`, weight: 'bold', size: 'md', wrap: true },
          { type: 'text', text: summaryText, size: 'sm', wrap: true },
          { type: 'separator' },
          { type: 'text', text: '【キャンセル枠一覧】', weight: 'bold', size: 'sm', wrap: true },
          { type: 'text', text: slotLines, size: 'sm', wrap: true },
          ...(listSlotsData
            ? [{ type: 'button', style: 'secondary', height: 'sm', action: postbackAction('この日の枠を管理・取消', listSlotsData) }]
            : []),
          {
            type: 'button',
            style: 'primary',
            height: 'sm',
            action: datetimePickerAction('キャンセル枠を登録', 'action=admin_slot_pick_datetime', datetimeRange),
          },
          {
            type: 'button',
            style: 'secondary',
            height: 'sm',
            action: datePickerAction('別の日を確認', 'action=admin_daily_summary', dateRange),
          },
        ],
      },
    },
  };
}

function slotRow(targetDate: string, slot: ScheduledSlot) {
  const time = formatJstTime(slot.startAt);
  const duration = effectiveSlotDuration(slot) ?? DEFAULT_SLOT_DURATION_MINUTES;
  const statusLabel = slotStatusLabel(slot);
  const rowText = { type: 'text', text: `${time} (${duration}分) ${statusLabel}`, size: 'sm', wrap: true };

  if (slot.status === 'reserved' || slot.status === 'closed') {
    return {
      type: 'box',
      layout: 'vertical',
      spacing: 'xs',
      contents: [rowText],
    };
  }

  const nextBlocked = slot.status === 'open' ? '1' : '0';
  const toggleData = actionData({ action: 'admin_toggle_slot', slotId: slot.id, blocked: nextBlocked, date: targetDate });
  const cancelData = actionData({ action: 'admin_cancel_slot_confirm', slotId: slot.id, date: targetDate });
  const buttons = [
    ...(toggleData
      ? [{
          type: 'button',
          style: 'secondary',
          height: 'sm',
          flex: 1,
          action: postbackAction(slot.status === 'open' ? '停止する' : '再開する', toggleData),
        }]
      : []),
    ...(cancelData
      ? [{
          type: 'button',
          style: 'secondary',
          height: 'sm',
          flex: 1,
          action: postbackAction('募集の取り消し', cancelData),
        }]
      : []),
  ];

  return {
    type: 'box',
    layout: 'vertical',
    spacing: 'xs',
    contents: [
      rowText,
      ...(buttons.length > 0
        ? [{
            type: 'box',
            layout: 'horizontal',
            spacing: 'sm',
            contents: buttons,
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

function slotCancelConfirmCard(
  slotId: string,
  slot: Slot,
  targetDate: string | undefined,
  applicantCount: number,
): LineMessage {
  const duration = effectiveSlotDuration(slot) ?? DEFAULT_SLOT_DURATION_MINUTES;
  const rangeText = formatSlotTimeRange(slot.startAt, duration);
  const confirmData = actionData({
    action: 'admin_cancel_slot',
    slotId,
    ...(targetDate && { date: targetDate }),
  });
  const backData = targetDate ? actionData({ action: 'admin_list_slots', date: targetDate }) : undefined;
  const applicantNotice = applicantCount > 0
    ? `現在 ${applicantCount} 名の応募があり、取り消すと応募者へ募集終了のお知らせが送信されます。`
    : '取り消すとこの枠の募集は終了します。';

  return {
    type: 'flex',
    altText: truncateText(`募集の取り消し確認 ${rangeText}`, 400),
    contents: {
      type: 'bubble',
      body: {
        type: 'box',
        layout: 'vertical',
        spacing: 'sm',
        contents: [
          { type: 'text', text: '募集の取り消し確認', weight: 'bold', size: 'md', wrap: true },
          {
            type: 'text',
            text: [`${rangeText}（${duration}分）の募集を取り消しますか？`, applicantNotice].join('\n'),
            size: 'sm',
            wrap: true,
          },
          ...(confirmData
            ? [{ type: 'button', style: 'primary', height: 'sm', action: postbackAction('募集を取り消す', confirmData) }]
            : []),
          ...(backData
            ? [{ type: 'button', style: 'secondary', height: 'sm', action: postbackAction('戻る', backData) }]
            : []),
        ],
      },
    },
  };
}

function slotActionResultCard(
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

export interface StoreAdminLineRepository extends StoreAdminRepository {
  listMenus(tenantId: string): Promise<StoredMenu[]>;
  getSlot(tenantId: string, slotId: string): Promise<Slot | undefined>;
  getConversationState?(tenantId: string, userId: string): Promise<ConversationState | undefined>;
  setConversationState?(tenantId: string, userId: string, input: SetConversationStateInput): Promise<ConversationState>;
  clearConversationState?(tenantId: string, userId: string): Promise<void>;
}

export interface StoreAdminLineOptions {
  getStore: () => StoreAdminLineRepository;
  replyMessage: typeof replyMessage;
  pushMessage?: typeof pushMessage;
  onSlotCreated?: (event: SlotCreatedEvent) => Promise<void> | void;
  onSlotCancelled?: (event: SlotCancelledEvent) => Promise<void> | void;
  now?: () => Date;
  env?: NodeJS.ProcessEnv;
  logError?: (message: string) => void;
}

export function createStoreAdminLine({
  getStore,
  replyMessage: reply,
  pushMessage: push,
  onSlotCreated,
  onSlotCancelled,
  now = () => new Date(),
  env = process.env,
  logError = console.error,
}: StoreAdminLineOptions) {
  const admin = createStoreAdmin({ getAdmin: getStore, now, onSlotCreated, onSlotCancelled });
  const pushApplicant: typeof pushMessage = push ?? createLineMessagingClient({ env }).pushMessage;

  async function notifyApplicantsClosed(
    tenantId: string,
    slotId: string,
    slot: Slot,
    applicantUserIds: readonly string[],
  ): Promise<{ total: number; notified: number }> {
    if (applicantUserIds.length === 0) return { total: 0, notified: 0 };
    const messageText = formatSlotClosedApplicantMessage(slot);
    let notified = 0;
    await Promise.all(applicantUserIds.map(async (applicantUserId) => {
      try {
        const retryKey = applicantClosedRetryKey(tenantId, slotId, applicantUserId);
        await pushApplicant(tenantId, applicantUserId, [{ type: 'text', text: messageText }], retryKey);
        notified++;
      } catch (error) {
        logError(JSON.stringify({
          event: 'admin_slot_cancel_applicant_push_failed',
          tenantId,
          slotId,
          ...describeError(error),
        }));
      }
    }));
    return { total: applicantUserIds.length, notified };
  }

  async function handleEvent(
    event: WebhookEventData,
    { tenantId, eventId }: { tenantId: string; eventId: string },
  ): Promise<void> {
    const { userId, replyToken } = event;
    if (!userId || !replyToken || !isStaffUser(tenantId, userId, env)) return;

    const send = (...messages: LineMessage[]) => reply(tenantId, replyToken, messages);
    const say = (text: string) => send({ type: 'text', text });
    const currentNow = now();
    const dateRange = adminDateRange(currentNow);
    const datetimeRange = adminDatetimeRange(currentNow);

    if (event.eventType === 'message' && typeof event.text === 'string') {
      const trimmed = event.text.trim();
      if (trimmed === '管理') {
        await send(adminMenuCard(dateRange, datetimeRange));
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
    const store = getStore();

    if (action === 'admin_slot_help') {
      await send(slotPickPromptCard(
        'キャンセル枠の登録',
        'キャンセル枠はボタンとカレンダーから登録できます。下のボタンから開始日時を選択してください。',
        'キャンセル枠を登録',
        datetimeRange,
      ));
      return;
    }

    if (action === 'admin_slot_cancel_register') {
      await store.clearConversationState?.(tenantId, userId);
      await say('キャンセル枠の登録を中止しました。');
      return;
    }

    if (action === 'admin_slot_pick_datetime') {
      const rawDatetime = event.postbackDatetime
        ?? parameters.get('datetime')
        ?? (event.postbackDate && event.postbackTime ? `${event.postbackDate}T${event.postbackTime}` : undefined);
      const parsed = parseSlotDatetime(rawDatetime);
      if (!parsed) {
        await send(slotPickPromptCard(
          '日時の形式が正しくありません',
          'カレンダーから有効な開始日時を選択してください。',
          '日時を選び直す',
          datetimeRange,
        ));
        return;
      }
      if (!hasRefillLeadTime(parsed.startAt, currentNow, AUTO_CLOSE_BEFORE_START_MINUTES)) {
        await send(slotPickPromptCard(
          '登録できない日時です',
          '開始時刻の1時間前を過ぎているため登録できません。現在時刻から1時間以上先の日時を選択してください。',
          '日時を選び直す',
          datetimeRange,
        ));
        return;
      }
      await store.setConversationState?.(tenantId, userId, {
        flow: 'staff_slot_register',
        step: 'select_duration',
        data: {
          slotDate: parsed.date,
          slotTime: parsed.time,
          slotDatetime: parsed.normalized,
        },
      });
      await send(slotDurationCard(parsed.date, parsed.time, parsed.normalized, datetimeRange));
      return;
    }

    if (action === 'admin_slot_pick_duration') {
      const state = await store.getConversationState?.(tenantId, userId);
      const stateDatetime = state?.flow === 'staff_slot_register' ? state.data.slotDatetime : undefined;
      const parsed = parseSlotDatetime(parameters.get('datetime') ?? stateDatetime);
      const durationMinutes = parseDurationParam(parameters.get('duration'));
      if (!parsed || durationMinutes === undefined) {
        await send(slotPickPromptCard(
          '入力内容を確認できませんでした',
          'お手数ですが、もう一度開始日時から選択してください。',
          '日時を選び直す',
          datetimeRange,
        ));
        return;
      }
      if (!hasRefillLeadTime(parsed.startAt, currentNow, AUTO_CLOSE_BEFORE_START_MINUTES)) {
        await store.clearConversationState?.(tenantId, userId);
        await send(slotPickPromptCard(
          '登録できない日時です',
          '開始時刻の1時間前を過ぎているため登録できません。現在時刻から1時間以上先の日時を選択してください。',
          '日時を選び直す',
          datetimeRange,
        ));
        return;
      }
      await store.setConversationState?.(tenantId, userId, {
        flow: 'staff_slot_register',
        step: 'confirm',
        data: {
          slotDate: parsed.date,
          slotTime: parsed.time,
          slotDatetime: parsed.normalized,
          durationMinutes,
        },
      });
      const autoCloseAt = computeSlotAutoCloseAt(parsed.startAt);
      await send(slotConfirmCard(parsed.normalized, parsed.startAt, durationMinutes, autoCloseAt, datetimeRange));
      return;
    }

    if (action === 'admin_slot_confirm_register') {
      const state = await store.getConversationState?.(tenantId, userId);
      const stateData = state?.flow === 'staff_slot_register' ? state.data : undefined;
      const parsed = parseSlotDatetime(parameters.get('datetime') ?? stateData?.slotDatetime);
      const durationMinutes = parseDurationParam(parameters.get('duration'))
        ?? (typeof stateData?.durationMinutes === 'number' ? stateData.durationMinutes : undefined);
      if (!parsed || durationMinutes === undefined) {
        await store.clearConversationState?.(tenantId, userId);
        await send(slotPickPromptCard(
          '登録内容を確認できませんでした',
          'お手数ですが、もう一度開始日時から選択してください。',
          '日時を選び直す',
          datetimeRange,
        ));
        return;
      }

      try {
        const result = await admin.registerSlot(tenantId, {
          date: parsed.date,
          time: parsed.time,
          durationMinutes,
        });
        await store.clearConversationState?.(tenantId, userId);
        if (result.status === 'exists') {
          await send(slotActionResultCard(
            `${parsed.date} ${parsed.time} のキャンセル枠はすでに登録されています。`,
            parsed.date,
            dateRange,
          ));
          return;
        }
        await send(slotRegisteredCard(
          parsed.date,
          result.slotId,
          result.startAt,
          result.durationMinutes,
          result.autoCloseAt,
        ));
      } catch (error) {
        await store.clearConversationState?.(tenantId, userId);
        if (error instanceof StoreAdminError && error.code === 'slot_too_close') {
          await send(slotPickPromptCard(
            '登録できない日時です',
            error.message,
            '日時を選び直す',
            datetimeRange,
          ));
          return;
        }
        if (error instanceof StoreAdminError) {
          await say(error.message);
          return;
        }
        throw error;
      }
      return;
    }

    if (action === 'admin_daily_summary') {
      const targetDate = event.postbackDate ?? parameters.get('date');
      if (!isScheduleDate(targetDate)) {
        await say('日付は YYYY-MM-DD 形式で選択してください。');
        return;
      }
      const summary = await admin.getDailyScheduleSummary(tenantId, targetDate);
      await send(dailySummaryCard(summary, dateRange, datetimeRange));
      return;
    }

    if (action === 'admin_list_slots') {
      const targetDate = event.postbackDate ?? parameters.get('date');
      if (!isScheduleDate(targetDate)) {
        await say('日付は YYYY-MM-DD 形式で選択してください。');
        return;
      }
      const slots = await store.listSlotsByDate(tenantId, targetDate);
      if (slots.length === 0) {
        await send(slotPickPromptCard(
          `${targetDate} のキャンセル枠`,
          `${targetDate} に登録されているキャンセル枠はありません。下のボタンから新しいキャンセル枠を登録できます。`,
          'キャンセル枠を登録',
          datetimeRange,
        ));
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
        const slot = await store.getSlot(tenantId, slotId);
        if (slot?.startAt) targetDate = refillTargetDate(slot.startAt);
      }
      const message = result.status === 'updated'
        ? (blocked ? '空き枠を停止しました。' : '停止中の枠を再開しました。')
        : result.status === 'unchanged'
          ? (blocked ? 'この枠はすでに停止中です。' : 'この枠はすでに募集中です。')
          : result.status === 'reserved'
            ? 'この枠は確定済みのため、停止・再開できません。'
            : result.status === 'closed'
              ? 'この枠は募集終了しているため、停止・再開できません。'
              : '指定された枠が見つかりませんでした。';
      await send(slotActionResultCard(message, targetDate, dateRange));
      return;
    }

    if (action === 'admin_cancel_slot_confirm') {
      const slotId = parameters.get('slotId');
      const rawDate = parameters.get('date');
      let targetDate = isScheduleDate(rawDate) ? rawDate : undefined;
      if (!isScheduleDocumentId(slotId)) {
        await say('指定された枠の操作を処理できませんでした。');
        return;
      }
      const slot = await store.getSlot(tenantId, slotId);
      if (!slot) {
        await send(slotActionResultCard('指定された枠が見つかりませんでした。', targetDate, dateRange));
        return;
      }
      if (!targetDate && slot.startAt) targetDate = refillTargetDate(slot.startAt);
      if (slot.status === 'reserved') {
        await send(slotActionResultCard('この枠は確定済みのため、募集を取り消せません。', targetDate, dateRange));
        return;
      }
      if (slot.status === 'closed') {
        await send(slotActionResultCard('この枠はすでに募集終了しています。', targetDate, dateRange));
        return;
      }
      const applications = store.listApplicationsBySlot
        ? await store.listApplicationsBySlot(tenantId, slotId)
        : [];
      const applicantIds = new Set(
        applications.filter((app) => app.status !== 'approved' && Boolean(app.userId)).map((app) => app.userId),
      );
      await send(slotCancelConfirmCard(slotId, slot, targetDate, applicantIds.size));
      return;
    }

    if (action === 'admin_cancel_slot') {
      const slotId = parameters.get('slotId');
      const rawDate = parameters.get('date');
      let targetDate = isScheduleDate(rawDate) ? rawDate : undefined;
      if (!isScheduleDocumentId(slotId)) {
        await say('指定された枠の操作を処理できませんでした。');
        return;
      }
      const result = await admin.cancelSlot(tenantId, slotId);
      if (result.status === 'closed') {
        if (!targetDate && result.slot.startAt) targetDate = refillTargetDate(result.slot.startAt);
        const applicantUserIds: string[] = [];
        const seen = new Set<string>();
        for (const app of result.applications) {
          if (app.status === 'approved' || !app.userId || seen.has(app.userId)) continue;
          seen.add(app.userId);
          applicantUserIds.push(app.userId);
        }
        const { total, notified } = await notifyApplicantsClosed(tenantId, slotId, result.slot, applicantUserIds);
        const message = total === 0
          ? '募集を取り消しました。'
          : notified === total
            ? `募集を取り消しました。応募者（${total}名）へ募集終了のお知らせを送信しました。`
            : `募集を取り消しました。応募者（${total}名中${notified}名）へ募集終了のお知らせを送信しました。`;
        await send(slotActionResultCard(message, targetDate, dateRange));
        return;
      }
      if (!targetDate) {
        const slot = await store.getSlot(tenantId, slotId);
        if (slot?.startAt) targetDate = refillTargetDate(slot.startAt);
      }
      const message = result.status === 'already_closed'
        ? 'この枠はすでに募集終了しています。'
        : result.status === 'already_reserved'
          ? 'この枠は確定済みのため、募集を取り消せません。'
          : '指定された枠が見つかりませんでした。';
      await send(slotActionResultCard(message, targetDate, dateRange));
      return;
    }

    if (action === 'admin_list_menus') {
      const menus = await store.listMenus(tenantId);
      if (menus.length === 0) {
        await say(
          [
            '現在登録されているメニューはありません。',
            'メニュー未登録の店舗では、お客さまが希望の施術内容を自由記述で入力してキャンセル待ち登録できます。',
            'メニューを登録すると選択式になります。',
            '',
            MENU_FORMAT_EXAMPLE,
          ].join('\n'),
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
