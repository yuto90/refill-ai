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
  type CloseSlotResult,
  type FlexWaitlistBand,
  type RefillNotificationSource,
  type RefillRecipient,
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
import { type LineMessage, type pushMessage } from './line-messaging.js';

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
  if (error instanceof Error) {
    return { kind: error.name || 'Error' };
  }
  return { kind: 'unknown' };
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

function retryKey(dispatchId: string, userId: string): string {
  const bytes = createHash('sha256').update(JSON.stringify([dispatchId, userId])).digest();
  // LINE requires a UUID. Keep the key stable if delivery resumes after a crash.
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

async function selectRefillCandidates(
  store: FirestoreAdapter,
  {
    tenantId,
    slotId,
    startAt,
    slotDuration,
    excluded,
    limit,
    currentNow,
  }: {
    tenantId: string;
    slotId: string;
    startAt: Date;
    slotDuration: number;
    excluded: ReadonlySet<string>;
    limit: number;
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
      if (!menu?.name?.trim() || !isDuration(menu.durationMinutes) || menu.durationMinutes > slotDuration) continue;
      dateRecipients.push({ userId, menuId, menuName: menu.name, source: 'date' });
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
    if (flexRecipients.length === limit) break;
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
    if (slot?.status !== 'open' || !hasRefillLeadTime(slot.startAt, currentNow) || slotDuration === undefined) return;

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

    let recipients: RefillRecipient[] = [];
    let selectedSource: RefillNotificationSource | undefined;
    let selectedBand: FlexWaitlistBand | undefined;
    if (!existing) {
      const { excluded } = await collectExcludedUsersForSlot(store, tenantId, slotId, dispatchId, slot);
      const selected = await selectRefillCandidates(store, {
        tenantId,
        slotId,
        startAt: slot.startAt,
        slotDuration,
        excluded,
        limit,
        currentNow,
      });
      recipients = selected.recipients;
      if (recipients.length > 0) {
        selectedSource = selected.source;
        selectedBand = selected.band;
      }
    }

    const dispatch = await store.acquireRefillDispatch(tenantId, dispatchId, {
      slotId,
      recipients,
      batchNumber: resolvedBatchNumber,
      ...(selectedSource !== undefined && { source: selectedSource }),
      ...(selectedBand !== undefined && { band: selectedBand }),
    }, {
      requireOpenWithoutActiveApplications: true,
    });
    if (dispatch === 'complete' || dispatch === 'slot_unavailable' || dispatch === 'has_active_application') return;
    if (dispatch === 'busy') return 'busy';
    if (dispatch.dispatchedAt && dispatch.escalationPending) {
      const scheduleTime = dispatch.escalationScheduleAt
        ?? new Date(dispatch.dispatchedAt.getTime() + delayMinutes * 60_000);
      return finalizePendingEscalation(dispatch.leaseUntil, scheduleTime);
    }

    const hasFlexRecipient = dispatch.source === 'flex'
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

    const currentSlot = await store.getSlot(tenantId, slotId);
    const currentDuration = effectiveSlotDuration(currentSlot);
    const dispatchNow = now();
    let didDispatchOpenSlot = false;
    let currentStartAt: Date | undefined;
    if (
      currentSlot?.status === 'open'
      && hasRefillLeadTime(currentSlot.startAt, dispatchNow)
      && currentDuration !== undefined
    ) {
      didDispatchOpenSlot = true;
      currentStartAt = currentSlot.startAt;
      const startAt = currentSlot.startAt;
      const todayJst = jstDateString(dispatchNow);
      const processed = new Set([...dispatch.notifiedUserIds, ...dispatch.failedUserIds]);
      const outcomes = await Promise.all(dispatch.recipients.filter(({ userId }) => !processed.has(userId))
        .map(async (recipient) => {
          const { userId } = recipient;
          const effectiveSource: RefillNotificationSource = recipient.source ?? dispatch.source ?? 'date';
          const effectiveBand = recipient.band ?? dispatch.band;
          const normalizedRecipient: RefillRecipient = {
            ...recipient,
            ...(effectiveSource === 'flex' && {
              source: 'flex' as const,
              ...(effectiveBand !== undefined && { band: effectiveBand }),
            }),
          };
          const lineRetryKey = retryKey(dispatchId, userId);

          if (effectiveSource === 'flex') {
            const claim = await store.claimFlexDailyNotification(tenantId, {
              userId,
              jstDate: todayJst,
              dispatchId,
              slotId,
              retryKey: lineRetryKey,
            });
            if (claim === 'already_claimed') {
              return { userId, failed: true, confirmDaily: false as const };
            }
            if (claim === 'owned_sent') {
              return { userId, failed: false, confirmDaily: false as const };
            }
            try {
              await push(
                tenantId,
                userId,
                [buildRefillOfferCard(
                  startAt,
                  currentDuration,
                  applyUri,
                  normalizedRecipient,
                  { flexStopUri },
                )],
                lineRetryKey,
              );
              return { userId, failed: false, confirmDaily: true as const, retryKey: lineRetryKey };
            } catch {
              return { userId, failed: true, confirmDaily: false as const };
            }
          }

          try {
            await push(
              tenantId,
              userId,
              [buildRefillOfferCard(startAt, currentDuration, applyUri, normalizedRecipient)],
              lineRetryKey,
            );
            return { userId, failed: false, confirmDaily: false as const };
          } catch {
            return { userId, failed: true, confirmDaily: false as const };
          }
        }));
      for (const outcome of outcomes) {
        await store.updateRefillDispatch(tenantId, dispatchId, dispatch.leaseUntil, {
          userId: outcome.userId,
          failed: outcome.failed,
        });
        if (outcome.confirmDaily) {
          try {
            await store.confirmFlexDailyNotificationSent(tenantId, {
              userId: outcome.userId,
              jstDate: todayJst,
              dispatchId,
              retryKey: outcome.retryKey,
              now: now(),
            });
          } catch (error) {
            logError(JSON.stringify({
              event: 'waitlist_refill_mark_flex_notified_failed',
              tenantId,
              slotId,
              ...describeError(error),
            }));
          }
        }
      }
    }

    let shouldScheduleEscalation = false;
    if (enqueueEscalation && didDispatchOpenSlot && currentStartAt !== undefined && dispatch.recipients.length > 0) {
      const band = dispatch.band ?? classifyFlexWaitlistBand(currentStartAt);
      const activeFlexForBand = await store.listActiveFlexWaitlistsByBand(tenantId, band, dispatchNow);
      shouldScheduleEscalation = activeFlexForBand.length > 0;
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
  return async ({ tenantId, slotId }: { tenantId: string; slotId: string }): Promise<NextRefillBatchResult> => {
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
    if (selected.recipients.length === 0) return { status: 'no_more_recipients' };

    const batchNumber = maxBatchNumber + 1;
    await enqueue({ tenantId, slotId, batchNumber });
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
    if (applications.some((a) => batchUserIds.has(a.userId))) {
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
      return { status: 'no_more_recipients' };
    }

    const nextBatchNumber = batchNumber + 1;
    await enqueue({ tenantId, slotId, batchNumber: nextBatchNumber });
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
  return async ({ tenantId, slotId, applicationId }: ApplicationTimeoutTask): Promise<AdvanceApplicationResult> => {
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
        await enqueueNextBatch({ tenantId, slotId });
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
