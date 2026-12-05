import { CloudTasksClient } from '@google-cloud/tasks'
import { createHash } from 'node:crypto'

const tasks = new CloudTasksClient()

export async function enqueueLineReceipt(eventId: string) {
  const { GOOGLE_CLOUD_PROJECT: project, TASKS_REGION: region, LINE_WORKER_URL: url } = process.env
  if (!project || !region || !url) throw new Error('LINE queue is not configured')

  // The same event may be delivered in a different batch on redelivery.
  const id = 'line-' + createHash('sha256').update(eventId).digest('hex')
  const parent = tasks.queuePath(project, region, 'refill-staging-smoke')
  try {
    await tasks.createTask({
      parent,
      task: {
        name: `${parent}/tasks/${id}`,
        httpRequest: {
          httpMethod: 'POST',
          url: `${url}/internal/line-receipt`,
          oidcToken: { serviceAccountEmail: `refill-smoke-dispatch@${project}.iam.gserviceaccount.com`, audience: url },
        },
      },
    }, { timeout: 3000, retry: null })
  } catch (error) {
    // ALREADY_EXISTS means an earlier delivery durably queued this event.
    if (!(error instanceof Error && 'code' in error && error.code === 6)) throw error
  }
}
