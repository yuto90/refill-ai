import { Hono } from 'hono';
import { getRuntimeFirestoreAdapter, type FirestoreAdapter } from './data/firestore-adapter.js';
import {
  enqueueApplicationTimeout,
  enqueueRefillNotify,
  enqueueSlotAutoClose,
  resolveApplicationTimeoutMinutes,
  type EnqueueApplicationTimeoutInput,
  type EnqueueSlotAutoCloseInput,
  type RefillTask,
} from './refill-task.js';
import { createLiffAdminApi } from './routes/liff-admin-api.js';
import { createLiffCustomerApi } from './routes/liff-customer-api.js';
import { createLiffPagesApp } from './routes/liff-pages.js';
import { createLpPagesApp } from './routes/lp-pages.js';
import type { LpContent } from './lp/content.js';
import { createApplicationFlow, type ApplicationFlow } from './services/application-flow.js';
import type { LiffAuthMiddlewareOptions } from './services/liff-auth.js';
import { LineMessagingError, pushMessage as defaultPushMessage } from './services/line-messaging.js';
import { createStaffNotifier, type StaffNotifier } from './services/staff-notifier.js';
import { createNextRefillBatchTrigger } from './services/waitlist-refill.js';

export interface PublicAppOptions {
  getStore?: () => FirestoreAdapter;
  pushMessage?: typeof defaultPushMessage;
  enqueueRefill?: (input: RefillTask) => Promise<void>;
  enqueueTimeout?: (input: EnqueueApplicationTimeoutInput) => Promise<void>;
  enqueueAutoClose?: (input: EnqueueSlotAutoCloseInput) => Promise<void>;
  staffNotifier?: StaffNotifier;
  applicationFlow?: ApplicationFlow;
  reviewTimeoutMinutes?: number;
  leadMinutes?: number;
  assetsDir?: string;
  lpAssetsDir?: string;
  lpContent?: LpContent;
  authOptions?: LiffAuthMiddlewareOptions;
  verifyToken?: LiffAuthMiddlewareOptions['verifyToken'];
  fetch?: LiffAuthMiddlewareOptions['fetch'];
  verifyUrl?: LiffAuthMiddlewareOptions['verifyUrl'];
  timeoutMs?: LiffAuthMiddlewareOptions['timeoutMs'];
  now?: () => Date;
  env?: NodeJS.ProcessEnv;
  logError?: (message: string) => void;
}

function describeError(error: unknown): { kind: string; status?: number | null } {
  if (error instanceof LineMessagingError) {
    return {
      kind: error.kind,
      status: typeof error.status === 'number' ? error.status : null,
    };
  }
  if (error instanceof Error) {
    return { kind: error.name || 'Error' };
  }
  return { kind: 'unknown' };
}

export function createPublicApp({
  getStore = getRuntimeFirestoreAdapter,
  pushMessage = defaultPushMessage,
  enqueueRefill = enqueueRefillNotify,
  enqueueTimeout = enqueueApplicationTimeout,
  enqueueAutoClose = enqueueSlotAutoClose,
  staffNotifier,
  applicationFlow,
  reviewTimeoutMinutes,
  leadMinutes,
  assetsDir,
  lpAssetsDir,
  lpContent,
  authOptions,
  verifyToken,
  fetch: fetchRequest,
  verifyUrl,
  timeoutMs,
  now = () => new Date(),
  env = process.env,
  logError = console.error,
}: PublicAppOptions = {}) {
  const notifier = staffNotifier ?? createStaffNotifier({
    pushMessage,
    env,
    logError,
  });

  const triggerNextBatch = createNextRefillBatchTrigger({
    getStore,
    enqueue: enqueueRefill,
    now,
  });

  const effectiveReviewTimeoutMinutes = reviewTimeoutMinutes !== undefined
    ? reviewTimeoutMinutes
    : env.APPLICATION_REVIEW_TIMEOUT_MINUTES?.trim()
      ? undefined
      : env.APPLICATION_TIMEOUT_MINUTES?.trim()
        ? resolveApplicationTimeoutMinutes(undefined, env)
        : undefined;

  const flow = applicationFlow ?? createApplicationFlow({
    getStore,
    pushMessage,
    staffNotifier: notifier,
    scheduleApplicationTimeout: async ({ tenantId, slotId, applicationId, reviewDeadlineAt }) => {
      await enqueueTimeout({
        tenantId,
        slotId,
        applicationId,
        scheduleTime: reviewDeadlineAt,
      });
    },
    enqueueNextRefillBatch: async ({ tenantId, slotId, triggerApplicationId, targetBatchNumber }) => {
      await triggerNextBatch({
        tenantId,
        slotId,
        triggerApplicationId,
        ...(targetBatchNumber !== undefined && { targetBatchNumber }),
      });
    },
    ...(effectiveReviewTimeoutMinutes !== undefined && {
      reviewTimeoutMinutes: effectiveReviewTimeoutMinutes,
    }),
    ...(leadMinutes !== undefined && { leadMinutes }),
    now,
    env,
    logError,
  });

  const mergedAuthOptions: LiffAuthMiddlewareOptions = {
    ...authOptions,
    ...(verifyToken !== undefined && { verifyToken }),
    ...(fetchRequest !== undefined && { fetch: fetchRequest }),
    ...(verifyUrl !== undefined && { verifyUrl }),
    ...(timeoutMs !== undefined && { timeoutMs }),
  };

  const app = new Hono();

  app.get('/health', (c) => {
    c.header('Cache-Control', 'no-store');
    c.header('X-Content-Type-Options', 'nosniff');
    if (env.APP_ENV === 'staging' && env.K_REVISION) {
      c.header('X-Cloud-Run-Revision', env.K_REVISION);
    }
    return c.json({ status: 'ok' });
  });

  app.route('/', createLiffPagesApp({
    env,
    ...(assetsDir !== undefined && { assetsDir }),
  }));

  app.route('/', createLiffCustomerApi({
    getStore,
    applicationFlow: flow,
    pushMessage,
    staffNotifier: notifier,
    enqueueTimeout,
    ...(effectiveReviewTimeoutMinutes !== undefined && {
      reviewTimeoutMinutes: effectiveReviewTimeoutMinutes,
    }),
    ...(leadMinutes !== undefined && { leadMinutes }),
    authOptions: mergedAuthOptions,
    env,
    now,
    logError,
  }));

  app.route('/', createLiffAdminApi({
    getStore,
    pushMessage,
    enqueueRefill,
    enqueueTimeout,
    enqueueAutoClose,
    staffNotifier: notifier,
    applicationFlow: flow,
    now,
    env,
    logError,
    ...(mergedAuthOptions.verifyToken !== undefined && { verifyToken: mergedAuthOptions.verifyToken }),
    ...(mergedAuthOptions.fetch !== undefined && { fetch: mergedAuthOptions.fetch }),
    ...(mergedAuthOptions.verifyUrl !== undefined && { verifyUrl: mergedAuthOptions.verifyUrl }),
    ...(mergedAuthOptions.timeoutMs !== undefined && { timeoutMs: mergedAuthOptions.timeoutMs }),
  }));

  app.route('/', createLpPagesApp({
    env,
    ...(lpAssetsDir !== undefined && { assetsDir: lpAssetsDir }),
    ...(lpContent !== undefined && { content: lpContent }),
  }));

  app.notFound((c) => {
    c.header('Cache-Control', 'no-store');
    c.header('X-Content-Type-Options', 'nosniff');
    c.header('Referrer-Policy', 'no-referrer');
    if (c.req.path.startsWith('/api/')) {
      return c.json({ error: 'not_found' }, 404);
    }
    return c.text('Not Found', 404);
  });

  app.onError((error, c) => {
    logError(JSON.stringify({
      event: 'public_app_error',
      method: c.req.method,
      route: c.req.routePath,
      ...describeError(error),
    }));
    c.header('Cache-Control', 'no-store');
    c.header('X-Content-Type-Options', 'nosniff');
    return c.json({ error: 'internal_error' }, 500);
  });

  return app;
}
