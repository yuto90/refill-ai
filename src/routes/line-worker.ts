import { Hono } from 'hono';
import { getRuntimeFirestoreAdapter } from '../data/firestore-adapter.js';
import { enqueueRefillNotify } from '../refill-task.js';
import { createBooking, isBookingEvent } from '../services/booking.js';
import { createCancelPrevention } from '../services/cancel-prevention.js';
import { createIntentClassifier, type IntentClassifier } from '../services/intent-classifier.js';
import { pushMessage, replyMessage } from '../services/line-messaging.js';
import { createStaffIdLookup, isStaffIdLookupEvent } from '../services/staff-id-lookup.js';
import { createStaffNotifier, type StaffNotifier } from '../services/staff-notifier.js';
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
  staffNotifier,
  intentClassifier,
}: {
  getStore?: typeof getRuntimeFirestoreAdapter;
  reply?: typeof replyMessage;
  push?: typeof pushMessage;
  enqueue?: typeof enqueueRefillNotify;
  now?: () => Date;
  env?: NodeJS.ProcessEnv;
  staffNotifier?: StaffNotifier;
  intentClassifier?: IntentClassifier;
} = {}) {
  const notifier = staffNotifier ?? createStaffNotifier({ pushMessage: push, env });
  const classifier = intentClassifier ?? createIntentClassifier({ env });
  const staffIdLookup = createStaffIdLookup({ replyMessage: reply });
  const storeAdmin = createStoreAdminLine({ getStore, replyMessage: reply, now, env });
  const booking = createBooking({ getSchedule: getStore, replyMessage: reply, now, staffNotifier: notifier });
  const cancelPrevention = createCancelPrevention({
    getSchedule: getStore,
    replyMessage: reply,
    onReservationCancelled: enqueue,
    retryCancelledEnqueue: true,
    now,
    staffNotifier: notifier,
    intentClassifier: classifier,
    env,
  });
  const notify = createWaitlistRefill({ getStore, push, now });
  return new Hono()
    .route('/', createReceiptHandler(queue, getStore, (event, ids) =>
      isStaffIdLookupEvent(event)
        ? staffIdLookup.handleEvent(event, ids)
        : isStoreAdminEvent(event)
          ? storeAdmin.handleEvent(event, ids)
          : isBookingEvent(event)
            ? booking.handleEvent(event, ids)
            : cancelPrevention.handleEvent(event, ids)))
    .route('/', createRefillNotifyHandler(queue, notify));
}
