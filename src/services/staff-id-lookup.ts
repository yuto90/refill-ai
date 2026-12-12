import type { WebhookEventData } from '../data/types.js';
import type { replyMessage } from './line-messaging.js';

const STAFF_ID_LOOKUP_PATTERN = /^スタッフ[ \t]*id$/i;

export function isStaffIdLookupText(text: unknown): boolean {
  if (typeof text !== 'string') return false;
  const normalized = text.trim().normalize('NFKC');
  return STAFF_ID_LOOKUP_PATTERN.test(normalized);
}

export function isStaffIdLookupEvent(event: WebhookEventData): boolean {
  return event.eventType === 'message' && isStaffIdLookupText(event.text);
}

export function formatStaffIdLookupMessage(userId: string): string {
  return [
    `あなたの LINE ユーザー ID：${userId}`,
    'スタッフとして登録する場合は、この ID を店舗の管理者に伝えてください。',
  ].join('\n');
}

export interface StaffIdLookupOptions {
  replyMessage: typeof replyMessage;
}

export function createStaffIdLookup({ replyMessage: reply }: StaffIdLookupOptions) {
  async function handleEvent(
    event: WebhookEventData,
    { tenantId }: { tenantId: string; eventId: string },
  ): Promise<void> {
    if (!isStaffIdLookupEvent(event)) return;
    const { userId, replyToken } = event;
    if (!userId || !replyToken) return;

    await reply(tenantId, replyToken, [
      { type: 'text', text: formatStaffIdLookupMessage(userId) },
    ]);
  }

  return { handleEvent };
}
