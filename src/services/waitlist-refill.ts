import { createHash } from 'node:crypto';
import { type FirestoreAdapter } from '../data/firestore-adapter.js';
import {
  effectiveSlotDuration,
  hasRefillLeadTime,
  isDuration,
  REFILL_LEAD_MINUTES,
  refillTargetDate,
  type AdvanceApplicationResult,
  type CloseSlotResult,
  type RefillRecipient,
  type Slot,
  type StoredApplication,
} from '../data/types.js';
import {
  refillTaskId,
  resolveApplicationTimeoutMinutes,
  slotAutoCloseAt,
  type ApplicationTimeoutTask,
  type EnqueueApplicationTimeoutInput,
  type RefillTask,
  type SlotAutoCloseTask,
} from '../refill-task.js';
import {
  buildTenantLiffUrl,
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
): LineMessage {
  const action = { type: 'uri', label: 'この枠に応募する', uri: applyUri };
  return {
    type: 'flex',
    altText: 'キャンセル待ちの空き枠が出ました',
    contents: {
      type: 'bubble',
      body: {
        type: 'box', layout: 'vertical', spacing: 'sm',
        contents: [
          { type: 'text', text: `${formatRefillTime(startAt)}（${slotDuration}分）` },
          { type: 'text', text: recipient.menuName, wrap: true },
          { type: 'button', action },
        ],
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
): Promise<{ excluded: Set<string>; maxBatchNumber: number; applications: StoredApplication[] }> {
  const [priorDispatches, applications] = await Promise.all([
    store.listRefillDispatchesBySlot(tenantId, slotId),
    store.listApplicationsBySlot(tenantId, slotId),
  ]);
  const excluded = new Set<string>();
  let maxBatchNumber = 0;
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

export function createWaitlistRefill({
  getStore,
  push,
  now = () => new Date(),
  env = process.env,
  limit = Number(env.REFILL_NOTIFY_LIMIT ?? 3),
  resolveApplyUri,
  logError = console.error,
}: {
  getStore: () => FirestoreAdapter;
  push: typeof pushMessage;
  now?: () => Date;
  env?: NodeJS.ProcessEnv;
  limit?: number;
  resolveApplyUri?: (tenantId: string, slotId: string) => string;
  logError?: (message: string) => void;
}) {
  if (!Number.isSafeInteger(limit) || limit < 1) throw new Error('REFILL_NOTIFY_LIMIT must be a positive integer');
  return async (input: RefillTask): Promise<'busy' | void> => {
    const { tenantId, slotId, batchNumber } = input;
    const resolvedBatchNumber = batchNumber ?? 1;
    if (!Number.isSafeInteger(resolvedBatchNumber) || resolvedBatchNumber < 1) {
      throw new TypeError('batchNumber must be a positive integer');
    }
    const store = getStore();
    const dispatchId = refillTaskId({ tenantId, slotId, batchNumber: resolvedBatchNumber });
    const existing = await store.getRefillDispatch(tenantId, dispatchId);
    if (existing?.dispatchedAt) return;
    const slot = await store.getSlot(tenantId, slotId);
    const slotDuration = effectiveSlotDuration(slot);
    if (slot?.status !== 'open' || !hasRefillLeadTime(slot.startAt, now()) || slotDuration === undefined) return;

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

    const recipients: RefillRecipient[] = [];
    if (!existing) {
      const { excluded } = await collectExcludedUsersForSlot(store, tenantId, slotId, dispatchId);
      const excludeUserIds = [...excluded];
      const matching = await store.listMatchingWaitlists(tenantId, {
        slotId,
        targetDate: refillTargetDate(slot.startAt),
        slotDurationMinutes: slotDuration,
        ...(excludeUserIds.length > 0 && { excludeUserIds }),
      });
      const seen = new Set<string>();
      for (const { userId, menuId, freeTextMenu } of matching) {
        if (!userId || seen.has(userId)) continue;
        if (menuId !== undefined) {
          const menu = await store.getMenu(tenantId, menuId);
          if (!menu?.name?.trim() || !isDuration(menu.durationMinutes) || menu.durationMinutes > slotDuration) continue;
          recipients.push({ userId, menuId, menuName: menu.name });
        } else {
          const label = freeTextMenu?.trim();
          if (!label) continue;
          recipients.push({ userId, menuId: '', menuName: label });
        }
        seen.add(userId);
        if (recipients.length === limit) break;
      }
    }

    const dispatch = await store.acquireRefillDispatch(tenantId, dispatchId, {
      slotId,
      recipients,
      batchNumber: resolvedBatchNumber,
    });
    if (dispatch === 'complete') return;
    if (dispatch === 'busy') return 'busy';
    const currentSlot = await store.getSlot(tenantId, slotId);
    const currentDuration = effectiveSlotDuration(currentSlot);
    if (currentSlot?.status === 'open' && hasRefillLeadTime(currentSlot.startAt, now()) && currentDuration !== undefined) {
      const startAt = currentSlot.startAt;
      const processed = new Set([...dispatch.notifiedUserIds, ...dispatch.failedUserIds]);
      const outcomes = await Promise.all(dispatch.recipients.filter(({ userId }) => !processed.has(userId))
        .map(async (recipient) => {
          const { userId } = recipient;
          try {
            await push(
              tenantId,
              userId,
              [buildRefillOfferCard(startAt, currentDuration, applyUri, recipient)],
              retryKey(dispatchId, userId),
            );
            return { userId, failed: false };
          } catch {
            return { userId, failed: true };
          }
        }));
      for (const outcome of outcomes) {
        await store.updateRefillDispatch(tenantId, dispatchId, dispatch.leaseUntil, outcome);
      }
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
    if (!hasRefillLeadTime(slot.startAt, now())) {
      return { status: 'skipped', reason: 'too_close' };
    }
    const { excluded, maxBatchNumber, applications } = await collectExcludedUsersForSlot(store, tenantId, slotId);
    if (applications.some((a) => a.status === 'reviewing' || a.status === 'queued' || a.status === 'approved')) {
      return { status: 'skipped', reason: 'has_active_application' };
    }
    if (!slotId.trim()) return { status: 'no_more_recipients' };

    const matching = await store.listMatchingWaitlists(tenantId, {
      slotId,
      targetDate: refillTargetDate(slot.startAt),
      slotDurationMinutes: slotDuration,
      excludeUserIds: [...excluded],
    });
    let hasEligible = false;
    for (const { userId, menuId, freeTextMenu } of matching) {
      if (!userId) continue;
      if (menuId !== undefined) {
        const menu = await store.getMenu(tenantId, menuId);
        if (menu?.name?.trim() && isDuration(menu.durationMinutes) && menu.durationMinutes <= slotDuration) {
          hasEligible = true;
          break;
        }
      } else if (freeTextMenu?.trim()) {
        hasEligible = true;
        break;
      }
    }
    if (!hasEligible) return { status: 'no_more_recipients' };

    const batchNumber = maxBatchNumber + 1;
    await enqueue({ tenantId, slotId, batchNumber });
    return { status: 'enqueued', batchNumber };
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
