import { createHmac, timingSafeEqual } from 'node:crypto'
import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'

import { type FirestoreAdapter } from '../data/firestore-adapter.js'
import { isWebhookEventId, type WebhookEventData } from '../data/types.js'

interface LineEvent {
  webhookEventId: string
  type?: unknown
  source?: { userId?: unknown }
  replyToken?: unknown
  message?: { type?: unknown; text?: unknown }
  postback?: { data?: unknown; params?: { date?: unknown; datetime?: unknown; time?: unknown } }
}

function eventData(event: LineEvent): WebhookEventData {
  const data: WebhookEventData = { eventType: typeof event.type === 'string' ? event.type : 'unknown' }
  if (typeof event.source?.userId === 'string') data.userId = event.source.userId
  if (typeof event.replyToken === 'string') data.replyToken = event.replyToken
  if (event.message?.type === 'text' && typeof event.message.text === 'string') data.text = event.message.text
  if (typeof event.postback?.data === 'string') data.postbackData = event.postback.data
  if (typeof event.postback?.params?.date === 'string') data.postbackDate = event.postback.params.date
  if (typeof event.postback?.params?.datetime === 'string') data.postbackDatetime = event.postback.params.datetime
  if (typeof event.postback?.params?.time === 'string') data.postbackTime = event.postback.params.time
  return data
}

export function createWebhook(
  enqueueReceipt: (id: string, tenantId: string) => Promise<void>,
  getStore: () => Pick<FirestoreAdapter, 'createWebhookEventOnce'>,
) {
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
    if (!Array.isArray(events) || !events.every((e) => isWebhookEventId(e?.webhookEventId))) {
      return c.body(null, 400)
    }

    try {
      for (const event of events as LineEvent[]) {
        await getStore().createWebhookEventOnce(tenantId, event.webhookEventId, eventData(event))
        // A previous delivery may have saved the event before enqueue failed.
        await enqueueReceipt(event.webhookEventId, tenantId)
      }
    } catch {
      console.error('LINE receipt could not be saved or queued')
      return c.body(null, 503)
    }
    return c.body(null, 200)
  })
  return webhook
}
