import { randomUUID } from 'node:crypto';
import {
  assertTenantId,
  DEFAULT_SLOT_DURATION_MINUTES,
  effectiveSlotDuration,
  hasRefillLeadTime,
  isAmountYen,
  isDuration,
  isScheduleDate,
  isScheduleDocumentId,
  REFILL_LEAD_MINUTES,
  type CloseSlotResult,
  type CreateSlotResult,
  type Menu,
  type MenuActiveResult,
  type MenuUpdatePatch,
  type ScheduledSlot,
  type SetSlotBlockedResult,
  type Slot,
  type SlotCloseReason,
  type StoredApplication,
} from '../data/types.js';

export const AUTO_CLOSE_BEFORE_START_MINUTES = REFILL_LEAD_MINUTES;

export type StoreAdminErrorCode =
  | 'invalid_date' | 'invalid_time' | 'invalid_range' | 'invalid_duration'
  | 'too_many_slots' | 'invalid_menu_name' | 'invalid_menu_id' | 'invalid_price' | 'slot_too_close';

export class StoreAdminError extends Error {
  constructor(readonly code: StoreAdminErrorCode, message: string) {
    super(message);
    this.name = 'StoreAdminError';
  }
}

export interface StoreAdminRepository {
  createMenuIfAbsent(tenantId: string, menuId: string, menu: Menu): Promise<{ status: 'created' | 'exists' }>;
  setMenuActive(tenantId: string, menuId: string, active: boolean): Promise<MenuActiveResult>;
  updateMenu?(tenantId: string, menuId: string, patch: MenuUpdatePatch): Promise<MenuActiveResult>;
  createSlotIfAbsent(tenantId: string, slotId: string, slot: Omit<Slot, 'status'>): Promise<CreateSlotResult>;
  setSlotBlocked(tenantId: string, slotId: string, blocked: boolean): Promise<SetSlotBlockedResult>;
  listSlotsByDate(tenantId: string, targetDate: string): Promise<ScheduledSlot[]>;
  getDailyScheduleSummary(tenantId: string, targetDate: string): Promise<{
    targetDate: string;
    slots: ScheduledSlot[];
    waitingCount: number;
  }>;
  closeSlot?(tenantId: string, options: { slotId: string; reason: SlotCloseReason }): Promise<CloseSlotResult>;
  listApplicationsBySlot?(tenantId: string, slotId: string): Promise<StoredApplication[]>;
}

export interface SlotCreatedEvent {
  tenantId: string;
  slotId: string;
  startAt: Date;
  durationMinutes: number;
  autoCloseAt: Date;
}

export interface SlotCancelledEvent {
  tenantId: string;
  slotId: string;
  slot: Slot;
  applications: StoredApplication[];
  reason: SlotCloseReason;
}

export interface StoreAdminOptions {
  getAdmin: () => StoreAdminRepository;
  now?: () => Date;
  onSlotCreated?: (event: SlotCreatedEvent) => Promise<void> | void;
  onSlotCancelled?: (event: SlotCancelledEvent) => Promise<void> | void;
}

export interface RegisterSlotInput {
  date: string;
  time: string;
  durationMinutes?: number;
  ignoreDurationFilter?: boolean;
  requireLeadTime?: boolean;
}

export interface RegisterSlotResult {
  status: 'created' | 'exists';
  slotId: string;
  startAt: Date;
  durationMinutes: number;
  ignoreDurationFilter: boolean;
  autoCloseAt: Date;
}

interface SlotInput {
  date: string;
  time: string;
  durationMinutes?: number;
}

interface AddMenuInput {
  name: string;
  durationMinutes: number;
  /** Stable caller supplied key for safe retries. A `menu-` prefix is added when omitted. */
  menuId?: string;
  priceYen?: number | null;
}

export interface DailySlotStatus {
  slot: ScheduledSlot;
  applications: StoredApplication[];
  activeApplicationCount: number;
  approvedApplication?: StoredApplication;
}

export interface DailySlotSummary {
  targetDate: string;
  slots: ScheduledSlot[];
  slotStatuses: DailySlotStatus[];
  waitingCount: number;
  openCount: number;
  reservedCount: number;
  blockedCount: number;
  closedCount: number;
  totalApplicationCount: number;
  reviewingApplicationCount: number;
  queuedApplicationCount: number;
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

export function computeSlotAutoCloseAt(startAt: Date, leadMinutes = AUTO_CLOSE_BEFORE_START_MINUTES): Date {
  return new Date(startAt.getTime() - leadMinutes * 60_000);
}

export function formatSlotTimeRange(startAt: Date | undefined, durationMinutes?: number): string {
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

export function formatSlotClosedApplicantMessage(
  slot: Pick<Slot, 'startAt' | 'durationMinutes'>,
): string {
  return [
    '【キャンセル枠の募集終了のお知らせ】',
    `日時：${formatSlotTimeRange(slot.startAt, effectiveSlotDuration(slot))}`,
    'ご応募いただいたキャンセル枠は、埋まりましたため募集を終了いたしました。',
    'また空きが出た際にご案内いたします。',
  ].join('\n');
}

export function formatSlotAutoClosedStaffMessage(
  slot: Pick<Slot, 'startAt' | 'durationMinutes'>,
): string {
  return [
    '【キャンセル枠の募集が終了しました】',
    `日時：${formatSlotTimeRange(slot.startAt, effectiveSlotDuration(slot))}`,
    '開始1時間前の自動締切となり、誰も決まらず募集が終わりました。',
  ].join('\n');
}

function parseDate(date: string): [number, number, number] {
  if (!isScheduleDate(date)) throw new StoreAdminError('invalid_date', '日付は実在する YYYY-MM-DD 形式で指定してください。');
  return [Number(date.slice(0, 4)), Number(date.slice(5, 7)), Number(date.slice(8, 10))];
}

function parseTime(value: string): number {
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(value)) {
    throw new StoreAdminError('invalid_time', '時刻は HH:MM 形式で指定してください。');
  }
  return Number(value.slice(0, 2)) * 60 + Number(value.slice(3, 5));
}

function jstDate(date: string, minutes: number): Date {
  const [year, month, day] = parseDate(date);
  return new Date(Date.UTC(year, month - 1, day, Math.floor(minutes / 60) - 9, minutes % 60));
}

function slotId(date: string, minutes: number): string {
  return `slot-${date.replaceAll('-', '')}-${String(Math.floor(minutes / 60)).padStart(2, '0')}${String(minutes % 60).padStart(2, '0')}`;
}

function validateDuration(durationMinutes: number, message: string): void {
  if (!Number.isInteger(durationMinutes) || durationMinutes < 15 || durationMinutes > 480) {
    throw new StoreAdminError('invalid_duration', message);
  }
}

export function parseSlotRegistrationSpec(
  {
    date,
    time,
    durationMinutes = DEFAULT_SLOT_DURATION_MINUTES,
  }: {
    date: string;
    time: string;
    durationMinutes?: number;
  },
  options: { now?: Date; requireLeadTime?: boolean } = {},
): { slotId: string; startAt: Date; durationMinutes: number; autoCloseAt: Date } {
  parseDate(date);
  validateDuration(durationMinutes, '枠長は 15〜480 分の整数で指定してください。');
  const startMinutes = parseTime(time);
  const startAt = jstDate(date, startMinutes);
  if (
    options.requireLeadTime !== false &&
    !hasRefillLeadTime(startAt, options.now ?? new Date(), AUTO_CLOSE_BEFORE_START_MINUTES)
  ) {
    throw new StoreAdminError(
      'slot_too_close',
      '開始時刻の1時間前を過ぎているため登録できません。現在時刻から1時間以上先の日時を指定してください。',
    );
  }
  const id = slotId(date, startMinutes);
  const autoCloseAt = computeSlotAutoCloseAt(startAt);
  return { slotId: id, startAt, durationMinutes, autoCloseAt };
}

export function createStoreAdmin({
  getAdmin,
  now = () => new Date(),
  onSlotCreated,
  onSlotCancelled,
}: StoreAdminOptions) {
  async function registerSlot(
    tenantId: string,
    {
      date,
      time,
      durationMinutes = DEFAULT_SLOT_DURATION_MINUTES,
      ignoreDurationFilter = false,
      requireLeadTime = true,
    }: RegisterSlotInput,
  ): Promise<RegisterSlotResult> {
    assertTenantId(tenantId);
    if (typeof ignoreDurationFilter !== 'boolean') {
      throw new TypeError('ignoreDurationFilter must be a boolean');
    }
    const spec = parseSlotRegistrationSpec(
      { date, time, durationMinutes },
      { now: now(), requireLeadTime },
    );
    const result = await getAdmin().createSlotIfAbsent(tenantId, spec.slotId, {
      startAt: spec.startAt,
      durationMinutes: spec.durationMinutes,
      ...(ignoreDurationFilter && { ignoreDurationFilter: true }),
    });
    if (result.status === 'created' && onSlotCreated) {
      await onSlotCreated({
        tenantId,
        slotId: spec.slotId,
        startAt: spec.startAt,
        durationMinutes: spec.durationMinutes,
        autoCloseAt: spec.autoCloseAt,
      });
    }
    return {
      status: result.status,
      slotId: spec.slotId,
      startAt: spec.startAt,
      durationMinutes: spec.durationMinutes,
      ignoreDurationFilter,
      autoCloseAt: spec.autoCloseAt,
    };
  }

  async function registerSlots(tenantId: string, { date, time, durationMinutes = DEFAULT_SLOT_DURATION_MINUTES }: SlotInput) {
    assertTenantId(tenantId);
    parseDate(date);
    validateDuration(durationMinutes, '枠長は 15〜480 分の整数で指定してください。');
    const range = /^(\d{2}:\d{2})-(\d{2}:\d{2})$/.exec(time);
    const starts: number[] = [];
    if (range) {
      const start = parseTime(range[1]!);
      const end = parseTime(range[2]!);
      if (start >= end) throw new StoreAdminError('invalid_range', '時間帯は開始時刻より後の終了時刻を指定してください。');
      for (let value = start; value + durationMinutes <= end; value += durationMinutes) starts.push(value);
    } else {
      if (time.includes('-')) throw new StoreAdminError('invalid_time', '時刻は HH:MM または HH:MM-HH:MM 形式で指定してください。');
      starts.push(parseTime(time));
    }
    if (starts.length > 48) throw new StoreAdminError('too_many_slots', '一度に登録できる枠は 48 件までです。');
    const admin = getAdmin();
    let createdCount = 0;
    for (const start of starts) {
      const id = slotId(date, start);
      const startAt = jstDate(date, start);
      const result = await admin.createSlotIfAbsent(tenantId, id, {
        startAt, durationMinutes,
      });
      if (result.status === 'created') {
        createdCount++;
        if (onSlotCreated) {
          await onSlotCreated({
            tenantId,
            slotId: id,
            startAt,
            durationMinutes,
            autoCloseAt: computeSlotAutoCloseAt(startAt),
          });
        }
      }
    }
    return { createdCount, skippedCount: starts.length - createdCount };
  }

  async function closeSlotWithReason(
    tenantId: string,
    id: string,
    reason: SlotCloseReason,
  ): Promise<CloseSlotResult> {
    assertTenantId(tenantId);
    if (!isScheduleDocumentId(id)) return { status: 'not_found' };
    const admin = getAdmin();
    if (!admin.closeSlot) {
      throw new Error('Repository does not support closeSlot');
    }
    const result = await admin.closeSlot(tenantId, { slotId: id, reason });
    if (result.status === 'closed' && onSlotCancelled) {
      await onSlotCancelled({
        tenantId,
        slotId: id,
        slot: result.slot,
        applications: result.applications,
        reason,
      });
    }
    return result;
  }

  async function cancelSlot(tenantId: string, id: string): Promise<CloseSlotResult> {
    return closeSlotWithReason(tenantId, id, 'staff_cancelled');
  }

  async function autoCloseSlot(tenantId: string, id: string): Promise<CloseSlotResult> {
    return closeSlotWithReason(tenantId, id, 'auto_closed');
  }

  async function addMenu(tenantId: string, input: AddMenuInput): Promise<{ status: 'created' | 'exists'; menuId: string; menu: Menu }> {
    assertTenantId(tenantId);
    const name = typeof input.name === 'string' ? input.name.trim() : '';
    if (name.length < 1 || name.length > 40) {
      throw new StoreAdminError('invalid_menu_name', 'メニュー名は前後の空白を除いて 1〜40 文字で指定してください。');
    }
    validateDuration(input.durationMinutes, '所要時間は 15〜480 分の整数で指定してください。');
    if (input.priceYen !== undefined && input.priceYen !== null && !isAmountYen(input.priceYen)) {
      throw new StoreAdminError('invalid_price', '単価は 0〜1,000,000 円の整数で指定してください。');
    }
    const key = input.menuId ?? randomUUID();
    const suffix = key.startsWith('menu-') ? key.slice(5) : key;
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/.test(suffix)) {
      throw new StoreAdminError('invalid_menu_id', 'メニュー ID は安全な英数字・ハイフン・アンダースコアで指定してください。');
    }
    const menuId = `menu-${suffix}`;
    const menu: Menu = {
      name,
      durationMinutes: input.durationMinutes,
      active: true,
      ...(typeof input.priceYen === 'number' && { priceYen: input.priceYen }),
    };
    const result = await getAdmin().createMenuIfAbsent(tenantId, menuId, menu);
    return { status: result.status, menuId, menu };
  }

  async function setMenuActive(tenantId: string, menuId: string, active: boolean) {
    assertTenantId(tenantId);
    return getAdmin().setMenuActive(tenantId, menuId, active);
  }

  async function updateMenu(tenantId: string, menuId: string, patch: MenuUpdatePatch): Promise<MenuActiveResult> {
    assertTenantId(tenantId);
    if (patch.priceYen !== undefined && patch.priceYen !== null && !isAmountYen(patch.priceYen)) {
      throw new StoreAdminError('invalid_price', '単価は 0〜1,000,000 円の整数で指定してください。');
    }
    const admin = getAdmin();
    if (admin.updateMenu) {
      return admin.updateMenu(tenantId, menuId, patch);
    }
    if (patch.priceYen === undefined && patch.active !== undefined) {
      return admin.setMenuActive(tenantId, menuId, patch.active);
    }
    throw new Error('Repository does not support updateMenu');
  }

  async function setSlotBlocked(tenantId: string, id: string, blocked: boolean) {
    assertTenantId(tenantId);
    return getAdmin().setSlotBlocked(tenantId, id, blocked);
  }

  async function getDailyScheduleSummary(tenantId: string, date: string): Promise<DailySlotSummary> {
    assertTenantId(tenantId);
    parseDate(date);
    const admin = getAdmin();
    const raw = await admin.getDailyScheduleSummary(tenantId, date);
    const slotStatuses: DailySlotStatus[] = await Promise.all(
      raw.slots.map(async (slot) => {
        const applications = admin.listApplicationsBySlot
          ? await admin.listApplicationsBySlot(tenantId, slot.id)
          : [];
        const activeApplicationCount = applications.filter(
          (app) => app.status === 'reviewing' || app.status === 'queued',
        ).length;
        const approvedApplication = applications.find((app) => app.status === 'approved');
        return { slot, applications, activeApplicationCount, ...(approvedApplication && { approvedApplication }) };
      }),
    );

    let openCount = 0;
    let reservedCount = 0;
    let blockedCount = 0;
    let closedCount = 0;
    let totalApplicationCount = 0;
    let reviewingApplicationCount = 0;
    let queuedApplicationCount = 0;

    for (const { slot, applications } of slotStatuses) {
      if (slot.status === 'open') openCount++;
      else if (slot.status === 'reserved') reservedCount++;
      else if (slot.status === 'blocked') blockedCount++;
      else if (slot.status === 'closed') closedCount++;
      totalApplicationCount += applications.length;
      for (const app of applications) {
        if (app.status === 'reviewing') reviewingApplicationCount++;
        else if (app.status === 'queued') queuedApplicationCount++;
      }
    }

    return {
      targetDate: raw.targetDate,
      slots: raw.slots,
      slotStatuses,
      waitingCount: raw.waitingCount,
      openCount,
      reservedCount,
      blockedCount,
      closedCount,
      totalApplicationCount,
      reviewingApplicationCount,
      queuedApplicationCount,
    };
  }

  return {
    registerSlot,
    registerSlots,
    cancelSlot,
    autoCloseSlot,
    addMenu,
    setMenuActive,
    updateMenu,
    setSlotBlocked,
    getDailyScheduleSummary,
  };
}
