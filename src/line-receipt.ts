import { CloudTasksClient } from '@google-cloud/tasks'
import { createHash } from 'node:crypto'

const tasks = new CloudTasksClient()

export function lineReceiptTaskId(eventId: string, tenantId: string): string {
  // Preserve the existing task names for redeliveries to the original channel.
  const identity = tenantId === 'default' ? eventId : JSON.stringify([tenantId, eventId])
  return 'line-' + createHash('sha256').update(identity).digest('hex')
}

export async function enqueueLineReceipt(eventId: string, tenantId: string) {
  const {
    GOOGLE_CLOUD_PROJECT: project, TASKS_REGION: region, LINE_TASK_QUEUE: queue,
    LINE_WORKER_URL: workerUrl, LINE_TASK_SERVICE_ACCOUNT: serviceAccountEmail,
  } = process.env
  if (!project || !region || !queue || !workerUrl || !serviceAccountEmail) {
    throw new Error('LINE task routing is not configured')
  }
  const worker = new URL(workerUrl)
  if (worker.protocol !== 'https:' || workerUrl.replace(/\/$/, '') !== worker.origin) {
    throw new Error('LINE_WORKER_URL must be an HTTPS origin')
  }

  const id = lineReceiptTaskId(eventId, tenantId)
  const parent = tasks.queuePath(project, region, queue)
  try {
    await tasks.createTask({
      parent,
      task: {
        name: `${parent}/tasks/${id}`,
        httpRequest: {
          httpMethod: 'POST',
          headers: { 'X-Refill-Tenant': tenantId, 'X-Refill-Event-Id': eventId },
          url: `${worker.origin}/internal/line-receipt`,
          oidcToken: { serviceAccountEmail, audience: worker.origin },
        },
      },
    }, { timeout: 3000, retry: null })
  } catch (error) {
    // ALREADY_EXISTS means an earlier delivery durably queued this event.
    if (!(error instanceof Error && 'code' in error && error.code === 6)) throw error
  }
}
