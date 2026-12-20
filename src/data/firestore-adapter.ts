import { createHash, randomUUID } from 'node:crypto';
import { FieldValue, Firestore, Timestamp } from '@google-cloud/firestore';
import { refillEscalationTaskId } from '../refill-task.js';
import { getE2eExecutionScope, StaleE2eEpochError } from '../services/e2e-auth.js';
import {
  E2E_TENANT_SUBCOLLECTIONS,
  APPLICATION_TTL_DAYS,
  assertTenantId,
  calculateFlexWaitlistExpiresAt,
  DEFAULT_APPLICATION_TIMEOUT_MINUTES,
  DEFAULT_SLOT_DURATION_MINUTES,
  effectiveSlotDuration,
  fitsSlotDuration,
  hasRefillLeadTime,
  isAmountYen,
  isBillingPlanType,
  isBillingStatus,
  isBookableMenu,
  isCustomerVisitType,
  isDuration,
  isFlexWaitlistBand,
  isMenuEligibleForSlot,
  isScheduleDate,
  isScheduleDocumentId,
  isStripeCheckoutSessionId,
  isStripeEventId,
  isTenantId,
  isYearMonth,
  jstDateString,
  jstYearMonth,
  MAX_INITIAL_MENU_IMPORT_COUNT,
  MAX_MENU_DURATION_MINUTES,
  MAX_MENU_NAME_LENGTH,
  MIN_MENU_DURATION_MINUTES,
  normalizeFlexWaitlistBands,
  REFILL_LEAD_MINUTES,
  refillTargetDate,
  shiftYearMonth,
  type AcquireRefillDispatchResult,
  type AdminRepository,
  type AdvanceApplicationResult,
  type Application,
  type ApproveApplicationResult,
  type BeginRefillPushAttemptResult,
  type BillingPlanType,
  type BillingSignup,
  type BillingStatus,
  type CancelWaitlistResult,
  type ClaimFlexDailyNotificationResult,
  type ClaimStripeWebhookEventResult,
  type CloseSlotResult,
  type CompleteRefillDispatchResult,
  type DailyScheduleSummary,
  type E2ePushLog,
  type E2ePushLogFilter,
  type E2eTenantResetSummary,
  type E2eTenantSettings,
  type E2eTenantSubcollection,
  type FlexDailyNotification,
  type FlexWaitlist,
  type FlexWaitlistBand,
  type InitialMenuImportErrorCode,
  type InitialMenuImportOptions,
  type LinkBillingSignupResult,
  type Menu,
  type MenuUpdatePatch,
  type MonthlyReport,
  type MonthlyStats,
  type MonthlyStatsCounterField,
  type Recovery,
  type RecoveryAmountSource,
  type RefillDispatch,
  type RefillRecipient,
  type RegisterWaitlistResult,
  type ReportSettings,
  type ReportSettingsInput,
  type ReserveRefillDispatchEscalationResult,
  type RolloverFlexDailyNotificationResult,
  type Slot,
  type SlotCloseReason,
  type StoredApplication,
  type StoredE2ePushLog,
  type StoredMenu,
  type StoredRefillDispatch,
  type StoredWaitlist,
  type StripeWebhookEvent,
  type SubmitApplicationInput,
  type SubmitApplicationResult,
  type SyncStripeBillingInput,
  type SyncStripeBillingResult,
  type TenantBilling,
  type UpdateRecoveryAmountResult,
  type UpsertBillingSignupInput,
  type UpsertTenantBillingInput,
  type Waitlist,
  type WaitlistMatchOptions,
  type WaitlistProfile,
  type WaitlistProfileInput,
  type WaitlistRegistration,
} from './types.js';

interface Collections {
  slots: Slot;
  waitlists: Waitlist;
  flexWaitlists: FlexWaitlist;
  flexDailyNotifications: FlexDailyNotification;
  menus: Menu;
  refillDispatches: RefillDispatch;
  waitlistGuards: { operationId: string };
  waitlistProfiles: WaitlistProfile;
  applications: Application;
  recoveries: Recovery;
  monthlyStats: MonthlyStats;
  settings: ReportSettings | E2eTenantSettings;
  reportDispatches: { month?: string };
  e2ePushLogs: E2ePushLog;
  billing: TenantBilling;
  billingSignups: BillingSignup;
  stripeWebhookEvents: StripeWebhookEvent;
}

type RecordData = Collections[keyof Collections];
type Collection = keyof Collections;
type QueryOperator = '==' | 'array-contains';

interface Reader {
  listMenus(path: string): Promise<StoredMenu[]>;
  listCollection<K extends Collection>(path: string): Promise<{ id: string; data: Collections[K] }[]>;
  query<K extends Collection>(
    path: string,
    field: keyof Collections[K],
    value: string,
    operator?: QueryOperator,
  ): Promise<{ id: string; data: Collections[K] }[]>;
  get(path: string): Promise<unknown>;
}

interface Transaction extends Reader {
  set(path: string, data: RecordData): void;
  create(path: string, data: RecordData): void;
  update(path: string, data: Partial<RecordData>, deleteFields?: string[]): void;
  increment(path: string, field: MonthlyStatsCounterField, by: number, updatedAt: Date): void;
  delete(path: string): void;
}

interface Store extends Reader {
  create(path: string, data: RecordData): Promise<void>;
  runTransaction<T>(operation: (transaction: Transaction) => Promise<T>): Promise<T>;
  listTenantIds(): Promise<string[]>;
  deleteCollection(path: string, options?: { excludeIds?: ReadonlySet<string> }): Promise<number>;
}

const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_MONTHLY_REPORT_RANGE_MONTHS = 60;

export class InitialMenuImportError extends Error {
  constructor(
    readonly code: InitialMenuImportErrorCode,
    message: string,
    readonly existingCount?: number,
  ) {
    super(message);
    this.name = 'InitialMenuImportError';
  }
}

function tenantDocumentPath(tenantId: string): string {
  assertTenantId(tenantId);
  return `tenants/${tenantId}`;
}

function collectionPath(tenantId: string, collection: Collection): string {
  assertTenantId(tenantId);
  return `tenants/${tenantId}/${collection}`;
}

function sanitizeMenuForStorage({ name, durationMinutes, active, priceYen }: Menu): Menu {
  if (typeof name !== 'string' || !name.trim()) throw new TypeError('Menu name must not be empty');
  if (!isDuration(durationMinutes)) throw new TypeError('durationMinutes must be a positive integer');
  if (priceYen !== undefined && !isAmountYen(priceYen)) {
    throw new TypeError('priceYen must be an integer between 0 and 1000000');
  }
  return {
    name,
    durationMinutes,
    ...(active !== undefined && { active }),
    ...(priceYen !== undefined && { priceYen }),
  };
}

function documentPath(tenantId: string, collection: Collection, id: string): string {
  const path = collectionPath(tenantId, collection);
  if (!isScheduleDocumentId(id)) throw new TypeError('Invalid document ID');
  return `${path}/${id}`;
}

function tenantBillingPath(tenantId: string): string {
  return documentPath(tenantId, 'billing', 'current');
}

function billingSignupPath(checkoutSessionId: string): string {
  if (!isStripeCheckoutSessionId(checkoutSessionId)) {
    throw new TypeError('Invalid checkoutSessionId');
  }
  return `billingSignups/${checkoutSessionId}`;
}

function stripeWebhookEventPath(eventId: string): string {
  if (!isStripeEventId(eventId)) {
    throw new TypeError('Invalid stripe eventId');
  }
  return `stripeWebhookEvents/${eventId}`;
}

function asNullableDate(value: unknown): Date | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Timestamp) return value.toDate();
  if (value instanceof Date && Number.isFinite(value.getTime())) return new Date(value.getTime());
  return null;
}

function normalizeOptionalString(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function normalizeStripeEventCreated(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
    return Math.trunc(value);
  }
  return 0;
}

function normalizeSyncRevision(value: unknown): number {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) {
    return value;
  }
  return 0;
}

function hasDirtyCancelFields(raw: unknown): boolean {
  if (!raw || typeof raw !== 'object') return false;
  const rec = raw as Record<string, unknown>;
  return rec.cancelAtPeriodEnd === true || (rec.cancelAt !== undefined && rec.cancelAt !== null);
}

function mergeWithExistingRawDoc<T extends BillingSignup | TenantBilling>(
  raw: unknown,
  nextModel: T,
  deleteFields: readonly string[] = [],
): T {
  const baseRaw = raw && typeof raw === 'object' && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : undefined;
  const merged: Record<string, unknown> = {
    ...(baseRaw ?? {}),
    ...(nextModel as unknown as Record<string, unknown>),
  };
  for (const field of deleteFields) {
    delete merged[field];
  }
  return merged as unknown as T;
}

function buildDirtyCancelCleanupDoc<T extends BillingSignup | TenantBilling>(
  raw: unknown,
  normalized: T,
  nextSyncRevision: number,
  now: Date,
): { stored: T; model: T } {
  const model: T = {
    ...normalized,
    cancelAtPeriodEnd: false,
    cancelAt: null,
    syncRevision: nextSyncRevision,
    updatedAt: now,
  };
  const baseRaw = raw && typeof raw === 'object' && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : (normalized as unknown as Record<string, unknown>);
  const stored = {
    ...baseRaw,
    cancelAtPeriodEnd: false,
    cancelAt: null,
    syncRevision: nextSyncRevision,
    updatedAt: now,
  } as unknown as T;
  return { stored, model };
}

function serializeConflictRecordState(
  rec: Pick<
    TenantBilling,
    | 'stripeSubscriptionId'
    | 'lastStripeEventCreated'
    | 'syncRevision'
    | 'lastStripeEventId'
    | 'status'
    | 'cancelAtPeriodEnd'
    | 'cancelAt'
    | 'currentPeriodEnd'
    | 'trialEnd'
    | 'planType'
  > | undefined,
): string {
  if (!rec) return 'none';
  return [
    rec.stripeSubscriptionId ?? '',
    String(rec.lastStripeEventCreated),
    String(normalizeSyncRevision(rec.syncRevision)),
    rec.lastStripeEventId ?? '',
    rec.status,
    rec.cancelAtPeriodEnd ? '1' : '0',
    String(dateMsOrNull(rec.cancelAt) ?? ''),
    String(dateMsOrNull(rec.currentPeriodEnd) ?? ''),
    String(dateMsOrNull(rec.trialEnd) ?? ''),
    rec.planType,
  ].join(':');
}

function buildSameSecondConflictToken(
  signup: BillingSignup | undefined,
  tenant: TenantBilling | undefined,
): string {
  return `s=${serializeConflictRecordState(signup)}|t=${serializeConflictRecordState(tenant)}`;
}

function dateMsOrNull(value: Date | Timestamp | null | undefined): number | null {
  const dt = asNullableDate(value);
  return dt ? dt.getTime() : null;
}

function resolveCancellationState(params: {
  status: BillingStatus;
  inputCancelAtPeriodEnd: boolean | undefined;
  inputCancelAt: Date | null | undefined;
  fallbackCancelAtPeriodEnd: boolean;
  fallbackCancelAt: Date | null;
}): { cancelAtPeriodEnd: boolean; cancelAt: Date | null } {
  if (params.status === 'canceled') {
    return { cancelAtPeriodEnd: false, cancelAt: null };
  }
  if (params.inputCancelAt !== undefined) {
    const cancelAt = asNullableDate(params.inputCancelAt);
    const baseFlag = params.inputCancelAtPeriodEnd !== undefined
      ? Boolean(params.inputCancelAtPeriodEnd)
      : params.fallbackCancelAtPeriodEnd;
    return {
      cancelAt,
      cancelAtPeriodEnd: baseFlag || cancelAt !== null,
    };
  }
  if (params.inputCancelAtPeriodEnd === false) {
    return { cancelAtPeriodEnd: false, cancelAt: null };
  }
  const cancelAt = asNullableDate(params.fallbackCancelAt);
  const baseFlag = params.inputCancelAtPeriodEnd !== undefined
    ? Boolean(params.inputCancelAtPeriodEnd)
    : params.fallbackCancelAtPeriodEnd;
  return {
    cancelAt,
    cancelAtPeriodEnd: baseFlag || cancelAt !== null,
  };
}

function hasSameSecondFieldDiff(
  existing: Pick<
    TenantBilling,
    'status' | 'cancelAtPeriodEnd' | 'cancelAt' | 'currentPeriodEnd' | 'trialEnd' | 'planType' | 'stripeCustomerId'
  >,
  incoming: {
    status: BillingStatus;
    cancelAtPeriodEnd?: boolean;
    cancelAt?: Date | null;
    currentPeriodEnd?: Date | null;
    trialEnd?: Date | null;
    planType?: BillingPlanType;
    stripeCustomerId?: string | null;
  },
): boolean {
  if (existing.status !== incoming.status) return true;
  if (incoming.cancelAtPeriodEnd !== undefined && existing.cancelAtPeriodEnd !== Boolean(incoming.cancelAtPeriodEnd)) {
    return true;
  }
  if (
    incoming.cancelAt !== undefined
    && dateMsOrNull(existing.cancelAt) !== dateMsOrNull(incoming.cancelAt)
  ) {
    return true;
  }
  if (
    incoming.currentPeriodEnd !== undefined
    && dateMsOrNull(existing.currentPeriodEnd) !== dateMsOrNull(incoming.currentPeriodEnd)
  ) {
    return true;
  }
  if (
    incoming.trialEnd !== undefined
    && dateMsOrNull(existing.trialEnd) !== dateMsOrNull(incoming.trialEnd)
  ) {
    return true;
  }
  if (incoming.planType !== undefined && existing.planType !== incoming.planType) {
    return true;
  }
  if (
    incoming.stripeCustomerId !== undefined
    && existing.stripeCustomerId !== normalizeOptionalString(incoming.stripeCustomerId)
  ) {
    return true;
  }
  return false;
}

function minPositiveTimestamp(a: number | undefined, b: number | undefined): number {
  const va = typeof a === 'number' && Number.isFinite(a) && a > 0 ? Math.trunc(a) : 0;
  const vb = typeof b === 'number' && Number.isFinite(b) && b > 0 ? Math.trunc(b) : 0;
  if (va > 0 && vb > 0) return Math.min(va, vb);
  return va || vb;
}

// Preserve subscription identity, event ordering and access restrictions even when
// a retired plan is no longer recognized. A later Stripe event can resolve it.
function readBillingState(raw: Record<string, unknown>) {
  const status = raw.status === 'free_monitor' ? 'unbilled' : raw.status;
  if (!isBillingStatus(status)) return undefined;
  const planType = isBillingPlanType(raw.planType) ? raw.planType : 'unbilled';
  return {
    status,
    planType,
    ...((planType === 'unbilled' || raw.planTypeResolved === false) && { planTypeResolved: false as const }),
  };
}

function resolveUpsertPlan(
  input: UpsertTenantBillingInput | UpsertBillingSignupInput,
  existing: TenantBilling | BillingSignup | undefined,
) {
  const prior = existing?.stripeSubscriptionId && existing.stripeSubscriptionId !== normalizeOptionalString(input.stripeSubscriptionId)
    ? undefined
    : existing;
  const planType = input.planType ?? prior?.planType ?? 'monthly';
  // Replaying the same provisional value is not confirmation. A changed plan
  // or explicit confirmation can clear the flag for a paid plan.
  const confirmed = input.planTypeResolved ?? (planType === prior?.planType
    ? prior.planTypeResolved !== false
    : input.planType !== undefined);
  const unresolved = planType === 'unbilled' || !confirmed;
  return { planType, ...(unresolved && { planTypeResolved: false as const }) };
}

function readBillingSignup(value: unknown): BillingSignup | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const raw = value as Record<string, unknown>;
  const state = readBillingState(raw);
  if (
    !isStripeCheckoutSessionId(raw.checkoutSessionId)
    || typeof raw.stripeCustomerId !== 'string' || !raw.stripeCustomerId
    || !state
  ) {
    return undefined;
  }
  const createdAt = asNullableDate(raw.createdAt);
  const updatedAt = asNullableDate(raw.updatedAt);
  if (!createdAt || !updatedAt) return undefined;
  const subscriptionCreatedAt = normalizeStripeEventCreated(raw.subscriptionCreatedAt);
  const syncRevision = normalizeSyncRevision(raw.syncRevision);
  const lastStripeEventId = isStripeEventId(raw.lastStripeEventId) ? raw.lastStripeEventId : undefined;
  const cancelAt = state.status === 'canceled' ? null : asNullableDate(raw.cancelAt);
  const cancelAtPeriodEnd = state.status === 'canceled'
    ? false
    : (raw.cancelAtPeriodEnd === true || cancelAt !== null);
  return {
    checkoutSessionId: raw.checkoutSessionId,
    stripeCustomerId: raw.stripeCustomerId,
    stripeSubscriptionId: normalizeOptionalString(raw.stripeSubscriptionId),
    ...state,
    trialEnd: asNullableDate(raw.trialEnd),
    currentPeriodEnd: asNullableDate(raw.currentPeriodEnd),
    cancelAtPeriodEnd,
    cancelAt,
    storeName: normalizeOptionalString(raw.storeName),
    customerEmail: normalizeOptionalString(raw.customerEmail),
    linkedTenantId: isTenantId(raw.linkedTenantId) ? raw.linkedTenantId : null,
    ...(subscriptionCreatedAt > 0 && { subscriptionCreatedAt }),
    lastStripeEventCreated: normalizeStripeEventCreated(raw.lastStripeEventCreated),
    ...(lastStripeEventId !== undefined && { lastStripeEventId }),
    ...(syncRevision > 0 && { syncRevision }),
    createdAt,
    updatedAt,
  };
}

function readTenantBilling(value: unknown, fallbackTenantId?: string): TenantBilling | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const raw = value as Record<string, unknown>;
  const state = readBillingState(raw);
  const tenantId = isTenantId(raw.tenantId)
    ? raw.tenantId
    : (isTenantId(fallbackTenantId) ? fallbackTenantId : null);
  if (!tenantId || !state) {
    return undefined;
  }
  const updatedAt = asNullableDate(raw.updatedAt);
  if (!updatedAt) return undefined;
  const subscriptionCreatedAt = normalizeStripeEventCreated(raw.subscriptionCreatedAt);
  const syncRevision = normalizeSyncRevision(raw.syncRevision);
  const lastStripeEventId = isStripeEventId(raw.lastStripeEventId) ? raw.lastStripeEventId : undefined;
  const cancelAt = state.status === 'canceled' ? null : asNullableDate(raw.cancelAt);
  const cancelAtPeriodEnd = state.status === 'canceled'
    ? false
    : (raw.cancelAtPeriodEnd === true || cancelAt !== null);
  return {
    tenantId,
    stripeCustomerId: normalizeOptionalString(raw.stripeCustomerId),
    stripeSubscriptionId: normalizeOptionalString(raw.stripeSubscriptionId),
    ...state,
    trialEnd: asNullableDate(raw.trialEnd),
    currentPeriodEnd: asNullableDate(raw.currentPeriodEnd),
    cancelAtPeriodEnd,
    cancelAt,
    checkoutSessionId: isStripeCheckoutSessionId(raw.checkoutSessionId) ? raw.checkoutSessionId : null,
    ...(subscriptionCreatedAt > 0 && { subscriptionCreatedAt }),
    lastStripeEventCreated: normalizeStripeEventCreated(raw.lastStripeEventCreated),
    ...(lastStripeEventId !== undefined && { lastStripeEventId }),
    ...(syncRevision > 0 && { syncRevision }),
    updatedAt,
  };
}

function readStripeWebhookEvent(value: unknown): StripeWebhookEvent | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const raw = value as Record<string, unknown>;
  if (
    !isStripeEventId(raw.eventId)
    || typeof raw.type !== 'string' || !raw.type
    || (raw.status !== 'processing' && raw.status !== 'completed')
  ) {
    return undefined;
  }
  const claimedAt = asNullableDate(raw.claimedAt);
  if (!claimedAt) return undefined;
  const completedAt = asNullableDate(raw.completedAt);
  const claimToken = normalizeOptionalString(raw.claimToken) ?? undefined;
  return {
    eventId: raw.eventId,
    type: raw.type,
    status: raw.status,
    stripeCreated: normalizeStripeEventCreated(raw.stripeCreated),
    ...(claimToken !== undefined && { claimToken }),
    claimedAt,
    ...(completedAt !== null && { completedAt }),
  };
}

const DEFAULT_STRIPE_EVENT_STALE_MS = 5 * 60 * 1000;

export type BillingSignupLinkEligibility =
  | { ok: true; isSameContract: boolean }
  | { ok: false; status: 'already_linked_other_tenant'; linkedTenantId: string }
  | { ok: false; status: 'tenant_already_has_other_subscription'; existingSubscriptionId: string }
  | { ok: false; status: 'stale_signup_for_tenant'; existingSubscriptionId: string };

export function evaluateBillingSignupLinkEligibility({
  signup,
  tenantId,
  existingBilling,
}: {
  signup: BillingSignup;
  tenantId: string;
  existingBilling: TenantBilling | undefined;
}): BillingSignupLinkEligibility {
  if (signup.linkedTenantId !== null && signup.linkedTenantId !== tenantId) {
    return {
      ok: false,
      status: 'already_linked_other_tenant',
      linkedTenantId: signup.linkedTenantId,
    };
  }

  if (!existingBilling) {
    return { ok: true, isSameContract: false };
  }

  const existingSubId = normalizeOptionalString(existingBilling.stripeSubscriptionId);
  const signupSubId = normalizeOptionalString(signup.stripeSubscriptionId);

  // Unbilled placeholder with no subscription or checkout can upgrade cleanly.
  if (
    existingBilling.status === 'unbilled'
    && !existingSubId
    && existingBilling.checkoutSessionId === null
  ) {
    return { ok: true, isSameContract: false };
  }

  // If current tenant billing already has a subscription, NEVER allow linking a signup with null/missing/undefined subscriptionId.
  if (existingSubId && !signupSubId) {
    return {
      ok: false,
      status: 'stale_signup_for_tenant',
      existingSubscriptionId: existingSubId,
    };
  }

  const sameCheckout =
    existingBilling.checkoutSessionId !== null
    && existingBilling.checkoutSessionId === signup.checkoutSessionId;
  const sameSubscription =
    existingSubId !== null
    && signupSubId !== null
    && existingSubId === signupSubId;
  const isSameContract =
    (sameCheckout && (
      existingSubId === signupSubId
      || existingSubId === null
      || signupSubId === null
    ))
    || (sameSubscription && (existingBilling.checkoutSessionId === null || sameCheckout));

  if (isSameContract) {
    return { ok: true, isSameContract: true };
  }

  const existingRef = existingBilling.stripeSubscriptionId ?? existingBilling.checkoutSessionId ?? 'unknown';

  // Current contract is non-canceled and different -> refuse overwrite.
  if (existingBilling.status !== 'canceled') {
    return {
      ok: false,
      status: 'tenant_already_has_other_subscription',
      existingSubscriptionId: existingRef,
    };
  }

  // Current contract is canceled and different -> ONLY allow an unlinked, non-canceled signup
  // when BOTH existingBilling.subscriptionCreatedAt and signup.subscriptionCreatedAt are known positive timestamps
  // and signup.subscriptionCreatedAt > existingBilling.subscriptionCreatedAt (strictly newer).
  if (signup.linkedTenantId === tenantId || signup.status === 'canceled') {
    return {
      ok: false,
      status: 'stale_signup_for_tenant',
      existingSubscriptionId: existingRef,
    };
  }

  const existingSubCreated = normalizeStripeEventCreated(existingBilling.subscriptionCreatedAt);
  const incomingSubCreated = normalizeStripeEventCreated(signup.subscriptionCreatedAt);
  if (
    existingSubCreated <= 0
    || incomingSubCreated <= 0
    || incomingSubCreated <= existingSubCreated
  ) {
    return {
      ok: false,
      status: 'stale_signup_for_tenant',
      existingSubscriptionId: existingRef,
    };
  }

  return { ok: true, isSameContract: false };
}

function asDate(value: Date | Timestamp): Date {
  return value instanceof Timestamp ? value.toDate() : value;
}

function readSlot(value: unknown): Slot | undefined {
  const slot = value as (Omit<Slot, 'startAt' | 'closedAt' | 'nextBatchLeaseUntil'> & {
    startAt?: Date | Timestamp;
    closedAt?: Date | Timestamp;
    nextBatchLeaseUntil?: Date | Timestamp;
  }) | undefined;
  if (!slot) return undefined;
  const { startAt, closedAt, nextBatchLeaseUntil, ignoreDurationFilter, ...data } = slot;
  return {
    ...data,
    ...(startAt && { startAt: asDate(startAt) }),
    ...(closedAt && { closedAt: asDate(closedAt) }),
    ...(nextBatchLeaseUntil && { nextBatchLeaseUntil: asDate(nextBatchLeaseUntil) }),
    ...(ignoreDurationFilter === true && { ignoreDurationFilter: true }),
  };
}

function readWaitlistProfile(value: unknown): WaitlistProfile | undefined {
  const profile = value as (Omit<WaitlistProfile, 'updatedAt'> & { updatedAt: Date | Timestamp }) | undefined;
  if (!profile) return undefined;
  const revisionToken = typeof profile.revisionToken === 'string' && profile.revisionToken.trim().length > 0
    ? profile.revisionToken.trim()
    : undefined;
  const { revisionToken: _ignoredRevisionToken, ...rest } = profile;
  return {
    ...rest,
    updatedAt: asDate(profile.updatedAt),
    ...(revisionToken !== undefined && { revisionToken }),
  };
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

function sortApplications(a: StoredApplication, b: StoredApplication): number {
  return (a.queueOrder ?? Infinity) - (b.queueOrder ?? Infinity)
    || a.createdAt.getTime() - b.createdAt.getTime()
    || a.id.localeCompare(b.id);
}

function waitlistGuardPath(tenantId: string, key: string[]) {
  const id = createHash('sha256').update(JSON.stringify(key)).digest('hex');
  return documentPath(tenantId, 'waitlistGuards', id);
}

function flexDailyNotificationPath(tenantId: string, userId: string, jstDate: string): string {
  assertTenantId(tenantId);
  if (!isScheduleDocumentId(userId)) throw new TypeError('Invalid userId');
  if (!isScheduleDate(jstDate)) throw new TypeError('Invalid jstDate');
  const userHash = createHash('sha256').update(userId).digest('hex');
  return documentPath(tenantId, 'flexDailyNotifications', `${jstDate}_${userHash}`);
}

function readFlexDailyNotification(value: unknown): FlexDailyNotification | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const record = value as Partial<Omit<FlexDailyNotification, 'claimedAt' | 'sentAt'>> & {
    claimedAt?: Date | Timestamp;
    sentAt?: Date | Timestamp;
  };
  if (
    !isScheduleDate(record.jstDate)
    || typeof record.dispatchId !== 'string' || !record.dispatchId
    || typeof record.slotId !== 'string' || !record.slotId
    || typeof record.retryKey !== 'string' || !record.retryKey
    || (record.status !== 'claimed' && record.status !== 'sent')
    || !(record.claimedAt instanceof Date || record.claimedAt instanceof Timestamp)
  ) {
    return undefined;
  }
  return {
    jstDate: record.jstDate,
    dispatchId: record.dispatchId,
    slotId: record.slotId,
    retryKey: record.retryKey,
    status: record.status,
    ...(record.pushAttempted === true && { pushAttempted: true }),
    claimedAt: asDate(record.claimedAt),
    ...(record.sentAt && { sentAt: asDate(record.sentAt) }),
  };
}

function readWaitlist(value: unknown): Waitlist | undefined {
  const record = value as (Omit<Waitlist, 'createdAt'> & { createdAt?: Date | Timestamp }) | undefined;
  if (!record) return undefined;
  const { createdAt, ...data } = record;
  return createdAt === undefined ? data : { ...data, createdAt: asDate(createdAt) };
}

function readRecovery(value: unknown): Recovery | undefined {
  const record = value as (Omit<Recovery, 'startAt' | 'approvedAt' | 'updatedAt'> & {
    startAt: Date | Timestamp;
    approvedAt: Date | Timestamp;
    updatedAt: Date | Timestamp;
  }) | undefined;
  if (!record) return undefined;
  const amountYen = typeof record.amountYen === 'number' && Number.isFinite(record.amountYen)
    ? record.amountYen
    : null;
  const amountSource: RecoveryAmountSource =
    record.amountSource === 'menu' || record.amountSource === 'manual' ? record.amountSource : null;
  return {
    slotId: record.slotId,
    startAt: asDate(record.startAt),
    month: record.month,
    durationMinutes: record.durationMinutes,
    ...(record.menuId !== undefined && { menuId: record.menuId }),
    menuLabel: record.menuLabel,
    visitType: record.visitType,
    amountYen,
    amountSource,
    approvedAt: asDate(record.approvedAt),
    updatedAt: asDate(record.updatedAt),
  };
}

function readMonthlyStats(value: unknown): MonthlyStats | undefined {
  const record = value as (Partial<Omit<MonthlyStats, 'updatedAt'>> & {
    updatedAt?: Date | Timestamp;
  }) | undefined;
  if (!record) return undefined;
  return {
    slotsPosted: typeof record.slotsPosted === 'number' && Number.isFinite(record.slotsPosted)
      ? record.slotsPosted
      : 0,
    applications: typeof record.applications === 'number' && Number.isFinite(record.applications)
      ? record.applications
      : 0,
    waitlistAdded: typeof record.waitlistAdded === 'number' && Number.isFinite(record.waitlistAdded)
      ? record.waitlistAdded
      : 0,
    ...(record.updatedAt !== undefined && { updatedAt: asDate(record.updatedAt) }),
  };
}

function readReportSettings(value: unknown): ReportSettings | undefined {
  const record = value as (Partial<Omit<ReportSettings, 'updatedAt'>> & {
    updatedAt?: Date | Timestamp;
  }) | undefined;
  if (!record) return undefined;
  return {
    monthlyPushEnabled: typeof record.monthlyPushEnabled === 'boolean' ? record.monthlyPushEnabled : true,
    ...(record.updatedAt !== undefined && { updatedAt: asDate(record.updatedAt) }),
  };
}

function sortRecoveries(a: Recovery, b: Recovery): number {
  return a.startAt.getTime() - b.startAt.getTime()
    || a.approvedAt.getTime() - b.approvedAt.getTime()
    || a.slotId.localeCompare(b.slotId);
}

function resolveNow(now: Date | undefined, fallback: () => Date): Date {
  const resolved = now === undefined ? fallback() : now;
  if (!(resolved instanceof Date) || !Number.isFinite(resolved.getTime())) {
    throw new TypeError('Invalid date');
  }
  return resolved;
}

function asIsoString(value: unknown): string | undefined {
  if (typeof value === 'string' && value.length > 0) return value;
  if (value instanceof Timestamp) return value.toDate().toISOString();
  if (value instanceof Date && Number.isFinite(value.getTime())) return value.toISOString();
  return undefined;
}

function flexWaitlistVersion(record: { version?: unknown } | undefined): number {
  return record && typeof record.version === 'number' && Number.isInteger(record.version) && record.version >= 1
    ? record.version
    : 1;
}

function readFlexWaitlist(
  value: unknown,
  fallbackTenantId: string,
  fallbackUserId: string,
): FlexWaitlist | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const record = value as Partial<Omit<FlexWaitlist, 'createdAt' | 'updatedAt' | 'expiresAt'>> & {
    createdAt?: string | Date | Timestamp;
    updatedAt?: string | Date | Timestamp;
    expiresAt?: Date | Timestamp;
  };
  if (!(record.expiresAt instanceof Date || record.expiresAt instanceof Timestamp)) return undefined;
  const expiresAt = asDate(record.expiresAt);
  if (!Number.isFinite(expiresAt.getTime())) return undefined;
  const createdAt = asIsoString(record.createdAt);
  const updatedAt = asIsoString(record.updatedAt);
  if (!createdAt || !updatedAt) return undefined;
  if (!Array.isArray(record.bands) || record.bands.length === 0) return undefined;
  let bands: FlexWaitlistBand[];
  try {
    bands = normalizeFlexWaitlistBands(record.bands);
  } catch {
    return undefined;
  }
  const userId = typeof record.userId === 'string' && record.userId.length > 0 ? record.userId : fallbackUserId;
  const tenantId = typeof record.tenantId === 'string' && record.tenantId.length > 0 ? record.tenantId : fallbackTenantId;
  const lastNotifiedJstDate = isScheduleDate(record.lastNotifiedJstDate)
    ? record.lastNotifiedJstDate
    : undefined;
  const revisionToken = typeof record.revisionToken === 'string' && record.revisionToken.trim().length > 0
    ? record.revisionToken.trim()
    : undefined;
  return {
    userId,
    tenantId,
    bands,
    createdAt,
    updatedAt,
    expiresAt,
    version: flexWaitlistVersion(record),
    ...(revisionToken !== undefined && { revisionToken }),
    ...(lastNotifiedJstDate !== undefined && { lastNotifiedJstDate }),
  };
}

function isFlexWaitlistActive(record: FlexWaitlist, now: Date): boolean {
  return record.expiresAt.getTime() > now.getTime();
}

function sortFlexWaitlists(a: FlexWaitlist, b: FlexWaitlist): number {
  const timeA = Date.parse(a.createdAt);
  const timeB = Date.parse(b.createdAt);
  if (Number.isFinite(timeA) && Number.isFinite(timeB) && timeA !== timeB) {
    return timeA - timeB;
  }
  return a.createdAt.localeCompare(b.createdAt) || a.userId.localeCompare(b.userId);
}

class TenantAdapter implements AdminRepository {
  constructor(private readonly store: Store, private readonly now: () => Date) {}

  async getRefillDispatch(tenantId: string, dispatchId: string): Promise<RefillDispatch | undefined> {
    return this.readRefillDispatch(await this.store.get(documentPath(tenantId, 'refillDispatches', dispatchId)));
  }

  private readRefillDispatch(value: unknown): RefillDispatch | undefined {
    const record = value as (Omit<RefillDispatch, 'firstNotifiedAt' | 'leaseUntil' | 'dispatchedAt' | 'escalationScheduleAt'> & {
      firstNotifiedAt?: Date | Timestamp;
      leaseUntil: Date | Timestamp;
      dispatchedAt?: Date | Timestamp;
      escalationScheduleAt?: Date | Timestamp;
    }) | undefined;
    if (!record) return undefined;
    const { firstNotifiedAt, leaseUntil, dispatchedAt, escalationScheduleAt, ...data } = record;
    return {
      ...data,
      ...(firstNotifiedAt && { firstNotifiedAt: asDate(firstNotifiedAt) }),
      leaseUntil: asDate(leaseUntil),
      ...(dispatchedAt && { dispatchedAt: asDate(dispatchedAt) }),
      ...(escalationScheduleAt && { escalationScheduleAt: asDate(escalationScheduleAt) }),
    };
  }

  private isDispatchLeaseValid(
    dispatch: RefillDispatch | undefined,
    leaseUntil: Date,
    now: Date,
    leaseId?: string,
    allowCompleted = false,
  ): boolean {
    if (!dispatch) return false;
    if (!allowCompleted && dispatch.dispatchedAt) return false;
    if (dispatch.leaseUntil.getTime() !== leaseUntil.getTime() || leaseUntil <= now) return false;
    if (leaseId !== undefined && dispatch.leaseId !== leaseId) return false;
    return true;
  }

  private isDispatchLeaseOwner(
    dispatch: RefillDispatch | undefined,
    leaseUntil: Date,
    now: Date,
    leaseId?: string,
    allowCompleted = false,
  ): boolean {
    if (!dispatch) return false;
    if (!allowCompleted && dispatch.dispatchedAt) return false;
    // Fence post-push/settlement/completion writes by leaseId when provided so a slow LINE
    // response (>25s) can still settle cleanly as long as no newer worker rotated leaseId.
    if (leaseId !== undefined) {
      return dispatch.leaseId === leaseId;
    }
    return this.isDispatchLeaseValid(dispatch, leaseUntil, now, undefined, allowCompleted);
  }

  private earliestDeliveryAnchorMs(dispatch: RefillDispatch): number | undefined {
    let earliest: number | undefined = dispatch.firstNotifiedAt?.getTime();
    const notified = new Set(dispatch.notifiedUserIds);
    const failed = new Set(dispatch.failedUserIds);
    for (const r of dispatch.recipients) {
      if (
        r.pushAttempted === true
        && r.permanentFailed !== true
        && !notified.has(r.userId)
        && !failed.has(r.userId)
        && typeof r.pushAttemptedAtMs === 'number'
        && Number.isFinite(r.pushAttemptedAtMs)
      ) {
        earliest = earliest === undefined ? r.pushAttemptedAtMs : Math.min(earliest, r.pushAttemptedAtMs);
      }
    }
    return earliest;
  }

  private isSupersededLastPushAttempt(
    dispatch: RefillDispatch | undefined,
    userId: string,
    leaseId?: string,
  ): boolean {
    if (!dispatch || dispatch.superseded !== true || leaseId === undefined) return false;
    const recipient = dispatch.recipients.find((r) => r.userId === userId);
    return recipient?.pushAttemptLeaseId === leaseId;
  }

  private collectReleasableFlexClaims(
    tenantId: string,
    dispatchId: string,
    dispatch: RefillDispatch,
  ): { dailyPath: string; dispatchId: string; retryKey: string; allowPushAttempted: boolean }[] {
    const notified = new Set(dispatch.notifiedUserIds);
    const failed = new Set(dispatch.failedUserIds);
    const out: { dailyPath: string; dispatchId: string; retryKey: string; allowPushAttempted: boolean }[] = [];
    for (const r of dispatch.recipients) {
      if (notified.has(r.userId)) continue;
      const source = r.source ?? dispatch.source ?? 'date';
      if (source !== 'flex') continue;
      if (!r.claimedJstDate || !r.retryKey) continue;
      const isReleasablePermanentFailure = r.permanentFailed === true && r.preserveClaimOnPermanentFailure !== true;
      const isUnattempted = !failed.has(r.userId) && r.pushAttempted !== true && r.permanentFailed !== true;
      if (!isReleasablePermanentFailure && !isUnattempted) continue;
      out.push({
        dailyPath: flexDailyNotificationPath(tenantId, r.userId, r.claimedJstDate),
        dispatchId,
        retryKey: r.retryKey,
        allowPushAttempted: isReleasablePermanentFailure,
      });
    }
    return out;
  }

  private hasUnsettledPushAttempted(
    recipients: RefillRecipient[],
    notifiedUserIds: string[],
    failedUserIds: string[],
  ): boolean {
    const notified = new Set(notifiedUserIds);
    const failed = new Set(failedUserIds);
    return recipients.some(
      (r) => r.pushAttempted === true
        && !notified.has(r.userId)
        && !failed.has(r.userId)
        && r.permanentFailed !== true,
    );
  }

  private buildSupersededDispatchPatch(
    dispatch: RefillDispatch,
    now: Date,
    markSuperseded = false,
  ): { patch: Partial<RefillDispatch>; deleteFields: string[] } {
    const processed = new Set([...dispatch.notifiedUserIds, ...dispatch.failedUserIds]);
    const nextFailed = new Set(dispatch.failedUserIds);
    for (const r of dispatch.recipients) {
      if (r.permanentFailed === true && !dispatch.notifiedUserIds.includes(r.userId)) {
        nextFailed.add(r.userId);
      }
    }
    const keptRecipients = dispatch.recipients.filter(
      (r) => processed.has(r.userId)
        || r.pushAttempted === true
        || r.permanentFailed === true,
    );
    const nextFailedList = [...nextFailed];
    const hasUnsettled = markSuperseded
      && this.hasUnsettledPushAttempted(keptRecipients, dispatch.notifiedUserIds, nextFailedList);
    if (hasUnsettled) {
      return {
        patch: {
          recipients: keptRecipients,
          ...(nextFailed.size !== dispatch.failedUserIds.length && { failedUserIds: nextFailedList }),
          ...(dispatch.escalationPending === true && { escalationPending: false }),
          superseded: true,
        },
        deleteFields: [],
      };
    }
    return {
      patch: {
        recipients: keptRecipients,
        ...(nextFailed.size !== dispatch.failedUserIds.length && { failedUserIds: nextFailedList }),
        ...(dispatch.escalationPending === true && { escalationPending: false }),
        dispatchedAt: now,
        leaseUntil: now,
        ...(markSuperseded && { superseded: true }),
      },
      deleteFields: ['leaseId'],
    };
  }

  async supersedeInProgressRefillDispatches(
    tenantId: string,
    slotId: string,
    options: { beforeBatchNumber?: number; requireLeaseExpired?: boolean } = {},
  ): Promise<number> {
    const slotPath = documentPath(tenantId, 'slots', slotId);
    const appsPath = collectionPath(tenantId, 'applications');
    const dispatchesPath = collectionPath(tenantId, 'refillDispatches');
    return this.store.runTransaction(async (transaction) => {
      const [rawSlot, slotApps, slotDispatches] = await Promise.all([
        transaction.get(slotPath),
        transaction.query<'applications'>(appsPath, 'slotId', slotId),
        transaction.query<'refillDispatches'>(dispatchesPath, 'slotId', slotId),
      ]);
      const now = this.now();
      const slot = readSlot(rawSlot);
      const slotDuration = effectiveSlotDuration(slot);
      if (slot?.status !== 'open' || !hasRefillLeadTime(slot.startAt, now) || slotDuration === undefined) {
        return 0;
      }
      const hasActiveApplication = slot.reviewingApplicationId !== undefined
        || slotApps.some(({ data }) =>
          data.status === 'reviewing' || data.status === 'queued' || data.status === 'approved');
      if (hasActiveApplication) {
        return 0;
      }
      const inProgress: { id: string; path: string; dispatch: RefillDispatch }[] = [];
      for (const row of slotDispatches) {
        const record = this.readRefillDispatch(row.data);
        if (
          record
          && !record.dispatchedAt
          && (options.beforeBatchNumber === undefined || (record.batchNumber ?? 1) < options.beforeBatchNumber)
        ) {
          inProgress.push({
            id: row.id,
            path: documentPath(tenantId, 'refillDispatches', row.id),
            dispatch: record,
          });
        }
      }
      if (inProgress.length === 0) return 0;
      if (options.requireLeaseExpired && inProgress.some((entry) => entry.dispatch.leaseUntil > now)) {
        throw new Error('Refill dispatch lease active');
      }
      const claimTargets = inProgress.flatMap((entry) =>
        this.collectReleasableFlexClaims(tenantId, entry.id, entry.dispatch));
      const rawDailies = await Promise.all(claimTargets.map((t) => transaction.get(t.dailyPath)));
      for (let i = 0; i < claimTargets.length; i++) {
        const target = claimTargets[i];
        const daily = readFlexDailyNotification(rawDailies[i]);
        if (
          daily
          && daily.status === 'claimed'
          && daily.dispatchId === target.dispatchId
          && daily.retryKey === target.retryKey
          && (target.allowPushAttempted || daily.pushAttempted !== true)
        ) {
          transaction.delete(target.dailyPath);
        }
      }
      for (const entry of inProgress) {
        const { patch, deleteFields } = this.buildSupersededDispatchPatch(entry.dispatch, now, true);
        transaction.update(entry.path, patch, deleteFields);
      }
      return inProgress.length;
    });
  }

  async acquireRefillDispatch(
    tenantId: string,
    dispatchId: string,
    initial: Pick<RefillDispatch, 'slotId' | 'recipients'>
      & Partial<Pick<RefillDispatch, 'batchNumber' | 'source' | 'band'>>,
    options: { requireOpenWithoutActiveApplications?: boolean; replaceEmptyRecipients?: boolean } = {},
  ): Promise<AcquireRefillDispatchResult> {
    const path = documentPath(tenantId, 'refillDispatches', dispatchId);
    const slotPath = options.requireOpenWithoutActiveApplications
      ? documentPath(tenantId, 'slots', initial.slotId)
      : undefined;
    const appsPath = options.requireOpenWithoutActiveApplications
      ? collectionPath(tenantId, 'applications')
      : undefined;
    const dispatchesPath = options.requireOpenWithoutActiveApplications
      ? collectionPath(tenantId, 'refillDispatches')
      : undefined;
    const resolvedBatchNumber = initial.batchNumber ?? 1;

    return this.store.runTransaction(async (transaction) => {
      await this.assertE2eExecutionScopeInTransaction(transaction, tenantId);
      const current = this.readRefillDispatch(await transaction.get(path));
      if (current?.dispatchedAt && !current.escalationPending) return 'complete';
      const now = this.now();
      if (current && current.leaseUntil > now) return 'busy';

      const leaseUntil = new Date(now.getTime() + 25_000);
      const leaseId = randomUUID();
      if (current?.dispatchedAt && current.escalationPending) {
        if (current.superseded === true) {
          transaction.update(path, { escalationPending: false, leaseUntil: now }, ['leaseId', 'pausedForReview']);
          return 'complete';
        }
        transaction.update(path, { leaseUntil, leaseId });
        return { ...current, leaseUntil, leaseId };
      }

      const priorToSupersede: { id: string; path: string; dispatch: RefillDispatch }[] = [];
      let priorClaimTargets: { dailyPath: string; dispatchId: string; retryKey: string; allowPushAttempted: boolean }[] = [];
      let priorRawDailies: unknown[] = [];

      if (slotPath && appsPath && dispatchesPath) {
        const [rawSlot, slotApps, slotDispatches] = await Promise.all([
          transaction.get(slotPath),
          transaction.query<'applications'>(appsPath, 'slotId', initial.slotId),
          transaction.query<'refillDispatches'>(dispatchesPath, 'slotId', initial.slotId),
        ]);
        const slot = readSlot(rawSlot);
        const slotDuration = effectiveSlotDuration(slot);
        if (slot?.status !== 'open' || !hasRefillLeadTime(slot.startAt, now) || slotDuration === undefined) {
          return 'slot_unavailable';
        }
        const hasActiveApplication = slot.reviewingApplicationId !== undefined
          || slotApps.some(({ data }) =>
            data.status === 'reviewing' || data.status === 'queued' || data.status === 'approved');
        const nextBatchSequence = Math.max(slot.refillBatchSequence ?? 0, resolvedBatchNumber);
        if (hasActiveApplication) {
          if (nextBatchSequence !== slot.refillBatchSequence) {
            transaction.update(slotPath, { refillBatchSequence: nextBatchSequence });
          }
          return 'has_active_application';
        }
        for (const row of slotDispatches) {
          if (row.id === dispatchId) continue;
          const record = this.readRefillDispatch(row.data);
          if (record && !record.dispatchedAt && (record.batchNumber ?? 1) < resolvedBatchNumber) {
            priorToSupersede.push({
              id: row.id,
              path: documentPath(tenantId, 'refillDispatches', row.id),
              dispatch: record,
            });
          }
        }
        if (priorToSupersede.length > 0) {
          priorClaimTargets = priorToSupersede.flatMap((entry) =>
            this.collectReleasableFlexClaims(tenantId, entry.id, entry.dispatch));
          priorRawDailies = await Promise.all(priorClaimTargets.map((t) => transaction.get(t.dailyPath)));
        }
        for (let i = 0; i < priorClaimTargets.length; i++) {
          const target = priorClaimTargets[i];
          const daily = readFlexDailyNotification(priorRawDailies[i]);
          if (
            daily
            && daily.status === 'claimed'
            && daily.dispatchId === target.dispatchId
            && daily.retryKey === target.retryKey
            && (target.allowPushAttempted || daily.pushAttempted !== true)
          ) {
            transaction.delete(target.dailyPath);
          }
        }
        for (const entry of priorToSupersede) {
          const { patch, deleteFields } = this.buildSupersededDispatchPatch(entry.dispatch, now, true);
          transaction.update(entry.path, patch, deleteFields);
        }
        transaction.update(slotPath, { refillBatchSequence: nextBatchSequence });
      }

      if (
        current
        && options.replaceEmptyRecipients
        && current.superseded !== true
        && current.recipients.length === 0
        && current.notifiedUserIds.length === 0
        && current.failedUserIds.length === 0
      ) {
        const patch: Partial<RefillDispatch> = {
          leaseUntil,
          leaseId,
          recipients: initial.recipients,
        };
        const deleteFields: string[] = [];
        if (initial.source !== undefined) patch.source = initial.source;
        else if (current.source !== undefined) deleteFields.push('source');
        if (initial.band !== undefined) patch.band = initial.band;
        else if (current.band !== undefined) deleteFields.push('band');
        transaction.update(path, patch, deleteFields);
        return {
          slotId: current.slotId,
          ...(current.batchNumber !== undefined && { batchNumber: current.batchNumber }),
          ...(initial.source !== undefined && { source: initial.source }),
          ...(initial.band !== undefined && { band: initial.band }),
          recipients: initial.recipients,
          notifiedUserIds: [],
          failedUserIds: [],
          leaseUntil,
          leaseId,
        };
      }

      const initialRecord: Omit<RefillDispatch, 'leaseUntil' | 'leaseId'> = {
        slotId: initial.slotId,
        recipients: initial.recipients,
        ...(initial.batchNumber !== undefined && { batchNumber: initial.batchNumber }),
        ...(initial.source !== undefined && { source: initial.source }),
        ...(initial.band !== undefined && { band: initial.band }),
        notifiedUserIds: [],
        failedUserIds: [],
      };
      const baseRecord = current
        ? (() => {
            const { pausedForReview: _clearedPause, ...rest } = current;
            return rest;
          })()
        : initialRecord;
      const dispatch: RefillDispatch = {
        ...baseRecord,
        leaseUntil,
        leaseId,
      };
      if (current) transaction.update(path, { leaseUntil, leaseId }, ['pausedForReview']);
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
    update: (
      | { userId: string; failed: boolean; alreadyAccepted?: boolean; acceptedAt?: Date }
      | { addRecipient: RefillRecipient }
      | { removeRecipientUserId: string }
      | { markPermanentFailedUserId: string }
      | { complete: true; escalation?: { scheduleAt: Date; taskId: string } }
      | { trimRecipientsToProcessed: true; keepOpen?: boolean; pausedForReview?: boolean }
      | { escalationEnqueued: true; keepOpen?: boolean }
      | { clearEscalationPending: true }
      | { releaseLease: true }
    ) & { leaseId?: string },
  ): Promise<void> {
    const path = documentPath(tenantId, 'refillDispatches', dispatchId);
    await this.store.runTransaction(async (transaction) => {
      const dispatch = this.readRefillDispatch(await transaction.get(path));
      const now = this.now();
      const allowSupersededMarkPermFail = 'markPermanentFailedUserId' in update
        && Boolean(
          dispatch
          && this.isSupersededLastPushAttempt(dispatch, update.markPermanentFailedUserId, update.leaseId)
          && !dispatch.notifiedUserIds.includes(update.markPermanentFailedUserId),
        );
      const allowSupersededMarkSent = 'userId' in update
        && update.failed === false
        && Boolean(
          dispatch
          && this.isSupersededLastPushAttempt(dispatch, update.userId, update.leaseId),
        );
      const allowSupersededAlreadyComplete = 'complete' in update
        && !update.escalation
        && Boolean(dispatch && dispatch.superseded === true && dispatch.dispatchedAt && !dispatch.escalationPending);
      if (allowSupersededAlreadyComplete) {
        return;
      }
      const allowSupersededClearEscalation = ('escalationEnqueued' in update || 'clearEscalationPending' in update)
        && Boolean(dispatch && dispatch.dispatchedAt && dispatch.superseded === true);
      if (
        !dispatch
        || (!this.isDispatchLeaseOwner(dispatch, leaseUntil, now, update.leaseId, true)
          && !allowSupersededMarkPermFail
          && !allowSupersededMarkSent
          && !allowSupersededClearEscalation)
      ) {
        throw new Error('Refill dispatch lease expired');
      }
      if ('releaseLease' in update) {
        transaction.update(path, { leaseUntil: now }, ['leaseId']);
        return;
      }
      if ('clearEscalationPending' in update) {
        if (!dispatch.dispatchedAt) throw new Error('Refill dispatch is not completed');
        if (dispatch.escalationPending !== true) return;
        transaction.update(path, { escalationPending: false, leaseUntil: now }, ['leaseId', 'pausedForReview']);
        return;
      }
      if ('escalationEnqueued' in update) {
        if (update.keepOpen === true) {
          if (dispatch.escalationPending === true || dispatch.escalationEnqueued !== true) {
            transaction.update(path, { escalationPending: false, escalationEnqueued: true });
          }
          return;
        }
        if (!dispatch.dispatchedAt) throw new Error('Refill dispatch is not completed');
        if (dispatch.escalationPending !== true && dispatch.escalationEnqueued === true) return;
        transaction.update(
          path,
          { escalationPending: false, escalationEnqueued: true, leaseUntil: now },
          ['leaseId', 'pausedForReview'],
        );
        return;
      }
      if (dispatch.dispatchedAt && !allowSupersededMarkPermFail && !allowSupersededMarkSent) {
        throw new Error('Refill dispatch lease expired');
      }
      if ('addRecipient' in update) {
        if (dispatch.superseded === true) {
          throw new Error('Refill dispatch lease expired');
        }
        if (!dispatch.recipients.some((r) => r.userId === update.addRecipient.userId)) {
          transaction.update(path, { recipients: [...dispatch.recipients, update.addRecipient] });
        }
        return;
      }
      if ('removeRecipientUserId' in update) {
        const target = dispatch.recipients.find((r) => r.userId === update.removeRecipientUserId);
        if (
          target
          && target.pushAttempted !== true
          && target.permanentFailed !== true
          && !dispatch.notifiedUserIds.includes(update.removeRecipientUserId)
          && !dispatch.failedUserIds.includes(update.removeRecipientUserId)
        ) {
          transaction.update(path, {
            recipients: dispatch.recipients.filter((r) => r.userId !== update.removeRecipientUserId),
          });
        }
        return;
      }
      if ('markPermanentFailedUserId' in update) {
        const idx = dispatch.recipients.findIndex((r) => r.userId === update.markPermanentFailedUserId);
        if (idx !== -1 && dispatch.recipients[idx].permanentFailed !== true) {
          const updatedRecipients = dispatch.recipients.map((r) =>
            r.userId === update.markPermanentFailedUserId ? { ...r, permanentFailed: true } : r,
          );
          transaction.update(path, { recipients: updatedRecipients });
        }
        return;
      }
      if ('trimRecipientsToProcessed' in update) {
        const { patch, deleteFields } = this.buildSupersededDispatchPatch(dispatch, now);
        if (update.keepOpen === true) {
          const { dispatchedAt: _omitDispatchedAt, ...openPatch } = patch;
          transaction.update(
            path,
            {
              ...openPatch,
              leaseUntil: now,
              ...(update.pausedForReview === true && { pausedForReview: true }),
            },
            update.pausedForReview === true ? ['leaseId'] : ['leaseId', 'pausedForReview'],
          );
        } else {
          transaction.update(path, patch, [...deleteFields, 'pausedForReview']);
        }
        return;
      }
      if ('complete' in update) {
        if (update.escalation && dispatch.superseded !== true) {
          transaction.update(path, {
            dispatchedAt: now,
            escalationPending: true,
            escalationScheduleAt: update.escalation.scheduleAt,
            escalationTaskId: update.escalation.taskId,
          });
        } else {
          transaction.update(path, { dispatchedAt: now }, ['leaseId']);
        }
      } else {
        const field = update.failed ? 'failedUserIds' : 'notifiedUserIds';
        if (!dispatch[field].includes(update.userId)) {
          const patch: Partial<RefillDispatch> = { [field]: [...dispatch[field], update.userId] };
          if (!update.failed) {
            const targetRecipient = dispatch.recipients.find((r) => r.userId === update.userId);
            const resolvedNotifiedAt = update.alreadyAccepted === true
              && typeof targetRecipient?.pushAttemptedAtMs === 'number'
              ? new Date(targetRecipient.pushAttemptedAtMs)
              : (update.acceptedAt ?? now);
            if (!dispatch.firstNotifiedAt || resolvedNotifiedAt.getTime() < dispatch.firstNotifiedAt.getTime()) {
              patch.firstNotifiedAt = resolvedNotifiedAt;
            }
          }
          transaction.update(path, patch);
        }
      }
    });
  }

  async reserveRefillDispatchEscalation(
    tenantId: string,
    input: {
      dispatchId: string;
      slotId: string;
      batchNumber?: number;
      leaseUntil: Date;
      leaseId?: string;
      escalation: { scheduleAt: Date; taskId: string; delayMinutes?: number };
      freshAccepted?: { userId: string; acceptedAtMs: number }[];
    },
  ): Promise<ReserveRefillDispatchEscalationResult> {
    const dispatchPath = documentPath(tenantId, 'refillDispatches', input.dispatchId);
    const slotPath = documentPath(tenantId, 'slots', input.slotId);
    const appsPath = collectionPath(tenantId, 'applications');
    const dispatchesPath = collectionPath(tenantId, 'refillDispatches');
    return this.store.runTransaction(async (transaction) => {
      const [rawDispatch, rawSlot, slotApps, slotDispatches] = await Promise.all([
        transaction.get(dispatchPath),
        transaction.get(slotPath),
        transaction.query<'applications'>(appsPath, 'slotId', input.slotId),
        transaction.query<'refillDispatches'>(dispatchesPath, 'slotId', input.slotId),
      ]);
      const dispatch = this.readRefillDispatch(rawDispatch);
      const now = this.now();
      if (!dispatch) {
        return { reserved: false, reason: 'stale_lease' };
      }
      if (dispatch.dispatchedAt !== undefined || dispatch.superseded === true) {
        return { reserved: false, reason: 'ineligible' };
      }
      if (!this.isDispatchLeaseOwner(dispatch, input.leaseUntil, now, input.leaseId)) {
        return { reserved: false, reason: 'stale_lease' };
      }
      let nextRecipients = dispatch.recipients;
      let recipientsUpdated = false;
      if (input.freshAccepted && input.freshAccepted.length > 0) {
        const freshMap = new Map<string, number>();
        for (const item of input.freshAccepted) {
          if (Number.isFinite(item.acceptedAtMs) && !dispatch.notifiedUserIds.includes(item.userId)) {
            freshMap.set(item.userId, item.acceptedAtMs);
          }
        }
        if (freshMap.size > 0) {
          const updated: RefillRecipient[] = [];
          for (const r of dispatch.recipients) {
            const acceptedAtMs = freshMap.get(r.userId);
            if (acceptedAtMs !== undefined && r.pushAttempted === true && r.pushAttemptedAtMs !== acceptedAtMs) {
              recipientsUpdated = true;
              updated.push({ ...r, pushAttemptedAtMs: acceptedAtMs });
            } else {
              updated.push(r);
            }
          }
          if (recipientsUpdated) {
            nextRecipients = updated;
          }
        }
      }
      const effectiveDispatch: RefillDispatch = recipientsUpdated
        ? { ...dispatch, recipients: nextRecipients }
        : dispatch;
      const existingScheduleAt = effectiveDispatch.escalationScheduleAt;
      const deliveryAnchorMs = this.earliestDeliveryAnchorMs(effectiveDispatch);
      const notifiedRequiredAt = deliveryAnchorMs !== undefined && input.escalation.delayMinutes !== undefined
        ? new Date(deliveryAnchorMs + input.escalation.delayMinutes * 60_000)
        : undefined;
      const needsReschedule = existingScheduleAt !== undefined
        && notifiedRequiredAt !== undefined
        && notifiedRequiredAt.getTime() !== existingScheduleAt.getTime();
      if (effectiveDispatch.escalationEnqueued === true && !needsReschedule) {
        if (recipientsUpdated) {
          transaction.update(dispatchPath, { recipients: nextRecipients });
        }
        return { reserved: false, reason: 'already_enqueued' };
      }
      const hasEligibleRecipient = effectiveDispatch.recipients.length > 0
        || effectiveDispatch.notifiedUserIds.length > 0;
      if (!hasEligibleRecipient) {
        return { reserved: false, reason: 'ineligible' };
      }
      const slot = readSlot(rawSlot);
      const slotDuration = effectiveSlotDuration(slot);
      if (slot?.status !== 'open' || !hasRefillLeadTime(slot.startAt, now) || slotDuration === undefined) {
        return { reserved: false, reason: 'ineligible' };
      }
      const hasActiveApplication = slot.reviewingApplicationId !== undefined
        || slotApps.some(({ data }) =>
          data.status === 'reviewing' || data.status === 'queued' || data.status === 'approved');
      if (hasActiveApplication) {
        return { reserved: false, reason: 'ineligible' };
      }
      const effectiveBatch = effectiveDispatch.batchNumber ?? input.batchNumber ?? 1;
      const hasNewerBatch = slotDispatches.some(({ data }) => {
        const record = this.readRefillDispatch(data);
        return record !== undefined && (record.batchNumber ?? 1) > effectiveBatch;
      });
      if (slot.refillBatchSequence !== effectiveBatch || hasNewerBatch) {
        return { reserved: false, reason: 'ineligible' };
      }
      const effectiveScheduleAt = needsReschedule
        ? notifiedRequiredAt
        : (existingScheduleAt ?? notifiedRequiredAt ?? input.escalation.scheduleAt);
      const effectiveScheduleAtMs = needsReschedule
        ? effectiveScheduleAt.getTime()
        : effectiveDispatch.escalationScheduleAtMs;
      const effectiveTaskId = effectiveScheduleAtMs !== undefined
        ? refillEscalationTaskId({
            tenantId,
            slotId: input.slotId,
            batchNumber: effectiveBatch,
            scheduleAtMs: effectiveScheduleAtMs,
          })
        : input.escalation.taskId;
      transaction.update(dispatchPath, {
        ...(recipientsUpdated && { recipients: nextRecipients }),
        escalationPending: true,
        ...(effectiveDispatch.escalationEnqueued === true && { escalationEnqueued: false }),
        escalationScheduleAt: effectiveScheduleAt,
        ...(effectiveScheduleAtMs !== undefined && { escalationScheduleAtMs: effectiveScheduleAtMs }),
        escalationTaskId: effectiveTaskId,
      });
      return {
        reserved: true,
        scheduleAt: effectiveScheduleAt,
        ...(effectiveScheduleAtMs !== undefined && { scheduleAtMs: effectiveScheduleAtMs }),
      };
    });
  }

  async markRefillEscalationRescheduled(
    tenantId: string,
    input: {
      dispatchId: string;
      scheduleAt: Date;
      scheduleAtMs: number;
      taskId: string;
      delayMinutes?: number;
    },
  ): Promise<void> {
    const dispatchPath = documentPath(tenantId, 'refillDispatches', input.dispatchId);
    await this.store.runTransaction(async (transaction) => {
      const dispatch = this.readRefillDispatch(await transaction.get(dispatchPath));
      if (!dispatch || dispatch.superseded === true) return;
      const deliveryAnchorMs = this.earliestDeliveryAnchorMs(dispatch);
      const currentRequiredMs = deliveryAnchorMs !== undefined && input.delayMinutes !== undefined
        ? deliveryAnchorMs + input.delayMinutes * 60_000
        : undefined;
      if (
        currentRequiredMs !== undefined
          ? input.scheduleAt.getTime() < currentRequiredMs
          : (dispatch.escalationScheduleAt !== undefined
            && dispatch.escalationScheduleAt.getTime() > input.scheduleAt.getTime())
      ) {
        return;
      }
      transaction.update(dispatchPath, {
        escalationPending: false,
        escalationEnqueued: true,
        escalationScheduleAt: input.scheduleAt,
        escalationScheduleAtMs: input.scheduleAtMs,
        escalationTaskId: input.taskId,
      });
    });
  }

  async completeRefillDispatch(
    tenantId: string,
    input: {
      dispatchId: string;
      slotId: string;
      batchNumber?: number;
      leaseUntil: Date;
      leaseId?: string;
      escalation?: { scheduleAt: Date; taskId: string; delayMinutes?: number };
    },
  ): Promise<CompleteRefillDispatchResult> {
    const dispatchPath = documentPath(tenantId, 'refillDispatches', input.dispatchId);
    const slotPath = documentPath(tenantId, 'slots', input.slotId);
    return this.store.runTransaction(async (transaction) => {
      const [rawDispatch, rawSlot] = await Promise.all([
        transaction.get(dispatchPath),
        input.escalation ? transaction.get(slotPath) : Promise.resolve(undefined),
      ]);
      const dispatch = this.readRefillDispatch(rawDispatch);
      const now = this.now();
      if (!dispatch) {
        return { applied: false, reason: 'stale_lease' };
      }
      if (dispatch.dispatchedAt !== undefined) {
        return { applied: false, reason: 'superseded_or_closed' };
      }
      if (!this.isDispatchLeaseOwner(dispatch, input.leaseUntil, now, input.leaseId)) {
        return { applied: false, reason: 'stale_lease' };
      }
      if (dispatch.superseded === true) {
        transaction.update(
          dispatchPath,
          {
            dispatchedAt: now,
            leaseUntil: now,
            ...(dispatch.escalationPending === true && { escalationPending: false }),
          },
          ['leaseId', 'pausedForReview'],
        );
        return { applied: true, escalationPending: false };
      }
      if (input.escalation) {
        const existingScheduleAt = dispatch.escalationScheduleAt;
        const deliveryAnchorMs = this.earliestDeliveryAnchorMs(dispatch);
        const notifiedRequiredAt = deliveryAnchorMs !== undefined && input.escalation.delayMinutes !== undefined
          ? new Date(deliveryAnchorMs + input.escalation.delayMinutes * 60_000)
          : undefined;
        const needsReschedule = existingScheduleAt !== undefined
          && notifiedRequiredAt !== undefined
          && notifiedRequiredAt.getTime() !== existingScheduleAt.getTime();
        if (dispatch.escalationEnqueued === true && !needsReschedule) {
          transaction.update(
            dispatchPath,
            {
              dispatchedAt: now,
              leaseUntil: now,
              ...(dispatch.escalationPending === true && { escalationPending: false }),
            },
            ['leaseId', 'pausedForReview'],
          );
          return { applied: true, escalationPending: false };
        }
        const slot = readSlot(rawSlot);
        const effectiveBatch = dispatch.batchNumber ?? input.batchNumber ?? 1;
        const canEscalate = slot?.status === 'open'
          && (slot.refillBatchSequence ?? 0) <= effectiveBatch;
        if (!canEscalate) {
          transaction.update(
            dispatchPath,
            {
              dispatchedAt: now,
              leaseUntil: now,
              ...(dispatch.escalationPending === true && { escalationPending: false }),
            },
            ['leaseId', 'pausedForReview'],
          );
          return { applied: true, escalationPending: false };
        }
        const effectiveScheduleAt = needsReschedule
          ? notifiedRequiredAt
          : (existingScheduleAt ?? notifiedRequiredAt ?? input.escalation.scheduleAt);
        const effectiveScheduleAtMs = needsReschedule
          ? effectiveScheduleAt.getTime()
          : dispatch.escalationScheduleAtMs;
        const effectiveTaskId = effectiveScheduleAtMs !== undefined
          ? refillEscalationTaskId({
              tenantId,
              slotId: input.slotId,
              batchNumber: effectiveBatch,
              scheduleAtMs: effectiveScheduleAtMs,
            })
          : input.escalation.taskId;
        transaction.update(
          dispatchPath,
          {
            dispatchedAt: now,
            escalationPending: true,
            ...(dispatch.escalationEnqueued === true && { escalationEnqueued: false }),
            escalationScheduleAt: effectiveScheduleAt,
            ...(effectiveScheduleAtMs !== undefined && { escalationScheduleAtMs: effectiveScheduleAtMs }),
            escalationTaskId: effectiveTaskId,
          },
          ['pausedForReview'],
        );
        return {
          applied: true,
          escalationPending: true,
          escalationScheduleAt: effectiveScheduleAt,
          ...(effectiveScheduleAtMs !== undefined && { escalationScheduleAtMs: effectiveScheduleAtMs }),
        };
      }
      transaction.update(
        dispatchPath,
        {
          dispatchedAt: now,
          leaseUntil: now,
          ...(dispatch.escalationPending === true && { escalationPending: false }),
        },
        ['leaseId', 'pausedForReview'],
      );
      return { applied: true, escalationPending: false };
    });
  }

  async claimFlexDailyNotificationAndAddRecipient(
    tenantId: string,
    input: {
      dispatchId: string;
      leaseUntil: Date;
      leaseId?: string;
      slotId: string;
      jstDate: string;
      retryKey: string;
      recipient: RefillRecipient;
    },
  ): Promise<ClaimFlexDailyNotificationResult> {
    const dispatchPath = documentPath(tenantId, 'refillDispatches', input.dispatchId);
    const dailyPath = flexDailyNotificationPath(tenantId, input.recipient.userId, input.jstDate);
    if (!isScheduleDocumentId(input.slotId)) throw new TypeError('Invalid slotId');
    if (typeof input.retryKey !== 'string' || !input.retryKey.trim()) {
      throw new TypeError('Invalid retryKey');
    }
    const recipientWithDate: RefillRecipient = {
      ...input.recipient,
      claimedJstDate: input.jstDate,
      retryKey: input.retryKey,
    };
    return this.store.runTransaction(async (transaction) => {
      const [rawDispatch, rawDaily] = await Promise.all([
        transaction.get(dispatchPath),
        transaction.get(dailyPath),
      ]);
      const dispatch = this.readRefillDispatch(rawDispatch);
      const now = this.now();
      if (!dispatch || !this.isDispatchLeaseValid(dispatch, input.leaseUntil, now, input.leaseId)) {
        throw new Error('Refill dispatch lease expired');
      }
      if (dispatch.superseded === true) {
        return 'superseded';
      }
      const upsertRecipientDate = () => {
        const existingIdx = dispatch.recipients.findIndex((r) => r.userId === recipientWithDate.userId);
        if (existingIdx === -1) {
          transaction.update(dispatchPath, { recipients: [...dispatch.recipients, recipientWithDate] });
        } else if (
          dispatch.recipients[existingIdx].claimedJstDate !== input.jstDate
          || dispatch.recipients[existingIdx].retryKey !== input.retryKey
        ) {
          const updatedRecipients = dispatch.recipients.map((r) => {
            if (r.userId !== recipientWithDate.userId) return r;
            const { pushAttempted: _staleAttempt, pushAttemptedAtMs: _staleAt, ...rest } = r;
            return { ...rest, claimedJstDate: input.jstDate, retryKey: input.retryKey };
          });
          transaction.update(dispatchPath, { recipients: updatedRecipients });
        }
      };
      const existing = readFlexDailyNotification(rawDaily);
      if (!existing) {
        transaction.create(dailyPath, {
          jstDate: input.jstDate,
          dispatchId: input.dispatchId,
          slotId: input.slotId,
          retryKey: input.retryKey,
          status: 'claimed',
          claimedAt: now,
        });
        upsertRecipientDate();
        return 'claimed';
      }
      if (existing.dispatchId === input.dispatchId && existing.retryKey === input.retryKey) {
        upsertRecipientDate();
        return existing.status === 'sent' ? 'owned_sent' : 'owned_pending';
      }
      return 'already_claimed';
    });
  }

  async abortSuppressedRefillDispatch(
    tenantId: string,
    dispatchId: string,
    leaseUntil: Date,
    slotId: string,
    batchNumber: number,
    leaseId?: string,
  ): Promise<boolean> {
    const path = documentPath(tenantId, 'refillDispatches', dispatchId);
    const slotPath = documentPath(tenantId, 'slots', slotId);
    return this.store.runTransaction(async (transaction) => {
      const [rawDispatch, rawSlot] = await Promise.all([
        transaction.get(path),
        transaction.get(slotPath),
      ]);
      const dispatch = this.readRefillDispatch(rawDispatch);
      const now = this.now();
      if (!dispatch || !this.isDispatchLeaseValid(dispatch, leaseUntil, now, leaseId)) {
        return false;
      }
      if (
        dispatch.notifiedUserIds.length > 0
        || dispatch.failedUserIds.length > 0
        || dispatch.recipients.some((r) => r.pushAttempted === true || r.permanentFailed === true)
      ) {
        return false;
      }
      const slot = readSlot(rawSlot);
      if (slot) {
        const nextSeq = Math.max(slot.refillBatchSequence ?? 0, batchNumber);
        if (nextSeq !== slot.refillBatchSequence) {
          transaction.update(slotPath, { refillBatchSequence: nextSeq });
        }
      }
      transaction.delete(path);
      return true;
    });
  }

  async beginRefillPushAttempt(
    tenantId: string,
    input: {
      dispatchId: string;
      leaseUntil: Date;
      leaseId?: string;
      slotId: string;
      userId: string;
      flexDaily?: { jstDate: string; retryKey: string; band?: FlexWaitlistBand };
      now?: Date | (() => Date);
    },
  ): Promise<BeginRefillPushAttemptResult> {
    const dispatchPath = documentPath(tenantId, 'refillDispatches', input.dispatchId);
    const slotPath = documentPath(tenantId, 'slots', input.slotId);
    const appsPath = collectionPath(tenantId, 'applications');
    if (!isScheduleDocumentId(input.userId)) throw new TypeError('Invalid userId');
    let dailyPath: string | undefined;
    let flexPath: string | undefined;
    let profilePath: string | undefined;
    let waitlistsPath: string | undefined;
    const menusPath = collectionPath(tenantId, 'menus');
    if (input.flexDaily) {
      if (typeof input.flexDaily.retryKey !== 'string' || !input.flexDaily.retryKey.trim()) {
        throw new TypeError('Invalid retryKey');
      }
      dailyPath = flexDailyNotificationPath(tenantId, input.userId, input.flexDaily.jstDate);
      flexPath = documentPath(tenantId, 'flexWaitlists', input.userId);
      profilePath = documentPath(tenantId, 'waitlistProfiles', input.userId);
      waitlistsPath = collectionPath(tenantId, 'waitlists');
    }
    return this.store.runTransaction(async (transaction) => {
      await this.assertE2eExecutionScopeInTransaction(transaction, tenantId);
      const [rawDispatch, rawSlot, slotApps, rawDaily, rawFlex, rawProfile, userWaitlists] = await Promise.all([
        transaction.get(dispatchPath),
        transaction.get(slotPath),
        transaction.query<'applications'>(appsPath, 'slotId', input.slotId),
        dailyPath ? transaction.get(dailyPath) : Promise.resolve(undefined),
        flexPath ? transaction.get(flexPath) : Promise.resolve(undefined),
        profilePath ? transaction.get(profilePath) : Promise.resolve(undefined),
        waitlistsPath ? transaction.query<'waitlists'>(waitlistsPath, 'userId', input.userId) : Promise.resolve([]),
      ]);
      const dispatch = this.readRefillDispatch(rawDispatch);
      const recipient = dispatch?.recipients.find((r) => r.userId === input.userId);
      const profile = profilePath ? readWaitlistProfile(rawProfile) : undefined;
      let rawMenu: unknown;
      let allMenus: StoredMenu[] = [];
      if (input.flexDaily) {
        if (profile?.menuId !== undefined) {
          rawMenu = await transaction.get(documentPath(tenantId, 'menus', profile.menuId));
        } else if (profile) {
          allMenus = await transaction.listMenus(menusPath);
        }
      } else if (recipient?.menuId) {
        rawMenu = await transaction.get(documentPath(tenantId, 'menus', recipient.menuId));
      }

      // Evaluate live clock INSIDE the transaction (after all reads) so any JST midnight rollover
      // right before commit is caught before setting pushAttempted or allowing LINE push.
      const currentNow = typeof input.now === 'function' ? input.now() : resolveNow(input.now, this.now);
      const currentJstDate = jstDateString(currentNow);

      if (!dispatch || !this.isDispatchLeaseValid(dispatch, input.leaseUntil, currentNow, input.leaseId)) {
        throw new Error('Refill dispatch lease expired');
      }
      if (dispatch.notifiedUserIds.includes(input.userId)) {
        return { status: 'already_sent' };
      }
      if (dispatch.superseded === true && recipient?.pushAttempted !== true) {
        return { status: 'superseded_unattempted' };
      }
      const slot = readSlot(rawSlot);
      const durationMinutes = effectiveSlotDuration(slot);
      if (slot?.status !== 'open' || !hasRefillLeadTime(slot.startAt, currentNow) || durationMinutes === undefined) {
        return { status: 'slot_unavailable' };
      }
      const hasActiveApplication = slot.reviewingApplicationId !== undefined
        || slotApps.some(({ data }) =>
          data.status === 'reviewing' || data.status === 'queued' || data.status === 'approved');
      if (hasActiveApplication) {
        return { status: 'has_active_application' };
      }

      if (dailyPath && input.flexDaily) {
        const daily = readFlexDailyNotification(rawDaily);
        if (!daily || daily.dispatchId !== input.dispatchId || daily.retryKey !== input.flexDaily.retryKey) {
          return { status: 'claim_lost' };
        }
        if (daily.status === 'sent') {
          return { status: 'already_sent' };
        }
        if (input.flexDaily.jstDate !== currentJstDate) {
          return { status: 'date_rolled_over', currentJstDate };
        }
        const flex = readFlexWaitlist(rawFlex, tenantId, input.userId);
        const effectiveBand = input.flexDaily.band ?? recipient?.band ?? dispatch.band;
        if (
          !flex
          || !isFlexWaitlistActive(flex, currentNow)
          || (effectiveBand !== undefined && !flex.bands.includes(effectiveBand))
        ) {
          return { status: 'recipient_invalid' };
        }
        if (!profile) {
          return { status: 'recipient_invalid' };
        }
        const targetDate = refillTargetDate(slot.startAt);
        if (
          userWaitlists.some(({ data }) =>
            data.status === 'waiting' && (data.slotId === input.slotId || data.targetDate === targetDate))
        ) {
          return { status: 'recipient_invalid' };
        }
        let resolvedMenuId = '';
        let resolvedMenuName = '';
        if (profile.menuId !== undefined) {
          const menu = rawMenu as Menu | undefined;
          if (!isMenuEligibleForSlot(menu, durationMinutes, slot.ignoreDurationFilter === true)) {
            return { status: 'recipient_invalid' };
          }
          resolvedMenuId = profile.menuId;
          resolvedMenuName = menu.name.trim();
        } else {
          if (allMenus.some((m) => isBookableMenu(m))) {
            return { status: 'recipient_invalid' };
          }
          const freeLabel = profile.freeTextMenu?.trim();
          if (!freeLabel) {
            return { status: 'recipient_invalid' };
          }
          resolvedMenuId = '';
          resolvedMenuName = freeLabel;
        }

        if (daily.pushAttempted !== true) {
          transaction.update(dailyPath, { pushAttempted: true });
        }
        if (
          recipient
          && (
            recipient.pushAttempted !== true
            || (input.leaseId !== undefined && recipient.pushAttemptLeaseId !== input.leaseId)
          )
        ) {
          const updatedRecipients = dispatch.recipients.map((r) =>
            r.userId === input.userId
              ? {
                  ...r,
                  pushAttempted: true,
                  ...(r.pushAttempted !== true && { pushAttemptedAtMs: currentNow.getTime() }),
                  ...(input.leaseId !== undefined && { pushAttemptLeaseId: input.leaseId }),
                }
              : r,
          );
          transaction.update(dispatchPath, { recipients: updatedRecipients });
        }
        return {
          status: 'ready',
          slot: slot as Slot & { startAt: Date },
          durationMinutes,
          menuId: resolvedMenuId,
          menuName: resolvedMenuName,
        };
      }

      let resolvedDateMenuName: string | undefined;
      if (recipient?.menuId) {
        const menu = rawMenu as Menu | undefined;
        if (!isMenuEligibleForSlot(menu, durationMinutes, slot.ignoreDurationFilter === true)) {
          return { status: 'recipient_invalid' };
        }
        resolvedDateMenuName = menu.name.trim();
      }
      if (
        recipient
        && (
          recipient.pushAttempted !== true
          || (input.leaseId !== undefined && recipient.pushAttemptLeaseId !== input.leaseId)
        )
      ) {
        const updatedRecipients = dispatch.recipients.map((r) =>
          r.userId === input.userId
            ? {
                ...r,
                pushAttempted: true,
                ...(r.pushAttempted !== true && { pushAttemptedAtMs: currentNow.getTime() }),
                ...(input.leaseId !== undefined && { pushAttemptLeaseId: input.leaseId }),
              }
            : r,
        );
        transaction.update(dispatchPath, { recipients: updatedRecipients });
      }
      return {
        status: 'ready',
        slot: slot as Slot & { startAt: Date },
        durationMinutes,
        ...(resolvedDateMenuName !== undefined && { menuName: resolvedDateMenuName }),
      };
    });
  }

  async clearRefillPushAttemptOnRateLimit(
    tenantId: string,
    input: {
      dispatchId: string;
      leaseUntil: Date;
      leaseId?: string;
      userId: string;
      flexDaily?: { jstDate: string; retryKey: string };
      now?: Date;
    },
  ): Promise<void> {
    const dispatchPath = documentPath(tenantId, 'refillDispatches', input.dispatchId);
    if (!isScheduleDocumentId(input.userId)) throw new TypeError('Invalid userId');
    let dailyPath: string | undefined;
    if (input.flexDaily) {
      if (typeof input.flexDaily.retryKey !== 'string' || !input.flexDaily.retryKey.trim()) {
        throw new TypeError('Invalid retryKey');
      }
      dailyPath = flexDailyNotificationPath(tenantId, input.userId, input.flexDaily.jstDate);
    }
    const currentNow = resolveNow(input.now, this.now);

    await this.store.runTransaction(async (transaction) => {
      const [rawDispatch, rawDaily] = await Promise.all([
        transaction.get(dispatchPath),
        dailyPath ? transaction.get(dailyPath) : Promise.resolve(undefined),
      ]);
      const dispatch = this.readRefillDispatch(rawDispatch);
      const normalLease = this.isDispatchLeaseOwner(dispatch, input.leaseUntil, currentNow, input.leaseId);
      const supersededLast = !normalLease && this.isSupersededLastPushAttempt(dispatch, input.userId, input.leaseId);
      if (!dispatch || (!normalLease && !supersededLast)) {
        throw new Error('Refill dispatch lease expired');
      }
      if (dispatch.notifiedUserIds.includes(input.userId)) return;
      const idx = dispatch.recipients.findIndex((r) => r.userId === input.userId);
      const isSuperseded = dispatch.superseded === true;
      if (isSuperseded) {
        // Dispatch is superseded and this in-flight initial attempt got explicit 429 (guaranteed not delivered):
        // atomically remove recipient, release owned_pending daily claim, and close dispatch if no unsettled attempts remain.
        const updatedRecipients = dispatch.recipients.filter((r) => r.userId !== input.userId);
        const shouldClose = !dispatch.dispatchedAt
          && !this.hasUnsettledPushAttempted(updatedRecipients, dispatch.notifiedUserIds, dispatch.failedUserIds);
        const dispatchPatch: Partial<RefillDispatch> = {
          ...(idx !== -1 && { recipients: updatedRecipients }),
          ...(shouldClose && { dispatchedAt: currentNow, leaseUntil: currentNow }),
        };
        if (Object.keys(dispatchPatch).length > 0) {
          transaction.update(dispatchPath, dispatchPatch, shouldClose ? ['leaseId', 'pausedForReview'] : []);
        }
      } else if (
        idx !== -1
        && (dispatch.recipients[idx].pushAttempted === true || dispatch.recipients[idx].pushAttemptLeaseId !== undefined)
      ) {
        const updatedRecipients = dispatch.recipients.map((r) => {
          if (r.userId !== input.userId) return r;
          const {
            pushAttempted: _cleared,
            pushAttemptedAtMs: _clearedAt,
            pushAttemptLeaseId: _clearedLease,
            ...rest
          } = r;
          return rest;
        });
        transaction.update(dispatchPath, { recipients: updatedRecipients });
      }
      if (dailyPath && input.flexDaily) {
        const daily = readFlexDailyNotification(rawDaily);
        if (
          daily
          && daily.status === 'claimed'
          && daily.dispatchId === input.dispatchId
          && daily.retryKey === input.flexDaily.retryKey
        ) {
          if (isSuperseded) {
            transaction.delete(dailyPath);
          } else if (daily.pushAttempted === true) {
            transaction.update(dailyPath, {}, ['pushAttempted']);
          }
        }
      }
    });
  }

  async rolloverFlexDailyNotificationClaim(
    tenantId: string,
    input: {
      dispatchId: string;
      leaseUntil: Date;
      leaseId?: string;
      slotId: string;
      userId: string;
      fromJstDate: string;
      fromRetryKey: string;
      toJstDate: string;
      toRetryKey: string;
      now?: Date;
    },
  ): Promise<RolloverFlexDailyNotificationResult> {
    const dispatchPath = documentPath(tenantId, 'refillDispatches', input.dispatchId);
    if (!isScheduleDocumentId(input.slotId)) throw new TypeError('Invalid slotId');
    if (typeof input.fromRetryKey !== 'string' || !input.fromRetryKey.trim()) {
      throw new TypeError('Invalid fromRetryKey');
    }
    if (typeof input.toRetryKey !== 'string' || !input.toRetryKey.trim()) {
      throw new TypeError('Invalid toRetryKey');
    }
    const fromDailyPath = flexDailyNotificationPath(tenantId, input.userId, input.fromJstDate);
    const toDailyPath = flexDailyNotificationPath(tenantId, input.userId, input.toJstDate);
    const currentNow = resolveNow(input.now, this.now);

    return this.store.runTransaction(async (transaction) => {
      const [rawDispatch, rawFromDaily, rawToDaily] = await Promise.all([
        transaction.get(dispatchPath),
        transaction.get(fromDailyPath),
        input.fromJstDate === input.toJstDate ? Promise.resolve(undefined) : transaction.get(toDailyPath),
      ]);
      const dispatch = this.readRefillDispatch(rawDispatch);
      if (!dispatch || !this.isDispatchLeaseValid(dispatch, input.leaseUntil, currentNow, input.leaseId)) {
        throw new Error('Refill dispatch lease expired');
      }
      if (dispatch.superseded === true || dispatch.dispatchedAt !== undefined) {
        return 'superseded';
      }
      const recipient = dispatch.recipients.find((r) => r.userId === input.userId);
      if (
        !recipient
        || dispatch.notifiedUserIds.includes(input.userId)
        || dispatch.failedUserIds.includes(input.userId)
        || recipient.permanentFailed === true
      ) {
        return 'superseded';
      }
      const fromDaily = readFlexDailyNotification(rawFromDaily);
      if (input.fromJstDate === input.toJstDate) {
        if (!fromDaily) {
          transaction.create(fromDailyPath, {
            jstDate: input.toJstDate,
            dispatchId: input.dispatchId,
            slotId: input.slotId,
            retryKey: input.toRetryKey,
            status: 'claimed',
            claimedAt: currentNow,
          });
          return 'claimed';
        }
        if (fromDaily.dispatchId === input.dispatchId && fromDaily.retryKey === input.toRetryKey) {
          return fromDaily.status === 'sent' ? 'owned_sent' : 'owned_pending';
        }
        return 'already_claimed';
      }
      const toDaily = readFlexDailyNotification(rawToDaily);
      const ownedFrom = fromDaily
        && fromDaily.dispatchId === input.dispatchId
        && fromDaily.retryKey === input.fromRetryKey
        ? fromDaily
        : undefined;
      if (ownedFrom?.status === 'sent') {
        return 'prior_owned_sent';
      }
      const isFromAttempted = ownedFrom?.pushAttempted === true || recipient.pushAttempted === true;
      if (isFromAttempted) {
        return 'prior_push_attempted';
      }

      // Atomically release unattempted Day D claim and claim Day D+1 with its own retryKey.
      if (ownedFrom && ownedFrom.status === 'claimed') {
        transaction.delete(fromDailyPath);
      }
      const updateRecipientForNewDay = () => {
        const updatedRecipients = dispatch.recipients.map((r) => {
          if (r.userId !== input.userId) return r;
          const { pushAttempted: _staleAttempt, pushAttemptedAtMs: _staleAt, ...rest } = r;
          return { ...rest, claimedJstDate: input.toJstDate, retryKey: input.toRetryKey };
        });
        transaction.update(dispatchPath, { recipients: updatedRecipients });
      };

      if (!toDaily) {
        transaction.create(toDailyPath, {
          jstDate: input.toJstDate,
          dispatchId: input.dispatchId,
          slotId: input.slotId,
          retryKey: input.toRetryKey,
          status: 'claimed',
          claimedAt: currentNow,
        });
        updateRecipientForNewDay();
        return 'claimed';
      }
      if (toDaily.dispatchId === input.dispatchId && toDaily.retryKey === input.toRetryKey) {
        if (recipient.claimedJstDate !== input.toJstDate || recipient.retryKey !== input.toRetryKey) {
          updateRecipientForNewDay();
        }
        return toDaily.status === 'sent' ? 'owned_sent' : 'owned_pending';
      }
      return 'already_claimed';
    });
  }

  async recordRefillPushSucceeded(
    tenantId: string,
    input: {
      dispatchId: string;
      leaseUntil: Date;
      leaseId?: string;
      userId: string;
      flexDaily?: { jstDate: string; retryKey: string };
      alreadyAccepted?: boolean;
      acceptedAt?: Date;
      now?: Date;
    },
  ): Promise<void> {
    const dispatchPath = documentPath(tenantId, 'refillDispatches', input.dispatchId);
    if (!isScheduleDocumentId(input.userId)) throw new TypeError('Invalid userId');
    let dailyPath: string | undefined;
    let flexPath: string | undefined;
    if (input.flexDaily) {
      if (typeof input.flexDaily.retryKey !== 'string' || !input.flexDaily.retryKey.trim()) {
        throw new TypeError('Invalid retryKey');
      }
      dailyPath = flexDailyNotificationPath(tenantId, input.userId, input.flexDaily.jstDate);
      flexPath = documentPath(tenantId, 'flexWaitlists', input.userId);
    }
    const currentNow = resolveNow(input.now, this.now);
    const updatedAt = currentNow.toISOString();

    await this.store.runTransaction(async (transaction) => {
      const [rawDispatch, rawDaily, rawFlex] = await Promise.all([
        transaction.get(dispatchPath),
        dailyPath ? transaction.get(dailyPath) : Promise.resolve(undefined),
        flexPath ? transaction.get(flexPath) : Promise.resolve(undefined),
      ]);
      const dispatch = this.readRefillDispatch(rawDispatch);
      const normalLease = this.isDispatchLeaseOwner(dispatch, input.leaseUntil, currentNow, input.leaseId);
      const supersededLast = !normalLease && this.isSupersededLastPushAttempt(dispatch, input.userId, input.leaseId);
      if (!dispatch || (!normalLease && !supersededLast)) {
        throw new Error('Refill dispatch lease expired');
      }
      const dispatchPatch: Partial<RefillDispatch> = {};
      const nextNotified = dispatch.notifiedUserIds.includes(input.userId)
        ? dispatch.notifiedUserIds
        : [...dispatch.notifiedUserIds, input.userId];
      if (nextNotified !== dispatch.notifiedUserIds) {
        dispatchPatch.notifiedUserIds = nextNotified;
        const targetRecipient = dispatch.recipients.find((r) => r.userId === input.userId);
        const resolvedNotifiedAt = input.alreadyAccepted === true
          && typeof targetRecipient?.pushAttemptedAtMs === 'number'
          ? new Date(targetRecipient.pushAttemptedAtMs)
          : (input.acceptedAt ?? currentNow);
        if (!dispatch.firstNotifiedAt || resolvedNotifiedAt.getTime() < dispatch.firstNotifiedAt.getTime()) {
          dispatchPatch.firstNotifiedAt = resolvedNotifiedAt;
        }
      }
      let nextRecipients = dispatch.recipients;
      if (input.flexDaily) {
        const target = dispatch.recipients.find((r) => r.userId === input.userId);
        if (target && target.claimedJstDate !== input.flexDaily.jstDate) {
          nextRecipients = dispatch.recipients.map((r) =>
            r.userId === input.userId ? { ...r, claimedJstDate: input.flexDaily!.jstDate } : r,
          );
          dispatchPatch.recipients = nextRecipients;
        }
      }
      const shouldCloseSuperseded = dispatch.superseded === true
        && !dispatch.dispatchedAt
        && !this.hasUnsettledPushAttempted(nextRecipients, nextNotified, dispatch.failedUserIds);
      if (shouldCloseSuperseded) {
        dispatchPatch.dispatchedAt = currentNow;
        dispatchPatch.leaseUntil = currentNow;
      }
      if (Object.keys(dispatchPatch).length > 0) {
        transaction.update(dispatchPath, dispatchPatch, shouldCloseSuperseded ? ['leaseId', 'pausedForReview'] : []);
      }
      if (dailyPath && flexPath && input.flexDaily) {
        const daily = readFlexDailyNotification(rawDaily);
        if (
          daily
          && daily.dispatchId === input.dispatchId
          && daily.retryKey === input.flexDaily.retryKey
          && (daily.status !== 'sent' || daily.pushAttempted !== true)
        ) {
          transaction.update(dailyPath, { status: 'sent', sentAt: currentNow, pushAttempted: true });
        }
        const flex = readFlexWaitlist(rawFlex, tenantId, input.userId);
        if (
          flex
          && isFlexWaitlistActive(flex, currentNow)
          && (!flex.lastNotifiedJstDate || input.flexDaily.jstDate > flex.lastNotifiedJstDate)
        ) {
          transaction.update(flexPath, { lastNotifiedJstDate: input.flexDaily.jstDate, updatedAt });
        }
      }
    });
  }

  async recordRefillPushPermanentFailure(
    tenantId: string,
    input: {
      dispatchId: string;
      leaseUntil: Date;
      leaseId?: string;
      userId: string;
      flexDaily?: { jstDate: string; retryKey: string };
      now?: Date;
    },
  ): Promise<void> {
    const dispatchPath = documentPath(tenantId, 'refillDispatches', input.dispatchId);
    if (!isScheduleDocumentId(input.userId)) throw new TypeError('Invalid userId');
    let dailyPath: string | undefined;
    if (input.flexDaily) {
      if (typeof input.flexDaily.retryKey !== 'string' || !input.flexDaily.retryKey.trim()) {
        throw new TypeError('Invalid retryKey');
      }
      dailyPath = flexDailyNotificationPath(tenantId, input.userId, input.flexDaily.jstDate);
    }
    const currentNow = resolveNow(input.now, this.now);

    await this.store.runTransaction(async (transaction) => {
      const [rawDispatch, rawDaily] = await Promise.all([
        transaction.get(dispatchPath),
        dailyPath ? transaction.get(dailyPath) : Promise.resolve(undefined),
      ]);
      const dispatch = this.readRefillDispatch(rawDispatch);
      const normalLease = this.isDispatchLeaseOwner(dispatch, input.leaseUntil, currentNow, input.leaseId);
      const supersededLast = !normalLease && this.isSupersededLastPushAttempt(dispatch, input.userId, input.leaseId);
      if (!dispatch || (!normalLease && !supersededLast)) {
        throw new Error('Refill dispatch lease expired');
      }
      if (supersededLast && dispatch.notifiedUserIds.includes(input.userId)) return;
      const dispatchPatch: Partial<RefillDispatch> = {};
      const nextFailed = dispatch.failedUserIds.includes(input.userId)
        ? dispatch.failedUserIds
        : [...dispatch.failedUserIds, input.userId];
      if (nextFailed !== dispatch.failedUserIds) {
        dispatchPatch.failedUserIds = nextFailed;
      }
      const idx = dispatch.recipients.findIndex((r) => r.userId === input.userId);
      const preserveClaim = input.flexDaily === undefined;
      let nextRecipients = dispatch.recipients;
      if (
        idx !== -1
        && (dispatch.recipients[idx].permanentFailed !== true
          || (preserveClaim && dispatch.recipients[idx].preserveClaimOnPermanentFailure !== true))
      ) {
        nextRecipients = dispatch.recipients.map((r) =>
          r.userId === input.userId
            ? {
                ...r,
                permanentFailed: true,
                ...(preserveClaim && { preserveClaimOnPermanentFailure: true }),
              }
            : r,
        );
        dispatchPatch.recipients = nextRecipients;
      }
      const shouldCloseSuperseded = dispatch.superseded === true
        && !dispatch.dispatchedAt
        && !this.hasUnsettledPushAttempted(nextRecipients, dispatch.notifiedUserIds, nextFailed);
      if (shouldCloseSuperseded) {
        dispatchPatch.dispatchedAt = currentNow;
        dispatchPatch.leaseUntil = currentNow;
      }
      if (Object.keys(dispatchPatch).length > 0) {
        transaction.update(dispatchPath, dispatchPatch, shouldCloseSuperseded ? ['leaseId', 'pausedForReview'] : []);
      }
      if (dailyPath && input.flexDaily) {
        const daily = readFlexDailyNotification(rawDaily);
        if (
          daily
          && daily.status === 'claimed'
          && daily.dispatchId === input.dispatchId
          && daily.retryKey === input.flexDaily.retryKey
        ) {
          transaction.delete(dailyPath);
        }
      }
    });
  }

  async reconcileSupersededPermanentFailure(
    tenantId: string,
    input: {
      dispatchId: string;
      userId: string;
      flexDaily: { jstDate: string; retryKey: string };
    },
  ): Promise<boolean> {
    const dispatchPath = documentPath(tenantId, 'refillDispatches', input.dispatchId);
    if (!isScheduleDocumentId(input.userId)) throw new TypeError('Invalid userId');
    if (typeof input.flexDaily.retryKey !== 'string' || !input.flexDaily.retryKey.trim()) {
      throw new TypeError('Invalid retryKey');
    }
    const dailyPath = flexDailyNotificationPath(tenantId, input.userId, input.flexDaily.jstDate);

    return this.store.runTransaction(async (transaction) => {
      const [rawDispatch, rawDaily] = await Promise.all([
        transaction.get(dispatchPath),
        transaction.get(dailyPath),
      ]);
      const dispatch = this.readRefillDispatch(rawDispatch);
      if (
        !dispatch
        || dispatch.superseded !== true
        || dispatch.notifiedUserIds.includes(input.userId)
      ) {
        return false;
      }
      const recipient = dispatch.recipients.find((r) => r.userId === input.userId);
      if (
        !recipient
        || recipient.permanentFailed !== true
        || recipient.preserveClaimOnPermanentFailure === true
      ) {
        return false;
      }
      const daily = readFlexDailyNotification(rawDaily);
      let changed = false;
      if (
        daily
        && daily.status === 'claimed'
        && daily.dispatchId === input.dispatchId
        && daily.retryKey === input.flexDaily.retryKey
      ) {
        transaction.delete(dailyPath);
        changed = true;
      }
      const nextFailed = dispatch.failedUserIds.includes(input.userId)
        ? dispatch.failedUserIds
        : [...dispatch.failedUserIds, input.userId];
      const shouldCloseSuperseded = !dispatch.dispatchedAt
        && !this.hasUnsettledPushAttempted(dispatch.recipients, dispatch.notifiedUserIds, nextFailed);
      const dispatchPatch: Partial<RefillDispatch> = {
        ...(nextFailed !== dispatch.failedUserIds && { failedUserIds: nextFailed }),
        ...(shouldCloseSuperseded && { dispatchedAt: this.now(), leaseUntil: this.now() }),
      };
      if (Object.keys(dispatchPatch).length > 0) {
        transaction.update(dispatchPath, dispatchPatch, shouldCloseSuperseded ? ['leaseId', 'pausedForReview'] : []);
        changed = true;
      }
      return changed;
    });
  }

  async reconcileSupersededSentFlexRecipient(
    tenantId: string,
    input: {
      dispatchId: string;
      userId: string;
      flexDaily: { jstDate: string; retryKey: string };
      now?: Date;
    },
  ): Promise<boolean> {
    const dispatchPath = documentPath(tenantId, 'refillDispatches', input.dispatchId);
    if (!isScheduleDocumentId(input.userId)) throw new TypeError('Invalid userId');
    if (typeof input.flexDaily.retryKey !== 'string' || !input.flexDaily.retryKey.trim()) {
      throw new TypeError('Invalid retryKey');
    }
    const dailyPath = flexDailyNotificationPath(tenantId, input.userId, input.flexDaily.jstDate);
    const flexPath = documentPath(tenantId, 'flexWaitlists', input.userId);
    const currentNow = resolveNow(input.now, this.now);
    const updatedAt = currentNow.toISOString();

    return this.store.runTransaction(async (transaction) => {
      const [rawDispatch, rawDaily, rawFlex] = await Promise.all([
        transaction.get(dispatchPath),
        transaction.get(dailyPath),
        transaction.get(flexPath),
      ]);
      const dispatch = this.readRefillDispatch(rawDispatch);
      if (
        !dispatch
        || dispatch.superseded !== true
        || dispatch.notifiedUserIds.includes(input.userId)
      ) {
        return false;
      }
      const daily = readFlexDailyNotification(rawDaily);
      if (
        !daily
        || daily.status !== 'sent'
        || daily.dispatchId !== input.dispatchId
        || daily.retryKey !== input.flexDaily.retryKey
      ) {
        return false;
      }
      const nextNotified = [...dispatch.notifiedUserIds, input.userId];
      const shouldCloseSuperseded = !dispatch.dispatchedAt
        && !this.hasUnsettledPushAttempted(dispatch.recipients, nextNotified, dispatch.failedUserIds);
      transaction.update(
        dispatchPath,
        {
          notifiedUserIds: nextNotified,
          ...(shouldCloseSuperseded && { dispatchedAt: currentNow, leaseUntil: currentNow }),
        },
        shouldCloseSuperseded ? ['leaseId', 'pausedForReview'] : [],
      );
      const flex = readFlexWaitlist(rawFlex, tenantId, input.userId);
      if (
        flex
        && isFlexWaitlistActive(flex, currentNow)
        && (!flex.lastNotifiedJstDate || input.flexDaily.jstDate > flex.lastNotifiedJstDate)
      ) {
        transaction.update(flexPath, { lastNotifiedJstDate: input.flexDaily.jstDate, updatedAt });
      }
      return true;
    });
  }

  async createMenu(tenantId: string, menuId: string, menu: Menu): Promise<void> {
    const path = documentPath(tenantId, 'menus', menuId);
    await this.store.create(path, sanitizeMenuForStorage(menu));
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

  async updateMenu(tenantId: string, menuId: string, patch: MenuUpdatePatch) {
    const path = documentPath(tenantId, 'menus', menuId);
    const hasActive = patch.active !== undefined;
    const hasPriceYen = patch.priceYen !== undefined;
    if (!hasActive && !hasPriceYen) {
      throw new TypeError('At least one menu field must be provided');
    }
    if (hasActive && typeof patch.active !== 'boolean') {
      throw new TypeError('active must be a boolean');
    }
    if (hasPriceYen && patch.priceYen !== null && !isAmountYen(patch.priceYen)) {
      throw new TypeError('priceYen must be null or an integer between 0 and 1000000');
    }
    return this.store.runTransaction(async (transaction) => {
      const menu = await transaction.get(path) as Menu | undefined;
      if (!menu) return { status: 'not_found' as const };
      const updateData: Partial<Menu> = {};
      const deleteFields: string[] = [];
      const updated: Menu = { ...menu };
      if (hasActive) {
        updateData.active = patch.active;
        updated.active = patch.active;
      }
      if (hasPriceYen) {
        if (patch.priceYen === null) {
          deleteFields.push('priceYen');
          delete updated.priceYen;
        } else {
          updateData.priceYen = patch.priceYen;
          updated.priceYen = patch.priceYen;
        }
      }
      transaction.update(path, updateData, deleteFields);
      return { status: 'updated' as const, menu: updated };
    });
  }

  async createMenuIfAbsent(tenantId: string, menuId: string, menu: Menu) {
    const path = documentPath(tenantId, 'menus', menuId);
    const sanitized = sanitizeMenuForStorage(menu);
    return this.store.runTransaction(async (transaction) => {
      if (await transaction.get(path) !== undefined) return { status: 'exists' as const };
      transaction.create(path, sanitized);
      return { status: 'created' as const };
    });
  }

  async importInitialMenus(
    tenantId: string,
    menus: readonly Menu[],
    options: InitialMenuImportOptions = {},
  ): Promise<StoredMenu[]> {
    assertTenantId(tenantId);
    if (!Array.isArray(menus) || menus.length === 0) {
      throw new InitialMenuImportError('empty_menus', 'At least one menu must be provided');
    }
    if (menus.length > MAX_INITIAL_MENU_IMPORT_COUNT) {
      throw new InitialMenuImportError(
        'too_many_menus',
        `Cannot import more than ${MAX_INITIAL_MENU_IMPORT_COUNT} menus in a single transaction`,
      );
    }

    const seenNames = new Set<string>();
    const prepared: { id: string; path: string; data: Menu }[] = [];
    for (let i = 0; i < menus.length; i++) {
      const item = menus[i];
      if (typeof item !== 'object' || item === null || Array.isArray(item)) {
        throw new InitialMenuImportError('invalid_menu', `Menu at index ${i} must be an object`);
      }
      const trimmedName = typeof item.name === 'string' ? item.name.trim() : '';
      if (trimmedName.length < 1 || trimmedName.length > MAX_MENU_NAME_LENGTH) {
        throw new InitialMenuImportError(
          'invalid_menu',
          `Menu at index ${i} must have a name between 1 and ${MAX_MENU_NAME_LENGTH} characters`,
        );
      }
      if (seenNames.has(trimmedName)) {
        throw new InitialMenuImportError('invalid_menu', `Duplicate menu name "${trimmedName}" at index ${i}`);
      }
      seenNames.add(trimmedName);

      if (
        typeof item.durationMinutes !== 'number' ||
        !Number.isInteger(item.durationMinutes) ||
        item.durationMinutes < MIN_MENU_DURATION_MINUTES ||
        item.durationMinutes > MAX_MENU_DURATION_MINUTES
      ) {
        throw new InitialMenuImportError(
          'invalid_menu',
          `Menu at index ${i} durationMinutes must be an integer between ${MIN_MENU_DURATION_MINUTES} and ${MAX_MENU_DURATION_MINUTES}`,
        );
      }
      if (item.priceYen !== undefined && !isAmountYen(item.priceYen)) {
        throw new InitialMenuImportError(
          'invalid_menu',
          `Menu at index ${i} priceYen must be an integer between 0 and 1000000`,
        );
      }

      const id = `menu-${String(i + 1).padStart(3, '0')}`;
      const path = documentPath(tenantId, 'menus', id);
      const data = sanitizeMenuForStorage({
        name: trimmedName,
        durationMinutes: item.durationMinutes,
        active: true,
        ...(item.priceYen !== undefined && { priceYen: item.priceYen }),
      });
      prepared.push({ id, path, data });
    }

    const tenantPath = tenantDocumentPath(tenantId);
    const menusPath = collectionPath(tenantId, 'menus');

    return this.store.runTransaction(async (transaction) => {
      const [tenantDoc, existingMenus] = await Promise.all([
        transaction.get(tenantPath),
        transaction.listMenus(menusPath),
      ]);

      let exists = tenantDoc !== undefined || existingMenus.length > 0;
      if (!exists) {
        exists = options.tenantExists
          ? Boolean(await options.tenantExists())
          : (await this.store.listTenantIds()).includes(tenantId);
      }
      if (!exists) {
        throw new InitialMenuImportError('tenant_not_found', `Tenant "${tenantId}" does not exist`);
      }
      if (existingMenus.length > 0) {
        throw new InitialMenuImportError(
          'menus_already_exist',
          `Tenant "${tenantId}" already has ${existingMenus.length} menu(s)`,
          existingMenus.length,
        );
      }

      for (const entry of prepared) {
        transaction.create(entry.path, entry.data);
      }

      return prepared.map(({ id, data }) => ({ ...data, id }));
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
    if (slot.ignoreDurationFilter !== undefined && typeof slot.ignoreDurationFilter !== 'boolean') {
      throw new TypeError('ignoreDurationFilter must be a boolean');
    }
    const { ignoreDurationFilter, ...slotRest } = slot;
    const data: Slot = {
      status: 'open',
      ...slotRest,
      ...(ignoreDurationFilter === true && { ignoreDurationFilter: true }),
    };
    return this.store.runTransaction(async (transaction) => {
      if (await transaction.get(path) !== undefined) return { status: 'exists' as const };
      transaction.create(path, data);
      if (slot.startAt !== undefined) {
        const statsPath = documentPath(tenantId, 'monthlyStats', jstYearMonth(slot.startAt));
        transaction.increment(statsPath, 'slotsPosted', 1, this.now());
      }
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

  async listOpenSlots(
    tenantId: string,
    { fromDate, toDate }: { fromDate?: string; toDate?: string } = {},
  ) {
    if (fromDate !== undefined && !isScheduleDate(fromDate)) throw new TypeError('Invalid fromDate');
    if (toDate !== undefined && !isScheduleDate(toDate)) throw new TypeError('Invalid toDate');
    const path = collectionPath(tenantId, 'slots');
    const rows = await this.store.query<'slots'>(path, 'status', 'open');
    return rows.flatMap(({ id, data }) => {
      const slot = readSlot(data);
      if (!slot?.startAt || slot.status !== 'open') return [];
      const slotDate = refillTargetDate(slot.startAt);
      if (fromDate !== undefined && slotDate < fromDate) return [];
      if (toDate !== undefined && slotDate > toDate) return [];
      return [{ ...slot, id, startAt: slot.startAt }];
    }).sort((a, b) => a.startAt.getTime() - b.startAt.getTime() || a.id.localeCompare(b.id));
  }

  async getDailyScheduleSummary(tenantId: string, targetDate: string): Promise<DailyScheduleSummary> {
    if (!isScheduleDate(targetDate)) throw new TypeError('Invalid targetDate');
    const slots = await this.listSlotsByDate(tenantId, targetDate);
    const slotById = new Map(slots.map((slot) => [slot.id, slot]));
    const waitlists = await this.store.query<'waitlists'>(collectionPath(tenantId, 'waitlists'), 'status', 'waiting');
    const waitingCount = waitlists.filter(({ data }) => data.status === 'waiting' &&
      (data.targetDate === targetDate || (data.slotId !== undefined && slotById.has(data.slotId)))).length;
    return { targetDate, slots, waitingCount };
  }

  async getMenu(tenantId: string, menuId: string): Promise<Menu | undefined> {
    return await this.store.get(documentPath(tenantId, 'menus', menuId)) as Menu | undefined;
  }

  async listMenus(tenantId: string): Promise<StoredMenu[]> {
    const menus = await this.store.listMenus(collectionPath(tenantId, 'menus'));
    return menus.sort((a, b) => a.id.localeCompare(b.id));
  }

  async createSlot(
    tenantId: string, slotId: string, { startAt, label, durationMinutes, ignoreDurationFilter }: Omit<Slot, 'status'> = {},
  ): Promise<void> {
    const path = documentPath(tenantId, 'slots', slotId);
    if (durationMinutes !== undefined && !isDuration(durationMinutes)) {
      throw new TypeError('durationMinutes must be a positive integer');
    }
    if (startAt !== undefined && !(startAt instanceof Date && Number.isFinite(startAt.getTime()))) {
      throw new TypeError('startAt must be a valid Date');
    }
    if (ignoreDurationFilter !== undefined && typeof ignoreDurationFilter !== 'boolean') {
      throw new TypeError('ignoreDurationFilter must be a boolean');
    }
    const data: Slot = {
      status: 'open',
      ...(startAt && { startAt }),
      ...(label !== undefined && { label }),
      ...(durationMinutes !== undefined && { durationMinutes }),
      ...(ignoreDurationFilter === true && { ignoreDurationFilter: true }),
    };
    if (!startAt) {
      await this.store.create(path, data);
      return;
    }
    const statsPath = documentPath(tenantId, 'monthlyStats', jstYearMonth(startAt));
    await this.store.runTransaction(async (transaction) => {
      if (await transaction.get(path) !== undefined) {
        throw new Error('Document already exists');
      }
      transaction.create(path, data);
      transaction.increment(statsPath, 'slotsPosted', 1, this.now());
    });
  }

  async registerWaitlist(
    tenantId: string, { waitlistId, targetDate, userId, menuId, freeTextMenu }: {
      waitlistId: string; targetDate: string; userId: string; menuId?: string; freeTextMenu?: string;
    },
  ): Promise<RegisterWaitlistResult> {
    const path = documentPath(tenantId, 'waitlists', waitlistId);
    const menuPath = menuId !== undefined ? documentPath(tenantId, 'menus', menuId) : undefined;
    const waitlists = collectionPath(tenantId, 'waitlists');
    const guard = menuId !== undefined
      ? waitlistGuardPath(tenantId, ['waitlist', userId, menuId, targetDate])
      : waitlistGuardPath(tenantId, ['waitlist-free', userId, targetDate]);

    return this.store.runTransaction(async (transaction) => {
      if (!isScheduleDate(targetDate)) return { status: 'invalid_date' };
      await transaction.get(guard);
      const previous = await transaction.get(path) as Waitlist | undefined;
      const rows = await transaction.query<'waitlists'>(waitlists, 'userId', userId);
      const menu = menuPath !== undefined ? await transaction.get(menuPath) as Menu | undefined : undefined;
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
      const statsPath = documentPath(tenantId, 'monthlyStats', jstYearMonth(createdAt));
      transaction.increment(statsPath, 'waitlistAdded', 1, createdAt);
      return { status: 'registered' };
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
    tenantId: string,
    { slotId, targetDate, slotDurationMinutes, ignoreDurationFilter = false, excludeUserId, excludeUserIds, limit }: WaitlistMatchOptions,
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
      return isDuration(menu?.durationMinutes) && fitsSlotDuration(menu.durationMinutes, slotDurationMinutes, ignoreDurationFilter)
        ? id
        : undefined;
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

  async listWaitingUserIdsByDate(
    tenantId: string,
    { targetDate, slotId }: { targetDate: string; slotId?: string },
  ): Promise<string[]> {
    const waitlistsPath = collectionPath(tenantId, 'waitlists');
    if (!isScheduleDate(targetDate)) throw new TypeError('Invalid targetDate');
    if (slotId !== undefined) documentPath(tenantId, 'slots', slotId);
    const rows = await this.store.query<'waitlists'>(waitlistsPath, 'status', 'waiting');
    const userIds = new Set<string>();
    for (const { data } of rows) {
      const record = readWaitlist(data);
      if (!record || record.status !== 'waiting' || !record.userId) continue;
      if (record.targetDate === targetDate || (slotId !== undefined && record.slotId === slotId)) {
        userIds.add(record.userId);
      }
    }
    return [...userIds].sort((a, b) => a.localeCompare(b));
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
      revisionToken: randomUUID(),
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

  async saveFlexWaitlist(
    tenantId: string,
    userId: string,
    bands: readonly FlexWaitlistBand[],
    now?: Date,
  ): Promise<FlexWaitlist> {
    const path = documentPath(tenantId, 'flexWaitlists', userId);
    const normalizedBands = normalizeFlexWaitlistBands(bands);
    const currentNow = resolveNow(now, this.now);
    const nowIso = currentNow.toISOString();
    const expiresAt = calculateFlexWaitlistExpiresAt(currentNow);
    return this.store.runTransaction(async (transaction) => {
      const existing = readFlexWaitlist(await transaction.get(path), tenantId, userId);
      const activeExisting = existing && isFlexWaitlistActive(existing, currentNow) ? existing : undefined;
      const record: FlexWaitlist = {
        userId,
        tenantId,
        bands: normalizedBands,
        createdAt: activeExisting ? activeExisting.createdAt : nowIso,
        updatedAt: nowIso,
        expiresAt,
        version: activeExisting ? flexWaitlistVersion(activeExisting) + 1 : 1,
        revisionToken: randomUUID(),
        ...(activeExisting?.lastNotifiedJstDate !== undefined && {
          lastNotifiedJstDate: activeExisting.lastNotifiedJstDate,
        }),
      };
      transaction.set(path, record);
      return record;
    });
  }

  async saveFlexWaitlistWithCondition(
    tenantId: string,
    userId: string,
    bands: readonly FlexWaitlistBand[],
    {
      requireAbsent = false,
      requireExisting = false,
      expectedUpdatedAt,
      expectedVersion,
      expectedRevisionToken,
      now,
    }: {
      requireAbsent?: boolean;
      requireExisting?: boolean;
      expectedUpdatedAt?: string;
      expectedVersion?: number;
      expectedRevisionToken?: string;
      now?: Date;
    } = {},
  ): Promise<{ status: 'saved'; flexWaitlist: FlexWaitlist } | { status: 'conflict' }> {
    if (
      requireAbsent &&
      (requireExisting ||
        expectedUpdatedAt !== undefined ||
        expectedVersion !== undefined ||
        expectedRevisionToken !== undefined)
    ) {
      throw new TypeError('requireAbsent cannot be combined with existing-record CAS conditions');
    }
    const path = documentPath(tenantId, 'flexWaitlists', userId);
    const normalizedBands = normalizeFlexWaitlistBands(bands);
    const currentNow = resolveNow(now, this.now);
    const nowIso = currentNow.toISOString();
    const expiresAt = calculateFlexWaitlistExpiresAt(currentNow);
    return this.store.runTransaction(async (transaction) => {
      const existing = readFlexWaitlist(await transaction.get(path), tenantId, userId);
      const activeExisting = existing && isFlexWaitlistActive(existing, currentNow) ? existing : undefined;
      if (requireAbsent) {
        if (activeExisting) {
          return { status: 'conflict' as const };
        }
      } else if (
        requireExisting ||
        expectedUpdatedAt !== undefined ||
        expectedVersion !== undefined ||
        expectedRevisionToken !== undefined
      ) {
        if (!activeExisting) {
          return { status: 'conflict' as const };
        }
        if (expectedRevisionToken !== undefined && activeExisting.revisionToken !== expectedRevisionToken) {
          return { status: 'conflict' as const };
        }
        if (expectedVersion !== undefined && flexWaitlistVersion(activeExisting) !== expectedVersion) {
          return { status: 'conflict' as const };
        }
        if (expectedUpdatedAt !== undefined && activeExisting.updatedAt !== expectedUpdatedAt) {
          return { status: 'conflict' as const };
        }
      }
      const record: FlexWaitlist = {
        userId,
        tenantId,
        bands: normalizedBands,
        createdAt: activeExisting ? activeExisting.createdAt : nowIso,
        updatedAt: nowIso,
        expiresAt,
        version: activeExisting ? flexWaitlistVersion(activeExisting) + 1 : 1,
        revisionToken: randomUUID(),
        ...(activeExisting?.lastNotifiedJstDate !== undefined && {
          lastNotifiedJstDate: activeExisting.lastNotifiedJstDate,
        }),
      };
      transaction.set(path, record);
      return { status: 'saved' as const, flexWaitlist: record };
    });
  }

  async saveProfileAndFlexWaitlist(
    tenantId: string,
    userId: string,
    profileInput: WaitlistProfileInput,
    bands: readonly FlexWaitlistBand[],
    now?: Date,
    {
      requireAbsent = false,
      requireExisting = false,
      expectedUpdatedAt,
      expectedVersion,
      expectedRevisionToken,
      requireProfileAbsent = false,
      expectedProfileRevisionToken,
      expectedProfileUpdatedAt,
    }: {
      requireAbsent?: boolean;
      requireExisting?: boolean;
      expectedUpdatedAt?: string;
      expectedVersion?: number;
      expectedRevisionToken?: string;
      requireProfileAbsent?: boolean;
      expectedProfileRevisionToken?: string | null;
      expectedProfileUpdatedAt?: string;
    } = {},
  ): Promise<
    | { status: 'saved'; profile: WaitlistProfile; flexWaitlist: FlexWaitlist }
    | { status: 'conflict'; reason: 'flex_waitlist' | 'profile' }
  > {
    if (
      requireAbsent &&
      (requireExisting ||
        expectedUpdatedAt !== undefined ||
        expectedVersion !== undefined ||
        expectedRevisionToken !== undefined)
    ) {
      throw new TypeError('requireAbsent cannot be combined with existing-record CAS conditions');
    }
    const profilePath = documentPath(tenantId, 'waitlistProfiles', userId);
    const flexPath = documentPath(tenantId, 'flexWaitlists', userId);
    const customerName = normalizeCustomerName(profileInput.customerName);
    if (!isCustomerVisitType(profileInput.visitType)) throw new TypeError('Invalid visitType');
    const hasMenuId = profileInput.menuId !== undefined;
    const hasFreeText = profileInput.freeTextMenu !== undefined;
    if (hasMenuId === hasFreeText) {
      throw new TypeError('Exactly one of menuId or freeTextMenu must be provided');
    }
    if (hasMenuId) documentPath(tenantId, 'menus', profileInput.menuId!);
    const freeTextMenu = hasFreeText ? normalizeFreeTextMenu(profileInput.freeTextMenu) : undefined;
    const normalizedBands = normalizeFlexWaitlistBands(bands);
    const currentNow = resolveNow(now, this.now);
    const nowIso = currentNow.toISOString();
    const expiresAt = calculateFlexWaitlistExpiresAt(currentNow);

    return this.store.runTransaction(async (transaction) => {
      const [rawExistingProfile, rawExistingFlex] = await Promise.all([
        transaction.get(profilePath),
        transaction.get(flexPath),
      ]);
      const existingProfile = readWaitlistProfile(rawExistingProfile);
      const existing = readFlexWaitlist(rawExistingFlex, tenantId, userId);
      const activeExisting = existing && isFlexWaitlistActive(existing, currentNow) ? existing : undefined;
      if (requireAbsent) {
        if (activeExisting) {
          return { status: 'conflict' as const, reason: 'flex_waitlist' as const };
        }
      } else if (
        requireExisting ||
        expectedUpdatedAt !== undefined ||
        expectedVersion !== undefined ||
        expectedRevisionToken !== undefined
      ) {
        if (!activeExisting) {
          return { status: 'conflict' as const, reason: 'flex_waitlist' as const };
        }
        if (expectedRevisionToken !== undefined && activeExisting.revisionToken !== expectedRevisionToken) {
          return { status: 'conflict' as const, reason: 'flex_waitlist' as const };
        }
        if (expectedVersion !== undefined && flexWaitlistVersion(activeExisting) !== expectedVersion) {
          return { status: 'conflict' as const, reason: 'flex_waitlist' as const };
        }
        if (expectedUpdatedAt !== undefined && activeExisting.updatedAt !== expectedUpdatedAt) {
          return { status: 'conflict' as const, reason: 'flex_waitlist' as const };
        }
      }
      if (requireProfileAbsent || expectedProfileRevisionToken === null) {
        if (existingProfile !== undefined) {
          return { status: 'conflict' as const, reason: 'profile' as const };
        }
      } else if (expectedProfileRevisionToken !== undefined || expectedProfileUpdatedAt !== undefined) {
        if (!existingProfile) {
          return { status: 'conflict' as const, reason: 'profile' as const };
        }
        if (
          expectedProfileRevisionToken !== undefined &&
          existingProfile.revisionToken !== expectedProfileRevisionToken
        ) {
          return { status: 'conflict' as const, reason: 'profile' as const };
        }
        if (
          expectedProfileUpdatedAt !== undefined &&
          existingProfile.updatedAt.toISOString() !== expectedProfileUpdatedAt
        ) {
          return { status: 'conflict' as const, reason: 'profile' as const };
        }
      }
      const profile: WaitlistProfile = {
        customerName,
        visitType: profileInput.visitType,
        ...(hasMenuId ? { menuId: profileInput.menuId } : { freeTextMenu }),
        updatedAt: currentNow,
        revisionToken: randomUUID(),
      };
      const flexWaitlist: FlexWaitlist = {
        userId,
        tenantId,
        bands: normalizedBands,
        createdAt: activeExisting ? activeExisting.createdAt : nowIso,
        updatedAt: nowIso,
        expiresAt,
        version: activeExisting ? flexWaitlistVersion(activeExisting) + 1 : 1,
        revisionToken: randomUUID(),
        ...(activeExisting?.lastNotifiedJstDate !== undefined && {
          lastNotifiedJstDate: activeExisting.lastNotifiedJstDate,
        }),
      };
      transaction.set(profilePath, profile);
      transaction.set(flexPath, flexWaitlist);
      return { status: 'saved' as const, profile, flexWaitlist };
    });
  }

  async getFlexWaitlist(tenantId: string, userId: string, now?: Date): Promise<FlexWaitlist | null> {
    const path = documentPath(tenantId, 'flexWaitlists', userId);
    const currentNow = resolveNow(now, this.now);
    const record = readFlexWaitlist(await this.store.get(path), tenantId, userId);
    if (!record || !isFlexWaitlistActive(record, currentNow)) return null;
    return record;
  }

  async extendFlexWaitlist(tenantId: string, userId: string, now?: Date): Promise<FlexWaitlist | null> {
    const path = documentPath(tenantId, 'flexWaitlists', userId);
    const currentNow = resolveNow(now, this.now);
    const updatedAt = currentNow.toISOString();
    const expiresAt = calculateFlexWaitlistExpiresAt(currentNow);
    return this.store.runTransaction(async (transaction) => {
      const existing = readFlexWaitlist(await transaction.get(path), tenantId, userId);
      if (!existing || !isFlexWaitlistActive(existing, currentNow)) return null;
      const nextVersion = flexWaitlistVersion(existing) + 1;
      const revisionToken = randomUUID();
      transaction.update(path, { updatedAt, expiresAt, version: nextVersion, revisionToken });
      return { ...existing, updatedAt, expiresAt, version: nextVersion, revisionToken };
    });
  }

  async deleteFlexWaitlist(tenantId: string, userId: string): Promise<boolean> {
    const path = documentPath(tenantId, 'flexWaitlists', userId);
    return this.store.runTransaction(async (transaction) => {
      const existing = await transaction.get(path);
      if (existing === undefined) return false;
      transaction.delete(path);
      return true;
    });
  }

  async listActiveFlexWaitlistsByBand(
    tenantId: string,
    band: FlexWaitlistBand,
    now?: Date,
  ): Promise<FlexWaitlist[]> {
    const path = collectionPath(tenantId, 'flexWaitlists');
    if (!isFlexWaitlistBand(band)) {
      throw new TypeError('Invalid flex waitlist band');
    }
    const currentNow = resolveNow(now, this.now);
    const rows = await this.store.query<'flexWaitlists'>(path, 'bands', band, 'array-contains');
    return rows
      .flatMap(({ id, data }) => {
        const record = readFlexWaitlist(data, tenantId, id);
        if (!record || record.tenantId !== tenantId) return [];
        if (!isFlexWaitlistActive(record, currentNow)) return [];
        if (!record.bands.includes(band)) return [];
        return [record];
      })
      .sort(sortFlexWaitlists);
  }

  async markFlexWaitlistNotified(
    tenantId: string,
    userId: string,
    jstDate: string,
    now?: Date,
  ): Promise<FlexWaitlist | null> {
    const path = documentPath(tenantId, 'flexWaitlists', userId);
    if (!isScheduleDate(jstDate)) {
      throw new TypeError('Invalid jstDate');
    }
    const currentNow = resolveNow(now, this.now);
    const updatedAt = currentNow.toISOString();
    return this.store.runTransaction(async (transaction) => {
      const existing = readFlexWaitlist(await transaction.get(path), tenantId, userId);
      if (!existing || !isFlexWaitlistActive(existing, currentNow)) return null;
      if (existing.lastNotifiedJstDate && jstDate <= existing.lastNotifiedJstDate) {
        return existing;
      }
      transaction.update(path, { lastNotifiedJstDate: jstDate, updatedAt });
      return { ...existing, lastNotifiedJstDate: jstDate, updatedAt };
    });
  }

  async hasAnyActiveFlexWaitlist(tenantId: string, now?: Date): Promise<boolean> {
    const path = collectionPath(tenantId, 'flexWaitlists');
    const currentNow = resolveNow(now, this.now);
    const rows = await this.store.listCollection<'flexWaitlists'>(path);
    return rows.some(({ id, data }) => {
      const record = readFlexWaitlist(data, tenantId, id);
      return record !== undefined && record.tenantId === tenantId && isFlexWaitlistActive(record, currentNow);
    });
  }

  async hasFlexDailyNotification(
    tenantId: string,
    userId: string,
    jstDate: string,
  ): Promise<boolean> {
    const path = flexDailyNotificationPath(tenantId, userId, jstDate);
    return readFlexDailyNotification(await this.store.get(path)) !== undefined;
  }

  async claimFlexDailyNotification(
    tenantId: string,
    input: {
      userId: string;
      jstDate: string;
      dispatchId: string;
      slotId: string;
      retryKey: string;
    },
  ): Promise<ClaimFlexDailyNotificationResult> {
    const path = flexDailyNotificationPath(tenantId, input.userId, input.jstDate);
    if (!isScheduleDocumentId(input.dispatchId)) throw new TypeError('Invalid dispatchId');
    if (!isScheduleDocumentId(input.slotId)) throw new TypeError('Invalid slotId');
    if (typeof input.retryKey !== 'string' || !input.retryKey.trim()) {
      throw new TypeError('Invalid retryKey');
    }
    return this.store.runTransaction(async (transaction) => {
      const existing = readFlexDailyNotification(await transaction.get(path));
      if (!existing) {
        transaction.create(path, {
          jstDate: input.jstDate,
          dispatchId: input.dispatchId,
          slotId: input.slotId,
          retryKey: input.retryKey,
          status: 'claimed',
          claimedAt: this.now(),
        });
        return 'claimed';
      }
      if (existing.dispatchId === input.dispatchId && existing.retryKey === input.retryKey) {
        return existing.status === 'sent' ? 'owned_sent' : 'owned_pending';
      }
      return 'already_claimed';
    });
  }

  async confirmFlexDailyNotificationSent(
    tenantId: string,
    input: {
      userId: string;
      jstDate: string;
      dispatchId: string;
      retryKey: string;
      now?: Date;
    },
  ): Promise<void> {
    const dailyPath = flexDailyNotificationPath(tenantId, input.userId, input.jstDate);
    const flexPath = documentPath(tenantId, 'flexWaitlists', input.userId);
    if (!isScheduleDocumentId(input.dispatchId)) throw new TypeError('Invalid dispatchId');
    if (typeof input.retryKey !== 'string' || !input.retryKey.trim()) {
      throw new TypeError('Invalid retryKey');
    }
    const currentNow = resolveNow(input.now, this.now);
    const updatedAt = currentNow.toISOString();
    await this.store.runTransaction(async (transaction) => {
      const [rawDaily, rawFlex] = await Promise.all([
        transaction.get(dailyPath),
        transaction.get(flexPath),
      ]);
      const daily = readFlexDailyNotification(rawDaily);
      if (!daily || daily.dispatchId !== input.dispatchId || daily.retryKey !== input.retryKey) {
        return;
      }
      if (daily.status !== 'sent' || daily.pushAttempted !== true) {
        transaction.update(dailyPath, { status: 'sent', sentAt: currentNow, pushAttempted: true });
      }
      const flex = readFlexWaitlist(rawFlex, tenantId, input.userId);
      if (
        flex
        && isFlexWaitlistActive(flex, currentNow)
        && (!flex.lastNotifiedJstDate || input.jstDate > flex.lastNotifiedJstDate)
      ) {
        transaction.update(flexPath, { lastNotifiedJstDate: input.jstDate, updatedAt });
      }
    });
  }

  async releaseFlexDailyNotificationClaim(
    tenantId: string,
    input: {
      userId: string;
      jstDate: string;
      dispatchId: string;
      retryKey: string;
      allowPushAttempted?: boolean;
      leaseUntil?: Date;
      leaseId?: string;
      now?: Date;
    },
  ): Promise<boolean> {
    const dailyPath = flexDailyNotificationPath(tenantId, input.userId, input.jstDate);
    const dispatchPath = documentPath(tenantId, 'refillDispatches', input.dispatchId);
    if (typeof input.retryKey !== 'string' || !input.retryKey.trim()) {
      throw new TypeError('Invalid retryKey');
    }
    const requireLeaseFence = input.leaseUntil !== undefined || input.leaseId !== undefined;
    const currentNow = resolveNow(input.now, this.now);
    return this.store.runTransaction(async (transaction) => {
      const [rawDaily, rawDispatch] = await Promise.all([
        transaction.get(dailyPath),
        requireLeaseFence ? transaction.get(dispatchPath) : Promise.resolve(undefined),
      ]);
      if (requireLeaseFence) {
        const dispatch = this.readRefillDispatch(rawDispatch);
        const normalLease = Boolean(
          dispatch
          && !dispatch.dispatchedAt
          && (
            input.leaseId !== undefined
              ? dispatch.leaseId === input.leaseId
              : (input.leaseUntil === undefined
                || (dispatch.leaseUntil.getTime() === input.leaseUntil.getTime() && input.leaseUntil > currentNow))
          ),
        );
        const supersededLast = Boolean(
          dispatch
          && !normalLease
          && this.isSupersededLastPushAttempt(dispatch, input.userId, input.leaseId)
          && !dispatch.notifiedUserIds.includes(input.userId),
        );
        if (!normalLease && !supersededLast) {
          return false;
        }
      }
      const daily = readFlexDailyNotification(rawDaily);
      if (
        !daily
        || daily.status !== 'claimed'
        || daily.dispatchId !== input.dispatchId
        || daily.retryKey !== input.retryKey
        || (daily.pushAttempted === true && input.allowPushAttempted !== true)
      ) {
        return false;
      }
      transaction.delete(dailyPath);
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
    if (input.source !== undefined && input.source !== 'date' && input.source !== 'flex') {
      throw new TypeError('Invalid application source');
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
        ...(input.source !== undefined && { source: input.source }),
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
      transaction.update(
        slotPath,
        {
          applicationSequence: queueOrder,
          ...(promotedToReview && { reviewingApplicationId: input.applicationId }),
        },
        ['nextBatchPendingTriggerId', 'nextBatchTargetNumber', 'nextBatchLeaseUntil'],
      );
      const statsMonth = jstYearMonth(slot.startAt ?? now);
      transaction.increment(documentPath(tenantId, 'monthlyStats', statsMonth), 'applications', 1, now);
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
      await this.assertE2eExecutionScopeInTransaction(transaction, tenantId);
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

      const menuPromise = target.menuId !== undefined && isScheduleDocumentId(target.menuId)
        ? transaction.get(documentPath(tenantId, 'menus', target.menuId))
        : Promise.resolve(undefined);

      const [slotRows, userWaitlists, rawMenu] = await Promise.all([
        transaction.query<'applications'>(appsPath, 'slotId', slotId),
        transaction.query<'waitlists'>(waitlistsPath, 'userId', target.userId),
        menuPromise,
      ]);
      const now = this.now();
      const updatedTarget: StoredApplication = { ...target, id: applicationId, status: 'approved', decidedAt: now };
      const {
        reviewingApplicationId: _cleared,
        nextBatchPendingTriggerId: _clearedPending,
        nextBatchTargetNumber: _clearedTarget,
        nextBatchLeaseUntil: _clearedLease,
        ...slotRest
      } = slot;
      const updatedSlot: Slot = { ...slotRest, status: 'reserved', approvedApplicationId: applicationId };

      const menu = rawMenu as Menu | undefined;
      const recoveryStartAt = slot.startAt ?? now;
      const recoveryDurationMinutes = effectiveSlotDuration(slot) ?? DEFAULT_SLOT_DURATION_MINUTES;
      let menuLabel: string;
      let amountYen: number | null = null;
      let amountSource: RecoveryAmountSource = null;
      if (target.menuId !== undefined) {
        menuLabel = menu?.name?.trim() || target.menuName?.trim() || target.menuId;
        if (isAmountYen(menu?.priceYen)) {
          amountYen = menu.priceYen;
          amountSource = 'menu';
        }
      } else {
        menuLabel = target.freeTextMenu?.trim() || target.menuName?.trim() || '自由記入メニュー';
      }
      const recovery: Recovery = {
        slotId,
        startAt: recoveryStartAt,
        month: jstYearMonth(recoveryStartAt),
        durationMinutes: recoveryDurationMinutes,
        ...(target.menuId !== undefined && { menuId: target.menuId }),
        menuLabel,
        visitType: target.visitType,
        amountYen,
        amountSource,
        approvedAt: now,
        updatedAt: now,
      };

      transaction.update(appPath, { status: 'approved', decidedAt: now });
      transaction.update(
        slotPath,
        { status: 'reserved', approvedApplicationId: applicationId },
        ['reviewingApplicationId', 'nextBatchPendingTriggerId', 'nextBatchTargetNumber', 'nextBatchLeaseUntil'],
      );
      transaction.create(documentPath(tenantId, 'recoveries', slotId), recovery);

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

      if (isScheduleDocumentId(target.userId)) {
        transaction.delete(documentPath(tenantId, 'flexWaitlists', target.userId));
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
      await this.assertE2eExecutionScopeInTransaction(transaction, tenantId);
      const slot = readSlot(await transaction.get(slotPath));
      const target = readApplication(await transaction.get(appPath));
      if (!slot || !target || target.slotId !== slotId) return { status: 'not_found' };
      if (slot.status !== 'open') return { status: 'slot_closed' };
      const now = this.now();
      if (target.status !== 'reviewing') {
        const hasPending = slot.status === 'open' && slot.nextBatchPendingTriggerId === applicationId;
        const leaseActive = slot.nextBatchLeaseUntil !== undefined && slot.nextBatchLeaseUntil > now;
        if (hasPending && !leaseActive) {
          transaction.update(slotPath, { nextBatchLeaseUntil: new Date(now.getTime() + 25_000) });
          return {
            status: 'already_decided',
            currentStatus: target.status,
            nextBatchPending: true,
            ...(slot.nextBatchTargetNumber !== undefined && {
              nextBatchTargetNumber: slot.nextBatchTargetNumber,
            }),
          };
        }
        if (hasPending && leaseActive) {
          return {
            status: 'already_decided',
            currentStatus: target.status,
            nextBatchBusy: true,
          };
        }
        return {
          status: 'already_decided',
          currentStatus: target.status,
        };
      }
      if (outcome === 'timed_out' && target.reviewDeadlineAt && now < target.reviewDeadlineAt) {
        return { status: 'not_due', reviewDeadlineAt: target.reviewDeadlineAt };
      }

      const [slotRows, slotDispatches] = await Promise.all([
        transaction.query<'applications'>(appsPath, 'slotId', slotId),
        transaction.query<'refillDispatches'>(collectionPath(tenantId, 'refillDispatches'), 'slotId', slotId),
      ]);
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

      let currentMaxBatch = slot.refillBatchSequence ?? 0;
      for (const row of slotDispatches) {
        const record = this.readRefillDispatch(row.data);
        if (record) currentMaxBatch = Math.max(currentMaxBatch, record.batchNumber ?? 1);
      }
      const nextBatchTargetNumber = currentMaxBatch + 1;

      transaction.update(
        slotPath,
        {
          nextBatchPendingTriggerId: applicationId,
          nextBatchTargetNumber,
          nextBatchLeaseUntil: new Date(now.getTime() + 25_000),
        },
        ['reviewingApplicationId'],
      );
      return {
        status: outcome,
        application: updatedTarget,
        exhausted: true,
        nextBatchTargetNumber,
      };
    });
  }

  async clearSlotNextBatchPending(
    tenantId: string,
    slotId: string,
    triggerApplicationId: string,
  ): Promise<void> {
    const slotPath = documentPath(tenantId, 'slots', slotId);
    if (!isScheduleDocumentId(triggerApplicationId)) {
      throw new TypeError('Invalid triggerApplicationId');
    }
    await this.store.runTransaction(async (transaction) => {
      const slot = readSlot(await transaction.get(slotPath));
      if (!slot || slot.nextBatchPendingTriggerId !== triggerApplicationId) return;
      transaction.update(
        slotPath,
        {},
        ['nextBatchPendingTriggerId', 'nextBatchTargetNumber', 'nextBatchLeaseUntil'],
      );
    });
  }

  async releaseSlotNextBatchLease(
    tenantId: string,
    slotId: string,
    triggerApplicationId: string,
  ): Promise<void> {
    const slotPath = documentPath(tenantId, 'slots', slotId);
    if (!isScheduleDocumentId(triggerApplicationId)) {
      throw new TypeError('Invalid triggerApplicationId');
    }
    await this.store.runTransaction(async (transaction) => {
      const slot = readSlot(await transaction.get(slotPath));
      if (!slot || slot.nextBatchPendingTriggerId !== triggerApplicationId) return;
      transaction.update(slotPath, { nextBatchLeaseUntil: this.now() });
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
      await this.assertE2eExecutionScopeInTransaction(transaction, tenantId);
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
      const {
        reviewingApplicationId: _cleared,
        nextBatchPendingTriggerId: _clearedPending,
        nextBatchTargetNumber: _clearedTarget,
        nextBatchLeaseUntil: _clearedLease,
        ...slotRest
      } = slot;
      const updatedSlot: Slot = { ...slotRest, status: 'closed', closedReason: reason, closedAt: now };
      transaction.update(
        slotPath,
        { status: 'closed', closedReason: reason, closedAt: now },
        ['reviewingApplicationId', 'nextBatchPendingTriggerId', 'nextBatchTargetNumber', 'nextBatchLeaseUntil'],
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

  async getSlot(tenantId: string, slotId: string): Promise<Slot | undefined> {
    return readSlot(await this.store.get(documentPath(tenantId, 'slots', slotId)));
  }

  async getWaitlist(tenantId: string, waitlistId: string): Promise<Waitlist | undefined> {
    return readWaitlist(await this.store.get(documentPath(tenantId, 'waitlists', waitlistId)));
  }

  async getRecovery(tenantId: string, slotId: string): Promise<Recovery | undefined> {
    return readRecovery(await this.store.get(documentPath(tenantId, 'recoveries', slotId)));
  }

  async listRecoveries(tenantId: string, month: string): Promise<Recovery[]> {
    assertTenantId(tenantId);
    if (!isYearMonth(month)) throw new TypeError('Invalid month');
    const rows = await this.store.query<'recoveries'>(collectionPath(tenantId, 'recoveries'), 'month', month);
    return rows
      .flatMap(({ data }) => {
        const record = readRecovery(data);
        return record ? [record] : [];
      })
      .sort(sortRecoveries);
  }

  async updateRecoveryAmount(
    tenantId: string,
    slotId: string,
    amountYen: number | null,
  ): Promise<UpdateRecoveryAmountResult> {
    const path = documentPath(tenantId, 'recoveries', slotId);
    if (amountYen !== null && !isAmountYen(amountYen)) {
      throw new TypeError('amountYen must be null or an integer between 0 and 1000000');
    }
    return this.store.runTransaction(async (transaction) => {
      const existing = readRecovery(await transaction.get(path));
      if (!existing) return { status: 'not_found' };
      const now = this.now();
      const amountSource: RecoveryAmountSource = amountYen === null ? null : 'manual';
      transaction.update(path, { amountYen, amountSource, updatedAt: now });
      return {
        status: 'updated',
        recovery: {
          ...existing,
          amountYen,
          amountSource,
          updatedAt: now,
        },
      };
    });
  }

  async getMonthlyStats(tenantId: string, month: string): Promise<MonthlyStats> {
    assertTenantId(tenantId);
    if (!isYearMonth(month)) throw new TypeError('Invalid month');
    const stats = readMonthlyStats(await this.store.get(documentPath(tenantId, 'monthlyStats', month)));
    return stats ?? { slotsPosted: 0, applications: 0, waitlistAdded: 0 };
  }

  async getMonthlyReport(tenantId: string, month: string): Promise<MonthlyReport> {
    assertTenantId(tenantId);
    if (!isYearMonth(month)) throw new TypeError('Invalid month');
    const [stats, recoveries] = await Promise.all([
      this.getMonthlyStats(tenantId, month),
      this.listRecoveries(tenantId, month),
    ]);
    const filled = recoveries.length;
    const fillRate = stats.slotsPosted === 0 ? null : filled / stats.slotsPosted;
    let amountTotalYen = 0;
    let unpricedCount = 0;
    let newCount = 0;
    let returningCount = 0;
    for (const recovery of recoveries) {
      if (typeof recovery.amountYen === 'number') {
        amountTotalYen += recovery.amountYen;
      } else {
        unpricedCount++;
      }
      if (recovery.visitType === 'new') newCount++;
      else if (recovery.visitType === 'returning') returningCount++;
    }
    return {
      month,
      slotsPosted: stats.slotsPosted,
      applications: stats.applications,
      filled,
      fillRate,
      amountTotalYen,
      unpricedCount,
      newCount,
      returningCount,
      waitlistAdded: stats.waitlistAdded,
    };
  }

  async listMonthlyReports(tenantId: string, fromMonth: string, toMonth: string): Promise<MonthlyReport[]> {
    assertTenantId(tenantId);
    if (!isYearMonth(fromMonth) || !isYearMonth(toMonth)) {
      throw new TypeError('Invalid month');
    }
    if (fromMonth > toMonth) {
      throw new RangeError('fromMonth must be less than or equal to toMonth');
    }
    const months: string[] = [];
    let current = fromMonth;
    while (current <= toMonth) {
      months.push(current);
      if (months.length > MAX_MONTHLY_REPORT_RANGE_MONTHS) {
        throw new RangeError(`Month range exceeds maximum of ${MAX_MONTHLY_REPORT_RANGE_MONTHS} months`);
      }
      if (current === toMonth) break;
      current = shiftYearMonth(current, 1);
    }
    return Promise.all(months.map((month) => this.getMonthlyReport(tenantId, month)));
  }

  async getReportSettings(tenantId: string): Promise<ReportSettings> {
    const path = documentPath(tenantId, 'settings', 'report');
    const settings = readReportSettings(await this.store.get(path));
    return settings ?? { monthlyPushEnabled: true };
  }

  async setReportSettings(tenantId: string, settings: ReportSettingsInput): Promise<ReportSettings> {
    const path = documentPath(tenantId, 'settings', 'report');
    if (typeof settings?.monthlyPushEnabled !== 'boolean') {
      throw new TypeError('monthlyPushEnabled must be a boolean');
    }
    const updated: ReportSettings = {
      monthlyPushEnabled: settings.monthlyPushEnabled,
      updatedAt: this.now(),
    };
    await this.store.runTransaction(async (transaction) => {
      transaction.set(path, updated);
    });
    return updated;
  }

  async listTenantIds(): Promise<string[]> {
    return this.store.listTenantIds();
  }

  private async assertE2eExecutionScopeInTransaction(
    transaction: Transaction,
    tenantId: string,
  ): Promise<void> {
    const scope = getE2eExecutionScope();
    if (!scope || scope.tenantId !== tenantId) return;

    if (scope.expectedResetEpoch !== undefined) {
      const e2eRaw = await transaction.get(documentPath(tenantId, 'settings', 'e2e'));
      const currentEpoch =
        e2eRaw && typeof e2eRaw === 'object' && isScheduleDocumentId((e2eRaw as Partial<E2eTenantSettings>).resetEpoch)
          ? (e2eRaw as E2eTenantSettings).resetEpoch
          : null;
      if (currentEpoch !== scope.expectedResetEpoch) {
        throw new StaleE2eEpochError();
      }
    }

    if (scope.requireMonthlyPushEnabled === true) {
      const reportSettings = readReportSettings(
        await transaction.get(documentPath(tenantId, 'settings', 'report')),
      );
      if (reportSettings?.monthlyPushEnabled === false) {
        throw new StaleE2eEpochError();
      }
    }
  }

  async recordE2ePushLog(
    tenantId: string,
    entry: E2ePushLog,
  ): Promise<'sent' | 'already_accepted'> {
    assertTenantId(tenantId);
    if (typeof entry.toUserId !== 'string' || entry.toUserId.length === 0) {
      throw new TypeError('Invalid toUserId');
    }
    if (!Array.isArray(entry.messages) || entry.messages.length < 1 || entry.messages.length > 5) {
      throw new TypeError('Invalid push log messages');
    }
    if (!(entry.createdAt instanceof Date) || !Number.isFinite(entry.createdAt.getTime())) {
      throw new TypeError('Invalid createdAt');
    }
    if (entry.source !== 'public' && entry.source !== 'worker') {
      throw new TypeError('Invalid source');
    }

    const retryKey = typeof entry.retryKey === 'string' && entry.retryKey.length > 0
      ? entry.retryKey
      : undefined;
    const docId = retryKey !== undefined
      ? `retry-${createHash('sha256').update(retryKey).digest('hex')}`
      : `push-${randomUUID()}`;
    const path = documentPath(tenantId, 'e2ePushLogs', docId);
    const record: E2ePushLog = {
      toUserId: entry.toUserId,
      messages: structuredClone(entry.messages),
      ...(retryKey !== undefined && { retryKey }),
      createdAt: new Date(entry.createdAt.getTime()),
      source: entry.source,
    };

    return this.store.runTransaction(async (transaction) => {
      await this.assertE2eExecutionScopeInTransaction(transaction, tenantId);
      if (retryKey !== undefined) {
        const existing = await transaction.get(path);
        if (existing !== undefined) {
          return 'already_accepted';
        }
      }
      transaction.create(path, record);
      return 'sent';
    });
  }

  async listE2ePushLogs(
    tenantId: string,
    filter: E2ePushLogFilter = {},
  ): Promise<StoredE2ePushLog[]> {
    assertTenantId(tenantId);
    const rows = await this.store.listCollection<'e2ePushLogs'>(
      collectionPath(tenantId, 'e2ePushLogs'),
    );
    const logs: StoredE2ePushLog[] = [];
    for (const { id, data } of rows) {
      if (!data || typeof data !== 'object') continue;
      const raw = data as Partial<Omit<E2ePushLog, 'createdAt'>> & { createdAt?: Date | Timestamp };
      if (typeof raw.toUserId !== 'string' || !Array.isArray(raw.messages) || !raw.createdAt) continue;
      const createdAt = asDate(raw.createdAt);
      if (!(createdAt instanceof Date) || !Number.isFinite(createdAt.getTime())) continue;
      if (filter.toUserId !== undefined && raw.toUserId !== filter.toUserId) continue;
      if (filter.since !== undefined && createdAt.getTime() < filter.since.getTime()) continue;
      const source = raw.source === 'worker' ? 'worker' : 'public';
      logs.push({
        id,
        toUserId: raw.toUserId,
        messages: structuredClone(raw.messages as Record<string, unknown>[]),
        ...(typeof raw.retryKey === 'string' && raw.retryKey.length > 0 ? { retryKey: raw.retryKey } : {}),
        createdAt,
        source,
      });
    }
    logs.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id));
    return logs;
  }

  async getE2eResetEpoch(tenantId: string): Promise<string | undefined> {
    const path = documentPath(tenantId, 'settings', 'e2e');
    const raw = await this.store.get(path);
    if (!raw || typeof raw !== 'object') return undefined;
    const epoch = (raw as Partial<E2eTenantSettings>).resetEpoch;
    return isScheduleDocumentId(epoch) ? epoch : undefined;
  }

  async resetTenantForE2e(tenantId: string): Promise<E2eTenantResetSummary> {
    assertTenantId(tenantId);
    const now = this.now();
    const reportSettings: ReportSettings = {
      monthlyPushEnabled: false,
      updatedAt: now,
    };
    const resetEpoch = `e2e-${randomUUID()}`;
    const reportSettingsPath = documentPath(tenantId, 'settings', 'report');
    const e2eSettingsPath = documentPath(tenantId, 'settings', 'e2e');

    // Step 1: Atomically disable monthly report push and rotate resetEpoch FIRST so
    // `settings/report` is NEVER absent (which would default monthlyPushEnabled to true)
    // and stale worker tasks from the previous epoch are immediately fenced.
    await this.store.runTransaction(async (transaction) => {
      transaction.set(reportSettingsPath, reportSettings);
      transaction.set(e2eSettingsPath, {
        resetEpoch,
        updatedAt: now,
      });
    });

    const deletedCollections = {} as Record<E2eTenantSubcollection, number>;
    let totalDeleted = 0;

    // Step 2: Delete all non-settings, non-push-log subcollections.
    for (const subcollection of E2E_TENANT_SUBCOLLECTIONS) {
      if (subcollection === 'settings' || subcollection === 'e2ePushLogs') continue;
      const deleted = await this.store.deleteCollection(collectionPath(tenantId, subcollection));
      deletedCollections[subcollection] = deleted;
      totalDeleted += deleted;
    }

    // Step 3: Delete stray settings/* docs while preserving settings/report and settings/e2e.
    const protectedSettingsIds = new Set(['report', 'e2e']);
    const deletedSettings = await this.store.deleteCollection(
      collectionPath(tenantId, 'settings'),
      { excludeIds: protectedSettingsIds },
    );
    deletedCollections.settings = deletedSettings;
    totalDeleted += deletedSettings;

    // Step 4: Delete e2ePushLogs LAST after monthlyPushEnabled=false and epoch rotation are settled.
    const deletedPushLogs = await this.store.deleteCollection(
      collectionPath(tenantId, 'e2ePushLogs'),
    );
    deletedCollections.e2ePushLogs = deletedPushLogs;
    totalDeleted += deletedPushLogs;

    return {
      deletedCollections,
      totalDeleted,
      reportSettings,
      resetEpoch,
    };
  }

  async backdateApplicationReviewDeadlineForE2e(
    tenantId: string,
    slotId: string,
    applicationId: string,
    reviewDeadlineAt: Date,
  ): Promise<boolean> {
    const appPath = documentPath(tenantId, 'applications', applicationId);
    documentPath(tenantId, 'slots', slotId);
    if (!(reviewDeadlineAt instanceof Date) || !Number.isFinite(reviewDeadlineAt.getTime())) {
      throw new TypeError('Invalid reviewDeadlineAt');
    }
    return this.store.runTransaction(async (transaction) => {
      const app = readApplication(await transaction.get(appPath));
      if (!app || app.slotId !== slotId) return false;
      if (app.status !== 'reviewing') return false;
      if (app.reviewDeadlineAt && app.reviewDeadlineAt.getTime() <= reviewDeadlineAt.getTime()) {
        return true;
      }
      transaction.update(appPath, { reviewDeadlineAt: new Date(reviewDeadlineAt.getTime()) });
      return true;
    });
  }

  async backdateRefillDispatchEscalationForE2e(
    tenantId: string,
    dispatchId: string,
    pastDate: Date,
  ): Promise<'updated' | 'busy' | 'not_found'> {
    const dispatchPath = documentPath(tenantId, 'refillDispatches', dispatchId);
    if (!(pastDate instanceof Date) || !Number.isFinite(pastDate.getTime())) {
      throw new TypeError('Invalid pastDate');
    }
    const pastMs = pastDate.getTime();
    return this.store.runTransaction(async (transaction) => {
      await this.assertE2eExecutionScopeInTransaction(transaction, tenantId);
      const dispatch = this.readRefillDispatch(await transaction.get(dispatchPath));
      if (!dispatch) return 'not_found';
      const currentNow = this.now();
      if (
        (dispatch.dispatchedAt === undefined || dispatch.escalationPending === true) &&
        dispatch.leaseUntil.getTime() > currentNow.getTime()
      ) {
        return 'busy';
      }
      const updatedRecipients = dispatch.recipients.map((recipient) => (
        typeof recipient.pushAttemptedAtMs === 'number' && Number.isFinite(recipient.pushAttemptedAtMs)
          ? { ...recipient, pushAttemptedAtMs: Math.min(recipient.pushAttemptedAtMs, pastMs) }
          : recipient
      ));
      const patch: Partial<RefillDispatch> = {
        leaseUntil: new Date(pastMs),
        escalationScheduleAt: new Date(pastMs),
        escalationScheduleAtMs: pastMs,
        recipients: updatedRecipients,
        ...(dispatch.firstNotifiedAt !== undefined && { firstNotifiedAt: new Date(pastMs) }),
        ...(dispatch.dispatchedAt !== undefined && { dispatchedAt: new Date(pastMs) }),
      };
      transaction.update(dispatchPath, patch);
      return 'updated';
    });
  }

  async moveSlotStartAtIntoAutoCloseWindowForE2e(
    tenantId: string,
    slotId: string,
    adjustedStartAt: Date,
    leadMinutes = REFILL_LEAD_MINUTES,
  ): Promise<boolean> {
    const slotPath = documentPath(tenantId, 'slots', slotId);
    if (!(adjustedStartAt instanceof Date) || !Number.isFinite(adjustedStartAt.getTime())) {
      throw new TypeError('Invalid adjustedStartAt');
    }
    if (typeof leadMinutes !== 'number' || !Number.isFinite(leadMinutes) || leadMinutes < 0) {
      throw new TypeError('Invalid leadMinutes');
    }
    return this.store.runTransaction(async (transaction) => {
      const slot = readSlot(await transaction.get(slotPath));
      if (!slot) return false;
      if (slot.status !== 'open' && slot.status !== 'blocked') return false;
      if (slot.startAt !== undefined) {
        const closeAtMs = slot.startAt.getTime() - leadMinutes * 60_000;
        if (this.now().getTime() >= closeAtMs) {
          return true;
        }
      }
      transaction.update(slotPath, { startAt: new Date(adjustedStartAt.getTime()) });
      return true;
    });
  }

  async hasTenantData(tenantId: string): Promise<boolean> {
    assertTenantId(tenantId);
    const rootDoc = await this.store.get(tenantDocumentPath(tenantId));
    if (rootDoc !== undefined) return true;
    const ids = await this.store.listTenantIds();
    return ids.includes(tenantId);
  }

  async getTenantBilling(tenantId: string): Promise<TenantBilling | undefined> {
    return readTenantBilling(await this.store.get(tenantBillingPath(tenantId)), tenantId);
  }

  async upsertTenantBilling(
    tenantId: string,
    input: UpsertTenantBillingInput,
  ): Promise<{ applied: boolean; billing: TenantBilling }> {
    const path = tenantBillingPath(tenantId);
    if (!isBillingStatus(input.status)) {
      throw new TypeError('Invalid billing status');
    }
    if (input.planType !== undefined && !isBillingPlanType(input.planType)) {
      throw new TypeError('Invalid billing planType');
    }
    if (input.checkoutSessionId !== undefined && input.checkoutSessionId !== null && !isStripeCheckoutSessionId(input.checkoutSessionId)) {
      throw new TypeError('Invalid checkoutSessionId');
    }

    return this.store.runTransaction(async (transaction) => {
      const existing = readTenantBilling(await transaction.get(path), tenantId);
      const now = this.now();
      const incomingCreated = normalizeStripeEventCreated(input.stripeEventCreated);
      const existingCreated = existing?.lastStripeEventCreated ?? 0;

      const incomingSubId = normalizeOptionalString(input.stripeSubscriptionId);
      // Never clear or overwrite an existing subscription record when incoming stripeSubscriptionId is null/empty/omitted.
      if (existing?.stripeSubscriptionId && !incomingSubId) {
        return { applied: false, billing: existing };
      }
      const isDifferentSubscription =
        existing?.stripeSubscriptionId !== null
        && existing?.stripeSubscriptionId !== undefined
        && incomingSubId !== null
        && incomingSubId !== existing.stripeSubscriptionId;

      if (isDifferentSubscription && input.allowSubscriptionSwitch !== true) {
        return { applied: false, billing: existing };
      }

      if (
        existing
        && !isDifferentSubscription
        && incomingCreated > 0
        && incomingCreated < existingCreated
      ) {
        return { applied: false, billing: existing };
      }

      // A canceled subscription in Stripe is terminal and cannot transition back to active/trialing/past_due.
      if (
        existing
        && !isDifferentSubscription
        && existing.status === 'canceled'
        && input.status !== 'canceled'
      ) {
        return { applied: false, billing: existing };
      }

      const incomingSubCreatedAt = normalizeStripeEventCreated(input.subscriptionCreatedAt);
      const existingSubCreatedAt = normalizeStripeEventCreated(existing?.subscriptionCreatedAt);
      if (
        existing
        && isDifferentSubscription
        && (
          incomingSubCreatedAt <= 0
          || existingSubCreatedAt <= 0
          || incomingSubCreatedAt <= existingSubCreatedAt
        )
      ) {
        return { applied: false, billing: existing };
      }

      const resolvedSubCreatedAt = isDifferentSubscription
        ? incomingSubCreatedAt
        : minPositiveTimestamp(existing?.subscriptionCreatedAt, incomingSubCreatedAt);

      const resolvedCancellation = resolveCancellationState({
        status: input.status,
        inputCancelAtPeriodEnd: input.cancelAtPeriodEnd,
        inputCancelAt: input.cancelAt,
        fallbackCancelAtPeriodEnd: isDifferentSubscription ? false : (existing?.cancelAtPeriodEnd ?? false),
        fallbackCancelAt: isDifferentSubscription ? null : (existing?.cancelAt ?? null),
      });

      const next: TenantBilling = {
        tenantId,
        stripeCustomerId: input.stripeCustomerId !== undefined
          ? normalizeOptionalString(input.stripeCustomerId)
          : (existing?.stripeCustomerId ?? null),
        stripeSubscriptionId: incomingSubId ?? (existing?.stripeSubscriptionId ?? null),
        ...resolveUpsertPlan(input, existing),
        status: input.status,
        trialEnd: input.trialEnd !== undefined
          ? asNullableDate(input.trialEnd)
          : (existing?.trialEnd ?? null),
        currentPeriodEnd: input.currentPeriodEnd !== undefined
          ? asNullableDate(input.currentPeriodEnd)
          : (existing?.currentPeriodEnd ?? null),
        cancelAtPeriodEnd: resolvedCancellation.cancelAtPeriodEnd,
        cancelAt: resolvedCancellation.cancelAt,
        checkoutSessionId: input.checkoutSessionId !== undefined
          ? input.checkoutSessionId
          : (existing?.checkoutSessionId ?? null),
        ...(resolvedSubCreatedAt > 0 && { subscriptionCreatedAt: resolvedSubCreatedAt }),
        lastStripeEventCreated: isDifferentSubscription
          ? incomingCreated
          : Math.max(existingCreated, incomingCreated),
        ...(!isDifferentSubscription && existing?.lastStripeEventId !== undefined
          && { lastStripeEventId: existing.lastStripeEventId }),
        syncRevision: normalizeSyncRevision(existing?.syncRevision) + 1,
        updatedAt: now,
      };

      transaction.set(path, next);
      return { applied: true, billing: next };
    });
  }

  async getBillingSignup(checkoutSessionId: string): Promise<BillingSignup | undefined> {
    return readBillingSignup(await this.store.get(billingSignupPath(checkoutSessionId)));
  }

  async upsertBillingSignup(
    checkoutSessionId: string,
    input: UpsertBillingSignupInput,
  ): Promise<{ applied: boolean; signup: BillingSignup }> {
    const path = billingSignupPath(checkoutSessionId);
    if (!isBillingStatus(input.status)) {
      throw new TypeError('Invalid billing status');
    }
    if (input.planType !== undefined && !isBillingPlanType(input.planType)) {
      throw new TypeError('Invalid billing planType');
    }
    if (input.linkedTenantId !== undefined && input.linkedTenantId !== null && !isTenantId(input.linkedTenantId)) {
      throw new TypeError('Invalid linkedTenantId');
    }

    return this.store.runTransaction(async (transaction) => {
      const existing = readBillingSignup(await transaction.get(path));
      const now = this.now();
      const incomingCreated = normalizeStripeEventCreated(input.stripeEventCreated);
      const existingCreated = existing?.lastStripeEventCreated ?? 0;

      const incomingSubId = normalizeOptionalString(input.stripeSubscriptionId);
      // Never clear or overwrite an existing signup subscription when incoming stripeSubscriptionId is null/empty/omitted.
      if (existing?.stripeSubscriptionId && !incomingSubId) {
        return { applied: false, signup: existing };
      }

      if (
        existing?.linkedTenantId !== null
        && existing?.linkedTenantId !== undefined
        && input.linkedTenantId !== undefined
        && input.linkedTenantId !== null
        && input.linkedTenantId !== existing.linkedTenantId
      ) {
        return { applied: false, signup: existing };
      }

      if (
        existing
        && incomingCreated > 0
        && incomingCreated < existingCreated
      ) {
        return { applied: false, signup: existing };
      }

      if (
        existing
        && existing.status === 'canceled'
        && input.status !== 'canceled'
      ) {
        return { applied: false, signup: existing };
      }

      const resolvedCustomerId = normalizeOptionalString(input.stripeCustomerId) ?? existing?.stripeCustomerId;
      if (!resolvedCustomerId) {
        throw new TypeError('stripeCustomerId is required for billingSignup');
      }

      const resolvedSubCreatedAt = minPositiveTimestamp(
        existing?.subscriptionCreatedAt,
        normalizeStripeEventCreated(input.subscriptionCreatedAt),
      );
      const resolvedCancellation = resolveCancellationState({
        status: input.status,
        inputCancelAtPeriodEnd: input.cancelAtPeriodEnd,
        inputCancelAt: input.cancelAt,
        fallbackCancelAtPeriodEnd: existing?.cancelAtPeriodEnd ?? false,
        fallbackCancelAt: existing?.cancelAt ?? null,
      });
      const next: BillingSignup = {
        checkoutSessionId,
        stripeCustomerId: resolvedCustomerId,
        stripeSubscriptionId: input.stripeSubscriptionId !== undefined
          ? normalizeOptionalString(input.stripeSubscriptionId)
          : (existing?.stripeSubscriptionId ?? null),
        ...resolveUpsertPlan(input, existing),
        status: input.status,
        trialEnd: input.trialEnd !== undefined
          ? asNullableDate(input.trialEnd)
          : (existing?.trialEnd ?? null),
        currentPeriodEnd: input.currentPeriodEnd !== undefined
          ? asNullableDate(input.currentPeriodEnd)
          : (existing?.currentPeriodEnd ?? null),
        cancelAtPeriodEnd: resolvedCancellation.cancelAtPeriodEnd,
        cancelAt: resolvedCancellation.cancelAt,
        storeName: input.storeName !== undefined
          ? normalizeOptionalString(input.storeName)
          : (existing?.storeName ?? null),
        customerEmail: input.customerEmail !== undefined
          ? normalizeOptionalString(input.customerEmail)
          : (existing?.customerEmail ?? null),
        linkedTenantId: existing?.linkedTenantId ?? input.linkedTenantId ?? null,
        ...(resolvedSubCreatedAt > 0 && { subscriptionCreatedAt: resolvedSubCreatedAt }),
        lastStripeEventCreated: Math.max(existingCreated, incomingCreated),
        ...(existing?.lastStripeEventId !== undefined && { lastStripeEventId: existing.lastStripeEventId }),
        syncRevision: normalizeSyncRevision(existing?.syncRevision) + 1,
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
      };

      transaction.set(path, next);
      return { applied: true, signup: next };
    });
  }

  async syncStripeBillingAtomically(
    input: SyncStripeBillingInput,
  ): Promise<SyncStripeBillingResult> {
    if (!isBillingStatus(input.status)) {
      throw new TypeError('Invalid billing status');
    }
    if (input.planType !== undefined && !isBillingPlanType(input.planType)) {
      throw new TypeError('Invalid billing planType');
    }
    if (input.checkoutSessionId !== undefined && input.checkoutSessionId !== null && !isStripeCheckoutSessionId(input.checkoutSessionId)) {
      throw new TypeError('Invalid checkoutSessionId');
    }
    if (input.metadataTenantId !== undefined && input.metadataTenantId !== null && !isTenantId(input.metadataTenantId)) {
      throw new TypeError('Invalid metadataTenantId');
    }
    if (input.fallbackTenantId !== undefined && input.fallbackTenantId !== null && !isTenantId(input.fallbackTenantId)) {
      throw new TypeError('Invalid fallbackTenantId');
    }

    const incomingSubId = normalizeOptionalString(input.stripeSubscriptionId);
    const incomingCustomerId = normalizeOptionalString(input.stripeCustomerId);
    const incomingCreated = normalizeStripeEventCreated(input.stripeEventCreated);
    const isCheckoutSwitch = input.mode === 'checkout_completed';

    return this.store.runTransaction(async (transaction) => {
      // 1. Fencing token verification inside the same transaction as billing mutations.
      if (input.webhookClaim) {
        const claimDoc = readStripeWebhookEvent(
          await transaction.get(stripeWebhookEventPath(input.webhookClaim.eventId)),
        );
        if (
          !claimDoc
          || claimDoc.status !== 'processing'
          || claimDoc.claimToken !== input.webhookClaim.claimToken
        ) {
          return { status: 'stale_claim', applied: false };
        }
      }

      // 2. Read existing billingSignup atomically inside transaction.
      let rawSignup: unknown;
      let existingSignup: BillingSignup | undefined;
      let targetSignupSessionId: string | null = input.checkoutSessionId ?? null;
      if (targetSignupSessionId) {
        rawSignup = await transaction.get(billingSignupPath(targetSignupSessionId));
        existingSignup = readBillingSignup(rawSignup);
      } else if (incomingSubId) {
        const rows = await transaction.query<'billingSignups'>(
          'billingSignups',
          'stripeSubscriptionId',
          incomingSubId,
        );
        for (const row of rows) {
          const parsed = readBillingSignup(row.data);
          if (parsed && parsed.stripeSubscriptionId === incomingSubId) {
            rawSignup = row.data;
            existingSignup = parsed;
            targetSignupSessionId = parsed.checkoutSessionId;
            break;
          }
        }
      }

      // 3. Cross-tenant mismatch defense: never re-bind or write to a different tenant B when already linked to A.
      if (
        existingSignup?.linkedTenantId
        && input.metadataTenantId
        && input.metadataTenantId !== existingSignup.linkedTenantId
      ) {
        return {
          status: 'tenant_mismatch',
          applied: false,
          linkedTenantId: existingSignup.linkedTenantId,
        };
      }

      // 4. Resolve effectiveTenantId from transactional signup state first (closes link-vs-webhook race).
      const effectiveTenantId =
        existingSignup?.linkedTenantId
        ?? input.metadataTenantId
        ?? input.fallbackTenantId
        ?? null;

      const signupTerminalCanceled = Boolean(
        existingSignup
        && existingSignup.status === 'canceled'
        && input.status !== 'canceled',
      );

      // Distinguish unresolved tenant when neither billingSignups nor tenant is known on subscription_sync.
      if (!isCheckoutSwitch && !existingSignup && !effectiveTenantId) {
        return {
          status: 'tenant_unresolved',
          applied: false,
          subscriptionId: incomingSubId,
        };
      }

      let rawTenant: unknown;
      let existingTenantBilling: TenantBilling | undefined;
      if (effectiveTenantId) {
        rawTenant = await transaction.get(tenantBillingPath(effectiveTenantId));
        existingTenantBilling = readTenantBilling(rawTenant, effectiveTenantId);
      }

      // Defense in depth: NEVER clear or overwrite an existing subscription (on tenant OR unlinked signup)
      // when incoming stripeSubscriptionId is null/missing/empty.
      if ((existingTenantBilling?.stripeSubscriptionId || existingSignup?.stripeSubscriptionId) && !incomingSubId) {
        return {
          status: 'synced',
          applied: false,
          tenantId: effectiveTenantId,
          ...(existingSignup !== undefined && { signup: existingSignup }),
          ...(existingTenantBilling !== undefined && { billing: existingTenantBilling }),
          ...(existingTenantBilling?.stripeSubscriptionId && { skippedTenantReason: 'different_subscription' }),
        };
      }

      const tenantHasDifferentSub = Boolean(
        existingTenantBilling
        && existingTenantBilling.stripeSubscriptionId
        && incomingSubId
        && existingTenantBilling.stripeSubscriptionId !== incomingSubId,
      );
      // Cross-subscription updates can replace tenant billing ONLY when:
      //  - explicit checkout switch (checkout.session.completed), OR
      //  - existing tenant subscription is already terminal canceled (e.g. new Sub B payment_failed arrives before B checkout).
      // In ALL cases, subscriptionCreatedAt MUST NOT regress to an older subscription.
      const canPromoteDifferentSub = Boolean(
        tenantHasDifferentSub
        && (isCheckoutSwitch || existingTenantBilling?.status === 'canceled'),
      );
      const skipTenantForDifferentSub = tenantHasDifferentSub && !canPromoteDifferentSub;

      // 5. Same-second collision detection & CAS verification on authoritativeSnapshot.
      const isInvoiceSyncMode = input.mode !== 'subscription_event' && input.mode !== 'checkout_completed';
      const currentConflictToken = buildSameSecondConflictToken(existingSignup, existingTenantBilling);
      const conflictTokenMismatch = Boolean(
        input.authoritativeSnapshot === true
        && typeof input.expectedConflictToken === 'string'
        && input.expectedConflictToken.length > 0
        && incomingSubId
        && currentConflictToken !== input.expectedConflictToken,
      );
      if (
        conflictTokenMismatch
        && !(input.authoritativeCanceledConfirmed === true && input.status === 'canceled')
      ) {
        return {
          status: 'same_second_conflict',
          applied: false,
          tenantId: effectiveTenantId,
          subscriptionId: incomingSubId!,
          conflictToken: currentConflictToken,
        };
      }
      // Both records must use the same price evidence even when their event clocks differ.
      // An old deletion can confirm cancellation, but not the price of the current contract.
      const hasNewerSubscriptionState = incomingSubId !== null && incomingCreated > 0
        && [existingTenantBilling, existingSignup].some((record) =>
          record?.stripeSubscriptionId === incomingSubId && record.lastStripeEventCreated > incomingCreated);
      const hasConfirmedPrice = (input.planType === 'monthly' || input.planType === 'yearly')
        && input.planTypeResolved !== false && !conflictTokenMismatch;
      const canBackfillPlan = hasConfirmedPrice && (isCheckoutSwitch || input.liveSubscriptionPlanConfirmed === true);
      const incomingHasExplicitPlan = canBackfillPlan
        || (hasConfirmedPrice && input.mode === 'subscription_event' && !hasNewerSubscriptionState);

      if (
        input.authoritativeSnapshot !== true
        && incomingCreated > 0
        && incomingSubId
        && input.status !== 'canceled'
      ) {
        const omitUnconfirmedInvoicePeriod =
          isInvoiceSyncMode && input.liveSubscriptionPeriodConfirmed !== true;
        const incomingComparePeriodEnd = input.currentPeriodEnd !== undefined
          ? asNullableDate(input.currentPeriodEnd)
          : undefined;
        const baseIncomingCompare = {
          status: input.status,
          ...(input.cancelAtPeriodEnd !== undefined && { cancelAtPeriodEnd: input.cancelAtPeriodEnd }),
          ...(input.cancelAt !== undefined && { cancelAt: input.cancelAt }),
          ...(input.trialEnd !== undefined && { trialEnd: input.trialEnd }),
          ...(input.stripeCustomerId !== undefined && { stripeCustomerId: input.stripeCustomerId }),
        };
        const buildIncomingCompareFor = (
          existing: { currentPeriodEnd: Date | null } | undefined,
        ) => {
          const skipPeriodCompare = Boolean(
            omitUnconfirmedInvoicePeriod
            && existing?.currentPeriodEnd !== null
            && existing?.currentPeriodEnd !== undefined
            && incomingComparePeriodEnd !== undefined
            && incomingComparePeriodEnd !== null
            && incomingComparePeriodEnd.getTime() < existing.currentPeriodEnd.getTime(),
          );
          return {
            ...baseIncomingCompare,
            ...(!skipPeriodCompare && input.currentPeriodEnd !== undefined && { currentPeriodEnd: input.currentPeriodEnd }),
            ...(incomingHasExplicitPlan && { planType: input.planType }),
          };
        };
        const signupSameSecondConflict = Boolean(
          existingSignup
          && existingSignup.stripeSubscriptionId === incomingSubId
          && existingSignup.status !== 'canceled'
          && existingSignup.lastStripeEventCreated === incomingCreated
          && hasSameSecondFieldDiff(existingSignup, buildIncomingCompareFor(existingSignup)),
        );
        const tenantSameSecondConflict = Boolean(
          existingTenantBilling
          && !tenantHasDifferentSub
          && existingTenantBilling.stripeSubscriptionId === incomingSubId
          && existingTenantBilling.status !== 'canceled'
          && existingTenantBilling.lastStripeEventCreated === incomingCreated
          && hasSameSecondFieldDiff(existingTenantBilling, buildIncomingCompareFor(existingTenantBilling)),
        );
        if (signupSameSecondConflict || tenantSameSecondConflict) {
          return {
            status: 'same_second_conflict',
            applied: false,
            tenantId: effectiveTenantId,
            subscriptionId: incomingSubId,
            conflictToken: currentConflictToken,
          };
        }
      }

      const incomingEventId =
        input.webhookClaim && isStripeEventId(input.webhookClaim.eventId)
          ? input.webhookClaim.eventId
          : undefined;

      const now = this.now();
      let applied = false;
      let nextSignup: BillingSignup | undefined = existingSignup;
      let nextBilling: TenantBilling | undefined = existingTenantBilling;
      let skippedTenantReason:
        | 'different_subscription'
        | 'older_event'
        | 'terminal_canceled'
        | 'unknown_subscription_created_at'
        | undefined;
      // Never fabricate session.created or event.created as subscriptionCreatedAt in ANY mode;
      // ONLY preserve verified subscriptionCreatedAt from Stripe Subscription / billingSignups / same-sub tenant.
      const inputSubCreatedAt = normalizeStripeEventCreated(input.subscriptionCreatedAt);
      const signupSubCreatedAt =
        existingSignup?.stripeSubscriptionId === incomingSubId
          ? normalizeStripeEventCreated(existingSignup.subscriptionCreatedAt)
          : 0;
      const sameTenantSubCreatedAt =
        !tenantHasDifferentSub && existingTenantBilling?.stripeSubscriptionId === incomingSubId
          ? normalizeStripeEventCreated(existingTenantBilling.subscriptionCreatedAt)
          : 0;
      const incomingSubCreatedAt = minPositiveTimestamp(
        minPositiveTimestamp(inputSubCreatedAt, signupSubCreatedAt),
        sameTenantSubCreatedAt,
      );
      // Both writes must agree on a provisional value. Keep retired plans neutral
      // even if an earlier delivery left only one side marked unbilled.
      const priorTenant = tenantHasDifferentSub ? undefined : existingTenantBilling;
      const priorSignup = existingSignup?.stripeSubscriptionId && existingSignup.stripeSubscriptionId !== incomingSubId
        ? undefined
        : existingSignup;
      const confirmedTenant = priorTenant?.planTypeResolved !== false ? priorTenant?.planType : undefined;
      const confirmedSignup = priorSignup?.planTypeResolved !== false ? priorSignup?.planType : undefined;
      const provisionalPlan = priorTenant?.planType === 'unbilled' || priorSignup?.planType === 'unbilled'
        ? 'unbilled'
        : priorTenant?.planType ?? priorSignup?.planType ?? input.planType ?? 'monthly';
      const fallbackPlan = confirmedTenant ?? confirmedSignup ?? provisionalPlan;
      const fallbackPlanResolved = confirmedTenant !== undefined || confirmedSignup !== undefined;

      // Never promote an unknown different subscription over an existing tenant subscription
      // without a verified subscriptionCreatedAt (prevents event.created fabrication during Stripe outages).
      if (
        effectiveTenantId
        && canPromoteDifferentSub
        && !signupTerminalCanceled
        && incomingSubId
        && incomingSubCreatedAt === 0
      ) {
        return {
          status: 'needs_subscription_created_at',
          applied: false,
          tenantId: effectiveTenantId,
          subscriptionId: incomingSubId,
        };
      }

      // A live Stripe Subscription GET confirming terminal canceled for the SAME non-canceled subscription
      // can safely transition to canceled even if the triggering invoice.* event.created is older,
      // because canceled is monotonic/terminal in Stripe (while never rolling back lastStripeEventCreated).
      const isAuthoritativeSameSubCanceledTenant = Boolean(
        input.authoritativeCanceledConfirmed === true
        && input.status === 'canceled'
        && existingTenantBilling
        && !tenantHasDifferentSub
        && incomingSubId
        && existingTenantBilling.stripeSubscriptionId === incomingSubId
        && existingTenantBilling.status !== 'canceled',
      );
      const isAuthoritativeSameSubCanceledSignup = Boolean(
        input.authoritativeCanceledConfirmed === true
        && input.status === 'canceled'
        && existingSignup
        && incomingSubId
        && existingSignup.stripeSubscriptionId === incomingSubId
        && existingSignup.status !== 'canceled',
      );

      // Determine if tenant billing ALREADY has a newer or terminal canceled state for the SAME subscription
      // (prevents split-brain and backfills missing/provisional metadata when payment_failed arrives before checkout.session.completed).
      const sameSubTenantIsAhead = Boolean(
        existingTenantBilling
        && incomingSubId
        && existingTenantBilling.stripeSubscriptionId === incomingSubId
        && !isAuthoritativeSameSubCanceledTenant
        && (
          (incomingCreated > 0 && existingTenantBilling.lastStripeEventCreated > incomingCreated)
          || (existingTenantBilling.status === 'canceled' && input.status !== 'canceled')
          || (
            existingTenantBilling.status === 'canceled'
            && input.mode === 'checkout_completed'
            && (incomingCreated <= existingTenantBilling.lastStripeEventCreated || conflictTokenMismatch)
          )
        ),
      );

      // Compute converged metadata when sameSubTenantIsAhead so BOTH signup and tenant keep newer lifecycle state
      // while backfilling missing/provisional metadata (planType, trialEnd, currentPeriodEnd, subscriptionCreatedAt, checkoutSessionId).
      const convergedAheadPlanType: BillingPlanType | undefined = sameSubTenantIsAhead
        ? (
            existingTenantBilling!.planTypeResolved === false && canBackfillPlan
              ? input.planType!
              : existingTenantBilling!.planType
          )
        : undefined;
      const convergedAheadPlanResolved: boolean = sameSubTenantIsAhead
        ? (existingTenantBilling!.planTypeResolved !== false || canBackfillPlan)
        : true;
      // Only allow delayed checkout.session.completed to backfill missing trialEnd / currentPeriodEnd
      // onto a non-canceled ahead tenant record (e.g. leading minimal invoice.payment_failed);
      // never resurrect cleared null dates on an already-canceled contract or from older subscription_sync events.
      const allowAheadDateBackfill = Boolean(
        sameSubTenantIsAhead
        && input.mode === 'checkout_completed'
        && existingTenantBilling!.status !== 'canceled',
      );
      const convergedAheadTrialEnd: Date | null = sameSubTenantIsAhead
        ? (
            allowAheadDateBackfill
              ? (existingTenantBilling!.trialEnd ?? (input.trialEnd !== undefined ? asNullableDate(input.trialEnd) : null))
              : existingTenantBilling!.trialEnd
          )
        : null;
      const convergedAheadPeriodEnd: Date | null = sameSubTenantIsAhead
        ? (
            allowAheadDateBackfill
              ? (existingTenantBilling!.currentPeriodEnd ?? (input.currentPeriodEnd !== undefined ? asNullableDate(input.currentPeriodEnd) : null))
              : existingTenantBilling!.currentPeriodEnd
          )
        : null;
      const convergedAheadSubCreatedAt: number = sameSubTenantIsAhead
        ? (
            existingTenantBilling!.status === 'canceled'
              ? (
                  normalizeStripeEventCreated(existingTenantBilling!.subscriptionCreatedAt) > 0
                    ? normalizeStripeEventCreated(existingTenantBilling!.subscriptionCreatedAt)
                    : incomingSubCreatedAt
                )
              : minPositiveTimestamp(existingTenantBilling!.subscriptionCreatedAt, incomingSubCreatedAt)
          )
        : 0;

      // A live price can resolve an older or terminal record without replaying
      // any lifecycle fields. Patch the raw document to preserve unrelated data.
      const backfillPlanOnly = <T extends BillingSignup | TenantBilling>(
        path: string, raw: unknown, existing: T,
      ): T | undefined => {
        if (
          !canBackfillPlan
          || !incomingSubId
          || existing.stripeSubscriptionId !== incomingSubId
          || existing.planTypeResolved !== false
        ) {
          return undefined;
        }
        const patch = {
          planType: input.planType!,
          syncRevision: normalizeSyncRevision(existing.syncRevision) + 1,
          updatedAt: now,
          ...(existing.status === 'canceled' && { cancelAtPeriodEnd: false, cancelAt: null }),
        };
        const stored = { ...(raw as T), ...patch };
        const model = { ...existing, ...patch };
        delete stored.planTypeResolved;
        delete model.planTypeResolved;
        transaction.set(path, stored);
        applied = true;
        return model;
      };

      // 6. Write billingSignup inside the same transaction.
      if (targetSignupSessionId) {
        const signupCreated = existingSignup?.lastStripeEventCreated ?? 0;
        const signupStaleEvent =
          Boolean(existingSignup)
          && incomingCreated > 0
          && incomingCreated < signupCreated;
        const signupAlreadyCanceledProtected = Boolean(
          existingSignup
          && incomingSubId
          && existingSignup.stripeSubscriptionId === incomingSubId
          && existingSignup.status === 'canceled'
          && (
            isInvoiceSyncMode
            || input.status !== 'canceled'
            || incomingCreated <= signupCreated
            || conflictTokenMismatch
          ),
        );
        const signupMinimalAuthCanceled =
          (signupStaleEvent || conflictTokenMismatch) && isAuthoritativeSameSubCanceledSignup;
        const signupOlder = signupStaleEvent && !isAuthoritativeSameSubCanceledSignup;

        const planBackfill = existingSignup && (signupAlreadyCanceledProtected ? !isCheckoutSwitch : signupOlder)
          ? backfillPlanOnly(billingSignupPath(targetSignupSessionId), rawSignup, existingSignup)
          : undefined;

        if (planBackfill) {
          nextSignup = planBackfill;
        } else if (signupAlreadyCanceledProtected) {
          const isSameSecondCanceledSubEvent =
            incomingCreated > 0
            && incomingCreated === signupCreated
            && input.mode === 'subscription_event'
            && input.status === 'canceled'
            && !conflictTokenMismatch;
          const isCheckoutBackfillOnCanceled = input.mode === 'checkout_completed';

          let signupUpdatedOnCanceled = false;
          if (isSameSecondCanceledSubEvent) {
            const nextPlanType: BillingPlanType = incomingHasExplicitPlan
              ? input.planType!
              : existingSignup!.planType;
            const nextPlanResolved = incomingHasExplicitPlan || existingSignup!.planTypeResolved !== false;
            const nextTrialEnd = input.trialEnd !== undefined
              ? asNullableDate(input.trialEnd)
              : existingSignup!.trialEnd;
            const nextPeriodEnd = input.currentPeriodEnd !== undefined
              ? asNullableDate(input.currentPeriodEnd)
              : existingSignup!.currentPeriodEnd;
            const existingSignupSubCreatedAt = normalizeStripeEventCreated(existingSignup!.subscriptionCreatedAt);
            const nextSubCreatedAt = existingSignupSubCreatedAt > 0
              ? existingSignupSubCreatedAt
              : incomingSubCreatedAt;
            const fieldsChanged =
              nextPlanType !== existingSignup!.planType
              || (!nextPlanResolved) !== (existingSignup!.planTypeResolved === false)
              || dateMsOrNull(nextTrialEnd) !== dateMsOrNull(existingSignup!.trialEnd)
              || dateMsOrNull(nextPeriodEnd) !== dateMsOrNull(existingSignup!.currentPeriodEnd)
              || (nextSubCreatedAt > 0 && nextSubCreatedAt !== existingSignupSubCreatedAt);

            if (fieldsChanged) {
              const updatedCanceledSignup: BillingSignup = {
                ...existingSignup!,
                planType: nextPlanType,
                ...(!nextPlanResolved && { planTypeResolved: false }),
                status: 'canceled',
                trialEnd: nextTrialEnd,
                currentPeriodEnd: nextPeriodEnd,
                cancelAtPeriodEnd: false,
                cancelAt: null,
                ...(nextSubCreatedAt > 0 && { subscriptionCreatedAt: nextSubCreatedAt }),
                ...(incomingEventId !== undefined && { lastStripeEventId: incomingEventId }),
                syncRevision: normalizeSyncRevision(existingSignup!.syncRevision) + 1,
                updatedAt: now,
              };
              if (nextPlanResolved) {
                delete updatedCanceledSignup.planTypeResolved;
              }
              transaction.set(
                billingSignupPath(targetSignupSessionId),
                mergeWithExistingRawDoc(rawSignup, updatedCanceledSignup, nextPlanResolved ? ['planTypeResolved'] : []),
              );
              nextSignup = updatedCanceledSignup;
              applied = true;
              signupUpdatedOnCanceled = true;
            }
          } else if (isCheckoutBackfillOnCanceled) {
            const nextPlanType: BillingPlanType =
              existingSignup!.planTypeResolved === false && incomingHasExplicitPlan
                ? input.planType!
                : existingSignup!.planType;
            const nextPlanResolved = existingSignup!.planTypeResolved !== false || incomingHasExplicitPlan;
            const existingSignupSubCreatedAt = normalizeStripeEventCreated(existingSignup!.subscriptionCreatedAt);
            const nextSubCreatedAt = existingSignupSubCreatedAt > 0
              ? existingSignupSubCreatedAt
              : incomingSubCreatedAt;
            const nextLinkedTenantId = existingSignup!.linkedTenantId ?? effectiveTenantId ?? null;
            const backfillChanged =
              nextPlanType !== existingSignup!.planType
              || (!nextPlanResolved) !== (existingSignup!.planTypeResolved === false)
              || (nextSubCreatedAt > 0 && nextSubCreatedAt !== existingSignupSubCreatedAt)
              || nextLinkedTenantId !== existingSignup!.linkedTenantId;

            if (backfillChanged) {
              const backfilledSignup: BillingSignup = {
                ...existingSignup!,
                planType: nextPlanType,
                ...(!nextPlanResolved && { planTypeResolved: false }),
                status: 'canceled',
                cancelAtPeriodEnd: false,
                cancelAt: null,
                linkedTenantId: nextLinkedTenantId,
                ...(nextSubCreatedAt > 0 && { subscriptionCreatedAt: nextSubCreatedAt }),
                syncRevision: normalizeSyncRevision(existingSignup!.syncRevision) + 1,
                updatedAt: now,
              };
              if (nextPlanResolved) {
                delete backfilledSignup.planTypeResolved;
              }
              transaction.set(
                billingSignupPath(targetSignupSessionId),
                mergeWithExistingRawDoc(rawSignup, backfilledSignup, nextPlanResolved ? ['planTypeResolved'] : []),
              );
              nextSignup = backfilledSignup;
              applied = true;
              signupUpdatedOnCanceled = true;
            }
          }

          if (!signupUpdatedOnCanceled && hasDirtyCancelFields(rawSignup)) {
            const cleaned = buildDirtyCancelCleanupDoc(
              rawSignup,
              existingSignup!,
              normalizeSyncRevision(existingSignup!.syncRevision) + 1,
              now,
            );
            transaction.set(billingSignupPath(targetSignupSessionId), cleaned.stored);
            nextSignup = cleaned.model;
            applied = true;
          }
        } else if (!signupOlder && !signupTerminalCanceled) {
          const resolvedCustomerId =
            signupMinimalAuthCanceled
              ? existingSignup!.stripeCustomerId
              : (
                  incomingCustomerId
                  ?? existingSignup?.stripeCustomerId
                  ?? (sameSubTenantIsAhead ? existingTenantBilling?.stripeCustomerId : null)
                  ?? null
                );
          if (resolvedCustomerId) {
            const guardInvoiceSameSubPlan =
              isInvoiceSyncMode
              && input.liveSubscriptionPlanConfirmed !== true;
            const guardInvoiceSameSubPeriod =
              isInvoiceSyncMode
              && input.liveSubscriptionPeriodConfirmed !== true;
            const signupSameSub = Boolean(
              existingSignup
              && incomingSubId
              && existingSignup.stripeSubscriptionId === incomingSubId,
            );
            const guardInvoiceSignupPlan = Boolean(
              guardInvoiceSameSubPlan
              && signupSameSub
              && existingSignup!.planTypeResolved !== false,
            );
            const resolvedSignupSubCreatedAt = sameSubTenantIsAhead
              ? minPositiveTimestamp(existingSignup?.subscriptionCreatedAt, convergedAheadSubCreatedAt)
              : minPositiveTimestamp(existingSignup?.subscriptionCreatedAt, incomingSubCreatedAt);
            const resolvedSignupPlanType: BillingPlanType = sameSubTenantIsAhead
              ? convergedAheadPlanType!
              : signupMinimalAuthCanceled
                ? (
                    existingSignup!.planTypeResolved === false && canBackfillPlan
                      ? input.planType!
                      : existingSignup!.planType
                  )
                : guardInvoiceSignupPlan
                  ? existingSignup!.planType
                  : incomingHasExplicitPlan ? input.planType! : fallbackPlan;
            const resolvedSignupPlanResolved: boolean = sameSubTenantIsAhead
              ? convergedAheadPlanResolved
              : signupMinimalAuthCanceled
                ? (existingSignup!.planTypeResolved !== false || canBackfillPlan)
                : guardInvoiceSignupPlan
                  ? true
                  : incomingHasExplicitPlan || fallbackPlanResolved;
            const resolvedSignupStatus: BillingStatus = sameSubTenantIsAhead
              ? existingTenantBilling!.status
              : input.status;
            const sameSubExistingTenant =
              !tenantHasDifferentSub
              && existingTenantBilling !== undefined
              && incomingSubId !== null
              && existingTenantBilling.stripeSubscriptionId === incomingSubId
                ? existingTenantBilling
                : undefined;
            const resolvedSignupCancellation = sameSubTenantIsAhead
              ? resolveCancellationState({
                  status: resolvedSignupStatus,
                  inputCancelAtPeriodEnd: existingTenantBilling!.cancelAtPeriodEnd,
                  inputCancelAt: existingTenantBilling!.cancelAt,
                  fallbackCancelAtPeriodEnd: false,
                  fallbackCancelAt: null,
                })
              : resolveCancellationState({
                  status: resolvedSignupStatus,
                  inputCancelAtPeriodEnd: input.cancelAtPeriodEnd,
                  inputCancelAt: input.cancelAt,
                  fallbackCancelAtPeriodEnd: existingSignup !== undefined
                    ? existingSignup.cancelAtPeriodEnd
                    : (sameSubExistingTenant?.cancelAtPeriodEnd ?? false),
                  fallbackCancelAt: existingSignup !== undefined
                    ? existingSignup.cancelAt
                    : (sameSubExistingTenant?.cancelAt ?? null),
                });
            const updatedSignup: BillingSignup = {
              checkoutSessionId: targetSignupSessionId,
              stripeCustomerId: resolvedCustomerId,
              stripeSubscriptionId: input.stripeSubscriptionId !== undefined
                ? incomingSubId
                : (existingSignup?.stripeSubscriptionId ?? null),
              planType: resolvedSignupPlanType,
              ...(!resolvedSignupPlanResolved && { planTypeResolved: false }),
              status: resolvedSignupStatus,
              trialEnd: sameSubTenantIsAhead
                ? convergedAheadTrialEnd
                : signupMinimalAuthCanceled
                  ? existingSignup!.trialEnd
                  : (input.trialEnd !== undefined
                    ? asNullableDate(input.trialEnd)
                    : (existingSignup !== undefined
                      ? existingSignup.trialEnd
                      : (sameSubExistingTenant?.trialEnd ?? null))),
              currentPeriodEnd: (() => {
                if (sameSubTenantIsAhead) return convergedAheadPeriodEnd;
                if (signupMinimalAuthCanceled) return existingSignup!.currentPeriodEnd;
                if (input.currentPeriodEnd !== undefined) {
                  const incomingPeriodEnd = asNullableDate(input.currentPeriodEnd);
                  if (
                    guardInvoiceSameSubPeriod
                    && signupSameSub
                    && existingSignup!.currentPeriodEnd !== null
                    && incomingPeriodEnd !== null
                    && incomingPeriodEnd.getTime() < existingSignup!.currentPeriodEnd.getTime()
                  ) {
                    return existingSignup!.currentPeriodEnd;
                  }
                  return incomingPeriodEnd;
                }
                return existingSignup !== undefined
                  ? existingSignup.currentPeriodEnd
                  : (sameSubExistingTenant?.currentPeriodEnd ?? null);
              })(),
              cancelAtPeriodEnd: resolvedSignupCancellation.cancelAtPeriodEnd,
              cancelAt: resolvedSignupCancellation.cancelAt,
              storeName: signupMinimalAuthCanceled
                ? existingSignup!.storeName
                : (input.storeName !== undefined
                  ? normalizeOptionalString(input.storeName)
                  : (existingSignup?.storeName ?? null)),
              customerEmail: signupMinimalAuthCanceled
                ? existingSignup!.customerEmail
                : (input.customerEmail !== undefined
                  ? normalizeOptionalString(input.customerEmail)
                  : (existingSignup?.customerEmail ?? null)),
              linkedTenantId: existingSignup?.linkedTenantId ?? effectiveTenantId ?? null,
              ...(resolvedSignupSubCreatedAt > 0 && { subscriptionCreatedAt: resolvedSignupSubCreatedAt }),
              lastStripeEventCreated: sameSubTenantIsAhead
                ? Math.max(signupCreated, existingTenantBilling!.lastStripeEventCreated, incomingCreated)
                : Math.max(signupCreated, incomingCreated),
              ...(incomingEventId !== undefined
                ? { lastStripeEventId: incomingEventId }
                : (existingSignup?.lastStripeEventId !== undefined
                  ? { lastStripeEventId: existingSignup.lastStripeEventId }
                  : {})),
              syncRevision: normalizeSyncRevision(existingSignup?.syncRevision) + 1,
              createdAt: existingSignup?.createdAt ?? now,
              updatedAt: now,
            };
            transaction.set(
              billingSignupPath(targetSignupSessionId),
              existingSignup !== undefined
                ? mergeWithExistingRawDoc(rawSignup, updatedSignup, resolvedSignupPlanResolved ? ['planTypeResolved'] : [])
                : updatedSignup,
            );
            nextSignup = updatedSignup;
            applied = true;
          }
        }
      }

      // 7. Write tenants/{effectiveTenantId}/billing/current inside the same transaction.
      if (effectiveTenantId) {
        const tenantSameSubAlreadyCanceled = Boolean(
          existingTenantBilling
          && !tenantHasDifferentSub
          && incomingSubId
          && existingTenantBilling.stripeSubscriptionId === incomingSubId
          && existingTenantBilling.status === 'canceled',
        );
        if (signupTerminalCanceled && !tenantSameSubAlreadyCanceled) {
          // A subscription already known to be terminal canceled in billingSignups MUST NEVER
          // be revived or promoted onto tenants/{tenantId}/billing/current by a non-terminal event.
          skippedTenantReason = 'terminal_canceled';
        } else if (skipTenantForDifferentSub) {
          skippedTenantReason = 'different_subscription';
        } else {
          const tenantCreated = existingTenantBilling?.lastStripeEventCreated ?? 0;
          const existingSubCreatedAt = normalizeStripeEventCreated(existingTenantBilling?.subscriptionCreatedAt);
          // NEVER bypass timestamp guard on same subscription even for authoritativeSnapshot,
          // EXCEPT when a live Stripe Subscription GET confirms terminal canceled for the same non-canceled subscription.
          const tenantStaleEvent =
            Boolean(existingTenantBilling)
            && !tenantHasDifferentSub
            && incomingCreated > 0
            && incomingCreated < tenantCreated;
          const tenantAlreadyCanceledProtected = Boolean(
            tenantSameSubAlreadyCanceled
            && (
              isInvoiceSyncMode
              || input.status !== 'canceled'
              || incomingCreated <= tenantCreated
              || conflictTokenMismatch
            ),
          );
          const tenantMinimalAuthCanceled =
            (tenantStaleEvent || conflictTokenMismatch) && isAuthoritativeSameSubCanceledTenant;
          const tenantOlder = tenantStaleEvent && !isAuthoritativeSameSubCanceledTenant;
          // Unified cross-subscription rule (consistent with CLI):
          // NEVER replace a different subscription unless BOTH subscriptionCreatedAt timestamps are known
          // positive values AND incomingSubCreatedAt > existingSubCreatedAt (strictly newer, never same-second).
          const differentSubOlderThanCurrent =
            Boolean(existingTenantBilling)
            && tenantHasDifferentSub
            && (
              incomingSubCreatedAt <= 0
              || existingSubCreatedAt <= 0
              || incomingSubCreatedAt <= existingSubCreatedAt
            );
          const tenantTerminalCanceled =
            Boolean(existingTenantBilling)
            && !tenantHasDifferentSub
            && existingTenantBilling!.status === 'canceled'
            && input.status !== 'canceled';

          const planBackfill = existingTenantBilling && !isCheckoutSwitch && (tenantAlreadyCanceledProtected || tenantOlder)
            ? backfillPlanOnly(tenantBillingPath(effectiveTenantId), rawTenant, existingTenantBilling)
            : undefined;

          if (planBackfill) {
            nextBilling = planBackfill;
          } else if (tenantAlreadyCanceledProtected) {
            const isSameSecondCanceledSubEvent =
              incomingCreated > 0
              && incomingCreated === tenantCreated
              && input.mode === 'subscription_event'
              && input.status === 'canceled'
              && !conflictTokenMismatch;
            const isCheckoutBackfillOnCanceled = input.mode === 'checkout_completed';

            let tenantUpdatedOnCanceled = false;
            if (isSameSecondCanceledSubEvent) {
              const nextPlanType: BillingPlanType = incomingHasExplicitPlan
                ? input.planType!
                : existingTenantBilling!.planType;
              const nextPlanResolved = incomingHasExplicitPlan || existingTenantBilling!.planTypeResolved !== false;
              const nextTrialEnd = input.trialEnd !== undefined
                ? asNullableDate(input.trialEnd)
                : existingTenantBilling!.trialEnd;
              const nextPeriodEnd = input.currentPeriodEnd !== undefined
                ? asNullableDate(input.currentPeriodEnd)
                : existingTenantBilling!.currentPeriodEnd;
              const nextSubCreatedAt = existingSubCreatedAt > 0
                ? existingSubCreatedAt
                : incomingSubCreatedAt;
              const fieldsChanged =
                nextPlanType !== existingTenantBilling!.planType
                || (!nextPlanResolved) !== (existingTenantBilling!.planTypeResolved === false)
                || dateMsOrNull(nextTrialEnd) !== dateMsOrNull(existingTenantBilling!.trialEnd)
                || dateMsOrNull(nextPeriodEnd) !== dateMsOrNull(existingTenantBilling!.currentPeriodEnd)
                || (nextSubCreatedAt > 0 && nextSubCreatedAt !== existingSubCreatedAt);

              if (fieldsChanged) {
                const updatedCanceledBilling: TenantBilling = {
                  ...existingTenantBilling!,
                  planType: nextPlanType,
                  ...(!nextPlanResolved && { planTypeResolved: false }),
                  status: 'canceled',
                  trialEnd: nextTrialEnd,
                  currentPeriodEnd: nextPeriodEnd,
                  cancelAtPeriodEnd: false,
                  cancelAt: null,
                  ...(nextSubCreatedAt > 0 && { subscriptionCreatedAt: nextSubCreatedAt }),
                  ...(incomingEventId !== undefined && { lastStripeEventId: incomingEventId }),
                  syncRevision: normalizeSyncRevision(existingTenantBilling!.syncRevision) + 1,
                  updatedAt: now,
                };
                if (nextPlanResolved) {
                  delete updatedCanceledBilling.planTypeResolved;
                }
                transaction.set(
                  tenantBillingPath(effectiveTenantId),
                  mergeWithExistingRawDoc(rawTenant, updatedCanceledBilling, nextPlanResolved ? ['planTypeResolved'] : []),
                );
                nextBilling = updatedCanceledBilling;
                applied = true;
                tenantUpdatedOnCanceled = true;
              }
            } else if (isCheckoutBackfillOnCanceled) {
              const nextCheckoutId = existingTenantBilling!.checkoutSessionId ?? targetSignupSessionId ?? null;
              const nextCustomerId = existingTenantBilling!.stripeCustomerId ?? incomingCustomerId ?? null;
              const nextPlanType: BillingPlanType =
                existingTenantBilling!.planTypeResolved === false && incomingHasExplicitPlan
                  ? input.planType!
                  : existingTenantBilling!.planType;
              const nextPlanResolved =
                existingTenantBilling!.planTypeResolved !== false || incomingHasExplicitPlan;
              const nextSubCreatedAt = existingSubCreatedAt > 0
                ? existingSubCreatedAt
                : incomingSubCreatedAt;
              const backfillChanged =
                nextCheckoutId !== existingTenantBilling!.checkoutSessionId
                || nextCustomerId !== existingTenantBilling!.stripeCustomerId
                || nextPlanType !== existingTenantBilling!.planType
                || (!nextPlanResolved) !== (existingTenantBilling!.planTypeResolved === false)
                || (nextSubCreatedAt > 0 && nextSubCreatedAt !== existingSubCreatedAt);

              if (backfillChanged) {
                const backfilledBilling: TenantBilling = {
                  ...existingTenantBilling!,
                  stripeCustomerId: nextCustomerId,
                  planType: nextPlanType,
                  ...(!nextPlanResolved && { planTypeResolved: false }),
                  status: 'canceled',
                  cancelAtPeriodEnd: false,
                  cancelAt: null,
                  checkoutSessionId: nextCheckoutId,
                  ...(nextSubCreatedAt > 0 && { subscriptionCreatedAt: nextSubCreatedAt }),
                  syncRevision: normalizeSyncRevision(existingTenantBilling!.syncRevision) + 1,
                  updatedAt: now,
                };
                if (nextPlanResolved) {
                  delete backfilledBilling.planTypeResolved;
                }
                transaction.set(
                  tenantBillingPath(effectiveTenantId),
                  mergeWithExistingRawDoc(rawTenant, backfilledBilling, nextPlanResolved ? ['planTypeResolved'] : []),
                );
                nextBilling = backfilledBilling;
                applied = true;
                tenantUpdatedOnCanceled = true;
              }
            }

            if (!tenantUpdatedOnCanceled) {
              if (hasDirtyCancelFields(rawTenant)) {
                const cleaned = buildDirtyCancelCleanupDoc(
                  rawTenant,
                  existingTenantBilling!,
                  normalizeSyncRevision(existingTenantBilling!.syncRevision) + 1,
                  now,
                );
                transaction.set(tenantBillingPath(effectiveTenantId), cleaned.stored);
                nextBilling = cleaned.model;
                applied = true;
              } else {
                skippedTenantReason = 'terminal_canceled';
              }
            }
          } else if (tenantOlder || differentSubOlderThanCurrent || tenantTerminalCanceled) {
            skippedTenantReason = tenantTerminalCanceled && !tenantOlder && !differentSubOlderThanCurrent
              ? 'terminal_canceled'
              : 'older_event';
            // Only Checkout may also supply missing session metadata and dates.
            if (isCheckoutSwitch && sameSubTenantIsAhead && !differentSubOlderThanCurrent && existingTenantBilling) {
              const nextCheckoutId = existingTenantBilling.checkoutSessionId ?? targetSignupSessionId ?? null;
              const nextCustomerId = existingTenantBilling.stripeCustomerId ?? incomingCustomerId ?? null;
              const metadataChanged =
                nextCheckoutId !== existingTenantBilling.checkoutSessionId
                || nextCustomerId !== existingTenantBilling.stripeCustomerId
                || convergedAheadPlanType !== existingTenantBilling.planType
                || (!convergedAheadPlanResolved) !== (existingTenantBilling.planTypeResolved === false)
                || dateMsOrNull(convergedAheadTrialEnd) !== dateMsOrNull(existingTenantBilling.trialEnd)
                || dateMsOrNull(convergedAheadPeriodEnd) !== dateMsOrNull(existingTenantBilling.currentPeriodEnd)
                || (convergedAheadSubCreatedAt > 0 && convergedAheadSubCreatedAt !== (existingTenantBilling.subscriptionCreatedAt ?? 0));

              if (metadataChanged) {
                const backfilled: TenantBilling = {
                  ...existingTenantBilling,
                  stripeCustomerId: nextCustomerId,
                  planType: convergedAheadPlanType!,
                  ...(convergedAheadPlanResolved
                    ? {}
                    : { planTypeResolved: false }),
                  trialEnd: convergedAheadTrialEnd,
                  currentPeriodEnd: convergedAheadPeriodEnd,
                  checkoutSessionId: nextCheckoutId,
                  ...(convergedAheadSubCreatedAt > 0 && { subscriptionCreatedAt: convergedAheadSubCreatedAt }),
                  syncRevision: normalizeSyncRevision(existingTenantBilling.syncRevision) + 1,
                  updatedAt: now,
                };
                if (convergedAheadPlanResolved) {
                  delete backfilled.planTypeResolved;
                }
                transaction.set(
                  tenantBillingPath(effectiveTenantId),
                  mergeWithExistingRawDoc(rawTenant, backfilled, convergedAheadPlanResolved ? ['planTypeResolved'] : []),
                );
                nextBilling = backfilled;
                applied = true;
              } else if (existingTenantBilling.status === 'canceled' && hasDirtyCancelFields(rawTenant)) {
                const cleaned = buildDirtyCancelCleanupDoc(
                  rawTenant,
                  existingTenantBilling,
                  normalizeSyncRevision(existingTenantBilling.syncRevision) + 1,
                  now,
                );
                transaction.set(tenantBillingPath(effectiveTenantId), cleaned.stored);
                nextBilling = cleaned.model;
                applied = true;
              }
            }
          } else {
            const guardInvoiceSameSubPlan =
              isInvoiceSyncMode
              && input.liveSubscriptionPlanConfirmed !== true;
            const guardInvoiceSameSubPeriod =
              isInvoiceSyncMode
              && input.liveSubscriptionPeriodConfirmed !== true;
            const tenantSameSub = Boolean(
              existingTenantBilling
              && !tenantHasDifferentSub
              && incomingSubId
              && existingTenantBilling.stripeSubscriptionId === incomingSubId,
            );
            const guardInvoiceTenantPlan = Boolean(
              guardInvoiceSameSubPlan
              && tenantSameSub
              && existingTenantBilling!.planTypeResolved !== false,
            );
            const resolvedTenantSubCreatedAt = tenantHasDifferentSub
              ? incomingSubCreatedAt
              : minPositiveTimestamp(existingTenantBilling?.subscriptionCreatedAt, incomingSubCreatedAt);
            const resolvedTenantPlanType: BillingPlanType = tenantMinimalAuthCanceled
              ? (
                  existingTenantBilling!.planTypeResolved === false && canBackfillPlan
                    ? input.planType!
                    : existingTenantBilling!.planType
                )
              : guardInvoiceTenantPlan
                ? existingTenantBilling!.planType
                : incomingHasExplicitPlan ? input.planType! : fallbackPlan;
            const resolvedTenantPlanResolved: boolean = tenantMinimalAuthCanceled
              ? (existingTenantBilling!.planTypeResolved !== false || canBackfillPlan)
              : guardInvoiceTenantPlan
                ? true
                : incomingHasExplicitPlan || fallbackPlanResolved;

            const resolvedTenantCancellation = resolveCancellationState({
              status: input.status,
              inputCancelAtPeriodEnd: input.cancelAtPeriodEnd,
              inputCancelAt: input.cancelAt,
              fallbackCancelAtPeriodEnd: tenantHasDifferentSub
                ? false
                : (existingTenantBilling !== undefined
                  ? existingTenantBilling.cancelAtPeriodEnd
                  : (existingSignup?.cancelAtPeriodEnd ?? false)),
              fallbackCancelAt: tenantHasDifferentSub
                ? null
                : (existingTenantBilling !== undefined
                  ? existingTenantBilling.cancelAt
                  : (existingSignup?.cancelAt ?? null)),
            });

            const updatedBilling: TenantBilling = {
              tenantId: effectiveTenantId,
              stripeCustomerId: tenantMinimalAuthCanceled
                ? (existingTenantBilling!.stripeCustomerId ?? incomingCustomerId ?? null)
                : (incomingCustomerId
                  ?? (tenantHasDifferentSub ? null : (existingTenantBilling?.stripeCustomerId ?? existingSignup?.stripeCustomerId ?? null))),
              stripeSubscriptionId: input.stripeSubscriptionId !== undefined
                ? incomingSubId
                : (existingTenantBilling?.stripeSubscriptionId ?? existingSignup?.stripeSubscriptionId ?? null),
              planType: resolvedTenantPlanType,
              ...(!resolvedTenantPlanResolved && { planTypeResolved: false }),
              status: input.status,
              trialEnd: tenantMinimalAuthCanceled
                ? existingTenantBilling!.trialEnd
                : (input.trialEnd !== undefined
                  ? asNullableDate(input.trialEnd)
                  : (tenantHasDifferentSub
                    ? null
                    : (existingTenantBilling !== undefined
                      ? existingTenantBilling.trialEnd
                      : (existingSignup?.trialEnd ?? null)))),
              currentPeriodEnd: (() => {
                if (tenantMinimalAuthCanceled) return existingTenantBilling!.currentPeriodEnd;
                if (input.currentPeriodEnd !== undefined) {
                  const incomingPeriodEnd = asNullableDate(input.currentPeriodEnd);
                  if (
                    guardInvoiceSameSubPeriod
                    && tenantSameSub
                    && existingTenantBilling!.currentPeriodEnd !== null
                    && incomingPeriodEnd !== null
                    && incomingPeriodEnd.getTime() < existingTenantBilling!.currentPeriodEnd.getTime()
                  ) {
                    return existingTenantBilling!.currentPeriodEnd;
                  }
                  return incomingPeriodEnd;
                }
                return tenantHasDifferentSub
                  ? null
                  : (existingTenantBilling !== undefined
                    ? existingTenantBilling.currentPeriodEnd
                    : (existingSignup?.currentPeriodEnd ?? null));
              })(),
              cancelAtPeriodEnd: resolvedTenantCancellation.cancelAtPeriodEnd,
              cancelAt: resolvedTenantCancellation.cancelAt,
              checkoutSessionId: tenantMinimalAuthCanceled
                ? (existingTenantBilling!.checkoutSessionId ?? targetSignupSessionId ?? null)
                : (targetSignupSessionId
                  ?? (tenantHasDifferentSub ? null : (existingTenantBilling?.checkoutSessionId ?? null))),
              ...(resolvedTenantSubCreatedAt > 0 && { subscriptionCreatedAt: resolvedTenantSubCreatedAt }),
              lastStripeEventCreated: tenantHasDifferentSub
                ? incomingCreated
                : Math.max(tenantCreated, incomingCreated),
              ...(incomingEventId !== undefined
                ? { lastStripeEventId: incomingEventId }
                : (!tenantHasDifferentSub && existingTenantBilling?.lastStripeEventId !== undefined
                  ? { lastStripeEventId: existingTenantBilling.lastStripeEventId }
                  : {})),
              syncRevision: normalizeSyncRevision(existingTenantBilling?.syncRevision) + 1,
              updatedAt: now,
            };
            transaction.set(
              tenantBillingPath(effectiveTenantId),
              existingTenantBilling !== undefined && !tenantHasDifferentSub
                ? mergeWithExistingRawDoc(rawTenant, updatedBilling, resolvedTenantPlanResolved ? ['planTypeResolved'] : [])
                : updatedBilling,
            );
            nextBilling = updatedBilling;
            applied = true;
          }
        }
      }

      return {
        status: 'synced',
        applied,
        tenantId: effectiveTenantId,
        ...(nextSignup !== undefined && { signup: nextSignup }),
        ...(nextBilling !== undefined && { billing: nextBilling }),
        ...(skippedTenantReason !== undefined && { skippedTenantReason }),
      };
    });
  }

  async findBillingSignupBySubscriptionId(stripeSubscriptionId: string): Promise<BillingSignup | undefined> {
    const trimmed = normalizeOptionalString(stripeSubscriptionId);
    if (!trimmed) return undefined;
    const rows = await this.store.query<'billingSignups'>('billingSignups', 'stripeSubscriptionId', trimmed);
    for (const row of rows) {
      const parsed = readBillingSignup(row.data);
      if (parsed && parsed.stripeSubscriptionId === trimmed) {
        return parsed;
      }
    }
    return undefined;
  }

  async findTenantBillingBySubscriptionId(stripeSubscriptionId: string): Promise<TenantBilling | undefined> {
    const trimmed = normalizeOptionalString(stripeSubscriptionId);
    if (!trimmed) return undefined;

    const signup = await this.findBillingSignupBySubscriptionId(trimmed);
    if (signup?.linkedTenantId) {
      const linkedBilling = await this.getTenantBilling(signup.linkedTenantId);
      if (linkedBilling && linkedBilling.stripeSubscriptionId === trimmed) {
        return linkedBilling;
      }
    }

    const tenantIds = await this.store.listTenantIds();
    for (const tenantId of tenantIds) {
      const billing = await this.getTenantBilling(tenantId);
      if (billing && billing.stripeSubscriptionId === trimmed) {
        return billing;
      }
    }
    return undefined;
  }

  async linkBillingSignupToTenant(
    checkoutSessionId: string,
    tenantId: string,
  ): Promise<LinkBillingSignupResult> {
    const signupPath = billingSignupPath(checkoutSessionId);
    const billingPath = tenantBillingPath(tenantId);

    return this.store.runTransaction(async (transaction) => {
      const signup = readBillingSignup(await transaction.get(signupPath));
      if (!signup) {
        return { status: 'signup_not_found' };
      }

      if (signup.linkedTenantId !== null && signup.linkedTenantId !== tenantId) {
        return { status: 'already_linked_other_tenant', linkedTenantId: signup.linkedTenantId };
      }

      const existingBilling = readTenantBilling(await transaction.get(billingPath), tenantId);
      const eligibility = evaluateBillingSignupLinkEligibility({
        signup,
        tenantId,
        existingBilling,
      });
      if (!eligibility.ok) {
        if (eligibility.status === 'already_linked_other_tenant') {
          return { status: 'already_linked_other_tenant', linkedTenantId: eligibility.linkedTenantId };
        }
        if (eligibility.status === 'tenant_already_has_other_subscription') {
          return {
            status: 'tenant_already_has_other_subscription',
            existingSubscriptionId: eligibility.existingSubscriptionId,
          };
        }
        return {
          status: 'stale_signup_for_tenant',
          existingSubscriptionId: eligibility.existingSubscriptionId,
        };
      }

      const now = this.now();
      const alreadyLinkedSame = signup.linkedTenantId === tenantId;

      // Only inherit existing tenant billing state if it belongs to the EXACT SAME subscription.
      const isSameSubscription = Boolean(
        existingBilling
        && existingBilling.stripeSubscriptionId
        && signup.stripeSubscriptionId
        && existingBilling.stripeSubscriptionId === signup.stripeSubscriptionId,
      );
      const preferExisting = Boolean(
        isSameSubscription
        && (
          existingBilling!.lastStripeEventCreated > signup.lastStripeEventCreated
          || (existingBilling!.status === 'canceled' && signup.status !== 'canceled')
        ),
      );

      const resolvedPlanType = preferExisting
        ? (
            existingBilling!.planTypeResolved === false && signup.planTypeResolved !== false
              ? signup.planType
              : existingBilling!.planType
          )
        : signup.planType;
      const resolvedPlanResolved = preferExisting
        ? (existingBilling!.planTypeResolved !== false || signup.planTypeResolved !== false)
        : (signup.planTypeResolved !== false);
      const resolvedStatus = preferExisting ? existingBilling!.status : signup.status;
      const resolvedTrialEnd = preferExisting
        ? (existingBilling!.trialEnd ?? signup.trialEnd)
        : signup.trialEnd;
      const resolvedPeriodEnd = preferExisting
        ? (existingBilling!.currentPeriodEnd ?? signup.currentPeriodEnd)
        : signup.currentPeriodEnd;
      const resolvedCancellation = resolveCancellationState({
        status: resolvedStatus,
        inputCancelAtPeriodEnd: preferExisting
          ? existingBilling!.cancelAtPeriodEnd
          : signup.cancelAtPeriodEnd,
        inputCancelAt: preferExisting
          ? existingBilling!.cancelAt
          : signup.cancelAt,
        fallbackCancelAtPeriodEnd: false,
        fallbackCancelAt: null,
      });
      const resolvedLastCreated = isSameSubscription
        ? Math.max(signup.lastStripeEventCreated, existingBilling!.lastStripeEventCreated)
        : signup.lastStripeEventCreated;
      const resolvedSubCreatedAt = isSameSubscription
        ? minPositiveTimestamp(
            existingBilling!.subscriptionCreatedAt,
            signup.subscriptionCreatedAt,
          )
        : normalizeStripeEventCreated(signup.subscriptionCreatedAt);

      const nextSignup: BillingSignup = {
        ...signup,
        planType: resolvedPlanType,
        ...(!resolvedPlanResolved && { planTypeResolved: false }),
        status: resolvedStatus,
        trialEnd: resolvedTrialEnd,
        currentPeriodEnd: resolvedPeriodEnd,
        cancelAtPeriodEnd: resolvedCancellation.cancelAtPeriodEnd,
        cancelAt: resolvedCancellation.cancelAt,
        linkedTenantId: tenantId,
        ...(resolvedSubCreatedAt > 0 && { subscriptionCreatedAt: resolvedSubCreatedAt }),
        lastStripeEventCreated: resolvedLastCreated,
        syncRevision: normalizeSyncRevision(signup.syncRevision) + 1,
        updatedAt: now,
      };
      if (resolvedPlanResolved) {
        delete nextSignup.planTypeResolved;
      }

      const nextBilling: TenantBilling = {
        tenantId,
        stripeCustomerId: signup.stripeCustomerId,
        stripeSubscriptionId: signup.stripeSubscriptionId,
        planType: resolvedPlanType,
        ...(!resolvedPlanResolved && { planTypeResolved: false }),
        status: resolvedStatus,
        trialEnd: resolvedTrialEnd,
        currentPeriodEnd: resolvedPeriodEnd,
        cancelAtPeriodEnd: resolvedCancellation.cancelAtPeriodEnd,
        cancelAt: resolvedCancellation.cancelAt,
        checkoutSessionId: signup.checkoutSessionId,
        ...(resolvedSubCreatedAt > 0 && { subscriptionCreatedAt: resolvedSubCreatedAt }),
        lastStripeEventCreated: resolvedLastCreated,
        syncRevision: normalizeSyncRevision(existingBilling?.syncRevision) + 1,
        updatedAt: now,
      };

      transaction.set(signupPath, nextSignup);
      transaction.set(billingPath, nextBilling);

      return alreadyLinkedSame
        ? { status: 'already_linked_same_tenant', signup: nextSignup, billing: nextBilling }
        : { status: 'linked', signup: nextSignup, billing: nextBilling };
    });
  }

  async claimStripeWebhookEvent(
    eventId: string,
    meta: { type: string; stripeCreated: number; staleProcessingMs?: number },
  ): Promise<ClaimStripeWebhookEventResult> {
    const path = stripeWebhookEventPath(eventId);
    const eventType = typeof meta.type === 'string' && meta.type.trim().length > 0 ? meta.type.trim() : 'unknown';
    const stripeCreated = normalizeStripeEventCreated(meta.stripeCreated);
    const staleProcessingMs =
      typeof meta.staleProcessingMs === 'number' && Number.isFinite(meta.staleProcessingMs) && meta.staleProcessingMs > 0
        ? meta.staleProcessingMs
        : DEFAULT_STRIPE_EVENT_STALE_MS;

    return this.store.runTransaction(async (transaction) => {
      const existing = readStripeWebhookEvent(await transaction.get(path));
      const now = this.now();
      if (existing) {
        if (existing.status === 'completed') {
          return { status: 'already_completed' };
        }
        if (now.getTime() - existing.claimedAt.getTime() < staleProcessingMs) {
          return { status: 'in_progress' };
        }
        const claimToken = randomUUID();
        transaction.set(path, {
          eventId,
          type: eventType,
          status: 'processing',
          stripeCreated,
          claimToken,
          claimedAt: now,
        });
        return { status: 'claimed', claimToken };
      }
      const claimToken = randomUUID();
      transaction.create(path, {
        eventId,
        type: eventType,
        status: 'processing',
        stripeCreated,
        claimToken,
        claimedAt: now,
      });
      return { status: 'claimed', claimToken };
    });
  }

  async completeStripeWebhookEvent(eventId: string, claimToken: string): Promise<boolean> {
    const path = stripeWebhookEventPath(eventId);
    if (typeof claimToken !== 'string' || claimToken.trim().length === 0) {
      return false;
    }
    return this.store.runTransaction(async (transaction) => {
      const existing = readStripeWebhookEvent(await transaction.get(path));
      if (!existing || existing.status !== 'processing' || existing.claimToken !== claimToken) {
        return false;
      }
      transaction.set(path, {
        ...existing,
        status: 'completed',
        completedAt: this.now(),
      });
      return true;
    });
  }

  async releaseStripeWebhookEvent(eventId: string, claimToken: string): Promise<boolean> {
    const path = stripeWebhookEventPath(eventId);
    if (typeof claimToken !== 'string' || claimToken.trim().length === 0) {
      return false;
    }
    return this.store.runTransaction(async (transaction) => {
      const existing = readStripeWebhookEvent(await transaction.get(path));
      if (!existing || existing.status !== 'processing' || existing.claimToken !== claimToken) {
        return false;
      }
      transaction.delete(path);
      return true;
    });
  }

  async getStripeWebhookEvent(eventId: string): Promise<StripeWebhookEvent | undefined> {
    return readStripeWebhookEvent(await this.store.get(stripeWebhookEventPath(eventId)));
  }
}

export type FirestoreAdapter = Pick<TenantAdapter, keyof TenantAdapter>;

export function createFirestoreAdapter(
  firestore: Pick<Firestore, 'collection' | 'doc' | 'runTransaction'> & Partial<Pick<Firestore, 'batch'>>,
  now = () => new Date(),
): FirestoreAdapter {
  return new TenantAdapter({
    async listMenus(path) {
      const snapshot = await firestore.collection(path).get();
      return snapshot.docs.map((doc) => ({ ...doc.data() as Menu, id: doc.id }));
    },
    async listCollection<K extends Collection>(path: string) {
      const snapshot = await firestore.collection(path).get();
      return snapshot.docs.map((doc) => ({ id: doc.id, data: doc.data() as Collections[K] }));
    },
    async query<K extends Collection>(
      path: string,
      field: keyof Collections[K],
      value: string,
      operator: QueryOperator = '==',
    ) {
      const snapshot = await firestore.collection(path).where(String(field), operator, value).get();
      return snapshot.docs.map((doc) => ({ id: doc.id, data: doc.data() as Collections[K] }));
    },
    async get(path) {
      return (await firestore.doc(path).get()).data();
    },
    async create(path, data) {
      await firestore.doc(path).create(data);
    },
    async listTenantIds() {
      const refs = await firestore.collection('tenants').listDocuments();
      return refs
        .map((ref) => ref.id)
        .filter((id) => isTenantId(id))
        .sort((a, b) => a.localeCompare(b));
    },
    async deleteCollection(path: string, options?: { excludeIds?: ReadonlySet<string> }) {
      const DELETE_BATCH_SIZE = 400;
      const excludeIds = options?.excludeIds;
      const excludeCount = excludeIds?.size ?? 0;
      const colRef = firestore.collection(path) as ReturnType<Firestore['collection']> & {
        select?: () => { limit?: (n: number) => { get: () => Promise<{ empty: boolean; docs: Array<{ id: string; ref: FirebaseFirestore.DocumentReference }> }> } };
      };
      if (
        typeof colRef.select === 'function' &&
        typeof firestore.batch === 'function'
      ) {
        let deleted = 0;
        for (;;) {
          const query = colRef.select();
          if (typeof query?.limit !== 'function') break;
          const snapshot = await query.limit(DELETE_BATCH_SIZE + excludeCount).get();
          if (snapshot.empty || snapshot.docs.length === 0) break;
          const deletable = (excludeIds && excludeIds.size > 0
            ? snapshot.docs.filter((doc) => !excludeIds.has(doc.id))
            : snapshot.docs).slice(0, DELETE_BATCH_SIZE);
          if (deletable.length === 0) break;
          const batch = firestore.batch();
          for (const doc of deletable) {
            batch.delete(doc.ref);
          }
          await batch.commit();
          deleted += deletable.length;
        }
        return deleted;
      }

      const snapshot = await firestore.collection(path).get();
      const deletable = excludeIds && excludeIds.size > 0
        ? snapshot.docs.filter((doc) => !excludeIds.has(doc.id))
        : snapshot.docs;
      let deleted = 0;
      for (let i = 0; i < deletable.length; i += DELETE_BATCH_SIZE) {
        const chunk = deletable.slice(i, i + DELETE_BATCH_SIZE);
        await firestore.runTransaction(async (transaction) => {
          for (const doc of chunk) {
            transaction.delete(firestore.doc(`${path}/${doc.id}`));
          }
        });
        deleted += chunk.length;
      }
      return deleted;
    },
    runTransaction(operation) {
      return firestore.runTransaction((transaction) => operation({
        async listMenus(path) {
          const snapshot = await transaction.get(firestore.collection(path));
          return snapshot.docs.map((doc) => ({ ...doc.data() as Menu, id: doc.id }));
        },
        async listCollection<K extends Collection>(path: string) {
          const snapshot = await transaction.get(firestore.collection(path));
          return snapshot.docs.map((doc) => ({ id: doc.id, data: doc.data() as Collections[K] }));
        },
        async query<K extends Collection>(
          path: string,
          field: keyof Collections[K],
          value: string,
          operator: QueryOperator = '==',
        ) {
          const query = firestore.collection(path).where(String(field), operator, value);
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
        increment(path, field, by, updatedAt) {
          transaction.set(
            firestore.doc(path),
            { [field]: FieldValue.increment(by), updatedAt },
            { merge: true },
          );
        },
        delete(path) {
          transaction.delete(firestore.doc(path));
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

  async function listCollection<K extends Collection>(path: string) {
    const prefix = path + '/';
    return [...records].flatMap(([key, data]) => key.startsWith(prefix)
      ? [{ id: key.slice(prefix.length), data: structuredClone(data as Collections[K]) }]
      : []);
  }

  async function query<K extends Collection>(
    path: string,
    field: keyof Collections[K],
    value: string,
    operator: QueryOperator = '==',
  ) {
    const prefix = path + '/';
    return [...records].flatMap(([key, record]) => {
      if (!key.startsWith(prefix)) return [];
      const data = record as Collections[K];
      const fieldValue = data[field];
      const matched = operator === 'array-contains'
        ? Array.isArray(fieldValue) && fieldValue.includes(value as never)
        : fieldValue === value;
      return matched
        ? [{ id: key.slice(prefix.length), data: structuredClone(data) }]
        : [];
    });
  }

  async function listTenantIds(): Promise<string[]> {
    const ids = new Set<string>();
    for (const key of records.keys()) {
      if (!key.startsWith('tenants/')) continue;
      const rest = key.slice('tenants/'.length);
      const slash = rest.indexOf('/');
      const id = slash === -1 ? rest : rest.slice(0, slash);
      if (isTenantId(id)) ids.add(id);
    }
    return [...ids].sort((a, b) => a.localeCompare(b));
  }

  const DELETED = Symbol('deleted');

  function runTransaction<T>(operation: (transaction: Transaction) => Promise<T>): Promise<T> {
    const result = tail.then(async () => {
      const pending = new Map<string, RecordData | typeof DELETED>();
      const value = await operation({
        listMenus,
        listCollection,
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
        increment(path, field, by, updatedAt) {
          const base = pending.has(path) ? pending.get(path) : records.get(path);
          const current = (base && base !== DELETED ? structuredClone(base) : {}) as Record<string, unknown>;
          const prev = typeof current[field] === 'number' && Number.isFinite(current[field]) ? current[field] : 0;
          current[field] = prev + by;
          current.updatedAt = new Date(updatedAt.getTime());
          pending.set(path, current as RecordData);
        },
        delete(path) {
          pending.set(path, DELETED);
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
    listCollection,
    query,
    listTenantIds,
    async deleteCollection(path: string, options?: { excludeIds?: ReadonlySet<string> }) {
      const excludeIds = options?.excludeIds;
      return runTransaction(async (transaction) => {
        const prefix = path + '/';
        let deleted = 0;
        for (const key of records.keys()) {
          if (!key.startsWith(prefix)) continue;
          const docId = key.slice(prefix.length);
          if (excludeIds?.has(docId)) continue;
          transaction.delete(key);
          deleted++;
        }
        return deleted;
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
