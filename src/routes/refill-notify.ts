import { Hono } from 'hono';
import { assertTenantId, isScheduleDocumentId } from '../data/types.js';
import {
  applicationTimeoutTaskId,
  E2E_RESET_EPOCH_HEADER,
  refillCloudTaskId,
  refillEscalationTaskId,
  slotAutoCloseTaskId,
  type ApplicationTimeoutTask,
  type RefillEscalationTask,
  type RefillTask,
  type SlotAutoCloseTask,
} from '../refill-task.js';

function readId(header: string | undefined) {
  if (!header) return undefined;
  const id = decodeURIComponent(header);
  return isScheduleDocumentId(id) ? id : undefined;
}

function readBatchNumber(header: string | undefined, required = false): number | undefined {
  if (header === undefined) return required ? undefined : 1;
  if (!/^[1-9]\d*$/.test(header)) return undefined;
  const parsed = Number(header);
  return Number.isSafeInteger(parsed) ? parsed : undefined;
}

function readNonNegativeInt(header: string | undefined): number | undefined {
  if (header === undefined) return undefined;
  if (!/^(0|[1-9]\d*)$/.test(header)) return undefined;
  const parsed = Number(header);
  return Number.isSafeInteger(parsed) ? parsed : undefined;
}

function shouldRetry(result: unknown): boolean {
  if (result === 'busy' || result === 'retry' || result === 'not_due') return true;
  if (typeof result === 'object' && result !== null && 'status' in result) {
    const status = (result as { status?: unknown }).status;
    return status === 'busy' || status === 'retry' || status === 'not_due';
  }
  return false;
}

export function createRefillNotifyHandler(
  queue: string | undefined, notify: (task: RefillTask) => Promise<'busy' | 'retry' | void>,
) {
  if (!queue) throw new Error('LINE_TASK_QUEUE is required on the refill worker');
  const app = new Hono();
  app.post('/internal/refill-notify', async (c) => {
    let input: RefillTask;
    try {
      const tenantId = c.req.header('X-Refill-Tenant');
      assertTenantId(tenantId);
      const slotId = readId(c.req.header('X-Refill-Slot-Id'));
      if (!slotId) return c.body(null, 400);
      const batchNumber = readBatchNumber(c.req.header('X-Refill-Batch'));
      if (batchNumber === undefined) return c.body(null, 400);
      const rawResumeTrigger = c.req.header('X-Refill-Resume-Trigger');
      const resumeTriggerId = rawResumeTrigger === undefined ? undefined : readId(rawResumeTrigger);
      if (rawResumeTrigger !== undefined && !resumeTriggerId) return c.body(null, 400);
      const rawE2eEpoch = c.req.header(E2E_RESET_EPOCH_HEADER);
      const e2eResetEpoch = rawE2eEpoch === undefined ? undefined : readId(rawE2eEpoch);
      if (rawE2eEpoch !== undefined && !e2eResetEpoch) return c.body(null, 400);
      input = {
        tenantId,
        slotId,
        batchNumber,
        ...(resumeTriggerId !== undefined && { resumeTriggerId }),
        ...(e2eResetEpoch !== undefined && { e2eResetEpoch }),
      };
    } catch {
      return c.body(null, 400);
    }
    if (c.req.header('X-CloudTasks-QueueName') !== queue ||
      c.req.header('X-CloudTasks-TaskName') !== refillCloudTaskId(input)) return c.body(null, 400);
    try {
      return c.body(null, shouldRetry(await notify(input)) ? 503 : 204);
    } catch {
      console.error('Refill notification task could not be processed');
      return c.body(null, 503);
    }
  });
  return app;
}

export function createRefillEscalationHandler(
  queue: string | undefined,
  handleEscalation: (task: RefillEscalationTask) => Promise<unknown>,
) {
  if (!queue) throw new Error('LINE_TASK_QUEUE is required on the refill worker');
  const app = new Hono();
  app.post('/internal/refill-escalate', async (c) => {
    let input: RefillEscalationTask;
    try {
      const tenantId = c.req.header('X-Refill-Tenant');
      assertTenantId(tenantId);
      const slotId = readId(c.req.header('X-Refill-Slot-Id'));
      if (!slotId) return c.body(null, 400);
      const batchNumber = readBatchNumber(c.req.header('X-Refill-Batch'), true);
      if (batchNumber === undefined) return c.body(null, 400);
      const rawScheduleAtMs = c.req.header('X-Refill-Escalation-At');
      const scheduleAtMs = rawScheduleAtMs === undefined ? undefined : readNonNegativeInt(rawScheduleAtMs);
      if (rawScheduleAtMs !== undefined && scheduleAtMs === undefined) return c.body(null, 400);
      const rawE2eEpoch = c.req.header(E2E_RESET_EPOCH_HEADER);
      const e2eResetEpoch = rawE2eEpoch === undefined ? undefined : readId(rawE2eEpoch);
      if (rawE2eEpoch !== undefined && !e2eResetEpoch) return c.body(null, 400);
      input = {
        tenantId,
        slotId,
        batchNumber,
        ...(scheduleAtMs !== undefined && { scheduleAtMs }),
        ...(e2eResetEpoch !== undefined && { e2eResetEpoch }),
      };
    } catch {
      return c.body(null, 400);
    }
    if (c.req.header('X-CloudTasks-QueueName') !== queue ||
      c.req.header('X-CloudTasks-TaskName') !== refillEscalationTaskId(input)) return c.body(null, 400);
    try {
      return c.body(null, shouldRetry(await handleEscalation(input)) ? 503 : 204);
    } catch {
      console.error('Refill escalation task could not be processed');
      return c.body(null, 503);
    }
  });
  return app;
}

export function createApplicationTimeoutHandler(
  queue: string | undefined,
  handleTimeout: (task: ApplicationTimeoutTask) => Promise<unknown>,
) {
  if (!queue) throw new Error('LINE_TASK_QUEUE is required on the refill worker');
  const app = new Hono();
  app.post('/internal/application-timeout', async (c) => {
    let input: ApplicationTimeoutTask;
    try {
      const tenantId = c.req.header('X-Refill-Tenant');
      assertTenantId(tenantId);
      const slotId = readId(c.req.header('X-Refill-Slot-Id'));
      const applicationId = readId(c.req.header('X-Refill-Application-Id'));
      if (!slotId || !applicationId) return c.body(null, 400);
      const rawE2eEpoch = c.req.header(E2E_RESET_EPOCH_HEADER);
      const e2eResetEpoch = rawE2eEpoch === undefined ? undefined : readId(rawE2eEpoch);
      if (rawE2eEpoch !== undefined && !e2eResetEpoch) return c.body(null, 400);
      input = {
        tenantId,
        slotId,
        applicationId,
        ...(e2eResetEpoch !== undefined && { e2eResetEpoch }),
      };
    } catch {
      return c.body(null, 400);
    }
    if (c.req.header('X-CloudTasks-QueueName') !== queue ||
      c.req.header('X-CloudTasks-TaskName') !== applicationTimeoutTaskId(input)) return c.body(null, 400);
    try {
      return c.body(null, shouldRetry(await handleTimeout(input)) ? 503 : 204);
    } catch {
      console.error('Application timeout task could not be processed');
      return c.body(null, 503);
    }
  });
  return app;
}

export function createSlotAutoCloseHandler(
  queue: string | undefined,
  handleAutoClose: (task: SlotAutoCloseTask) => Promise<unknown>,
) {
  if (!queue) throw new Error('LINE_TASK_QUEUE is required on the refill worker');
  const app = new Hono();
  app.post('/internal/slot-auto-close', async (c) => {
    let input: SlotAutoCloseTask;
    try {
      const tenantId = c.req.header('X-Refill-Tenant');
      assertTenantId(tenantId);
      const slotId = readId(c.req.header('X-Refill-Slot-Id'));
      if (!slotId) return c.body(null, 400);
      const rawE2eEpoch = c.req.header(E2E_RESET_EPOCH_HEADER);
      const e2eResetEpoch = rawE2eEpoch === undefined ? undefined : readId(rawE2eEpoch);
      if (rawE2eEpoch !== undefined && !e2eResetEpoch) return c.body(null, 400);
      input = {
        tenantId,
        slotId,
        ...(e2eResetEpoch !== undefined && { e2eResetEpoch }),
      };
    } catch {
      return c.body(null, 400);
    }
    if (c.req.header('X-CloudTasks-QueueName') !== queue ||
      c.req.header('X-CloudTasks-TaskName') !== slotAutoCloseTaskId(input)) return c.body(null, 400);
    try {
      return c.body(null, shouldRetry(await handleAutoClose(input)) ? 503 : 204);
    } catch {
      console.error('Slot auto-close task could not be processed');
      return c.body(null, 503);
    }
  });
  return app;
}
