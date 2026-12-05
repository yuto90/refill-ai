import { Hono } from 'hono'

export function createReceiptHandler(queue: string | undefined) {
  if (!queue) throw new Error('LINE_TASK_QUEUE is required on the receipt worker')
  const app = new Hono()
  // Only queue and task names are recorded. Message text and user IDs are never queued.
  app.post('/internal/line-receipt', async (c) => {
    const task = c.req.header('X-CloudTasks-TaskName')
    if (c.req.header('X-CloudTasks-QueueName') !== queue ||
        !task || !/^line-[0-9a-f]{64}$/.test(task)) return c.body(null, 400)
    console.log(JSON.stringify({ event: 'line_receipt_complete', queue, task }))
    return c.body(null, 204)
  })
  return app
}
