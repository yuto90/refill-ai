import { createHash } from 'node:crypto';
import {
  isBookableMenu,
  isCustomerVisitType,
  isScheduleDate,
  isScheduleDocumentId,
  refillTargetDate,
  type CancelWaitlistResult,
  type ConversationFlow,
  type ConversationState,
  type ConversationStateData,
  type CustomerVisitType,
  type Menu,
  type SetConversationStateInput,
  type StoredMenu,
  type StoredWaitlist,
  type Waitlist,
  type WaitlistProfile,
  type WaitlistProfileInput,
  type WebhookEventData,
} from '../data/types.js';
import type { LineMessage, replyMessage } from './line-messaging.js';

export const WAITLIST_REGISTER_ACTION = 'start_waitlist_register';
export const WAITLIST_MANAGE_ACTION = 'manage_waitlist';

const ACTION_SELECT_MENU = 'waitlist_select_menu';
const ACTION_SELECT_VISIT_TYPE = 'waitlist_select_visit_type';
const ACTION_SELECT_DATE = 'waitlist_select_date';
const ACTION_EDIT_PROFILE = 'waitlist_edit_profile';
const ACTION_EDIT_NAME = 'waitlist_edit_name';
const ACTION_EDIT_MENU = 'waitlist_edit_menu';
const ACTION_EDIT_VISIT_TYPE = 'waitlist_edit_visit_type';
const ACTION_CANCEL_ENTRY = 'waitlist_cancel_entry';
const ACTION_CANCEL_FLOW = 'waitlist_cancel_flow';

const WAITLIST_CUSTOMER_ACTIONS = new Set([
  WAITLIST_REGISTER_ACTION,
  WAITLIST_MANAGE_ACTION,
  ACTION_SELECT_MENU,
  ACTION_SELECT_VISIT_TYPE,
  ACTION_SELECT_DATE,
  ACTION_EDIT_PROFILE,
  ACTION_EDIT_NAME,
  ACTION_EDIT_MENU,
  ACTION_EDIT_VISIT_TYPE,
  ACTION_CANCEL_ENTRY,
  ACTION_CANCEL_FLOW,
]);

const CUSTOMER_FLOWS = new Set<ConversationFlow>([
  'waitlist_register',
  'waitlist_profile_edit',
]);

const STEP_ASK_NAME = 'ask_name';
const STEP_SELECT_MENU = 'select_menu';
const STEP_ASK_FREE_TEXT_MENU = 'ask_free_text_menu';
const STEP_SELECT_VISIT_TYPE = 'select_visit_type';
const STEP_SELECT_DATE = 'select_date';

const MAX_CUSTOMER_NAME_LENGTH = 100;
const MAX_FREE_TEXT_MENU_LENGTH = 200;
const MAX_DATE_OFFSET_DAYS = 30;
const MAX_DISPLAY_MENUS = 20;
const MENUS_PER_BUBBLE = 10;
const MAX_DISPLAY_WAITLISTS = 24;
const WAITLISTS_PER_BUBBLE = 8;

const MSG_NO_ACTIVE_MENUS = '現在受付中のメニューはありません。';
const MSG_INVALID_DATE = '受付期間内（本日〜30日以内）の日付をお選びください。';
const MSG_SESSION_EXPIRED = '入力の有効期限が切れました。お手数ですが、メニューの「キャンセル待ち登録」からもう一度お試しください。';
const MSG_PROFILE_REQUIRED = 'プロフィールが未登録です。メニューの「キャンセル待ち登録」からお手続きください。';
const MSG_FLOW_CANCELLED = '操作を中止しました。再開するときはメニューから選択してください。';
const MSG_ENTRY_NOT_FOUND = '指定されたキャンセル待ちが見つかりませんでした。';
const MSG_UNAVAILABLE = '選択した条件では現在登録できません。内容をご確認のうえ再度お試しください。';

export interface WaitlistCustomerRepository {
  listMenus(tenantId: string): Promise<StoredMenu[]>;
  getMenu(tenantId: string, menuId: string): Promise<Menu | undefined>;
  getWaitlistProfile(tenantId: string, userId: string): Promise<WaitlistProfile | undefined>;
  upsertWaitlistProfile(tenantId: string, userId: string, input: WaitlistProfileInput): Promise<WaitlistProfile>;
  getConversationState(tenantId: string, userId: string): Promise<ConversationState | undefined>;
  setConversationState(tenantId: string, userId: string, input: SetConversationStateInput): Promise<ConversationState>;
  clearConversationState(tenantId: string, userId: string): Promise<void>;
  registerWaitlist(tenantId: string, options: {
    waitlistId: string;
    targetDate: string;
    userId: string;
    menuId?: string;
    freeTextMenu?: string;
  }): Promise<{ status: 'registered' | 'already_waiting' | 'invalid_date' | 'not_found' }>;
  listWaitlistsByUser(
    tenantId: string,
    userId: string,
    options?: { status?: Waitlist['status'] },
  ): Promise<StoredWaitlist[]>;
  cancelWaitlist(
    tenantId: string,
    options: { waitlistId: string; userId: string },
  ): Promise<CancelWaitlistResult>;
}

export interface WaitlistCustomerOptions {
  getStore: () => WaitlistCustomerRepository;
  replyMessage: typeof replyMessage;
  now?: () => Date;
}

export function isWaitlistCustomerEvent(event: WebhookEventData): boolean {
  if (event.eventType !== 'postback' || typeof event.postbackData !== 'string') return false;
  const action = new URLSearchParams(event.postbackData).get('action') ?? '';
  return WAITLIST_CUSTOMER_ACTIONS.has(action);
}

export const isWaitlistCustomerPostback = isWaitlistCustomerEvent;

function isCustomerFlow(flow: ConversationFlow): boolean {
  return CUSTOMER_FLOWS.has(flow);
}

function shiftScheduleDate(date: string, days: number): string {
  return new Date(Date.parse(date) + days * 86_400_000).toISOString().slice(0, 10);
}

function registrationDateRange(now: Date) {
  const min = refillTargetDate(now);
  const max = shiftScheduleDate(min, MAX_DATE_OFFSET_DAYS);
  return { initial: min, min, max };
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

function postbackAction(label: string, data: string) {
  return { type: 'postback', label: truncateText(label, 20), data };
}

function datePickerAction(label: string, data: string, range: ReturnType<typeof registrationDateRange>) {
  return { type: 'datetimepicker', label: truncateText(label, 20), data, mode: 'date', ...range };
}

function chunkItems<T>(items: readonly T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}

function normalizeTextInput(raw: string, maxLength: number): string | undefined {
  const normalized = raw.replace(/[\r\n\t]+/g, ' ').trim();
  if (normalized.length < 1 || normalized.length > maxLength) return undefined;
  if (/[\u0000-\u001f\u007f]/.test(normalized)) return undefined;
  return normalized;
}

function visitTypeLabel(visitType: CustomerVisitType): string {
  return visitType === 'new' ? '新規' : '再来';
}

function menuButtonLabel(menu: StoredMenu): string {
  const name = menu.name.trim() || 'メニュー';
  const withDuration = `${name} (${menu.durationMinutes}分)`;
  return withDuration.length <= 20 ? withDuration : truncateText(name, 20);
}

function textPromptCard(title: string, prompt: string, altText: string): LineMessage {
  return {
    type: 'flex',
    altText: truncateText(altText, 400),
    contents: {
      type: 'bubble',
      body: {
        type: 'box',
        layout: 'vertical',
        spacing: 'sm',
        contents: [
          { type: 'text', text: title, weight: 'bold', size: 'md', wrap: true },
          { type: 'text', text: prompt, size: 'sm', wrap: true },
          {
            type: 'button',
            style: 'secondary',
            height: 'sm',
            action: postbackAction('中止する', `action=${ACTION_CANCEL_FLOW}`),
          },
        ],
      },
    },
  };
}

function menuSelectionCard(
  menus: readonly StoredMenu[],
  prompt: string,
): LineMessage {
  const validEntries = menus.flatMap((menu) => {
    const data = actionData({ action: ACTION_SELECT_MENU, menuId: menu.id });
    return data ? [{ menu, data }] : [];
  }).slice(0, MAX_DISPLAY_MENUS);

  const chunks = chunkItems(validEntries, MENUS_PER_BUBBLE);
  const bubbles = chunks.map((chunk, index) => {
    const title = chunks.length > 1
      ? `ご希望のメニューを選択 (${index + 1}/${chunks.length})`
      : 'ご希望のメニューを選択';
    return {
      type: 'bubble',
      body: {
        type: 'box',
        layout: 'vertical',
        spacing: 'sm',
        contents: [
          { type: 'text', text: title, weight: 'bold', size: 'md', wrap: true },
          { type: 'text', text: prompt, size: 'sm', wrap: true },
          ...chunk.map(({ menu, data }) => ({
            type: 'button',
            style: 'primary',
            height: 'sm',
            action: postbackAction(menuButtonLabel(menu), data),
          })),
          {
            type: 'button',
            style: 'secondary',
            height: 'sm',
            action: postbackAction('中止する', `action=${ACTION_CANCEL_FLOW}`),
          },
        ],
      },
    };
  });

  return {
    type: 'flex',
    altText: 'ご希望のメニューを選択してください',
    contents: bubbles.length === 1 ? bubbles[0]! : { type: 'carousel', contents: bubbles },
  };
}

function visitTypeSelectionCard(prompt: string): LineMessage {
  return {
    type: 'flex',
    altText: '新規・再来を選択してください',
    contents: {
      type: 'bubble',
      body: {
        type: 'box',
        layout: 'vertical',
        spacing: 'sm',
        contents: [
          { type: 'text', text: 'ご来店区分の選択', weight: 'bold', size: 'md', wrap: true },
          { type: 'text', text: prompt, size: 'sm', wrap: true },
          {
            type: 'button',
            style: 'primary',
            height: 'sm',
            action: postbackAction('新規（はじめて）', `action=${ACTION_SELECT_VISIT_TYPE}&visitType=new`),
          },
          {
            type: 'button',
            style: 'primary',
            height: 'sm',
            action: postbackAction('再来（2回目以降）', `action=${ACTION_SELECT_VISIT_TYPE}&visitType=returning`),
          },
          {
            type: 'button',
            style: 'secondary',
            height: 'sm',
            action: postbackAction('中止する', `action=${ACTION_CANCEL_FLOW}`),
          },
        ],
      },
    },
  };
}

function profileSummaryLines(profile: WaitlistProfile, treatmentLabel: string, hasStoreMenus: boolean): string {
  const treatmentHeading = hasStoreMenus ? 'メニュー' : '希望施術';
  return [
    `お名前：${profile.customerName}`,
    `${treatmentHeading}：${treatmentLabel}`,
    `ご来店：${visitTypeLabel(profile.visitType)}`,
  ].join('\n');
}

function profileConfirmAndDateCard(
  title: string,
  notice: string,
  profile: WaitlistProfile,
  treatmentLabel: string,
  hasStoreMenus: boolean,
  range: ReturnType<typeof registrationDateRange>,
): LineMessage {
  return {
    type: 'flex',
    altText: truncateText(title, 400),
    contents: {
      type: 'bubble',
      body: {
        type: 'box',
        layout: 'vertical',
        spacing: 'sm',
        contents: [
          { type: 'text', text: title, weight: 'bold', size: 'md', wrap: true },
          { type: 'text', text: notice, size: 'sm', wrap: true },
          { type: 'separator' },
          { type: 'text', text: profileSummaryLines(profile, treatmentLabel, hasStoreMenus), size: 'sm', wrap: true },
          {
            type: 'button',
            style: 'primary',
            height: 'sm',
            action: datePickerAction('希望日を選ぶ', `action=${ACTION_SELECT_DATE}`, range),
          },
          {
            type: 'button',
            style: 'secondary',
            height: 'sm',
            action: postbackAction('プロフィールを変更', `action=${ACTION_EDIT_PROFILE}`),
          },
        ],
      },
    },
  };
}

function profileEditMenuCard(
  profile: WaitlistProfile,
  treatmentLabel: string,
  hasStoreMenus: boolean,
): LineMessage {
  return {
    type: 'flex',
    altText: 'プロフィールの変更',
    contents: {
      type: 'bubble',
      body: {
        type: 'box',
        layout: 'vertical',
        spacing: 'sm',
        contents: [
          { type: 'text', text: 'プロフィールの変更', weight: 'bold', size: 'md', wrap: true },
          { type: 'text', text: profileSummaryLines(profile, treatmentLabel, hasStoreMenus), size: 'sm', wrap: true },
          { type: 'separator' },
          { type: 'text', text: '変更する項目をお選びください。', size: 'sm', wrap: true },
          {
            type: 'button',
            style: 'secondary',
            height: 'sm',
            action: postbackAction('お名前を変更', `action=${ACTION_EDIT_NAME}`),
          },
          {
            type: 'button',
            style: 'secondary',
            height: 'sm',
            action: postbackAction(hasStoreMenus ? 'メニューを変更' : '希望施術を変更', `action=${ACTION_EDIT_MENU}`),
          },
          {
            type: 'button',
            style: 'secondary',
            height: 'sm',
            action: postbackAction('新規・再来を変更', `action=${ACTION_EDIT_VISIT_TYPE}`),
          },
          {
            type: 'button',
            style: 'primary',
            height: 'sm',
            action: postbackAction('登録へ戻る', `action=${WAITLIST_REGISTER_ACTION}`),
          },
        ],
      },
    },
  };
}

function registrationResultCard(
  title: string,
  body: string,
  targetDate: string,
  profile: WaitlistProfile,
  treatmentLabel: string,
  hasStoreMenus: boolean,
  range: ReturnType<typeof registrationDateRange>,
): LineMessage {
  const details = [
    `希望日：${targetDate}`,
    profileSummaryLines(profile, treatmentLabel, hasStoreMenus),
  ].join('\n');

  return {
    type: 'flex',
    altText: truncateText(title, 400),
    contents: {
      type: 'bubble',
      body: {
        type: 'box',
        layout: 'vertical',
        spacing: 'sm',
        contents: [
          { type: 'text', text: title, weight: 'bold', size: 'md', wrap: true },
          { type: 'text', text: body, size: 'sm', wrap: true },
          { type: 'separator' },
          { type: 'text', text: details, size: 'sm', wrap: true },
          {
            type: 'button',
            style: 'secondary',
            height: 'sm',
            action: datePickerAction('別の日も登録する', `action=${ACTION_SELECT_DATE}`, range),
          },
          {
            type: 'button',
            style: 'secondary',
            height: 'sm',
            action: postbackAction('登録内容の確認・解除', `action=${WAITLIST_MANAGE_ACTION}`),
          },
        ],
      },
    },
  };
}

function invalidDateRetryCard(range: ReturnType<typeof registrationDateRange>): LineMessage {
  return {
    type: 'flex',
    altText: MSG_INVALID_DATE,
    contents: {
      type: 'bubble',
      body: {
        type: 'box',
        layout: 'vertical',
        spacing: 'sm',
        contents: [
          { type: 'text', text: MSG_INVALID_DATE, size: 'sm', wrap: true },
          {
            type: 'button',
            style: 'primary',
            height: 'sm',
            action: datePickerAction('希望日を選び直す', `action=${ACTION_SELECT_DATE}`, range),
          },
        ],
      },
    },
  };
}

function emptyWaitlistCard(
  profile: WaitlistProfile | undefined,
  treatmentLabel: string | undefined,
  hasStoreMenus: boolean,
): LineMessage {
  return {
    type: 'flex',
    altText: '現在登録中のキャンセル待ちはありません',
    contents: {
      type: 'bubble',
      body: {
        type: 'box',
        layout: 'vertical',
        spacing: 'sm',
        contents: [
          { type: 'text', text: '登録内容の確認・解除', weight: 'bold', size: 'md', wrap: true },
          { type: 'text', text: '現在登録中のキャンセル待ちはありません。', size: 'sm', wrap: true },
          ...(profile && treatmentLabel
            ? [
                { type: 'separator' as const },
                { type: 'text' as const, text: '【保存済みプロフィール】', weight: 'bold' as const, size: 'xs' as const, wrap: true },
                { type: 'text' as const, text: profileSummaryLines(profile, treatmentLabel, hasStoreMenus), size: 'sm' as const, wrap: true },
              ]
            : []),
          {
            type: 'button',
            style: 'primary',
            height: 'sm',
            action: postbackAction('キャンセル待ちを登録', `action=${WAITLIST_REGISTER_ACTION}`),
          },
          ...(profile
            ? [{
                type: 'button' as const,
                style: 'secondary' as const,
                height: 'sm' as const,
                action: postbackAction('プロフィールを変更', `action=${ACTION_EDIT_PROFILE}`),
              }]
            : []),
        ],
      },
    },
  };
}

function waitlistEntryRow(entry: StoredWaitlist, treatmentLabel: string) {
  const dateLabel = entry.targetDate ?? '日程指定なし';
  const data = actionData({ action: ACTION_CANCEL_ENTRY, waitlistId: entry.id });
  return {
    type: 'box',
    layout: 'horizontal',
    spacing: 'sm',
    alignItems: 'center',
    contents: [
      {
        type: 'text',
        text: `${dateLabel} / ${treatmentLabel}`,
        size: 'sm',
        flex: 1,
        wrap: true,
      },
      ...(data
        ? [{
            type: 'button',
            style: 'secondary',
            height: 'sm',
            flex: 0,
            action: postbackAction('解除する', data),
          }]
        : []),
    ],
  };
}

function waitlistListCard(
  items: readonly { entry: StoredWaitlist; treatmentLabel: string }[],
  totalCount: number,
  profile: WaitlistProfile | undefined,
  profileTreatmentLabel: string | undefined,
  hasStoreMenus: boolean,
): LineMessage {
  const displayed = items.slice(0, MAX_DISPLAY_WAITLISTS);
  const chunks = chunkItems(displayed, WAITLISTS_PER_BUBBLE);
  const bubbles = chunks.map((chunk, index) => {
    const title = chunks.length > 1
      ? `登録中のキャンセル待ち (${index + 1}/${chunks.length})`
      : `登録中のキャンセル待ち（${totalCount}件）`;
    return {
      type: 'bubble',
      body: {
        type: 'box',
        layout: 'vertical',
        spacing: 'sm',
        contents: [
          { type: 'text', text: title, weight: 'bold', size: 'md', wrap: true },
          ...(index === 0 && totalCount > MAX_DISPLAY_WAITLISTS
            ? [{ type: 'text', text: `全${totalCount}件中 先頭${MAX_DISPLAY_WAITLISTS}件を表示`, size: 'xs', wrap: true }]
            : []),
          ...(index === 0 && profile && profileTreatmentLabel
            ? [{ type: 'text', text: profileSummaryLines(profile, profileTreatmentLabel, hasStoreMenus), size: 'xs', wrap: true }]
            : []),
          { type: 'separator' },
          ...chunk.map(({ entry, treatmentLabel }) => waitlistEntryRow(entry, treatmentLabel)),
          { type: 'separator' },
          {
            type: 'button',
            style: 'primary',
            height: 'sm',
            action: postbackAction('キャンセル待ちを追加', `action=${WAITLIST_REGISTER_ACTION}`),
          },
          ...(profile
            ? [{
                type: 'button',
                style: 'secondary',
                height: 'sm',
                action: postbackAction('プロフィールを変更', `action=${ACTION_EDIT_PROFILE}`),
              }]
            : []),
        ],
      },
    };
  });

  return {
    type: 'flex',
    altText: `登録中のキャンセル待ち（${totalCount}件）`,
    contents: bubbles.length === 1 ? bubbles[0]! : { type: 'carousel', contents: bubbles },
  };
}

function cancelEntryResultCard(message: string): LineMessage {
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
          { type: 'text', text: message, size: 'sm', wrap: true },
          {
            type: 'button',
            style: 'secondary',
            height: 'sm',
            action: postbackAction('登録内容を確認する', `action=${WAITLIST_MANAGE_ACTION}`),
          },
          {
            type: 'button',
            style: 'secondary',
            height: 'sm',
            action: postbackAction('キャンセル待ちを登録', `action=${WAITLIST_REGISTER_ACTION}`),
          },
        ],
      },
    },
  };
}

export function createWaitlistCustomer({
  getStore,
  replyMessage: reply,
  now = () => new Date(),
}: WaitlistCustomerOptions) {
  async function loadStoreMenuMode(store: WaitlistCustomerRepository, tenantId: string) {
    const allMenus = await store.listMenus(tenantId);
    const bookableMenus = allMenus.filter((menu) =>
      isBookableMenu(menu) && actionData({ action: ACTION_SELECT_MENU, menuId: menu.id }) !== undefined);
    return {
      hasRegisteredMenus: allMenus.length > 0,
      bookableMenus,
      bookableMenuById: new Map(bookableMenus.map((menu) => [menu.id, menu])),
    };
  }

  async function clearCustomerStateIfOwned(
    store: WaitlistCustomerRepository,
    tenantId: string,
    userId: string,
  ): Promise<void> {
    const existing = await store.getConversationState(tenantId, userId);
    if (existing && isCustomerFlow(existing.flow)) {
      await store.clearConversationState(tenantId, userId);
    }
  }

  async function resolveTreatmentLabel(
    store: WaitlistCustomerRepository,
    tenantId: string,
    item: { menuId?: string; freeTextMenu?: string },
    menuCache: Map<string, Menu | undefined>,
  ): Promise<string> {
    if (item.menuId !== undefined && isScheduleDocumentId(item.menuId)) {
      if (!menuCache.has(item.menuId)) {
        menuCache.set(item.menuId, await store.getMenu(tenantId, item.menuId));
      }
      return menuCache.get(item.menuId)?.name?.trim() || 'メニュー不明';
    }
    return item.freeTextMenu?.trim() || 'ご希望の施術';
  }

  async function handleEvent(
    event: WebhookEventData,
    { tenantId, eventId }: { tenantId: string; eventId: string },
  ): Promise<boolean> {
    const { userId, replyToken } = event;
    if (!userId || !replyToken) return false;

    const store = getStore();
    const send = (...messages: LineMessage[]) => reply(tenantId, replyToken, messages);
    const say = (text: string) => send({ type: 'text', text });
    const range = registrationDateRange(now());
    const isValidDate = (value: unknown): value is string =>
      isScheduleDate(value) && value >= range.min && value <= range.max;

    async function promptMenuOrFreeTextForEdit(
      profile: WaitlistProfile,
      notice: string,
    ): Promise<void> {
      const { hasRegisteredMenus, bookableMenus } = await loadStoreMenuMode(store, tenantId);
      if (hasRegisteredMenus) {
        if (bookableMenus.length === 0) {
          await clearCustomerStateIfOwned(store, tenantId, userId!);
          await say(MSG_NO_ACTIVE_MENUS);
          return;
        }
        await store.setConversationState(tenantId, userId!, {
          flow: 'waitlist_profile_edit',
          step: STEP_SELECT_MENU,
          data: {
            customerName: profile.customerName,
            visitType: profile.visitType,
          },
        });
        await send(menuSelectionCard(bookableMenus, notice));
        return;
      }

      await store.setConversationState(tenantId, userId!, {
        flow: 'waitlist_profile_edit',
        step: STEP_ASK_FREE_TEXT_MENU,
        data: {
          customerName: profile.customerName,
          visitType: profile.visitType,
        },
      });
      await send(textPromptCard(
        'ご希望の施術内容を入力',
        `${notice}\n（例：カットとカラー、前髪カット など）`,
        'ご希望の施術内容を入力してください',
      ));
    }

    async function showProfileConfirmationOrRepair(
      profile: WaitlistProfile,
      title: string,
      notice: string,
      prefixOnRepair = '',
    ): Promise<void> {
      const { hasRegisteredMenus, bookableMenus, bookableMenuById } = await loadStoreMenuMode(store, tenantId);
      if (hasRegisteredMenus) {
        if (bookableMenus.length === 0) {
          await clearCustomerStateIfOwned(store, tenantId, userId!);
          await say(MSG_NO_ACTIVE_MENUS);
          return;
        }
        const matchedMenu = profile.menuId ? bookableMenuById.get(profile.menuId) : undefined;
        if (!matchedMenu) {
          const repairPrompt = profile.menuId
            ? `${prefixOnRepair}保存済みのメニューが現在受付対象外のため、ご希望のメニューを選び直してください。`
            : `${prefixOnRepair}店舗のメニューからご希望のメニューをお選びください。`;
          await promptMenuOrFreeTextForEdit(profile, repairPrompt);
          return;
        }
        await send(profileConfirmAndDateCard(title, notice, profile, matchedMenu.name, true, range));
        return;
      }

      if (!profile.freeTextMenu) {
        await promptMenuOrFreeTextForEdit(
          profile,
          `${prefixOnRepair}ご希望の施術内容をメッセージで送信してください。`,
        );
        return;
      }

      await send(profileConfirmAndDateCard(title, notice, profile, profile.freeTextMenu, false, range));
    }

    async function startInitialRegistration(): Promise<void> {
      const { hasRegisteredMenus, bookableMenus } = await loadStoreMenuMode(store, tenantId);
      if (hasRegisteredMenus && bookableMenus.length === 0) {
        await clearCustomerStateIfOwned(store, tenantId, userId!);
        await say(MSG_NO_ACTIVE_MENUS);
        return;
      }
      await store.setConversationState(tenantId, userId!, {
        flow: 'waitlist_register',
        step: STEP_ASK_NAME,
        data: {},
      });
      await send(textPromptCard(
        'キャンセル待ち登録（初回設定）',
        'お名前をメッセージで送信してください。（次回以降は入力不要になります）',
        'お名前を入力してください',
      ));
    }

    async function buildProfileUpdateInput(
      current: WaitlistProfile,
      patch: Partial<WaitlistProfileInput>,
    ): Promise<WaitlistProfileInput> {
      const customerName = patch.customerName ?? current.customerName;
      const visitType = patch.visitType ?? current.visitType;
      if (patch.menuId !== undefined) {
        return { customerName, visitType, menuId: patch.menuId };
      }
      if (patch.freeTextMenu !== undefined) {
        return { customerName, visitType, freeTextMenu: patch.freeTextMenu };
      }
      if (current.menuId !== undefined) {
        return { customerName, visitType, menuId: current.menuId };
      }
      return { customerName, visitType, freeTextMenu: current.freeTextMenu };
    }

    // 1. Postback events
    if (event.eventType === 'postback') {
      if (!isWaitlistCustomerEvent(event)) return false;
      const parameters = new URLSearchParams(event.postbackData);
      const action = parameters.get('action') ?? '';

      if (action === ACTION_CANCEL_FLOW) {
        await clearCustomerStateIfOwned(store, tenantId, userId);
        await say(MSG_FLOW_CANCELLED);
        return true;
      }

      if (action === WAITLIST_REGISTER_ACTION) {
        const profile = await store.getWaitlistProfile(tenantId, userId);
        if (!profile) {
          await startInitialRegistration();
          return true;
        }
        await clearCustomerStateIfOwned(store, tenantId, userId);
        await showProfileConfirmationOrRepair(
          profile,
          'キャンセル待ち登録',
          '保存済みのプロフィールで登録します。ご希望の日付をお選びください。',
        );
        return true;
      }

      if (action === WAITLIST_MANAGE_ACTION) {
        await clearCustomerStateIfOwned(store, tenantId, userId);
        const [waitlists, profile, menuMode] = await Promise.all([
          store.listWaitlistsByUser(tenantId, userId, { status: 'waiting' }),
          store.getWaitlistProfile(tenantId, userId),
          loadStoreMenuMode(store, tenantId),
        ]);
        const menuCache = new Map<string, Menu | undefined>();
        const profileTreatmentLabel = profile
          ? await resolveTreatmentLabel(store, tenantId, profile, menuCache)
          : undefined;
        const hasStoreMenus = menuMode.hasRegisteredMenus;

        if (waitlists.length === 0) {
          await send(emptyWaitlistCard(profile, profileTreatmentLabel, hasStoreMenus));
          return true;
        }

        const items = await Promise.all(waitlists.map(async (entry) => ({
          entry,
          treatmentLabel: await resolveTreatmentLabel(store, tenantId, entry, menuCache),
        })));
        await send(waitlistListCard(items, waitlists.length, profile, profileTreatmentLabel, hasStoreMenus));
        return true;
      }

      if (action === ACTION_CANCEL_ENTRY) {
        const waitlistId = parameters.get('waitlistId');
        if (!isScheduleDocumentId(waitlistId)) {
          await say(MSG_ENTRY_NOT_FOUND);
          return true;
        }
        const result = await store.cancelWaitlist(tenantId, { waitlistId, userId });
        if (result.status === 'cancelled') {
          await send(cancelEntryResultCard('キャンセル待ちを解除しました。'));
          return true;
        }
        if (result.status === 'already_cancelled') {
          await send(cancelEntryResultCard('このキャンセル待ちはすでに解除されています。'));
          return true;
        }
        await say(MSG_ENTRY_NOT_FOUND);
        return true;
      }

      if (action === ACTION_EDIT_PROFILE) {
        const profile = await store.getWaitlistProfile(tenantId, userId);
        if (!profile) {
          await startInitialRegistration();
          return true;
        }
        await clearCustomerStateIfOwned(store, tenantId, userId);
        const menuMode = await loadStoreMenuMode(store, tenantId);
        const menuCache = new Map<string, Menu | undefined>();
        const treatmentLabel = await resolveTreatmentLabel(store, tenantId, profile, menuCache);
        await send(profileEditMenuCard(profile, treatmentLabel, menuMode.hasRegisteredMenus));
        return true;
      }

      if (action === ACTION_EDIT_NAME) {
        const profile = await store.getWaitlistProfile(tenantId, userId);
        if (!profile) {
          await startInitialRegistration();
          return true;
        }
        await store.setConversationState(tenantId, userId, {
          flow: 'waitlist_profile_edit',
          step: STEP_ASK_NAME,
          data: {
            customerName: profile.customerName,
            visitType: profile.visitType,
            ...(profile.menuId !== undefined ? { menuId: profile.menuId } : {}),
            ...(profile.freeTextMenu !== undefined ? { freeTextMenu: profile.freeTextMenu } : {}),
          },
        });
        await send(textPromptCard(
          'お名前の変更',
          '新しいお名前をメッセージで送信してください。',
          '新しいお名前を入力してください',
        ));
        return true;
      }

      if (action === ACTION_EDIT_MENU) {
        const profile = await store.getWaitlistProfile(tenantId, userId);
        if (!profile) {
          await startInitialRegistration();
          return true;
        }
        const { hasRegisteredMenus } = await loadStoreMenuMode(store, tenantId);
        await promptMenuOrFreeTextForEdit(
          profile,
          hasRegisteredMenus
            ? '変更後のご希望のメニューをお選びください。'
            : '変更後のご希望の施術内容をメッセージで送信してください。',
        );
        return true;
      }

      if (action === ACTION_EDIT_VISIT_TYPE) {
        const profile = await store.getWaitlistProfile(tenantId, userId);
        if (!profile) {
          await startInitialRegistration();
          return true;
        }
        await store.setConversationState(tenantId, userId, {
          flow: 'waitlist_profile_edit',
          step: STEP_SELECT_VISIT_TYPE,
          data: {
            customerName: profile.customerName,
            visitType: profile.visitType,
            ...(profile.menuId !== undefined ? { menuId: profile.menuId } : {}),
            ...(profile.freeTextMenu !== undefined ? { freeTextMenu: profile.freeTextMenu } : {}),
          },
        });
        await send(visitTypeSelectionCard('変更後のご来店区分をお選びください。'));
        return true;
      }

      if (action === ACTION_SELECT_MENU) {
        const state = await store.getConversationState(tenantId, userId);
        if (!state || !isCustomerFlow(state.flow) || state.step !== STEP_SELECT_MENU) {
          await clearCustomerStateIfOwned(store, tenantId, userId);
          await say(MSG_SESSION_EXPIRED);
          return true;
        }
        const menuId = parameters.get('menuId');
        const { hasRegisteredMenus, bookableMenus, bookableMenuById } = await loadStoreMenuMode(store, tenantId);
        if (!hasRegisteredMenus || bookableMenus.length === 0) {
          await clearCustomerStateIfOwned(store, tenantId, userId);
          await say(MSG_NO_ACTIVE_MENUS);
          return true;
        }
        const selectedMenu = isScheduleDocumentId(menuId) ? bookableMenuById.get(menuId) : undefined;
        if (!selectedMenu) {
          await send(menuSelectionCard(bookableMenus, '選択したメニューは現在受付できません。もう一度お選びください。'));
          return true;
        }

        if (state.flow === 'waitlist_register') {
          const customerName = state.data.customerName;
          if (!customerName) {
            await clearCustomerStateIfOwned(store, tenantId, userId);
            await say(MSG_SESSION_EXPIRED);
            return true;
          }
          await store.setConversationState(tenantId, userId, {
            flow: 'waitlist_register',
            step: STEP_SELECT_VISIT_TYPE,
            data: { customerName, menuId: selectedMenu.id },
          });
          await send(visitTypeSelectionCard('当店のご利用は初めてですか？'));
          return true;
        }

        // waitlist_profile_edit
        const currentProfile = await store.getWaitlistProfile(tenantId, userId);
        if (!currentProfile) {
          await clearCustomerStateIfOwned(store, tenantId, userId);
          await say(MSG_PROFILE_REQUIRED);
          return true;
        }
        const updated = await store.upsertWaitlistProfile(
          tenantId,
          userId,
          await buildProfileUpdateInput(currentProfile, { menuId: selectedMenu.id }),
        );
        await clearCustomerStateIfOwned(store, tenantId, userId);
        await send(profileConfirmAndDateCard(
          'プロフィールを更新しました',
          'ご希望の日付をお選びください。',
          updated,
          selectedMenu.name,
          true,
          range,
        ));
        return true;
      }

      if (action === ACTION_SELECT_VISIT_TYPE) {
        const state = await store.getConversationState(tenantId, userId);
        if (!state || !isCustomerFlow(state.flow) || state.step !== STEP_SELECT_VISIT_TYPE) {
          await clearCustomerStateIfOwned(store, tenantId, userId);
          await say(MSG_SESSION_EXPIRED);
          return true;
        }
        const visitType = parameters.get('visitType');
        if (!isCustomerVisitType(visitType)) {
          await send(visitTypeSelectionCard('下のボタンから新規・再来をお選びください。'));
          return true;
        }

        if (state.flow === 'waitlist_register') {
          const { customerName, menuId, freeTextMenu } = state.data;
          if (!customerName || (menuId === undefined && freeTextMenu === undefined)) {
            await clearCustomerStateIfOwned(store, tenantId, userId);
            await say(MSG_SESSION_EXPIRED);
            return true;
          }
          if (menuId !== undefined) {
            const menu = await store.getMenu(tenantId, menuId);
            if (!isBookableMenu(menu)) {
              const { bookableMenus } = await loadStoreMenuMode(store, tenantId);
              if (bookableMenus.length === 0) {
                await clearCustomerStateIfOwned(store, tenantId, userId);
                await say(MSG_NO_ACTIVE_MENUS);
                return true;
              }
              await store.setConversationState(tenantId, userId, {
                flow: 'waitlist_register',
                step: STEP_SELECT_MENU,
                data: { customerName },
              });
              await send(menuSelectionCard(bookableMenus, '選択したメニューは現在受付できません。もう一度お選びください。'));
              return true;
            }
          }

          const profileInput: WaitlistProfileInput = menuId !== undefined
            ? { customerName, visitType, menuId }
            : { customerName, visitType, freeTextMenu };
          const savedProfile = await store.upsertWaitlistProfile(tenantId, userId, profileInput);
          const nextData: ConversationStateData = {
            customerName: savedProfile.customerName,
            visitType: savedProfile.visitType,
            ...(savedProfile.menuId !== undefined ? { menuId: savedProfile.menuId } : {}),
            ...(savedProfile.freeTextMenu !== undefined ? { freeTextMenu: savedProfile.freeTextMenu } : {}),
          };
          await store.setConversationState(tenantId, userId, {
            flow: 'waitlist_register',
            step: STEP_SELECT_DATE,
            data: nextData,
          });

          const menuCache = new Map<string, Menu | undefined>();
          const treatmentLabel = await resolveTreatmentLabel(store, tenantId, savedProfile, menuCache);
          await send(profileConfirmAndDateCard(
            'プロフィールを保存しました',
            '最後にキャンセル待ちの希望日をお選びください。',
            savedProfile,
            treatmentLabel,
            savedProfile.menuId !== undefined,
            range,
          ));
          return true;
        }

        // waitlist_profile_edit
        const currentProfile = await store.getWaitlistProfile(tenantId, userId);
        if (!currentProfile) {
          await clearCustomerStateIfOwned(store, tenantId, userId);
          await say(MSG_PROFILE_REQUIRED);
          return true;
        }
        const updated = await store.upsertWaitlistProfile(
          tenantId,
          userId,
          await buildProfileUpdateInput(currentProfile, { visitType }),
        );
        await clearCustomerStateIfOwned(store, tenantId, userId);
        await showProfileConfirmationOrRepair(
          updated,
          'プロフィールを更新しました',
          'ご希望の日付をお選びください。',
          'ご来店区分を更新しました。',
        );
        return true;
      }

      if (action === ACTION_SELECT_DATE) {
        const targetDate = event.postbackDate;
        if (!isValidDate(targetDate)) {
          const profile = await store.getWaitlistProfile(tenantId, userId);
          if (profile) {
            await send(invalidDateRetryCard(range));
          } else {
            await say(MSG_INVALID_DATE);
          }
          return true;
        }

        const profile = await store.getWaitlistProfile(tenantId, userId);
        if (!profile) {
          await clearCustomerStateIfOwned(store, tenantId, userId);
          await say(MSG_PROFILE_REQUIRED);
          return true;
        }

        const { hasRegisteredMenus, bookableMenus, bookableMenuById } = await loadStoreMenuMode(store, tenantId);
        let treatmentLabel: string;
        let registerPayload: { menuId?: string; freeTextMenu?: string };

        if (hasRegisteredMenus) {
          if (bookableMenus.length === 0) {
            await clearCustomerStateIfOwned(store, tenantId, userId);
            await say(MSG_NO_ACTIVE_MENUS);
            return true;
          }
          const matchedMenu = profile.menuId ? bookableMenuById.get(profile.menuId) : undefined;
          if (!matchedMenu) {
            const repairPrompt = profile.menuId
              ? '保存済みのメニューが現在受付対象外のため、ご希望のメニューを選び直してください。'
              : '店舗のメニューからご希望のメニューをお選びください。';
            await promptMenuOrFreeTextForEdit(profile, repairPrompt);
            return true;
          }
          treatmentLabel = matchedMenu.name;
          registerPayload = { menuId: matchedMenu.id };
        } else {
          if (!profile.freeTextMenu) {
            await promptMenuOrFreeTextForEdit(
              profile,
              'ご希望の施術内容をメッセージで送信してください。',
            );
            return true;
          }
          treatmentLabel = profile.freeTextMenu;
          registerPayload = { freeTextMenu: profile.freeTextMenu };
        }

        const waitlistId = 'waitlist-' + createHash('sha256').update(eventId).digest('hex');
        const result = await store.registerWaitlist(tenantId, {
          waitlistId,
          targetDate,
          userId,
          ...registerPayload,
        });
        await clearCustomerStateIfOwned(store, tenantId, userId);

        if (result.status === 'registered') {
          await send(registrationResultCard(
            'キャンセル待ちを登録しました',
            '空きが出たら LINE でお知らせします。',
            targetDate,
            profile,
            treatmentLabel,
            hasRegisteredMenus,
            range,
          ));
          return true;
        }
        if (result.status === 'already_waiting') {
          await send(registrationResultCard(
            'すでに登録済みです',
            '同じ条件のキャンセル待ちはすでに登録されています。',
            targetDate,
            profile,
            treatmentLabel,
            hasRegisteredMenus,
            range,
          ));
          return true;
        }
        if (result.status === 'invalid_date') {
          await send(invalidDateRetryCard(range));
          return true;
        }
        await say(MSG_UNAVAILABLE);
        return true;
      }

      return false;
    }

    // 2. Message events (only consumed when an active waitlist customer conversation state exists)
    if (event.eventType === 'message') {
      const state = await store.getConversationState(tenantId, userId);
      if (!state || !isCustomerFlow(state.flow)) return false;

      if (typeof event.text !== 'string') {
        if (state.step === STEP_ASK_NAME) {
          await send(textPromptCard(
            'お名前の入力',
            'お名前はテキストメッセージで送信してください。',
            'お名前をテキストで入力してください',
          ));
          return true;
        }
        if (state.step === STEP_ASK_FREE_TEXT_MENU) {
          await send(textPromptCard(
            'ご希望の施術内容を入力',
            'ご希望の施術内容はテキストメッセージで送信してください。',
            'ご希望の施術内容をテキストで入力してください',
          ));
          return true;
        }
        await send(textPromptCard(
          'ボタンから選択してください',
          '直前のメッセージのボタンから選択してください。操作を中止する場合は下のボタンを押してください。',
          'ボタンから選択してください',
        ));
        return true;
      }

      if (state.step === STEP_ASK_NAME) {
        const customerName = normalizeTextInput(event.text, MAX_CUSTOMER_NAME_LENGTH);
        if (!customerName) {
          await store.setConversationState(tenantId, userId, {
            flow: state.flow,
            step: STEP_ASK_NAME,
            data: state.data,
          });
          await send(textPromptCard(
            'お名前の入力',
            `お名前は1〜${MAX_CUSTOMER_NAME_LENGTH}文字で入力してください。もう一度送信してください。`,
            'お名前をもう一度入力してください',
          ));
          return true;
        }

        if (state.flow === 'waitlist_register') {
          const { hasRegisteredMenus, bookableMenus } = await loadStoreMenuMode(store, tenantId);
          if (hasRegisteredMenus) {
            if (bookableMenus.length === 0) {
              await clearCustomerStateIfOwned(store, tenantId, userId);
              await say(MSG_NO_ACTIVE_MENUS);
              return true;
            }
            await store.setConversationState(tenantId, userId, {
              flow: 'waitlist_register',
              step: STEP_SELECT_MENU,
              data: { customerName },
            });
            await send(menuSelectionCard(bookableMenus, 'ご希望のメニューをお選びください。'));
            return true;
          }

          await store.setConversationState(tenantId, userId, {
            flow: 'waitlist_register',
            step: STEP_ASK_FREE_TEXT_MENU,
            data: { customerName },
          });
          await send(textPromptCard(
            'ご希望の施術内容を入力',
            'ご希望の施術内容をメッセージで送信してください。（例：カットとカラー、前髪カット など）',
            'ご希望の施術内容を入力してください',
          ));
          return true;
        }

        // waitlist_profile_edit: update customerName on saved profile
        const currentProfile = await store.getWaitlistProfile(tenantId, userId);
        if (!currentProfile) {
          await clearCustomerStateIfOwned(store, tenantId, userId);
          await say(MSG_PROFILE_REQUIRED);
          return true;
        }
        const updated = await store.upsertWaitlistProfile(
          tenantId,
          userId,
          await buildProfileUpdateInput(currentProfile, { customerName }),
        );
        await clearCustomerStateIfOwned(store, tenantId, userId);
        await showProfileConfirmationOrRepair(
          updated,
          'プロフィールを更新しました',
          'ご希望の日付をお選びください。',
          'お名前を更新しました。',
        );
        return true;
      }

      if (state.step === STEP_ASK_FREE_TEXT_MENU) {
        const freeTextMenu = normalizeTextInput(event.text, MAX_FREE_TEXT_MENU_LENGTH);
        if (!freeTextMenu) {
          await store.setConversationState(tenantId, userId, {
            flow: state.flow,
            step: STEP_ASK_FREE_TEXT_MENU,
            data: state.data,
          });
          await send(textPromptCard(
            'ご希望の施術内容を入力',
            `ご希望の施術内容は1〜${MAX_FREE_TEXT_MENU_LENGTH}文字で入力してください。もう一度送信してください。`,
            'ご希望の施術内容をもう一度入力してください',
          ));
          return true;
        }

        if (state.flow === 'waitlist_register') {
          const customerName = state.data.customerName;
          if (!customerName) {
            await clearCustomerStateIfOwned(store, tenantId, userId);
            await say(MSG_SESSION_EXPIRED);
            return true;
          }
          await store.setConversationState(tenantId, userId, {
            flow: 'waitlist_register',
            step: STEP_SELECT_VISIT_TYPE,
            data: { customerName, freeTextMenu },
          });
          await send(visitTypeSelectionCard('当店のご利用は初めてですか？'));
          return true;
        }

        // waitlist_profile_edit: update freeTextMenu on saved profile
        const currentProfile = await store.getWaitlistProfile(tenantId, userId);
        if (!currentProfile) {
          await clearCustomerStateIfOwned(store, tenantId, userId);
          await say(MSG_PROFILE_REQUIRED);
          return true;
        }
        const updated = await store.upsertWaitlistProfile(
          tenantId,
          userId,
          await buildProfileUpdateInput(currentProfile, { freeTextMenu }),
        );
        await clearCustomerStateIfOwned(store, tenantId, userId);
        await send(profileConfirmAndDateCard(
          'プロフィールを更新しました',
          'ご希望の日付をお選びください。',
          updated,
          freeTextMenu,
          false,
          range,
        ));
        return true;
      }

      if (state.step === STEP_SELECT_MENU) {
        const { bookableMenus } = await loadStoreMenuMode(store, tenantId);
        if (bookableMenus.length === 0) {
          await clearCustomerStateIfOwned(store, tenantId, userId);
          await say(MSG_NO_ACTIVE_MENUS);
          return true;
        }
        await send(menuSelectionCard(bookableMenus, '下のボタンからメニューをお選びください。'));
        return true;
      }

      if (state.step === STEP_SELECT_VISIT_TYPE) {
        await send(visitTypeSelectionCard('下のボタンから新規・再来をお選びください。'));
        return true;
      }

      if (state.step === STEP_SELECT_DATE) {
        const profile = await store.getWaitlistProfile(tenantId, userId);
        if (profile) {
          await showProfileConfirmationOrRepair(
            profile,
            '希望日を選択してください',
            '下の「希望日を選ぶ」ボタンから日付を選択してください。',
          );
          return true;
        }
        await clearCustomerStateIfOwned(store, tenantId, userId);
        await say(MSG_PROFILE_REQUIRED);
        return true;
      }

      await clearCustomerStateIfOwned(store, tenantId, userId);
      await say(MSG_SESSION_EXPIRED);
      return true;
    }

    return false;
  }

  return { handleEvent };
}
