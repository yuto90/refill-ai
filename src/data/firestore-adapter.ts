import { createHash } from 'node:crypto';
import { FieldValue, Firestore, Timestamp } from '@google-cloud/firestore';
import {
  APPLICATION_TTL_DAYS,
  assertTenantId,
  CONVERSATION_STATE_TTL_MS,
  DEFAULT_APPLICATION_TIMEOUT_MINUTES,
  DEFAULT_MENU,
  DEFAULT_MENU_ID,
  effectiveSlotDuration,
  hasRefillLeadTime,
  isBookableMenu,
  isConversationFlow,
  isCustomerVisitType,
  isDuration,
  isScheduleDate,
  isScheduleDocumentId,
  REFILL_LEAD_MINUTES,
  refillTargetDate,
  type AdminRepository,
  type AdvanceApplicationResult,
  type Application,
  type ApproveApplicationResult,
  type BookingRepository,
  type CancelWaitlistResult,
  type ClaimOpenSlotResult,
  type CloseSlotResult,
  type ConversationState,
  type ConversationStateData,
  type DailyReservation,
  type DailyScheduleSummary,
  type Menu,
  type OpenSlotOptions,
  type RefillClaimResult,
  type RefillDispatch,
  type Reservation,
  type ReservationOwner,
  type ScheduleRepository,
  type SetConversationStateInput,
  type Slot,
  type SlotCloseReason,
  type StoredApplication,
  type StoredMenu,
  type StoredRefillDispatch,
  type StoredWaitlist,
  type SubmitApplicationInput,
  type SubmitApplicationResult,
  type Waitlist,
  type WaitlistMatchOptions,
  type WaitlistProfile,
  type WaitlistProfileInput,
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
  waitlistProfiles: WaitlistProfile;
  applications: Application;
  conversationStates: ConversationState;
}

type RecordData = Collections[keyof Collections];
type Collection = keyof Collections;

interface Reader {
  listMenus(path: string): Promise<StoredMenu[]>;
  query<K extends Collection>(path: string, field: keyof Collections[K], value: string):
    Promise<{ id: string; data: Collections[K] }[]>;
  get(path: string): Promise<unknown>;
}

interface Transaction extends Reader {
  set(path: string, data: RecordData): void;
  create(path: string, data: RecordData): void;
  update(path: string, data: Partial<RecordData>, deleteFields?: string[]): void;
  delete(path: string): void;
  completeWebhookEvent(path: string, processedAt: Date): void;
}

interface Store extends Reader {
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
  const slot = value as (Omit<Slot, 'startAt' | 'closedAt'> & {
    startAt?: Date | Timestamp;
    closedAt?: Date | Timestamp;
  }) | undefined;
  if (!slot) return undefined;
  const { startAt, closedAt, ...data } = slot;
  return {
    ...data,
    ...(startAt && { startAt: asDate(startAt) }),
    ...(closedAt && { closedAt: asDate(closedAt) }),
  };
}

function readWaitlistProfile(value: unknown): WaitlistProfile | undefined {
  const profile = value as (Omit<WaitlistProfile, 'updatedAt'> & { updatedAt: Date | Timestamp }) | undefined;
  if (!profile) return undefined;
  return { ...profile, updatedAt: asDate(profile.updatedAt) };
}

function readApplication(value: unknown): Application | undefined {
  const app = value as (Omit<Application, 'createdAt' | 'expiresAt' | 'reviewStartedAt' | 'reviewDeadlineAt' | 'decidedAt'> & {
    createdAt: Date | Timestamp;
    expiresAt: Date | Timestamp;
    reviewStartedAt?: Date | Timestamp;
    reviewDeadlineAt?: Date | Timestamp;
    decidedAt?: Date | Timestamp;
  }) | undefined;
  if (!app) return undefined;
  const { createdAt, expiresAt, reviewStartedAt, reviewDeadlineAt, decidedAt, ...data } = app;
  return {
    ...data,
    createdAt: asDate(createdAt),
    expiresAt: asDate(expiresAt),
    ...(reviewStartedAt && { reviewStartedAt: asDate(reviewStartedAt) }),
    ...(reviewDeadlineAt && { reviewDeadlineAt: asDate(reviewDeadlineAt) }),
    ...(decidedAt && { decidedAt: asDate(decidedAt) }),
  };
}

function readConversationState(value: unknown): ConversationState | undefined {
  const state = value as (Omit<ConversationState, 'updatedAt' | 'expiresAt'> & {
    updatedAt: Date | Timestamp;
    expiresAt: Date | Timestamp;
  }) | undefined;
  if (!state) return undefined;
  return {
    ...state,
    data: state.data ?? {},
    updatedAt: asDate(state.updatedAt),
    expiresAt: asDate(state.expiresAt),
  };
}

function normalizeCustomerName(value: unknown): string {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  if (trimmed.length < 1 || trimmed.length > 100) {
    throw new TypeError('customerName must be 1-100 non-whitespace characters');
  }
  return trimmed;
}

function normalizeFreeTextMenu(value: unknown): string {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  if (trimmed.length < 1 || trimmed.length > 200) {
    throw new TypeError('freeTextMenu must be 1-200 non-whitespace characters');
  }
  return trimmed;
}

function sanitizeConversationData(data: ConversationStateData | undefined): ConversationStateData {
  if (!data) return {};
  const result: ConversationStateData = {};
  if (data.customerName !== undefined) {
    if (typeof data.customerName !== 'string') throw new TypeError('Invalid customerName');
    result.customerName = data.customerName;
  }
  if (data.visitType !== undefined) {
    if (!isCustomerVisitType(data.visitType)) throw new TypeError('Invalid visitType');
    result.visitType = data.visitType;
  }
  if (data.menuId !== undefined) {
    if (!isScheduleDocumentId(data.menuId)) throw new TypeError('Invalid menuId');
    result.menuId = data.menuId;
  }
  if (data.freeTextMenu !== undefined) {
    if (typeof data.freeTextMenu !== 'string') throw new TypeError('Invalid freeTextMenu');
    result.freeTextMenu = data.freeTextMenu;
  }
  if (data.targetDate !== undefined) {
    if (!isScheduleDate(data.targetDate)) throw new TypeError('Invalid targetDate');
    result.targetDate = data.targetDate;
  }
  if (data.slotDate !== undefined) {
    if (typeof data.slotDate !== 'string') throw new TypeError('Invalid slotDate');
    result.slotDate = data.slotDate;
  }
  if (data.slotTime !== undefined) {
    if (typeof data.slotTime !== 'string') throw new TypeError('Invalid slotTime');
    result.slotTime = data.slotTime;
  }
  if (data.slotDatetime !== undefined) {
    if (typeof data.slotDatetime !== 'string') throw new TypeError('Invalid slotDatetime');
    result.slotDatetime = data.slotDatetime;
  }
  if (data.durationMinutes !== undefined) {
    if (!isDuration(data.durationMinutes)) throw new TypeError('Invalid durationMinutes');
    result.durationMinutes = data.durationMinutes;
  }
  return result;
}

function sortApplications(a: StoredApplication, b: StoredApplication): number {
  return (a.queueOrder ?? Infinity) - (b.queueOrder ?? Infinity)
    || a.createdAt.getTime() - b.createdAt.getTime()
    || a.id.localeCompare(b.id);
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

class TenantAdapter implements ScheduleRepository, BookingRepository, AdminRepository {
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
    tenantId: string,
    dispatchId: string,
    initial: Pick<RefillDispatch, 'slotId' | 'recipients'> & Partial<Pick<RefillDispatch, 'cancelledReservationId' | 'batchNumber'>>,
  ): Promise<RefillDispatch | 'busy' | 'complete'> {
    const path = documentPath(tenantId, 'refillDispatches', dispatchId);
    return this.store.runTransaction(async (transaction) => {
      const current = this.readRefillDispatch(await transaction.get(path));
      if (current?.dispatchedAt) return 'complete';
      const now = this.now();
      if (current && current.leaseUntil > now) return 'busy';
      const leaseUntil = new Date(now.getTime() + 25_000);
      const initialRecord: Omit<RefillDispatch, 'leaseUntil'> = {
        slotId: initial.slotId,
        recipients: initial.recipients,
        ...(initial.cancelledReservationId !== undefined && { cancelledReservationId: initial.cancelledReservationId }),
        ...(initial.batchNumber !== undefined && { batchNumber: initial.batchNumber }),
        notifiedUserIds: [],
        failedUserIds: [],
      };
      const dispatch: RefillDispatch = {
        ...(current ?? initialRecord),
        leaseUntil,
      };
      if (current) transaction.update(path, { leaseUntil });
      else transaction.create(path, dispatch);
      return dispatch;
    });
  }

  async listRefillDispatchesBySlot(tenantId: string, slotId: string): Promise<StoredRefillDispatch[]> {
    documentPath(tenantId, 'slots', slotId);
    const rows = await this.store.query<'refillDispatches'>(
      collectionPath(tenantId, 'refillDispatches'), 'slotId', slotId,
    );
    return rows.flatMap(({ id, data }) => {
      const record = this.readRefillDispatch(data);
      return record ? [{ ...record, id }] : [];
    }).sort((a, b) => (a.batchNumber ?? Infinity) - (b.batchNumber ?? Infinity) || a.id.localeCompare(b.id));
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
      if (slot.status === 'closed') return { status: 'closed' as const };
      const desired = blocked ? 'blocked' : 'open';
      if (slot.status === desired) return { status: 'unchanged' as const };
      transaction.update(path, { status: desired });
      return { status: 'updated' as const };
    });
  }

  async listSlotsByDate(tenantId: string, targetDate: string) {
    if (!isScheduleDate(targetDate)) throw new TypeError('Invalid targetDate');
    const path = collectionPath(tenantId, 'slots');
    const rows = (await Promise.all(['open', 'reserved', 'blocked', 'closed'].map((status) =>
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
    tenantId: string, { waitlistId, targetDate, userId, menuId, freeTextMenu }: {
      waitlistId: string; targetDate: string; userId: string; menuId?: string; freeTextMenu?: string;
    },
  ): ReturnType<BookingRepository['registerWaitlist']> {
    const path = documentPath(tenantId, 'waitlists', waitlistId);
    if (menuId !== undefined) documentPath(tenantId, 'menus', menuId);
    const waitlists = collectionPath(tenantId, 'waitlists');
    const guard = menuId !== undefined
      ? guardPath(tenantId, ['waitlist', userId, menuId, targetDate])
      : guardPath(tenantId, ['waitlist-free', userId, targetDate]);

    return this.store.runTransaction(async (transaction) => {
      if (!isScheduleDate(targetDate)) return { status: 'invalid_date' };
      await transaction.get(guard);
      const previous = await transaction.get(path) as Waitlist | undefined;
      const rows = await transaction.query<'waitlists'>(waitlists, 'userId', userId);
      const menu = menuId !== undefined ? await this.resolveNewBookingMenu(transaction, tenantId, menuId) : undefined;
      const createdAt = this.now();
      if (targetDate < refillTargetDate(createdAt)) return { status: 'invalid_date' };
      if (!userId) return { status: 'not_found' };
      if (menuId !== undefined) {
        if (!isBookableMenu(menu)) return { status: 'not_found' };
      } else {
        const trimmedFreeText = typeof freeTextMenu === 'string' ? freeTextMenu.trim() : '';
        if (trimmedFreeText.length < 1 || trimmedFreeText.length > 200) return { status: 'not_found' };
      }
      const normalizedFreeText = menuId === undefined && typeof freeTextMenu === 'string' ? freeTextMenu.trim() : undefined;
      const matches = (data: Waitlist) =>
        data.userId === userId && data.targetDate === targetDate &&
        (menuId !== undefined ? data.menuId === menuId : data.menuId === undefined);
      if ((previous && matches(previous)) || rows.some(({ data }) => data.status === 'waiting' && matches(data))) {
        return { status: 'already_waiting' };
      }
      if (previous) return { status: 'not_found' };
      transaction.set(guard, { operationId: waitlistId });
      transaction.create(path, {
        targetDate, userId, status: 'waiting', createdAt,
        ...(menuId !== undefined ? { menuId } : { freeTextMenu: normalizedFreeText }),
      });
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

  async createWaitlist(tenantId: string, waitlistId: string, registration: string | WaitlistRegistration): Promise<void> {
    const path = documentPath(tenantId, 'waitlists', waitlistId);
    if (typeof registration === 'string') {
      documentPath(tenantId, 'slots', registration);
      await this.store.create(path, { slotId: registration });
      return;
    }
    const { slotId, targetDate, userId, menuId, freeTextMenu, status = 'waiting', createdAt = this.now() } = registration;
    if (slotId === undefined && targetDate === undefined) throw new TypeError('A slotId or targetDate is required');
    if (slotId !== undefined) documentPath(tenantId, 'slots', slotId);
    if (menuId !== undefined) documentPath(tenantId, 'menus', menuId);
    if (targetDate !== undefined && !isScheduleDate(targetDate)) throw new TypeError('Invalid targetDate');
    const normalizedFreeText = freeTextMenu !== undefined ? normalizeFreeTextMenu(freeTextMenu) : undefined;
    await this.store.create(path, {
      status, createdAt,
      ...(slotId !== undefined && { slotId }), ...(targetDate !== undefined && { targetDate }),
      ...(userId !== undefined && { userId }), ...(menuId !== undefined && { menuId }),
      ...(normalizedFreeText !== undefined && { freeTextMenu: normalizedFreeText }),
    });
  }

  async listWaitlistsByUser(
    tenantId: string, userId: string, options: { status?: Waitlist['status'] } = {},
  ): Promise<StoredWaitlist[]> {
    const rows = await this.store.query<'waitlists'>(collectionPath(tenantId, 'waitlists'), 'userId', userId);
    return rows.flatMap(({ id, data }) => {
      const record = readWaitlist(data);
      if (!record || record.userId !== userId) return [];
      if (options.status !== undefined && record.status !== options.status) return [];
      return [{ ...record, id }];
    }).sort((a, b) =>
      (a.targetDate ?? '').localeCompare(b.targetDate ?? '')
      || (a.createdAt?.getTime() ?? Infinity) - (b.createdAt?.getTime() ?? Infinity)
      || a.id.localeCompare(b.id));
  }

  async cancelWaitlist(
    tenantId: string, { waitlistId, userId }: { waitlistId: string; userId: string },
  ): Promise<CancelWaitlistResult> {
    const path = documentPath(tenantId, 'waitlists', waitlistId);
    return this.store.runTransaction(async (transaction) => {
      const record = readWaitlist(await transaction.get(path));
      if (!userId || record?.userId !== userId) return { status: 'not_found' };
      if (record.status === 'cancelled') return { status: 'already_cancelled' };
      if (record.status !== 'waiting') return { status: 'not_found' };
      transaction.update(path, { status: 'cancelled' });
      return { status: 'cancelled' };
    });
  }

  async listMatchingWaitlists(
    tenantId: string, { slotId, targetDate, slotDurationMinutes, excludeUserId, excludeUserIds, limit }: WaitlistMatchOptions,
  ): Promise<StoredWaitlist[]> {
    const waitlistsPath = collectionPath(tenantId, 'waitlists');
    if (!isDuration(slotDurationMinutes)) return [];
    const excluded = new Set<string>(excludeUserIds ?? []);
    if (excludeUserId !== undefined) excluded.add(excludeUserId);
    const rows = await this.store.query<'waitlists'>(waitlistsPath, 'status', 'waiting');
    const menuCandidates: (StoredWaitlist & { menuId: string })[] = [];
    const freeTextCandidates: StoredWaitlist[] = [];
    for (const { id, data } of rows) {
      const record = readWaitlist(data);
      if (!record || (record.userId !== undefined && excluded.has(record.userId))) continue;
      if (record.menuId === undefined) {
        if (record.targetDate === targetDate) {
          freeTextCandidates.push({ ...record, id });
        }
      } else if (isScheduleDocumentId(record.menuId) &&
        ((slotId !== undefined && record.slotId === slotId) || record.targetDate === targetDate)) {
        menuCandidates.push({ ...record, id, menuId: record.menuId });
      }
    }
    const menuIds = new Set(menuCandidates.map(({ menuId }) => menuId));
    const eligibleMenus = new Set(await Promise.all([...menuIds].map(async (id) => {
      const menu = await this.getMenu(tenantId, id);
      return isDuration(menu?.durationMinutes) && menu.durationMinutes <= slotDurationMinutes ? id : undefined;
    })));
    const matched: StoredWaitlist[] = [
      ...menuCandidates.filter(({ menuId }) => eligibleMenus.has(menuId)),
      ...freeTextCandidates,
    ];
    return matched
      .sort((a, b) => (a.createdAt?.getTime() ?? Infinity) - (b.createdAt?.getTime() ?? Infinity)
        || a.id.localeCompare(b.id))
      .slice(0, Math.max(0, limit ?? matched.length));
  }

  async getWaitlistProfile(tenantId: string, userId: string): Promise<WaitlistProfile | undefined> {
    return readWaitlistProfile(await this.store.get(documentPath(tenantId, 'waitlistProfiles', userId)));
  }

  async upsertWaitlistProfile(
    tenantId: string, userId: string, input: WaitlistProfileInput,
  ): Promise<WaitlistProfile> {
    const path = documentPath(tenantId, 'waitlistProfiles', userId);
    const customerName = normalizeCustomerName(input.customerName);
    if (!isCustomerVisitType(input.visitType)) throw new TypeError('Invalid visitType');
    const hasMenuId = input.menuId !== undefined;
    const hasFreeText = input.freeTextMenu !== undefined;
    if (hasMenuId === hasFreeText) {
      throw new TypeError('Exactly one of menuId or freeTextMenu must be provided');
    }
    if (hasMenuId) documentPath(tenantId, 'menus', input.menuId!);
    const freeTextMenu = hasFreeText ? normalizeFreeTextMenu(input.freeTextMenu) : undefined;
    const profile: WaitlistProfile = {
      customerName,
      visitType: input.visitType,
      ...(hasMenuId ? { menuId: input.menuId } : { freeTextMenu }),
      updatedAt: this.now(),
    };
    await this.store.runTransaction(async (transaction) => {
      transaction.set(path, profile);
    });
    return profile;
  }

  async deleteWaitlistProfile(tenantId: string, userId: string): Promise<boolean> {
    const path = documentPath(tenantId, 'waitlistProfiles', userId);
    return this.store.runTransaction(async (transaction) => {
      const existing = await transaction.get(path);
      if (existing === undefined) return false;
      transaction.delete(path);
      return true;
    });
  }

  async submitApplication(
    tenantId: string, input: SubmitApplicationInput,
  ): Promise<SubmitApplicationResult> {
    const slotPath = documentPath(tenantId, 'slots', input.slotId);
    const appPath = documentPath(tenantId, 'applications', input.applicationId);
    const appsPath = collectionPath(tenantId, 'applications');
    if (!isScheduleDocumentId(input.userId)) throw new TypeError('Invalid userId');
    const customerName = normalizeCustomerName(input.customerName);
    if (!isCustomerVisitType(input.visitType)) throw new TypeError('Invalid visitType');
    const hasMenuId = input.menuId !== undefined;
    const hasFreeText = input.freeTextMenu !== undefined;
    if (hasMenuId === hasFreeText) {
      throw new TypeError('Exactly one of menuId or freeTextMenu must be provided');
    }
    if (hasMenuId) documentPath(tenantId, 'menus', input.menuId!);
    const freeTextMenu = hasFreeText ? normalizeFreeTextMenu(input.freeTextMenu) : undefined;
    const menuName = input.menuName !== undefined ? input.menuName.trim() : undefined;
    if (input.menuName !== undefined && (!menuName || menuName.length > 100)) {
      throw new TypeError('menuName must be 1-100 non-whitespace characters');
    }
    const timeoutMinutes = input.reviewTimeoutMinutes ?? DEFAULT_APPLICATION_TIMEOUT_MINUTES;
    if (!isDuration(timeoutMinutes)) throw new TypeError('reviewTimeoutMinutes must be a positive integer');
    const leadMinutes = input.leadMinutes ?? REFILL_LEAD_MINUTES;
    if (typeof leadMinutes !== 'number' || !Number.isFinite(leadMinutes) || leadMinutes < 0) {
      throw new TypeError('leadMinutes must be a non-negative finite number');
    }

    return this.store.runTransaction(async (transaction) => {
      const slot = readSlot(await transaction.get(slotPath));
      const previous = readApplication(await transaction.get(appPath));
      if (previous) {
        if (previous.slotId === input.slotId && previous.userId === input.userId) {
          return { status: 'already_applied', application: { ...previous, id: input.applicationId } };
        }
        return { status: 'not_found' };
      }
      if (!slot) return { status: 'not_found' };
      const slotRows = await transaction.query<'applications'>(appsPath, 'slotId', input.slotId);
      const existingByUser = slotRows
        .map(({ id, data }) => ({ id, data: readApplication(data) }))
        .find((row): row is { id: string; data: Application } =>
          row.data !== undefined && row.data.userId === input.userId);
      if (existingByUser) {
        return { status: 'already_applied', application: { ...existingByUser.data, id: existingByUser.id } };
      }
      if (slot.status !== 'open') return { status: 'slot_closed' };
      const now = this.now();
      if (slot.startAt !== undefined && !hasRefillLeadTime(slot.startAt, now, leadMinutes)) {
        return { status: 'too_close' };
      }

      const hasReviewing = slotRows.some(({ data }) => data.status === 'reviewing');
      const queueOrder = (slot.applicationSequence ?? 0) + 1;
      const ttlAnchor = Math.max(now.getTime(), slot.startAt?.getTime() ?? 0);
      const expiresAt = new Date(ttlAnchor + APPLICATION_TTL_DAYS * DAY_MS);
      const promotedToReview = !hasReviewing;
      const application: Application = {
        slotId: input.slotId,
        userId: input.userId,
        customerName,
        visitType: input.visitType,
        ...(hasMenuId ? { menuId: input.menuId } : { freeTextMenu }),
        ...(menuName !== undefined && { menuName }),
        status: promotedToReview ? 'reviewing' : 'queued',
        queueOrder,
        createdAt: now,
        expiresAt,
        ...(promotedToReview && {
          reviewStartedAt: now,
          reviewDeadlineAt: new Date(now.getTime() + timeoutMinutes * 60_000),
        }),
      };

      transaction.create(appPath, application);
      transaction.update(slotPath, {
        applicationSequence: queueOrder,
        ...(promotedToReview && { reviewingApplicationId: input.applicationId }),
      });
      return {
        status: 'submitted',
        application: { ...application, id: input.applicationId },
        promotedToReview,
      };
    });
  }

  async approveApplication(
    tenantId: string, { slotId, applicationId }: { slotId: string; applicationId: string },
  ): Promise<ApproveApplicationResult> {
    const slotPath = documentPath(tenantId, 'slots', slotId);
    const appPath = documentPath(tenantId, 'applications', applicationId);
    const appsPath = collectionPath(tenantId, 'applications');
    const waitlistsPath = collectionPath(tenantId, 'waitlists');

    return this.store.runTransaction(async (transaction) => {
      const slot = readSlot(await transaction.get(slotPath));
      const target = readApplication(await transaction.get(appPath));
      if (!slot || !target || target.slotId !== slotId) return { status: 'not_found' };
      if (target.status === 'approved' && slot.status === 'reserved' && slot.approvedApplicationId === applicationId) {
        return { status: 'already_approved', application: { ...target, id: applicationId }, slot };
      }
      if (slot.status === 'reserved') {
        return { status: 'already_filled', approvedApplicationId: slot.approvedApplicationId };
      }
      if (slot.status !== 'open') return { status: 'slot_closed' };
      if (target.status !== 'reviewing') {
        return { status: 'not_reviewing', currentStatus: target.status };
      }

      const [slotRows, userWaitlists] = await Promise.all([
        transaction.query<'applications'>(appsPath, 'slotId', slotId),
        transaction.query<'waitlists'>(waitlistsPath, 'userId', target.userId),
      ]);
      const now = this.now();
      const updatedTarget: StoredApplication = { ...target, id: applicationId, status: 'approved', decidedAt: now };
      const { reviewingApplicationId: _cleared, ...slotRest } = slot;
      const updatedSlot: Slot = { ...slotRest, status: 'reserved', approvedApplicationId: applicationId };

      transaction.update(appPath, { status: 'approved', decidedAt: now });
      transaction.update(slotPath, { status: 'reserved', approvedApplicationId: applicationId }, ['reviewingApplicationId']);

      const otherApplications: StoredApplication[] = [];
      for (const { id, data } of slotRows) {
        if (id === applicationId) continue;
        const app = readApplication(data);
        if (!app) continue;
        if (app.status === 'queued' || app.status === 'reviewing') {
          transaction.update(documentPath(tenantId, 'applications', id), { status: 'closed', decidedAt: now });
          otherApplications.push({ ...app, id, status: 'closed', decidedAt: now });
        } else {
          otherApplications.push({ ...app, id });
        }
      }
      otherApplications.sort(sortApplications);

      const targetDate = slot.startAt ? refillTargetDate(slot.startAt) : undefined;
      for (const { id, data } of userWaitlists) {
        if (data.userId === target.userId && data.status === 'waiting' &&
          (data.slotId === slotId || (targetDate !== undefined && data.targetDate === targetDate))) {
          transaction.update(documentPath(tenantId, 'waitlists', id), { status: 'converted' });
        }
      }

      return { status: 'approved', application: updatedTarget, otherApplications, slot: updatedSlot };
    });
  }

  private async advanceApplication(
    tenantId: string,
    { slotId, applicationId, reviewTimeoutMinutes }: {
      slotId: string; applicationId: string; reviewTimeoutMinutes?: number;
    },
    outcome: 'rejected' | 'timed_out',
  ): Promise<AdvanceApplicationResult> {
    const slotPath = documentPath(tenantId, 'slots', slotId);
    const appPath = documentPath(tenantId, 'applications', applicationId);
    const appsPath = collectionPath(tenantId, 'applications');
    const timeoutMinutes = reviewTimeoutMinutes ?? DEFAULT_APPLICATION_TIMEOUT_MINUTES;
    if (!isDuration(timeoutMinutes)) throw new TypeError('reviewTimeoutMinutes must be a positive integer');

    return this.store.runTransaction(async (transaction) => {
      const slot = readSlot(await transaction.get(slotPath));
      const target = readApplication(await transaction.get(appPath));
      if (!slot || !target || target.slotId !== slotId) return { status: 'not_found' };
      if (slot.status !== 'open') return { status: 'slot_closed' };
      if (target.status !== 'reviewing') {
        return { status: 'already_decided', currentStatus: target.status };
      }
      const now = this.now();
      if (outcome === 'timed_out' && target.reviewDeadlineAt && now < target.reviewDeadlineAt) {
        return { status: 'not_due', reviewDeadlineAt: target.reviewDeadlineAt };
      }

      const slotRows = await transaction.query<'applications'>(appsPath, 'slotId', slotId);
      const queued = slotRows
        .flatMap(({ id, data }) => {
          if (id === applicationId) return [];
          const app = readApplication(data);
          return app?.status === 'queued' ? [{ ...app, id }] : [];
        })
        .sort(sortApplications);
      const next = queued[0];

      const updatedTarget: StoredApplication = { ...target, id: applicationId, status: outcome, decidedAt: now };
      transaction.update(appPath, { status: outcome, decidedAt: now });

      if (next) {
        const reviewDeadlineAt = new Date(now.getTime() + timeoutMinutes * 60_000);
        const promotedNext: StoredApplication = {
          ...next,
          status: 'reviewing',
          reviewStartedAt: now,
          reviewDeadlineAt,
        };
        transaction.update(documentPath(tenantId, 'applications', next.id), {
          status: 'reviewing',
          reviewStartedAt: now,
          reviewDeadlineAt,
        });
        transaction.update(slotPath, { reviewingApplicationId: next.id });
        return {
          status: outcome,
          application: updatedTarget,
          nextApplication: promotedNext,
          exhausted: false,
        };
      }

      transaction.update(slotPath, {}, ['reviewingApplicationId']);
      return {
        status: outcome,
        application: updatedTarget,
        exhausted: true,
      };
    });
  }

  async rejectApplication(
    tenantId: string,
    options: { slotId: string; applicationId: string; reviewTimeoutMinutes?: number },
  ): Promise<AdvanceApplicationResult> {
    return this.advanceApplication(tenantId, options, 'rejected');
  }

  async timeoutApplication(
    tenantId: string,
    options: { slotId: string; applicationId: string; reviewTimeoutMinutes?: number },
  ): Promise<AdvanceApplicationResult> {
    return this.advanceApplication(tenantId, options, 'timed_out');
  }

  async getApplication(tenantId: string, applicationId: string): Promise<StoredApplication | undefined> {
    const app = readApplication(await this.store.get(documentPath(tenantId, 'applications', applicationId)));
    return app ? { ...app, id: applicationId } : undefined;
  }

  async listApplicationsBySlot(tenantId: string, slotId: string): Promise<StoredApplication[]> {
    documentPath(tenantId, 'slots', slotId);
    const rows = await this.store.query<'applications'>(collectionPath(tenantId, 'applications'), 'slotId', slotId);
    return rows.flatMap(({ id, data }) => {
      const app = readApplication(data);
      return app ? [{ ...app, id }] : [];
    }).sort(sortApplications);
  }

  async listApplicationsByUser(tenantId: string, userId: string): Promise<StoredApplication[]> {
    const rows = await this.store.query<'applications'>(collectionPath(tenantId, 'applications'), 'userId', userId);
    return rows.flatMap(({ id, data }) => {
      const app = readApplication(data);
      return app && app.userId === userId ? [{ ...app, id }] : [];
    }).sort(sortApplications);
  }

  async closeSlot(
    tenantId: string, { slotId, reason }: { slotId: string; reason: SlotCloseReason },
  ): Promise<CloseSlotResult> {
    const slotPath = documentPath(tenantId, 'slots', slotId);
    const appsPath = collectionPath(tenantId, 'applications');
    if (reason !== 'staff_cancelled' && reason !== 'auto_closed') {
      throw new TypeError('Invalid slot close reason');
    }

    return this.store.runTransaction(async (transaction) => {
      const slot = readSlot(await transaction.get(slotPath));
      if (!slot) return { status: 'not_found' };
      if (slot.status === 'reserved') {
        return { status: 'already_reserved', approvedApplicationId: slot.approvedApplicationId };
      }
      if (slot.status === 'closed') {
        return { status: 'already_closed', closedReason: slot.closedReason };
      }

      const slotRows = await transaction.query<'applications'>(appsPath, 'slotId', slotId);
      const now = this.now();
      const { reviewingApplicationId: _cleared, ...slotRest } = slot;
      const updatedSlot: Slot = { ...slotRest, status: 'closed', closedReason: reason, closedAt: now };
      transaction.update(
        slotPath,
        { status: 'closed', closedReason: reason, closedAt: now },
        ['reviewingApplicationId'],
      );

      const applications: StoredApplication[] = [];
      for (const { id, data } of slotRows) {
        const app = readApplication(data);
        if (!app) continue;
        if (app.status === 'reviewing' || app.status === 'queued') {
          transaction.update(documentPath(tenantId, 'applications', id), { status: 'closed', decidedAt: now });
          applications.push({ ...app, id, status: 'closed', decidedAt: now });
        } else {
          applications.push({ ...app, id });
        }
      }
      applications.sort(sortApplications);

      return { status: 'closed', slot: updatedSlot, applications };
    });
  }

  async getConversationState(tenantId: string, userId: string): Promise<ConversationState | undefined> {
    const state = readConversationState(await this.store.get(documentPath(tenantId, 'conversationStates', userId)));
    if (!state || state.expiresAt <= this.now()) return undefined;
    return state;
  }

  async setConversationState(
    tenantId: string, userId: string, input: SetConversationStateInput,
  ): Promise<ConversationState> {
    const path = documentPath(tenantId, 'conversationStates', userId);
    if (!isConversationFlow(input.flow)) throw new TypeError('Invalid conversation flow');
    const step = typeof input.step === 'string' ? input.step.trim() : '';
    if (step.length < 1 || step.length > 64) throw new TypeError('step must be 1-64 non-whitespace characters');
    const ttlMs = input.ttlMs ?? CONVERSATION_STATE_TTL_MS;
    if (typeof ttlMs !== 'number' || !Number.isFinite(ttlMs) || ttlMs <= 0) {
      throw new TypeError('ttlMs must be a positive finite number');
    }
    const data = sanitizeConversationData(input.data);
    const updatedAt = this.now();
    const state: ConversationState = {
      flow: input.flow,
      step,
      data,
      updatedAt,
      expiresAt: new Date(updatedAt.getTime() + ttlMs),
    };
    await this.store.runTransaction(async (transaction) => {
      transaction.set(path, state);
    });
    return state;
  }

  async clearConversationState(tenantId: string, userId: string): Promise<void> {
    const path = documentPath(tenantId, 'conversationStates', userId);
    await this.store.runTransaction(async (transaction) => {
      if (await transaction.get(path) !== undefined) transaction.delete(path);
    });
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
    const reservation = await this.store.get(documentPath(tenantId, 'reservations', reservationId)) as
      Reservation | undefined;
    return reservation?.bookedStartAt
      ? { ...reservation, bookedStartAt: asDate(reservation.bookedStartAt) }
      : reservation;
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
        update(path, data, deleteFields = []) {
          const patch: Record<string, unknown> = { ...data };
          for (const field of deleteFields) patch[field] = FieldValue.delete();
          transaction.update(firestore.doc(path), patch);
        },
        delete(path) {
          transaction.delete(firestore.doc(path));
        },
        completeWebhookEvent(path, processedAt) {
          transaction.update(firestore.doc(path), {
            status: 'processed',
            processedAt,
            replyToken: FieldValue.delete(),
            text: FieldValue.delete(),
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

  const DELETED = Symbol('deleted');

  function runTransaction<T>(operation: (transaction: Transaction) => Promise<T>): Promise<T> {
    const result = tail.then(async () => {
      const pending = new Map<string, RecordData | typeof DELETED>();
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
          const existingPending = pending.get(path);
          if ((records.has(path) && existingPending !== DELETED) || (existingPending !== undefined && existingPending !== DELETED)) {
            throw new Error('Document already exists');
          }
          pending.set(path, structuredClone(data));
        },
        update(path, data, deleteFields = []) {
          const base = pending.has(path) ? pending.get(path) : records.get(path);
          if (!base || base === DELETED) throw new Error('Document does not exist');
          const updated = { ...structuredClone(base), ...structuredClone(data) } as Record<string, unknown>;
          for (const field of deleteFields) delete updated[field];
          pending.set(path, updated as RecordData);
        },
        delete(path) {
          pending.set(path, DELETED);
        },
        completeWebhookEvent(path, processedAt) {
          const event = { ...records.get(path) as WebhookEvent };
          delete event.replyToken;
          delete event.text;
          pending.set(path, { ...event, status: 'processed', processedAt: new Date(processedAt) });
        },
      });
      for (const [path, data] of pending) {
        if (data === DELETED) records.delete(path);
        else records.set(path, data);
      }
      return value;
    });
    tail = result.then(() => undefined, () => undefined);
    return result;
  }

  return new TenantAdapter({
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
