import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'

export function createSmokeHandler(countTokens: () => Promise<number | undefined>) {
  const app = new Hono()
  // Cloud Run checks the OIDC token and invoker IAM before reaching this service.
  app.post('/internal/smoke', bodyLimit({ maxSize: 64 }), async (c) => {
    const task = c.req.header('X-CloudTasks-TaskName')
    if (!task || !/^smoke-[0-9a-f]{32}$/.test(task) ||
        c.req.header('X-CloudTasks-QueueName') !== 'refill-staging-smoke' ||
        await c.req.text() !== 'staging-smoke-v1') {
      return c.body(null, 400)
    }
    try {
      const tokens = await countTokens()
      if (typeof tokens !== 'number' || !Number.isSafeInteger(tokens) || tokens <= 0) throw new Error('Empty token count')
      console.log(JSON.stringify({ event: 'staging_smoke_complete', task, tokens }))
      return c.body(null, 204)
    } catch {
      console.error(JSON.stringify({ event: 'staging_smoke_failed', task }))
      return c.body(null, 503)
    }
  })
  // Only the task name is recorded. Message text and user IDs are never queued.
  app.post('/internal/line-receipt', async (c) => {
    const task = c.req.header('X-CloudTasks-TaskName')
    if (c.req.header('X-CloudTasks-QueueName') !== 'refill-staging-smoke' ||
        !task || !/^line-[0-9a-f]{64}$/.test(task)) return c.body(null, 400)
    console.log(JSON.stringify({ event: 'line_receipt_complete', task }))
    return c.body(null, 204)
  })
  return app
}
