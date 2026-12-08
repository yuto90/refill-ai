import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import test from 'node:test';
import { createInMemoryFirestoreAdapter } from '../dist/data/firestore-adapter.js';
import { lineReceiptTaskId } from '../dist/line-receipt.js';
import { refillTaskId } from '../dist/refill-task.js';
import { createLineWorker } from '../dist/routes/line-worker.js';
import { createWebhook } from '../dist/routes/webhook.js';

const now = () => new Date('2026-01-01T15:01:00Z');
const startAt = new Date('2026-01-02T01:00:00Z');
const targetDate = '2026-01-02';
const tenantId = 'salon';
const queue = 'fixture';
const hash = (id) => createHash('sha256').update(id).digest('hex');

async function fixture(t) {
  const secret = 'fixture-booking-secret';
  const previous = process.env.LINE_TENANT_SECRET_SALON;
  process.env.LINE_TENANT_SECRET_SALON = secret;
  t.after(() => {
    if (previous === undefined) delete process.env.LINE_TENANT_SECRET_SALON;
    else process.env.LINE_TENANT_SECRET_SALON = previous;
  });
  const store = createInMemoryFirestoreAdapter(now);
  const replies = new Map();
  const pushed = [];
  const notifications = [];
  const receipts = new Set();
  const worker = createLineWorker(queue, {
    getStore: () => store, now,
    reply: async (tenant, token, messages) => {
      assert.equal(tenant, tenantId);
      if (messages[0].text?.includes('」の予約が確定しました')) {
        assert.ok(await store.getReservation(tenant, 'booking-' + hash(token)), 'commit before reply');
      }
      replies.set(token, messages);
    },
    push: async (...args) => { pushed.push(args); },
    enqueue: async (event) => { notifications.push(event); },
  });
  const webhook = createWebhook(async (id, tenant) => {
    assert.equal(tenant, tenantId);
    receipts.add(id);
  }, () => store);
  await store.createMenu(tenantId, 'cut', { name: 'カット', durationMinutes: 45 });

  const addSlot = (id, time = startAt, durationMinutes = 45) =>
    store.createSlot(tenantId, id, { startAt: time, durationMinutes });
  const deliver = (eventId) => worker.request('/internal/line-receipt', {
    method: 'POST', headers: {
      'X-CloudTasks-QueueName': queue, 'X-CloudTasks-TaskName': lineReceiptTaskId(eventId, tenantId),
      'X-Refill-Tenant': tenantId, 'X-Refill-Event-Id': eventId,
    },
  });
  const send = async (eventId, userId, data, date) => {
    const body = JSON.stringify({ events: [{
      webhookEventId: eventId, type: 'postback', replyToken: eventId, source: { userId },
      postback: { data, ...(date !== undefined && { params: { date } }) },
    }] });
    assert.equal((await webhook.request('/webhook/line/' + tenantId, {
      method: 'POST', body, headers: { 'x-line-signature': createHmac('sha256', secret).update(body).digest('base64') },
    })).status, 200);
    assert.ok(receipts.has(eventId));
    assert.equal(replies.has(eventId), false, 'webhook returned before replying');
    assert.equal((await deliver(eventId)).status, 204);
    return replies.get(eventId)[0];
  };
  const notify = ({ slotId, reservationId }) => worker.request('/internal/refill-notify', {
    method: 'POST', headers: {
      'X-CloudTasks-QueueName': queue, 'X-CloudTasks-TaskName': refillTaskId({ slotId, reservationId, tenantId }),
      'X-Refill-Tenant': tenantId, 'X-Refill-Slot-Id': slotId, 'X-Refill-Reservation-Id': reservationId,
    },
  });
  return { store, addSlot, send, deliver, notify, notifications, pushed };
}

function actions(message) {
  assert.equal(message.type, 'flex');
  assert.ok(Buffer.byteLength(JSON.stringify(message.contents)) < 30_000);
  const buttons = message.contents.body.contents.filter(({ type }) => type === 'button').map(({ action }) => action);
  for (const { label, data } of buttons) {
    assert.ok(label.length <= 20);
    assert.ok(Buffer.byteLength(data) <= 300);
  }
  return buttons;
}

test('normal booking runs through signed webhook and worker, respecting JST and existing bookings', async (t) => {
  const f = await fixture(t);
  await f.addSlot('first');
  await f.addSlot('short', startAt, 44);
  await f.addSlot('previous-day', new Date('2026-01-01T14:59:00Z'));
  await f.store.claimOpenSlot(tenantId, 'previous-day', 'old', 'first-user', 'cut');
  const [menu] = actions(await f.send('start', 'first-user', 'action=start_booking'));
  const [picker] = actions(await f.send('menu', 'first-user', menu.data));
  assert.deepEqual(picker, {
    label: '日付を選ぶ', type: 'datetimepicker', mode: 'date',
    data: 'action=select_date&menuId=cut', initial: targetDate, min: targetDate, max: '2026-02-01',
  });
  const options = actions(await f.send('day', 'first-user', picker.data, targetDate));
  assert.deepEqual(options.map(({ data }) => data), [
    'action=confirm_booking&slotId=first&menuId=cut',
    'action=join_waitlist&menuId=cut&targetDate=' + targetDate,
  ]);
  assert.match((await f.send('book', 'first-user', options[0].data)).text, /2026\/01\/02.*10:00.*カット.*確定/);
  assert.equal((await f.deliver('book')).status, 204);
  assert.match((await f.send('start-again', 'first-user', 'action=start_booking')).text, /すでに予約.*10:00.*変更・キャンセル/);
  assert.match((await f.send('direct-short', 'another', 'action=confirm_booking&slotId=short&menuId=cut')).text, /時間が足りません/);
});

test('concurrent confirmations enforce one slot per person and refresh the losing slot proposal', async (t) => {
  const f = await fixture(t);
  await f.addSlot('first');
  await f.addSlot('second');
  await f.addSlot('third');
  const confirm = (id, person, slot) => f.send(id, person, `action=confirm_booking&slotId=${slot}&menuId=cut`);
  const sameSlot = await Promise.all([confirm('a', 'one', 'first'), confirm('b', 'two', 'first')]);
  assert.equal(sameSlot.filter(({ text }) => text?.includes('予約が確定しました')).length, 1);
  const refreshed = sameSlot.find(({ type }) => type === 'flex');
  assert.match(refreshed.altText, /埋まって/);
  assert.deepEqual(actions(refreshed).filter(({ data }) => data.includes('confirm_booking')).map(({ data }) =>
    new URLSearchParams(data).get('slotId')), ['second', 'third']);
  const samePerson = await Promise.all([confirm('c', 'three', 'second'), confirm('d', 'three', 'third')]);
  assert.equal(samePerson.filter(({ text }) => text.includes('予約が確定しました')).length, 1);
  assert.equal(samePerson.filter(({ text }) => text.includes('すでに予約')).length, 1);
});

test('full-day waitlist deduplicates concurrent taps and becomes a Step 3-B2 notification recipient', async (t) => {
  const f = await fixture(t);
  await f.addSlot('booked');
  await f.store.claimOpenSlot(tenantId, 'booked', 'original', 'holder', 'cut');
  const full = await f.send('day', 'waiting', 'action=select_date&menuId=cut', targetDate);
  assert.match(full.altText, /満席/);
  const [wait, picker] = actions(full);
  assert.equal(picker.type, 'datetimepicker');
  const joined = await Promise.all([f.send('join1', 'waiting', wait.data), f.send('join2', 'waiting', wait.data)]);
  assert.equal(joined.filter(({ text }) => /LINEでお知らせ/.test(text)).length, 1);
  assert.equal(joined.filter(({ text }) => /すでに登録/.test(text)).length, 1);
  assert.match((await f.send('cancel', 'holder', 'action=confirm_cancel&reservationId=original')).text, /キャンセルしました/);
  assert.equal(f.notifications.length, 1);
  assert.equal((await f.notify(f.notifications[0])).status, 204);
  assert.deepEqual(f.pushed.map(([tenant, user]) => [tenant, user]), [[tenantId, 'waiting']]);
  const [claim] = actions(f.pushed[0][2][0]);
  assert.match((await f.send('refill', 'waiting', claim.data)).text, /予約が確定しました/);
});

test('rejects invalid dates, inactive or cross-tenant menus and invalid IDs, and caps Flex entries', async (t) => {
  const f = await fixture(t);
  await f.store.createMenu(tenantId, 'inactive', { name: '休止', durationMinutes: 45, active: false });
  await f.store.createMenu('other', 'foreign', { name: 'Other', durationMinutes: 45 });
  for (const [i, date] of ['2026-01-01', '2026-02-30', '2026-02-02', 20260102].entries()) {
    assert.match((await f.send('date' + i, 'u', 'action=select_date&menuId=cut', date)).text, /受付期間内/);
  }
  for (const [i, data] of [
    'action=select_menu&menuId=%2F', 'action=select_menu&menuId=foreign', 'action=select_menu&menuId=inactive',
    'action=confirm_booking&slotId=%2F&menuId=cut', 'action=confirm_booking&slotId=missing&menuId=cut',
  ].entries()) assert.match((await f.send('bad' + i, 'u', data)).text, /受付できません/);
  await f.store.createMenu(tenantId, '0' + '猫'.repeat(50), { name: 'Oversize data', durationMinutes: 45 });
  await f.addSlot('0' + '猫'.repeat(50));
  for (let i = 0; i < 12; i++) {
    await f.store.createMenu(tenantId, 'menu-' + i, { name: '髪'.repeat(19) + '😀カット', durationMinutes: 45 });
    await f.addSlot('slot-' + i);
  }
  assert.equal(actions(await f.send('menus', 'u', 'action=start_booking')).length, 10);
  const slots = actions(await f.send('slots', 'u', 'action=select_date&menuId=cut', targetDate));
  assert.equal(slots.filter(({ data }) => data.startsWith('action=confirm_booking')).length, 10);
  assert.match(slots.at(-1).data, /^action=join_waitlist/);
});
