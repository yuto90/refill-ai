import { CloudTasksClient } from '@google-cloud/tasks';
import { createHash } from 'node:crypto';

export interface RefillTask {
  tenantId: string;
  slotId: string;
  reservationId: string;
}

export function refillTaskId({ tenantId, slotId, reservationId }: RefillTask): string {
  return 'refill-' + createHash('sha256').update(JSON.stringify([tenantId, slotId, reservationId])).digest('hex');
}

let client: CloudTasksClient | undefined;

export async function enqueueRefillNotify(input: RefillTask): Promise<void> {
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
        name: `${parent}/tasks/${refillTaskId(input)}`,
        httpRequest: {
          httpMethod: 'POST',
          headers: {
            'X-Refill-Tenant': input.tenantId,
            'X-Refill-Slot-Id': encodeURIComponent(input.slotId),
            'X-Refill-Reservation-Id': encodeURIComponent(input.reservationId),
          },
          url: `${worker.origin}/internal/refill-notify`,
          oidcToken: { serviceAccountEmail, audience: worker.origin },
        },
      },
    }, { timeout: 3000, retry: null });
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 6)) throw error;
  }
}
