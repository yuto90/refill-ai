import { createHash } from 'node:crypto';
import { type FirestoreAdapter } from '../data/firestore-adapter.js';
import {
  effectiveSlotDuration, hasRefillLeadTime, isDuration, refillTargetDate, type RefillRecipient,
} from '../data/types.js';
import { refillTaskId, type RefillTask } from '../refill-task.js';
import { type LineMessage, type pushMessage } from './line-messaging.js';

const dateFormat = new Intl.DateTimeFormat('ja-JP', {
  dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Tokyo',
});

export function formatRefillTime(startAt: Date): string {
  return dateFormat.format(startAt);
}

function claimData(slotId: string, menuId: string): string {
  return new URLSearchParams({ action: 'claim_slot', slotId, menuId }).toString();
}

function card(startAt: Date, slotId: string, recipient: RefillRecipient): LineMessage {
  return {
    type: 'flex',
    altText: 'キャンセル待ちの空き枠が出ました',
    contents: {
      type: 'bubble',
      body: {
        type: 'box', layout: 'vertical', spacing: 'sm',
        contents: [
          { type: 'text', text: formatRefillTime(startAt) },
          { type: 'text', text: recipient.menuName, wrap: true },
          { type: 'button', action: {
            type: 'postback', label: 'この枠を予約する', data: claimData(slotId, recipient.menuId),
          } },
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

export function createWaitlistRefill({
  getStore, push, now = () => new Date(), limit = Number(process.env.REFILL_NOTIFY_LIMIT ?? 3),
}: {
  getStore: () => FirestoreAdapter;
  push: typeof pushMessage;
  now?: () => Date;
  limit?: number;
}) {
  if (!Number.isSafeInteger(limit) || limit < 1) throw new Error('REFILL_NOTIFY_LIMIT must be a positive integer');
  return async (input: RefillTask): Promise<'busy' | void> => {
    const { tenantId, slotId, reservationId } = input;
    const store = getStore();
    const dispatchId = refillTaskId(input);
    const existing = await store.getRefillDispatch(tenantId, dispatchId);
    if (existing?.dispatchedAt) return;
    const slot = await store.getSlot(tenantId, slotId);
    const slotDuration = effectiveSlotDuration(slot);
    if (slot?.status !== 'open' || !hasRefillLeadTime(slot.startAt, now()) || slotDuration === undefined) return;
    const cancelled = await store.getReservation(tenantId, reservationId);
    if (cancelled?.status !== 'cancelled' || cancelled.slotId !== slotId || !cancelled.userId) return;

    const recipients: RefillRecipient[] = [];
    if (!existing) {
      const matching = await store.listMatchingWaitlists(tenantId, {
        slotId, targetDate: refillTargetDate(slot.startAt), slotDurationMinutes: slotDuration,
        excludeUserId: cancelled.userId,
      });
      const seen = new Set<string>();
      for (const { userId, menuId } of matching) {
        if (!userId || !menuId || seen.has(userId) || claimData(slotId, menuId).length > 300) continue;
        const menu = await store.getMenu(tenantId, menuId);
        if (!menu?.name?.trim() || !isDuration(menu.durationMinutes) || menu.durationMinutes > slotDuration) continue;
        recipients.push({ userId, menuId, menuName: menu.name });
        seen.add(userId);
        if (recipients.length === limit) break;
      }
    }

    const dispatch = await store.acquireRefillDispatch(tenantId, dispatchId, {
      slotId, cancelledReservationId: reservationId, recipients,
    });
    if (dispatch === 'complete') return;
    if (dispatch === 'busy') return 'busy';
    const currentSlot = await store.getSlot(tenantId, slotId);
    if (currentSlot?.status === 'open' && hasRefillLeadTime(currentSlot.startAt, now())) {
      const startAt = currentSlot.startAt;
      const processed = new Set([...dispatch.notifiedUserIds, ...dispatch.failedUserIds]);
      const outcomes = await Promise.all(dispatch.recipients.filter(({ userId }) => !processed.has(userId))
        .map(async (recipient) => {
          const { userId } = recipient;
          try {
            await push(tenantId, userId, [card(startAt, slotId, recipient)], retryKey(dispatchId, userId));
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
