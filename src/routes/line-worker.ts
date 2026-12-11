import { Hono } from 'hono';
import { getRuntimeFirestoreAdapter } from '../data/firestore-adapter.js';
import { enqueueRefillNotify } from '../refill-task.js';
import { createBooking, isBookingEvent } from '../services/booking.js';
import { createCancelPrevention } from '../services/cancel-prevention.js';
import { pushMessage, replyMessage } from '../services/line-messaging.js';
import { createStoreAdminLine, isStoreAdminEvent } from '../services/store-admin-line.js';
import { createWaitlistRefill } from '../services/waitlist-refill.js';
import { createReceiptHandler } from './line-receipt.js';
import { createRefillNotifyHandler } from './refill-notify.js';

export function createLineWorker(queue = process.env.LINE_TASK_QUEUE, {
  getStore = getRuntimeFirestoreAdapter,
  reply = replyMessage,
  push = pushMessage,
  enqueue = enqueueRefillNotify,
  now = () => new Date(),
  env = process.env,
} = {}) {
  const storeAdmin = createStoreAdminLine({ getStore, replyMessage: reply, now, env });
  const booking = createBooking({ getSchedule: getStore, replyMessage: reply, now });
  const cancelPrevention = createCancelPrevention({
    getSchedule: getStore,
    replyMessage: reply,
    onReservationCancelled: enqueue,
    retryCancelledEnqueue: true,
    now,
  });
  const notify = createWaitlistRefill({ getStore, push, now });
  return new Hono()
    .route('/', createReceiptHandler(queue, getStore, (event, ids) =>
      isStoreAdminEvent(event)
        ? storeAdmin.handleEvent(event, ids)
        : isBookingEvent(event)
          ? booking.handleEvent(event, ids)
          : cancelPrevention.handleEvent(event, ids)))
    .route('/', createRefillNotifyHandler(queue, notify));
}
