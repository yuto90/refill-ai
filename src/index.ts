import { serve } from '@hono/node-server'
import { Hono } from 'hono'
import { webhook } from './routes/webhook.js'

const app = new Hono()

app.route('/', webhook)
app.get('/health', (c) => c.json({ status: 'ok' }))

serve({
  fetch: app.fetch,
  hostname: '0.0.0.0',
  port: Number(process.env.PORT ?? 8080),
})
