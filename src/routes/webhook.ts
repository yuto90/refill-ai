import { createHmac, timingSafeEqual } from 'node:crypto'
import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'

export const webhook = new Hono()

webhook.post('/webhook/line', bodyLimit({ maxSize: 2 * 1024 * 1024 }), async (c) => {
  const secret = process.env.LINE_CHANNEL_SECRET
  if (!secret) return c.body(null, 503)

  const signature = c.req.header('x-line-signature')
  if (!signature || !/^[A-Za-z0-9+/]{43}=$/.test(signature)) return c.body(null, 401)

  // LINE signs the original bytes, including whitespace and Unicode text.
  const body = Buffer.from(await c.req.arrayBuffer())
  const expected = createHmac('sha256', secret).update(body).digest('base64')
  if (!timingSafeEqual(Buffer.from(expected), Buffer.from(signature))) return c.body(null, 401)

  return c.body(null, 200)
})
