export function assertTenantId(tenantId: unknown): asserts tenantId is string {
  if (typeof tenantId !== 'string' || !/^[a-z][a-z0-9-]{0,47}(?![\s\S])/.test(tenantId)) {
    throw new TypeError('Invalid tenantId');
  }
}

export interface WebhookEvent {
  status: 'queued';
  createdAt: Date;
  expiresAt: Date;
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
