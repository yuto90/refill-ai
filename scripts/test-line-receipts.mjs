import assert from 'node:assert/strict'
import { createHash, createHmac } from 'node:crypto'
import test from 'node:test'
import { createWebhook } from '../dist/routes/webhook.js'
import { createReceiptHandler } from '../dist/routes/line-receipt.js'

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

test('route selects one tenant key before any event is queued', async t => {
  const seen = []
  const app = createWebhook(async (eventId, tenantId) => { seen.push({ eventId, tenantId }) })
  const keys = { LINE_CHANNEL_SECRET: 'legacy', LINE_TENANT_SECRET_SALON_A: 'key-a', LINE_TENANT_SECRET_SALON_B: 'key-b' }
  const original = { ...process.env }
  Object.assign(process.env, keys)
  t.after(() => {
    for (const name of Object.keys(keys)) {
      if (original[name] === undefined) delete process.env[name]
      else process.env[name] = original[name]
    }
  })
  const body = JSON.stringify({ events: [{ webhookEventId: 'same-event' }] })
  const send = async (path, key) => (await app.request('/webhook/line' + path, {
    method: 'POST', body, headers: { 'x-line-signature': createHmac('sha256', key).update(body).digest('base64') },
  })).status
  for (const [path, key] of [['/salon-a','key-b'], ['/salon-b','key-a'], ['/unknown','legacy'],
    ['/salon-a','legacy'], ['','key-a'], ['/SALON_A','key-a']]) {
    assert.equal(await send(path, key), 401)
  }
  assert.deepEqual(seen, [])
  for (const [path, key, tenantId] of [['/salon-a','key-a','salon-a'], ['/salon-b','key-b','salon-b'],
    ['','legacy','default'], ['/default','legacy','default']]) {
    assert.equal(await send(path, key), 200)
    assert.deepEqual(seen.at(-1), { eventId: 'same-event', tenantId })
  }
})

test('the internal receipt handler logs only validated receipt metadata', async t => {
  const queue = 'fixture-events'
  const task = 'line-' + 'a'.repeat(64)
  const app = createReceiptHandler(queue)
  const log = t.mock.method(console, 'log', () => {})
  const headers = { 'X-CloudTasks-QueueName': queue, 'X-CloudTasks-TaskName': task }
  const send = (receiptHeaders) => app.request('/internal/line-receipt', {
    method: 'POST',
    headers: receiptHeaders,
    body: JSON.stringify({ text: 'message fixture', userId: 'user fixture', replyToken: 'token fixture' }),
  })

  assert.equal((await send(headers)).status, 400, 'missing tenant ID')
  for (const tenantId of ['Salon-a', 'salon_a', 'a'.repeat(49), 'a'.repeat(50), '1salon']) {
    assert.equal((await send({ ...headers, 'X-Refill-Tenant': tenantId })).status, 400, tenantId)
  }
  const validHeaders = { ...headers, 'X-Refill-Tenant': 'salon-a' }
  assert.equal((await send({ ...validHeaders, 'X-CloudTasks-QueueName': queue + '-other' })).status, 400)
  assert.equal((await send({ ...validHeaders, 'X-CloudTasks-TaskName': task + 'a' })).status, 400)
  assert.equal(log.mock.callCount(), 0)

  const validTenants = ['salon-a', 'default', 'a'.repeat(48)]
  for (const tenantId of validTenants) {
    assert.equal((await send({ ...headers, 'X-Refill-Tenant': tenantId })).status, 204)
  }
  assert.deepEqual(log.mock.calls.map(call => call.arguments.map(value => JSON.parse(value))),
    validTenants.map(tenantId => [{ event: 'line_receipt_complete', queue, task, tenantId }]))

  assert.equal((await app.request('/internal/smoke', { method: 'POST' })).status, 404)
  assert.throws(() => createReceiptHandler(undefined))
})

test('enqueue uses the selected project, queue, worker and OIDC identity', async t => {
  const { CloudTasksClient } = await import('@google-cloud/tasks')
  const { enqueueLineReceipt } = await import('../dist/line-receipt.js')
  const send = t.mock.method(CloudTasksClient.prototype, 'createTask', async () => [{}])
  const keys = ['GOOGLE_CLOUD_PROJECT', 'TASKS_REGION', 'LINE_TASK_QUEUE', 'LINE_WORKER_URL', 'LINE_TASK_SERVICE_ACCOUNT']
  const original = Object.fromEntries(keys.map(key => [key, process.env[key]]))
  t.after(() => {
    for (const [key, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })
  for (const stage of ['staging', 'prod']) {
    const project = 'fixture-' + stage
    const queue = 'events-' + stage
    const url = 'https://worker-' + stage + '.run.app'
    const email = 'dispatcher@' + project + '.iam.gserviceaccount.com'
    Object.assign(process.env, { GOOGLE_CLOUD_PROJECT: project, TASKS_REGION: 'asia-northeast1',
      LINE_TASK_QUEUE: queue, LINE_WORKER_URL: url + '/', LINE_TASK_SERVICE_ACCOUNT: email })
    await enqueueLineReceipt('same-event', 'salon-a')
    const { parent, task } = send.mock.calls.at(-1).arguments[0]
    assert.equal(parent, 'projects/' + project + '/locations/asia-northeast1/queues/' + queue)
    assert.equal(task.httpRequest.headers['X-Refill-Tenant'], 'salon-a')
    await enqueueLineReceipt('same-event', 'salon-b')
    assert.notEqual(send.mock.calls.at(-1).arguments[0].task.name, task.name)
    await enqueueLineReceipt('same-event', 'default')
    assert.equal(send.mock.calls.at(-1).arguments[0].task.name,
      parent + '/tasks/line-' + createHash('sha256').update('same-event').digest('hex'))
    assert.equal(task.httpRequest.url, url + '/internal/line-receipt')
    assert.deepEqual(task.httpRequest.oidcToken, { serviceAccountEmail: email, audience: url })
  }
  delete process.env.LINE_TASK_QUEUE
  await assert.rejects(enqueueLineReceipt('no-queue', 'salon-a'))
  assert.equal(send.mock.callCount(), 6)
})
