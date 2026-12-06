import { getRuntimeFirestoreAdapter } from './data/firestore-adapter.js'
import { serve } from '@hono/node-server'
import { Hono } from 'hono'
import { enqueueLineReceipt } from './line-receipt.js'
import { createWebhook } from './routes/webhook.js'

const app = new Hono()

app.route('/', createWebhook(enqueueLineReceipt, getRuntimeFirestoreAdapter))
app.get('/health', (c) => {
  c.header('Cache-Control', 'no-store')
  c.header('X-Content-Type-Options', 'nosniff')
  if (process.env.APP_ENV === 'staging' && process.env.K_REVISION) {
    c.header('X-Cloud-Run-Revision', process.env.K_REVISION)
  }
  return c.json({ status: 'ok' })
})

serve({
  fetch: app.fetch,
  hostname: '0.0.0.0',
  port: Number(process.env.PORT ?? 8080),
})
