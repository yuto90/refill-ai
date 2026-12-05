import assert from 'node:assert/strict'
import test from 'node:test'
import { createSmokeHandler } from '../dist/routes/smoke.js'

const headers = {
  'X-CloudTasks-QueueName': 'refill-staging-smoke',
  'X-CloudTasks-TaskName': 'smoke-' + 'a'.repeat(32),
}
const request = (app, body = 'staging-smoke-v1', overrides = {}) =>
  app.request('/internal/smoke', { method: 'POST', headers: { ...headers, ...overrides }, body })

test('only a fixed task can reach the token counter', async () => {
  let calls = 0
  const app = createSmokeHandler(async () => { calls++; return 2 })
  for (const [body, overrides] of [
    ['arbitrary input', {}],
    ['staging-smoke-v1', { 'X-CloudTasks-TaskName': 'wrong' }],
    ['staging-smoke-v1', { 'X-CloudTasks-QueueName': 'wrong' }],
  ]) {
    assert.equal((await request(app, body, overrides)).status, 400)
  }
  assert.equal((await request(app, 'x'.repeat(65))).status, 413)
  assert.equal(calls, 0)
  assert.equal((await request(app)).status, 204)
  assert.equal(calls, 1)
})

test('failed or incomplete Vertex responses allow Cloud Tasks to retry', async () => {
  for (const counter of [async () => { throw new Error() }, async () => undefined, async () => 0]) {
    assert.equal((await request(createSmokeHandler(counter))).status, 503)
  }
})
