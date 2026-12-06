import { createHmac, timingSafeEqual } from 'node:crypto'
import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'

export function createWebhook(enqueueReceipt: (id: string, tenantId: string) => Promise<void>) {
  const webhook = new Hono()

  webhook.post('/webhook/line/:tenantId?', bodyLimit({ maxSize: 2 * 1024 * 1024 }), async (c) => {
    const tenantId = c.req.param('tenantId') ?? 'default'
    if (!/^[a-z][a-z0-9-]{0,47}$/.test(tenantId)) return c.body(null, 401)

    // The original URL and the reserved default tenant represent just the original channel.
    const secret = tenantId === 'default'
      ? process.env.LINE_CHANNEL_SECRET
      : process.env['LINE_TENANT_SECRET_' + tenantId.toUpperCase().replaceAll('-', '_')]
    if (!secret) return c.body(null, tenantId === 'default' ? 503 : 401)

    const signature = c.req.header('x-line-signature')
    if (!signature || !/^[A-Za-z0-9+/]{43}=$/.test(signature)) return c.body(null, 401)

    // LINE signs the original bytes, including whitespace and Unicode text.
    const body = Buffer.from(await c.req.arrayBuffer())
    const expected = createHmac('sha256', secret).update(body).digest('base64')
    if (!timingSafeEqual(Buffer.from(expected), Buffer.from(signature))) return c.body(null, 401)

    let payload
    try {
      payload = JSON.parse(body.toString('utf8'))
    } catch {
      return c.body(null, 400)
    }
    const events: unknown = payload?.events
    if (!Array.isArray(events) || !events.every((e) => typeof e?.webhookEventId === 'string' && e.webhookEventId.length > 0)) {
      return c.body(null, 400)
    }

    try {
      for (const event of events) await enqueueReceipt(event.webhookEventId, tenantId)
    } catch {
      console.error('LINE receipt could not be queued')
      return c.body(null, 503)
    }
    return c.body(null, 200)
  })
  return webhook
}
