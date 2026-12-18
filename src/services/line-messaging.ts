import { assertTenantId } from '../data/types.js';

export type LineMessage = { type: 'text'; text: string; [key: string]: unknown } | {
  type: 'textV2' | 'sticker' | 'image' | 'video' | 'audio' | 'location' | 'imagemap' | 'template' | 'flex';
  [key: string]: unknown;
};

export type PushMessageResult = 'sent' | 'already_accepted';

export type PushMessageFn = (
  tenantId: string,
  toUserId: string,
  messages: readonly LineMessage[],
  retryKey?: string,
) => Promise<PushMessageResult | void>;

export interface LineMessagingOptions {
  fetch?: typeof fetch;
  baseUrl?: string;
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
}

const errorMessages = {
  invalid_tenant: 'Invalid LINE tenant ID',
  missing_token: 'LINE access token is missing for the tenant',
  invalid_message_count: 'LINE requires 1 to 5 messages per request',
  invalid_payload: 'LINE message payload could not be serialized',
  timeout: 'LINE Messaging API request timed out',
  network: 'LINE Messaging API request failed',
  http: 'LINE Messaging API returned an unsuccessful status',
};

export class LineMessagingError extends Error {
  constructor(
    public readonly kind: keyof typeof errorMessages,
    public readonly status: number | null = null,
  ) {
    super(errorMessages[kind]);
    this.name = 'LineMessagingError';
  }
}

export function validatePushMessageInput(
  tenantId: string,
  toUserId: string,
  messages: readonly LineMessage[],
): string {
  try {
    assertTenantId(tenantId);
  } catch {
    throw new LineMessagingError('invalid_tenant');
  }

  if (!Array.isArray(messages) || messages.length < 1 || messages.length > 5) {
    throw new LineMessagingError('invalid_message_count');
  }

  try {
    return JSON.stringify({ to: toUserId, messages });
  } catch {
    throw new LineMessagingError('invalid_payload');
  }
}

export function createLineMessagingClient({
  fetch: fetchRequest = globalThis.fetch,
  baseUrl = 'https://api.line.me',
  timeoutMs = 10_000,
  env = process.env,
}: LineMessagingOptions = {}) {
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647) {
    throw new RangeError('Invalid LINE Messaging API timeout');
  }
  const pushUrl = new URL('/v2/bot/message/push', baseUrl);

  async function pushMessage(
    tenantId: string,
    toUserId: string,
    messages: readonly LineMessage[],
    retryKey?: string,
  ): Promise<PushMessageResult | void> {
    try {
      assertTenantId(tenantId);
    } catch {
      throw new LineMessagingError('invalid_tenant');
    }

    if (!Array.isArray(messages) || messages.length < 1 || messages.length > 5) {
      throw new LineMessagingError('invalid_message_count');
    }
    const tokenKey = tenantId === 'default'
      ? 'LINE_CHANNEL_ACCESS_TOKEN'
      : 'LINE_TENANT_ACCESS_TOKEN_' + tenantId.toUpperCase().replaceAll('-', '_');
    const token = env[tokenKey];
    if (!token?.trim()) {
      throw new LineMessagingError('missing_token');
    }

    const body = validatePushMessageInput(tenantId, toUserId, messages);

    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(new LineMessagingError('timeout'));
        controller.abort();
      }, timeoutMs);
    });

    let response: Response;
    try {
      response = await Promise.race([
        timeout,
        fetchRequest(pushUrl, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
            ...(retryKey && { 'X-Line-Retry-Key': retryKey }),
          },
          body,
          redirect: 'error',
          signal: controller.signal,
        }),
      ]);
    } catch {
      throw new LineMessagingError(controller.signal.aborted ? 'timeout' : 'network');
    } finally {
      clearTimeout(timer);
    }

    // The caller only needs the status. Never read or surface LINE response bodies.
    void response.body?.cancel().catch(() => {});
    if (retryKey && response.status === 409 && response.headers.has('X-Line-Accepted-Request-Id')) {
      return 'already_accepted';
    }
    if (!response.ok) {
      throw new LineMessagingError('http', response.status);
    }
    return 'sent';
  }

  return {
    pushMessage,
  };
}

export const { pushMessage } = createLineMessagingClient();
