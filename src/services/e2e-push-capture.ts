import { createHash } from 'node:crypto';
import type { FirestoreAdapter } from '../data/firestore-adapter.js';
import type { E2ePushSource } from '../data/types.js';
import type { RefillTask } from '../refill-task.js';
import {
  getE2eExecutionScope,
  isE2eTenantAllowed,
  isStaleE2eEpochError,
  runWithE2eExecutionScope,
  StaleE2eEpochError,
  type E2eExecutionScope,
} from './e2e-auth.js';
import {
  validatePushMessageInput,
  type LineMessage,
  type PushMessageFn,
  type PushMessageResult,
} from './line-messaging.js';

export {
  getE2eExecutionScope,
  isStaleE2eEpochError,
  runWithE2eExecutionScope,
  StaleE2eEpochError,
  type E2eExecutionScope,
};

export interface E2ePushCaptureOptions {
  getStore: () => Pick<FirestoreAdapter, 'recordE2ePushLog'>;
  fallbackPush: PushMessageFn;
  source: E2ePushSource;
  env?: NodeJS.ProcessEnv;
  now?: () => Date;
}

/**
 * Wraps a LINE Messaging API pushMessage function so that ONLY when the strict
 * staging E2E gate is enabled AND tenantId is explicitly allowed in E2E_ALLOWED_TENANTS
 * (never default or demo-salon), pushes are captured into Firestore
 * `tenants/{tenantId}/e2ePushLogs` without calling LINE Messaging API or requiring
 * a LINE channel access token.
 *
 * All other environments (including prod, unset APP_ENV) and all non-allowed tenants
 * pass through unchanged to `fallbackPush`.
 */
export function createE2eAwarePushMessage({
  getStore,
  fallbackPush,
  source,
  env = process.env,
  now = () => new Date(),
}: E2ePushCaptureOptions): PushMessageFn {
  return async function pushMessageWithE2eCapture(
    tenantId: string,
    toUserId: string,
    messages: readonly LineMessage[],
    retryKey?: string,
  ): Promise<PushMessageResult | void> {
    if (!isE2eTenantAllowed(tenantId, env)) {
      return fallbackPush(tenantId, toUserId, messages, retryKey);
    }

    const serialized = validatePushMessageInput(tenantId, toUserId, messages);
    const parsed = JSON.parse(serialized) as { to: string; messages: Record<string, unknown>[] };

    return getStore().recordE2ePushLog(tenantId, {
      toUserId: parsed.to,
      messages: parsed.messages,
      ...(typeof retryKey === 'string' && retryKey.length > 0 ? { retryKey } : {}),
      createdAt: now(),
      source,
    });
  };
}

export interface E2eEnqueueRefillOptions {
  getStore: () => Pick<FirestoreAdapter, 'getE2eResetEpoch'>;
  fallbackEnqueue: (task: RefillTask) => Promise<void>;
  env?: NodeJS.ProcessEnv;
}

/**
 * Scopes Cloud Tasks refill-notify task names with the tenant's per-reset E2E epoch
 * ONLY for staging E2E-allowed tenants after `/_e2e/reset`.
 *
 * This prevents repeated E2E runs using the same slotId from silently colliding with
 * Cloud Tasks `code 6 (ALREADY_EXISTS)` task-name tombstones while preserving exact
 * intra-run deduplication and leaving prod and non-E2E tenants completely untouched.
 */
export function createE2eAwareEnqueueRefill({
  getStore,
  fallbackEnqueue,
  env = process.env,
}: E2eEnqueueRefillOptions): (task: RefillTask) => Promise<void> {
  return async function enqueueRefillWithE2eEpoch(task: RefillTask): Promise<void> {
    if (!isE2eTenantAllowed(task.tenantId, env)) {
      return fallbackEnqueue(task);
    }
    const epoch = await getStore().getE2eResetEpoch(task.tenantId);
    if (!epoch) {
      return fallbackEnqueue(task);
    }
    const currentResume = task.resumeTriggerId;
    let scopedResume: string;
    if (currentResume === undefined) {
      scopedResume = epoch;
    } else if (currentResume === epoch || currentResume.startsWith(`${epoch}-`)) {
      scopedResume = currentResume;
    } else {
      const combined = `${epoch}-${currentResume}`;
      scopedResume = Buffer.byteLength(combined, 'utf8') <= 120
        ? combined
        : `${epoch}-${createHash('sha256').update(currentResume).digest('hex').slice(0, 32)}`;
    }
    return fallbackEnqueue({
      ...task,
      resumeTriggerId: scopedResume,
      e2eResetEpoch: epoch,
    });
  };
}

/**
 * Stamps `e2eResetEpoch` onto delayed/worker tasks (escalation, timeout, auto-close)
 * ONLY for staging E2E-allowed tenants so workers can drop stale pre-reset deliveries.
 */
export function createE2eAwareTaskEnqueuer<T extends { tenantId: string; e2eResetEpoch?: string }>({
  getStore,
  fallbackEnqueue,
  env = process.env,
}: {
  getStore: () => Pick<FirestoreAdapter, 'getE2eResetEpoch'>;
  fallbackEnqueue: (task: T) => Promise<void>;
  env?: NodeJS.ProcessEnv;
}): (task: T) => Promise<void> {
  return async function enqueueTaskWithE2eEpoch(task: T): Promise<void> {
    if (!isE2eTenantAllowed(task.tenantId, env)) {
      return fallbackEnqueue(task);
    }
    const epoch = await getStore().getE2eResetEpoch(task.tenantId);
    if (!epoch) {
      return fallbackEnqueue(task);
    }
    return fallbackEnqueue({
      ...task,
      e2eResetEpoch: task.e2eResetEpoch ?? epoch,
    });
  };
}
