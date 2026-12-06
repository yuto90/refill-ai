export function assertTenantId(tenantId: unknown): asserts tenantId is string {
  if (typeof tenantId !== 'string' || !/^[a-z][a-z0-9-]{0,47}(?![\s\S])/.test(tenantId)) {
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
  status: 'open' | 'reserved';
  startAt?: Date;
  label?: string;
  durationMinutes?: number;
}

export interface Reservation {
  slotId: string;
  userId?: string;
  menuId?: string;
  status?: 'confirmed' | 'cancelled';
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
}

export type ClaimOpenSlotResult =
  | { status: 'reserved'; reservationId: string }
  | { status: 'already_taken' }
  | { status: 'not_found' };

export interface ScheduledSlot extends Slot {
  id: string;
  startAt: Date;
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

export function isScheduleDocumentId(id: unknown): id is string {
  return typeof id === 'string' && id.length > 0 && !id.includes('/') &&
    id !== '.' && id !== '..' && !(id.startsWith('__') && id.endsWith('__')) &&
    Buffer.byteLength(id, 'utf8') <= 1500;
}

export const REFILL_LEAD_MINUTES = 60;

export function hasRefillLeadTime(startAt: Date | undefined, now: Date, minutes = REFILL_LEAD_MINUTES): startAt is Date {
  return startAt instanceof Date && startAt.getTime() - now.getTime() >= minutes * 60_000;
}

export function refillTargetDate(startAt: Date): string {
  return new Intl.DateTimeFormat('sv-SE', { dateStyle: 'short', timeZone: 'Asia/Tokyo' }).format(startAt);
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
