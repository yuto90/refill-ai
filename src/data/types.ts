export function isTenantId(tenantId: unknown): tenantId is string {
  return typeof tenantId === 'string' && /^[a-z][a-z0-9-]{0,47}(?![\s\S])/.test(tenantId);
}

export function assertTenantId(tenantId: unknown): asserts tenantId is string {
  if (!isTenantId(tenantId)) {
    throw new TypeError('Invalid tenantId');
  }
}

export function isWebhookEventId(value: unknown): value is string {
  return typeof value === 'string' && /^[\x21-\x7e]{1,1500}(?![\s\S])/.test(value) &&
    !value.includes('/') && !value.includes(',') && value !== '.' && value !== '..' &&
    !(value.startsWith('__') && value.endsWith('__'));
}

export interface WebhookEventData {
  eventType: string;
  userId?: string;
  replyToken?: string;
  text?: string;
  postbackData?: string;
  postbackDate?: string;
}

export interface WebhookEvent extends WebhookEventData {
  status: 'queued' | 'processed';
  createdAt: Date;
  expiresAt: Date;
  processedAt?: Date;
}

export interface Menu {
  name: string;
  durationMinutes: number;
  active?: boolean;
}

export interface StoredMenu extends Menu {
  id: string;
}

export interface Slot {
  status: 'open' | 'reserved' | 'blocked';
  startAt?: Date;
  label?: string;
  durationMinutes?: number;
}

export interface Reservation {
  slotId: string;
  userId?: string;
  menuId?: string;
  status?: 'confirmed' | 'cancelled';
  bookedStartAt?: Date;
  reminderSentAt?: Date;
  reminderSentForStartAt?: Date;
  reminderLeaseUntil?: Date;
  reminderLeaseToken?: string;
}

export interface DayBeforeReminderTarget {
  tenantId: string;
  reservationId: string;
  slotId: string;
  userId?: string;
  startAt: Date;
  durationMinutes: number;
  menuName: string;
}

export type AcquireDayBeforeReminderResult =
  | {
      status: 'acquired';
      leaseToken: string;
      userId: string;
      slotId: string;
      startAt: Date;
      durationMinutes: number;
      menuName: string;
    }
  | { status: 'already_sent' | 'in_progress' | 'not_eligible' };

export interface DayBeforeReminderRepository {
  listTenantIds(): Promise<string[]>;
  listDayBeforeReminderTargets(tenantId: string, targetDate: string): Promise<DayBeforeReminderTarget[]>;
  acquireDayBeforeReminder(
    tenantId: string,
    reservationId: string,
    options: { expectedStartAt: Date; leaseMs?: number },
  ): Promise<AcquireDayBeforeReminderResult>;
  completeDayBeforeReminder(
    tenantId: string,
    reservationId: string,
    options: { leaseToken: string; sentForStartAt: Date },
  ): Promise<boolean>;
  releaseDayBeforeReminder(
    tenantId: string,
    reservationId: string,
    options: { leaseToken: string },
  ): Promise<void>;
}

export interface Waitlist {
  slotId?: string;
  targetDate?: string;
  userId?: string;
  menuId?: string;
  status?: 'waiting' | 'converted' | 'cancelled';
  createdAt?: Date;
}

export interface StoredWaitlist extends Waitlist {
  id: string;
}

export type WaitlistRegistration = Waitlist & ({ slotId: string } | { targetDate: string });

export interface WaitlistMatchOptions {
  slotId: string;
  targetDate: string;
  slotDurationMinutes: number;
  excludeUserId?: string;
  limit?: number;
}

export interface OpenSlotOptions {
  after: Date;
  limit: number;
  minDurationMinutes?: number;
  targetDate?: string;
}

export type ClaimOpenSlotResult =
  | { status: 'reserved'; reservationId: string }
  | { status: 'already_taken' }
  | { status: 'not_found' };

export interface ScheduledSlot extends Slot {
  id: string;
  startAt: Date;
}

export interface DailyReservation extends Reservation {
  id: string;
  startAt: Date;
  menuName: string;
}

export interface DailyScheduleSummary {
  targetDate: string;
  slots: ScheduledSlot[];
  reservations: DailyReservation[];
  waitingCount: number;
}

export type MenuActiveResult = { status: 'updated'; menu: Menu } | { status: 'not_found' };
export type CreateSlotResult = { status: 'created' | 'exists' };
export type SetSlotBlockedResult = { status: 'updated' | 'unchanged' | 'reserved' | 'not_found' };

export interface AdminRepository {
  createMenuIfAbsent(tenantId: string, menuId: string, menu: Menu): Promise<{ status: 'created' | 'exists' }>;
  setMenuActive(tenantId: string, menuId: string, active: boolean): Promise<MenuActiveResult>;
  createSlotIfAbsent(tenantId: string, slotId: string, slot: Omit<Slot, 'status'>): Promise<CreateSlotResult>;
  setSlotBlocked(tenantId: string, slotId: string, blocked: boolean): Promise<SetSlotBlockedResult>;
  listSlotsByDate(tenantId: string, targetDate: string): Promise<ScheduledSlot[]>;
  getDailyScheduleSummary(tenantId: string, targetDate: string): Promise<DailyScheduleSummary>;
}

export interface ActiveReservation extends Reservation {
  id: string;
  slot: Slot;
  menu?: Menu;
}

export interface ReservationOwner {
  reservationId: string;
  userId: string;
}

export interface ScheduleRepository {
  findActiveReservationByUser(tenantId: string, userId: string, reservationId?: string): Promise<ActiveReservation | undefined>;
  listOpenSlots(tenantId: string, options: OpenSlotOptions): Promise<ScheduledSlot[]>;
  rescheduleReservation(tenantId: string, options: ReservationOwner & { newSlotId: string }): Promise<
    { status: 'rescheduled'; slot: ScheduledSlot } | { status: 'already_taken' | 'not_found' | 'duration_too_short' }
  >;
  cancelReservation(tenantId: string, options: ReservationOwner): Promise<
    { status: 'cancelled'; slotId: string } | { status: 'already_cancelled' | 'not_found' }
  >;
}

export interface BookingRepository extends Pick<ScheduleRepository, 'listOpenSlots'> {
  findUpcomingReservationByUser(tenantId: string, userId: string): Promise<ActiveReservation | undefined>;
  listMenus(tenantId: string): Promise<StoredMenu[]>;
  getMenu(tenantId: string, menuId: string): Promise<Menu | undefined>;
  getSlot(tenantId: string, slotId: string): Promise<Slot | undefined>;
  bookOpenSlot(tenantId: string, options: ReservationOwner & { slotId: string; menuId: string }): Promise<
    { status: 'reserved'; startAt: Date } |
    { status: 'already_has_reservation' | 'already_taken' | 'not_found' | 'duration_too_short' }
  >;
  registerWaitlist(tenantId: string, options: {
    waitlistId: string; targetDate: string; userId: string; menuId: string;
  }): Promise<{ status: 'registered' | 'already_waiting' | 'invalid_date' | 'not_found' }>;
}

export function isScheduleDate(value: unknown): value is string {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}(?![\s\S])/.test(value) &&
    Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;
}

export function isDuration(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0;
}

export const DEFAULT_SLOT_DURATION_MINUTES = 30;
export const DEFAULT_MENU_ID = '_default_30m';
export const DEFAULT_MENU_NAME = '通常予約（30分）';
export const DEFAULT_MENU: Readonly<Menu> = Object.freeze({
  name: DEFAULT_MENU_NAME,
  durationMinutes: DEFAULT_SLOT_DURATION_MINUTES,
});

export function effectiveSlotDuration(slot: Pick<Slot, 'durationMinutes'> | undefined): number | undefined {
  if (!slot) return undefined;
  if (slot.durationMinutes === undefined) return DEFAULT_SLOT_DURATION_MINUTES;
  return isDuration(slot.durationMinutes) ? slot.durationMinutes : undefined;
}

export function isBookableMenu(menu: Menu | undefined): menu is Menu {
  return menu !== undefined && menu.active !== false && isDuration(menu.durationMinutes);
}

export function isScheduleDocumentId(id: unknown): id is string {
  return typeof id === 'string' && id.length > 0 && !id.includes('/') &&
    id !== '.' && id !== '..' && !(id.startsWith('__') && id.endsWith('__')) &&
    Buffer.byteLength(id, 'utf8') <= 1500;
}

export const REFILL_LEAD_MINUTES = 60;

export function hasRefillLeadTime(startAt: Date | undefined, now: Date, minutes = REFILL_LEAD_MINUTES): startAt is Date {
  return startAt instanceof Date && startAt.getTime() - now.getTime() >= minutes * 60_000;
}

const targetDateFormat = new Intl.DateTimeFormat('sv-SE', { dateStyle: 'short', timeZone: 'Asia/Tokyo' });

export function refillTargetDate(startAt: Date): string {
  return targetDateFormat.format(startAt);
}

export type RefillClaimResult =
  | { status: 'reserved'; startAt: Date }
  | { status: 'already_taken' | 'not_found' | 'too_close' | 'duration_too_short' };

export interface RefillRecipient {
  userId: string;
  menuId: string;
  menuName: string;
}

export interface RefillDispatch {
  slotId: string;
  cancelledReservationId: string;
  recipients: RefillRecipient[];
  notifiedUserIds: string[];
  failedUserIds: string[];
  leaseUntil: Date;
  dispatchedAt?: Date;
}
