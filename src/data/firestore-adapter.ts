import { createHash, randomUUID } from 'node:crypto';
import { FieldValue, Firestore, Timestamp } from '@google-cloud/firestore';
import {
  assertTenantId,
  DEFAULT_MENU,
  DEFAULT_MENU_ID,
  DEFAULT_MENU_NAME,
  DEFAULT_SLOT_DURATION_MINUTES,
  effectiveSlotDuration,
  hasRefillLeadTime,
  isBookableMenu,
  isDuration,
  isScheduleDate,
  isTenantId,
  type AcquireDayBeforeReminderResult,
  type BookingRepository,
  type AdminRepository,
  type DailyReservation,
  type DailyScheduleSummary,
  type DayBeforeReminderRepository,
  type DayBeforeReminderTarget,
  refillTargetDate,
  type RefillClaimResult,
  type RefillDispatch,
  isScheduleDocumentId,
  type ClaimOpenSlotResult,
  type Menu,
  type OpenSlotOptions,
  type Reservation,
  type ReservationOwner,
  type ScheduleRepository,
  type Slot,
  type StoredMenu,
  type StoredWaitlist,
  type Waitlist,
  type WaitlistMatchOptions,
  type WaitlistRegistration,
  type WebhookEvent,
  type WebhookEventData,
} from './types.js';

interface Collections {
  webhookEvents: WebhookEvent;
  reservations: Reservation;
  slots: Slot;
  waitlists: Waitlist;
  menus: Menu;
  refillDispatches: RefillDispatch;
  bookingGuards: { operationId: string };
}

type RecordData = Collections[keyof Collections];
type Collection = keyof Collections;

interface Reader {
  listMenus(path: string): Promise<StoredMenu[]>;
  query<K extends Collection>(path: string, field: keyof Collections[K], value: string):
    Promise<{ id: string; data: Collections[K] }[]>;
  get(path: string): Promise<unknown>;
}

type ReservationReminderClearField =
  | 'reminderSentAt'
  | 'reminderSentForStartAt'
  | 'reminderLeaseUntil'
  | 'reminderLeaseToken';

const REMINDER_ALL_FIELDS: readonly ReservationReminderClearField[] = [
  'reminderSentAt',
  'reminderSentForStartAt',
  'reminderLeaseUntil',
  'reminderLeaseToken',
];
const REMINDER_LEASE_FIELDS: readonly ReservationReminderClearField[] = [
  'reminderLeaseUntil',
  'reminderLeaseToken',
];
const DEFAULT_REMINDER_LEASE_MS = 30_000;

interface Transaction extends Reader {
  set(path: string, data: Collections['bookingGuards']): void;
  create(path: string, data: RecordData): void;
  update(path: string, data: Partial<Menu> | Partial<Slot> | Partial<Reservation> | Partial<Waitlist> | Partial<RefillDispatch>): void;
  updateReservation(
    path: string,
    data: Partial<Reservation>,
    clearFields?: readonly ReservationReminderClearField[],
  ): void;
  completeWebhookEvent(path: string, processedAt: Date): void;
}

interface Store extends Reader {
  listTenantIds(): Promise<string[]>;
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

function guardPath(tenantId: string, key: string[]) {
  const id = createHash('sha256').update(JSON.stringify(key)).digest('hex');
  return documentPath(tenantId, 'bookingGuards', id);
}

function isUpcoming(slot: Slot, now: Date) {
  return slot.startAt === undefined || slot.startAt > now;
}

function readWaitlist(value: unknown): Waitlist | undefined {
  const record = value as (Omit<Waitlist, 'createdAt'> & { createdAt?: Date | Timestamp }) | undefined;
  if (!record) return undefined;
  const { createdAt, ...data } = record;
  return createdAt === undefined ? data : { ...data, createdAt: asDate(createdAt) };
}

function readReservation(value: unknown): Reservation | undefined {
  const record = value as (
    Omit<Reservation, 'bookedStartAt' | 'reminderSentAt' | 'reminderSentForStartAt' | 'reminderLeaseUntil'> & {
      bookedStartAt?: Date | Timestamp;
      reminderSentAt?: Date | Timestamp;
      reminderSentForStartAt?: Date | Timestamp;
      reminderLeaseUntil?: Date | Timestamp;
    }
  ) | undefined;
  if (!record) return undefined;
  const {
    bookedStartAt,
    reminderSentAt,
    reminderSentForStartAt,
    reminderLeaseUntil,
    ...data
  } = record;
  return {
    ...data,
    ...(bookedStartAt !== undefined && { bookedStartAt: asDate(bookedStartAt) }),
    ...(reminderSentAt !== undefined && { reminderSentAt: asDate(reminderSentAt) }),
    ...(reminderSentForStartAt !== undefined && { reminderSentForStartAt: asDate(reminderSentForStartAt) }),
    ...(reminderLeaseUntil !== undefined && { reminderLeaseUntil: asDate(reminderLeaseUntil) }),
  };
}

class TenantAdapter implements ScheduleRepository, BookingRepository, AdminRepository, DayBeforeReminderRepository {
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
    menuId?: string,
  ): Promise<ClaimOpenSlotResult> {
    const slotPath = documentPath(tenantId, 'slots', slotId);
    const reservationPath = documentPath(tenantId, 'reservations', reservationId);
    if (menuId !== undefined) documentPath(tenantId, 'menus', menuId);

    return this.store.runTransaction(async (transaction) => {
      const slot = await transaction.get(slotPath) as Slot | undefined;
      if (!slot) return { status: 'not_found' };
      if (slot.status !== 'open') return { status: 'already_taken' };

      transaction.create(reservationPath, {
        slotId, ...(userId && { userId, status: 'confirmed' }), ...(menuId !== undefined && { menuId }),
      });
      transaction.update(slotPath, { status: 'reserved' });
      return { status: 'reserved', reservationId };
    });
  }

  async claimRefillSlot(
    tenantId: string,
    { slotId, reservationId, userId, menuId, leadMinutes }: {
      slotId: string; reservationId: string; userId: string; menuId: string; leadMinutes?: number;
    },
  ): Promise<RefillClaimResult> {
    const slotPath = documentPath(tenantId, 'slots', slotId);
    documentPath(tenantId, 'menus', menuId);
    const reservationPath = documentPath(tenantId, 'reservations', reservationId);
    const waitlistsPath = collectionPath(tenantId, 'waitlists');

    return this.store.runTransaction(async (transaction) => {
      const slot = readSlot(await transaction.get(slotPath));
      if (!slot) return { status: 'not_found' };
      const previous = await transaction.get(reservationPath) as Reservation | undefined;
      if (previous?.status === 'confirmed' && previous.userId === userId &&
        previous.slotId === slotId && previous.menuId === menuId && slot.startAt) {
        return { status: 'reserved', startAt: slot.startAt };
      }
      if (slot.status !== 'open' || previous) return { status: 'already_taken' };
      if (!hasRefillLeadTime(slot.startAt, this.now(), leadMinutes)) return { status: 'too_close' };

      const menu = await this.resolveExistingMenu(transaction, tenantId, menuId);
      const slotDuration = effectiveSlotDuration(slot);
      if (!isDuration(menu?.durationMinutes) || slotDuration === undefined ||
        menu.durationMinutes > slotDuration) return { status: 'duration_too_short' };

      const waitlists = await transaction.query<'waitlists'>(waitlistsPath, 'userId', userId);
      if (!hasRefillLeadTime(slot.startAt, this.now(), leadMinutes)) return { status: 'too_close' };
      const targetDate = refillTargetDate(slot.startAt);
      transaction.create(reservationPath, { slotId, userId, menuId, status: 'confirmed' });
      transaction.update(slotPath, { status: 'reserved' });
      for (const { id, data } of waitlists) {
        if (data.userId === userId && data.status === 'waiting' && data.menuId === menuId &&
          (data.slotId === slotId || data.targetDate === targetDate)) {
          transaction.update(documentPath(tenantId, 'waitlists', id), { status: 'converted' });
        }
      }
      return { status: 'reserved', startAt: slot.startAt };
    });
  }

  async getRefillDispatch(tenantId: string, dispatchId: string): Promise<RefillDispatch | undefined> {
    return this.readRefillDispatch(await this.store.get(documentPath(tenantId, 'refillDispatches', dispatchId)));
  }

  private readRefillDispatch(value: unknown): RefillDispatch | undefined {
    const record = value as RefillDispatch | undefined;
    if (!record) return undefined;
    return {
      ...record, leaseUntil: asDate(record.leaseUntil),
      ...(record.dispatchedAt && { dispatchedAt: asDate(record.dispatchedAt) }),
    };
  }

  async acquireRefillDispatch(
    tenantId: string, dispatchId: string, initial: Pick<RefillDispatch, 'slotId' | 'cancelledReservationId' | 'recipients'>,
  ): Promise<RefillDispatch | 'busy' | 'complete'> {
    const path = documentPath(tenantId, 'refillDispatches', dispatchId);
    return this.store.runTransaction(async (transaction) => {
      const current = this.readRefillDispatch(await transaction.get(path));
      if (current?.dispatchedAt) return 'complete';
      const now = this.now();
      if (current && current.leaseUntil > now) return 'busy';
      const leaseUntil = new Date(now.getTime() + 25_000);
      const dispatch = {
        ...(current ?? { ...initial, notifiedUserIds: [], failedUserIds: [] }),
        leaseUntil,
      };
      if (current) transaction.update(path, { leaseUntil });
      else transaction.create(path, dispatch);
      return dispatch;
    });
  }

  async updateRefillDispatch(
    tenantId: string, dispatchId: string, leaseUntil: Date,
    update: { userId: string; failed: boolean } | { complete: true },
  ): Promise<void> {
    const path = documentPath(tenantId, 'refillDispatches', dispatchId);
    await this.store.runTransaction(async (transaction) => {
      const dispatch = this.readRefillDispatch(await transaction.get(path));
      const now = this.now();
      if (!dispatch || dispatch.dispatchedAt || dispatch.leaseUntil.getTime() !== leaseUntil.getTime() ||
        leaseUntil <= now) throw new Error('Refill dispatch lease expired');
      if ('complete' in update) {
        transaction.update(path, { dispatchedAt: now });
      } else {
        const field = update.failed ? 'failedUserIds' : 'notifiedUserIds';
        if (!dispatch[field].includes(update.userId)) {
          transaction.update(path, { [field]: [...dispatch[field], update.userId] });
        }
      }
    });
  }

  async createMenu(tenantId: string, menuId: string, { name, durationMinutes, active }: Menu): Promise<void> {
    const path = documentPath(tenantId, 'menus', menuId);
    if (menuId === DEFAULT_MENU_ID) throw new TypeError('menuId is reserved');
    if (typeof name !== 'string' || !name.trim()) throw new TypeError('Menu name must not be empty');
    if (!isDuration(durationMinutes)) throw new TypeError('durationMinutes must be a positive integer');
    await this.store.create(path, { name, durationMinutes, ...(active !== undefined && { active }) });
  }

  async setMenuActive(tenantId: string, menuId: string, active: boolean) {
    const path = documentPath(tenantId, 'menus', menuId);
    return this.store.runTransaction(async (transaction) => {
      const menu = await transaction.get(path) as Menu | undefined;
      if (!menu) return { status: 'not_found' as const };
      const updated = { ...menu, active };
      transaction.update(path, { active });
      return { status: 'updated' as const, menu: updated };
    });
  }

  async createMenuIfAbsent(tenantId: string, menuId: string, menu: Menu) {
    const path = documentPath(tenantId, 'menus', menuId);
    if (menuId === DEFAULT_MENU_ID) throw new TypeError('menuId is reserved');
    if (typeof menu.name !== 'string' || !menu.name.trim()) throw new TypeError('Menu name must not be empty');
    if (!isDuration(menu.durationMinutes)) throw new TypeError('durationMinutes must be a positive integer');
    return this.store.runTransaction(async (transaction) => {
      if (await transaction.get(path) !== undefined) return { status: 'exists' as const };
      transaction.create(path, menu);
      return { status: 'created' as const };
    });
  }

  async createSlotIfAbsent(tenantId: string, slotId: string, slot: Omit<Slot, 'status'>) {
    const path = documentPath(tenantId, 'slots', slotId);
    if (slot.durationMinutes !== undefined && !isDuration(slot.durationMinutes)) {
      throw new TypeError('durationMinutes must be a positive integer');
    }
    if (slot.startAt !== undefined && !(slot.startAt instanceof Date && Number.isFinite(slot.startAt.getTime()))) {
      throw new TypeError('startAt must be a valid Date');
    }
    return this.store.runTransaction(async (transaction) => {
      if (await transaction.get(path) !== undefined) return { status: 'exists' as const };
      transaction.create(path, { status: 'open', ...slot });
      return { status: 'created' as const };
    });
  }

  async setSlotBlocked(tenantId: string, slotId: string, blocked: boolean) {
    const path = documentPath(tenantId, 'slots', slotId);
    return this.store.runTransaction(async (transaction) => {
      const slot = readSlot(await transaction.get(path));
      if (!slot) return { status: 'not_found' as const };
      if (slot.status === 'reserved') return { status: 'reserved' as const };
      const desired = blocked ? 'blocked' : 'open';
      if (slot.status === desired) return { status: 'unchanged' as const };
      transaction.update(path, { status: desired });
      return { status: 'updated' as const };
    });
  }

  async listSlotsByDate(tenantId: string, targetDate: string) {
    if (!isScheduleDate(targetDate)) throw new TypeError('Invalid targetDate');
    const path = collectionPath(tenantId, 'slots');
    const rows = (await Promise.all(['open', 'reserved', 'blocked'].map((status) =>
      this.store.query<'slots'>(path, 'status', status)))).flat();
    return rows.flatMap(({ id, data }) => {
      const slot = readSlot(data);
      return slot?.startAt && refillTargetDate(slot.startAt) === targetDate
        ? [{ ...slot, id, startAt: slot.startAt }]
        : [];
    }).sort((a, b) => a.startAt.getTime() - b.startAt.getTime() || a.id.localeCompare(b.id));
  }

  async getDailyScheduleSummary(tenantId: string, targetDate: string): Promise<DailyScheduleSummary> {
    if (!isScheduleDate(targetDate)) throw new TypeError('Invalid targetDate');
    const slots = await this.listSlotsByDate(tenantId, targetDate);
    const slotById = new Map(slots.map((slot) => [slot.id, slot]));
    const [reservations, waitlists] = await Promise.all([
      this.store.query<'reservations'>(collectionPath(tenantId, 'reservations'), 'status', 'confirmed'),
      this.store.query<'waitlists'>(collectionPath(tenantId, 'waitlists'), 'status', 'waiting'),
    ]);
    const dailyReservations = (await Promise.all(reservations.map(async ({ id, data }) => {
      if (data.status !== 'confirmed' || !isScheduleDocumentId(data.slotId)) return undefined;
      const slot = slotById.get(data.slotId);
      if (!slot) return undefined;
      let menuName = DEFAULT_MENU.name;
      if (data.menuId && data.menuId !== DEFAULT_MENU_ID && isScheduleDocumentId(data.menuId)) {
        const menu = await this.getMenu(tenantId, data.menuId);
        menuName = menu?.name ?? 'メニュー不明';
      }
      return { ...data, id, startAt: slot.startAt, menuName } satisfies DailyReservation;
    }))).filter((item): item is DailyReservation => item !== undefined)
      .sort((a, b) => (a.startAt?.getTime() ?? Infinity) - (b.startAt?.getTime() ?? Infinity) || a.id.localeCompare(b.id));
    const waitingCount = waitlists.filter(({ data }) => data.status === 'waiting' &&
      (data.targetDate === targetDate || (data.slotId !== undefined && slotById.has(data.slotId)))).length;
    return { targetDate, slots, reservations: dailyReservations, waitingCount };
  }

  private async resolveExistingMenu(reader: Reader, tenantId: string, menuId: string): Promise<Menu | undefined> {
    const path = documentPath(tenantId, 'menus', menuId);
    if (menuId === DEFAULT_MENU_ID) return { ...DEFAULT_MENU };
    return await reader.get(path) as Menu | undefined;
  }

  private async resolveNewBookingMenu(reader: Reader, tenantId: string, menuId: string): Promise<Menu | undefined> {
    const path = documentPath(tenantId, 'menus', menuId);
    if (menuId === DEFAULT_MENU_ID) {
      const menus = await reader.listMenus(collectionPath(tenantId, 'menus'));
      return menus.length === 0 ? { ...DEFAULT_MENU } : undefined;
    }
    return await reader.get(path) as Menu | undefined;
  }

  async getMenu(tenantId: string, menuId: string): Promise<Menu | undefined> {
    return this.resolveExistingMenu(this.store, tenantId, menuId);
  }

  async listMenus(tenantId: string): Promise<StoredMenu[]> {
    const menus = await this.store.listMenus(collectionPath(tenantId, 'menus'));
    return menus.sort((a, b) => a.id.localeCompare(b.id));
  }

  async createSlot(
    tenantId: string, slotId: string, { startAt, label, durationMinutes }: Omit<Slot, 'status'> = {},
  ): Promise<void> {
    const path = documentPath(tenantId, 'slots', slotId);
    if (durationMinutes !== undefined && !isDuration(durationMinutes)) {
      throw new TypeError('durationMinutes must be a positive integer');
    }
    await this.store.create(path, {
      status: 'open', ...(startAt && { startAt }), ...(label !== undefined && { label }),
      ...(durationMinutes !== undefined && { durationMinutes }),
    });
  }

  async findActiveReservationByUser(tenantId: string, userId: string, reservationId?: string) {
    return this.findReservation(tenantId, userId, reservationId, false);
  }

  async findUpcomingReservationByUser(tenantId: string, userId: string) {
    return this.findReservation(tenantId, userId, undefined, true);
  }

  private async confirmedReservations(reader: Reader, tenantId: string, userId: string, reservationId?: string) {
    const rows = await reader.query<'reservations'>(collectionPath(tenantId, 'reservations'), 'userId', userId);
    const confirmed = await Promise.all(rows.filter(({ id, data }) =>
      data.userId === userId && data.status === 'confirmed' && isScheduleDocumentId(data.slotId) &&
      (reservationId === undefined || id === reservationId))
      .map(async ({ id, data }) => {
        const slot = readSlot(await reader.get(documentPath(tenantId, 'slots', data.slotId)));
        return slot?.status === 'reserved' ? { ...data, id, slot } : undefined;
      }));
    return confirmed.filter((row) => row !== undefined);
  }

  private async findReservation(tenantId: string, userId: string, reservationId: string | undefined, upcomingOnly: boolean) {
    const confirmed = await this.confirmedReservations(this.store, tenantId, userId, reservationId);
    const currentTime = this.now();
    const now = currentTime.getTime();
    const reservation = confirmed.filter(({ slot }) => !upcomingOnly || isUpcoming(slot, currentTime)).sort((a, b) => {
      const first = a.slot.startAt?.getTime() ?? Number.POSITIVE_INFINITY;
      const second = b.slot.startAt?.getTime() ?? Number.POSITIVE_INFINITY;
      return Number(first < now) - Number(second < now)
        || (first < now && second < now ? second - first : first - second)
        || a.id.localeCompare(b.id);
    })[0];
    if (!reservation || !isScheduleDocumentId(reservation.menuId)) return reservation;
    const menu = await this.getMenu(tenantId, reservation.menuId);
    return menu && isDuration(menu.durationMinutes) ? { ...reservation, menu } : reservation;
  }

  async listOpenSlots(tenantId: string, { after, limit, minDurationMinutes, targetDate }: OpenSlotOptions) {
    const rows = await this.store.query<'slots'>(collectionPath(tenantId, 'slots'), 'status', 'open');
    return rows.flatMap(({ id, data }) => {
      const slot = readSlot(data);
      const duration = effectiveSlotDuration(slot);
      if (slot?.status !== 'open' || duration === undefined) return [];
      if (minDurationMinutes !== undefined && duration < minDurationMinutes) return [];
      return slot.startAt && slot.startAt > after &&
        (targetDate === undefined || refillTargetDate(slot.startAt) === targetDate) ? [{ ...slot, id, startAt: slot.startAt }] : [];
    }).sort((a, b) => a.startAt.getTime() - b.startAt.getTime() || a.id.localeCompare(b.id))
      .slice(0, Math.max(0, limit));
  }

  async bookOpenSlot(
    tenantId: string, { reservationId, userId, slotId, menuId }: ReservationOwner & { slotId: string; menuId: string },
  ): ReturnType<BookingRepository['bookOpenSlot']> {
    const slotPath = documentPath(tenantId, 'slots', slotId);
    documentPath(tenantId, 'menus', menuId);
    const reservationPath = documentPath(tenantId, 'reservations', reservationId);
    const guard = guardPath(tenantId, ['reservation', userId]);

    return this.store.runTransaction(async (transaction) => {
      // A point read and write also serialize concurrent attempts when the user query starts empty.
      await transaction.get(guard);
      const previous = await transaction.get(reservationPath) as Reservation | undefined;
      if (!userId || (previous && (previous.userId !== userId || previous.menuId !== menuId))) {
        return { status: 'not_found' };
      }
      if (previous?.bookedStartAt) return { status: 'reserved', startAt: asDate(previous.bookedStartAt) };

      const slot = readSlot(await transaction.get(slotPath));
      if (!slot?.startAt) return { status: 'not_found' };
      if (previous?.status === 'confirmed' && previous.slotId === slotId) {
        return { status: 'reserved', startAt: slot.startAt };
      }
      const confirmed = await this.confirmedReservations(transaction, tenantId, userId);
      const menu = await this.resolveNewBookingMenu(transaction, tenantId, menuId);
      const now = this.now();
      if (confirmed.some(({ slot }) => isUpcoming(slot, now))) return { status: 'already_has_reservation' };
      if (!isBookableMenu(menu)) return { status: 'not_found' };
      if (previous || slot.status !== 'open' || !(slot.startAt > now)) return { status: 'already_taken' };
      const slotDuration = effectiveSlotDuration(slot);
      if (slotDuration === undefined || slotDuration < menu.durationMinutes) {
        return { status: 'duration_too_short' };
      }
      transaction.set(guard, { operationId: reservationId });
      transaction.create(reservationPath, { slotId, userId, menuId, status: 'confirmed', bookedStartAt: slot.startAt });
      transaction.update(slotPath, { status: 'reserved' });
      return { status: 'reserved', startAt: slot.startAt };
    });
  }

  async registerWaitlist(
    tenantId: string, { waitlistId, targetDate, userId, menuId }: {
      waitlistId: string; targetDate: string; userId: string; menuId: string;
    },
  ): ReturnType<BookingRepository['registerWaitlist']> {
    const path = documentPath(tenantId, 'waitlists', waitlistId);
    documentPath(tenantId, 'menus', menuId);
    const waitlists = collectionPath(tenantId, 'waitlists');
    const guard = guardPath(tenantId, ['waitlist', userId, menuId, targetDate]);

    return this.store.runTransaction(async (transaction) => {
      if (!isScheduleDate(targetDate)) return { status: 'invalid_date' };
      await transaction.get(guard);
      const previous = await transaction.get(path) as Waitlist | undefined;
      const rows = await transaction.query<'waitlists'>(waitlists, 'userId', userId);
      const menu = await this.resolveNewBookingMenu(transaction, tenantId, menuId);
      const createdAt = this.now();
      if (targetDate < refillTargetDate(createdAt)) return { status: 'invalid_date' };
      if (!userId || !isBookableMenu(menu)) return { status: 'not_found' };
      const matches = (data: Waitlist) =>
        data.userId === userId && data.targetDate === targetDate && data.menuId === menuId;
      if ((previous && matches(previous)) || rows.some(({ data }) => data.status === 'waiting' && matches(data))) {
        return { status: 'already_waiting' };
      }
      if (previous) return { status: 'not_found' };
      transaction.set(guard, { operationId: waitlistId });
      transaction.create(path, { targetDate, userId, menuId, status: 'waiting', createdAt });
      return { status: 'registered' };
    });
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

      const slotDuration = effectiveSlotDuration(newSlot);
      if (slotDuration === undefined) return { status: 'duration_too_short' };
      if (reservation.menuId !== undefined) {
        const menu = isScheduleDocumentId(reservation.menuId)
          ? await this.resolveExistingMenu(transaction, tenantId, reservation.menuId)
          : undefined;
        if (!isDuration(menu?.durationMinutes) || slotDuration < menu.durationMinutes) {
          return { status: 'duration_too_short' };
        }
      }

      const oldPath = documentPath(tenantId, 'slots', reservation.slotId);
      const oldSlot = readSlot(await transaction.get(oldPath));
      if (oldSlot?.status !== 'reserved') return { status: 'not_found' };
      transaction.update(oldPath, { status: 'open' });
      transaction.update(newPath, { status: 'reserved' });
      transaction.updateReservation(reservationPath, { slotId: newSlotId }, REMINDER_ALL_FIELDS);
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

  async createWaitlist(tenantId: string, waitlistId: string, registration: string | WaitlistRegistration): Promise<void> {
    const path = documentPath(tenantId, 'waitlists', waitlistId);
    if (typeof registration === 'string') {
      documentPath(tenantId, 'slots', registration);
      await this.store.create(path, { slotId: registration });
      return;
    }
    const { slotId, targetDate, userId, menuId, status = 'waiting', createdAt = this.now() } = registration;
    if (slotId === undefined && targetDate === undefined) throw new TypeError('A slotId or targetDate is required');
    if (slotId !== undefined) documentPath(tenantId, 'slots', slotId);
    if (menuId !== undefined) documentPath(tenantId, 'menus', menuId);
    if (targetDate !== undefined && !isScheduleDate(targetDate)) throw new TypeError('Invalid targetDate');
    await this.store.create(path, {
      status, createdAt,
      ...(slotId !== undefined && { slotId }), ...(targetDate !== undefined && { targetDate }),
      ...(userId !== undefined && { userId }), ...(menuId !== undefined && { menuId }),
    });
  }

  async listMatchingWaitlists(
    tenantId: string, { slotId, targetDate, slotDurationMinutes, excludeUserId, limit }: WaitlistMatchOptions,
  ): Promise<StoredWaitlist[]> {
    const waitlistsPath = collectionPath(tenantId, 'waitlists');
    if (!isDuration(slotDurationMinutes)) return [];
    const rows = await this.store.query<'waitlists'>(waitlistsPath, 'status', 'waiting');
    const candidates = rows.flatMap(({ id, data }) => {
      const record = readWaitlist(data);
      return record && isScheduleDocumentId(record.menuId) &&
        (record.slotId === slotId || record.targetDate === targetDate) &&
        (excludeUserId === undefined || record.userId !== excludeUserId)
        ? [{ ...record, id, menuId: record.menuId }]
        : [];
    });
    const menuIds = new Set(candidates.map(({ menuId }) => menuId));
    const eligibleMenus = new Set(await Promise.all([...menuIds].map(async (id) => {
      const menu = await this.getMenu(tenantId, id);
      return isDuration(menu?.durationMinutes) && menu.durationMinutes <= slotDurationMinutes ? id : undefined;
    })));
    return candidates.filter(({ menuId }) => eligibleMenus.has(menuId))
      .sort((a, b) => (a.createdAt?.getTime() ?? Infinity) - (b.createdAt?.getTime() ?? Infinity)
        || a.id.localeCompare(b.id))
      .slice(0, Math.max(0, limit ?? candidates.length));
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

  async listTenantIds(): Promise<string[]> {
    const ids = await this.store.listTenantIds();
    return [...new Set(ids.filter((id) => isTenantId(id)))].sort((a, b) => a.localeCompare(b));
  }

  async listDayBeforeReminderTargets(tenantId: string, targetDate: string): Promise<DayBeforeReminderTarget[]> {
    assertTenantId(tenantId);
    if (!isScheduleDate(targetDate)) throw new TypeError('Invalid targetDate');
    const rows = await this.store.query<'reservations'>(
      collectionPath(tenantId, 'reservations'),
      'status',
      'confirmed',
    );
    const targets = await Promise.all(rows.map(async ({ id, data }) => {
      const reservation = readReservation(data);
      if (reservation?.status !== 'confirmed' || !isScheduleDocumentId(reservation.slotId)) {
        return undefined;
      }
      const slot = readSlot(await this.store.get(documentPath(tenantId, 'slots', reservation.slotId)));
      if (!slot?.startAt || refillTargetDate(slot.startAt) !== targetDate) return undefined;
      const menu = reservation.menuId && isScheduleDocumentId(reservation.menuId)
        ? await this.resolveExistingMenu(this.store, tenantId, reservation.menuId)
        : undefined;
      const menuName = menu?.name?.trim() ? menu.name : DEFAULT_MENU_NAME;
      const durationMinutes =
        effectiveSlotDuration(slot) ??
        (isDuration(menu?.durationMinutes) ? menu.durationMinutes : DEFAULT_SLOT_DURATION_MINUTES);
      return {
        tenantId,
        reservationId: id,
        slotId: reservation.slotId,
        ...(reservation.userId !== undefined && { userId: reservation.userId }),
        startAt: slot.startAt,
        durationMinutes,
        menuName,
      } satisfies DayBeforeReminderTarget;
    }));
    return targets
      .filter((item): item is DayBeforeReminderTarget => item !== undefined)
      .sort((a, b) => a.startAt.getTime() - b.startAt.getTime() || a.reservationId.localeCompare(b.reservationId));
  }

  async acquireDayBeforeReminder(
    tenantId: string,
    reservationId: string,
    { expectedStartAt, leaseMs = DEFAULT_REMINDER_LEASE_MS }: { expectedStartAt: Date; leaseMs?: number },
  ): Promise<AcquireDayBeforeReminderResult> {
    const reservationPath = documentPath(tenantId, 'reservations', reservationId);
    if (!(expectedStartAt instanceof Date) || !Number.isFinite(expectedStartAt.getTime())) {
      throw new TypeError('expectedStartAt must be a valid Date');
    }
    if (!Number.isInteger(leaseMs) || leaseMs <= 0) {
      throw new TypeError('leaseMs must be a positive integer');
    }

    return this.store.runTransaction(async (transaction) => {
      const reservation = readReservation(await transaction.get(reservationPath));
      if (
        !reservation ||
        reservation.status !== 'confirmed' ||
        !reservation.userId ||
        !isScheduleDocumentId(reservation.slotId)
      ) {
        return { status: 'not_eligible' };
      }

      const slot = readSlot(await transaction.get(documentPath(tenantId, 'slots', reservation.slotId)));
      if (!slot?.startAt || slot.startAt.getTime() !== expectedStartAt.getTime()) {
        return { status: 'not_eligible' };
      }

      if (
        reservation.reminderSentAt !== undefined &&
        (reservation.reminderSentForStartAt === undefined ||
          reservation.reminderSentForStartAt.getTime() === slot.startAt.getTime())
      ) {
        return { status: 'already_sent' };
      }

      const now = this.now();
      if (reservation.reminderLeaseUntil && reservation.reminderLeaseUntil > now) {
        return { status: 'in_progress' };
      }

      const menu = reservation.menuId && isScheduleDocumentId(reservation.menuId)
        ? await this.resolveExistingMenu(transaction, tenantId, reservation.menuId)
        : undefined;
      const menuName = menu?.name?.trim() ? menu.name : DEFAULT_MENU_NAME;
      const durationMinutes =
        effectiveSlotDuration(slot) ??
        (isDuration(menu?.durationMinutes) ? menu.durationMinutes : DEFAULT_SLOT_DURATION_MINUTES);

      const leaseToken = randomUUID();
      const leaseUntil = new Date(now.getTime() + leaseMs);
      transaction.updateReservation(reservationPath, {
        reminderLeaseUntil: leaseUntil,
        reminderLeaseToken: leaseToken,
      });

      return {
        status: 'acquired',
        leaseToken,
        userId: reservation.userId,
        slotId: reservation.slotId,
        startAt: slot.startAt,
        durationMinutes,
        menuName,
      };
    });
  }

  async completeDayBeforeReminder(
    tenantId: string,
    reservationId: string,
    { leaseToken, sentForStartAt }: { leaseToken: string; sentForStartAt: Date },
  ): Promise<boolean> {
    const reservationPath = documentPath(tenantId, 'reservations', reservationId);
    if (typeof leaseToken !== 'string' || !leaseToken) {
      throw new TypeError('leaseToken must be a non-empty string');
    }
    if (!(sentForStartAt instanceof Date) || !Number.isFinite(sentForStartAt.getTime())) {
      throw new TypeError('sentForStartAt must be a valid Date');
    }

    return this.store.runTransaction(async (transaction) => {
      const reservation = readReservation(await transaction.get(reservationPath));
      if (
        !reservation ||
        reservation.status !== 'confirmed' ||
        reservation.reminderLeaseToken !== leaseToken
      ) {
        return false;
      }
      transaction.updateReservation(
        reservationPath,
        { reminderSentAt: this.now(), reminderSentForStartAt: sentForStartAt },
        REMINDER_LEASE_FIELDS,
      );
      return true;
    });
  }

  async releaseDayBeforeReminder(
    tenantId: string,
    reservationId: string,
    { leaseToken }: { leaseToken: string },
  ): Promise<void> {
    const reservationPath = documentPath(tenantId, 'reservations', reservationId);
    if (typeof leaseToken !== 'string' || !leaseToken) {
      throw new TypeError('leaseToken must be a non-empty string');
    }

    await this.store.runTransaction(async (transaction) => {
      const reservation = readReservation(await transaction.get(reservationPath));
      if (!reservation || reservation.reminderLeaseToken !== leaseToken) return;
      transaction.updateReservation(reservationPath, {}, REMINDER_LEASE_FIELDS);
    });
  }

  async getReservation(tenantId: string, reservationId: string): Promise<Reservation | undefined> {
    return readReservation(await this.store.get(documentPath(tenantId, 'reservations', reservationId)));
  }

  async getWaitlist(tenantId: string, waitlistId: string): Promise<Waitlist | undefined> {
    return readWaitlist(await this.store.get(documentPath(tenantId, 'waitlists', waitlistId)));
  }
}

export type FirestoreAdapter = Pick<TenantAdapter, keyof TenantAdapter>;

export function createFirestoreAdapter(
  firestore: Pick<Firestore, 'collection' | 'doc' | 'runTransaction'>,
  now = () => new Date(),
): FirestoreAdapter {
  return new TenantAdapter({
    async listTenantIds() {
      const docs = await firestore.collection('tenants').listDocuments();
      return docs.map((doc) => doc.id);
    },
    async listMenus(path) {
      const snapshot = await firestore.collection(path).get();
      return snapshot.docs.map((doc) => ({ ...doc.data() as Menu, id: doc.id }));
    },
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
        async listMenus(path) {
          const snapshot = await transaction.get(firestore.collection(path));
          return snapshot.docs.map((doc) => ({ ...doc.data() as Menu, id: doc.id }));
        },
        async query<K extends Collection>(path: string, field: keyof Collections[K], value: string) {
          const query = firestore.collection(path).where(String(field), '==', value);
          const snapshot = await transaction.get(query);
          return snapshot.docs.map((doc) => ({ id: doc.id, data: doc.data() as Collections[K] }));
        },
        set(path, data) {
          transaction.set(firestore.doc(path), data);
        },
        async get(path) {
          return (await transaction.get(firestore.doc(path))).data();
        },
        create(path, data) {
          transaction.create(firestore.doc(path), data);
        },
        update(path, data) {
          transaction.update(firestore.doc(path), data);
        },
        updateReservation(path, data, clearFields) {
          const patch: Record<string, unknown> = { ...data };
          for (const field of clearFields ?? []) patch[field] = FieldValue.delete();
          transaction.update(firestore.doc(path), patch);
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

  async function listMenus(path: string): Promise<StoredMenu[]> {
    const prefix = path + '/';
    return [...records].flatMap(([key, data]) => key.startsWith(prefix)
      ? [{ ...structuredClone(data as Menu), id: key.slice(prefix.length) }]
      : []);
  }

  async function query<K extends Collection>(path: string, field: keyof Collections[K], value: string) {
    const prefix = path + '/';
    return [...records].flatMap(([key, record]) => {
      const data = record as Collections[K];
      return key.startsWith(prefix) && data[field] === value
        ? [{ id: key.slice(prefix.length), data: structuredClone(data) }]
        : [];
    });
  }

  function runTransaction<T>(operation: (transaction: Transaction) => Promise<T>): Promise<T> {
    const result = tail.then(async () => {
      const pending = new Map<string, RecordData>();
      const value = await operation({
        listMenus,
        query,
        set(path, data) {
          pending.set(path, structuredClone(data));
        },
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
        updateReservation(path, data, clearFields) {
          if (!records.has(path)) throw new Error('Document does not exist');
          const updated = { ...structuredClone(records.get(path)), ...structuredClone(data) } as Record<string, unknown>;
          for (const field of clearFields ?? []) delete updated[field];
          pending.set(path, updated as unknown as RecordData);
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

  async function listTenantIds(): Promise<string[]> {
    const tenants = new Set<string>();
    for (const key of records.keys()) {
      const match = /^tenants\/([^/]+)\//.exec(key);
      if (match?.[1]) tenants.add(match[1]);
    }
    return [...tenants];
  }

  return new TenantAdapter({
    listTenantIds,
    listMenus,
    query,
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
