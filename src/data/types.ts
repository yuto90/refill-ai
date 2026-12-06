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

export interface Slot {
  status: 'open' | 'reserved';
  startAt?: Date;
  label?: string;
}

export interface Reservation {
  slotId: string;
  userId?: string;
  status?: 'confirmed' | 'cancelled';
}

export interface Waitlist {
  slotId: string;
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
}

export interface ReservationOwner {
  reservationId: string;
  userId: string;
}

export interface ScheduleRepository {
  findActiveReservationByUser(tenantId: string, userId: string): Promise<ActiveReservation | undefined>;
  listOpenSlots(tenantId: string, options: { after: Date; limit: number }): Promise<ScheduledSlot[]>;
  rescheduleReservation(tenantId: string, options: ReservationOwner & { newSlotId: string }): Promise<
    { status: 'rescheduled'; slot: ScheduledSlot } | { status: 'already_taken' | 'not_found' }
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
