import assert from 'node:assert/strict';
import test from 'node:test';
import { CloudTasksClient } from '@google-cloud/tasks';
import { createInMemoryFirestoreAdapter } from '../dist/data/firestore-adapter.js';
import { enqueueRefillNotify, refillTaskId } from '../dist/refill-task.js';
import { createRefillNotifyHandler } from '../dist/routes/refill-notify.js';
import { createCancelPrevention } from '../dist/services/cancel-prevention.js';
import { createLineMessagingClient } from '../dist/services/line-messaging.js';
import { createWaitlistRefill } from '../dist/services/waitlist-refill.js';

const now = () => new Date('2026-01-01T14:30:00Z');
const tenantId = 'salon-a';
const slotId = 'first-slot';
const menuId = 'cut';
const queue = 'fixture';
const initial = { tenantId, slotId, reservationId: 'old' };
const headers = {
  'X-CloudTasks-QueueName': queue,
  'X-CloudTasks-TaskName': refillTaskId(initial),
  'X-Refill-Tenant': tenantId,
  'X-Refill-Slot-Id': slotId,
  'X-Refill-Reservation-Id': initial.reservationId,
};

async function fixture(leadMs = 3_600_000) {
  const store = createInMemoryFirestoreAdapter(now);
  const getStore = () => store;
  await store.createSlot(tenantId, slotId, {
    startAt: new Date(+now() + leadMs), durationMinutes: 45,
  });
  await store.createMenu(tenantId, menuId, { name: 'カット', durationMinutes: 45 });
  await store.createMenu(tenantId, 'long', { name: 'カラー', durationMinutes: 60 });
  const register = (userId, sequence, menu = menuId, tenant = tenantId) => store.createWaitlist(tenant, userId, {
    targetDate: '2026-01-02', userId, menuId: menu, createdAt: new Date(+now() + sequence),
  });
  await store.claimOpenSlot(tenantId, slotId, initial.reservationId, 'cancelled-user', menuId);
  const cancel = (reservationId, userId) => store.cancelReservation(tenantId, { reservationId, userId });
  await cancel(initial.reservationId, 'cancelled-user');
  const replies = new Map();
  const service = createCancelPrevention({
    getSchedule: getStore,
    replyMessage: async (tenant, token, messages) => {
      assert.equal(tenant, tenantId);
      replies.set(token, messages[0].text);
    },
  });
  const claim = (userId, menu = menuId) => service.handleEvent({
    eventType: 'postback', userId, replyToken: userId,
    postbackData: new URLSearchParams({ action: 'claim_slot', slotId, menuId: menu }).toString(),
  }, { tenantId, eventId: userId }).then(() => replies.get(userId));

  return { store, getStore, register, cancel, claim };
}

test('selects top three users in order, records partial failure and deduplicates concurrent and repeated deliveries', async () => {
  const f = await fixture();
  await f.register('cancelled-user', -2);
  await f.register('duration-mismatch', -1, 'long');
  await f.register('cross-tenant', -3, menuId, 'salon-b');
  for (const i of [5, 2, 4, 1, 3]) await f.register('u' + i, i);
  await f.store.createWaitlist(tenantId, 'duplicate', { slotId, menuId, userId: 'u1', createdAt: now() });

  const pushed = [];
  const notify = createWaitlistRefill({
    getStore: f.getStore, now,
    push: async (...args) => {
      pushed.push(args);
      if (args[1] === 'u2') throw new Error('blocked');
    },
  });
  const app = createRefillNotifyHandler(queue, notify);
  const deliver = () => app.request('/internal/refill-notify', { method: 'POST', headers });
  const simultaneous = await Promise.all([deliver(), deliver()]);
  assert.deepEqual(simultaneous.map((response) => response.status).sort(), [204, 503]);
  assert.equal((await deliver()).status, 204);
  assert.deepEqual(pushed.map(([tenant, user]) => [tenant, user]), [
    [tenantId, 'u1'], [tenantId, 'u2'], [tenantId, 'u3'],
  ]);
  const [, , [message], retryKey] = pushed[0];
  assert.equal(message.type, 'flex');
  assert.match(JSON.stringify(message), /カット.*この枠を予約する.*action=claim_slot&slotId=first-slot&menuId=cut/);
  assert.match(retryKey, /^[a-f0-9-]{36}$/);
  const dispatch = await f.store.getRefillDispatch(tenantId, refillTaskId(initial));
  assert.deepEqual(dispatch.notifiedUserIds, ['u1', 'u3']);
  assert.deepEqual(dispatch.failedUserIds, ['u2']);
  assert.deepEqual(dispatch.dispatchedAt, now());
  assert.equal(await f.store.getRefillDispatch('salon-b', refillTaskId(initial)), undefined);
  assert.equal((await f.store.getWaitlist(tenantId, 'u1')).status, 'waiting');

  await f.store.claimOpenSlot(tenantId, slotId, 'another', 'u1', menuId);
  await f.cancel('another', 'u1');
  await notify({ ...initial, reservationId: 'another' });
  assert.deepEqual(pushed.slice(3).map(([, user]) => user), ['cancelled-user', 'u2', 'u3']);
  assert.notEqual(pushed[1][3], pushed[4][3]);
  assert.equal((await f.store.getWaitlist(tenantId, 'u2')).status, 'waiting');
});

test('refuses both notify and claim one millisecond below 60 minutes', async () => {
  const f = await fixture(3_600_000 - 1);
  await f.register('user', 1);
  const notify = createWaitlistRefill({ getStore: f.getStore, now, push: () => assert.fail('unexpected push') });
  await notify(initial);
  assert.equal(await f.store.getRefillDispatch(tenantId, refillTaskId(initial)), undefined);
  assert.match(await f.claim('user'), /受付は終了/);
  assert.equal((await f.store.getSlot(tenantId, slotId)).status, 'open');
  assert.equal((await f.store.getWaitlist(tenantId, 'user')).status, 'waiting');
});

test('confirms one claimant at exactly 60 minutes and converts only matching registrations', async () => {
  const f = await fixture();
  for (const user of ['first', 'second']) await f.register(user, 0);
  await f.register('first', 0, menuId, 'salon-b');
  await f.store.createWaitlist(tenantId, 'other-date', { userId: 'first', menuId, targetDate: '2026-01-03' });
  await f.store.createWaitlist(tenantId, 'other-menu', { userId: 'first', menuId: 'long', slotId });
  assert.match(await f.claim('first', 'long'), /受付は終了/);
  const results = await Promise.all([f.claim('first'), f.claim('second')]);
  assert.match(results[0], /2026.*予約が確定/);
  assert.equal(results[1], '申し訳ありません、この空き枠は先着で埋まってしまいました。また空きが出た際にご案内します。');
  assert.match(await f.claim('first'), /予約が確定/);
  const reservation = await f.store.findActiveReservationByUser(tenantId, 'first');
  assert.deepEqual([reservation.status, reservation.slotId, reservation.menuId], ['confirmed', slotId, menuId]);
  assert.equal((await f.store.getWaitlist(tenantId, 'first')).status, 'converted');
  for (const id of ['second', 'other-date', 'other-menu']) {
    assert.equal((await f.store.getWaitlist(tenantId, id)).status, 'waiting');
  }
  assert.equal((await f.store.getWaitlist('salon-b', 'first')).status, 'waiting');
  const notify = createWaitlistRefill({ getStore: f.getStore, now, push: () => assert.fail('reserved slot') });
  await notify(initial);
});

test('internal route verifies every task header and dispatches only the matching identity', async () => {
  const processed = [];
  const app = createRefillNotifyHandler(queue, async (input) => { processed.push(input); });
  const request = (headers) => app.request('/internal/refill-notify', { method: 'POST', headers });
  for (const header of Object.keys(headers)) {
    const incomplete = { ...headers };
    delete incomplete[header];
    assert.equal((await request(incomplete)).status, 400);
    assert.equal((await request({ ...headers, [header]: '%' })).status, 400);
  }
  assert.deepEqual(processed, []);
  assert.equal((await request(headers)).status, 204);
  assert.deepEqual(processed, [initial]);
});

test('enqueues OIDC tasks with deterministic scoped IDs and accepts only code 6 as a duplicate', async (t) => {
  const env = {
    GOOGLE_CLOUD_PROJECT: 'fixture-project', TASKS_REGION: 'asia-northeast1', LINE_TASK_QUEUE: queue,
    LINE_WORKER_URL: 'https://fixture.run.app/', LINE_TASK_SERVICE_ACCOUNT: 'dispatch@fixture.invalid',
  };
  for (const [key, value] of Object.entries(env)) {
    const original = process.env[key];
    process.env[key] = value;
    t.after(() => {
      if (original === undefined) delete process.env[key];
      else process.env[key] = original;
    });
  }
  const send = t.mock.method(CloudTasksClient.prototype, 'createTask', async () => [{}]);
  await enqueueRefillNotify(initial);
  const { parent, task } = send.mock.calls[0].arguments[0];
  assert.equal(parent, 'projects/fixture-project/locations/asia-northeast1/queues/fixture');
  assert.equal(task.name, parent + '/tasks/' + refillTaskId(initial));
  assert.deepEqual(task.httpRequest, {
    httpMethod: 'POST', url: 'https://fixture.run.app/internal/refill-notify',
    headers: { 'X-Refill-Tenant': tenantId, 'X-Refill-Slot-Id': slotId, 'X-Refill-Reservation-Id': 'old' },
    oidcToken: { audience: 'https://fixture.run.app', serviceAccountEmail: 'dispatch@fixture.invalid' },
  });
  for (const different of [{ tenantId: 'salon-b' }, { slotId: 'second-slot' }, { reservationId: 'another' }]) {
    assert.notEqual(refillTaskId(initial), refillTaskId({ ...initial, ...different }));
  }
  send.mock.mockImplementation(async () => { throw Object.assign(new Error(), { code: 6 }); });
  await enqueueRefillNotify(initial);
  send.mock.mockImplementation(async () => { throw Object.assign(new Error(), { code: 7 }); });
  await assert.rejects(enqueueRefillNotify(initial), { code: 7 });
});

test('recovers failed enqueue after the cancellation transaction committed', async () => {
  const f = await fixture();
  await f.store.claimOpenSlot(tenantId, slotId, 'next', 'customer', menuId);
  const enqueue = test.mock.fn(async () => {});
  enqueue.mock.mockImplementationOnce(async () => { throw new Error('unavailable'); });
  const { handleEvent } = createCancelPrevention({
    getSchedule: f.getStore, replyMessage: async () => {}, onReservationCancelled: enqueue,
    retryCancelledEnqueue: true,
  });
  const event = {
    eventType: 'postback', userId: 'customer', replyToken: 'fixture',
    postbackData: 'action=confirm_cancel&reservationId=next',
  };
  await assert.rejects(handleEvent(event, { tenantId }), /unavailable/);
  await handleEvent(event, { tenantId });
  assert.deepEqual(enqueue.mock.calls.map(({ arguments: args }) => args[0]), [
    { tenantId, slotId, reservationId: 'next', userId: 'customer' },
    { tenantId, slotId, reservationId: 'next', userId: 'customer' },
  ]);
});

test('recognizes prior acceptance of a LINE retry key via the Messaging API', async () => {
  const key = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  const client = createLineMessagingClient({
    env: { LINE_TENANT_ACCESS_TOKEN_SALON_A: 'fixture' },
    fetch: async (_, { headers }) => {
      assert.equal(headers['X-Line-Retry-Key'], key);
      return new Response(null, { status: 409, headers: { 'X-Line-Accepted-Request-Id': 'fixture' } });
    },
  });
  await client.pushMessage(tenantId, 'user', [{ type: 'text', text: 'fixture' }], key);
});
