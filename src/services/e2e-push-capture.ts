import type { FirestoreAdapter } from '../data/firestore-adapter.js';
import type { E2ePushSource } from '../data/types.js';
import { isE2eTenantAllowed } from './e2e-auth.js';
import {
  validatePushMessageInput,
  type LineMessage,
  type PushMessageFn,
  type PushMessageResult,
} from './line-messaging.js';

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
