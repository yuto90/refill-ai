import { Hono } from 'hono'
import { type FirestoreAdapter } from '../data/firestore-adapter.js'
import { isWebhookEventId, type WebhookEvent } from '../data/types.js'
import { lineReceiptTaskId } from '../line-receipt.js'

type ProcessEvent = (event: WebhookEvent, ids: { tenantId: string; eventId: string }) => Promise<void>

export function createReceiptHandler(
  queue: string | undefined,
  getStore: () => Pick<FirestoreAdapter, 'getWebhookEvent' | 'completeWebhookEvent'>,
  processEvent: ProcessEvent = async () => {},
) {
  if (!queue) throw new Error('LINE_TASK_QUEUE is required on the receipt worker')
  const app = new Hono()
  app.post('/internal/line-receipt', async (c) => {
    const task = c.req.header('X-CloudTasks-TaskName')
    const tenantId = c.req.header('X-Refill-Tenant')
    const eventId = c.req.header('X-Refill-Event-Id')
    if (c.req.header('X-CloudTasks-QueueName') !== queue ||
        !tenantId || !/^[a-z][a-z0-9-]{0,47}$/.test(tenantId) ||
        !isWebhookEventId(eventId) || task !== lineReceiptTaskId(eventId, tenantId)) {
      return c.body(null, 400)
    }

    try {
      const store = getStore()
      const event = await store.getWebhookEvent(tenantId, eventId)
      if (!event) return c.body(null, 404)
      if (event.status === 'processed') return c.body(null, 204)
      await processEvent(event, { tenantId, eventId })
      await store.completeWebhookEvent(tenantId, eventId)
      console.log(JSON.stringify({ event: 'line_receipt_complete', queue, task, tenantId }))
      return c.body(null, 204)
    } catch {
      console.error('LINE receipt could not be processed')
      return c.body(null, 503)
    }
  })
  return app
}
