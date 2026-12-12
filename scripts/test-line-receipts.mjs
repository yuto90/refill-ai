import assert from 'node:assert/strict'
import { createHash, createHmac } from 'node:crypto'
import test from 'node:test'
import { createInMemoryFirestoreAdapter } from '../dist/data/firestore-adapter.js'
import { lineReceiptTaskId } from '../dist/line-receipt.js'
import { createWebhook } from '../dist/routes/webhook.js'
import { createReceiptHandler } from '../dist/routes/line-receipt.js'

test('queue signed events; preserve redelivery when enqueue fails', async () => {
  const seen = []
  const store = createInMemoryFirestoreAdapter()
  let lookupCount = 0
  let queueOffline = true
  const app = createWebhook(async (id, tenantId) => {
    assert.ok(await store.getWebhookEvent(tenantId, id), 'persist before enqueue')
    if (queueOffline && id === 'unavailable') throw new Error('queue offline')
    seen.push(id)
  }, () => {
    lookupCount++
    return store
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
  assert.equal(lookupCount, 0)
  assert.equal((await send(events)).status, 200)
  assert.deepEqual(seen, ['one', 'two'])
  const retry = {
    webhookEventId: 'unavailable', type: 'message', source: { userId: 'fixture-user' },
    replyToken: 'fixture-token', message: { type: 'text', text: 'fixture-text', id: 'ignored' },
    postback: { data: 'fixture-postback' }, ignored: 'fixture-extra',
  }
  assert.equal((await send([retry])).status, 503)
  const stored = await store.getWebhookEvent('default', retry.webhookEventId)
  assert.deepEqual(stored, {
    status: 'queued', eventType: 'message', userId: 'fixture-user',
    replyToken: 'fixture-token', text: 'fixture-text', postbackData: 'fixture-postback',
    createdAt: stored.createdAt, expiresAt: new Date(stored.createdAt.getTime() + 86_400_000),
  })
  queueOffline = false
  assert.equal((await send([{ ...retry, replyToken: 'fixture-redelivery-token' }])).status, 200)
  assert.deepEqual(seen, ['one', 'two', 'unavailable'])
  assert.deepEqual(await store.getWebhookEvent('default', retry.webhookEventId), stored)
})

test('stores only string postback date, datetime and time params alongside postback data', async (t) => {
  const secret = 'calendar-test-only'
  const previous = process.env.LINE_CHANNEL_SECRET
  process.env.LINE_CHANNEL_SECRET = secret
  t.after(() => {
    if (previous === undefined) delete process.env.LINE_CHANNEL_SECRET
    else process.env.LINE_CHANNEL_SECRET = previous
  })
  const store = createInMemoryFirestoreAdapter()
  const app = createWebhook(async () => {}, () => store)
  const body = JSON.stringify({ events: [
    { webhookEventId: 'calendar', type: 'postback', postback: {
      data: 'action=select_date&menuId=cut',
      params: { date: '2026-01-02', datetime: '2026-01-02T08:00', time: '08:00', extra: 'ignored' },
    } },
    { webhookEventId: 'numeric', type: 'postback', postback: {
      params: { date: 20260102, datetime: 202601020800, time: 800 },
    } },
    { webhookEventId: 'datetime-only', type: 'postback', postback: {
      data: 'action=staff_pick_datetime',
      params: { datetime: '2026-02-10T14:30' },
    } },
  ] })
  const signature = createHmac('sha256', secret).update(body).digest('base64')
  assert.equal((await app.request('/webhook/line', {
    method: 'POST', body, headers: { 'x-line-signature': signature },
  })).status, 200)
  const event = await store.getWebhookEvent('default', 'calendar')
  assert.equal(event.postbackData, 'action=select_date&menuId=cut')
  assert.equal(event.postbackDate, '2026-01-02')
  assert.equal(event.postbackDatetime, '2026-01-02T08:00')
  assert.equal(event.postbackTime, '08:00')
  assert.equal(event.time, undefined)
  assert.equal(event.extra, undefined)
  const numeric = await store.getWebhookEvent('default', 'numeric')
  assert.equal(numeric.postbackDate, undefined)
  assert.equal(numeric.postbackDatetime, undefined)
  assert.equal(numeric.postbackTime, undefined)
  const datetimeOnly = await store.getWebhookEvent('default', 'datetime-only')
  assert.equal(datetimeOnly.postbackDatetime, '2026-02-10T14:30')
  assert.equal(datetimeOnly.postbackDate, undefined)
  assert.equal(datetimeOnly.postbackTime, undefined)
})

test('a Firestore write failure returns 503 before enqueue', async t => {
  const key = 'fixture-write-failure'
  const original = process.env.LINE_CHANNEL_SECRET
  process.env.LINE_CHANNEL_SECRET = key
  t.after(() => {
    if (original === undefined) delete process.env.LINE_CHANNEL_SECRET
    else process.env.LINE_CHANNEL_SECRET = original
  })
  t.mock.method(console, 'error', () => {})
  const store = { async createWebhookEventOnce() { throw new Error('store offline') } }
  const enqueue = t.mock.fn(async () => {})
  const app = createWebhook(enqueue, () => store)
  const body = JSON.stringify({ events: [{ webhookEventId: 'fixture-event' }] })
  const signature = createHmac('sha256', key).update(body).digest('base64')
  const response = await app.request('/webhook/line', {
    method: 'POST', body, headers: { 'x-line-signature': signature },
  })
  assert.equal(response.status, 503)
  assert.equal(enqueue.mock.callCount(), 0)
})

test('route selects one tenant key before any event is queued', async t => {
  const seen = []
  const store = createInMemoryFirestoreAdapter()
  const app = createWebhook(async (eventId, tenantId) => { seen.push({ eventId, tenantId }) }, () => store)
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
  const eventId = 'fixture-event'
  const tenantId = 'salon-a'
  const task = lineReceiptTaskId(eventId, tenantId)
  const store = createInMemoryFirestoreAdapter()
  const processed = []
  let handlerOffline = true
  const app = createReceiptHandler(queue, () => store, async (event, ids) => {
    if (handlerOffline) throw new Error('processor offline')
    processed.push({ event, ids })
  })
  const log = t.mock.method(console, 'log', () => {})
  const headers = {
    'X-CloudTasks-QueueName': queue, 'X-CloudTasks-TaskName': task, 'X-Refill-Event-Id': eventId,
  }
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

  const { 'X-Refill-Event-Id': omitted, ...missingEvent } = validHeaders
  assert.equal((await send(missingEvent)).status, 400)
  for (const id of ['a/b', 'another-valid-event']) {
    assert.equal((await send({ ...validHeaders, 'X-Refill-Event-Id': id })).status, 400)
  }
  assert.equal((await send(validHeaders)).status, 404)
  await store.createWebhookEventOnce(tenantId, eventId, {
    eventType: 'message', text: 'fixture-text', replyToken: 'fixture-token', userId: 'fixture-user',
  })
  const queued = await store.getWebhookEvent(tenantId, eventId)
  assert.equal((await send(validHeaders)).status, 503)
  assert.deepEqual(await store.getWebhookEvent(tenantId, eventId), queued)
  handlerOffline = false
  assert.equal((await send(validHeaders)).status, 204)
  assert.equal((await send(validHeaders)).status, 204)
  assert.deepEqual(processed, [{ event: queued, ids: { tenantId, eventId } }])
  const completed = await store.getWebhookEvent(tenantId, eventId)
  assert.equal(completed.status, 'processed')
  assert.equal(Object.hasOwn(completed, 'replyToken'), false)
  assert.equal(Object.hasOwn(completed, 'text'), false)
  assert.deepEqual(log.mock.calls.map(call => call.arguments.map(value => JSON.parse(value))),
    [[{ event: 'line_receipt_complete', queue, task, tenantId }]])

  assert.equal((await app.request('/internal/smoke', { method: 'POST' })).status, 404)
  assert.throws(() => createReceiptHandler(undefined, () => store))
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
    assert.deepEqual(task.httpRequest.headers, {
      'X-Refill-Tenant': 'salon-a', 'X-Refill-Event-Id': 'same-event',
    })
    assert.equal(Object.hasOwn(task.httpRequest, 'body'), false)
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
