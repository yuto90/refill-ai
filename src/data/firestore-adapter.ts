import { FieldValue, Firestore, Timestamp } from '@google-cloud/firestore';
import {
  assertTenantId,
  isScheduleDocumentId,
  type ClaimOpenSlotResult,
  type Reservation,
  type ReservationOwner,
  type ScheduleRepository,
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
  update(path: string, data: Partial<Slot> | Partial<Reservation>): void;
  completeWebhookEvent(path: string, processedAt: Date): void;
}

interface Store {
  query<K extends Collection>(path: string, field: keyof Collections[K], value: string):
    Promise<{ id: string; data: Collections[K] }[]>;
  get(path: string): Promise<unknown>;
  create(path: string, data: RecordData): Promise<void>;
  runTransaction<T>(operation: (transaction: Transaction) => Promise<T>): Promise<T>;
}

const DAY_MS = 24 * 60 * 60 * 1000;

function collectionPath(tenantId: string, collection: Collection): string {
  assertTenantId(tenantId);
  return `tenants/${tenantId}/${collection}`;
}

function documentPath(tenantId: string, collection: Collection, id: string): string {
  const path = collectionPath(tenantId, collection);
  if (!isScheduleDocumentId(id)) throw new TypeError('Invalid document ID');
  return `${path}/${id}`;
}

function asDate(value: Date | Timestamp): Date {
  return value instanceof Timestamp ? value.toDate() : value;
}

function readSlot(value: unknown): Slot | undefined {
  const slot = value as (Omit<Slot, 'startAt'> & { startAt?: Date | Timestamp }) | undefined;
  if (!slot) return undefined;
  const { startAt, ...data } = slot;
  return startAt ? { ...data, startAt: asDate(startAt) } : data;
}

class TenantAdapter implements ScheduleRepository {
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
    userId?: string,
  ): Promise<ClaimOpenSlotResult> {
    const slotPath = documentPath(tenantId, 'slots', slotId);
    const reservationPath = documentPath(tenantId, 'reservations', reservationId);

    return this.store.runTransaction(async (transaction) => {
      const slot = await transaction.get(slotPath) as Slot | undefined;
      if (!slot) return { status: 'not_found' };
      if (slot.status !== 'open') return { status: 'already_taken' };

      transaction.create(reservationPath, userId ? { slotId, userId, status: 'confirmed' } : { slotId });
      transaction.update(slotPath, { status: 'reserved' });
      return { status: 'reserved', reservationId };
    });
  }

  async createSlot(tenantId: string, slotId: string, { startAt, label }: Omit<Slot, 'status'> = {}): Promise<void> {
    await this.store.create(documentPath(tenantId, 'slots', slotId), {
      status: 'open', ...(startAt && { startAt }), ...(label !== undefined && { label }),
    });
  }

  async findActiveReservationByUser(tenantId: string, userId: string) {
    const rows = await this.store.query<'reservations'>(collectionPath(tenantId, 'reservations'), 'userId', userId);
    const confirmed = await Promise.all(rows.filter(({ data }) => data.status === 'confirmed')
      .map(async ({ id, data }) => {
        const slot = await this.getSlot(tenantId, data.slotId);
        return slot?.status === 'reserved' ? { ...data, id, slot } : undefined;
      }));
    const now = this.now().getTime();
    return confirmed.filter((row) => row !== undefined).sort((a, b) => {
      const first = a.slot.startAt?.getTime() ?? Number.POSITIVE_INFINITY;
      const second = b.slot.startAt?.getTime() ?? Number.POSITIVE_INFINITY;
      return Number(first < now) - Number(second < now)
        || (first < now && second < now ? second - first : first - second)
        || a.id.localeCompare(b.id);
    })[0];
  }

  async listOpenSlots(tenantId: string, { after, limit }: { after: Date; limit: number }) {
    const rows = await this.store.query<'slots'>(collectionPath(tenantId, 'slots'), 'status', 'open');
    return rows.flatMap(({ id, data }) => {
      const slot = readSlot(data);
      return slot?.startAt && slot.startAt > after ? [{ ...slot, id, startAt: slot.startAt }] : [];
    }).sort((a, b) => a.startAt.getTime() - b.startAt.getTime() || a.id.localeCompare(b.id))
      .slice(0, Math.max(0, limit));
  }

  async rescheduleReservation(
    tenantId: string,
    { reservationId, userId, newSlotId }: ReservationOwner & { newSlotId: string },
  ): ReturnType<ScheduleRepository['rescheduleReservation']> {
    const reservationPath = documentPath(tenantId, 'reservations', reservationId);
    const newPath = documentPath(tenantId, 'slots', newSlotId);
    return this.store.runTransaction(async (transaction) => {
      const reservation = await transaction.get(reservationPath) as Reservation | undefined;
      if (!userId || reservation?.userId !== userId || reservation.status !== 'confirmed') {
        return { status: 'not_found' };
      }

      const newSlot = readSlot(await transaction.get(newPath));
      if (!newSlot?.startAt) return { status: 'not_found' };
      const slot = { ...newSlot, id: newSlotId, startAt: newSlot.startAt, status: 'reserved' as const };
      if (reservation.slotId === newSlotId && newSlot.status === 'reserved') {
        return { status: 'rescheduled', slot };
      }
      if (newSlot.status !== 'open' || newSlot.startAt <= this.now()) return { status: 'already_taken' };

      const oldPath = documentPath(tenantId, 'slots', reservation.slotId);
      const oldSlot = readSlot(await transaction.get(oldPath));
      if (oldSlot?.status !== 'reserved') return { status: 'not_found' };
      transaction.update(oldPath, { status: 'open' });
      transaction.update(newPath, { status: 'reserved' });
      transaction.update(reservationPath, { slotId: newSlotId });
      return { status: 'rescheduled', slot };
    });
  }

  async cancelReservation(
    tenantId: string,
    { reservationId, userId }: ReservationOwner,
  ): ReturnType<ScheduleRepository['cancelReservation']> {
    const path = documentPath(tenantId, 'reservations', reservationId);
    return this.store.runTransaction(async (transaction) => {
      const reservation = await transaction.get(path) as Reservation | undefined;
      if (!userId || reservation?.userId !== userId) return { status: 'not_found' };
      if (reservation.status === 'cancelled') return { status: 'already_cancelled' };
      if (reservation.status !== 'confirmed') return { status: 'not_found' };

      const slotPath = documentPath(tenantId, 'slots', reservation.slotId);
      const slot = readSlot(await transaction.get(slotPath));
      if (slot?.status !== 'reserved') return { status: 'not_found' };
      transaction.update(path, { status: 'cancelled' });
      transaction.update(slotPath, { status: 'open' });
      return { status: 'cancelled', slotId: reservation.slotId };
    });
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
    return readSlot(await this.store.get(documentPath(tenantId, 'slots', slotId)));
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
  firestore: Pick<Firestore, 'collection' | 'doc' | 'runTransaction'>,
  now = () => new Date(),
): FirestoreAdapter {
  return new TenantAdapter({
    async query<K extends Collection>(path: string, field: keyof Collections[K], value: string) {
      const snapshot = await firestore.collection(path).where(String(field), '==', value).get();
      return snapshot.docs.map((doc) => ({ id: doc.id, data: doc.data() as Collections[K] }));
    },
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
          pending.set(path, { ...records.get(path), ...structuredClone(data) } as RecordData);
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
    async query<K extends Collection>(path: string, field: keyof Collections[K], value: string) {
      const prefix = path + '/';
      return [...records].flatMap(([key, record]) => {
        const data = record as Collections[K];
        return key.startsWith(prefix) && data[field] === value
          ? [{ id: key.slice(prefix.length), data: structuredClone(data) }]
          : [];
      });
    },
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
