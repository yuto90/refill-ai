import { Hono } from 'hono';
import { getRuntimeFirestoreAdapter } from '../data/firestore-adapter.js';
import { type WebhookEvent } from '../data/types.js';
import {
  enqueueApplicationTimeout,
  enqueueRefillNotify,
  enqueueSlotAutoClose,
  resolveApplicationTimeoutMinutes,
} from '../refill-task.js';
import { createApplicationFlow, isApplicationFlowEvent } from '../services/application-flow.js';
import { pushMessage, replyMessage } from '../services/line-messaging.js';
import { isStaffUser } from '../services/staff-auth.js';
import { createStaffIdLookup, isStaffIdLookupEvent } from '../services/staff-id-lookup.js';
import { createStaffNotifier, type StaffNotifier } from '../services/staff-notifier.js';
import { createStoreAdminLine, isStoreAdminEvent } from '../services/store-admin-line.js';
import { createWaitlistCustomer } from '../services/waitlist-customer.js';
import { createNextRefillBatchTrigger, createWaitlistRefill } from '../services/waitlist-refill.js';
import { createReceiptHandler } from './line-receipt.js';
import {
  createApplicationTimeoutHandler,
  createRefillNotifyHandler,
  createSlotAutoCloseHandler,
} from './refill-notify.js';

export interface LineWorkerOptions {
  getStore?: typeof getRuntimeFirestoreAdapter;
  reply?: typeof replyMessage;
  push?: typeof pushMessage;
  enqueue?: typeof enqueueRefillNotify;
  enqueueTimeout?: typeof enqueueApplicationTimeout;
  enqueueAutoClose?: typeof enqueueSlotAutoClose;
  now?: () => Date;
  env?: NodeJS.ProcessEnv;
  staffNotifier?: StaffNotifier;
  refillNotifyLimit?: number;
}

export function createLineWorker(queue = process.env.LINE_TASK_QUEUE, {
  getStore = getRuntimeFirestoreAdapter,
  reply = replyMessage,
  push = pushMessage,
  enqueue = enqueueRefillNotify,
  enqueueTimeout = enqueueApplicationTimeout,
  enqueueAutoClose = enqueueSlotAutoClose,
  now = () => new Date(),
  env = process.env,
  staffNotifier,
  refillNotifyLimit,
}: LineWorkerOptions = {}) {
  const notifier = staffNotifier ?? createStaffNotifier({ pushMessage: push, env });
  const staffIdLookup = createStaffIdLookup({ replyMessage: reply });
  const storeAdmin = createStoreAdminLine({
    getStore,
    replyMessage: reply,
    pushMessage: push,
    onSlotCreated: async ({ tenantId, slotId, startAt }) => {
      await Promise.all([
        enqueue({ tenantId, slotId, batchNumber: 1 }),
        enqueueAutoClose({ tenantId, slotId, startAt }),
      ]);
    },
    now,
    env,
  });
  const triggerNextBatch = createNextRefillBatchTrigger({ getStore, enqueue, now });
  const reviewTimeoutMinutes = env.APPLICATION_REVIEW_TIMEOUT_MINUTES?.trim()
    ? undefined
    : env.APPLICATION_TIMEOUT_MINUTES?.trim()
      ? resolveApplicationTimeoutMinutes(undefined, env)
      : undefined;
  const applicationFlow = createApplicationFlow({
    getStore,
    replyMessage: reply,
    pushMessage: push,
    staffNotifier: notifier,
    scheduleApplicationTimeout: async ({ tenantId, slotId, applicationId, reviewDeadlineAt }) => {
      await enqueueTimeout({
        tenantId,
        slotId,
        applicationId,
        scheduleTime: reviewDeadlineAt,
      });
    },
    enqueueNextRefillBatch: async ({ tenantId, slotId }) => {
      await triggerNextBatch({ tenantId, slotId });
    },
    ...(reviewTimeoutMinutes !== undefined && { reviewTimeoutMinutes }),
    now,
    env,
  });
  const waitlistCustomer = createWaitlistCustomer({ getStore, replyMessage: reply, now });
  const rawLimit = env.REFILL_NOTIFY_LIMIT?.trim();
  const limit = refillNotifyLimit ?? (rawLimit ? Number(rawLimit) : 3);
  const notify = createWaitlistRefill({ getStore, push, now, limit, env });

  async function routeEvent(event: WebhookEvent, ids: { tenantId: string; eventId: string }) {
    if (isStaffIdLookupEvent(event)) {
      await staffIdLookup.handleEvent(event, ids);
      return;
    }
    if (isStoreAdminEvent(event) && (
      event.eventType === 'postback' ||
      (event.userId !== undefined && isStaffUser(ids.tenantId, event.userId, env))
    )) {
      await storeAdmin.handleEvent(event, ids);
      return;
    }
    if (isApplicationFlowEvent(event)) {
      await applicationFlow.handleEvent(event, ids);
      return;
    }
    await waitlistCustomer.handleEvent(event, ids);
  }

  const app = new Hono();
  app.get('/health', (c) => {
    c.header('Cache-Control', 'no-store');
    c.header('X-Content-Type-Options', 'nosniff');
    if (env.APP_ENV === 'staging' && env.K_REVISION) {
      c.header('X-Cloud-Run-Revision', env.K_REVISION);
    }
    return c.json({ status: 'ok' });
  });

  return app
    .route('/', createReceiptHandler(queue, getStore, routeEvent))
    .route('/', createRefillNotifyHandler(queue, notify))
    .route('/', createApplicationTimeoutHandler(queue, (task) => applicationFlow.handleApplicationTimeout(task)))
    .route('/', createSlotAutoCloseHandler(queue, (task) => applicationFlow.handleSlotAutoClose(task)));
}
