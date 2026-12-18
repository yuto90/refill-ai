import { Hono } from 'hono';
import { getRuntimeFirestoreAdapter } from '../data/firestore-adapter.js';
import {
  enqueueApplicationTimeout,
  enqueueRefillEscalation,
  enqueueRefillNotify,
  resolveApplicationTimeoutMinutes,
} from '../refill-task.js';
import { createApplicationFlow } from '../services/application-flow.js';
import {
  assertE2eSafetyForStartup,
  isE2eTenantAllowed,
  isStaleE2eEpochError,
  resolveE2eAuthConfig,
  runWithE2eExecutionScope,
} from '../services/e2e-auth.js';
import {
  createE2eAwareEnqueueRefill,
  createE2eAwarePushMessage,
  createE2eAwareTaskEnqueuer,
} from '../services/e2e-push-capture.js';
import { pushMessage } from '../services/line-messaging.js';
import {
  createMonthlyReportService,
  type MonthlyReportDispatchStore,
} from '../services/monthly-report.js';
import { createStaffNotifier, type StaffNotifier } from '../services/staff-notifier.js';
import {
  createNextRefillBatchTrigger,
  createRefillEscalationProcessor,
  createWaitlistRefill,
} from '../services/waitlist-refill.js';
import { createMonthlyReportWorkerHandler } from './monthly-report-worker.js';
import {
  createApplicationTimeoutHandler,
  createRefillEscalationHandler,
  createRefillNotifyHandler,
  createSlotAutoCloseHandler,
} from './refill-notify.js';

export interface LineWorkerOptions {
  getStore?: typeof getRuntimeFirestoreAdapter;
  push?: typeof pushMessage;
  enqueue?: typeof enqueueRefillNotify;
  enqueueEscalation?: typeof enqueueRefillEscalation;
  enqueueTimeout?: typeof enqueueApplicationTimeout;
  now?: () => Date;
  env?: NodeJS.ProcessEnv;
  staffNotifier?: StaffNotifier;
  refillNotifyLimit?: number;
  escalationDelayMinutes?: number;
  monthlyReportDispatchStore?: MonthlyReportDispatchStore;
  monthlyReportJobName?: string;
  logInfo?: (message: string) => void;
  logError?: (message: string) => void;
}

export function createLineWorker(queue = process.env.LINE_TASK_QUEUE, {
  getStore = getRuntimeFirestoreAdapter,
  push = pushMessage,
  enqueue = enqueueRefillNotify,
  enqueueEscalation = enqueueRefillEscalation,
  enqueueTimeout = enqueueApplicationTimeout,
  now = () => new Date(),
  env = process.env,
  staffNotifier,
  refillNotifyLimit,
  escalationDelayMinutes,
  monthlyReportDispatchStore,
  monthlyReportJobName,
  logInfo = console.log,
  logError = console.error,
}: LineWorkerOptions = {}) {
  assertE2eSafetyForStartup(env);

  const effectivePush = createE2eAwarePushMessage({
    getStore,
    fallbackPush: push,
    source: 'worker',
    env,
    now,
  });

  const effectiveEnqueue = createE2eAwareEnqueueRefill({
    getStore,
    fallbackEnqueue: enqueue,
    env,
  });

  const effectiveEnqueueEscalation = createE2eAwareTaskEnqueuer({
    getStore,
    fallbackEnqueue: enqueueEscalation,
    env,
  });

  const effectiveEnqueueTimeout = createE2eAwareTaskEnqueuer({
    getStore,
    fallbackEnqueue: enqueueTimeout,
    env,
  });

  async function runWithE2eTaskGuard<T>(
    tenantId: string,
    taskEpoch: string | undefined,
    fn: () => Promise<T>,
    resumeTriggerId?: string,
  ): Promise<T | undefined> {
    if (!isE2eTenantAllowed(tenantId, env)) {
      return fn();
    }
    const currentEpoch = await getStore().getE2eResetEpoch(tenantId);
    if (!currentEpoch) {
      if (taskEpoch !== undefined) return undefined;
      try {
        return await runWithE2eExecutionScope(
          { tenantId, expectedResetEpoch: null },
          fn,
        );
      } catch (error) {
        if (isStaleE2eEpochError(error)) return undefined;
        throw error;
      }
    }
    const matchesCurrent =
      taskEpoch !== undefined
        ? taskEpoch === currentEpoch
        : resumeTriggerId !== undefined &&
          (resumeTriggerId === currentEpoch || resumeTriggerId.startsWith(`${currentEpoch}-`));
    if (!matchesCurrent) {
      return undefined;
    }
    try {
      return await runWithE2eExecutionScope(
        { tenantId, expectedResetEpoch: currentEpoch },
        fn,
      );
    } catch (error) {
      if (isStaleE2eEpochError(error)) return undefined;
      throw error;
    }
  }

  const resolveResetEpoch = resolveE2eAuthConfig(env).enabled
    ? async (tenantId: string) => (
        isE2eTenantAllowed(tenantId, env)
          ? (await getStore().getE2eResetEpoch(tenantId)) ?? null
          : null
      )
    : undefined;

  const notifier = staffNotifier ?? createStaffNotifier({
    pushMessage: effectivePush,
    env,
    logError,
    ...(resolveResetEpoch !== undefined && { resolveResetEpoch }),
  });
  const triggerNextBatch = createNextRefillBatchTrigger({ getStore, enqueue: effectiveEnqueue, now });
  const reviewTimeoutMinutes = env.APPLICATION_REVIEW_TIMEOUT_MINUTES?.trim()
    ? undefined
    : env.APPLICATION_TIMEOUT_MINUTES?.trim()
      ? resolveApplicationTimeoutMinutes(undefined, env)
      : undefined;
  const applicationFlow = createApplicationFlow({
    getStore,
    pushMessage: effectivePush,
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
    ...(reviewTimeoutMinutes !== undefined && { reviewTimeoutMinutes }),
    now,
    env,
    logError,
  });
  const rawLimit = env.REFILL_NOTIFY_LIMIT?.trim();
  const limit = refillNotifyLimit ?? (rawLimit ? Number(rawLimit) : 3);
  const notify = createWaitlistRefill({
    getStore,
    push: effectivePush,
    enqueueEscalation: effectiveEnqueueEscalation,
    ...(escalationDelayMinutes !== undefined && { escalationDelayMinutes }),
    now,
    limit,
    env,
    logError,
  });
  const escalate = createRefillEscalationProcessor({
    getStore,
    enqueue: effectiveEnqueue,
    enqueueEscalation: effectiveEnqueueEscalation,
    ...(escalationDelayMinutes !== undefined && { escalationDelayMinutes }),
    now,
    env,
  });
  const monthlyReport = createMonthlyReportService({
    getStore,
    ...(monthlyReportDispatchStore !== undefined && { dispatchStore: monthlyReportDispatchStore }),
    pushMessage: effectivePush,
    now,
    env,
    logInfo,
    logError,
  });

  const app = new Hono();
  app.get('/health', (c) => {
    c.header('Cache-Control', 'no-store');
    c.header('X-Content-Type-Options', 'nosniff');
    if (env.APP_ENV === 'staging' && env.K_REVISION) {
      c.header('X-Cloud-Run-Revision', env.K_REVISION);
    }
    return c.json({ status: 'ok' });
  });

  app
    .route('/', createRefillNotifyHandler(queue, (task) => runWithE2eTaskGuard(
      task.tenantId,
      task.e2eResetEpoch,
      () => notify(task),
      task.resumeTriggerId,
    )))
    .route('/', createRefillEscalationHandler(queue, (task) => runWithE2eTaskGuard(
      task.tenantId,
      task.e2eResetEpoch,
      () => escalate(task),
    )))
    .route('/', createApplicationTimeoutHandler(queue, (task) => runWithE2eTaskGuard(
      task.tenantId,
      task.e2eResetEpoch,
      () => applicationFlow.handleApplicationTimeout(task),
    )))
    .route('/', createSlotAutoCloseHandler(queue, (task) => runWithE2eTaskGuard(
      task.tenantId,
      task.e2eResetEpoch,
      () => applicationFlow.handleSlotAutoClose(task),
    )))
    .route('/', createMonthlyReportWorkerHandler({
      expectedJobName: monthlyReportJobName,
      runMonthlyReport: (options) => monthlyReport.run(options),
      env,
      logError,
    }));

  app.notFound((c) => {
    c.header('Cache-Control', 'no-store');
    c.header('X-Content-Type-Options', 'nosniff');
    return c.text('Not Found', 404);
  });

  return app;
}
