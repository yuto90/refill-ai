import { createHash } from 'node:crypto';
import { type FirestoreAdapter } from '../data/firestore-adapter.js';
import { isStaleE2eEpochError } from './e2e-auth.js';
import {
  assertTenantId,
  effectiveSlotDuration,
  hasRefillLeadTime,
  isBookableMenu,
  isDuration,
  isMenuEligibleForSlot,
  jstDateString,
  REFILL_LEAD_MINUTES,
  refillTargetDate,
  type AdvanceApplicationResult,
  type BeginRefillPushAttemptResult,
  type ClaimFlexDailyNotificationResult,
  type CloseSlotResult,
  type FlexWaitlist,
  type FlexWaitlistBand,
  type Menu,
  type RefillDispatch,
  type RefillNotificationSource,
  type RefillRecipient,
  type ReserveRefillDispatchEscalationResult,
  type RolloverFlexDailyNotificationResult,
  type Slot,
  type StoredApplication,
  type StoredMenu,
  type StoredRefillDispatch,
  type WaitlistProfile,
} from '../data/types.js';
import {
  refillEscalationTaskId,
  refillTaskId,
  resolveApplicationTimeoutMinutes,
  resolveRefillEscalationDelayMinutes,
  slotAutoCloseAt,
  type ApplicationTimeoutTask,
  type EnqueueApplicationTimeoutInput,
  type EnqueueRefillEscalationInput,
  type RefillEscalationTask,
  type RefillTask,
  type SlotAutoCloseTask,
} from '../refill-task.js';
import {
  classifyFlexWaitlistBand,
  FLEX_WAITLIST_BAND_LABELS,
} from './flex-waitlist-band.js';
import {
  buildTenantLiffUrl,
  getLiffId,
  LIFF_BASE_URL,
  LiffConfigError,
} from './liff-config.js';
import { LineMessagingError, type LineMessage, type pushMessage } from './line-messaging.js';

const MAX_LINE_URI_LENGTH = 1000;

const dateFormat = new Intl.DateTimeFormat('ja-JP', {
  dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Tokyo',
});

export function formatRefillTime(startAt: Date): string {
  return dateFormat.format(startAt);
}

export function buildRefillApplyUri(
  tenantId: string,
  slotId: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  return buildTenantLiffUrl(tenantId, { view: 'apply', slotId }, env);
}

export function buildRefillFlexStopUri(
  tenantId: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const liffId = getLiffId(tenantId, env);
  return `${LIFF_BASE_URL}/${liffId}?flex=stop`;
}

function deriveFlexStopUriFromApplyUri(applyUri: string): string | undefined {
  try {
    const parsed = new URL(applyUri);
    const derived = `${parsed.origin}${parsed.pathname}?flex=stop`;
    return isValidFlexUri(derived) ? derived : undefined;
  } catch {
    return undefined;
  }
}

function isValidFlexUri(uri: unknown): uri is string {
  return (
    typeof uri === 'string' &&
    uri.length > 0 &&
    uri.length <= MAX_LINE_URI_LENGTH &&
    uri.startsWith(`${LIFF_BASE_URL}/`)
  );
}

function describeError(error: unknown): { kind: string } {
  if (error instanceof LiffConfigError) {
    return { kind: error.kind };
  }
  if (error instanceof LineMessagingError) {
    return { kind: error.kind };
  }
  if (error instanceof Error) {
    return { kind: error.name || 'Error' };
  }
  return { kind: 'unknown' };
}

function isRetryableLinePushError(error: unknown): boolean {
  if (error instanceof LineMessagingError) {
    if (error.kind === 'timeout' || error.kind === 'network') return true;
    if (error.kind === 'http') {
      return error.status === 429 || (typeof error.status === 'number' && error.status >= 500);
    }
    return false;
  }
  if (typeof error === 'object' && error !== null) {
    const record = error as { retryable?: unknown; status?: unknown; code?: unknown };
    if (record.retryable === true) return true;
    if (typeof record.status === 'number' && (record.status === 429 || record.status >= 500)) return true;
    if (record.code === 'ETIMEDOUT' || record.code === 'ECONNRESET' || record.code === 'EAI_AGAIN') return true;
  }
  return false;
}

function isExplicitRateLimit429Error(error: unknown): boolean {
  if (error instanceof LineMessagingError) {
    return error.kind === 'http' && error.status === 429;
  }
  if (typeof error === 'object' && error !== null) {
    const record = error as { status?: unknown };
    return record.status === 429;
  }
  return false;
}

function isLeaseExpiredError(error: unknown): boolean {
  return error instanceof Error && error.message === 'Refill dispatch lease expired';
}

function isDispatchLeaseActiveError(error: unknown): boolean {
  return error instanceof Error && error.message === 'Refill dispatch lease active';
}

function earliestDeliveryAnchorMs(dispatch: RefillDispatch): number | undefined {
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

export function buildRefillOfferCard(
  startAt: Date,
  slotDuration: number,
  applyUri: string,
  recipient: RefillRecipient,
  options?: { flexStopUri?: string },
): LineMessage {
  const action = { type: 'uri', label: 'この枠に応募する', uri: applyUri };
  const isFlex = recipient.source === 'flex';
  const bandLabel = recipient.band ? FLEX_WAITLIST_BAND_LABELS[recipient.band] : undefined;
  const flexNoticeText = isFlex
    ? (bandLabel ? `ゆる登録（${bandLabel}）からのご案内です` : 'ゆる登録からのご案内です')
    : undefined;
  const flexStopUri = isFlex && isValidFlexUri(options?.flexStopUri) ? options.flexStopUri : undefined;

  const bodyContents: Record<string, unknown>[] = [
    ...(flexNoticeText
      ? [{ type: 'text', text: flexNoticeText, size: 'xs', color: '#666666', wrap: true }]
      : []),
    { type: 'text', text: `${formatRefillTime(startAt)}（${slotDuration}分）` },
    { type: 'text', text: recipient.menuName, wrap: true },
    { type: 'button', action },
    ...(flexStopUri
      ? [{
          type: 'button',
          style: 'link',
          height: 'sm',
          action: {
            type: 'uri',
            label: 'この案内を止める',
            uri: flexStopUri,
          },
        }]
      : []),
  ];

  return {
    type: 'flex',
    altText: 'キャンセル待ちの空き枠が出ました',
    contents: {
      type: 'bubble',
      body: {
        type: 'box', layout: 'vertical', spacing: 'sm',
        contents: bodyContents,
      },
    },
  };
}

function retryKey(dispatchId: string, userId: string, claimJstDate?: string): string {
  const payload = claimJstDate !== undefined ? [dispatchId, userId, claimJstDate] : [dispatchId, userId];
  const bytes = createHash('sha256').update(JSON.stringify(payload)).digest();
  // LINE requires a UUID. Keep the key stable if delivery resumes after a crash,
  // and unique per claimJstDate for flex notifications so 409 maps unambiguously to one JST date.
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.subarray(0, 16).toString('hex');
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
}

async function collectExcludedUsersForSlot(
  store: FirestoreAdapter,
  tenantId: string,
  slotId: string,
  currentDispatchId?: string,
  slot?: Slot,
): Promise<{ excluded: Set<string>; maxBatchNumber: number; applications: StoredApplication[] }> {
  const [priorDispatches, applications] = await Promise.all([
    store.listRefillDispatchesBySlot(tenantId, slotId),
    store.listApplicationsBySlot(tenantId, slotId),
  ]);
  const excluded = new Set<string>();
  let maxBatchNumber = slot?.refillBatchSequence ?? 0;
  for (const dispatch of priorDispatches) {
    maxBatchNumber = Math.max(maxBatchNumber, dispatch.batchNumber ?? 1);
    if (dispatch.id === currentDispatchId) continue;
    for (const userId of dispatch.notifiedUserIds) excluded.add(userId);
    for (const userId of dispatch.failedUserIds) excluded.add(userId);
    for (const recipient of dispatch.recipients) {
      if (recipient.pushAttempted === true || recipient.permanentFailed === true) {
        excluded.add(recipient.userId);
      }
    }
  }
  for (const application of applications) {
    excluded.add(application.userId);
  }
  return { excluded, maxBatchNumber, applications };
}

interface SelectedRefillCandidates {
  source: RefillNotificationSource;
  band?: FlexWaitlistBand;
  recipients: RefillRecipient[];
}

async function checkSlotOpenWithoutActiveApplications(
  store: FirestoreAdapter,
  tenantId: string,
  slotId: string,
  currentNow: Date,
): Promise<
  | { ok: true; slot: Slot & { startAt: Date }; durationMinutes: number }
  | { ok: false; reason: 'slot_unavailable' | 'has_active_application' }
> {
  const [slot, applications] = await Promise.all([
    store.getSlot(tenantId, slotId),
    store.listApplicationsBySlot(tenantId, slotId),
  ]);
  const durationMinutes = effectiveSlotDuration(slot);
  if (slot?.status !== 'open' || !hasRefillLeadTime(slot.startAt, currentNow) || durationMinutes === undefined) {
    return { ok: false, reason: 'slot_unavailable' };
  }
  const hasActive = slot.reviewingApplicationId !== undefined
    || applications.some((a) => a.status === 'reviewing' || a.status === 'queued' || a.status === 'approved');
  if (hasActive) {
    return { ok: false, reason: 'has_active_application' };
  }
  return { ok: true, slot: slot as Slot & { startAt: Date }, durationMinutes };
}

async function revalidateFlexRecipient(
  store: FirestoreAdapter,
  {
    tenantId,
    slotId,
    targetDate,
    band,
    slotDuration,
    ignoreDurationFilter = false,
    userId,
    currentNow,
  }: {
    tenantId: string;
    slotId: string;
    targetDate: string;
    band: FlexWaitlistBand;
    slotDuration: number;
    ignoreDurationFilter?: boolean;
    userId: string;
    currentNow: Date;
  },
): Promise<RefillRecipient | null> {
  const [flex, profile, waitlists] = await Promise.all([
    store.getFlexWaitlist(tenantId, userId, currentNow),
    store.getWaitlistProfile(tenantId, userId),
    store.listWaitlistsByUser(tenantId, userId, { status: 'waiting' }),
  ]);
  if (!flex || !flex.bands.includes(band)) return null;
  if (!profile) return null;
  if (waitlists.some((w) => w.slotId === slotId || w.targetDate === targetDate)) return null;
  if (profile.menuId !== undefined) {
    const menu = await store.getMenu(tenantId, profile.menuId);
    if (!isMenuEligibleForSlot(menu, slotDuration, ignoreDurationFilter)) return null;
    return { userId, menuId: profile.menuId, menuName: menu.name.trim(), source: 'flex', band };
  }
  const menus = await store.listMenus(tenantId);
  if (menus.some((m) => isBookableMenu(m))) return null;
  const freeLabel = profile.freeTextMenu?.trim();
  if (!freeLabel) return null;
  return { userId, menuId: '', menuName: freeLabel, source: 'flex', band };
}

async function revalidateDateRecipient(
  store: FirestoreAdapter,
  {
    tenantId,
    slotDuration,
    ignoreDurationFilter = false,
    recipient,
  }: {
    tenantId: string;
    slotDuration: number;
    ignoreDurationFilter?: boolean;
    recipient: RefillRecipient;
  },
): Promise<RefillRecipient | null> {
  if (!recipient.menuId) return recipient;
  const menu = await store.getMenu(tenantId, recipient.menuId);
  if (!isMenuEligibleForSlot(menu, slotDuration, ignoreDurationFilter)) return null;
  return { ...recipient, menuName: menu.name.trim() };
}

async function resolveCachedMenu(
  store: FirestoreAdapter,
  tenantId: string,
  menuId: string,
  menuCache: Map<string, Menu | undefined>,
): Promise<Menu | undefined> {
  if (menuCache.has(menuId)) {
    return menuCache.get(menuId);
  }
  const menu = await store.getMenu(tenantId, menuId);
  menuCache.set(menuId, menu);
  return menu;
}

async function collectEligibleDateRecipients(
  store: FirestoreAdapter,
  {
    tenantId,
    slotId,
    targetDate,
    slotDuration,
    ignoreDurationFilter = false,
    excluded,
    limit,
    menuCache = new Map<string, Menu | undefined>(),
  }: {
    tenantId: string;
    slotId?: string;
    targetDate: string;
    slotDuration: number;
    ignoreDurationFilter?: boolean;
    excluded: ReadonlySet<string>;
    limit: number;
    menuCache?: Map<string, Menu | undefined>;
  },
): Promise<RefillRecipient[]> {
  const excludeUserIds = [...excluded];
  const matching = await store.listMatchingWaitlists(tenantId, {
    ...(slotId !== undefined && { slotId }),
    targetDate,
    slotDurationMinutes: slotDuration,
    ...(ignoreDurationFilter && { ignoreDurationFilter: true }),
    ...(excludeUserIds.length > 0 && { excludeUserIds }),
  });

  const dateRecipients: RefillRecipient[] = [];
  const seen = new Set<string>();
  for (const { userId, menuId, freeTextMenu } of matching) {
    if (!userId || seen.has(userId)) continue;
    if (menuId !== undefined) {
      const menu = await resolveCachedMenu(store, tenantId, menuId, menuCache);
      if (!isMenuEligibleForSlot(menu, slotDuration, ignoreDurationFilter)) continue;
      dateRecipients.push({ userId, menuId, menuName: menu.name.trim(), source: 'date' });
    } else {
      const label = freeTextMenu?.trim();
      if (!label) continue;
      dateRecipients.push({ userId, menuId: '', menuName: label, source: 'date' });
    }
    seen.add(userId);
    if (dateRecipients.length >= limit) break;
  }
  return dateRecipients;
}

async function collectEligibleFlexRecipients(
  store: FirestoreAdapter,
  {
    tenantId,
    slotId,
    startAt,
    targetDate,
    slotDuration,
    ignoreDurationFilter = false,
    excluded,
    seen = new Set<string>(),
    limit,
    currentNow,
    activeFlex: preloadedActiveFlex,
    dateWaitlistUserIds: preloadedDateUserIds,
    menus: preloadedMenus,
    menuCache,
    profileCache = new Map<string, WaitlistProfile | undefined>(),
    dailyNotifiedCache = new Map<string, boolean>(),
  }: {
    tenantId: string;
    slotId?: string;
    startAt: Date;
    targetDate: string;
    slotDuration: number;
    ignoreDurationFilter?: boolean;
    excluded: ReadonlySet<string>;
    seen?: Set<string>;
    limit: number;
    currentNow: Date;
    activeFlex?: FlexWaitlist[];
    dateWaitlistUserIds?: string[];
    menus?: StoredMenu[];
    menuCache?: Map<string, Menu | undefined>;
    profileCache?: Map<string, WaitlistProfile | undefined>;
    dailyNotifiedCache?: Map<string, boolean>;
  },
): Promise<{ band: FlexWaitlistBand; recipients: RefillRecipient[] }> {
  const band = classifyFlexWaitlistBand(startAt);
  const activeFlex = preloadedActiveFlex ?? await store.listActiveFlexWaitlistsByBand(tenantId, band, currentNow);
  if (activeFlex.length === 0) {
    return { band, recipients: [] };
  }

  const [dateWaitlistUserIds, menus] = await Promise.all([
    preloadedDateUserIds !== undefined
      ? Promise.resolve(preloadedDateUserIds)
      : store.listWaitingUserIdsByDate(tenantId, { targetDate, ...(slotId !== undefined && { slotId }) }),
    preloadedMenus !== undefined
      ? Promise.resolve(preloadedMenus)
      : store.listMenus(tenantId),
  ]);
  const dateUserSet = new Set(dateWaitlistUserIds);
  const resolvedMenuCache = menuCache ?? new Map<string, Menu | undefined>();
  for (const menu of menus) {
    if (!resolvedMenuCache.has(menu.id)) {
      resolvedMenuCache.set(menu.id, menu);
    }
  }
  const hasStoreMenus = menus.some((menu) => isBookableMenu(menu));
  const todayJst = jstDateString(currentNow);
  const localSeen = new Set(seen);

  const flexRecipients: RefillRecipient[] = [];
  for (const record of activeFlex) {
    const { userId } = record;
    if (!userId || localSeen.has(userId)) continue;
    if (record.expiresAt.getTime() <= currentNow.getTime()) continue;
    if (excluded.has(userId)) continue;
    if (dateUserSet.has(userId)) continue;
    if (record.lastNotifiedJstDate === todayJst) continue;
    const dailyCacheKey = `${todayJst}\0${userId}`;
    let hasDaily = dailyNotifiedCache.get(dailyCacheKey);
    if (hasDaily === undefined) {
      hasDaily = await store.hasFlexDailyNotification(tenantId, userId, todayJst);
      dailyNotifiedCache.set(dailyCacheKey, hasDaily);
    }
    if (hasDaily) continue;

    let profile = profileCache.get(userId);
    if (!profileCache.has(userId)) {
      profile = await store.getWaitlistProfile(tenantId, userId);
      profileCache.set(userId, profile);
    }
    if (!profile) continue;
    if (profile.menuId !== undefined) {
      const menu = await resolveCachedMenu(store, tenantId, profile.menuId, resolvedMenuCache);
      if (!isMenuEligibleForSlot(menu, slotDuration, ignoreDurationFilter)) continue;
      flexRecipients.push({
        userId,
        menuId: profile.menuId,
        menuName: menu.name.trim(),
        source: 'flex',
        band,
      });
    } else {
      if (hasStoreMenus) continue;
      const freeLabel = profile.freeTextMenu?.trim();
      if (!freeLabel) continue;
      flexRecipients.push({
        userId,
        menuId: '',
        menuName: freeLabel,
        source: 'flex',
        band,
      });
    }
    localSeen.add(userId);
    if (flexRecipients.length >= limit) break;
  }

  return { band, recipients: flexRecipients };
}

export const DEFAULT_REFILL_NOTIFY_LIMIT = 3;

export function resolveRefillNotifyLimit(
  override?: number,
  env: NodeJS.ProcessEnv = process.env,
): number {
  const rawLimit = env.REFILL_NOTIFY_LIMIT?.trim();
  const resolved = override ?? (rawLimit ? Number(rawLimit) : DEFAULT_REFILL_NOTIFY_LIMIT);
  if (!Number.isSafeInteger(resolved) || resolved < 1) {
    throw new Error('REFILL_NOTIFY_LIMIT must be a positive integer');
  }
  return resolved;
}

export interface PreviewSlotRefillRecipientsInput {
  tenantId: string;
  startAt: Date;
  slotDurationMinutes: number;
  ignoreDurationFilter?: boolean;
  slotId?: string;
  now?: Date;
  limit?: number;
  leadMinutes?: number;
  escalationDelayMinutes?: number;
  env?: NodeJS.ProcessEnv;
}

export interface SlotRefillRecipientPreview {
  dateWaitlistCount: number;
  flexWaitlistCount: number;
  totalEligibleCount: number;
  totalAllWaitlistCount: number;
  ignoreDurationFilter: boolean;
}

export async function previewSlotRefillRecipients(
  store: FirestoreAdapter,
  {
    tenantId,
    startAt,
    slotDurationMinutes,
    ignoreDurationFilter = false,
    slotId,
    now = new Date(),
    limit,
    leadMinutes = REFILL_LEAD_MINUTES,
    escalationDelayMinutes,
    env = process.env,
  }: PreviewSlotRefillRecipientsInput,
): Promise<SlotRefillRecipientPreview> {
  assertTenantId(tenantId);
  if (!(startAt instanceof Date) || !Number.isFinite(startAt.getTime())) {
    throw new TypeError('startAt must be a valid Date');
  }
  if (!isDuration(slotDurationMinutes)) {
    throw new TypeError('slotDurationMinutes must be a positive integer');
  }
  if (typeof ignoreDurationFilter !== 'boolean') {
    throw new TypeError('ignoreDurationFilter must be a boolean');
  }
  if (!(now instanceof Date) || !Number.isFinite(now.getTime())) {
    throw new TypeError('now must be a valid Date');
  }
  if (!Number.isSafeInteger(leadMinutes) || leadMinutes < 1) {
    throw new TypeError('leadMinutes must be a positive integer');
  }
  const resolvedLimit = resolveRefillNotifyLimit(limit, env);

  const delayMinutes = resolveRefillEscalationDelayMinutes(escalationDelayMinutes, env);
  const escalationDelayMs = delayMinutes * 60_000;
  const cutoffAtMs = slotAutoCloseAt(startAt, leadMinutes).getTime();
  const nowMs = now.getTime();
  if (nowMs >= cutoffAtMs) {
    return {
      dateWaitlistCount: 0,
      flexWaitlistCount: 0,
      totalEligibleCount: 0,
      totalAllWaitlistCount: 0,
      ignoreDurationFilter,
    };
  }

  const targetDate = refillTargetDate(startAt);
  const band = classifyFlexWaitlistBand(startAt);
  const [menus, dateWaitlistUserIds, activeFlex] = await Promise.all([
    store.listMenus(tenantId),
    store.listWaitingUserIdsByDate(tenantId, { targetDate, ...(slotId !== undefined && { slotId }) }),
    store.listActiveFlexWaitlistsByBand(tenantId, band, now),
  ]);
  const menuCache = new Map<string, Menu | undefined>(menus.map((menu) => [menu.id, menu]));
  const profileCache = new Map<string, WaitlistProfile | undefined>();
  const dailyNotifiedCache = new Map<string, boolean>();
  const hasAnyActiveFlexCache = new Map<number, boolean>();
  const emptyExcluded = new Set<string>();

  const hasActiveFlexAt = async (atMs: number): Promise<boolean> => {
    const cached = hasAnyActiveFlexCache.get(atMs);
    if (cached !== undefined) return cached;
    const active = await store.hasAnyActiveFlexWaitlist(tenantId, new Date(atMs));
    hasAnyActiveFlexCache.set(atMs, active);
    return active;
  };

  const simulateForFilter = async (
    filterIgnoreDuration: boolean,
  ): Promise<{ dateWaitlistCount: number; flexWaitlistCount: number }> => {
    const eligibleDateRecipients = await collectEligibleDateRecipients(store, {
      tenantId,
      ...(slotId !== undefined && { slotId }),
      targetDate,
      slotDuration: slotDurationMinutes,
      ignoreDurationFilter: filterIgnoreDuration,
      excluded: emptyExcluded,
      limit: Number.POSITIVE_INFINITY,
      menuCache,
    });

    const seen = new Set<string>();
    let dateWaitlistCount = 0;
    let flexWaitlistCount = 0;
    let batchTimeMs = nowMs;
    let batchIndex = 0;

    // Date-waitlist batches: consume up to resolvedLimit recipients per batch until cutoff.
    // Batch 2+ (batchIndex >= 1) requires at least one active flex waitlist in the store at
    // batchTime, matching createRefillEscalationProcessor's `no_active_flex_waitlist` guard.
    let dateOffset = 0;
    while (dateOffset < eligibleDateRecipients.length && batchTimeMs < cutoffAtMs) {
      if (batchIndex >= 1 && !(await hasActiveFlexAt(batchTimeMs))) {
        return { dateWaitlistCount, flexWaitlistCount };
      }
      const batchEnd = Math.min(eligibleDateRecipients.length, dateOffset + resolvedLimit);
      for (let i = dateOffset; i < batchEnd; i++) {
        seen.add(eligibleDateRecipients[i]!.userId);
      }
      dateWaitlistCount += batchEnd - dateOffset;
      dateOffset = batchEnd;
      batchIndex += 1;
      batchTimeMs += escalationDelayMs;
    }

    // Flex-waitlist batches: evaluate expiresAt and JST daily cap at each batch's actual batchTime.
    while (batchTimeMs < cutoffAtMs) {
      if (batchIndex >= 1 && !(await hasActiveFlexAt(batchTimeMs))) {
        break;
      }
      const { recipients: flexBatch } = await collectEligibleFlexRecipients(store, {
        tenantId,
        ...(slotId !== undefined && { slotId }),
        startAt,
        targetDate,
        slotDuration: slotDurationMinutes,
        ignoreDurationFilter: filterIgnoreDuration,
        excluded: emptyExcluded,
        seen,
        limit: resolvedLimit,
        currentNow: new Date(batchTimeMs),
        activeFlex,
        dateWaitlistUserIds,
        menus,
        menuCache,
        profileCache,
        dailyNotifiedCache,
      });
      if (flexBatch.length === 0) break;
      for (const recipient of flexBatch) {
        seen.add(recipient.userId);
      }
      flexWaitlistCount += flexBatch.length;
      batchIndex += 1;
      batchTimeMs += escalationDelayMs;
    }

    return { dateWaitlistCount, flexWaitlistCount };
  };

  const allCounts = await simulateForFilter(true);
  const totalAllWaitlistCount = allCounts.dateWaitlistCount + allCounts.flexWaitlistCount;

  if (ignoreDurationFilter) {
    return {
      dateWaitlistCount: allCounts.dateWaitlistCount,
      flexWaitlistCount: allCounts.flexWaitlistCount,
      totalEligibleCount: totalAllWaitlistCount,
      totalAllWaitlistCount,
      ignoreDurationFilter: true,
    };
  }

  const filteredCounts = await simulateForFilter(false);
  return {
    dateWaitlistCount: filteredCounts.dateWaitlistCount,
    flexWaitlistCount: filteredCounts.flexWaitlistCount,
    totalEligibleCount: filteredCounts.dateWaitlistCount + filteredCounts.flexWaitlistCount,
    totalAllWaitlistCount,
    ignoreDurationFilter: false,
  };
}

async function selectRefillCandidates(
  store: FirestoreAdapter,
  {
    tenantId,
    slotId,
    startAt,
    slotDuration,
    ignoreDurationFilter = false,
    excluded,
    limit,
    flexLimit = limit,
    currentNow,
  }: {
    tenantId: string;
    slotId: string;
    startAt: Date;
    slotDuration: number;
    ignoreDurationFilter?: boolean;
    excluded: ReadonlySet<string>;
    limit: number;
    flexLimit?: number;
    currentNow: Date;
  },
): Promise<SelectedRefillCandidates> {
  const targetDate = refillTargetDate(startAt);
  const menuCache = new Map<string, Menu | undefined>();
  const dateRecipients = await collectEligibleDateRecipients(store, {
    tenantId,
    slotId,
    targetDate,
    slotDuration,
    ignoreDurationFilter,
    excluded,
    limit,
    menuCache,
  });

  if (dateRecipients.length > 0) {
    return { source: 'date', recipients: dateRecipients };
  }

  const { band, recipients: flexRecipients } = await collectEligibleFlexRecipients(store, {
    tenantId,
    slotId,
    startAt,
    targetDate,
    slotDuration,
    ignoreDurationFilter,
    excluded,
    limit: flexLimit,
    currentNow,
    menuCache,
  });

  return { source: 'flex', band, recipients: flexRecipients };
}

export function createWaitlistRefill({
  getStore,
  push,
  enqueueEscalation,
  escalationDelayMinutes,
  now = () => new Date(),
  env = process.env,
  limit: rawLimit,
  resolveApplyUri,
  resolveFlexStopUri,
  logError = console.error,
}: {
  getStore: () => FirestoreAdapter;
  push: typeof pushMessage;
  enqueueEscalation?: (input: EnqueueRefillEscalationInput) => Promise<void>;
  escalationDelayMinutes?: number;
  now?: () => Date;
  env?: NodeJS.ProcessEnv;
  limit?: number;
  resolveApplyUri?: (tenantId: string, slotId: string) => string;
  resolveFlexStopUri?: (tenantId: string) => string;
  logError?: (message: string) => void;
}) {
  const limit = resolveRefillNotifyLimit(rawLimit, env);
  const delayMinutes = resolveRefillEscalationDelayMinutes(escalationDelayMinutes, env);
  return async (input: RefillTask): Promise<'busy' | 'retry' | void> => {
    const { tenantId, slotId, batchNumber } = input;
    const resolvedBatchNumber = batchNumber ?? 1;
    if (!Number.isSafeInteger(resolvedBatchNumber) || resolvedBatchNumber < 1) {
      throw new TypeError('batchNumber must be a positive integer');
    }
    const store = getStore();
    const dispatchId = refillTaskId({ tenantId, slotId, batchNumber: resolvedBatchNumber });

    const finalizePendingEscalation = async (
      dispatchLeaseUntil: Date,
      scheduleTime: Date,
      dispatchLeaseId?: string,
      scheduleAtMs?: number,
    ): Promise<'retry' | void> => {
      const [latestDispatch, liveCheck, slotDispatches] = await Promise.all([
        store.getRefillDispatch(tenantId, dispatchId),
        checkSlotOpenWithoutActiveApplications(store, tenantId, slotId, now()),
        store.listRefillDispatchesBySlot(tenantId, slotId),
      ]);
      if (!latestDispatch || !latestDispatch.escalationPending) return;
      const hasNewerBatch = slotDispatches.some((d) => (d.batchNumber ?? 1) > resolvedBatchNumber)
        || (liveCheck.ok && (liveCheck.slot.refillBatchSequence ?? 0) > resolvedBatchNumber);
      if (latestDispatch.superseded === true || !liveCheck.ok || hasNewerBatch) {
        try {
          await store.updateRefillDispatch(tenantId, dispatchId, dispatchLeaseUntil, {
            clearEscalationPending: true,
            ...(dispatchLeaseId !== undefined && { leaseId: dispatchLeaseId }),
          });
        } catch (error) {
          if (isStaleE2eEpochError(error)) throw error;
          if (!isLeaseExpiredError(error)) throw error;
        }
        return;
      }
      if (enqueueEscalation) {
        const effectiveScheduleAtMs = scheduleAtMs ?? latestDispatch.escalationScheduleAtMs;
        try {
          await enqueueEscalation({
            tenantId,
            slotId,
            batchNumber: resolvedBatchNumber,
            scheduleTime,
            ...(effectiveScheduleAtMs !== undefined && { scheduleAtMs: effectiveScheduleAtMs }),
            delayMinutes,
          });
        } catch (error) {
          logError(JSON.stringify({
            event: 'waitlist_refill_escalation_schedule_failed',
            tenantId,
            slotId,
            batchNumber: resolvedBatchNumber,
            ...describeError(error),
          }));
          try {
            await store.updateRefillDispatch(tenantId, dispatchId, dispatchLeaseUntil, {
              releaseLease: true,
              ...(dispatchLeaseId !== undefined && { leaseId: dispatchLeaseId }),
            });
          } catch {
            // Lease will expire naturally if release fails.
          }
          return 'retry';
        }
      }
      try {
        await store.updateRefillDispatch(tenantId, dispatchId, dispatchLeaseUntil, {
          escalationEnqueued: true,
          ...(dispatchLeaseId !== undefined && { leaseId: dispatchLeaseId }),
        });
      } catch (error) {
        if (isStaleE2eEpochError(error)) throw error;
        if (isLeaseExpiredError(error)) {
          const after = await store.getRefillDispatch(tenantId, dispatchId);
          if (!after || !after.escalationPending || after.superseded === true) return;
        }
        throw error;
      }
    };

    const reserveAndEnqueuePartialEscalation = async (
      dispatchLeaseUntil: Date,
      dispatchLeaseId?: string,
      freshAccepted?: { userId: string; acceptedAtMs: number }[],
    ): Promise<'enqueued' | 'already_enqueued' | 'enqueue_failed' | 'skipped'> => {
      if (!enqueueEscalation) return 'skipped';
      const scheduleAt = new Date(now().getTime() + delayMinutes * 60_000);
      const taskId = refillEscalationTaskId({ tenantId, slotId, batchNumber: resolvedBatchNumber });
      let reserved: ReserveRefillDispatchEscalationResult;
      try {
        reserved = await store.reserveRefillDispatchEscalation(tenantId, {
          dispatchId,
          slotId,
          batchNumber: resolvedBatchNumber,
          leaseUntil: dispatchLeaseUntil,
          ...(dispatchLeaseId !== undefined && { leaseId: dispatchLeaseId }),
          escalation: { scheduleAt, taskId, delayMinutes },
          ...(freshAccepted && freshAccepted.length > 0 && { freshAccepted }),
        });
      } catch (error) {
        if (isStaleE2eEpochError(error)) throw error;
        logError(JSON.stringify({
          event: 'waitlist_refill_escalation_schedule_failed',
          tenantId,
          slotId,
          batchNumber: resolvedBatchNumber,
          ...describeError(error),
        }));
        return 'skipped';
      }
      if (!reserved.reserved) {
        return reserved.reason === 'already_enqueued' ? 'already_enqueued' : 'skipped';
      }
      try {
        await enqueueEscalation({
          tenantId,
          slotId,
          batchNumber: resolvedBatchNumber,
          scheduleTime: reserved.scheduleAt,
          ...(reserved.scheduleAtMs !== undefined && { scheduleAtMs: reserved.scheduleAtMs }),
          delayMinutes,
        });
      } catch (error) {
        logError(JSON.stringify({
          event: 'waitlist_refill_escalation_schedule_failed',
          tenantId,
          slotId,
          batchNumber: resolvedBatchNumber,
          ...describeError(error),
        }));
        return 'enqueue_failed';
      }
      try {
        await store.updateRefillDispatch(tenantId, dispatchId, dispatchLeaseUntil, {
          escalationEnqueued: true,
          keepOpen: true,
          ...(dispatchLeaseId !== undefined && { leaseId: dispatchLeaseId }),
        });
      } catch (error) {
        if (isStaleE2eEpochError(error)) throw error;
        if (!isLeaseExpiredError(error)) {
          logError(JSON.stringify({
            event: 'waitlist_refill_dispatch_update_failed',
            tenantId,
            slotId,
            ...describeError(error),
          }));
        }
      }
      return 'enqueued';
    };

    const releaseLeaseBestEffort = async (leaseUntil: Date, leaseId?: string): Promise<void> => {
      try {
        await store.updateRefillDispatch(tenantId, dispatchId, leaseUntil, {
          releaseLease: true,
          ...(leaseId !== undefined && { leaseId }),
        });
      } catch {
        // Lease will expire naturally if release fails.
      }
    };

    const releaseDailyOrThrow = async (
      userId: string,
      jstDate: string,
      lineRetryKey: string,
      leaseUntil: Date,
      options: { allowPushAttempted?: boolean; leaseId?: string } = {},
    ): Promise<void> => {
      try {
        await store.releaseFlexDailyNotificationClaim(tenantId, {
          userId,
          jstDate,
          dispatchId,
          retryKey: lineRetryKey,
          leaseUntil,
          ...(options.leaseId !== undefined && { leaseId: options.leaseId }),
          now: now(),
          ...(options.allowPushAttempted && { allowPushAttempted: true }),
        });
      } catch (error) {
        logError(JSON.stringify({
          event: 'waitlist_refill_release_flex_claim_failed',
          tenantId,
          slotId,
          ...describeError(error),
        }));
        await releaseLeaseBestEffort(leaseUntil, options.leaseId);
        throw error;
      }
    };

    const convergeNotifiedFlexClaims = async (
      leasedDispatch: RefillDispatch,
      options: { throwOnError?: boolean } = {},
    ): Promise<boolean> => {
      const notifiedSet = new Set(leasedDispatch.notifiedUserIds);
      if (notifiedSet.size === 0) return true;
      let ok = true;
      const fallbackJstDate = jstDateString(now());
      for (const recipient of leasedDispatch.recipients) {
        if (!notifiedSet.has(recipient.userId)) continue;
        const source = recipient.source ?? leasedDispatch.source ?? 'date';
        if (source !== 'flex') continue;
        const claimJstDate = recipient.claimedJstDate ?? fallbackJstDate;
        const lineRetryKey = recipient.retryKey ?? retryKey(dispatchId, recipient.userId, claimJstDate);
        try {
          await store.confirmFlexDailyNotificationSent(tenantId, {
            userId: recipient.userId,
            jstDate: claimJstDate,
            dispatchId,
            retryKey: lineRetryKey,
            now: now(),
          });
        } catch (error) {
          logError(JSON.stringify({
            event: 'waitlist_refill_mark_flex_notified_failed',
            tenantId,
            slotId,
            ...describeError(error),
          }));
          if (options.throwOnError) {
            await releaseLeaseBestEffort(leasedDispatch.leaseUntil, leasedDispatch.leaseId);
            throw error;
          }
          ok = false;
        }
      }
      return ok;
    };

    const cleanupInterruptedDispatch = async (
      leasedDispatch: RefillDispatch,
      reason: 'has_active_application' | 'slot_unavailable',
    ): Promise<'closed' | 'paused' | 'retry'> => {
      const latest = await store.getRefillDispatch(tenantId, dispatchId);
      if (
        !latest
        || latest.dispatchedAt
        || (leasedDispatch.leaseId !== undefined && latest.leaseId !== leasedDispatch.leaseId)
      ) {
        // Dispatch was already superseded/finalized or lease taken by a newer worker: exit harmlessly.
        return 'closed';
      }
      // Only converge recipients confirmed as sent (notifiedUserIds).
      // Never write owned_sent/lastNotifiedJstDate for uncertain pushAttempted && !sent && !permanentFailed recipients;
      // leaving their claim as owned_pending preserves at-most-once protection without false sent attribution.
      await convergeNotifiedFlexClaims(
        { ...latest, leaseUntil: leasedDispatch.leaseUntil, leaseId: leasedDispatch.leaseId },
        { throwOnError: true },
      );
      const notifiedSet = new Set(latest.notifiedUserIds);
      const failedSet = new Set(latest.failedUserIds);
      const fallbackJstDate = jstDateString(now());
      for (const recipient of latest.recipients) {
        if (notifiedSet.has(recipient.userId)) continue;
        const source = recipient.source ?? latest.source ?? 'date';
        if (source !== 'flex') continue;
        // Ambiguous retry 4xx after prior 5xx must keep the single daily claim protected.
        const isReleasablePermanentFailed = recipient.permanentFailed === true
          && recipient.preserveClaimOnPermanentFailure !== true;
        const isUnattempted = !failedSet.has(recipient.userId)
          && recipient.pushAttempted !== true
          && recipient.permanentFailed !== true;
        // Unconfirmed AND (!pushAttempted || releasable permanentFailed): release single owned_pending claim (503 on error).
        // Unconfirmed AND (pushAttempted && !permanentFailed || preserveClaimOnPermanentFailure): leave owned_pending untouched.
        if (isReleasablePermanentFailed || isUnattempted) {
          const claimJstDate = recipient.claimedJstDate ?? fallbackJstDate;
          const lineRetryKey = recipient.retryKey ?? retryKey(dispatchId, recipient.userId, claimJstDate);
          await releaseDailyOrThrow(recipient.userId, claimJstDate, lineRetryKey, leasedDispatch.leaseUntil, {
            allowPushAttempted: isReleasablePermanentFailed,
            leaseId: leasedDispatch.leaseId,
          });
        }
      }
      const hasSameDayUnsettledPushAttempted = latest.recipients.some((r) => {
        if (r.pushAttempted !== true) return false;
        if (notifiedSet.has(r.userId) || failedSet.has(r.userId) || r.permanentFailed === true) return false;
        const source = r.source ?? latest.source ?? 'date';
        if (source === 'flex') {
          return r.claimedJstDate === undefined || r.claimedJstDate === fallbackJstDate;
        }
        return true;
      });
      let deferCloseForSupersededRetry = false;
      if (reason === 'has_active_application' && latest.superseded === true && hasSameDayUnsettledPushAttempted) {
        const liveSlot = await store.getSlot(tenantId, slotId);
        if (liveSlot?.status === 'open' && hasRefillLeadTime(liveSlot.startAt, now())) {
          deferCloseForSupersededRetry = true;
        }
      }
      const hasKeptRecipient = latest.notifiedUserIds.length > 0
        || latest.failedUserIds.length > 0
        || latest.recipients.some((r) => r.pushAttempted === true || r.permanentFailed === true);
      try {
        if (deferCloseForSupersededRetry) {
          await store.updateRefillDispatch(tenantId, dispatchId, leasedDispatch.leaseUntil, {
            trimRecipientsToProcessed: true,
            keepOpen: true,
            pausedForReview: true,
            ...(leasedDispatch.leaseId !== undefined && { leaseId: leasedDispatch.leaseId }),
          });
          // Re-check after committing pausedForReview: if the reviewing application already finished
          // right before pause committed (racing ahead of triggerNext), return 'retry' to settle immediately;
          // otherwise return 'paused' (HTTP 204) so Cloud Tasks max_attempts are never burned during review.
          const appsAfterPause = await store.listApplicationsBySlot(tenantId, slotId);
          const stillHasActiveApp = appsAfterPause.some(
            (a) => a.status === 'reviewing' || a.status === 'queued' || a.status === 'approved',
          );
          return stillHasActiveApp ? 'paused' : 'retry';
        }
        if (!hasKeptRecipient && reason === 'has_active_application') {
          await store.abortSuppressedRefillDispatch(
            tenantId,
            dispatchId,
            leasedDispatch.leaseUntil,
            slotId,
            resolvedBatchNumber,
            leasedDispatch.leaseId,
          );
        } else {
          await store.updateRefillDispatch(tenantId, dispatchId, leasedDispatch.leaseUntil, {
            trimRecipientsToProcessed: true,
            ...(leasedDispatch.leaseId !== undefined && { leaseId: leasedDispatch.leaseId }),
          });
        }
        return 'closed';
      } catch (error) {
        if (isLeaseExpiredError(error)) {
          const after = await store.getRefillDispatch(tenantId, dispatchId);
          if (!after || after.dispatchedAt) return 'closed';
        }
        await releaseLeaseBestEffort(leasedDispatch.leaseUntil, leasedDispatch.leaseId);
        throw error;
      }
    };

    let existing = await store.getRefillDispatch(tenantId, dispatchId);
    if (existing?.superseded === true) {
      // Reconcile any unsettled post-push outcomes recorded before an outage on a superseded dispatch.
      // Closed superseded dispatches never re-push; open superseded dispatches may continue only to
      // settle remaining pushAttempted=true recipients via their existing X-Line-Retry-Key.
      if (existing.notifiedUserIds.length > 0) {
        await convergeNotifiedFlexClaims(existing, { throwOnError: true });
      }
      const notifiedSet = new Set(existing.notifiedUserIds);
      const fallbackJstDate = jstDateString(now());
      let reconciledAny = false;
      for (const recipient of existing.recipients) {
        if (notifiedSet.has(recipient.userId)) continue;
        const source = recipient.source ?? existing.source ?? 'date';
        if (source !== 'flex') continue;
        const claimJstDate = recipient.claimedJstDate ?? fallbackJstDate;
        const lineRetryKey = recipient.retryKey ?? retryKey(dispatchId, recipient.userId, claimJstDate);
        if (recipient.permanentFailed === true) {
          if (recipient.preserveClaimOnPermanentFailure === true) continue;
          const changed = await store.reconcileSupersededPermanentFailure(tenantId, {
            dispatchId,
            userId: recipient.userId,
            flexDaily: { jstDate: claimJstDate, retryKey: lineRetryKey },
          });
          if (changed) reconciledAny = true;
        } else if (recipient.pushAttempted === true) {
          const changed = await store.reconcileSupersededSentFlexRecipient(tenantId, {
            dispatchId,
            userId: recipient.userId,
            flexDaily: { jstDate: claimJstDate, retryKey: lineRetryKey },
            now: now(),
          });
          if (changed) reconciledAny = true;
        }
      }
      if (existing.dispatchedAt && !existing.escalationPending) return;
      if (reconciledAny) {
        existing = await store.getRefillDispatch(tenantId, dispatchId);
        if (existing?.dispatchedAt && !existing.escalationPending) return;
      }
    }
    if (existing?.dispatchedAt && !existing.escalationPending) return;
    if (existing?.dispatchedAt && existing.escalationPending) {
      const leased = await store.acquireRefillDispatch(tenantId, dispatchId, {
        slotId,
        recipients: existing.recipients,
        batchNumber: resolvedBatchNumber,
      });
      if (leased === 'complete') return;
      if (leased === 'busy') return 'busy';
      if (typeof leased === 'string') return;
      const scheduleTime = leased.escalationScheduleAt
        ?? new Date((leased.dispatchedAt ?? now()).getTime() + delayMinutes * 60_000);
      return finalizePendingEscalation(
        leased.leaseUntil,
        scheduleTime,
        leased.leaseId,
        leased.escalationScheduleAtMs,
      );
    }

    const slot = await store.getSlot(tenantId, slotId);
    const slotDuration = effectiveSlotDuration(slot);
    const currentNow = now();
    if (slot?.status !== 'open' || !hasRefillLeadTime(slot.startAt, currentNow) || slotDuration === undefined) {
      if (existing && !existing.dispatchedAt) {
        const cleanupDispatch = await store.acquireRefillDispatch(tenantId, dispatchId, {
          slotId,
          recipients: existing.recipients,
          batchNumber: resolvedBatchNumber,
        });
        if (cleanupDispatch === 'busy') return 'busy';
        if (typeof cleanupDispatch === 'object' && !cleanupDispatch.dispatchedAt) {
          await cleanupInterruptedDispatch(cleanupDispatch, 'slot_unavailable');
        }
      }
      return;
    }

    let applyUri: string;
    try {
      applyUri = resolveApplyUri
        ? resolveApplyUri(tenantId, slotId)
        : buildRefillApplyUri(tenantId, slotId, env);
    } catch (error) {
      logError(JSON.stringify({
        event: 'waitlist_refill_liff_uri_failed',
        tenantId,
        slotId,
        ...describeError(error),
      }));
      return;
    }
    if (!isValidFlexUri(applyUri)) {
      logError(JSON.stringify({
        event: 'waitlist_refill_liff_uri_failed',
        tenantId,
        slotId,
        kind: 'invalid_uri',
      }));
      return;
    }

    let initialRecipients: RefillRecipient[] = [];
    let flexCandidatePool: RefillRecipient[] = [];
    let selectedSource: RefillNotificationSource | undefined;
    let selectedBand: FlexWaitlistBand | undefined;
    const needsCandidateSelection = !existing
      || (!existing.dispatchedAt && existing.superseded !== true && existing.recipients.length === 0);
    if (needsCandidateSelection) {
      const { excluded } = await collectExcludedUsersForSlot(store, tenantId, slotId, dispatchId, slot);
      const selected = await selectRefillCandidates(store, {
        tenantId,
        slotId,
        startAt: slot.startAt,
        slotDuration,
        ignoreDurationFilter: slot.ignoreDurationFilter === true,
        excluded,
        limit,
        flexLimit: Number.POSITIVE_INFINITY,
        currentNow,
      });
      if (selected.recipients.length > 0) {
        selectedSource = selected.source;
        selectedBand = selected.band;
        if (selected.source === 'flex') {
          flexCandidatePool = selected.recipients;
        } else {
          initialRecipients = selected.recipients;
        }
      }
    }

    const dispatch = await store.acquireRefillDispatch(tenantId, dispatchId, {
      slotId,
      recipients: initialRecipients,
      batchNumber: resolvedBatchNumber,
      ...(selectedSource !== undefined && { source: selectedSource }),
      ...(selectedBand !== undefined && { band: selectedBand }),
    }, {
      requireOpenWithoutActiveApplications: true,
      replaceEmptyRecipients: needsCandidateSelection,
    });
    if (dispatch === 'complete') return;
    if (dispatch === 'slot_unavailable' || dispatch === 'has_active_application') {
      const existingToCleanup = existing ?? await store.getRefillDispatch(tenantId, dispatchId);
      if (existingToCleanup && !existingToCleanup.dispatchedAt) {
        const cleanupDispatch = await store.acquireRefillDispatch(tenantId, dispatchId, {
          slotId,
          recipients: existingToCleanup.recipients,
          batchNumber: resolvedBatchNumber,
        });
        if (cleanupDispatch === 'busy') return 'busy';
        if (typeof cleanupDispatch === 'object' && !cleanupDispatch.dispatchedAt) {
          const cleanupResult = await cleanupInterruptedDispatch(cleanupDispatch, dispatch);
          if (cleanupResult === 'retry') return 'retry';
        }
      }
      return;
    }
    if (dispatch === 'busy') return 'busy';
    if (dispatch.dispatchedAt && dispatch.escalationPending) {
      const scheduleTime = dispatch.escalationScheduleAt
        ?? new Date(dispatch.dispatchedAt.getTime() + delayMinutes * 60_000);
      return finalizePendingEscalation(
        dispatch.leaseUntil,
        scheduleTime,
        dispatch.leaseId,
        dispatch.escalationScheduleAtMs,
      );
    }

    const isFreshFlexBatch = needsCandidateSelection
      && dispatch.recipients.length === 0
      && dispatch.source === 'flex'
      && flexCandidatePool.length > 0;
    const hasFlexRecipient = dispatch.source === 'flex'
      || flexCandidatePool.length > 0
      || dispatch.recipients.some((recipient) => recipient.source === 'flex');
    let flexStopUri: string | undefined;
    if (hasFlexRecipient) {
      try {
        flexStopUri = resolveFlexStopUri
          ? resolveFlexStopUri(tenantId)
          : resolveApplyUri
            ? deriveFlexStopUriFromApplyUri(applyUri)
            : buildRefillFlexStopUri(tenantId, env);
      } catch (error) {
        logError(JSON.stringify({
          event: 'waitlist_refill_flex_stop_uri_failed',
          tenantId,
          slotId,
          ...describeError(error),
        }));
      }
      if (flexStopUri !== undefined && !isValidFlexUri(flexStopUri)) {
        logError(JSON.stringify({
          event: 'waitlist_refill_flex_stop_uri_failed',
          tenantId,
          slotId,
          kind: 'invalid_uri',
        }));
        flexStopUri = undefined;
      }
    }

    let didDispatchOpenSlot = false;
    let interruptedReason: 'has_active_application' | 'slot_unavailable' | undefined;
    let hasRetryableFailure = false;
    const unsettledPushSuccesses: {
      userId: string;
      flexDaily?: { jstDate: string; retryKey: string };
      alreadyAccepted?: boolean;
      acceptedAt?: Date;
    }[] = [];
    const unsettledFreshAccepted = new Map<string, number>();
    let totalEffectiveRecipients = dispatch.recipients.length;
    let partialEscalationEnqueued = dispatch.escalationEnqueued === true;
    let partialEscalationAnchoredToNotified = dispatch.escalationEnqueued === true
      && dispatch.firstNotifiedAt !== undefined;

    const tryPreSchedulePartialEscalation = async (
      hasNotified = false,
      freshAccepted?: { userId: string; acceptedAtMs: number }[],
      forceReschedule = false,
    ): Promise<void> => {
      if (!enqueueEscalation || dispatch.superseded === true) {
        return;
      }
      const hasFreshAccepted = freshAccepted !== undefined && freshAccepted.length > 0;
      if (
        !forceReschedule
        && partialEscalationEnqueued
        && !hasFreshAccepted
        && (!hasNotified || partialEscalationAnchoredToNotified)
      ) {
        return;
      }
      const result = await reserveAndEnqueuePartialEscalation(
        dispatch.leaseUntil,
        dispatch.leaseId,
        freshAccepted,
      );
      if (result === 'enqueue_failed') {
        partialEscalationEnqueued = false;
      } else if (result === 'enqueued' || result === 'already_enqueued') {
        partialEscalationEnqueued = true;
        if (hasNotified && !hasFreshAccepted) {
          partialEscalationAnchoredToNotified = true;
        }
      }
    };

    const settleSupersededPushSuccess = async (
      entry: {
        userId: string;
        flexDaily?: { jstDate: string; retryKey: string };
        alreadyAccepted?: boolean;
        acceptedAt?: Date;
      },
    ): Promise<'settled' | 'stale_lease' | 'unsettled'> => {
      const { userId, flexDaily, alreadyAccepted, acceptedAt } = entry;
      for (let retry = 1; retry <= 2; retry++) {
        try {
          await store.recordRefillPushSucceeded(tenantId, {
            dispatchId,
            leaseUntil: dispatch.leaseUntil,
            ...(dispatch.leaseId !== undefined && { leaseId: dispatch.leaseId }),
            userId,
            ...(flexDaily && { flexDaily }),
            ...(alreadyAccepted !== undefined && { alreadyAccepted }),
            ...(acceptedAt !== undefined && { acceptedAt }),
            now: now(),
          });
          return 'settled';
        } catch (retryError) {
          if (isStaleE2eEpochError(retryError)) throw retryError;
          logError(JSON.stringify({
            event: 'waitlist_refill_dispatch_update_failed',
            tenantId,
            slotId,
            ...describeError(retryError),
          }));
          if (isLeaseExpiredError(retryError)) {
            return 'stale_lease';
          }
        }
      }
      let notifiedRecorded = false;
      try {
        await store.updateRefillDispatch(tenantId, dispatchId, dispatch.leaseUntil, {
          userId,
          failed: false,
          ...(alreadyAccepted !== undefined && { alreadyAccepted }),
          ...(acceptedAt !== undefined && { acceptedAt }),
          ...(dispatch.leaseId !== undefined && { leaseId: dispatch.leaseId }),
        });
        notifiedRecorded = true;
      } catch (markErr) {
        if (isStaleE2eEpochError(markErr)) throw markErr;
        logError(JSON.stringify({
          event: 'waitlist_refill_dispatch_update_failed',
          tenantId,
          slotId,
          ...describeError(markErr),
        }));
        if (isLeaseExpiredError(markErr)) {
          return 'stale_lease';
        }
      }
      let dailyConfirmed = !flexDaily;
      if (flexDaily) {
        try {
          await store.confirmFlexDailyNotificationSent(tenantId, {
            userId,
            jstDate: flexDaily.jstDate,
            dispatchId,
            retryKey: flexDaily.retryKey,
            now: now(),
          });
          dailyConfirmed = true;
        } catch (confirmErr) {
          logError(JSON.stringify({
            event: 'waitlist_refill_mark_flex_notified_failed',
            tenantId,
            slotId,
            ...describeError(confirmErr),
          }));
        }
      }
      return notifiedRecorded && dailyConfirmed ? 'settled' : 'unsettled';
    };

    const recordPostPushSuccess = async (
      userId: string,
      flexDaily?: { jstDate: string; retryKey: string },
      options?: { alreadyAccepted?: boolean; acceptedAt?: Date },
    ): Promise<boolean> => {
      const { alreadyAccepted, acceptedAt } = options ?? {};
      try {
        await store.recordRefillPushSucceeded(tenantId, {
          dispatchId,
          leaseUntil: dispatch.leaseUntil,
          ...(dispatch.leaseId !== undefined && { leaseId: dispatch.leaseId }),
          userId,
          ...(flexDaily && { flexDaily }),
          ...(alreadyAccepted !== undefined && { alreadyAccepted }),
          ...(acceptedAt !== undefined && { acceptedAt }),
          now: now(),
        });
        return true;
      } catch (error) {
        if (isStaleE2eEpochError(error)) throw error;
        logError(JSON.stringify({
          event: 'waitlist_refill_dispatch_update_failed',
          tenantId,
          slotId,
          ...describeError(error),
        }));
        if (isLeaseExpiredError(error)) {
          hasRetryableFailure = true;
          return false;
        }
        // If dispatch was superseded while push was in-flight (or lookup fails and cannot rule out supersede),
        // retry recordRefillPushSucceeded directly without blocking on getRefillDispatch, with fallback convergence.
        let latest: RefillDispatch | undefined;
        let lookupFailed = false;
        try {
          latest = await store.getRefillDispatch(tenantId, dispatchId);
        } catch {
          lookupFailed = true;
        }
        const entry = {
          userId,
          flexDaily,
          ...(alreadyAccepted !== undefined && { alreadyAccepted }),
          ...(acceptedAt !== undefined && { acceptedAt }),
        };
        if (lookupFailed || latest?.superseded === true) {
          const outcome = await settleSupersededPushSuccess(entry);
          if (outcome === 'settled') return true;
          if (outcome === 'unsettled') {
            unsettledPushSuccesses.push(entry);
          }
          hasRetryableFailure = true;
          return false;
        }
        unsettledPushSuccesses.push(entry);
        hasRetryableFailure = true;
        return false;
      }
    };

    const recordPermanentFailure = async (userId: string): Promise<void> => {
      try {
        await store.updateRefillDispatch(tenantId, dispatchId, dispatch.leaseUntil, {
          userId,
          failed: true,
          ...(dispatch.leaseId !== undefined && { leaseId: dispatch.leaseId }),
        });
      } catch (error) {
        logError(JSON.stringify({
          event: 'waitlist_refill_dispatch_update_failed',
          tenantId,
          slotId,
          ...describeError(error),
        }));
        hasRetryableFailure = true;
      }
    };

    const recordRetryPermanentFailure = async (userId: string): Promise<void> => {
      try {
        // Prior 5xx outcome is ambiguous: record permanentFailed + failedUserIds WITHOUT releasing claimJstDate.
        await store.recordRefillPushPermanentFailure(tenantId, {
          dispatchId,
          leaseUntil: dispatch.leaseUntil,
          ...(dispatch.leaseId !== undefined && { leaseId: dispatch.leaseId }),
          userId,
          now: now(),
        });
      } catch (error) {
        logError(JSON.stringify({
          event: 'waitlist_refill_dispatch_update_failed',
          tenantId,
          slotId,
          ...describeError(error),
        }));
        hasRetryableFailure = true;
      }
    };

    const clearPushAttemptOnRateLimit = async (
      userId: string,
      jstDate?: string,
      lineRetryKey?: string,
    ): Promise<void> => {
      // Initial explicit 429 guarantees LINE did not accept or deliver.
      // Retry lease-fenced reset on transient DB errors so a single tx failure never strands pushAttempted/daily claim.
      const maxAttempts = 3;
      const flexDaily = jstDate !== undefined && lineRetryKey !== undefined
        ? { jstDate, retryKey: lineRetryKey }
        : undefined;
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        try {
          await store.clearRefillPushAttemptOnRateLimit(tenantId, {
            dispatchId,
            leaseUntil: dispatch.leaseUntil,
            ...(dispatch.leaseId !== undefined && { leaseId: dispatch.leaseId }),
            userId,
            ...(flexDaily && { flexDaily }),
            now: now(),
          });
          return;
        } catch (error) {
          logError(JSON.stringify({
            event: 'waitlist_refill_dispatch_update_failed',
            tenantId,
            slotId,
            ...describeError(error),
          }));
          if (isLeaseExpiredError(error)) return;
        }
      }
    };

    const handleFlexPermanentPushFailure = async (
      userId: string,
      jstDate: string,
      lineRetryKey: string,
    ): Promise<void> => {
      try {
        await store.recordRefillPushPermanentFailure(tenantId, {
          dispatchId,
          leaseUntil: dispatch.leaseUntil,
          ...(dispatch.leaseId !== undefined && { leaseId: dispatch.leaseId }),
          userId,
          flexDaily: { jstDate, retryKey: lineRetryKey },
          now: now(),
        });
        return;
      } catch (error) {
        logError(JSON.stringify({
          event: 'waitlist_refill_dispatch_update_failed',
          tenantId,
          slotId,
          ...describeError(error),
        }));
        if (isLeaseExpiredError(error)) {
          hasRetryableFailure = true;
          return;
        }
        let releaseError: unknown;
        try {
          await store.releaseFlexDailyNotificationClaim(tenantId, {
            userId,
            jstDate,
            dispatchId,
            retryKey: lineRetryKey,
            allowPushAttempted: true,
            leaseUntil: dispatch.leaseUntil,
            ...(dispatch.leaseId !== undefined && { leaseId: dispatch.leaseId }),
            now: now(),
          });
        } catch (err) {
          logError(JSON.stringify({
            event: 'waitlist_refill_release_flex_claim_failed',
            tenantId,
            slotId,
            ...describeError(err),
          }));
          releaseError = err;
        }
        try {
          await store.updateRefillDispatch(tenantId, dispatchId, dispatch.leaseUntil, {
            markPermanentFailedUserId: userId,
            ...(dispatch.leaseId !== undefined && { leaseId: dispatch.leaseId }),
          });
        } catch {
          // Best-effort marker; 503 retry will reconcile dispatch state (or gate returns claim_lost if released).
        }
        if (releaseError !== undefined) {
          await releaseLeaseBestEffort(dispatch.leaseUntil, dispatch.leaseId);
          throw releaseError;
        }
        hasRetryableFailure = true;
      }
    };

    if (isFreshFlexBatch) {
      let claimedCount = 0;
      const defaultBand = dispatch.band ?? classifyFlexWaitlistBand(slot.startAt);
      for (let candidateIdx = 0; candidateIdx < flexCandidatePool.length; candidateIdx++) {
        const candidate = flexCandidatePool[candidateIdx]!;
        if (claimedCount >= limit) break;
        const stepNow = now();
        const liveCheck = await checkSlotOpenWithoutActiveApplications(store, tenantId, slotId, stepNow);
        if (!liveCheck.ok) {
          interruptedReason = liveCheck.reason;
          break;
        }
        didDispatchOpenSlot = true;
        const targetDate = refillTargetDate(liveCheck.slot.startAt);
        const todayJst = jstDateString(stepNow);
        const effectiveBand = candidate.band ?? defaultBand;
        const verified = await revalidateFlexRecipient(store, {
          tenantId,
          slotId,
          targetDate,
          band: effectiveBand,
          slotDuration: liveCheck.durationMinutes,
          ignoreDurationFilter: liveCheck.slot.ignoreDurationFilter === true,
          userId: candidate.userId,
          currentNow: stepNow,
        });
        if (!verified) continue;

        let activeClaimJstDate = todayJst;
        let activeRetryKey = retryKey(dispatchId, verified.userId, activeClaimJstDate);
        let claim: ClaimFlexDailyNotificationResult;
        try {
          claim = await store.claimFlexDailyNotificationAndAddRecipient(tenantId, {
            dispatchId,
            leaseUntil: dispatch.leaseUntil,
            ...(dispatch.leaseId !== undefined && { leaseId: dispatch.leaseId }),
            slotId,
            jstDate: activeClaimJstDate,
            retryKey: activeRetryKey,
            recipient: verified,
          });
        } catch (error) {
          logError(JSON.stringify({
            event: 'waitlist_refill_claim_add_failed',
            tenantId,
            slotId,
            ...describeError(error),
          }));
          hasRetryableFailure = true;
          break;
        }
        if (claim === 'superseded') break;
        if (claim === 'already_claimed') continue;

        claimedCount++;
        totalEffectiveRecipients = claimedCount;

        if (claim === 'owned_sent') {
          await recordPostPushSuccess(verified.userId, { jstDate: activeClaimJstDate, retryKey: activeRetryKey }, { alreadyAccepted: true });
          if ((claimedCount < limit && candidateIdx + 1 < flexCandidatePool.length) || hasRetryableFailure) {
            await tryPreSchedulePartialEscalation(true);
          }
          continue;
        }

        // Revalidate flex waitlist & menu before the final transactional push gate.
        const prePushNow = now();
        const prePushVerified = await revalidateFlexRecipient(store, {
          tenantId,
          slotId,
          targetDate,
          band: effectiveBand,
          slotDuration: liveCheck.durationMinutes,
          ignoreDurationFilter: liveCheck.slot.ignoreDurationFilter === true,
          userId: verified.userId,
          currentNow: prePushNow,
        });
        if (!prePushVerified) {
          await releaseDailyOrThrow(verified.userId, activeClaimJstDate, activeRetryKey, dispatch.leaseUntil, {
            leaseId: dispatch.leaseId,
          });
          try {
            await store.updateRefillDispatch(tenantId, dispatchId, dispatch.leaseUntil, {
              removeRecipientUserId: verified.userId,
              ...(dispatch.leaseId !== undefined && { leaseId: dispatch.leaseId }),
            });
            claimedCount--;
            totalEffectiveRecipients = claimedCount;
          } catch (error) {
            logError(JSON.stringify({
              event: 'waitlist_refill_dispatch_update_failed',
              tenantId,
              slotId,
              ...describeError(error),
            }));
            hasRetryableFailure = true;
            break;
          }
          continue;
        }

        // Final transactional gate immediately before LINE push:
        // verifies slot, active apps, flex/menu validity, single-claim ownership, and live JST date inside tx.
        let gate: BeginRefillPushAttemptResult | undefined;
        let skipCandidate = false;
        let breakLoop = false;
        for (let gateAttempt = 0; gateAttempt < 3; gateAttempt++) {
          try {
            gate = await store.beginRefillPushAttempt(tenantId, {
              dispatchId,
              leaseUntil: dispatch.leaseUntil,
              ...(dispatch.leaseId !== undefined && { leaseId: dispatch.leaseId }),
              slotId,
              userId: prePushVerified.userId,
              flexDaily: { jstDate: activeClaimJstDate, retryKey: activeRetryKey, band: effectiveBand },
              now,
            });
          } catch (error) {
            if (isStaleE2eEpochError(error)) throw error;
            logError(JSON.stringify({
              event: 'waitlist_refill_begin_push_failed',
              tenantId,
              slotId,
              ...describeError(error),
            }));
            hasRetryableFailure = true;
            breakLoop = true;
            break;
          }
          if (gate.status !== 'date_rolled_over') break;

          // Unattempted Day D recipient crossed JST midnight before gate commit:
          // atomically release Day D owned_pending and claim Day D+1 with a fresh Day D+1 retryKey.
          const rolloverTargetDate = gate.currentJstDate;
          const nextRetryKey = retryKey(dispatchId, prePushVerified.userId, rolloverTargetDate);
          let rolledClaim: RolloverFlexDailyNotificationResult;
          try {
            rolledClaim = await store.rolloverFlexDailyNotificationClaim(tenantId, {
              dispatchId,
              leaseUntil: dispatch.leaseUntil,
              ...(dispatch.leaseId !== undefined && { leaseId: dispatch.leaseId }),
              slotId,
              userId: prePushVerified.userId,
              fromJstDate: activeClaimJstDate,
              fromRetryKey: activeRetryKey,
              toJstDate: rolloverTargetDate,
              toRetryKey: nextRetryKey,
              now: now(),
            });
          } catch (error) {
            if (isStaleE2eEpochError(error)) throw error;
            logError(JSON.stringify({
              event: 'waitlist_refill_claim_add_failed',
              tenantId,
              slotId,
              ...describeError(error),
            }));
            hasRetryableFailure = true;
            breakLoop = true;
            break;
          }
          if (rolledClaim === 'superseded') {
            breakLoop = true;
            break;
          }
          if (rolledClaim === 'prior_owned_sent') {
            await recordPostPushSuccess(prePushVerified.userId, { jstDate: activeClaimJstDate, retryKey: activeRetryKey }, { alreadyAccepted: true });
            skipCandidate = true;
            break;
          }
          if (rolledClaim === 'prior_push_attempted') {
            // Ambiguous Day D attempt crossed midnight: skip safely without touching Day D+1, marking Day D sent, or 503.
            skipCandidate = true;
            break;
          }
          if (rolledClaim === 'already_claimed') {
            try {
              await store.updateRefillDispatch(tenantId, dispatchId, dispatch.leaseUntil, {
                removeRecipientUserId: prePushVerified.userId,
                ...(dispatch.leaseId !== undefined && { leaseId: dispatch.leaseId }),
              });
              claimedCount--;
              totalEffectiveRecipients = claimedCount;
            } catch (error) {
              logError(JSON.stringify({
                event: 'waitlist_refill_dispatch_update_failed',
                tenantId,
                slotId,
                ...describeError(error),
              }));
              hasRetryableFailure = true;
              breakLoop = true;
              break;
            }
            skipCandidate = true;
            break;
          }
          activeClaimJstDate = rolloverTargetDate;
          activeRetryKey = nextRetryKey;
          if (rolledClaim === 'owned_sent') {
            await recordPostPushSuccess(prePushVerified.userId, { jstDate: activeClaimJstDate, retryKey: activeRetryKey }, { alreadyAccepted: true });
            skipCandidate = true;
            break;
          }
          gate = undefined;
        }
        if (breakLoop) break;
        if (skipCandidate) continue;
        if (!gate || gate.status === 'date_rolled_over') {
          hasRetryableFailure = true;
          break;
        }
        if (gate.status === 'superseded_unattempted') break;
        if (gate.status === 'slot_unavailable' || gate.status === 'has_active_application') {
          interruptedReason = gate.status;
          break;
        }
        if (gate.status === 'already_sent') {
          await recordPostPushSuccess(prePushVerified.userId, { jstDate: activeClaimJstDate, retryKey: activeRetryKey }, { alreadyAccepted: true });
          if ((claimedCount < limit && candidateIdx + 1 < flexCandidatePool.length) || hasRetryableFailure) {
            await tryPreSchedulePartialEscalation(true);
          }
          continue;
        }
        if (gate.status === 'recipient_invalid') {
          await releaseDailyOrThrow(prePushVerified.userId, activeClaimJstDate, activeRetryKey, dispatch.leaseUntil, {
            leaseId: dispatch.leaseId,
          });
          try {
            await store.updateRefillDispatch(tenantId, dispatchId, dispatch.leaseUntil, {
              removeRecipientUserId: prePushVerified.userId,
              ...(dispatch.leaseId !== undefined && { leaseId: dispatch.leaseId }),
            });
            claimedCount--;
            totalEffectiveRecipients = claimedCount;
          } catch (error) {
            logError(JSON.stringify({
              event: 'waitlist_refill_dispatch_update_failed',
              tenantId,
              slotId,
              ...describeError(error),
            }));
            hasRetryableFailure = true;
            break;
          }
          continue;
        }
        if (gate.status === 'claim_lost') {
          try {
            await store.updateRefillDispatch(tenantId, dispatchId, dispatch.leaseUntil, {
              removeRecipientUserId: prePushVerified.userId,
              ...(dispatch.leaseId !== undefined && { leaseId: dispatch.leaseId }),
            });
            claimedCount--;
            totalEffectiveRecipients = claimedCount;
          } catch (error) {
            logError(JSON.stringify({
              event: 'waitlist_refill_dispatch_update_failed',
              tenantId,
              slotId,
              ...describeError(error),
            }));
            hasRetryableFailure = true;
            break;
          }
          continue;
        }

        // Post-commit JST midnight guard right before LINE push (Invariant 2):
        // if clock crossed midnight between commit and push, skip safely without calling LINE,
        // without touching Day D+1, without marking Day D sent, and without returning 503.
        if (jstDateString(now()) !== activeClaimJstDate) {
          continue;
        }

        const verifiedForCard: RefillRecipient = {
          ...prePushVerified,
          ...(gate.menuId !== undefined && { menuId: gate.menuId }),
          ...(gate.menuName !== undefined && { menuName: gate.menuName }),
        };

        let pushSucceeded = false;
        let pushAlreadyAccepted = false;
        let pushAcceptedAt: Date | undefined;
        try {
          const pushResult = await push(
            tenantId,
            prePushVerified.userId,
            [buildRefillOfferCard(
              gate.slot.startAt,
              gate.durationMinutes,
              applyUri,
              verifiedForCard,
              { flexStopUri },
            )],
            activeRetryKey,
          );
          pushAlreadyAccepted = pushResult === 'already_accepted';
          pushAcceptedAt = now();
          pushSucceeded = true;
        } catch (error) {
          if (isStaleE2eEpochError(error)) throw error;
          if (isRetryableLinePushError(error)) {
            if (isExplicitRateLimit429Error(error)) {
              // Initial explicit 429 guarantees LINE did not deliver: clear pushAttempted so
              // interruption/close releases the single daily claim and midnight rollover uses a fresh key.
              await clearPushAttemptOnRateLimit(prePushVerified.userId, activeClaimJstDate, activeRetryKey);
            }
            hasRetryableFailure = true;
            await tryPreSchedulePartialEscalation();
          } else {
            await handleFlexPermanentPushFailure(prePushVerified.userId, activeClaimJstDate, activeRetryKey);
          }
        }
        if (!pushSucceeded) continue;

        const recorded = await recordPostPushSuccess(
          prePushVerified.userId,
          { jstDate: activeClaimJstDate, retryKey: activeRetryKey },
          { alreadyAccepted: pushAlreadyAccepted, ...(pushAcceptedAt !== undefined && { acceptedAt: pushAcceptedAt }) },
        );
        let freshAccepted: { userId: string; acceptedAtMs: number }[] | undefined;
        if (!recorded && !pushAlreadyAccepted && pushAcceptedAt !== undefined) {
          unsettledFreshAccepted.set(prePushVerified.userId, pushAcceptedAt.getTime());
          freshAccepted = [{ userId: prePushVerified.userId, acceptedAtMs: pushAcceptedAt.getTime() }];
        }
        if ((claimedCount < limit && candidateIdx + 1 < flexCandidatePool.length) || hasRetryableFailure) {
          await tryPreSchedulePartialEscalation(true, freshAccepted);
        }
      }
    } else {
      const converged = await convergeNotifiedFlexClaims(dispatch);
      if (!converged) hasRetryableFailure = true;

      const processed = new Set([...dispatch.notifiedUserIds, ...dispatch.failedUserIds]);
      const pendingRecipients = dispatch.recipients.filter((recipient) => {
        if (processed.has(recipient.userId)) return false;
        // Superseded dispatches must never push unattempted recipients.
        if (dispatch.superseded === true && recipient.pushAttempted !== true && recipient.permanentFailed !== true) {
          return false;
        }
        return true;
      });
      if (pendingRecipients.length === 0) {
        const liveCheck = await checkSlotOpenWithoutActiveApplications(store, tenantId, slotId, now());
        if (liveCheck.ok) {
          didDispatchOpenSlot = true;
        } else {
          interruptedReason = liveCheck.reason;
        }
      }
      for (let recipientIdx = 0; recipientIdx < pendingRecipients.length; recipientIdx++) {
        const recipient = pendingRecipients[recipientIdx]!;
        const hasMoreRecipients = recipientIdx + 1 < pendingRecipients.length;
        const stepNow = now();
        const liveCheck = await checkSlotOpenWithoutActiveApplications(store, tenantId, slotId, stepNow);
        if (!liveCheck.ok) {
          interruptedReason = liveCheck.reason;
          break;
        }
        didDispatchOpenSlot = true;
        const { userId } = recipient;
        const effectiveSource: RefillNotificationSource = recipient.source ?? dispatch.source ?? 'date';

        if (effectiveSource === 'flex') {
          const todayJst = jstDateString(stepNow);
          const wasAlreadyAttempted = recipient.pushAttempted === true;
          let claimJstDate = recipient.claimedJstDate ?? todayJst;
          let flexRetryKey = recipient.retryKey ?? retryKey(dispatchId, userId, claimJstDate);
          if (recipient.permanentFailed === true) {
            if (recipient.preserveClaimOnPermanentFailure === true) {
              await recordRetryPermanentFailure(userId);
            } else {
              await handleFlexPermanentPushFailure(userId, claimJstDate, flexRetryKey);
            }
            continue;
          }

          if (claimJstDate !== todayJst) {
            if (wasAlreadyAttempted) {
              // Invariant 3 #2: pushAttempted === true crossed JST midnight while outcome is unknown.
              // Do NOT call LINE, do NOT touch Day D+1, do NOT mark Day D sent, do NOT throw 503.
              continue;
            }
            // Invariant 3 #1: unattempted recipient (!pushAttempted, including after initial explicit 429).
            // Atomically release Day D owned_pending and claim Day D+1 with a fresh Day D+1 retryKey.
            const nextRetryKey = retryKey(dispatchId, userId, todayJst);
            let rolled: RolloverFlexDailyNotificationResult;
            try {
              rolled = await store.rolloverFlexDailyNotificationClaim(tenantId, {
                dispatchId,
                leaseUntil: dispatch.leaseUntil,
                ...(dispatch.leaseId !== undefined && { leaseId: dispatch.leaseId }),
                slotId,
                userId,
                fromJstDate: claimJstDate,
                fromRetryKey: flexRetryKey,
                toJstDate: todayJst,
                toRetryKey: nextRetryKey,
                now: now(),
              });
            } catch (error) {
              logError(JSON.stringify({
                event: 'waitlist_refill_claim_add_failed',
                tenantId,
                slotId,
                ...describeError(error),
              }));
              hasRetryableFailure = true;
              break;
            }
            if (rolled === 'superseded') {
              break;
            }
            if (rolled === 'prior_owned_sent') {
              await recordPostPushSuccess(userId, { jstDate: claimJstDate, retryKey: flexRetryKey }, { alreadyAccepted: true });
              continue;
            }
            if (rolled === 'prior_push_attempted') {
              // Daily doc already had pushAttempted=true: treat as Invariant 3 #2 (safe cross-day skip).
              continue;
            }
            if (rolled === 'already_claimed') {
              await recordPermanentFailure(userId);
              continue;
            }
            claimJstDate = todayJst;
            flexRetryKey = nextRetryKey;
            if (rolled === 'owned_sent') {
              await recordPostPushSuccess(userId, { jstDate: claimJstDate, retryKey: flexRetryKey }, { alreadyAccepted: true });
              continue;
            }
          }

          // Final transactional gate immediately before LINE push:
          // atomically validates slot, active apps, single claim ownership, live JST date, and flex/menu validity.
          const effectiveBand = recipient.band ?? dispatch.band ?? classifyFlexWaitlistBand(liveCheck.slot.startAt);
          let gate: BeginRefillPushAttemptResult | undefined;
          let skipRecipient = false;
          let breakLoop = false;
          for (let gateAttempt = 0; gateAttempt < 3; gateAttempt++) {
            try {
              gate = await store.beginRefillPushAttempt(tenantId, {
                dispatchId,
                leaseUntil: dispatch.leaseUntil,
                ...(dispatch.leaseId !== undefined && { leaseId: dispatch.leaseId }),
                slotId,
                userId,
                flexDaily: { jstDate: claimJstDate, retryKey: flexRetryKey, band: effectiveBand },
                now,
              });
            } catch (error) {
              if (isStaleE2eEpochError(error)) throw error;
              logError(JSON.stringify({
                event: 'waitlist_refill_begin_push_failed',
                tenantId,
                slotId,
                ...describeError(error),
              }));
              hasRetryableFailure = true;
              breakLoop = true;
              break;
            }
            if (gate.status !== 'date_rolled_over') break;

            if (wasAlreadyAttempted) {
              // Invariant 3 #2: ambiguous Day D attempt crossed JST midnight -> safe skip without touching Day D+1 or 503.
              skipRecipient = true;
              break;
            }

            const rolloverTargetDate = gate.currentJstDate;
            const nextRetryKey = retryKey(dispatchId, userId, rolloverTargetDate);
            let rolled: RolloverFlexDailyNotificationResult;
            try {
              rolled = await store.rolloverFlexDailyNotificationClaim(tenantId, {
                dispatchId,
                leaseUntil: dispatch.leaseUntil,
                ...(dispatch.leaseId !== undefined && { leaseId: dispatch.leaseId }),
                slotId,
                userId,
                fromJstDate: claimJstDate,
                fromRetryKey: flexRetryKey,
                toJstDate: rolloverTargetDate,
                toRetryKey: nextRetryKey,
                now: now(),
              });
            } catch (error) {
              if (isStaleE2eEpochError(error)) throw error;
              logError(JSON.stringify({
                event: 'waitlist_refill_claim_add_failed',
                tenantId,
                slotId,
                ...describeError(error),
              }));
              hasRetryableFailure = true;
              breakLoop = true;
              break;
            }
            if (rolled === 'superseded') {
              breakLoop = true;
              break;
            }
            if (rolled === 'prior_owned_sent') {
              await recordPostPushSuccess(userId, { jstDate: claimJstDate, retryKey: flexRetryKey }, { alreadyAccepted: true });
              skipRecipient = true;
              break;
            }
            if (rolled === 'prior_push_attempted') {
              skipRecipient = true;
              break;
            }
            if (rolled === 'already_claimed') {
              await recordPermanentFailure(userId);
              skipRecipient = true;
              break;
            }
            claimJstDate = rolloverTargetDate;
            flexRetryKey = nextRetryKey;
            if (rolled === 'owned_sent') {
              await recordPostPushSuccess(userId, { jstDate: claimJstDate, retryKey: flexRetryKey }, { alreadyAccepted: true });
              skipRecipient = true;
              break;
            }
            gate = undefined;
          }
          if (breakLoop) break;
          if (skipRecipient) continue;
          if (!gate || gate.status === 'date_rolled_over') {
            hasRetryableFailure = true;
            break;
          }
          if (gate.status === 'superseded_unattempted') break;
          if (gate.status === 'slot_unavailable' || gate.status === 'has_active_application') {
            interruptedReason = gate.status;
            break;
          }
          if (gate.status === 'already_sent') {
            await recordPostPushSuccess(userId, { jstDate: claimJstDate, retryKey: flexRetryKey }, { alreadyAccepted: true });
            if (hasMoreRecipients || hasRetryableFailure) {
              await tryPreSchedulePartialEscalation(true);
            }
            continue;
          }
          if (gate.status === 'claim_lost') {
            await recordPermanentFailure(userId);
            continue;
          }
          if (gate.status === 'recipient_invalid') {
            if (!wasAlreadyAttempted) {
              await releaseDailyOrThrow(userId, claimJstDate, flexRetryKey, dispatch.leaseUntil, {
                leaseId: dispatch.leaseId,
              });
            }
            await recordPermanentFailure(userId);
            continue;
          }

          // Post-commit JST midnight guard right before LINE push (Invariant 2):
          // do NOT call LINE, do NOT touch Day D+1, do NOT mark Day D sent, do NOT return 503.
          if (jstDateString(now()) !== claimJstDate) {
            continue;
          }

          const verifiedForCard: RefillRecipient = {
            ...recipient,
            source: 'flex',
            band: effectiveBand,
            ...(gate.menuId !== undefined && { menuId: gate.menuId }),
            ...(gate.menuName !== undefined && { menuName: gate.menuName }),
          };

          let pushSucceeded = false;
          let pushAlreadyAccepted = false;
          let pushAcceptedAt: Date | undefined;
          try {
            const pushResult = await push(
              tenantId,
              userId,
              [buildRefillOfferCard(
                gate.slot.startAt,
                gate.durationMinutes,
                applyUri,
                verifiedForCard,
                { flexStopUri },
              )],
              flexRetryKey,
            );
            pushAlreadyAccepted = pushResult === 'already_accepted';
            pushAcceptedAt = now();
            pushSucceeded = true;
          } catch (error) {
            if (isStaleE2eEpochError(error)) throw error;
            if (isRetryableLinePushError(error)) {
              if (isExplicitRateLimit429Error(error) && !wasAlreadyAttempted) {
                // Initial explicit 429 guarantees LINE did not deliver: clear pushAttempted on single claim.
                await clearPushAttemptOnRateLimit(userId, claimJstDate, flexRetryKey);
              }
              hasRetryableFailure = true;
              await tryPreSchedulePartialEscalation();
            } else if (!wasAlreadyAttempted) {
              await handleFlexPermanentPushFailure(userId, claimJstDate, flexRetryKey);
            } else {
              // Retry 4xx (after prior ambiguous 5xx): keep Day D claim protected, only record permanent failure.
              await recordRetryPermanentFailure(userId);
            }
          }
          if (!pushSucceeded) continue;

          // Both 200 OK and 409 already_accepted unambiguously confirm the single claimJstDate.
          const recorded = await recordPostPushSuccess(
            userId,
            { jstDate: claimJstDate, retryKey: flexRetryKey },
            { alreadyAccepted: pushAlreadyAccepted, ...(pushAcceptedAt !== undefined && { acceptedAt: pushAcceptedAt }) },
          );
          let freshAccepted: { userId: string; acceptedAtMs: number }[] | undefined;
          if (!recorded && !pushAlreadyAccepted && pushAcceptedAt !== undefined) {
            unsettledFreshAccepted.set(userId, pushAcceptedAt.getTime());
            freshAccepted = [{ userId, acceptedAtMs: pushAcceptedAt.getTime() }];
          }
          if (hasMoreRecipients || hasRetryableFailure) {
            await tryPreSchedulePartialEscalation(true, freshAccepted);
          }
        } else {
          const wasAlreadyAttempted = recipient.pushAttempted === true;
          const lineRetryKey = retryKey(dispatchId, userId);
          const verifiedDate = await revalidateDateRecipient(store, {
            tenantId,
            slotDuration: liveCheck.durationMinutes,
            ignoreDurationFilter: liveCheck.slot.ignoreDurationFilter === true,
            recipient,
          });
          if (!verifiedDate) {
            await recordPermanentFailure(userId);
            continue;
          }

          // Final transactional gate immediately before LINE push (catches active apps arriving during menu fetch).
          let gate: BeginRefillPushAttemptResult;
          try {
            gate = await store.beginRefillPushAttempt(tenantId, {
              dispatchId,
              leaseUntil: dispatch.leaseUntil,
              ...(dispatch.leaseId !== undefined && { leaseId: dispatch.leaseId }),
              slotId,
              userId,
              now,
            });
          } catch (error) {
            if (isStaleE2eEpochError(error)) throw error;
            logError(JSON.stringify({
              event: 'waitlist_refill_begin_push_failed',
              tenantId,
              slotId,
              ...describeError(error),
            }));
            hasRetryableFailure = true;
            break;
          }
          if (gate.status === 'superseded_unattempted') break;
          if (gate.status === 'slot_unavailable' || gate.status === 'has_active_application') {
            interruptedReason = gate.status;
            break;
          }
          if (gate.status === 'already_sent') {
            await recordPostPushSuccess(userId, undefined, { alreadyAccepted: true });
            if (hasMoreRecipients || hasRetryableFailure) {
              await tryPreSchedulePartialEscalation(true);
            }
            continue;
          }
          if (gate.status === 'recipient_invalid') {
            await recordPermanentFailure(userId);
            continue;
          }
          if (gate.status !== 'ready') continue;

          const verifiedDateForCard: RefillRecipient = {
            ...verifiedDate,
            ...(gate.menuName !== undefined && { menuName: gate.menuName }),
          };

          let pushSucceeded = false;
          let pushAlreadyAccepted = false;
          let pushAcceptedAt: Date | undefined;
          try {
            const pushResult = await push(
              tenantId,
              userId,
              [buildRefillOfferCard(gate.slot.startAt, gate.durationMinutes, applyUri, verifiedDateForCard)],
              lineRetryKey,
            );
            pushAlreadyAccepted = pushResult === 'already_accepted';
            pushAcceptedAt = now();
            pushSucceeded = true;
          } catch (error) {
            if (isStaleE2eEpochError(error)) throw error;
            if (isRetryableLinePushError(error)) {
              if (isExplicitRateLimit429Error(error) && !wasAlreadyAttempted) {
                // Initial explicit 429 guarantees LINE did not deliver: clear pushAttempted
                // so a 30m escalation or supersede prioritizes this unnotified date recipient.
                await clearPushAttemptOnRateLimit(userId);
              }
              hasRetryableFailure = true;
              await tryPreSchedulePartialEscalation();
            } else {
              await recordPermanentFailure(userId);
            }
          }
          if (!pushSucceeded) continue;

          const recorded = await recordPostPushSuccess(
            userId,
            undefined,
            { alreadyAccepted: pushAlreadyAccepted, ...(pushAcceptedAt !== undefined && { acceptedAt: pushAcceptedAt }) },
          );
          let freshAccepted: { userId: string; acceptedAtMs: number }[] | undefined;
          if (!recorded && !pushAlreadyAccepted && pushAcceptedAt !== undefined) {
            unsettledFreshAccepted.set(userId, pushAcceptedAt.getTime());
            freshAccepted = [{ userId, acceptedAtMs: pushAcceptedAt.getTime() }];
          }
          if (hasMoreRecipients || hasRetryableFailure) {
            await tryPreSchedulePartialEscalation(true, freshAccepted);
          }
        }
      }
    }

    if (interruptedReason !== undefined) {
      if (unsettledPushSuccesses.length > 0) {
        let anyUnsettled = false;
        for (const entry of unsettledPushSuccesses) {
          const outcome = await settleSupersededPushSuccess(entry);
          if (outcome === 'unsettled') {
            anyUnsettled = true;
          }
        }
        if (anyUnsettled) {
          await releaseLeaseBestEffort(dispatch.leaseUntil, dispatch.leaseId);
          return 'retry';
        }
      }
      const cleanupResult = await cleanupInterruptedDispatch(dispatch, interruptedReason);
      return cleanupResult === 'retry' ? 'retry' : undefined;
    }

    if (hasRetryableFailure) {
      let latestAfterFailure: RefillDispatch | undefined;
      try {
        latestAfterFailure = await store.getRefillDispatch(tenantId, dispatchId);
      } catch {
        await releaseLeaseBestEffort(dispatch.leaseUntil, dispatch.leaseId);
        return 'retry';
      }
      if (unsettledPushSuccesses.length > 0) {
        if (latestAfterFailure?.superseded === true) {
          let anyUnsettled = false;
          for (const entry of unsettledPushSuccesses) {
            const outcome = await settleSupersededPushSuccess(entry);
            if (outcome === 'unsettled') {
              anyUnsettled = true;
            }
          }
          if (anyUnsettled) {
            await releaseLeaseBestEffort(dispatch.leaseUntil, dispatch.leaseId);
            return 'retry';
          }
          if (!latestAfterFailure.escalationPending) {
            return;
          }
        } else if (latestAfterFailure?.dispatchedAt && !latestAfterFailure.escalationPending) {
          const notifiedSet = new Set(latestAfterFailure.notifiedUserIds);
          const allRecorded = unsettledPushSuccesses.every((entry) => notifiedSet.has(entry.userId));
          if (allRecorded) {
            try {
              await convergeNotifiedFlexClaims(latestAfterFailure, { throwOnError: true });
              return;
            } catch {
              await releaseLeaseBestEffort(dispatch.leaseUntil, dispatch.leaseId);
              return 'retry';
            }
          }
          await releaseLeaseBestEffort(dispatch.leaseUntil, dispatch.leaseId);
          return 'retry';
        }
      } else if (
        latestAfterFailure
        && (
          (latestAfterFailure.dispatchedAt && !latestAfterFailure.escalationPending)
          || (latestAfterFailure.superseded === true
            && dispatch.leaseId !== undefined
            && latestAfterFailure.leaseId !== dispatch.leaseId)
        )
      ) {
        return;
      }
      const batchTailFreshAccepted = unsettledFreshAccepted.size > 0
        ? Array.from(unsettledFreshAccepted.entries(), ([userId, acceptedAtMs]) => ({ userId, acceptedAtMs }))
        : undefined;
      const effectiveLatestAfterFailure: RefillDispatch | undefined = latestAfterFailure
        && batchTailFreshAccepted
        ? {
            ...latestAfterFailure,
            recipients: latestAfterFailure.recipients.map((r) => {
              const acceptedAtMs = unsettledFreshAccepted.get(r.userId);
              return acceptedAtMs !== undefined
                && r.pushAttempted === true
                && !latestAfterFailure.notifiedUserIds.includes(r.userId)
                ? { ...r, pushAttemptedAtMs: acceptedAtMs }
                : r;
            }),
          }
        : latestAfterFailure;
      const latestExistingScheduleMs = effectiveLatestAfterFailure?.escalationScheduleAt?.getTime();
      const latestDeliveryAnchorMs = effectiveLatestAfterFailure
        ? earliestDeliveryAnchorMs(effectiveLatestAfterFailure)
        : undefined;
      const latestRequiredNotifiedMs = latestDeliveryAnchorMs !== undefined
        ? latestDeliveryAnchorMs + delayMinutes * 60_000
        : undefined;
      const needsPartialReschedule = latestExistingScheduleMs !== undefined
        && latestRequiredNotifiedMs !== undefined
        && latestRequiredNotifiedMs !== latestExistingScheduleMs;
      if (
        enqueueEscalation
        && didDispatchOpenSlot
        && (!partialEscalationEnqueued || needsPartialReschedule)
        && latestAfterFailure
        && latestAfterFailure.superseded !== true
        && !latestAfterFailure.dispatchedAt
        && (latestAfterFailure.escalationEnqueued !== true || needsPartialReschedule)
        && (
          latestAfterFailure.recipients.length > 0
          || latestAfterFailure.notifiedUserIds.length > 0
          || unsettledPushSuccesses.length > 0
        )
      ) {
        await tryPreSchedulePartialEscalation(
          latestDeliveryAnchorMs !== undefined,
          batchTailFreshAccepted,
          needsPartialReschedule,
        );
      }
      await releaseLeaseBestEffort(dispatch.leaseUntil, dispatch.leaseId);
      return 'retry';
    }

    let shouldScheduleEscalation = false;
    if (
      enqueueEscalation
      && didDispatchOpenSlot
      && totalEffectiveRecipients > 0
      && dispatch.superseded !== true
    ) {
      const latestBeforeComplete = await store.getRefillDispatch(tenantId, dispatchId);
      if (latestBeforeComplete?.superseded !== true) {
        const existingScheduleMs = latestBeforeComplete?.escalationScheduleAt?.getTime();
        const latestCompleteAnchorMs = latestBeforeComplete ? earliestDeliveryAnchorMs(latestBeforeComplete) : undefined;
        const requiredNotifiedMs = latestCompleteAnchorMs !== undefined
          ? latestCompleteAnchorMs + delayMinutes * 60_000
          : undefined;
        const needsReschedule = existingScheduleMs !== undefined
          && requiredNotifiedMs !== undefined
          && requiredNotifiedMs !== existingScheduleMs;
        const needsInitial = !partialEscalationEnqueued && latestBeforeComplete?.escalationEnqueued !== true;
        shouldScheduleEscalation = needsInitial || needsReschedule;
      }
    }

    if (shouldScheduleEscalation) {
      const completedAt = now();
      const scheduleAt = new Date(completedAt.getTime() + delayMinutes * 60_000);
      const taskId = refillEscalationTaskId({ tenantId, slotId, batchNumber: resolvedBatchNumber });
      const completion = await store.completeRefillDispatch(tenantId, {
        dispatchId,
        slotId,
        batchNumber: resolvedBatchNumber,
        leaseUntil: dispatch.leaseUntil,
        ...(dispatch.leaseId !== undefined && { leaseId: dispatch.leaseId }),
        escalation: { scheduleAt, taskId, delayMinutes },
      });
      if (!completion.applied) {
        if (completion.reason === 'superseded_or_closed') return;
        const after = await store.getRefillDispatch(tenantId, dispatchId);
        if (after?.superseded === true || (after?.dispatchedAt && !after.escalationPending)) return;
        throw new Error('Refill dispatch lease expired');
      }
      if (!completion.escalationPending) return;
      return finalizePendingEscalation(
        dispatch.leaseUntil,
        completion.escalationScheduleAt ?? scheduleAt,
        dispatch.leaseId,
        completion.escalationScheduleAtMs,
      );
    }

    const completion = await store.completeRefillDispatch(tenantId, {
      dispatchId,
      slotId,
      batchNumber: resolvedBatchNumber,
      leaseUntil: dispatch.leaseUntil,
      ...(dispatch.leaseId !== undefined && { leaseId: dispatch.leaseId }),
    });
    if (!completion.applied) {
      if (completion.reason === 'superseded_or_closed') return;
      const after = await store.getRefillDispatch(tenantId, dispatchId);
      if (after?.superseded === true || after?.dispatchedAt) return;
      throw new Error('Refill dispatch lease expired');
    }
  };
}

export type NextRefillBatchResult =
  | { status: 'enqueued'; batchNumber: number }
  | { status: 'no_more_recipients' }
  | { status: 'skipped'; reason: 'slot_not_open' | 'too_close' | 'has_active_application' | 'already_advanced' };

async function enqueuePausedSupersededResumes({
  enqueue,
  tenantId,
  slotId,
  dispatches,
  resumeTriggerId,
}: {
  enqueue: (task: RefillTask) => Promise<void>;
  tenantId: string;
  slotId: string;
  dispatches: StoredRefillDispatch[];
  resumeTriggerId: string;
}): Promise<void> {
  for (const d of dispatches) {
    if (d.pausedForReview !== true || d.dispatchedAt !== undefined) continue;
    await enqueue({
      tenantId,
      slotId,
      batchNumber: d.batchNumber ?? 1,
      resumeTriggerId,
    });
  }
}

export function createNextRefillBatchTrigger({
  getStore,
  enqueue,
  now = () => new Date(),
}: {
  getStore: () => FirestoreAdapter;
  enqueue: (task: RefillTask) => Promise<void>;
  now?: () => Date;
}) {
  return async ({
    tenantId,
    slotId,
    triggerApplicationId,
    targetBatchNumber: providedTargetBatchNumber,
  }: {
    tenantId: string;
    slotId: string;
    triggerApplicationId?: string;
    targetBatchNumber?: number;
  }): Promise<NextRefillBatchResult> => {
    const store = getStore();
    const slot = await store.getSlot(tenantId, slotId);
    const slotDuration = effectiveSlotDuration(slot);
    if (slot?.status !== 'open' || slotDuration === undefined) {
      return { status: 'skipped', reason: 'slot_not_open' };
    }
    const currentNow = now();
    if (!hasRefillLeadTime(slot.startAt, currentNow)) {
      return { status: 'skipped', reason: 'too_close' };
    }
    // If this trigger is bound to a specific exhausted application whose pending marker was already
    // cleared (e.g., by concurrent escalation launching the target batch) or superseded by a newer
    // trigger, NEVER fall back to observedMaxBatch + 1 or supersede any running batch.
    // Still resume any open pausedForReview dispatches if no active applications remain.
    if (triggerApplicationId !== undefined && slot.nextBatchPendingTriggerId !== triggerApplicationId) {
      const [dispatches, apps] = await Promise.all([
        store.listRefillDispatchesBySlot(tenantId, slotId),
        store.listApplicationsBySlot(tenantId, slotId),
      ]);
      if (!apps.some((a) => a.status === 'reviewing' || a.status === 'queued' || a.status === 'approved')) {
        await enqueuePausedSupersededResumes({
          enqueue,
          tenantId,
          slotId,
          dispatches,
          resumeTriggerId: triggerApplicationId,
        });
      }
      return { status: 'skipped', reason: 'already_advanced' };
    }

    // Determine exact immutable target batch number BEFORE superseding anything:
    // prefer the targetBatchNumber captured at exhaustion commit (providedTargetBatchNumber),
    // falling back to slot.nextBatchTargetNumber, and never recomputing to observedMaxBatch + 1
    // when a captured target already exists.
    const priorDispatchesBefore = await store.listRefillDispatchesBySlot(tenantId, slotId);
    let observedMaxBatch = slot.refillBatchSequence ?? 0;
    for (const d of priorDispatchesBefore) {
      observedMaxBatch = Math.max(observedMaxBatch, d.batchNumber ?? 1);
    }

    const capturedTargetBatchNumber = providedTargetBatchNumber ?? slot.nextBatchTargetNumber;
    let targetBatchNumber: number;
    if (capturedTargetBatchNumber !== undefined) {
      targetBatchNumber = capturedTargetBatchNumber;
      if (observedMaxBatch >= targetBatchNumber) {
        const appsBeforeSkip = await store.listApplicationsBySlot(tenantId, slotId);
        if (!appsBeforeSkip.some((a) => a.status === 'reviewing' || a.status === 'queued' || a.status === 'approved')) {
          await enqueuePausedSupersededResumes({
            enqueue,
            tenantId,
            slotId,
            dispatches: priorDispatchesBefore,
            resumeTriggerId: triggerApplicationId ?? `batch-${targetBatchNumber}`,
          });
        }
        if (triggerApplicationId !== undefined) {
          await store.clearSlotNextBatchPending(tenantId, slotId, triggerApplicationId);
        }
        return { status: 'skipped', reason: 'already_advanced' };
      }
    } else {
      targetBatchNumber = observedMaxBatch + 1;
    }

    // Atomically supersede ONLY strictly earlier (< targetBatchNumber) in-progress dispatches on this slot:
    // invalidates their leaseId, trims unattempted recipients, and releases unattempted flex claims
    // so rejection/timeout next-batch selection never loses unsent recipients or touches targetBatchNumber.
    await store.supersedeInProgressRefillDispatches(tenantId, slotId, {
      beforeBatchNumber: targetBatchNumber,
    });
    const { excluded, maxBatchNumber, applications } = await collectExcludedUsersForSlot(
      store,
      tenantId,
      slotId,
      undefined,
      slot,
    );
    if (applications.some((a) => a.status === 'reviewing' || a.status === 'queued' || a.status === 'approved')) {
      return { status: 'skipped', reason: 'has_active_application' };
    }
    const dispatchesAfterSupersede = await store.listRefillDispatchesBySlot(tenantId, slotId);
    await enqueuePausedSupersededResumes({
      enqueue,
      tenantId,
      slotId,
      dispatches: dispatchesAfterSupersede,
      resumeTriggerId: triggerApplicationId ?? `batch-${targetBatchNumber}`,
    });
    if (capturedTargetBatchNumber !== undefined && maxBatchNumber >= targetBatchNumber) {
      if (triggerApplicationId !== undefined) {
        await store.clearSlotNextBatchPending(tenantId, slotId, triggerApplicationId);
      }
      return { status: 'skipped', reason: 'already_advanced' };
    }
    if (!slotId.trim()) return { status: 'no_more_recipients' };

    const selected = await selectRefillCandidates(store, {
      tenantId,
      slotId,
      startAt: slot.startAt,
      slotDuration,
      ignoreDurationFilter: slot.ignoreDurationFilter === true,
      excluded,
      limit: 1,
      currentNow,
    });
    if (selected.recipients.length === 0) {
      if (triggerApplicationId !== undefined) {
        await store.clearSlotNextBatchPending(tenantId, slotId, triggerApplicationId);
      }
      return { status: 'no_more_recipients' };
    }

    const batchNumber = capturedTargetBatchNumber !== undefined
      ? targetBatchNumber
      : maxBatchNumber + 1;
    await enqueue({ tenantId, slotId, batchNumber });
    if (triggerApplicationId !== undefined) {
      await store.clearSlotNextBatchPending(tenantId, slotId, triggerApplicationId);
    }
    return { status: 'enqueued', batchNumber };
  };
}

export type RefillEscalationResult =
  | { status: 'enqueued'; batchNumber: number }
  | { status: 'no_more_recipients' }
  | { status: 'not_due'; escalateAt: Date }
  | { status: 'rescheduled'; escalateAt: Date }
  | { status: 'busy' }
  | {
      status: 'skipped';
      reason:
        | 'slot_not_open'
        | 'too_close'
        | 'dispatch_not_found'
        | 'already_advanced'
        | 'has_active_application'
        | 'batch_has_application'
        | 'no_active_flex_waitlist';
    };

export function createRefillEscalationProcessor({
  getStore,
  enqueue,
  enqueueEscalation,
  escalationDelayMinutes,
  now = () => new Date(),
  env = process.env,
}: {
  getStore: () => FirestoreAdapter;
  enqueue: (task: RefillTask) => Promise<void>;
  enqueueEscalation?: (input: EnqueueRefillEscalationInput) => Promise<void>;
  escalationDelayMinutes?: number;
  now?: () => Date;
  env?: NodeJS.ProcessEnv;
}) {
  const delayMinutes = resolveRefillEscalationDelayMinutes(escalationDelayMinutes, env);
  return async ({ tenantId, slotId, batchNumber, scheduleAtMs }: RefillEscalationTask): Promise<RefillEscalationResult> => {
    if (!Number.isSafeInteger(batchNumber) || batchNumber < 1) {
      throw new TypeError('batchNumber must be a positive integer');
    }
    const store = getStore();
    const slot = await store.getSlot(tenantId, slotId);
    const slotDuration = effectiveSlotDuration(slot);
    if (slot?.status !== 'open' || slotDuration === undefined) {
      return { status: 'skipped', reason: 'slot_not_open' };
    }
    const currentNow = now();
    if (!hasRefillLeadTime(slot.startAt, currentNow)) {
      return { status: 'skipped', reason: 'too_close' };
    }

    const dispatchId = refillTaskId({ tenantId, slotId, batchNumber });
    const dispatch = await store.getRefillDispatch(tenantId, dispatchId);
    if (!dispatch) {
      return { status: 'skipped', reason: 'dispatch_not_found' };
    }

    const isIncomplete = !dispatch.dispatchedAt;
    const slotAlreadyAdvanced = (slot.refillBatchSequence ?? 0) > batchNumber;
    if (isIncomplete && !slotAlreadyAdvanced) {
      if (dispatch.leaseUntil.getTime() > currentNow.getTime()) {
        return { status: 'busy' };
      }
      const hasEligibleRecipient = dispatch.recipients.length > 0
        || dispatch.notifiedUserIds.length > 0;
      if (!hasEligibleRecipient) {
        return { status: 'skipped', reason: 'dispatch_not_found' };
      }
    }

    if (!isIncomplete || !slotAlreadyAdvanced) {
      const deliveryAnchorMs = earliestDeliveryAnchorMs(dispatch)
        ?? (dispatch.notifiedUserIds.length > 0 ? dispatch.dispatchedAt?.getTime() : undefined);
      const requiredEscalationAt = deliveryAnchorMs !== undefined
        ? new Date(deliveryAnchorMs + delayMinutes * 60_000)
        : undefined;
      const baseEscalateAt = dispatch.escalationScheduleAt
        ?? (dispatch.dispatchedAt
          ? new Date(dispatch.dispatchedAt.getTime() + delayMinutes * 60_000)
          : new Date(dispatch.leaseUntil.getTime() + delayMinutes * 60_000));
      const escalateAt = requiredEscalationAt ?? baseEscalateAt;
      if (currentNow.getTime() < escalateAt.getTime()) {
        const rescheduleAtMs = escalateAt.getTime();
        // If this request IS already scheduled for >= escalateAt (e.g. the sole rescheduled task
        // arriving 1ms early), NEVER self-reschedule into ALREADY_EXISTS + 204; return 503 not_due!
        if (scheduleAtMs !== undefined && scheduleAtMs >= rescheduleAtMs) {
          return { status: 'not_due', escalateAt };
        }
        // Incoming task is strictly distinct from targetTaskId (either legacy no-header task or
        // an older scheduleAtMs < rescheduleAtMs): safe to retire with 204 only once the distinct
        // target task for rescheduleAtMs is confirmed enqueued.
        const hasLaterRescheduledTask = dispatch.escalationScheduleAtMs !== undefined
          && dispatch.escalationScheduleAtMs === rescheduleAtMs
          && scheduleAtMs !== dispatch.escalationScheduleAtMs;
        const needsNewRescheduleTask = requiredEscalationAt !== undefined
          && (
            !dispatch.escalationScheduleAt
            || dispatch.escalationScheduleAt.getTime() !== requiredEscalationAt.getTime()
            || (dispatch.escalationScheduleAtMs !== undefined && dispatch.escalationEnqueued !== true)
          );
        if (needsNewRescheduleTask && enqueueEscalation) {
          const taskId = refillEscalationTaskId({
            tenantId,
            slotId,
            batchNumber,
            scheduleAtMs: rescheduleAtMs,
          });
          await enqueueEscalation({
            tenantId,
            slotId,
            batchNumber,
            scheduleTime: escalateAt,
            scheduleAtMs: rescheduleAtMs,
            delayMinutes,
          });
          await store.markRefillEscalationRescheduled(tenantId, {
            dispatchId,
            scheduleAt: escalateAt,
            scheduleAtMs: rescheduleAtMs,
            taskId,
            delayMinutes,
          });
          return { status: 'rescheduled', escalateAt };
        }
        if (hasLaterRescheduledTask && dispatch.escalationEnqueued === true) {
          return { status: 'rescheduled', escalateAt };
        }
        return { status: 'not_due', escalateAt };
      }
    }

    let { excluded, maxBatchNumber, applications } = await collectExcludedUsersForSlot(
      store,
      tenantId,
      slotId,
      undefined,
      slot,
    );
    let hasActiveApp = slot.reviewingApplicationId !== undefined
      || applications.some(
        (a) => a.status === 'reviewing' || a.status === 'queued' || a.status === 'approved',
      );
    if (maxBatchNumber > batchNumber) {
      if (
        slot.nextBatchPendingTriggerId !== undefined
        && (slot.nextBatchTargetNumber === undefined || maxBatchNumber >= slot.nextBatchTargetNumber)
      ) {
        if (!hasActiveApp) {
          const slotDispatches = await store.listRefillDispatchesBySlot(tenantId, slotId);
          await enqueuePausedSupersededResumes({
            enqueue,
            tenantId,
            slotId,
            dispatches: slotDispatches,
            resumeTriggerId: slot.nextBatchPendingTriggerId,
          });
        }
        await store.clearSlotNextBatchPending(tenantId, slotId, slot.nextBatchPendingTriggerId);
      }
      return { status: 'skipped', reason: 'already_advanced' };
    }
    if (hasActiveApp) {
      return { status: 'skipped', reason: 'has_active_application' };
    }
    // Before returning or clearing nextBatchPendingTriggerId on an open slot with zero active apps,
    // always ensure any open pausedForReview dispatches are resumed (throwing -> 503 on enqueue failure).
    const slotDispatches = await store.listRefillDispatchesBySlot(tenantId, slotId);
    await enqueuePausedSupersededResumes({
      enqueue,
      tenantId,
      slotId,
      dispatches: slotDispatches,
      resumeTriggerId: slot.nextBatchPendingTriggerId ?? `escalate-${batchNumber}`,
    });
    const batchUserIds = new Set(dispatch.recipients.map((recipient) => recipient.userId));
    if (slot.nextBatchPendingTriggerId === undefined && applications.some((a) => batchUserIds.has(a.userId))) {
      return { status: 'skipped', reason: 'batch_has_application' };
    }
    // Evaluate active flex waitlists live at T=30m so:
    // - Flex waitlists registered after T=0 (e.g. T=5m) are still picked up at T=30m.
    // - Date-only stores (0 active flex waitlists at T=30m) never timer-advance date batches.
    if (!(await store.hasAnyActiveFlexWaitlist(tenantId, currentNow))) {
      return { status: 'skipped', reason: 'no_active_flex_waitlist' };
    }

    let activeSlot = slot;
    let activeSlotStartAt: Date = slot.startAt;
    let activeSlotDuration = slotDuration;
    if (isIncomplete) {
      const supersedeBeforeBatchNumber = Math.max(batchNumber, maxBatchNumber) + 1;
      try {
        await store.supersedeInProgressRefillDispatches(tenantId, slotId, {
          beforeBatchNumber: supersedeBeforeBatchNumber,
          requireLeaseExpired: true,
        });
      } catch (error) {
        if (isDispatchLeaseActiveError(error)) {
          return { status: 'busy' };
        }
        throw error;
      }
      const refreshedSlot = await store.getSlot(tenantId, slotId);
      const refreshedDuration = effectiveSlotDuration(refreshedSlot);
      if (refreshedSlot?.status !== 'open' || refreshedDuration === undefined) {
        return { status: 'skipped', reason: 'slot_not_open' };
      }
      if (!hasRefillLeadTime(refreshedSlot.startAt, now())) {
        return { status: 'skipped', reason: 'too_close' };
      }
      activeSlot = refreshedSlot;
      activeSlotStartAt = refreshedSlot.startAt;
      activeSlotDuration = refreshedDuration;
      ({ excluded, maxBatchNumber, applications } = await collectExcludedUsersForSlot(
        store,
        tenantId,
        slotId,
        undefined,
        activeSlot,
      ));
      hasActiveApp = activeSlot.reviewingApplicationId !== undefined
        || applications.some(
          (a) => a.status === 'reviewing' || a.status === 'queued' || a.status === 'approved',
        );
      if (maxBatchNumber > batchNumber) {
        return { status: 'skipped', reason: 'already_advanced' };
      }
      if (hasActiveApp) {
        return { status: 'skipped', reason: 'has_active_application' };
      }
      if (activeSlot.nextBatchPendingTriggerId === undefined && applications.some((a) => batchUserIds.has(a.userId))) {
        return { status: 'skipped', reason: 'batch_has_application' };
      }
    }

    const selected = await selectRefillCandidates(store, {
      tenantId,
      slotId,
      startAt: activeSlotStartAt,
      slotDuration: activeSlotDuration,
      ignoreDurationFilter: activeSlot.ignoreDurationFilter === true,
      excluded,
      limit: 1,
      currentNow,
    });
    if (selected.recipients.length === 0) {
      if (activeSlot.nextBatchPendingTriggerId !== undefined) {
        await store.clearSlotNextBatchPending(tenantId, slotId, activeSlot.nextBatchPendingTriggerId);
      }
      return { status: 'no_more_recipients' };
    }

    const nextBatchNumber = Math.max(batchNumber, maxBatchNumber) + 1;
    await enqueue({ tenantId, slotId, batchNumber: nextBatchNumber });
    if (activeSlot.nextBatchPendingTriggerId !== undefined) {
      await store.clearSlotNextBatchPending(tenantId, slotId, activeSlot.nextBatchPendingTriggerId);
    }
    return { status: 'enqueued', batchNumber: nextBatchNumber };
  };
}

export function createApplicationTimeoutProcessor({
  getStore,
  enqueueTimeout,
  enqueueNextBatch,
  onPromoted,
  timeoutMinutes,
  env = process.env,
}: {
  getStore: () => FirestoreAdapter;
  enqueueTimeout?: (input: EnqueueApplicationTimeoutInput) => Promise<void>;
  enqueueNextBatch?: (input: {
    tenantId: string;
    slotId: string;
    triggerApplicationId?: string;
    targetBatchNumber?: number;
  }) => Promise<NextRefillBatchResult | void>;
  onPromoted?: (event: {
    tenantId: string;
    slotId: string;
    timedOutApplication: StoredApplication;
    nextApplication: StoredApplication;
  }) => Promise<void> | void;
  timeoutMinutes?: number;
  env?: NodeJS.ProcessEnv;
}) {
  return async ({ tenantId, slotId, applicationId }: ApplicationTimeoutTask): Promise<AdvanceApplicationResult | { status: 'retry' }> => {
    const reviewTimeoutMinutes = resolveApplicationTimeoutMinutes(timeoutMinutes, env);
    const result = await getStore().timeoutApplication(tenantId, {
      slotId,
      applicationId,
      reviewTimeoutMinutes,
    });
    if (result.status === 'timed_out') {
      if (result.nextApplication) {
        if (enqueueTimeout) {
          await enqueueTimeout({
            tenantId,
            slotId,
            applicationId: result.nextApplication.id,
            ...(result.nextApplication.reviewDeadlineAt !== undefined
              ? { scheduleTime: result.nextApplication.reviewDeadlineAt }
              : { timeoutMinutes: reviewTimeoutMinutes }),
          });
        }
        if (onPromoted) {
          await onPromoted({
            tenantId,
            slotId,
            timedOutApplication: result.application,
            nextApplication: result.nextApplication,
          });
        }
      } else if (result.exhausted && enqueueNextBatch) {
        try {
          await enqueueNextBatch({
            tenantId,
            slotId,
            ...(result.nextBatchTargetNumber !== undefined && {
              targetBatchNumber: result.nextBatchTargetNumber,
            }),
          });
          await getStore().clearSlotNextBatchPending(tenantId, slotId, applicationId);
        } catch (error) {
          try {
            await getStore().releaseSlotNextBatchLease(tenantId, slotId, applicationId);
          } catch {
            // Lease expires naturally.
          }
          throw error;
        }
      }
    } else if (result.status === 'already_decided') {
      if (result.nextBatchBusy) {
        return { status: 'retry' };
      }
      if (result.nextBatchPending && enqueueNextBatch) {
        try {
          await enqueueNextBatch({
            tenantId,
            slotId,
            triggerApplicationId: applicationId,
            ...(result.nextBatchTargetNumber !== undefined && {
              targetBatchNumber: result.nextBatchTargetNumber,
            }),
          });
          await getStore().clearSlotNextBatchPending(tenantId, slotId, applicationId);
        } catch (error) {
          try {
            await getStore().releaseSlotNextBatchLease(tenantId, slotId, applicationId);
          } catch {
            // Lease expires naturally.
          }
          throw error;
        }
      } else if (enqueueNextBatch) {
        const store = getStore();
        const slot = await store.getSlot(tenantId, slotId);
        if (slot?.status === 'open') {
          const [dispatches, apps] = await Promise.all([
            store.listRefillDispatchesBySlot(tenantId, slotId),
            store.listApplicationsBySlot(tenantId, slotId),
          ]);
          const hasPaused = dispatches.some((d) => d.pausedForReview === true && d.dispatchedAt === undefined);
          const hasActive = apps.some((a) => a.status === 'reviewing' || a.status === 'queued' || a.status === 'approved');
          if (hasPaused && !hasActive) {
            await enqueueNextBatch({ tenantId, slotId, triggerApplicationId: applicationId });
          }
        }
      }
    }
    return result;
  };
}

export type SlotAutoCloseResult =
  | CloseSlotResult
  | { status: 'not_due'; closeAt: Date };

export function createSlotAutoCloseProcessor({
  getStore,
  now = () => new Date(),
  leadMinutes = REFILL_LEAD_MINUTES,
  onAutoClosed,
}: {
  getStore: () => FirestoreAdapter;
  now?: () => Date;
  leadMinutes?: number;
  onAutoClosed?: (event: {
    tenantId: string;
    slotId: string;
    slot: Slot;
    applications: StoredApplication[];
  }) => Promise<void> | void;
}) {
  if (!Number.isSafeInteger(leadMinutes) || leadMinutes < 1) {
    throw new TypeError('leadMinutes must be a positive integer');
  }
  return async ({ tenantId, slotId }: SlotAutoCloseTask): Promise<SlotAutoCloseResult> => {
    const store = getStore();
    const slot = await store.getSlot(tenantId, slotId);
    if (!slot) return { status: 'not_found' };
    if (slot.status === 'reserved') {
      return { status: 'already_reserved', approvedApplicationId: slot.approvedApplicationId };
    }
    if (slot.status === 'closed') {
      return { status: 'already_closed', closedReason: slot.closedReason };
    }
    if (slot.startAt !== undefined) {
      const closeAt = slotAutoCloseAt(slot.startAt, leadMinutes);
      if (now() < closeAt) return { status: 'not_due', closeAt };
    }
    const result = await store.closeSlot(tenantId, { slotId, reason: 'auto_closed' });
    if (result.status === 'closed' && onAutoClosed) {
      await onAutoClosed({ tenantId, slotId, slot: result.slot, applications: result.applications });
    }
    return result;
  };
}
