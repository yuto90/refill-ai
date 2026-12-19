export function isTenantId(tenantId: unknown): tenantId is string {
  return typeof tenantId === 'string' && /^[a-z][a-z0-9-]{0,47}(?![\s\S])/.test(tenantId);
}

export function assertTenantId(tenantId: unknown): asserts tenantId is string {
  if (!isTenantId(tenantId)) {
    throw new TypeError('Invalid tenantId');
  }
}

export const MAX_AMOUNT_YEN = 1_000_000;
export const MAX_MENU_NAME_LENGTH = 40;
export const MIN_MENU_DURATION_MINUTES = 15;
export const MAX_MENU_DURATION_MINUTES = 480;
export const MAX_INITIAL_MENU_IMPORT_COUNT = 500;

export function isAmountYen(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= MAX_AMOUNT_YEN;
}

export interface Menu {
  name: string;
  durationMinutes: number;
  active?: boolean;
  priceYen?: number;
}

export interface MenuUpdatePatch {
  active?: boolean;
  priceYen?: number | null;
}

export interface StoredMenu extends Menu {
  id: string;
}

export type InitialMenuImportErrorCode =
  | 'tenant_not_found'
  | 'menus_already_exist'
  | 'empty_menus'
  | 'too_many_menus'
  | 'invalid_menu';

export interface InitialMenuImportOptions {
  /** Optional verifier for stores onboarded in GCP that do not have Firestore documents yet. */
  tenantExists?: () => Promise<boolean> | boolean;
}

export type SlotCloseReason = 'staff_cancelled' | 'auto_closed';

export interface Slot {
  status: 'open' | 'reserved' | 'blocked' | 'closed';
  startAt?: Date;
  label?: string;
  durationMinutes?: number;
  ignoreDurationFilter?: boolean;
  applicationSequence?: number;
  refillBatchSequence?: number;
  nextBatchPendingTriggerId?: string;
  nextBatchTargetNumber?: number;
  nextBatchLeaseUntil?: Date;
  reviewingApplicationId?: string;
  approvedApplicationId?: string;
  closedReason?: SlotCloseReason;
  closedAt?: Date;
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
  ignoreDurationFilter?: boolean;
  excludeUserId?: string;
  excludeUserIds?: readonly string[];
  limit?: number;
}

export type RegisterWaitlistResult = {
  status: 'registered' | 'already_waiting' | 'invalid_date' | 'not_found';
};

export type CancelWaitlistResult = { status: 'cancelled' | 'already_cancelled' | 'not_found' };

export interface ScheduledSlot extends Slot {
  id: string;
  startAt: Date;
}

export interface DailyScheduleSummary {
  targetDate: string;
  slots: ScheduledSlot[];
  waitingCount: number;
}

export type MenuActiveResult = { status: 'updated'; menu: Menu } | { status: 'not_found' };
export type CreateSlotResult = { status: 'created' | 'exists' };
export type SetSlotBlockedResult = { status: 'updated' | 'unchanged' | 'reserved' | 'closed' | 'not_found' };

export interface AdminRepository {
  createMenuIfAbsent(tenantId: string, menuId: string, menu: Menu): Promise<{ status: 'created' | 'exists' }>;
  setMenuActive(tenantId: string, menuId: string, active: boolean): Promise<MenuActiveResult>;
  updateMenu(tenantId: string, menuId: string, patch: MenuUpdatePatch): Promise<MenuActiveResult>;
  createSlotIfAbsent(tenantId: string, slotId: string, slot: Omit<Slot, 'status'>): Promise<CreateSlotResult>;
  setSlotBlocked(tenantId: string, slotId: string, blocked: boolean): Promise<SetSlotBlockedResult>;
  listSlotsByDate(tenantId: string, targetDate: string): Promise<ScheduledSlot[]>;
  getDailyScheduleSummary(tenantId: string, targetDate: string): Promise<DailyScheduleSummary>;
}

export function isScheduleDate(value: unknown): value is string {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}(?![\s\S])/.test(value) &&
    Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;
}

export function isDuration(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0;
}

export const DEFAULT_SLOT_DURATION_MINUTES = 30;

export function effectiveSlotDuration(slot: Pick<Slot, 'durationMinutes'> | undefined): number | undefined {
  if (!slot) return undefined;
  if (slot.durationMinutes === undefined) return DEFAULT_SLOT_DURATION_MINUTES;
  return isDuration(slot.durationMinutes) ? slot.durationMinutes : undefined;
}

export function isBookableMenu(menu: Menu | undefined): menu is Menu {
  return menu !== undefined && menu.active !== false && isDuration(menu.durationMinutes);
}

export function fitsSlotDuration(
  requiredDurationMinutes: number,
  slotDurationMinutes: number,
  ignoreDurationFilter = false,
): boolean {
  return ignoreDurationFilter === true || requiredDurationMinutes <= slotDurationMinutes;
}

export function isMenuEligibleForSlot(
  menu: Menu | undefined,
  slotDurationMinutes: number,
  ignoreDurationFilter = false,
): menu is Menu {
  return (
    isBookableMenu(menu)
    && typeof menu.name === 'string'
    && menu.name.trim().length > 0
    && fitsSlotDuration(menu.durationMinutes, slotDurationMinutes, ignoreDurationFilter)
  );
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

export function jstDateString(date: Date): string {
  if (!(date instanceof Date) || !Number.isFinite(date.getTime())) {
    throw new TypeError('Invalid date');
  }
  return refillTargetDate(date);
}

export function isYearMonth(value: unknown): value is string {
  return typeof value === 'string' && /^\d{4}-(0[1-9]|1[0-2])(?![\s\S])/.test(value);
}

export function jstYearMonth(date: Date): string {
  if (!(date instanceof Date) || !Number.isFinite(date.getTime())) {
    throw new TypeError('Invalid date');
  }
  return refillTargetDate(date).slice(0, 7);
}

export function shiftYearMonth(month: string, deltaMonths: number): string {
  if (!isYearMonth(month)) {
    throw new TypeError('Invalid month');
  }
  if (!Number.isInteger(deltaMonths)) {
    throw new TypeError('deltaMonths must be an integer');
  }
  const year = Number(month.slice(0, 4));
  const monthNumber = Number(month.slice(5, 7));
  const total = year * 12 + (monthNumber - 1) + deltaMonths;
  const nextYear = Math.floor(total / 12);
  const nextMonth = ((total % 12) + 12) % 12 + 1;
  if (nextYear < 0 || nextYear > 9999) {
    throw new RangeError('Year out of range');
  }
  return `${String(nextYear).padStart(4, '0')}-${String(nextMonth).padStart(2, '0')}`;
}

export type RecoveryAmountSource = 'menu' | 'manual' | null;

export interface Recovery {
  slotId: string;
  startAt: Date;
  month: string;
  durationMinutes: number;
  menuId?: string;
  menuLabel: string;
  visitType: CustomerVisitType;
  amountYen: number | null;
  amountSource: RecoveryAmountSource;
  approvedAt: Date;
  updatedAt: Date;
}

export type UpdateRecoveryAmountResult =
  | { status: 'updated'; recovery: Recovery }
  | { status: 'not_found' };

export type MonthlyStatsCounterField = 'slotsPosted' | 'applications' | 'waitlistAdded';

export interface MonthlyStats {
  slotsPosted: number;
  applications: number;
  waitlistAdded: number;
  updatedAt?: Date;
}

export interface MonthlyReport {
  month: string;
  slotsPosted: number;
  applications: number;
  filled: number;
  fillRate: number | null;
  amountTotalYen: number;
  unpricedCount: number;
  newCount: number;
  returningCount: number;
  waitlistAdded: number;
}

export interface ReportSettings {
  monthlyPushEnabled: boolean;
  updatedAt?: Date;
}

export interface ReportSettingsInput {
  monthlyPushEnabled: boolean;
}

export type RefillNotificationSource = 'date' | 'flex';

export interface RefillRecipient {
  userId: string;
  menuId: string;
  menuName: string;
  source?: RefillNotificationSource;
  band?: FlexWaitlistBand;
  claimedJstDate?: string;
  retryKey?: string;
  pushAttempted?: boolean;
  pushAttemptedAtMs?: number;
  pushAttemptLeaseId?: string;
  permanentFailed?: boolean;
  preserveClaimOnPermanentFailure?: boolean;
}

export interface RefillDispatch {
  slotId: string;
  batchNumber?: number;
  source?: RefillNotificationSource;
  band?: FlexWaitlistBand;
  recipients: RefillRecipient[];
  notifiedUserIds: string[];
  failedUserIds: string[];
  firstNotifiedAt?: Date;
  leaseUntil: Date;
  leaseId?: string;
  dispatchedAt?: Date;
  superseded?: boolean;
  pausedForReview?: boolean;
  escalationPending?: boolean;
  escalationEnqueued?: boolean;
  escalationScheduleAt?: Date;
  escalationScheduleAtMs?: number;
  escalationTaskId?: string;
}

export interface StoredRefillDispatch extends RefillDispatch {
  id: string;
}

export type AcquireRefillDispatchResult =
  | RefillDispatch
  | 'busy'
  | 'complete'
  | 'slot_unavailable'
  | 'has_active_application';

export interface FlexDailyNotification {
  jstDate: string;
  dispatchId: string;
  slotId: string;
  retryKey: string;
  status: 'claimed' | 'sent';
  pushAttempted?: boolean;
  claimedAt: Date;
  sentAt?: Date;
}

export type BeginRefillPushAttemptResult =
  | { status: 'ready'; slot: Slot & { startAt: Date }; durationMinutes: number; menuId?: string; menuName?: string }
  | { status: 'slot_unavailable' }
  | { status: 'has_active_application' }
  | { status: 'already_sent' }
  | { status: 'claim_lost' }
  | { status: 'recipient_invalid' }
  | { status: 'superseded_unattempted' }
  | { status: 'date_rolled_over'; currentJstDate: string };

export type RolloverFlexDailyNotificationResult =
  | ClaimFlexDailyNotificationResult
  | 'prior_owned_sent'
  | 'prior_push_attempted';

export type ClaimFlexDailyNotificationResult =
  | 'claimed'
  | 'owned_pending'
  | 'owned_sent'
  | 'already_claimed'
  | 'superseded';

export type CompleteRefillDispatchResult =
  | { applied: true; escalationPending: boolean; escalationScheduleAt?: Date; escalationScheduleAtMs?: number }
  | { applied: false; reason: 'superseded_or_closed' | 'stale_lease' };

export type ReserveRefillDispatchEscalationResult =
  | { reserved: true; scheduleAt: Date; scheduleAtMs?: number }
  | { reserved: false; reason: 'already_enqueued' | 'ineligible' | 'stale_lease' };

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
  revisionToken?: string;
}

export type WaitlistProfileInput = Omit<WaitlistProfile, 'updatedAt' | 'revisionToken'>;

export const DEFAULT_APPLICATION_TIMEOUT_MINUTES = 30;
export const APPLICATION_REVIEW_TIMEOUT_ENV_KEY = 'APPLICATION_REVIEW_TIMEOUT_MINUTES';

export function parsePositiveDurationEnv(
  rawValue: string | undefined,
  envKey: string,
): number | undefined {
  const raw = rawValue?.trim();
  if (!raw) return undefined;
  if (!/^\d+$/.test(raw)) {
    throw new RangeError(`${envKey} must be a positive integer`);
  }
  const parsed = Number(raw);
  if (!isDuration(parsed)) {
    throw new RangeError(`${envKey} must be a positive integer`);
  }
  return parsed;
}
export const APPLICATION_TTL_DAYS = 30;
export const FLEX_WAITLIST_TTL_DAYS = 60;

export const FLEX_WAITLIST_BANDS = [
  'weekday_morning',
  'weekday_afternoon',
  'weekday_evening',
  'holiday_morning',
  'holiday_afternoon',
  'holiday_evening',
] as const;

export type FlexWaitlistBand = (typeof FLEX_WAITLIST_BANDS)[number];

const FLEX_WAITLIST_BAND_SET: ReadonlySet<string> = new Set(FLEX_WAITLIST_BANDS);

export function isFlexWaitlistBand(value: unknown): value is FlexWaitlistBand {
  return typeof value === 'string' && FLEX_WAITLIST_BAND_SET.has(value);
}

export function normalizeFlexWaitlistBands(bands: unknown): FlexWaitlistBand[] {
  if (!Array.isArray(bands) || bands.length === 0) {
    throw new TypeError('bands must be a non-empty array of FlexWaitlistBand');
  }
  const unique = new Set<FlexWaitlistBand>();
  for (const band of bands) {
    if (!isFlexWaitlistBand(band)) {
      throw new TypeError('Invalid flex waitlist band');
    }
    unique.add(band);
  }
  return FLEX_WAITLIST_BANDS.filter((band) => unique.has(band));
}

export function calculateFlexWaitlistExpiresAt(base: Date, ttlDays = FLEX_WAITLIST_TTL_DAYS): Date {
  if (!(base instanceof Date) || !Number.isFinite(base.getTime())) {
    throw new TypeError('Invalid date');
  }
  if (!isDuration(ttlDays)) {
    throw new TypeError('ttlDays must be a positive integer');
  }
  return new Date(base.getTime() + ttlDays * 24 * 60 * 60 * 1000);
}

export interface FlexWaitlist {
  userId: string;
  tenantId: string;
  bands: FlexWaitlistBand[];
  createdAt: string;
  updatedAt: string;
  expiresAt: Date;
  version?: number;
  revisionToken?: string;
  lastNotifiedJstDate?: string;
}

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
  source?: RefillNotificationSource;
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
  source?: RefillNotificationSource;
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
      nextBatchTargetNumber?: number;
    }
  | {
      status: 'already_decided';
      currentStatus: ApplicationStatus;
      nextBatchPending?: boolean;
      nextBatchBusy?: boolean;
      nextBatchTargetNumber?: number;
    }
  | { status: 'not_due'; reviewDeadlineAt: Date }
  | { status: 'slot_closed' | 'not_found' };

export type CloseSlotResult =
  | { status: 'closed'; slot: Slot; applications: StoredApplication[] }
  | { status: 'already_closed'; closedReason?: SlotCloseReason }
  | { status: 'already_reserved'; approvedApplicationId?: string }
  | { status: 'not_found' };

export const E2E_TENANT_SUBCOLLECTIONS = [
  'slots',
  'waitlists',
  'flexWaitlists',
  'flexDailyNotifications',
  'menus',
  'refillDispatches',
  'waitlistGuards',
  'waitlistProfiles',
  'applications',
  'recoveries',
  'monthlyStats',
  'settings',
  'reportDispatches',
  'e2ePushLogs',
] as const;

export type E2eTenantSubcollection = (typeof E2E_TENANT_SUBCOLLECTIONS)[number];

export type E2ePushSource = 'public' | 'worker';

export interface E2ePushLog {
  toUserId: string;
  messages: Record<string, unknown>[];
  retryKey?: string;
  createdAt: Date;
  source: E2ePushSource;
}

export interface StoredE2ePushLog extends E2ePushLog {
  id: string;
}

export interface E2ePushLogFilter {
  toUserId?: string;
  since?: Date;
}

export interface E2eTenantSettings {
  resetEpoch: string;
  updatedAt?: Date;
}

export interface E2eTenantResetSummary {
  deletedCollections: Record<E2eTenantSubcollection, number>;
  totalDeleted: number;
  reportSettings: ReportSettings;
  resetEpoch: string;
}

export const BILLING_PLAN_TYPES = ['free_monitor', 'monthly', 'yearly', 'monitor'] as const;
export type BillingPlanType = (typeof BILLING_PLAN_TYPES)[number];

const BILLING_PLAN_TYPE_SET: ReadonlySet<string> = new Set(BILLING_PLAN_TYPES);

export function isBillingPlanType(value: unknown): value is BillingPlanType {
  return typeof value === 'string' && BILLING_PLAN_TYPE_SET.has(value);
}

export const BILLING_STATUSES = [
  'free_monitor',
  'trialing',
  'active',
  'past_due',
  'unpaid',
  'canceled',
] as const;
export type BillingStatus = (typeof BILLING_STATUSES)[number];

const BILLING_STATUS_SET: ReadonlySet<string> = new Set(BILLING_STATUSES);

export function isBillingStatus(value: unknown): value is BillingStatus {
  return typeof value === 'string' && BILLING_STATUS_SET.has(value);
}

export const STRIPE_CHECKOUT_SESSION_ID_PATTERN = /^cs_(?:test|live)_[A-Za-z0-9_]{8,128}(?![\s\S])/;
export const STRIPE_EVENT_ID_PATTERN = /^evt_[A-Za-z0-9_]{8,128}(?![\s\S])/;
export const STRIPE_CUSTOMER_ID_PATTERN = /^cus_[A-Za-z0-9_]{4,128}(?![\s\S])/;
export const STRIPE_SUBSCRIPTION_ID_PATTERN = /^sub_[A-Za-z0-9_]{4,128}(?![\s\S])/;

export function isStripeCheckoutSessionId(value: unknown): value is string {
  return typeof value === 'string' && STRIPE_CHECKOUT_SESSION_ID_PATTERN.test(value);
}

export function isStripeEventId(value: unknown): value is string {
  return typeof value === 'string' && STRIPE_EVENT_ID_PATTERN.test(value);
}

export interface BillingSignup {
  checkoutSessionId: string;
  stripeCustomerId: string;
  stripeSubscriptionId: string | null;
  planType: BillingPlanType;
  planTypeResolved?: boolean;
  status: BillingStatus;
  trialEnd: Date | null;
  currentPeriodEnd: Date | null;
  cancelAtPeriodEnd: boolean;
  cancelAt: Date | null;
  storeName: string | null;
  customerEmail: string | null;
  linkedTenantId: string | null;
  subscriptionCreatedAt?: number;
  lastStripeEventCreated: number;
  lastStripeEventId?: string;
  syncRevision?: number;
  createdAt: Date;
  updatedAt: Date;
}

export interface UpsertBillingSignupInput {
  stripeCustomerId?: string | null;
  stripeSubscriptionId?: string | null;
  planType?: BillingPlanType;
  planTypeResolved?: boolean;
  status: BillingStatus;
  trialEnd?: Date | null;
  currentPeriodEnd?: Date | null;
  cancelAtPeriodEnd?: boolean;
  cancelAt?: Date | null;
  storeName?: string | null;
  customerEmail?: string | null;
  linkedTenantId?: string | null;
  subscriptionCreatedAt?: number;
  stripeEventCreated?: number;
  preserveCanceled?: boolean;
  authoritativeSnapshot?: boolean;
}

export interface TenantBilling {
  tenantId: string;
  stripeCustomerId: string | null;
  stripeSubscriptionId: string | null;
  planType: BillingPlanType;
  planTypeResolved?: boolean;
  status: BillingStatus;
  trialEnd: Date | null;
  currentPeriodEnd: Date | null;
  cancelAtPeriodEnd: boolean;
  cancelAt: Date | null;
  checkoutSessionId: string | null;
  subscriptionCreatedAt?: number;
  lastStripeEventCreated: number;
  lastStripeEventId?: string;
  syncRevision?: number;
  updatedAt: Date;
}

export interface UpsertTenantBillingInput {
  stripeCustomerId?: string | null;
  stripeSubscriptionId?: string | null;
  planType?: BillingPlanType;
  planTypeResolved?: boolean;
  status: BillingStatus;
  trialEnd?: Date | null;
  currentPeriodEnd?: Date | null;
  cancelAtPeriodEnd?: boolean;
  cancelAt?: Date | null;
  checkoutSessionId?: string | null;
  subscriptionCreatedAt?: number;
  stripeEventCreated?: number;
  preserveCanceled?: boolean;
  allowSubscriptionSwitch?: boolean;
  authoritativeSnapshot?: boolean;
}

export interface StripeWebhookEvent {
  eventId: string;
  type: string;
  status: 'processing' | 'completed';
  stripeCreated: number;
  claimToken?: string;
  claimedAt: Date;
  completedAt?: Date;
}

export type ClaimStripeWebhookEventResult =
  | { status: 'claimed'; claimToken: string }
  | { status: 'already_completed' }
  | { status: 'in_progress' };

export type StripeBillingSyncMode = 'checkout_completed' | 'subscription_sync' | 'subscription_event';

export interface SyncStripeBillingInput {
  mode: StripeBillingSyncMode;
  checkoutSessionId?: string | null;
  stripeCustomerId?: string | null;
  stripeSubscriptionId?: string | null;
  metadataTenantId?: string | null;
  fallbackTenantId?: string | null;
  planType?: BillingPlanType;
  planTypeResolved?: boolean;
  status: BillingStatus;
  trialEnd?: Date | null;
  currentPeriodEnd?: Date | null;
  cancelAtPeriodEnd?: boolean;
  cancelAt?: Date | null;
  storeName?: string | null;
  customerEmail?: string | null;
  subscriptionCreatedAt?: number;
  stripeEventCreated: number;
  preserveCanceled?: boolean;
  authoritativeSnapshot?: boolean;
  authoritativeCanceledConfirmed?: boolean;
  liveSubscriptionPlanConfirmed?: boolean;
  liveSubscriptionPeriodConfirmed?: boolean;
  expectedConflictToken?: string;
  webhookClaim?: {
    eventId: string;
    claimToken: string;
  };
}

export type SyncStripeBillingResult =
  | {
      status: 'synced';
      applied: boolean;
      tenantId: string | null;
      signup?: BillingSignup;
      billing?: TenantBilling;
      skippedTenantReason?:
        | 'different_subscription'
        | 'older_event'
        | 'terminal_canceled'
        | 'unknown_subscription_created_at';
    }
  | {
      status: 'same_second_conflict';
      applied: false;
      tenantId: string | null;
      subscriptionId: string;
      conflictToken: string;
    }
  | {
      status: 'needs_subscription_created_at';
      applied: false;
      tenantId: string;
      subscriptionId: string;
    }
  | {
      status: 'tenant_unresolved';
      applied: false;
      subscriptionId: string | null;
    }
  | {
      status: 'tenant_mismatch';
      applied: false;
      linkedTenantId: string;
    }
  | {
      status: 'stale_claim';
      applied: false;
    };

export type LinkBillingSignupResult =
  | { status: 'linked'; signup: BillingSignup; billing: TenantBilling }
  | { status: 'already_linked_same_tenant'; signup: BillingSignup; billing: TenantBilling }
  | { status: 'already_linked_other_tenant'; linkedTenantId: string }
  | { status: 'tenant_already_has_other_subscription'; existingSubscriptionId: string }
  | { status: 'stale_signup_for_tenant'; existingSubscriptionId: string }
  | { status: 'signup_not_found' };
