import { Hono } from 'hono'

export function createReceiptHandler(queue: string | undefined) {
  if (!queue) throw new Error('LINE_TASK_QUEUE is required on the receipt worker')
  const app = new Hono()
  app.post('/internal/line-receipt', async (c) => {
    const task = c.req.header('X-CloudTasks-TaskName')
    const tenantId = c.req.header('X-Refill-Tenant')
    if (c.req.header('X-CloudTasks-QueueName') !== queue ||
        !task || !/^line-[0-9a-f]{64}$/.test(task) ||
        !tenantId || !/^[a-z][a-z0-9-]{0,47}$/.test(tenantId)) return c.body(null, 400)
    console.log(JSON.stringify({ event: 'line_receipt_complete', queue, task, tenantId }))
    return c.body(null, 204)
  })
  return app
}
