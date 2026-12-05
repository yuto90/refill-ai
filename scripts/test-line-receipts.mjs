import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import test from 'node:test'
import { createWebhook } from '../dist/routes/webhook.js'
import { createSmokeHandler } from '../dist/routes/smoke.js'

test('queue signed events; preserve redelivery when enqueue fails', async () => {
  const seen = []
  const app = createWebhook(async id => {
    if (id === 'unavailable') throw new Error('queue offline')
    seen.push(id)
  })
  process.env.LINE_CHANNEL_SECRET = 'test-only'
  const send = (events, key = 'test-only') => {
    const body = JSON.stringify({ events })
    return app.request('/webhook/line', {
      method: 'POST', body, headers: { 'x-line-signature': createHmac('sha256', key).update(body).digest('base64') },
    })
  }
  const events = [{ webhookEventId: 'one' }, { webhookEventId: 'two' }]
  assert.equal((await send(events, 'wrong')).status, 401)
  assert.equal((await send([])).status, 200)
  assert.equal((await send([events[0], {}])).status, 400)
  assert.deepEqual(seen, [])
  assert.equal((await send(events)).status, 200)
  assert.deepEqual(seen, ['one', 'two'])
  assert.equal((await send([{ webhookEventId: 'unavailable' }])).status, 503)
})

test('the internal receipt handler does not invoke Vertex', async () => {
  const app = createSmokeHandler(async () => assert.fail('unexpected Vertex request'))
  const headers = { 'X-CloudTasks-QueueName': 'refill-staging-smoke', 'X-CloudTasks-TaskName': 'line-' + 'a'.repeat(64) }
  assert.equal((await app.request('/internal/line-receipt', { method:'POST', headers })).status, 204)
  assert.equal((await app.request('/internal/line-receipt', { method:'POST' })).status, 400)
})
