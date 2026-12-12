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
  postbackDatetime?: string;
  postbackTime?: string;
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

export type SlotCloseReason = 'staff_cancelled' | 'auto_closed';

export interface Slot {
  status: 'open' | 'reserved' | 'blocked' | 'closed';
  startAt?: Date;
  label?: string;
  durationMinutes?: number;
  applicationSequence?: number;
  reviewingApplicationId?: string;
  approvedApplicationId?: string;
  closedReason?: SlotCloseReason;
  closedAt?: Date;
}

export interface Reservation {
  slotId: string;
  userId?: string;
  menuId?: string;
  status?: 'confirmed' | 'cancelled';
  bookedStartAt?: Date;
}

export interface Waitlist {
  slotId?: string;
  targetDate?: string;
  userId?: string;
  menuId?: string;
  freeTextMenu?: string;
  status?: 'waiting' | 'converted' | 'cancelled';
  createdAt?: Date;
}

export interface StoredWaitlist extends Waitlist {
  id: string;
}

export type WaitlistRegistration = Waitlist & ({ slotId: string } | { targetDate: string });

export interface WaitlistMatchOptions {
  slotId?: string;
  targetDate: string;
  slotDurationMinutes: number;
  excludeUserId?: string;
  excludeUserIds?: readonly string[];
  limit?: number;
}

export type CancelWaitlistResult = { status: 'cancelled' | 'already_cancelled' | 'not_found' };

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
export type SetSlotBlockedResult = { status: 'updated' | 'unchanged' | 'reserved' | 'closed' | 'not_found' };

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
  cancelledReservationId?: string;
  batchNumber?: number;
  recipients: RefillRecipient[];
  notifiedUserIds: string[];
  failedUserIds: string[];
  leaseUntil: Date;
  dispatchedAt?: Date;
}

export interface StoredRefillDispatch extends RefillDispatch {
  id: string;
}

export type CustomerVisitType = 'new' | 'returning';

export function isCustomerVisitType(value: unknown): value is CustomerVisitType {
  return value === 'new' || value === 'returning';
}

export interface WaitlistProfile {
  customerName: string;
  visitType: CustomerVisitType;
  menuId?: string;
  freeTextMenu?: string;
  updatedAt: Date;
}

export type WaitlistProfileInput = Omit<WaitlistProfile, 'updatedAt'>;

export const DEFAULT_APPLICATION_TIMEOUT_MINUTES = 30;
export const APPLICATION_TTL_DAYS = 30;

export type ApplicationStatus =
  | 'reviewing'
  | 'queued'
  | 'approved'
  | 'rejected'
  | 'timed_out'
  | 'closed';

export interface Application {
  slotId: string;
  userId: string;
  customerName: string;
  visitType: CustomerVisitType;
  menuId?: string;
  menuName?: string;
  freeTextMenu?: string;
  status: ApplicationStatus;
  queueOrder: number;
  createdAt: Date;
  expiresAt: Date;
  reviewStartedAt?: Date;
  reviewDeadlineAt?: Date;
  decidedAt?: Date;
}

export interface StoredApplication extends Application {
  id: string;
}

export interface SubmitApplicationInput {
  applicationId: string;
  slotId: string;
  userId: string;
  customerName: string;
  visitType: CustomerVisitType;
  menuId?: string;
  menuName?: string;
  freeTextMenu?: string;
  reviewTimeoutMinutes?: number;
  leadMinutes?: number;
}

export type SubmitApplicationResult =
  | { status: 'submitted'; application: StoredApplication; promotedToReview: boolean }
  | { status: 'already_applied'; application: StoredApplication }
  | { status: 'slot_closed' | 'too_close' | 'not_found' };

export type ApproveApplicationResult =
  | {
      status: 'approved';
      application: StoredApplication;
      otherApplications: StoredApplication[];
      slot: Slot;
    }
  | { status: 'already_approved'; application: StoredApplication; slot: Slot }
  | { status: 'already_filled'; approvedApplicationId?: string }
  | { status: 'not_reviewing'; currentStatus: ApplicationStatus }
  | { status: 'slot_closed' | 'not_found' };

export type AdvanceApplicationResult =
  | {
      status: 'rejected' | 'timed_out';
      application: StoredApplication;
      nextApplication?: StoredApplication;
      exhausted: boolean;
    }
  | { status: 'already_decided'; currentStatus: ApplicationStatus }
  | { status: 'not_due'; reviewDeadlineAt: Date }
  | { status: 'slot_closed' | 'not_found' };

export type CloseSlotResult =
  | { status: 'closed'; slot: Slot; applications: StoredApplication[] }
  | { status: 'already_closed'; closedReason?: SlotCloseReason }
  | { status: 'already_reserved'; approvedApplicationId?: string }
  | { status: 'not_found' };

export const CONVERSATION_STATE_TTL_MS = 30 * 60 * 1000;

export type ConversationFlow =
  | 'waitlist_register'
  | 'waitlist_profile_edit'
  | 'staff_slot_register';

export function isConversationFlow(value: unknown): value is ConversationFlow {
  return value === 'waitlist_register' ||
    value === 'waitlist_profile_edit' ||
    value === 'staff_slot_register';
}

export interface ConversationStateData {
  customerName?: string;
  visitType?: CustomerVisitType;
  menuId?: string;
  freeTextMenu?: string;
  targetDate?: string;
  slotDate?: string;
  slotTime?: string;
  slotDatetime?: string;
  durationMinutes?: number;
}

export interface ConversationState {
  flow: ConversationFlow;
  step: string;
  data: ConversationStateData;
  updatedAt: Date;
  expiresAt: Date;
}

export interface SetConversationStateInput {
  flow: ConversationFlow;
  step: string;
  data?: ConversationStateData;
  ttlMs?: number;
}
