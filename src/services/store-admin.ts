import { randomUUID } from 'node:crypto';
import {
  assertTenantId,
  DEFAULT_MENU_ID,
  DEFAULT_SLOT_DURATION_MINUTES,
  isScheduleDate,
  type AdminRepository,
  type DailyScheduleSummary,
  type Menu,
} from '../data/types.js';

export type StoreAdminErrorCode =
  | 'invalid_date' | 'invalid_time' | 'invalid_range' | 'invalid_duration'
  | 'too_many_slots' | 'invalid_menu_name' | 'invalid_menu_id';

export class StoreAdminError extends Error {
  constructor(readonly code: StoreAdminErrorCode, message: string) {
    super(message);
    this.name = 'StoreAdminError';
  }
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

export function createStoreAdmin({ getAdmin }: { getAdmin: () => AdminRepository }) {
  async function registerSlots(tenantId: string, { date, time, durationMinutes = DEFAULT_SLOT_DURATION_MINUTES }: SlotInput) {
    assertTenantId(tenantId);
    parseDate(date);
    if (!Number.isInteger(durationMinutes) || durationMinutes < 15 || durationMinutes > 480) {
      throw new StoreAdminError('invalid_duration', '枠長は 15〜480 分の整数で指定してください。');
    }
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
      const result = await admin.createSlotIfAbsent(tenantId, slotId(date, start), {
        startAt: jstDate(date, start), durationMinutes,
      });
      if (result.status === 'created') createdCount++;
    }
    return { createdCount, skippedCount: starts.length - createdCount };
  }

  async function addMenu(tenantId: string, input: AddMenuInput): Promise<{ status: 'created' | 'exists'; menuId: string; menu: Menu }> {
    assertTenantId(tenantId);
    const name = typeof input.name === 'string' ? input.name.trim() : '';
    if (name.length < 1 || name.length > 40) {
      throw new StoreAdminError('invalid_menu_name', 'メニュー名は前後の空白を除いて 1〜40 文字で指定してください。');
    }
    if (!Number.isInteger(input.durationMinutes) || input.durationMinutes < 15 || input.durationMinutes > 480) {
      throw new StoreAdminError('invalid_duration', '所要時間は 15〜480 分の整数で指定してください。');
    }
    const key = input.menuId ?? randomUUID();
    const suffix = key.startsWith('menu-') ? key.slice(5) : key;
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/.test(suffix) || suffix === DEFAULT_MENU_ID) {
      throw new StoreAdminError('invalid_menu_id', 'メニュー ID は安全な英数字・ハイフン・アンダースコアで指定してください。');
    }
    const menuId = `menu-${suffix}`;
    const menu = { name, durationMinutes: input.durationMinutes, active: true };
    const result = await getAdmin().createMenuIfAbsent(tenantId, menuId, menu);
    return { status: result.status, menuId, menu };
  }

  async function setMenuActive(tenantId: string, menuId: string, active: boolean) {
    assertTenantId(tenantId);
    return getAdmin().setMenuActive(tenantId, menuId, active);
  }

  async function setSlotBlocked(tenantId: string, id: string, blocked: boolean) {
    assertTenantId(tenantId);
    return getAdmin().setSlotBlocked(tenantId, id, blocked);
  }

  async function getDailyScheduleSummary(tenantId: string, date: string): Promise<DailyScheduleSummary> {
    assertTenantId(tenantId);
    parseDate(date);
    return getAdmin().getDailyScheduleSummary(tenantId, date);
  }

  return { registerSlots, addMenu, setMenuActive, setSlotBlocked, getDailyScheduleSummary };
}
