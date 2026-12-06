import { Hono } from 'hono';
import { getRuntimeFirestoreAdapter } from '../data/firestore-adapter.js';
import { enqueueRefillNotify } from '../refill-task.js';
import { createCancelPrevention } from '../services/cancel-prevention.js';
import { pushMessage, replyMessage } from '../services/line-messaging.js';
import { createWaitlistRefill } from '../services/waitlist-refill.js';
import { createReceiptHandler } from './line-receipt.js';
import { createRefillNotifyHandler } from './refill-notify.js';

export function createLineWorker(queue = process.env.LINE_TASK_QUEUE) {
  const { handleEvent } = createCancelPrevention({
    getSchedule: getRuntimeFirestoreAdapter,
    replyMessage,
    onReservationCancelled: enqueueRefillNotify,
    retryCancelledEnqueue: true,
  });
  const notify = createWaitlistRefill({ getStore: getRuntimeFirestoreAdapter, push: pushMessage });
  return new Hono()
    .route('/', createReceiptHandler(queue, getRuntimeFirestoreAdapter, handleEvent))
    .route('/', createRefillNotifyHandler(queue, notify));
}
