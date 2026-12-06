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
}

export interface Reservation {
  slotId: string;
}

export interface Waitlist {
  slotId: string;
}

export type ClaimOpenSlotResult =
  | { status: 'reserved'; reservationId: string }
  | { status: 'already_taken' }
  | { status: 'not_found' };
