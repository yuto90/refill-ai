import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import test from 'node:test';
import { createInMemoryFirestoreAdapter } from '../dist/data/firestore-adapter.js';
import { DEFAULT_MENU_ID, DEFAULT_MENU_NAME } from '../dist/data/types.js';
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

async function fixture(t, { withDefaultMenu = true, tenant = tenantId } = {}) {
  const secret = 'fixture-booking-secret';
  const envKey = 'LINE_TENANT_SECRET_' + tenant.toUpperCase().replaceAll('-', '_');
  const previous = process.env[envKey];
  process.env[envKey] = secret;
  t.after(() => {
    if (previous === undefined) delete process.env[envKey];
    else process.env[envKey] = previous;
  });
  const store = createInMemoryFirestoreAdapter(now);
  const replies = new Map();
  const pushed = [];
  const notifications = [];
  const receipts = new Set();
  const worker = createLineWorker(queue, {
    getStore: () => store, now,
    reply: async (replyTenant, token, messages) => {
      assert.equal(replyTenant, tenant);
      if (messages[0].text?.includes('」の予約が確定しました')) {
        assert.ok(await store.getReservation(replyTenant, 'booking-' + hash(token)), 'commit before reply');
      }
      replies.set(token, messages);
    },
    push: async (...args) => { pushed.push(args); },
    enqueue: async (event) => { notifications.push(event); },
  });
  const webhook = createWebhook(async (id, webhookTenant) => {
    assert.equal(webhookTenant, tenant);
    receipts.add(id);
  }, () => store);
  if (withDefaultMenu) {
    await store.createMenu(tenant, 'cut', { name: 'カット', durationMinutes: 45 });
  }

  const addSlot = (id, time = startAt, durationMinutes = 45) =>
    store.createSlot(tenant, id, { startAt: time, ...(durationMinutes !== undefined && { durationMinutes }) });
  const deliver = (eventId) => worker.request('/internal/line-receipt', {
    method: 'POST', headers: {
      'X-CloudTasks-QueueName': queue, 'X-CloudTasks-TaskName': lineReceiptTaskId(eventId, tenant),
      'X-Refill-Tenant': tenant, 'X-Refill-Event-Id': eventId,
    },
  });
  const send = async (eventId, userId, data, date) => {
    const body = JSON.stringify({ events: [{
      webhookEventId: eventId, type: 'postback', replyToken: eventId, source: { userId },
      postback: { data, ...(date !== undefined && { params: { date } }) },
    }] });
    assert.equal((await webhook.request('/webhook/line/' + tenant, {
      method: 'POST', body, headers: { 'x-line-signature': createHmac('sha256', secret).update(body).digest('base64') },
    })).status, 200);
    assert.ok(receipts.has(eventId));
    assert.equal(replies.has(eventId), false, 'webhook returned before replying');
    assert.equal((await deliver(eventId)).status, 204);
    return replies.get(eventId)[0];
  };
  const notify = ({ slotId, reservationId }) => worker.request('/internal/refill-notify', {
    method: 'POST', headers: {
      'X-CloudTasks-QueueName': queue, 'X-CloudTasks-TaskName': refillTaskId({ slotId, reservationId, tenantId: tenant }),
      'X-Refill-Tenant': tenant, 'X-Refill-Slot-Id': slotId, 'X-Refill-Reservation-Id': reservationId,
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

test('supports default 30m booking, full-day waitlist, cancel-refill cycle and migration when 0 menus exist', async (t) => {
  const f = await fixture(t, { withDefaultMenu: false });
  await f.addSlot('undef', startAt, undefined);
  await f.addSlot('short-29', startAt, 29);
  await f.addSlot('blocked', startAt, undefined);
  await f.store.setSlotBlocked(tenantId, 'blocked', true);

  // start_booking skips menu list and returns a datetimepicker for _default_30m with 通常予約（30分）.
  const startMsg = await f.send('d-start', 'holder', 'action=start_booking');
  assert.ok(startMsg.altText.includes(DEFAULT_MENU_NAME));
  const [picker] = actions(startMsg);
  assert.deepEqual(picker, {
    label: '日付を選ぶ', type: 'datetimepicker', mode: 'date',
    data: `action=select_date&menuId=${DEFAULT_MENU_ID}`,
    initial: targetDate, min: targetDate, max: '2026-02-01',
  });

  // select_date offers undefined-duration slot, excludes 29m and blocked slots, and mentions 通常予約（30分）.
  const dayMsg = await f.send('d-day', 'holder', picker.data, targetDate);
  assert.ok(dayMsg.altText.includes(DEFAULT_MENU_NAME));
  const dayActions = actions(dayMsg);
  assert.deepEqual(dayActions.map(({ data }) => data), [
    `action=confirm_booking&slotId=undef&menuId=${DEFAULT_MENU_ID}`,
    `action=join_waitlist&menuId=${DEFAULT_MENU_ID}&targetDate=${targetDate}`,
  ]);

  // confirm_booking confirms 通常予約（30分） on the undefined-duration slot and enforces 1-per-person.
  const confirmed = await f.send('d-book', 'holder', dayActions[0].data);
  assert.match(confirmed.text, /2026\/01\/02.*10:00.*「通常予約（30分）」の予約が確定しました。/);
  assert.match((await f.send('d-start-again', 'holder', 'action=start_booking')).text, /すでに予約.*変更・キャンセル/);

  // Another user sees full day with 通常予約（30分） and joins waitlist with 通常予約（30分） confirmation.
  const fullMsg = await f.send('d-full', 'waiter', picker.data, targetDate);
  assert.ok(fullMsg.altText.includes(DEFAULT_MENU_NAME));
  assert.match(fullMsg.altText, /満席/);
  const [waitAction, retryPicker] = actions(fullMsg);
  assert.equal(retryPicker.type, 'datetimepicker');
  const joined = await f.send('d-wait', 'waiter', waitAction.data);
  assert.ok(joined.text.includes(DEFAULT_MENU_NAME));
  assert.match(joined.text, /LINEでお知らせ/);

  // Formal menu added later: new _default_30m operations are rejected, while existing waitlist still refills & claims!
  await f.store.createMenu(tenantId, 'cut', { name: 'カット', durationMinutes: 30 });
  const [menuButton] = actions(await f.send('formal-start', 'newcomer', 'action=start_booking'));
  assert.equal(menuButton.data, 'action=select_menu&menuId=cut');
  for (const [i, [data, date]] of [
    [`action=select_menu&menuId=${DEFAULT_MENU_ID}`, undefined],
    [`action=select_date&menuId=${DEFAULT_MENU_ID}`, targetDate],
    [`action=confirm_booking&slotId=undef&menuId=${DEFAULT_MENU_ID}`, undefined],
    [`action=join_waitlist&menuId=${DEFAULT_MENU_ID}&targetDate=${targetDate}`, undefined],
  ].entries()) {
    assert.equal((await f.send('stale-' + i, 'newcomer', data, date)).text,
      '選択したメニューまたは予約枠は現在受付できません。');
  }

  // Holder cancels their _default_30m reservation on the undefined-duration slot -> waiter gets 通常予約（30分） refill & claims.
  const holderBookingId = 'booking-' + hash('d-book');
  assert.match((await f.send('d-cancel', 'holder', `action=confirm_cancel&reservationId=${holderBookingId}`)).text, /キャンセルしました/);
  assert.equal(f.notifications.length, 1);
  assert.equal((await f.notify(f.notifications[0])).status, 204);
  assert.deepEqual(f.pushed.map(([tenant, user]) => [tenant, user]), [[tenantId, 'waiter']]);
  assert.match(JSON.stringify(f.pushed[0][2][0]), /通常予約（30分）/);
  const [claimAction] = actions(f.pushed[0][2][0]);
  assert.match((await f.send('d-claim', 'waiter', claimAction.data)).text, /予約が確定しました/);
});

test('does not fall back to default 30m when all registered menus are inactive, while another tenant with 0 menus still works', async (t) => {
  const f = await fixture(t, { withDefaultMenu: false });
  await f.store.createMenu(tenantId, 'paused', { name: '休止中', durationMinutes: 30, active: false });
  await f.addSlot('open-slot', startAt, undefined);

  assert.equal((await f.send('paused-start', 'u1', 'action=start_booking')).text, '現在受付中のメニューはありません。');
  for (const [i, [data, date]] of [
    [`action=select_menu&menuId=${DEFAULT_MENU_ID}`, undefined],
    [`action=select_date&menuId=${DEFAULT_MENU_ID}`, targetDate],
    [`action=confirm_booking&slotId=open-slot&menuId=${DEFAULT_MENU_ID}`, undefined],
    [`action=join_waitlist&menuId=${DEFAULT_MENU_ID}&targetDate=${targetDate}`, undefined],
  ].entries()) {
    assert.equal((await f.send('paused-stale-' + i, 'u1', data, date)).text,
      '選択したメニューまたは予約枠は現在受付できません。');
  }

  // Separate tenant with 0 menus uses default 30m independently.
  const other = await fixture(t, { withDefaultMenu: false, tenant: 'other-salon' });
  await other.addSlot('other-slot', startAt, undefined);
  const otherStart = await other.send('other-start', 'u1', 'action=start_booking');
  assert.ok(otherStart.altText.includes(DEFAULT_MENU_NAME));
  assert.equal(actions(otherStart)[0].data, `action=select_date&menuId=${DEFAULT_MENU_ID}`);
});
