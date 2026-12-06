import { FieldValue, Firestore, Timestamp } from '@google-cloud/firestore';
import {
  assertTenantId,
  type ClaimOpenSlotResult,
  type Reservation,
  type Slot,
  type Waitlist,
  type WebhookEvent,
  type WebhookEventData,
} from './types.js';

interface Collections {
  webhookEvents: WebhookEvent;
  reservations: Reservation;
  slots: Slot;
  waitlists: Waitlist;
}

type RecordData = Collections[keyof Collections];
type Collection = keyof Collections;

interface Transaction {
  get(path: string): Promise<unknown>;
  create(path: string, data: RecordData): void;
  update(path: string, data: Slot): void;
  completeWebhookEvent(path: string, processedAt: Date): void;
}

interface Store {
  get(path: string): Promise<unknown>;
  create(path: string, data: RecordData): Promise<void>;
  runTransaction<T>(operation: (transaction: Transaction) => Promise<T>): Promise<T>;
}

const DAY_MS = 24 * 60 * 60 * 1000;

function documentPath(tenantId: string, collection: Collection, id: string): string {
  assertTenantId(tenantId);
  if (
    typeof id !== 'string' || id.length === 0 || id.includes('/') ||
    id === '.' || id === '..' || (id.startsWith('__') && id.endsWith('__')) ||
    Buffer.byteLength(id, 'utf8') > 1500
  ) {
    throw new TypeError('Invalid document ID');
  }
  return `tenants/${tenantId}/${collection}/${id}`;
}

function asDate(value: Date | Timestamp): Date {
  return value instanceof Timestamp ? value.toDate() : value;
}

class TenantAdapter {
  constructor(private readonly store: Store, private readonly now: () => Date) {}

  async createWebhookEventOnce(
    tenantId: string,
    eventId: string,
    data: WebhookEventData = { eventType: 'unknown' },
  ): Promise<{ created: boolean }> {
    const path = documentPath(tenantId, 'webhookEvents', eventId);
    const createdAt = this.now();
    const expiresAt = new Date(createdAt.getTime() + DAY_MS);

    return this.store.runTransaction(async (transaction) => {
      if (await transaction.get(path) !== undefined) return { created: false };
      transaction.create(path, { ...data, status: 'queued', createdAt, expiresAt });
      return { created: true };
    });
  }

  async completeWebhookEvent(tenantId: string, eventId: string): Promise<void> {
    const path = documentPath(tenantId, 'webhookEvents', eventId);
    await this.store.runTransaction(async (transaction) => {
      const event = await transaction.get(path) as WebhookEvent | undefined;
      if (!event) throw new Error('Webhook event does not exist');
      if (event.status !== 'processed') transaction.completeWebhookEvent(path, this.now());
    });
  }

  async claimOpenSlot(
    tenantId: string,
    slotId: string,
    reservationId: string,
  ): Promise<ClaimOpenSlotResult> {
    const slotPath = documentPath(tenantId, 'slots', slotId);
    const reservationPath = documentPath(tenantId, 'reservations', reservationId);

    return this.store.runTransaction(async (transaction) => {
      const slot = await transaction.get(slotPath) as Slot | undefined;
      if (!slot) return { status: 'not_found' };
      if (slot.status !== 'open') return { status: 'already_taken' };

      transaction.create(reservationPath, { slotId });
      transaction.update(slotPath, { status: 'reserved' });
      return { status: 'reserved', reservationId };
    });
  }

  async createSlot(tenantId: string, slotId: string): Promise<void> {
    await this.store.create(documentPath(tenantId, 'slots', slotId), { status: 'open' });
  }

  async createWaitlist(tenantId: string, waitlistId: string, slotId: string): Promise<void> {
    const path = documentPath(tenantId, 'waitlists', waitlistId);
    documentPath(tenantId, 'slots', slotId);
    await this.store.create(path, { slotId });
  }

  async getWebhookEvent(tenantId: string, eventId: string): Promise<WebhookEvent | undefined> {
    const event = await this.store.get(documentPath(tenantId, 'webhookEvents', eventId)) as
      | (Omit<WebhookEvent, 'createdAt' | 'expiresAt' | 'processedAt'> & {
          createdAt: Date | Timestamp;
          expiresAt: Date | Timestamp;
          processedAt?: Date | Timestamp;
        })
      | undefined;
    if (event) {
      const { processedAt, ...data } = event;
      return {
        ...data,
        eventType: data.eventType ?? 'unknown',
        createdAt: asDate(data.createdAt),
        expiresAt: asDate(data.expiresAt),
        ...(processedAt && { processedAt: asDate(processedAt) }),
      };
    }
  }

  async getSlot(tenantId: string, slotId: string): Promise<Slot | undefined> {
    return await this.store.get(documentPath(tenantId, 'slots', slotId)) as Slot | undefined;
  }

  async getReservation(tenantId: string, reservationId: string): Promise<Reservation | undefined> {
    return await this.store.get(documentPath(tenantId, 'reservations', reservationId)) as
      Reservation | undefined;
  }

  async getWaitlist(tenantId: string, waitlistId: string): Promise<Waitlist | undefined> {
    return await this.store.get(documentPath(tenantId, 'waitlists', waitlistId)) as
      Waitlist | undefined;
  }
}

export type FirestoreAdapter = Pick<TenantAdapter, keyof TenantAdapter>;

export function createFirestoreAdapter(
  firestore: Pick<Firestore, 'doc' | 'runTransaction'>,
  now = () => new Date(),
): FirestoreAdapter {
  return new TenantAdapter({
    async get(path) {
      return (await firestore.doc(path).get()).data();
    },
    async create(path, data) {
      await firestore.doc(path).create(data);
    },
    runTransaction(operation) {
      return firestore.runTransaction((transaction) => operation({
        async get(path) {
          return (await transaction.get(firestore.doc(path))).data();
        },
        create(path, data) {
          transaction.create(firestore.doc(path), data);
        },
        update(path, data) {
          transaction.update(firestore.doc(path), data);
        },
        completeWebhookEvent(path, processedAt) {
          transaction.update(firestore.doc(path), {
            status: 'processed', processedAt, replyToken: FieldValue.delete(),
          });
        },
      }));
    },
  }, now);
}

export function createInMemoryFirestoreAdapter(now = () => new Date()): FirestoreAdapter {
  const records = new Map<string, RecordData>();
  let tail = Promise.resolve();

  function runTransaction<T>(operation: (transaction: Transaction) => Promise<T>): Promise<T> {
    const result = tail.then(async () => {
      const pending = new Map<string, RecordData>();
      const value = await operation({
        async get(path) {
          return structuredClone(records.get(path));
        },
        create(path, data) {
          if (records.has(path) || pending.has(path)) throw new Error('Document already exists');
          pending.set(path, structuredClone(data));
        },
        update(path, data) {
          if (!records.has(path)) throw new Error('Document does not exist');
          pending.set(path, { ...records.get(path), ...structuredClone(data) });
        },
        completeWebhookEvent(path, processedAt) {
          const event = { ...records.get(path) as WebhookEvent };
          delete event.replyToken;
          pending.set(path, { ...event, status: 'processed', processedAt: new Date(processedAt) });
        },
      });
      for (const [path, data] of pending) records.set(path, data);
      return value;
    });
    tail = result.then(() => undefined, () => undefined);
    return result;
  }

  return new TenantAdapter({
    async get(path) {
      return structuredClone(records.get(path));
    },
    create(path, data) {
      return runTransaction(async (transaction) => transaction.create(path, data));
    },
    runTransaction,
  }, now);
}

let runtimeAdapter: FirestoreAdapter | undefined;

export function getRuntimeFirestoreAdapter(): FirestoreAdapter {
  return runtimeAdapter ??= createFirestoreAdapter(new Firestore());
}
