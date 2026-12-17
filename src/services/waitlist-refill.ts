import { createHash } from 'node:crypto';
import { type FirestoreAdapter } from '../data/firestore-adapter.js';
import {
  effectiveSlotDuration,
  hasRefillLeadTime,
  isBookableMenu,
  isDuration,
  jstDateString,
  REFILL_LEAD_MINUTES,
  refillTargetDate,
  type AdvanceApplicationResult,
  type BeginRefillPushAttemptResult,
  type ClaimFlexDailyNotificationResult,
  type ClaimProvisionalCrossDayRetryResult,
  type CloseSlotResult,
  type FlexWaitlistBand,
  type RefillDispatch,
  type RefillNotificationSource,
  type RefillRecipient,
  type RolloverFlexDailyNotificationResult,
  type Slot,
  type StoredApplication,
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
    for (const recipient of dispatch.recipients) excluded.add(recipient.userId);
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
    userId,
    currentNow,
  }: {
    tenantId: string;
    slotId: string;
    targetDate: string;
    band: FlexWaitlistBand;
    slotDuration: number;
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
    if (!isBookableMenu(menu) || !menu.name?.trim() || menu.durationMinutes > slotDuration) return null;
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
  { tenantId, slotDuration, recipient }: { tenantId: string; slotDuration: number; recipient: RefillRecipient },
): Promise<RefillRecipient | null> {
  if (!recipient.menuId) return recipient;
  const menu = await store.getMenu(tenantId, recipient.menuId);
  if (!isBookableMenu(menu) || !menu.name?.trim() || menu.durationMinutes > slotDuration) return null;
  return { ...recipient, menuName: menu.name.trim() };
}

async function selectRefillCandidates(
  store: FirestoreAdapter,
  {
    tenantId,
    slotId,
    startAt,
    slotDuration,
    excluded,
    limit,
    flexLimit = limit,
    currentNow,
  }: {
    tenantId: string;
    slotId: string;
    startAt: Date;
    slotDuration: number;
    excluded: ReadonlySet<string>;
    limit: number;
    flexLimit?: number;
    currentNow: Date;
  },
): Promise<SelectedRefillCandidates> {
  const targetDate = refillTargetDate(startAt);
  const excludeUserIds = [...excluded];
  const matching = await store.listMatchingWaitlists(tenantId, {
    slotId,
    targetDate,
    slotDurationMinutes: slotDuration,
    ...(excludeUserIds.length > 0 && { excludeUserIds }),
  });

  const dateRecipients: RefillRecipient[] = [];
  const seen = new Set<string>();
  for (const { userId, menuId, freeTextMenu } of matching) {
    if (!userId || seen.has(userId)) continue;
    if (menuId !== undefined) {
      const menu = await store.getMenu(tenantId, menuId);
      if (!isBookableMenu(menu) || !menu.name?.trim() || menu.durationMinutes > slotDuration) continue;
      dateRecipients.push({ userId, menuId, menuName: menu.name.trim(), source: 'date' });
    } else {
      const label = freeTextMenu?.trim();
      if (!label) continue;
      dateRecipients.push({ userId, menuId: '', menuName: label, source: 'date' });
    }
    seen.add(userId);
    if (dateRecipients.length === limit) break;
  }

  if (dateRecipients.length > 0) {
    return { source: 'date', recipients: dateRecipients };
  }

  const band = classifyFlexWaitlistBand(startAt);
  const activeFlex = await store.listActiveFlexWaitlistsByBand(tenantId, band, currentNow);
  if (activeFlex.length === 0) {
    return { source: 'flex', band, recipients: [] };
  }

  const [dateWaitlistUserIds, menus] = await Promise.all([
    store.listWaitingUserIdsByDate(tenantId, { targetDate, slotId }),
    store.listMenus(tenantId),
  ]);
  const dateUserSet = new Set(dateWaitlistUserIds);
  const menuById = new Map(menus.map((menu) => [menu.id, menu]));
  const hasStoreMenus = menus.some((menu) => isBookableMenu(menu));
  const todayJst = jstDateString(currentNow);

  const flexRecipients: RefillRecipient[] = [];
  for (const record of activeFlex) {
    const { userId } = record;
    if (!userId || seen.has(userId)) continue;
    if (record.expiresAt.getTime() <= currentNow.getTime()) continue;
    if (excluded.has(userId)) continue;
    if (dateUserSet.has(userId)) continue;
    if (record.lastNotifiedJstDate === todayJst) continue;
    if (await store.hasFlexDailyNotification(tenantId, userId, todayJst)) continue;

    const profile = await store.getWaitlistProfile(tenantId, userId);
    if (!profile) continue;
    if (profile.menuId !== undefined) {
      const menu = menuById.get(profile.menuId) ?? await store.getMenu(tenantId, profile.menuId);
      if (!isBookableMenu(menu) || !menu.name?.trim() || menu.durationMinutes > slotDuration) continue;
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
    seen.add(userId);
    if (flexRecipients.length >= flexLimit) break;
  }

  return { source: 'flex', band, recipients: flexRecipients };
}

export function createWaitlistRefill({
  getStore,
  push,
  enqueueEscalation,
  escalationDelayMinutes,
  now = () => new Date(),
  env = process.env,
  limit = Number(env.REFILL_NOTIFY_LIMIT ?? 3),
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
  if (!Number.isSafeInteger(limit) || limit < 1) throw new Error('REFILL_NOTIFY_LIMIT must be a positive integer');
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
    ): Promise<'retry' | void> => {
      if (enqueueEscalation) {
        try {
          await enqueueEscalation({
            tenantId,
            slotId,
            batchNumber: resolvedBatchNumber,
            scheduleTime,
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
            await store.updateRefillDispatch(tenantId, dispatchId, dispatchLeaseUntil, { releaseLease: true });
          } catch {
            // Lease will expire naturally if release fails.
          }
          return 'retry';
        }
      }
      await store.updateRefillDispatch(tenantId, dispatchId, dispatchLeaseUntil, { escalationEnqueued: true });
    };

    const releaseLeaseBestEffort = async (leaseUntil: Date): Promise<void> => {
      try {
        await store.updateRefillDispatch(tenantId, dispatchId, leaseUntil, { releaseLease: true });
      } catch {
        // Lease will expire naturally if release fails.
      }
    };

    const releaseDailyOrThrow = async (
      userId: string,
      jstDate: string,
      lineRetryKey: string,
      leaseUntil: Date,
      options: { allowPushAttempted?: boolean } = {},
    ): Promise<void> => {
      try {
        await store.releaseFlexDailyNotificationClaim(tenantId, {
          userId,
          jstDate,
          dispatchId,
          retryKey: lineRetryKey,
          ...(options.allowPushAttempted && { allowPushAttempted: true }),
        });
      } catch (error) {
        logError(JSON.stringify({
          event: 'waitlist_refill_release_flex_claim_failed',
          tenantId,
          slotId,
          ...describeError(error),
        }));
        await releaseLeaseBestEffort(leaseUntil);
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
            await releaseLeaseBestEffort(leasedDispatch.leaseUntil);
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
    ): Promise<void> => {
      const latest = await store.getRefillDispatch(tenantId, dispatchId) ?? leasedDispatch;
      // Only converge recipients confirmed as sent (notifiedUserIds).
      // Never write owned_sent/lastNotifiedJstDate for uncertain pushAttempted && !sent && !permanentFailed recipients;
      // leaving their claim as owned_pending preserves at-most-once protection without false sent attribution.
      await convergeNotifiedFlexClaims(
        { ...latest, leaseUntil: leasedDispatch.leaseUntil },
        { throwOnError: true },
      );
      const notifiedSet = new Set(latest.notifiedUserIds);
      const processedSet = new Set([...latest.notifiedUserIds, ...latest.failedUserIds]);
      const fallbackJstDate = jstDateString(now());
      for (const recipient of latest.recipients) {
        if (notifiedSet.has(recipient.userId)) continue;
        const source = recipient.source ?? latest.source ?? 'date';
        if (source !== 'flex') continue;
        const isPermanentFailed = recipient.permanentFailed === true;
        const isUnattempted = !processedSet.has(recipient.userId) && recipient.pushAttempted !== true;
        const claimJstDate = recipient.claimedJstDate ?? fallbackJstDate;
        const lineRetryKey = recipient.retryKey ?? retryKey(dispatchId, recipient.userId, claimJstDate);
        if (isPermanentFailed || isUnattempted) {
          await releaseDailyOrThrow(recipient.userId, claimJstDate, lineRetryKey, leasedDispatch.leaseUntil, {
            allowPushAttempted: isPermanentFailed,
          });
        }
        // Release any unattempted provisional Day D+1 claim (never leave orphaned provisional claims on interrupt).
        const provDate = recipient.provisionalClaimJstDate;
        if (
          provDate
          && provDate !== claimJstDate
          && (isPermanentFailed || recipient.retriedOnJstDate !== provDate)
        ) {
          await releaseDailyOrThrow(recipient.userId, provDate, lineRetryKey, leasedDispatch.leaseUntil, {
            allowPushAttempted: isPermanentFailed,
          });
        }
      }
      const hasKeptRecipient = latest.notifiedUserIds.length > 0
        || latest.failedUserIds.length > 0
        || latest.recipients.some((r) => r.pushAttempted === true || r.permanentFailed === true);
      try {
        if (!hasKeptRecipient && reason === 'has_active_application') {
          await store.abortSuppressedRefillDispatch(
            tenantId,
            dispatchId,
            leasedDispatch.leaseUntil,
            slotId,
            resolvedBatchNumber,
          );
        } else {
          await store.updateRefillDispatch(tenantId, dispatchId, leasedDispatch.leaseUntil, {
            trimRecipientsToProcessed: true,
          });
        }
      } catch (error) {
        await releaseLeaseBestEffort(leasedDispatch.leaseUntil);
        throw error;
      }
    };

    const existing = await store.getRefillDispatch(tenantId, dispatchId);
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
      return finalizePendingEscalation(leased.leaseUntil, scheduleTime);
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
      || (!existing.dispatchedAt && existing.recipients.length === 0);
    if (needsCandidateSelection) {
      const { excluded } = await collectExcludedUsersForSlot(store, tenantId, slotId, dispatchId, slot);
      const selected = await selectRefillCandidates(store, {
        tenantId,
        slotId,
        startAt: slot.startAt,
        slotDuration,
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
          await cleanupInterruptedDispatch(cleanupDispatch, dispatch);
        }
      }
      return;
    }
    if (dispatch === 'busy') return 'busy';
    if (dispatch.dispatchedAt && dispatch.escalationPending) {
      const scheduleTime = dispatch.escalationScheduleAt
        ?? new Date(dispatch.dispatchedAt.getTime() + delayMinutes * 60_000);
      return finalizePendingEscalation(dispatch.leaseUntil, scheduleTime);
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
    let totalEffectiveRecipients = dispatch.recipients.length;

    const recordPostPushSuccess = async (
      userId: string,
      flexDaily?: { jstDate: string; retryKey: string; releaseJstDate?: string },
    ): Promise<void> => {
      try {
        await store.recordRefillPushSucceeded(tenantId, {
          dispatchId,
          leaseUntil: dispatch.leaseUntil,
          userId,
          ...(flexDaily && { flexDaily }),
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

    const recordPermanentFailure = async (userId: string): Promise<void> => {
      try {
        await store.updateRefillDispatch(tenantId, dispatchId, dispatch.leaseUntil, {
          userId,
          failed: true,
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
      jstDate: string,
      lineRetryKey: string,
    ): Promise<void> => {
      try {
        await store.clearRefillPushAttemptOnRateLimit(tenantId, {
          dispatchId,
          leaseUntil: dispatch.leaseUntil,
          userId,
          flexDaily: { jstDate, retryKey: lineRetryKey },
          now: now(),
        });
      } catch (error) {
        logError(JSON.stringify({
          event: 'waitlist_refill_dispatch_update_failed',
          tenantId,
          slotId,
          ...describeError(error),
        }));
      }
    };

    const clearProvisionalOnRateLimit = async (
      userId: string,
      provisionalJstDate: string,
      lineRetryKey: string,
    ): Promise<void> => {
      try {
        await store.clearProvisionalCrossDayRetryOnRateLimit(tenantId, {
          dispatchId,
          leaseUntil: dispatch.leaseUntil,
          userId,
          provisionalJstDate,
          retryKey: lineRetryKey,
          now: now(),
        });
      } catch (error) {
        logError(JSON.stringify({
          event: 'waitlist_refill_dispatch_update_failed',
          tenantId,
          slotId,
          ...describeError(error),
        }));
        // Fallback: independently release provisional Day D+1 claim (throws 503 if release fails).
        await releaseDailyOrThrow(userId, provisionalJstDate, lineRetryKey, dispatch.leaseUntil, {
          allowPushAttempted: true,
        });
      }
    };

    const confirmCrossDayFirst409 = async (
      userId: string,
      originJstDate: string,
      provisionalJstDate: string,
      lineRetryKey: string,
    ): Promise<void> => {
      try {
        await store.recordRefillPushSucceeded(tenantId, {
          dispatchId,
          leaseUntil: dispatch.leaseUntil,
          userId,
          flexDaily: {
            jstDate: originJstDate,
            retryKey: lineRetryKey,
            releaseJstDate: provisionalJstDate,
          },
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
        // Independent fallbacks so next redelivery NEVER re-consumes Day D+1 or releases Day D:
        try {
          await store.releaseFlexDailyNotificationClaim(tenantId, {
            userId,
            jstDate: provisionalJstDate,
            dispatchId,
            retryKey: lineRetryKey,
            allowPushAttempted: true,
          });
        } catch (err) {
          logError(JSON.stringify({
            event: 'waitlist_refill_release_flex_claim_failed',
            tenantId,
            slotId,
            ...describeError(err),
          }));
        }
        try {
          await store.updateRefillDispatch(tenantId, dispatchId, dispatch.leaseUntil, {
            markConfirmed409: { userId, jstDate: originJstDate },
          });
        } catch (err) {
          logError(JSON.stringify({
            event: 'waitlist_refill_dispatch_update_failed',
            tenantId,
            slotId,
            ...describeError(err),
          }));
        }
        try {
          await store.confirmFlexDailyNotificationSent(tenantId, {
            userId,
            jstDate: originJstDate,
            dispatchId,
            retryKey: lineRetryKey,
            now: now(),
          });
        } catch (err) {
          logError(JSON.stringify({
            event: 'waitlist_refill_mark_flex_notified_failed',
            tenantId,
            slotId,
            ...describeError(err),
          }));
        }
        hasRetryableFailure = true;
      }
    };

    const handleFlexPermanentPushFailure = async (
      userId: string,
      jstDates: string[],
      lineRetryKey: string,
    ): Promise<void> => {
      const uniqueDates = [...new Set(jstDates)];
      try {
        await store.recordRefillPushPermanentFailure(tenantId, {
          dispatchId,
          leaseUntil: dispatch.leaseUntil,
          userId,
          flexDaily: { jstDates: uniqueDates, retryKey: lineRetryKey },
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
        let releaseError: unknown;
        for (const jstDate of uniqueDates) {
          try {
            await store.releaseFlexDailyNotificationClaim(tenantId, {
              userId,
              jstDate,
              dispatchId,
              retryKey: lineRetryKey,
              allowPushAttempted: true,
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
        }
        try {
          await store.updateRefillDispatch(tenantId, dispatchId, dispatch.leaseUntil, {
            markPermanentFailedUserId: userId,
          });
        } catch {
          // Best-effort marker; 503 retry will reconcile dispatch state.
        }
        if (releaseError !== undefined) {
          await releaseLeaseBestEffort(dispatch.leaseUntil);
          throw releaseError;
        }
        hasRetryableFailure = true;
      }
    };

    if (isFreshFlexBatch) {
      let claimedCount = 0;
      const defaultBand = dispatch.band ?? classifyFlexWaitlistBand(slot.startAt);
      for (const candidate of flexCandidatePool) {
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
        if (claim === 'already_claimed') continue;

        claimedCount++;
        totalEffectiveRecipients = claimedCount;

        if (claim === 'owned_sent') {
          await recordPostPushSuccess(verified.userId, { jstDate: activeClaimJstDate, retryKey: activeRetryKey });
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
          userId: verified.userId,
          currentNow: prePushNow,
        });
        if (!prePushVerified) {
          await releaseDailyOrThrow(verified.userId, activeClaimJstDate, activeRetryKey, dispatch.leaseUntil);
          try {
            await store.updateRefillDispatch(tenantId, dispatchId, dispatch.leaseUntil, {
              removeRecipientUserId: verified.userId,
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
        // evaluates live `now()` INSIDE the transaction AND immediately after commit before calling push().
        let gate: BeginRefillPushAttemptResult | undefined;
        let skipCandidate = false;
        let breakLoop = false;
        for (let gateAttempt = 0; gateAttempt < 3; gateAttempt++) {
          try {
            gate = await store.beginRefillPushAttempt(tenantId, {
              dispatchId,
              leaseUntil: dispatch.leaseUntil,
              slotId,
              userId: prePushVerified.userId,
              flexDaily: { jstDate: activeClaimJstDate, retryKey: activeRetryKey },
              now,
            });
          } catch (error) {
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
          let rolloverTargetDate: string | undefined;
          let allowReleaseCommittedUnpushed = false;
          if (gate.status === 'date_rolled_over') {
            rolloverTargetDate = gate.currentJstDate;
          } else if (gate.status === 'ready') {
            // Post-commit JST date check: push() has NOT been called yet; if clock crossed midnight
            // while awaiting commit response, atomically roll over Day D -> Day D+1 before initial push!
            const postCommitJstDate = jstDateString(now());
            if (postCommitJstDate !== activeClaimJstDate) {
              rolloverTargetDate = postCommitJstDate;
              allowReleaseCommittedUnpushed = true;
            }
          }
          if (!rolloverTargetDate) break;

          const nextRetryKey = retryKey(dispatchId, prePushVerified.userId, rolloverTargetDate);
          let rolledClaim: RolloverFlexDailyNotificationResult;
          try {
            rolledClaim = await store.rolloverFlexDailyNotificationClaim(tenantId, {
              dispatchId,
              leaseUntil: dispatch.leaseUntil,
              slotId,
              userId: prePushVerified.userId,
              fromJstDate: activeClaimJstDate,
              fromRetryKey: activeRetryKey,
              toJstDate: rolloverTargetDate,
              toRetryKey: nextRetryKey,
              allowReleasePushAttemptedFrom: allowReleaseCommittedUnpushed,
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
            breakLoop = true;
            break;
          }
          if (rolledClaim === 'prior_owned_sent') {
            await recordPostPushSuccess(prePushVerified.userId, { jstDate: activeClaimJstDate, retryKey: activeRetryKey });
            skipCandidate = true;
            break;
          }
          if (rolledClaim === 'already_claimed' || rolledClaim === 'prior_push_attempted') {
            try {
              await store.updateRefillDispatch(tenantId, dispatchId, dispatch.leaseUntil, {
                removeRecipientUserId: prePushVerified.userId,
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
            await recordPostPushSuccess(prePushVerified.userId, { jstDate: activeClaimJstDate, retryKey: activeRetryKey });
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
        if (gate.status === 'slot_unavailable' || gate.status === 'has_active_application') {
          interruptedReason = gate.status;
          break;
        }
        if (gate.status === 'already_sent') {
          await recordPostPushSuccess(prePushVerified.userId, { jstDate: activeClaimJstDate, retryKey: activeRetryKey });
          continue;
        }
        if (gate.status === 'claim_lost') {
          try {
            await store.updateRefillDispatch(tenantId, dispatchId, dispatch.leaseUntil, {
              removeRecipientUserId: prePushVerified.userId,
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

        let pushSucceeded = false;
        try {
          await push(
            tenantId,
            prePushVerified.userId,
            [buildRefillOfferCard(
              gate.slot.startAt,
              gate.durationMinutes,
              applyUri,
              prePushVerified,
              { flexStopUri },
            )],
            activeRetryKey,
          );
          pushSucceeded = true;
        } catch (error) {
          if (isRetryableLinePushError(error)) {
            if (isExplicitRateLimit429Error(error)) {
              // Initial explicit 429 guarantees LINE did not deliver: clear pushAttempted so
              // interruption/close releases the daily claim and midnight rollover uses a fresh key.
              await clearPushAttemptOnRateLimit(prePushVerified.userId, activeClaimJstDate, activeRetryKey);
            }
            hasRetryableFailure = true;
          } else {
            await handleFlexPermanentPushFailure(prePushVerified.userId, [activeClaimJstDate], activeRetryKey);
          }
        }
        if (!pushSucceeded) continue;

        await recordPostPushSuccess(prePushVerified.userId, { jstDate: activeClaimJstDate, retryKey: activeRetryKey });
      }
    } else {
      const converged = await convergeNotifiedFlexClaims(dispatch);
      if (!converged) hasRetryableFailure = true;

      const processed = new Set([...dispatch.notifiedUserIds, ...dispatch.failedUserIds]);
      const pendingRecipients = dispatch.recipients.filter(({ userId }) => !processed.has(userId));
      if (pendingRecipients.length === 0) {
        const liveCheck = await checkSlotOpenWithoutActiveApplications(store, tenantId, slotId, now());
        if (liveCheck.ok) {
          didDispatchOpenSlot = true;
        } else {
          interruptedReason = liveCheck.reason;
        }
      }
      for (const recipient of pendingRecipients) {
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
          const wasAlreadyAttemptedBeforeCall = recipient.pushAttempted === true;
          let claimJstDate = recipient.claimedJstDate ?? todayJst;
          let flexRetryKey = recipient.retryKey ?? retryKey(dispatchId, userId, claimJstDate);
          let provisionalClaimJstDate = recipient.provisionalClaimJstDate;
          let alreadyRetriedOnProvisionalDate = false;
          if (recipient.permanentFailed === true) {
            const datesToRelease = [
              claimJstDate,
              ...(provisionalClaimJstDate ? [provisionalClaimJstDate] : []),
            ];
            await handleFlexPermanentPushFailure(userId, datesToRelease, flexRetryKey);
            continue;
          }
          if (recipient.confirmed409JstDate) {
            await recordPostPushSuccess(userId, {
              jstDate: recipient.confirmed409JstDate,
              retryKey: flexRetryKey,
              ...(provisionalClaimJstDate && { releaseJstDate: provisionalClaimJstDate }),
            });
            continue;
          }

          let claim: ClaimFlexDailyNotificationResult;
          if (claimJstDate !== todayJst) {
            if (!wasAlreadyAttemptedBeforeCall) {
              // Unattempted Day D recipient (!pushAttempted, including after initial explicit 429):
              // atomically release Day D claim and claim Day D+1 with a fresh Day D+1 retryKey.
              const nextRetryKey = retryKey(dispatchId, userId, todayJst);
              let rolled: RolloverFlexDailyNotificationResult;
              try {
                rolled = await store.rolloverFlexDailyNotificationClaim(tenantId, {
                  dispatchId,
                  leaseUntil: dispatch.leaseUntil,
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
              if (rolled === 'prior_owned_sent') {
                await recordPostPushSuccess(userId, { jstDate: claimJstDate, retryKey: flexRetryKey });
                continue;
              }
              if (rolled === 'already_claimed') {
                await recordPermanentFailure(userId);
                continue;
              }
              if (rolled === 'prior_push_attempted') {
                // Daily doc had pushAttempted=true: reserve provisional Day D+1 claim with original Day D key.
                let prov: ClaimProvisionalCrossDayRetryResult;
                try {
                  prov = await store.claimProvisionalCrossDayRetry(tenantId, {
                    dispatchId,
                    leaseUntil: dispatch.leaseUntil,
                    slotId,
                    userId,
                    originJstDate: claimJstDate,
                    provisionalJstDate: todayJst,
                    retryKey: flexRetryKey,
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
                if (prov.status === 'origin_owned_sent' || prov.status === 'origin_409_recovered') {
                  await recordPostPushSuccess(userId, { jstDate: claimJstDate, retryKey: flexRetryKey });
                  continue;
                }
                if (prov.status === 'provisional_owned_sent') {
                  await recordPostPushSuccess(userId, {
                    jstDate: todayJst,
                    retryKey: flexRetryKey,
                    releaseJstDate: claimJstDate,
                  });
                  continue;
                }
                if (prov.status === 'already_claimed') {
                  await recordPermanentFailure(userId);
                  continue;
                }
                provisionalClaimJstDate = todayJst;
                alreadyRetriedOnProvisionalDate = prov.alreadyRetriedOnProvisionalDate;
                claim = prov.status;
              } else {
                claimJstDate = todayJst;
                flexRetryKey = nextRetryKey;
                provisionalClaimJstDate = undefined;
                claim = rolled;
              }
            } else {
              // Unknown-result Day D attempt (5xx / network / timeout / post-200 DB failure):
              // preserve original Day D X-Line-Retry-Key and reserve provisional Day D+1 claim
              // to prevent 2 sends on Day D+1 if LINE returns 200 OK on retry.
              let prov: ClaimProvisionalCrossDayRetryResult;
              try {
                prov = await store.claimProvisionalCrossDayRetry(tenantId, {
                  dispatchId,
                  leaseUntil: dispatch.leaseUntil,
                  slotId,
                  userId,
                  originJstDate: claimJstDate,
                  provisionalJstDate: todayJst,
                  retryKey: flexRetryKey,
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
              if (prov.status === 'origin_owned_sent' || prov.status === 'origin_409_recovered') {
                await recordPostPushSuccess(userId, { jstDate: claimJstDate, retryKey: flexRetryKey });
                continue;
              }
              if (prov.status === 'provisional_owned_sent') {
                await recordPostPushSuccess(userId, {
                  jstDate: todayJst,
                  retryKey: flexRetryKey,
                  releaseJstDate: claimJstDate,
                });
                continue;
              }
              if (prov.status === 'already_claimed') {
                await recordPermanentFailure(userId);
                continue;
              }
              provisionalClaimJstDate = todayJst;
              alreadyRetriedOnProvisionalDate = prov.alreadyRetriedOnProvisionalDate;
              claim = prov.status;
            }
          } else {
            try {
              claim = await store.claimFlexDailyNotification(tenantId, {
                userId,
                jstDate: claimJstDate,
                dispatchId,
                slotId,
                retryKey: flexRetryKey,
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
          }
          if (claim === 'already_claimed') {
            await recordPermanentFailure(userId);
            continue;
          }
          if (claim === 'owned_sent') {
            await recordPostPushSuccess(userId, { jstDate: claimJstDate, retryKey: flexRetryKey });
            continue;
          }

          // Revalidate flex waitlist & menu before the final transactional push gate.
          const prePushNow = now();
          const effectiveBand = recipient.band ?? dispatch.band ?? classifyFlexWaitlistBand(liveCheck.slot.startAt);
          const prePushVerified = await revalidateFlexRecipient(store, {
            tenantId,
            slotId,
            targetDate: refillTargetDate(liveCheck.slot.startAt),
            band: effectiveBand,
            slotDuration: liveCheck.durationMinutes,
            userId,
            currentNow: prePushNow,
          });
          if (!prePushVerified) {
            if (!wasAlreadyAttemptedBeforeCall) {
              await releaseDailyOrThrow(userId, claimJstDate, flexRetryKey, dispatch.leaseUntil);
            } else if (provisionalClaimJstDate && !alreadyRetriedOnProvisionalDate) {
              await releaseDailyOrThrow(userId, provisionalClaimJstDate, flexRetryKey, dispatch.leaseUntil);
            }
            await recordPermanentFailure(userId);
            continue;
          }

          // Final transactional gate immediately before LINE push (in-tx live clock + post-commit clock check).
          let gate: BeginRefillPushAttemptResult | undefined;
          let skipRecipient = false;
          let breakLoop = false;
          for (let gateAttempt = 0; gateAttempt < 3; gateAttempt++) {
            try {
              gate = await store.beginRefillPushAttempt(tenantId, {
                dispatchId,
                leaseUntil: dispatch.leaseUntil,
                slotId,
                userId,
                flexDaily: {
                  jstDate: claimJstDate,
                  retryKey: flexRetryKey,
                  ...(provisionalClaimJstDate && { provisionalJstDate: provisionalClaimJstDate }),
                },
                now,
              });
            } catch (error) {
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
            let rolloverTargetDate: string | undefined;
            let allowReleaseCommittedUnpushed = false;
            if (gate.status === 'date_rolled_over') {
              rolloverTargetDate = gate.currentJstDate;
            } else if (gate.status === 'ready') {
              // Post-commit JST date check on BOTH initial and retry gates:
              // never call push() on Day D+1 without holding a Day D+1 (or provisional Day D+1) claim!
              const postCommitJstDate = jstDateString(now());
              const effectiveReservedDate = provisionalClaimJstDate ?? claimJstDate;
              if (postCommitJstDate !== effectiveReservedDate) {
                rolloverTargetDate = postCommitJstDate;
                allowReleaseCommittedUnpushed = !wasAlreadyAttemptedBeforeCall;
              }
            }
            if (!rolloverTargetDate) break;

            if (!wasAlreadyAttemptedBeforeCall) {
              const nextRetryKey = retryKey(dispatchId, userId, rolloverTargetDate);
              let rolled: RolloverFlexDailyNotificationResult;
              try {
                rolled = await store.rolloverFlexDailyNotificationClaim(tenantId, {
                  dispatchId,
                  leaseUntil: dispatch.leaseUntil,
                  slotId,
                  userId,
                  fromJstDate: claimJstDate,
                  fromRetryKey: flexRetryKey,
                  toJstDate: rolloverTargetDate,
                  toRetryKey: nextRetryKey,
                  allowReleasePushAttemptedFrom: allowReleaseCommittedUnpushed,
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
                breakLoop = true;
                break;
              }
              if (rolled === 'prior_owned_sent') {
                await recordPostPushSuccess(userId, { jstDate: claimJstDate, retryKey: flexRetryKey });
                skipRecipient = true;
                break;
              }
              if (rolled === 'already_claimed') {
                await recordPermanentFailure(userId);
                skipRecipient = true;
                break;
              }
              if (rolled !== 'prior_push_attempted') {
                claimJstDate = rolloverTargetDate;
                flexRetryKey = nextRetryKey;
                provisionalClaimJstDate = undefined;
                if (rolled === 'owned_sent') {
                  await recordPostPushSuccess(userId, { jstDate: claimJstDate, retryKey: flexRetryKey });
                  skipRecipient = true;
                  break;
                }
                gate = undefined;
                continue;
              }
            }

            // Unknown-result Day D attempt crossed midnight right before gate: reserve provisional claim on rolloverTargetDate.
            let prov: ClaimProvisionalCrossDayRetryResult;
            try {
              prov = await store.claimProvisionalCrossDayRetry(tenantId, {
                dispatchId,
                leaseUntil: dispatch.leaseUntil,
                slotId,
                userId,
                originJstDate: claimJstDate,
                provisionalJstDate: rolloverTargetDate,
                retryKey: flexRetryKey,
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
              breakLoop = true;
              break;
            }
            if (prov.status === 'origin_owned_sent' || prov.status === 'origin_409_recovered') {
              await recordPostPushSuccess(userId, { jstDate: claimJstDate, retryKey: flexRetryKey });
              skipRecipient = true;
              break;
            }
            if (prov.status === 'provisional_owned_sent') {
              await recordPostPushSuccess(userId, {
                jstDate: rolloverTargetDate,
                retryKey: flexRetryKey,
                releaseJstDate: claimJstDate,
              });
              skipRecipient = true;
              break;
            }
            if (prov.status === 'already_claimed') {
              await recordPermanentFailure(userId);
              skipRecipient = true;
              break;
            }
            provisionalClaimJstDate = rolloverTargetDate;
            alreadyRetriedOnProvisionalDate = prov.alreadyRetriedOnProvisionalDate;
            gate = undefined;
          }
          if (breakLoop) break;
          if (skipRecipient) continue;
          if (!gate || gate.status === 'date_rolled_over') {
            hasRetryableFailure = true;
            break;
          }
          if (gate.status === 'slot_unavailable' || gate.status === 'has_active_application') {
            interruptedReason = gate.status;
            break;
          }
          if (gate.status === 'already_sent') {
            if (provisionalClaimJstDate && gate.confirmedJstDate === provisionalClaimJstDate) {
              await recordPostPushSuccess(userId, {
                jstDate: provisionalClaimJstDate,
                retryKey: flexRetryKey,
                releaseJstDate: claimJstDate,
              });
            } else {
              await recordPostPushSuccess(userId, {
                jstDate: claimJstDate,
                retryKey: flexRetryKey,
                ...(provisionalClaimJstDate && { releaseJstDate: provisionalClaimJstDate }),
              });
            }
            continue;
          }
          if (gate.status === 'claim_lost') {
            await recordPermanentFailure(userId);
            continue;
          }
          if (provisionalClaimJstDate) {
            alreadyRetriedOnProvisionalDate = gate.alreadyRetriedOnProvisionalDate === true;
          }
          // Structural invariant: never call push() unless today's JST date matches the reserved claim date.
          if (jstDateString(now()) !== (provisionalClaimJstDate ?? claimJstDate)) {
            hasRetryableFailure = true;
            break;
          }

          let pushSucceeded = false;
          let pushResult: Awaited<ReturnType<typeof push>> | undefined;
          try {
            pushResult = await push(
              tenantId,
              userId,
              [buildRefillOfferCard(
                gate.slot.startAt,
                gate.durationMinutes,
                applyUri,
                prePushVerified,
                { flexStopUri },
              )],
              flexRetryKey,
            );
            pushSucceeded = true;
          } catch (error) {
            if (isRetryableLinePushError(error)) {
              if (isExplicitRateLimit429Error(error)) {
                if (!wasAlreadyAttemptedBeforeCall) {
                  await clearPushAttemptOnRateLimit(userId, claimJstDate, flexRetryKey);
                } else if (provisionalClaimJstDate && !alreadyRetriedOnProvisionalDate) {
                  // Cross-day first retry hit explicit 429 (guaranteed undelivered on Day D+1):
                  // release provisional Day D+1 claim and clear retriedOnJstDate while preserving Day D pushAttempted.
                  await clearProvisionalOnRateLimit(userId, provisionalClaimJstDate, flexRetryKey);
                }
              }
              hasRetryableFailure = true;
            } else {
              const datesToRelease = [
                claimJstDate,
                ...(provisionalClaimJstDate ? [provisionalClaimJstDate] : []),
              ];
              await handleFlexPermanentPushFailure(userId, datesToRelease, flexRetryKey);
            }
          }
          if (!pushSucceeded) continue;

          if (provisionalClaimJstDate) {
            if (pushResult === 'already_accepted') {
              if (!alreadyRetriedOnProvisionalDate) {
                // First Day D+1 retry received 409 Conflict -> LINE already accepted on Day D:
                // confirm Day D as owned_sent and release provisional Day D+1 claim (with independent fallback).
                await confirmCrossDayFirst409(userId, claimJstDate, provisionalClaimJstDate, flexRetryKey);
              } else {
                // 2nd+ Day D+1 retry received 409 Conflict -> at-most-once protection for Day D+1;
                // never release past Day D claim on a 409 path.
                await recordPostPushSuccess(userId, {
                  jstDate: provisionalClaimJstDate,
                  retryKey: flexRetryKey,
                });
              }
            } else {
              // 200 OK newly delivered on Day D+1: confirm Day D+1 as owned_sent and release stale Day D claim.
              await recordPostPushSuccess(userId, {
                jstDate: provisionalClaimJstDate,
                retryKey: flexRetryKey,
                releaseJstDate: claimJstDate,
              });
            }
          } else {
            await recordPostPushSuccess(userId, { jstDate: claimJstDate, retryKey: flexRetryKey });
          }
        } else {
          const lineRetryKey = retryKey(dispatchId, userId);
          const verifiedDate = await revalidateDateRecipient(store, {
            tenantId,
            slotDuration: liveCheck.durationMinutes,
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
              slotId,
              userId,
              now,
            });
          } catch (error) {
            logError(JSON.stringify({
              event: 'waitlist_refill_begin_push_failed',
              tenantId,
              slotId,
              ...describeError(error),
            }));
            hasRetryableFailure = true;
            break;
          }
          if (gate.status === 'slot_unavailable' || gate.status === 'has_active_application') {
            interruptedReason = gate.status;
            break;
          }
          if (gate.status === 'already_sent') {
            await recordPostPushSuccess(userId);
            continue;
          }
          if (gate.status !== 'ready') continue;

          let pushSucceeded = false;
          try {
            await push(
              tenantId,
              userId,
              [buildRefillOfferCard(gate.slot.startAt, gate.durationMinutes, applyUri, verifiedDate)],
              lineRetryKey,
            );
            pushSucceeded = true;
          } catch (error) {
            if (isRetryableLinePushError(error)) {
              hasRetryableFailure = true;
            } else {
              await recordPermanentFailure(userId);
            }
          }
          if (!pushSucceeded) continue;

          await recordPostPushSuccess(userId);
        }
      }
    }

    if (interruptedReason !== undefined) {
      await cleanupInterruptedDispatch(dispatch, interruptedReason);
      return;
    }

    if (hasRetryableFailure) {
      await releaseLeaseBestEffort(dispatch.leaseUntil);
      return 'retry';
    }

    let shouldScheduleEscalation = false;
    if (enqueueEscalation && didDispatchOpenSlot && totalEffectiveRecipients > 0) {
      shouldScheduleEscalation = await store.hasAnyActiveFlexWaitlist(tenantId, now());
    }

    if (shouldScheduleEscalation) {
      const completedAt = now();
      const scheduleAt = new Date(completedAt.getTime() + delayMinutes * 60_000);
      const taskId = refillEscalationTaskId({ tenantId, slotId, batchNumber: resolvedBatchNumber });
      await store.updateRefillDispatch(tenantId, dispatchId, dispatch.leaseUntil, {
        complete: true,
        escalation: { scheduleAt, taskId },
      });
      return finalizePendingEscalation(dispatch.leaseUntil, scheduleAt);
    }

    await store.updateRefillDispatch(tenantId, dispatchId, dispatch.leaseUntil, { complete: true });
  };
}

export type NextRefillBatchResult =
  | { status: 'enqueued'; batchNumber: number }
  | { status: 'no_more_recipients' }
  | { status: 'skipped'; reason: 'slot_not_open' | 'too_close' | 'has_active_application' };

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
  }: {
    tenantId: string;
    slotId: string;
    triggerApplicationId?: string;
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
    if (!slotId.trim()) return { status: 'no_more_recipients' };

    const selected = await selectRefillCandidates(store, {
      tenantId,
      slotId,
      startAt: slot.startAt,
      slotDuration,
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

    const batchNumber = maxBatchNumber + 1;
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
  | {
      status: 'skipped';
      reason:
        | 'slot_not_open'
        | 'too_close'
        | 'dispatch_not_found'
        | 'already_advanced'
        | 'has_active_application'
        | 'batch_has_application';
    };

export function createRefillEscalationProcessor({
  getStore,
  enqueue,
  escalationDelayMinutes,
  now = () => new Date(),
  env = process.env,
}: {
  getStore: () => FirestoreAdapter;
  enqueue: (task: RefillTask) => Promise<void>;
  escalationDelayMinutes?: number;
  now?: () => Date;
  env?: NodeJS.ProcessEnv;
}) {
  const delayMinutes = resolveRefillEscalationDelayMinutes(escalationDelayMinutes, env);
  return async ({ tenantId, slotId, batchNumber }: RefillEscalationTask): Promise<RefillEscalationResult> => {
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
    if (!dispatch?.dispatchedAt) {
      return { status: 'skipped', reason: 'dispatch_not_found' };
    }

    const escalateAt = new Date(dispatch.dispatchedAt.getTime() + delayMinutes * 60_000);
    if (currentNow.getTime() < escalateAt.getTime()) {
      return { status: 'not_due', escalateAt };
    }

    const { excluded, maxBatchNumber, applications } = await collectExcludedUsersForSlot(
      store,
      tenantId,
      slotId,
      undefined,
      slot,
    );
    if (maxBatchNumber > batchNumber) {
      return { status: 'skipped', reason: 'already_advanced' };
    }
    if (applications.some((a) => a.status === 'reviewing' || a.status === 'queued' || a.status === 'approved')) {
      return { status: 'skipped', reason: 'has_active_application' };
    }
    const batchUserIds = new Set(dispatch.recipients.map((recipient) => recipient.userId));
    if (slot.nextBatchPendingTriggerId === undefined && applications.some((a) => batchUserIds.has(a.userId))) {
      return { status: 'skipped', reason: 'batch_has_application' };
    }

    const selected = await selectRefillCandidates(store, {
      tenantId,
      slotId,
      startAt: slot.startAt,
      slotDuration,
      excluded,
      limit: 1,
      currentNow,
    });
    if (selected.recipients.length === 0) {
      if (slot.nextBatchPendingTriggerId !== undefined) {
        await store.clearSlotNextBatchPending(tenantId, slotId, slot.nextBatchPendingTriggerId);
      }
      return { status: 'no_more_recipients' };
    }

    const nextBatchNumber = Math.max(batchNumber, maxBatchNumber) + 1;
    await enqueue({ tenantId, slotId, batchNumber: nextBatchNumber });
    if (slot.nextBatchPendingTriggerId !== undefined) {
      await store.clearSlotNextBatchPending(tenantId, slotId, slot.nextBatchPendingTriggerId);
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
  enqueueNextBatch?: (input: { tenantId: string; slotId: string }) => Promise<NextRefillBatchResult | void>;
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
          await enqueueNextBatch({ tenantId, slotId });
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
          await enqueueNextBatch({ tenantId, slotId });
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
