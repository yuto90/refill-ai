import assert from 'node:assert/strict';
import test from 'node:test';
import { createInMemoryFirestoreAdapter } from '../dist/data/firestore-adapter.js';
import { createCancelPrevention } from '../dist/services/cancel-prevention.js';

const tenantId = 'shop-a';
const userId = 'fixture-user';
const replyToken = 'fixture-token';
const reservationId = 'booking + 1';
const start = 'action=start_cancel';
const postback = (action, fields = {}) => new URLSearchParams({ action, reservationId, ...fields }).toString();
const confirm = postback('confirm_cancel');

async function fixture() {
  const now = () => new Date('2026-10-01T00:00:00Z');
  const store = createInMemoryFirestoreAdapter(now);
  const replies = [];
  const cancelled = [];
  const service = createCancelPrevention({
    getSchedule: () => store,
    now,
    async replyMessage(tenant, token, messages) { replies.push({ tenant, token, messages }); },
    onReservationCancelled(event) { cancelled.push(event); },
  });

  return {
    ...service, store, replies, cancelled,
    async reserve(durationMinutes) {
      const menuId = durationMinutes === undefined ? undefined : 'menu';
      if (menuId) await store.createMenu(tenantId, menuId, { name: 'Fixture menu', durationMinutes });
      await store.createSlot(tenantId, 'original', {
        startAt: new Date('2026-10-01T01:00:00Z'), durationMinutes,
      });
      await store.claimOpenSlot(tenantId, 'original', reservationId, userId, menuId);
    },
    async open(id, hour, durationMinutes) {
      await store.createSlot(tenantId, id, {
        startAt: new Date(Date.UTC(2026, 9, 1, hour)), label: id, durationMinutes,
      });
    },
    async event(data, event = {}, tenant = tenantId) {
      await service.handleEvent({ eventType: 'postback', userId, replyToken, postbackData: data, ...event }, {
        tenantId: tenant,
      });
      return replies.at(-1)?.messages;
    },
  };
}

function buttons(flex) {
  assert.equal(flex.type, 'flex');
  return flex.contents.body.contents.filter(({ type }) => type === 'button').map(({ action }) => action);
}

test('start intent replies with text without a confirmed booking', async () => {
  const f = await fixture();
  await f.handleCancelIntent({ tenantId, userId, replyToken });
  assert.deepEqual(f.replies, [{
    tenant: tenantId, token: replyToken, messages: [{ type: 'text', text: '現在変更できる予約が見つかりませんでした' }],
  }]);
});

test('offers the three earliest future slots in order and the cancellation button', async () => {
  const f = await fixture();
  await f.reserve();
  for (const hour of [6, 4, 2, 0, 3]) await f.open('slot+' + hour, hour);
  const [flex] = await f.event(start);
  assert.deepEqual(buttons(flex).map(({ data }) => data), [
    ...[2, 3, 4].map((hour) => postback('reschedule', { slotId: 'slot+' + hour })),
    confirm,
  ]);
});

test('offers only cancellation with a no-availability message when there are no future slots', async () => {
  const f = await fixture();
  await f.reserve();
  const [flex] = await f.event(start);
  assert.deepEqual(buttons(flex).map(({ data }) => data), [confirm]);
  assert.match(flex.contents.body.contents[0].text, /空き枠はありません/);
});

test('reschedules to the selected slot and replies with the new date', async () => {
  const f = await fixture();
  await f.reserve();
  await f.open('new', 2);
  const data = postback('reschedule', { slotId: 'new' });
  const [reply] = await f.event(data);
  assert.match(reply.text, /2026\/10\/01 11:00.*変更/);
  assert.equal((await f.store.getReservation(tenantId, reservationId)).slotId, 'new');
  assert.equal((await f.store.getSlot(tenantId, 'original')).status, 'open');
  assert.equal((await f.store.getSlot(tenantId, 'new')).status, 'reserved');
  assert.deepEqual(await f.event(data), [reply]);
});

test('replies with an apology and current alternatives when another booking wins', async () => {
  const f = await fixture();
  await f.reserve();
  await f.open('taken', 2);
  await f.open('remaining', 3);
  await f.event(start);
  await f.store.claimOpenSlot(tenantId, 'taken', 'other-booking', 'other-user');
  const [notice, flex] = await f.event(postback('reschedule', { slotId: 'taken' }));
  assert.match(notice.text, /埋まって/);
  assert.deepEqual(buttons(flex).map(({ data }) => data), [
    postback('reschedule', { slotId: 'remaining' }), confirm,
  ]);
});

test('filters the initial offer and both retry offers by the selected reservation menu duration', async () => {
  const f = await fixture();
  await f.reserve(60);
  await f.open('short', 2, 30);
  await f.open('legacy', 3);
  await f.open('taken', 4, 60);
  await f.open('fit', 5, 90);
  const move = (slotId) => postback('reschedule', { slotId });
  const offered = (flex) => buttons(flex).map(({ data }) => data);

  const [initial] = await f.event(start);
  assert.deepEqual(offered(initial), [move('taken'), move('fit'), confirm]);

  // A second reservation for the same user must not change the duration
  // used when retrying a postback for the first reservation.
  await f.store.createSlot(tenantId, 'earlier', { startAt: new Date('2026-10-01T00:30:00Z') });
  await f.store.claimOpenSlot(tenantId, 'earlier', 'other-reservation', userId);
  const [shortNotice, shortRetry] = await f.event(move('short'));
  assert.match(shortNotice.text, /時間が足りません/);
  assert.deepEqual(offered(shortRetry), [move('taken'), move('fit'), confirm]);
  assert.equal((await f.store.getReservation(tenantId, reservationId)).slotId, 'original');
  assert.equal((await f.store.getSlot(tenantId, 'short')).status, 'open');

  await f.store.claimOpenSlot(tenantId, 'taken', 'other-booking', 'other-user');
  const [takenNotice, takenRetry] = await f.event(move('taken'));
  assert.match(takenNotice.text, /埋まって/);
  assert.deepEqual(offered(takenRetry), [move('fit'), confirm]);
  assert.match((await f.event(move('fit')))[0].text, /予約を変更しました/);
});

test('cancels a booking once, releases the original slot and invokes the hook once', async () => {
  const f = await fixture();
  await f.reserve();
  const [reply] = await f.event(confirm);
  assert.match(reply.text, /キャンセルしました/);
  assert.equal((await f.store.getSlot(tenantId, 'original')).status, 'open');
  assert.equal((await f.store.getReservation(tenantId, reservationId)).status, 'cancelled');
  await f.event(confirm);
  assert.deepEqual(f.cancelled, [{ tenantId, userId, reservationId, slotId: 'original' }]);
});

test('rejects mutations from a different tenant or user', async () => {
  const f = await fixture();
  await f.reserve();
  await f.open('new', 2);
  for (const data of [confirm, postback('reschedule', { slotId: 'new' })]) {
    for (const [tenant, user] of [['shop-b', userId], [tenantId, 'different']]) {
      const [reply] = await f.event(data, { userId: user }, tenant);
      assert.match(reply.text, /見つかりませんでした/);
    }
  }
  assert.equal((await f.store.getReservation(tenantId, reservationId)).status, 'confirmed');
  assert.equal((await f.store.getSlot(tenantId, 'original')).status, 'reserved');
  assert.equal((await f.store.getSlot(tenantId, 'new')).status, 'open');
  assert.deepEqual(f.cancelled, []);
});

test('skips unsupported events and malformed postbacks without querying the store', async () => {
  const service = createCancelPrevention({
    getSchedule: () => assert.fail('unexpected schedule lookup'),
    replyMessage: () => assert.fail('unexpected reply'),
  });
  for (const changes of [
    { eventType: 'message' }, { userId: undefined }, { replyToken: undefined }, { postbackData: undefined },
    { postbackData: postback('unsupported') }, { postbackData: 'action=confirm_cancel&reservationId=a%2Fb' },
    { postbackData: postback('reschedule') },
  ]) {
    await service.handleEvent({ eventType: 'postback', userId, replyToken, postbackData: start, ...changes }, { tenantId });
  }
});
