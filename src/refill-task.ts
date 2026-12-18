import { CloudTasksClient } from '@google-cloud/tasks';
import { createHash } from 'node:crypto';
import {
  APPLICATION_REVIEW_TIMEOUT_ENV_KEY,
  DEFAULT_APPLICATION_TIMEOUT_MINUTES,
  isDuration,
  parsePositiveDurationEnv,
  REFILL_LEAD_MINUTES,
} from './data/types.js';

export const E2E_RESET_EPOCH_HEADER = 'X-E2E-Reset-Epoch';

export interface RefillTask {
  tenantId: string;
  slotId: string;
  batchNumber?: number;
  resumeTriggerId?: string;
  e2eResetEpoch?: string;
}

export interface RefillEscalationTask {
  tenantId: string;
  slotId: string;
  batchNumber: number;
  scheduleAtMs?: number;
  e2eResetEpoch?: string;
}

export interface EnqueueRefillEscalationInput extends RefillEscalationTask {
  scheduleTime?: Date;
  delayMinutes?: number;
  now?: Date;
}

export interface ApplicationTimeoutTask {
  tenantId: string;
  slotId: string;
  applicationId: string;
  e2eResetEpoch?: string;
}

export interface EnqueueApplicationTimeoutInput extends ApplicationTimeoutTask {
  scheduleTime?: Date;
  timeoutMinutes?: number;
  now?: Date;
}

export interface SlotAutoCloseTask {
  tenantId: string;
  slotId: string;
  e2eResetEpoch?: string;
}

export interface EnqueueSlotAutoCloseInput extends SlotAutoCloseTask {
  startAt: Date;
  leadMinutes?: number;
}

function normalizeBatchNumber(batchNumber: number | undefined): number {
  if (batchNumber === undefined) return 1;
  if (!Number.isSafeInteger(batchNumber) || batchNumber < 1) {
    throw new TypeError('batchNumber must be a positive integer');
  }
  return batchNumber;
}

export function resolveApplicationTimeoutMinutes(
  override?: number,
  env: NodeJS.ProcessEnv = process.env,
): number {
  if (override !== undefined) {
    if (!isDuration(override)) {
      throw new RangeError('APPLICATION_TIMEOUT_MINUTES must be a positive integer');
    }
    return override;
  }
  return (
    parsePositiveDurationEnv(env.APPLICATION_TIMEOUT_MINUTES, 'APPLICATION_TIMEOUT_MINUTES') ??
    DEFAULT_APPLICATION_TIMEOUT_MINUTES
  );
}

export function resolveRefillEscalationDelayMinutes(
  override?: number,
  env: NodeJS.ProcessEnv = process.env,
): number {
  if (override !== undefined) {
    if (!isDuration(override)) {
      throw new RangeError('REFILL_ESCALATION_DELAY_MINUTES must be a positive integer');
    }
    return override;
  }
  const reviewMinutes = parsePositiveDurationEnv(
    env[APPLICATION_REVIEW_TIMEOUT_ENV_KEY],
    APPLICATION_REVIEW_TIMEOUT_ENV_KEY,
  );
  if (reviewMinutes !== undefined) {
    return reviewMinutes;
  }
  return resolveApplicationTimeoutMinutes(undefined, env);
}

export function slotAutoCloseAt(startAt: Date, leadMinutes = REFILL_LEAD_MINUTES): Date {
  if (!(startAt instanceof Date) || !Number.isFinite(startAt.getTime())) {
    throw new TypeError('startAt must be a valid Date');
  }
  if (!Number.isSafeInteger(leadMinutes) || leadMinutes < 1) {
    throw new TypeError('leadMinutes must be a positive integer');
  }
  return new Date(startAt.getTime() - leadMinutes * 60_000);
}

function toProtoTimestamp(date: Date): { seconds: number; nanos: number } {
  if (!(date instanceof Date) || !Number.isFinite(date.getTime())) {
    throw new TypeError('scheduleTime must be a valid Date');
  }
  const ms = date.getTime();
  const seconds = Math.floor(ms / 1000);
  const nanos = (ms - seconds * 1000) * 1_000_000;
  return { seconds, nanos };
}

export function refillTaskId({ tenantId, slotId, batchNumber }: RefillTask): string {
  const batch = normalizeBatchNumber(batchNumber);
  return 'refill-' + createHash('sha256').update(JSON.stringify([tenantId, slotId, 'batch', batch])).digest('hex');
}

export function refillCloudTaskId({
  tenantId,
  slotId,
  batchNumber,
  resumeTriggerId,
  e2eResetEpoch,
}: RefillTask): string {
  const batch = normalizeBatchNumber(batchNumber);
  if (resumeTriggerId !== undefined) {
    return 'refill-resume-' + createHash('sha256').update(
      JSON.stringify([tenantId, slotId, 'batch', batch, 'resume', resumeTriggerId]),
    ).digest('hex');
  }
  if (e2eResetEpoch !== undefined) {
    return 'refill-e2e-' + createHash('sha256').update(
      JSON.stringify([tenantId, slotId, 'batch', batch, 'e2e', e2eResetEpoch]),
    ).digest('hex');
  }
  return refillTaskId({ tenantId, slotId, batchNumber });
}

export function refillEscalationTaskId({
  tenantId,
  slotId,
  batchNumber,
  scheduleAtMs,
  e2eResetEpoch,
}: RefillEscalationTask): string {
  const batch = normalizeBatchNumber(batchNumber);
  if (scheduleAtMs !== undefined) {
    if (!Number.isSafeInteger(scheduleAtMs) || scheduleAtMs < 0) {
      throw new TypeError('scheduleAtMs must be a non-negative integer');
    }
    const parts = e2eResetEpoch !== undefined
      ? [tenantId, slotId, 'batch', batch, 'at', scheduleAtMs, 'e2e', e2eResetEpoch]
      : [tenantId, slotId, 'batch', batch, 'at', scheduleAtMs];
    return 'refill-escalate-' + createHash('sha256').update(JSON.stringify(parts)).digest('hex');
  }
  const parts = e2eResetEpoch !== undefined
    ? [tenantId, slotId, 'batch', batch, 'e2e', e2eResetEpoch]
    : [tenantId, slotId, 'batch', batch];
  return 'refill-escalate-' + createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

export function applicationTimeoutTaskId({
  tenantId,
  slotId,
  applicationId,
  e2eResetEpoch,
}: ApplicationTimeoutTask): string {
  const parts = e2eResetEpoch !== undefined
    ? [tenantId, slotId, applicationId, 'e2e', e2eResetEpoch]
    : [tenantId, slotId, applicationId];
  return 'app-timeout-' + createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

export function slotAutoCloseTaskId({
  tenantId,
  slotId,
  e2eResetEpoch,
}: SlotAutoCloseTask): string {
  const parts = e2eResetEpoch !== undefined
    ? [tenantId, slotId, 'e2e', e2eResetEpoch]
    : [tenantId, slotId];
  return 'slot-close-' + createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

let client: CloudTasksClient | undefined;

async function enqueueWorkerTask({
  taskId,
  path,
  headers,
  scheduleTime,
}: {
  taskId: string;
  path: string;
  headers: Record<string, string>;
  scheduleTime?: Date;
}): Promise<void> {
  const {
    GOOGLE_CLOUD_PROJECT: project, TASKS_REGION: region, LINE_TASK_QUEUE: queue,
    LINE_WORKER_URL: workerUrl, LINE_TASK_SERVICE_ACCOUNT: serviceAccountEmail,
  } = process.env;
  if (!project || !region || !queue || !workerUrl || !serviceAccountEmail) {
    throw new Error('LINE task routing is not configured');
  }
  const worker = new URL(workerUrl);
  if (worker.protocol !== 'https:' || workerUrl.replace(/\/$/, '') !== worker.origin) {
    throw new Error('LINE_WORKER_URL must be an HTTPS origin');
  }
  const tasks = client ??= new CloudTasksClient();
  const parent = tasks.queuePath(project, region, queue);
  try {
    await tasks.createTask({
      parent,
      task: {
        name: `${parent}/tasks/${taskId}`,
        ...(scheduleTime !== undefined && { scheduleTime: toProtoTimestamp(scheduleTime) }),
        httpRequest: {
          httpMethod: 'POST',
          headers,
          url: `${worker.origin}${path}`,
          oidcToken: { serviceAccountEmail, audience: worker.origin },
        },
      },
    }, { timeout: 3000, retry: null });
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 6)) throw error;
  }
}

export async function enqueueRefillNotify(input: RefillTask): Promise<void> {
  const headers: Record<string, string> = {
    'X-Refill-Tenant': input.tenantId,
    'X-Refill-Slot-Id': encodeURIComponent(input.slotId),
    'X-Refill-Batch': String(normalizeBatchNumber(input.batchNumber)),
    ...(input.resumeTriggerId !== undefined && {
      'X-Refill-Resume-Trigger': encodeURIComponent(input.resumeTriggerId),
    }),
    ...(input.e2eResetEpoch !== undefined && {
      [E2E_RESET_EPOCH_HEADER]: encodeURIComponent(input.e2eResetEpoch),
    }),
  };
  await enqueueWorkerTask({
    taskId: refillCloudTaskId(input),
    path: '/internal/refill-notify',
    headers,
  });
}

export async function enqueueRefillEscalation(input: EnqueueRefillEscalationInput): Promise<void> {
  const batchNumber = normalizeBatchNumber(input.batchNumber);
  let scheduleAt: Date;
  if (input.scheduleTime !== undefined) {
    if (!(input.scheduleTime instanceof Date) || !Number.isFinite(input.scheduleTime.getTime())) {
      throw new TypeError('scheduleTime must be a valid Date');
    }
    scheduleAt = input.scheduleTime;
  } else {
    const minutes = resolveRefillEscalationDelayMinutes(input.delayMinutes);
    const base = input.now ?? new Date();
    if (!(base instanceof Date) || !Number.isFinite(base.getTime())) {
      throw new TypeError('now must be a valid Date');
    }
    scheduleAt = new Date(base.getTime() + minutes * 60_000);
  }
  await enqueueWorkerTask({
    taskId: refillEscalationTaskId({
      tenantId: input.tenantId,
      slotId: input.slotId,
      batchNumber,
      ...(input.scheduleAtMs !== undefined && { scheduleAtMs: input.scheduleAtMs }),
      ...(input.e2eResetEpoch !== undefined && { e2eResetEpoch: input.e2eResetEpoch }),
    }),
    path: '/internal/refill-escalate',
    headers: {
      'X-Refill-Tenant': input.tenantId,
      'X-Refill-Slot-Id': encodeURIComponent(input.slotId),
      'X-Refill-Batch': String(batchNumber),
      ...(input.scheduleAtMs !== undefined && {
        'X-Refill-Escalation-At': String(input.scheduleAtMs),
      }),
      ...(input.e2eResetEpoch !== undefined && {
        [E2E_RESET_EPOCH_HEADER]: encodeURIComponent(input.e2eResetEpoch),
      }),
    },
    scheduleTime: scheduleAt,
  });
}

export async function enqueueApplicationTimeout(input: EnqueueApplicationTimeoutInput): Promise<void> {
  let scheduleAt: Date;
  if (input.scheduleTime !== undefined) {
    if (!(input.scheduleTime instanceof Date) || !Number.isFinite(input.scheduleTime.getTime())) {
      throw new TypeError('scheduleTime must be a valid Date');
    }
    scheduleAt = input.scheduleTime;
  } else {
    const minutes = resolveApplicationTimeoutMinutes(input.timeoutMinutes);
    const base = input.now ?? new Date();
    if (!(base instanceof Date) || !Number.isFinite(base.getTime())) {
      throw new TypeError('now must be a valid Date');
    }
    scheduleAt = new Date(base.getTime() + minutes * 60_000);
  }
  await enqueueWorkerTask({
    taskId: applicationTimeoutTaskId(input),
    path: '/internal/application-timeout',
    headers: {
      'X-Refill-Tenant': input.tenantId,
      'X-Refill-Slot-Id': encodeURIComponent(input.slotId),
      'X-Refill-Application-Id': encodeURIComponent(input.applicationId),
      ...(input.e2eResetEpoch !== undefined && {
        [E2E_RESET_EPOCH_HEADER]: encodeURIComponent(input.e2eResetEpoch),
      }),
    },
    scheduleTime: scheduleAt,
  });
}

export async function enqueueSlotAutoClose(input: EnqueueSlotAutoCloseInput): Promise<void> {
  const scheduleAt = slotAutoCloseAt(input.startAt, input.leadMinutes);
  await enqueueWorkerTask({
    taskId: slotAutoCloseTaskId(input),
    path: '/internal/slot-auto-close',
    headers: {
      'X-Refill-Tenant': input.tenantId,
      'X-Refill-Slot-Id': encodeURIComponent(input.slotId),
      ...(input.e2eResetEpoch !== undefined && {
        [E2E_RESET_EPOCH_HEADER]: encodeURIComponent(input.e2eResetEpoch),
      }),
    },
    scheduleTime: scheduleAt,
  });
}
