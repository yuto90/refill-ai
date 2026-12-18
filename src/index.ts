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
import { createE2eHarnessApi } from './routes/e2e-harness.js';
import { createLiffAdminApi } from './routes/liff-admin-api.js';
import { createLiffCustomerApi } from './routes/liff-customer-api.js';
import { createLiffPagesApp } from './routes/liff-pages.js';
import { createLpPagesApp } from './routes/lp-pages.js';
import { createStripeBillingApi } from './routes/stripe-billing-api.js';
import type { LpContent } from './lp/content.js';
import { createApplicationFlow, type ApplicationFlow } from './services/application-flow.js';
import type { StripeBillingClient } from './services/stripe-billing.js';
import {
  assertE2eSafetyForStartup,
  createE2eAwareTokenVerifier,
  isE2eTenantAllowed,
  resolveE2eAuthConfig,
} from './services/e2e-auth.js';
import {
  createE2eAwareEnqueueRefill,
  createE2eAwarePushMessage,
  createE2eAwareTaskEnqueuer,
} from './services/e2e-push-capture.js';
import {
  createLiffIdTokenVerifier,
  type LiffAuthMiddlewareOptions,
} from './services/liff-auth.js';
import { LineMessagingError, pushMessage as defaultPushMessage } from './services/line-messaging.js';
import type { MonthlyReportDispatchStore } from './services/monthly-report.js';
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
  monthlyReportDispatchStore?: MonthlyReportDispatchStore;
  stripeClient?: StripeBillingClient;
  logInfo?: (message: string) => void;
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
  monthlyReportDispatchStore,
  stripeClient,
  logInfo = console.log,
  logError = console.error,
}: PublicAppOptions = {}) {
  assertE2eSafetyForStartup(env);

  const effectivePushMessage = createE2eAwarePushMessage({
    getStore,
    fallbackPush: pushMessage,
    source: 'public',
    env,
    now,
  });

  const effectiveEnqueueRefill = createE2eAwareEnqueueRefill({
    getStore,
    fallbackEnqueue: enqueueRefill,
    env,
  });

  const effectiveEnqueueTimeout = createE2eAwareTaskEnqueuer({
    getStore,
    fallbackEnqueue: enqueueTimeout,
    env,
  });

  const effectiveEnqueueAutoClose = createE2eAwareTaskEnqueuer({
    getStore,
    fallbackEnqueue: enqueueAutoClose,
    env,
  });

  const resolveResetEpoch = resolveE2eAuthConfig(env).enabled
    ? async (tenantId: string) => (
        isE2eTenantAllowed(tenantId, env)
          ? (await getStore().getE2eResetEpoch(tenantId)) ?? null
          : null
      )
    : undefined;

  const notifier = staffNotifier ?? createStaffNotifier({
    pushMessage: effectivePushMessage,
    env,
    logError,
    ...(resolveResetEpoch !== undefined && { resolveResetEpoch }),
  });

  const triggerNextBatch = createNextRefillBatchTrigger({
    getStore,
    enqueue: effectiveEnqueueRefill,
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
    pushMessage: effectivePushMessage,
    staffNotifier: notifier,
    scheduleApplicationTimeout: async ({ tenantId, slotId, applicationId, reviewDeadlineAt }) => {
      await effectiveEnqueueTimeout({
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

  const baseVerifyToken = verifyToken
    ?? authOptions?.verifyToken
    ?? createLiffIdTokenVerifier({
      fetch: fetchRequest ?? authOptions?.fetch,
      verifyUrl: verifyUrl ?? authOptions?.verifyUrl,
      timeoutMs: timeoutMs ?? authOptions?.timeoutMs,
    });

  const e2eAwareVerifyToken = createE2eAwareTokenVerifier({
    baseVerify: baseVerifyToken,
    env,
    now,
  });

  const mergedAuthOptions: LiffAuthMiddlewareOptions = {
    ...authOptions,
    verifyToken: e2eAwareVerifyToken,
    now,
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
    pushMessage: effectivePushMessage,
    staffNotifier: notifier,
    enqueueTimeout: effectiveEnqueueTimeout,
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
    pushMessage: effectivePushMessage,
    enqueueRefill: effectiveEnqueueRefill,
    enqueueTimeout: effectiveEnqueueTimeout,
    enqueueAutoClose: effectiveEnqueueAutoClose,
    staffNotifier: notifier,
    applicationFlow: flow,
    ...(stripeClient !== undefined && { stripeClient }),
    now,
    env,
    logError,
    verifyToken: mergedAuthOptions.verifyToken,
    ...(mergedAuthOptions.fetch !== undefined && { fetch: mergedAuthOptions.fetch }),
    ...(mergedAuthOptions.verifyUrl !== undefined && { verifyUrl: mergedAuthOptions.verifyUrl }),
    ...(mergedAuthOptions.timeoutMs !== undefined && { timeoutMs: mergedAuthOptions.timeoutMs }),
  }));

  if (resolveE2eAuthConfig(env).enabled) {
    app.route('/', createE2eHarnessApi({
      getStore,
      applicationFlow: flow,
      pushMessage: effectivePushMessage,
      enqueueRefill: effectiveEnqueueRefill,
      staffNotifier: notifier,
      ...(monthlyReportDispatchStore !== undefined && { monthlyReportDispatchStore }),
      ...(leadMinutes !== undefined && { leadMinutes }),
      authOptions: mergedAuthOptions,
      now,
      env,
      logInfo,
      logError,
    }));
  }

  app.route('/', createStripeBillingApi({
    getStore,
    ...(stripeClient !== undefined && { stripeClient }),
    ...(fetchRequest !== undefined && { fetch: fetchRequest }),
    now,
    env,
    logInfo,
    logError,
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
