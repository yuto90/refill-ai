import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import test from 'node:test';
import { createInMemoryFirestoreAdapter } from '../dist/data/firestore-adapter.js';
import { DEFAULT_MENU_ID, DEFAULT_MENU_NAME } from '../dist/data/types.js';
import { lineReceiptTaskId } from '../dist/line-receipt.js';
import { createLineWorker } from '../dist/routes/line-worker.js';
import { createWebhook } from '../dist/routes/webhook.js';
import { getStaffUserIds, isStaffUser, staffUserIdsEnvKey } from '../dist/services/staff-auth.js';
import { createStoreAdminLine } from '../dist/services/store-admin-line.js';

const now = () => new Date('2026-01-01T15:01:00Z'); // 2026-01-02 00:01 JST
const queue = 'fixture-admin';

function collectButtons(node, found = []) {
  if (!node || typeof node !== 'object') return found;
  if (Array.isArray(node)) {
    for (const item of node) collectButtons(item, found);
    return found;
  }
  if (node.type === 'button' && node.action) found.push(node.action);
  for (const value of Object.values(node)) collectButtons(value, found);
  return found;
}

function collectTexts(node, found = []) {
  if (!node || typeof node !== 'object') return found;
  if (Array.isArray(node)) {
    for (const item of node) collectTexts(item, found);
    return found;
  }
  if (node.type === 'text' && typeof node.text === 'string') {
    assert.ok(node.text.length > 0, 'Flex text must be non-empty');
    found.push(node.text);
  }
  for (const value of Object.values(node)) collectTexts(value, found);
  return found;
}

function validateFlex(message) {
  assert.equal(message.type, 'flex');
  assert.equal(typeof message.altText, 'string');
  assert.ok(message.altText.length > 0 && message.altText.length <= 400);
  assert.ok(Buffer.byteLength(JSON.stringify(message.contents)) < 30_000);
  const buttons = collectButtons(message.contents);
  for (const action of buttons) {
    assert.ok(action.label.length > 0 && action.label.length <= 20, `label too long: ${action.label}`);
    assert.ok(Buffer.byteLength(action.data) <= 300, `data too long: ${action.data}`);
  }
  const texts = collectTexts(message.contents);
  return { buttons, texts };
}

function createFixture(t, { staffEnv = {}, secrets = {} } = {}) {
  const tenantSecrets = {
    default: 'secret-default',
    'salon-a': 'secret-salon-a',
    'salon-b': 'secret-salon-b',
    ...secrets,
  };
  const saved = new Map();
  const setEnv = (key, value) => {
    if (!saved.has(key)) saved.set(key, process.env[key]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  };
  setEnv('LINE_CHANNEL_SECRET', tenantSecrets.default);
  for (const [tenant, secret] of Object.entries(tenantSecrets)) {
    if (tenant === 'default') continue;
    setEnv('LINE_TENANT_SECRET_' + tenant.toUpperCase().replaceAll('-', '_'), secret);
  }
  for (const [key, value] of Object.entries(staffEnv)) {
    setEnv(key, value);
  }
  t.after(() => {
    for (const [key, value] of saved.entries()) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  const store = createInMemoryFirestoreAdapter(now);
  const replies = new Map();
  const notifications = [];
  const worker = createLineWorker(queue, {
    getStore: () => store,
    now,
    reply: async (replyTenant, token, messages) => {
      replies.set(token, { tenantId: replyTenant, messages });
    },
    push: async () => {},
    enqueue: async (event) => { notifications.push(event); },
  });
  const webhook = createWebhook(async () => {}, () => store);

  const deliver = (tenantId, eventId) => worker.request('/internal/line-receipt', {
    method: 'POST',
    headers: {
      'X-CloudTasks-QueueName': queue,
      'X-CloudTasks-TaskName': lineReceiptTaskId(eventId, tenantId),
      'X-Refill-Tenant': tenantId,
      'X-Refill-Event-Id': eventId,
    },
  });

  const dispatch = async (tenantId, lineEvent) => {
    const body = JSON.stringify({ events: [lineEvent] });
    const secret = tenantSecrets[tenantId];
    const path = tenantId === 'default' ? '/webhook/line' : `/webhook/line/${tenantId}`;
    const res = await webhook.request(path, {
      method: 'POST',
      body,
      headers: { 'x-line-signature': createHmac('sha256', secret).update(body).digest('base64') },
    });
    assert.equal(res.status, 200);
    assert.equal((await deliver(tenantId, lineEvent.webhookEventId)).status, 204);
    return replies.get(lineEvent.replyToken)?.messages?.[0];
  };

  const sendText = (tenantId, eventId, userId, text) => dispatch(tenantId, {
    webhookEventId: eventId,
    type: 'message',
    replyToken: eventId,
    source: { userId },
    message: { type: 'text', text },
  });

  const sendPostback = (tenantId, eventId, userId, data, date) => dispatch(tenantId, {
    webhookEventId: eventId,
    type: 'postback',
    replyToken: eventId,
    source: { userId },
    postback: { data, ...(date !== undefined && { params: { date } }) },
  });

  return { store, replies, notifications, sendText, sendPostback, deliver };
}

test('staff-auth enforces per-tenant env vars, trims entries, and defaults to deny', () => {
  assert.equal(staffUserIdsEnvKey('default'), 'LINE_STAFF_USER_IDS');
  assert.equal(staffUserIdsEnvKey('salon-a'), 'LINE_TENANT_STAFF_USER_IDS_SALON_A');

  const env = {
    LINE_STAFF_USER_IDS: ' U_DEFAULT_1 , , U_DEFAULT_2 ',
    LINE_TENANT_STAFF_USER_IDS_SALON_A: ' U_A1, U_A2 ',
    LINE_TENANT_STAFF_USER_IDS_SALON_B: '   ,  ',
  };
  assert.deepEqual([...getStaffUserIds('default', env)], ['U_DEFAULT_1', 'U_DEFAULT_2']);
  assert.equal(isStaffUser('default', 'U_DEFAULT_1', env), true);
  assert.equal(isStaffUser('default', 'U_DEFAULT_2', env), true);
  assert.equal(isStaffUser('default', 'U_A1', env), false);

  assert.equal(isStaffUser('salon-a', 'U_A1', env), true);
  assert.equal(isStaffUser('salon-a', 'U_DEFAULT_1', env), false);
  assert.equal(isStaffUser('salon-b', 'U_A1', env), false);
  assert.equal(isStaffUser('salon-c', 'U_DEFAULT_1', env), false);
  assert.equal(isStaffUser('salon-a', '', env), false);
  assert.equal(isStaffUser('salon-a', undefined, env), false);
  assert.equal(isStaffUser('../invalid', 'U_A1', env), false);
});

test('ignores admin texts and postbacks from unauthorized users and cross-tenant staff without DB mutations', async (t) => {
  const f = createFixture(t, {
    staffEnv: {
      LINE_STAFF_USER_IDS: 'U_DEFAULT_STAFF',
      LINE_TENANT_STAFF_USER_IDS_SALON_A: 'U_STAFF_A',
      LINE_TENANT_STAFF_USER_IDS_SALON_B: undefined,
    },
  });
  await f.store.createSlot('salon-a', 'slot-20260103-1000', {
    startAt: new Date('2026-01-03T01:00:00Z'), durationMinutes: 30,
  });
  await f.store.createMenu('salon-a', 'menu-cut', { name: 'カット', durationMinutes: 45, active: true });
  await f.store.createSlot('salon-b', 'slot-20260103-1000', {
    startAt: new Date('2026-01-03T01:00:00Z'), durationMinutes: 30,
  });

  // Unregistered customer on salon-a
  assert.equal(await f.sendText('salon-a', 'unauth-1', 'U_CUSTOMER', '管理'), undefined);
  assert.equal(await f.sendText('salon-a', 'unauth-2', 'U_CUSTOMER', '枠追加 2026-01-04 10:00'), undefined);
  assert.equal(await f.sendText('salon-a', 'unauth-3', 'U_CUSTOMER', 'メニュー追加 カラー 60'), undefined);
  assert.equal(await f.sendPostback('salon-a', 'unauth-4', 'U_CUSTOMER', 'action=admin_daily_summary', '2026-01-03'), undefined);
  assert.equal(await f.sendPostback('salon-a', 'unauth-5', 'U_CUSTOMER', 'action=admin_list_slots', '2026-01-03'), undefined);
  assert.equal(await f.sendPostback('salon-a', 'unauth-6', 'U_CUSTOMER', 'action=admin_toggle_slot&slotId=slot-20260103-1000&blocked=1&date=2026-01-03'), undefined);
  assert.equal(await f.sendPostback('salon-a', 'unauth-7', 'U_CUSTOMER', 'action=admin_list_menus'), undefined);
  assert.equal(await f.sendPostback('salon-a', 'unauth-8', 'U_CUSTOMER', 'action=admin_toggle_menu&menuId=menu-cut&active=0'), undefined);
  assert.equal(await f.sendPostback('salon-a', 'unauth-9', 'U_CUSTOMER', 'action=admin_slot_help'), undefined);

  // Staff of salon-a trying to operate on salon-b (unset staff env) and default
  assert.equal(await f.sendText('salon-b', 'cross-1', 'U_STAFF_A', '管理'), undefined);
  assert.equal(await f.sendText('salon-b', 'cross-2', 'U_STAFF_A', '枠追加 2026-01-04 10:00'), undefined);
  assert.equal(await f.sendPostback('salon-b', 'cross-3', 'U_STAFF_A', 'action=admin_toggle_slot&slotId=slot-20260103-1000&blocked=1&date=2026-01-03'), undefined);
  assert.equal(await f.sendText('default', 'cross-4', 'U_STAFF_A', '管理'), undefined);

  assert.equal(f.replies.size, 0);
  assert.equal((await f.store.listSlotsByDate('salon-a', '2026-01-04')).length, 0);
  assert.equal((await f.store.getSlot('salon-a', 'slot-20260103-1000')).status, 'open');
  assert.equal((await f.store.getMenu('salon-a', 'menu-cut')).active, true);
  assert.equal((await f.store.listMenus('salon-a')).length, 1);
  assert.equal((await f.store.listSlotsByDate('salon-b', '2026-01-04')).length, 0);
  assert.equal((await f.store.getSlot('salon-b', 'slot-20260103-1000')).status, 'open');
});

test('renders top admin menu and slot help for registered staff including default tenant', async (t) => {
  const f = createFixture(t, {
    staffEnv: {
      LINE_STAFF_USER_IDS: 'U_DEFAULT_STAFF',
      LINE_TENANT_STAFF_USER_IDS_SALON_A: 'U_STAFF_A',
    },
  });

  const card = await f.sendText('salon-a', 'top-1', 'U_STAFF_A', '  管理　');
  const { buttons } = validateFlex(card);
  assert.equal(buttons.length, 4);
  assert.equal(buttons[0].type, 'datetimepicker');
  assert.equal(buttons[0].data, 'action=admin_daily_summary');
  assert.equal(buttons[0].mode, 'date');
  assert.equal(buttons[1].type, 'datetimepicker');
  assert.equal(buttons[1].data, 'action=admin_list_slots');
  assert.equal(buttons[1].mode, 'date');
  assert.equal(buttons[2].type, 'postback');
  assert.equal(buttons[2].data, 'action=admin_slot_help');
  assert.equal(buttons[3].type, 'postback');
  assert.equal(buttons[3].data, 'action=admin_list_menus');

  const help = await f.sendPostback('salon-a', 'help-1', 'U_STAFF_A', 'action=admin_slot_help');
  assert.equal(help.type, 'text');
  assert.match(help.text, /枠追加 YYYY-MM-DD HH:MM-HH:MM/);
  assert.match(help.text, /枠追加 YYYY-MM-DD HH:MM/);

  const defaultCard = await f.sendText('default', 'top-default', 'U_DEFAULT_STAFF', '管理');
  assert.equal(validateFlex(defaultCard).buttons.length, 4);
});

test('registers single and batch slots with half/full-width spaces, default 30m, and validates errors', async (t) => {
  const f = createFixture(t, {
    staffEnv: { LINE_TENANT_STAFF_USER_IDS_SALON_A: 'U_STAFF_A' },
  });

  // Batch with default 30m
  const batch1 = await f.sendText('salon-a', 'slot-1', 'U_STAFF_A', '枠追加 2026-01-03 10:00-12:00');
  assert.equal(batch1.type, 'text');
  assert.match(batch1.text, /追加：4件/);
  assert.match(batch1.text, /スキップ：0件/);

  // Overlapping batch with full-width spaces
  const batch2 = await f.sendText('salon-a', 'slot-2', 'U_STAFF_A', '枠追加　2026-01-03　11:00-13:00');
  assert.match(batch2.text, /追加：2件/);
  assert.match(batch2.text, /スキップ：2件/);

  // Single slot with explicit duration & full-width spaces
  const single1 = await f.sendText('salon-a', 'slot-3', 'U_STAFF_A', '枠追加　2026-01-03　14:30　45');
  assert.match(single1.text, /45分枠/);
  assert.match(single1.text, /追加：1件/);
  assert.match(single1.text, /スキップ：0件/);

  // Single slot with default 30m
  const single2 = await f.sendText('salon-a', 'slot-4', 'U_STAFF_A', '枠追加 2026-01-03 16:00');
  assert.match(single2.text, /30分枠/);
  assert.match(single2.text, /追加：1件/);

  const slots = await f.store.listSlotsByDate('salon-a', '2026-01-03');
  assert.equal(slots.length, 8);
  assert.equal(slots.find((s) => s.id === 'slot-20260103-1430').durationMinutes, 45);
  assert.equal(slots.find((s) => s.id === 'slot-20260103-1600').durationMinutes, 30);

  // Invalid inputs return format guide examples
  const invalidInputs = [
    '枠追加',
    '枠追加 2026-01-03',
    '枠追加 2026-02-30 10:00',
    '枠追加 2026-01-03 25:00',
    '枠追加 2026-01-03 12:00-10:00',
    '枠追加 2026-01-03 10:00 abc',
    '枠追加 2026-01-03 10:00 10',
    '枠追加 2026-01-03 10:00-10:20 30',
    '枠追加 2026-01-03 00:00-13:00 15',
    '枠追加 2026-01-03 10:00 30 extra',
  ];
  for (const [index, text] of invalidInputs.entries()) {
    const reply = await f.sendText('salon-a', `bad-slot-${index}`, 'U_STAFF_A', text);
    assert.equal(reply.type, 'text');
    assert.match(reply.text, /入力例/, `expected usage example for: ${text}`);
  }
  assert.equal((await f.store.listSlotsByDate('salon-a', '2026-01-03')).length, 8);
});

test('shows daily schedule summary with confirmed reservations, waitlists, and open/blocked counts', async (t) => {
  const f = createFixture(t, {
    staffEnv: { LINE_TENANT_STAFF_USER_IDS_SALON_A: 'U_STAFF_A' },
  });
  await f.store.createMenu('salon-a', 'menu-cut', { name: 'カット', durationMinutes: 45, active: true });
  await f.sendText('salon-a', 's-reg', 'U_STAFF_A', '枠追加 2026-01-03 09:00-11:00 60'); // 09:00, 10:00
  await f.sendText('salon-a', 's-reg-2', 'U_STAFF_A', '枠追加 2026-01-03 13:00 30');
  await f.sendText('salon-a', 's-reg-3', 'U_STAFF_A', '枠追加 2026-01-03 14:00 30');
  await f.store.claimOpenSlot('salon-a', 'slot-20260103-0900', 'res-1', 'U_CUST_1', 'menu-cut');
  await f.store.claimOpenSlot('salon-a', 'slot-20260103-1300', 'res-2', 'U_CUST_2', DEFAULT_MENU_ID);
  await f.store.setSlotBlocked('salon-a', 'slot-20260103-1000', true);
  await f.store.createWaitlist('salon-a', 'w-1', { targetDate: '2026-01-03', userId: 'U_W1', menuId: 'menu-cut' });
  await f.store.createWaitlist('salon-a', 'w-2', { targetDate: '2026-01-03', userId: 'U_W2', menuId: 'menu-cut' });

  const summaryMsg = await f.sendPostback('salon-a', 'sum-1', 'U_STAFF_A', 'action=admin_daily_summary', '2026-01-03');
  const { buttons, texts } = validateFlex(summaryMsg);
  const fullText = texts.join('\n');
  assert.match(fullText, /2026-01-03/);
  assert.match(fullText, /確定予約：2件/);
  assert.match(fullText, /キャンセル待ち：2件/);
  assert.match(fullText, /空き枠：1件 \/ 停止枠：1件/);
  assert.match(fullText, /09:00 カット/);
  assert.match(fullText, /13:00 通常予約（30分）/);
  assert.ok(buttons.some((b) => b.data === 'action=admin_list_slots&date=2026-01-03'));

  // Empty day summary
  const emptySummary = await f.sendPostback('salon-a', 'sum-2', 'U_STAFF_A', 'action=admin_daily_summary', '2026-01-09');
  assert.match(validateFlex(emptySummary).texts.join('\n'), /確定予約はありません/);
});

test('lists slots with carousel pagination, toggles open/blocked slots, and protects reserved slots', async (t) => {
  const f = createFixture(t, {
    staffEnv: { LINE_TENANT_STAFF_USER_IDS_SALON_A: 'U_STAFF_A' },
  });

  // Empty day
  const emptyMsg = await f.sendPostback('salon-a', 'ls-empty', 'U_STAFF_A', 'action=admin_list_slots', '2026-01-05');
  assert.equal(emptyMsg.type, 'text');
  assert.match(emptyMsg.text, /枠はありません/);

  // 3 slots: open, blocked, reserved
  await f.sendText('salon-a', 'ls-reg', 'U_STAFF_A', '枠追加 2026-01-03 10:00-11:30 30');
  await f.store.claimOpenSlot('salon-a', 'slot-20260103-1100', 'res-1', 'U_CUST_1', DEFAULT_MENU_ID);

  const list1 = await f.sendPostback('salon-a', 'ls-1', 'U_STAFF_A', 'action=admin_list_slots', '2026-01-03');
  const { buttons: btns1, texts: texts1 } = validateFlex(list1);
  assert.equal(list1.contents.type, 'bubble');
  assert.equal(btns1.length, 2, 'reserved slot must not render a toggle button');
  assert.ok(texts1.some((line) => line.includes('11:00') && line.includes('予約済')));
  assert.equal(btns1[0].label, '停止する');
  assert.equal(btns1[0].data, 'action=admin_toggle_slot&slotId=slot-20260103-1000&blocked=1&date=2026-01-03');

  // Block open slot
  const blockedRes = await f.sendPostback('salon-a', 'tg-1', 'U_STAFF_A', btns1[0].data);
  const { buttons: blockedBtns, texts: blockedTexts } = validateFlex(blockedRes);
  assert.match(blockedTexts.join('\n'), /停止しました/);
  assert.equal(blockedBtns[0].data, 'action=admin_list_slots&date=2026-01-03');
  assert.equal((await f.store.getSlot('salon-a', 'slot-20260103-1000')).status, 'blocked');

  // Re-list and resume blocked slot
  const list2 = await f.sendPostback('salon-a', 'ls-2', 'U_STAFF_A', blockedBtns[0].data);
  const { buttons: btns2 } = validateFlex(list2);
  assert.equal(btns2[0].label, '再開する');
  assert.equal(btns2[0].data, 'action=admin_toggle_slot&slotId=slot-20260103-1000&blocked=0&date=2026-01-03');

  const resumedRes = await f.sendPostback('salon-a', 'tg-2', 'U_STAFF_A', btns2[0].data);
  assert.match(validateFlex(resumedRes).texts.join('\n'), /再開しました/);
  assert.equal((await f.store.getSlot('salon-a', 'slot-20260103-1000')).status, 'open');

  // Direct toggle against reserved slot is rejected and keeps slot reserved
  const reservedToggle = await f.sendPostback(
    'salon-a', 'tg-res', 'U_STAFF_A',
    'action=admin_toggle_slot&slotId=slot-20260103-1100&blocked=1&date=2026-01-03',
  );
  const { buttons: resBtns, texts: resTexts } = validateFlex(reservedToggle);
  assert.match(resTexts.join('\n'), /予約済みのため/);
  assert.equal(resBtns[0].data, 'action=admin_list_slots&date=2026-01-03');
  assert.equal((await f.store.getSlot('salon-a', 'slot-20260103-1100')).status, 'reserved');

  // Carousel pagination for >12 slots and cap at 24 slots
  await f.sendText('salon-a', 'many-slots', 'U_STAFF_A', '枠追加 2026-01-06 09:00-22:00 30'); // 26 slots
  const manyMsg = await f.sendPostback('salon-a', 'ls-many', 'U_STAFF_A', 'action=admin_list_slots', '2026-01-06');
  const { buttons: manyBtns, texts: manyTexts } = validateFlex(manyMsg);
  assert.equal(manyMsg.contents.type, 'carousel');
  assert.equal(manyMsg.contents.contents.length, 2);
  assert.equal(manyBtns.length, 24);
  assert.ok(manyTexts.some((text) => text.includes('全26件中 先頭24件を表示')));
});

test('manages menus with default-30m empty guidance, idempotent retry on same eventId, toggle, and 20-item cap', async (t) => {
  const f = createFixture(t, {
    staffEnv: { LINE_TENANT_STAFF_USER_IDS_SALON_A: 'U_STAFF_A' },
  });

  // 0 menus -> explains default 30m operation and add syntax
  const emptyMenus = await f.sendPostback('salon-a', 'm-empty', 'U_STAFF_A', 'action=admin_list_menus');
  assert.equal(emptyMenus.type, 'text');
  assert.ok(emptyMenus.text.includes(DEFAULT_MENU_NAME));
  assert.match(emptyMenus.text, /メニュー追加 <メニュー名> <所要分>/);

  // Add menu with half-width spaces and full-width spaces + space in name
  const add1 = await f.sendText('salon-a', 'm-add-1', 'U_STAFF_A', 'メニュー追加 カット 45');
  assert.match(add1.text, /カット.*45分.*追加しました/);
  const add2 = await f.sendText('salon-a', 'm-add-2', 'U_STAFF_A', 'メニュー追加　カラー トリートメント　90');
  assert.match(add2.text, /カラー トリートメント.*90分.*追加しました/);

  // Idempotency test: invoke storeAdminLine handler directly twice with same eventId (simulating retry after reply failure)
  const retryReplies = [];
  const adminLine = createStoreAdminLine({
    getStore: () => f.store,
    replyMessage: async (_tenant, _token, messages) => { retryReplies.push(messages[0]); },
    now,
    env: { LINE_TENANT_STAFF_USER_IDS_SALON_A: 'U_STAFF_A' },
  });
  const retryEvent = { eventType: 'message', userId: 'U_STAFF_A', replyToken: 'rt-retry', text: 'メニュー追加 ヘッドスパ 60' };
  await adminLine.handleEvent(retryEvent, { tenantId: 'salon-a', eventId: 'evt-retry-idempotent' });
  await adminLine.handleEvent(retryEvent, { tenantId: 'salon-a', eventId: 'evt-retry-idempotent' });
  assert.equal((await f.store.listMenus('salon-a')).length, 3);
  assert.match(retryReplies[0].text, /追加しました/);
  assert.match(retryReplies[1].text, /登録済みです/);

  // Invalid menu add inputs
  for (const [index, text] of [
    'メニュー追加',
    'メニュー追加 カット',
    'メニュー追加 カット abc',
    'メニュー追加 カット 10',
    `メニュー追加 ${'あ'.repeat(41)} 30`,
  ].entries()) {
    const errReply = await f.sendText('salon-a', `m-bad-${index}`, 'U_STAFF_A', text);
    assert.equal(errReply.type, 'text');
    assert.match(errReply.text, /メニュー追加 <メニュー名> <所要分>/);
  }
  assert.equal((await f.store.listMenus('salon-a')).length, 3);

  // List menus & toggle active -> inactive -> active
  const listMsg = await f.sendPostback('salon-a', 'm-list-1', 'U_STAFF_A', 'action=admin_list_menus');
  const { buttons: mBtns, texts: mTexts } = validateFlex(listMsg);
  assert.equal(mBtns.length, 3);
  assert.ok(mTexts.some((line) => line.includes('メニュー追加 <メニュー名> <所要分>')));
  const firstMenuBtn = mBtns[0];
  assert.equal(firstMenuBtn.label, '休止にする');

  const pausedMsg = await f.sendPostback('salon-a', 'm-pause', 'U_STAFF_A', firstMenuBtn.data);
  const { buttons: pBtns, texts: pTexts } = validateFlex(pausedMsg);
  assert.match(pTexts.join('\n'), /休止中に変更しました/);
  assert.equal(pBtns[0].data, 'action=admin_list_menus');

  const menuId = new URLSearchParams(firstMenuBtn.data).get('menuId');
  assert.equal((await f.store.getMenu('salon-a', menuId)).active, false);

  const listAfterPause = await f.sendPostback('salon-a', 'm-list-2', 'U_STAFF_A', 'action=admin_list_menus');
  const resumeBtn = validateFlex(listAfterPause).buttons.find((b) => new URLSearchParams(b.data).get('menuId') === menuId);
  assert.equal(resumeBtn.label, '受付中にする');

  const resumedMsg = await f.sendPostback('salon-a', 'm-resume', 'U_STAFF_A', resumeBtn.data);
  assert.match(validateFlex(resumedMsg).texts.join('\n'), /受付中に変更しました/);
  assert.equal((await f.store.getMenu('salon-a', menuId)).active, true);

  // Cap at 20 menus across 2-bubble carousel
  for (let i = 0; i < 19; i++) {
    await f.store.createMenu('salon-a', `extra-${String(i).padStart(2, '0')}`, {
      name: `メニュー${i}`, durationMinutes: 30, active: true,
    });
  }
  const cappedMsg = await f.sendPostback('salon-a', 'm-list-cap', 'U_STAFF_A', 'action=admin_list_menus');
  const { buttons: capBtns, texts: capTexts } = validateFlex(cappedMsg);
  assert.equal(cappedMsg.contents.type, 'carousel');
  assert.equal(cappedMsg.contents.contents.length, 2);
  assert.equal(capBtns.length, 20);
  assert.ok(capTexts.some((line) => line.includes('全22件中 先頭20件を表示')));
});

test('does not interfere with customer booking or cancel-prevention flows and enforces tenant isolation', async (t) => {
  const f = createFixture(t, {
    staffEnv: {
      LINE_TENANT_STAFF_USER_IDS_SALON_A: 'U_STAFF_A',
      LINE_TENANT_STAFF_USER_IDS_SALON_B: 'U_STAFF_B',
    },
  });

  // Staff A adds slots and two menus, then pauses one menu and blocks one slot
  await f.sendText('salon-a', 'setup-slots', 'U_STAFF_A', '枠追加 2026-01-03 10:00-11:00 30');
  await f.sendText('salon-a', 'setup-menu-1', 'U_STAFF_A', 'メニュー追加 カット 30');
  await f.sendText('salon-a', 'setup-menu-2', 'U_STAFF_A', 'メニュー追加 休止メニュー 30');
  const menus = await f.store.listMenus('salon-a');
  const paused = menus.find((m) => m.name === '休止メニュー');
  const active = menus.find((m) => m.name === 'カット');
  await f.sendPostback('salon-a', 'pause-m', 'U_STAFF_A', `action=admin_toggle_menu&menuId=${paused.id}&active=0`);
  await f.sendPostback('salon-a', 'block-s', 'U_STAFF_A', 'action=admin_toggle_slot&slotId=slot-20260103-1030&blocked=1&date=2026-01-03');

  // Customer on salon-a books through normal booking flow: only active menu and open slot appear
  const startMsg = await f.sendPostback('salon-a', 'cust-1', 'U_CUST', 'action=start_booking');
  const menuBtns = validateFlex(startMsg).buttons;
  assert.deepEqual(menuBtns.map((b) => b.data), [`action=select_menu&menuId=${active.id}`]);

  const datePickerMsg = await f.sendPostback('salon-a', 'cust-2', 'U_CUST', menuBtns[0].data);
  const picker = validateFlex(datePickerMsg).buttons[0];
  const slotsMsg = await f.sendPostback('salon-a', 'cust-3', 'U_CUST', picker.data, '2026-01-03');
  const slotBtns = validateFlex(slotsMsg).buttons.filter((b) => b.data.startsWith('action=confirm_booking'));
  assert.deepEqual(slotBtns.map((b) => b.data), [
    `action=confirm_booking&slotId=slot-20260103-1000&menuId=${active.id}`,
  ]);

  const booked = await f.sendPostback('salon-a', 'cust-4', 'U_CUST', slotBtns[0].data);
  assert.match(booked.text, /予約が確定しました/);

  // Customer initiates cancel-prevention flow and confirms cancel
  const cancelOffer = await f.sendPostback('salon-a', 'cust-5', 'U_CUST', 'action=start_cancel');
  const confirmCancelBtn = validateFlex(cancelOffer).buttons.find((b) => b.data.startsWith('action=confirm_cancel'));
  const cancelled = await f.sendPostback('salon-a', 'cust-6', 'U_CUST', confirmCancelBtn.data);
  assert.match(cancelled.text, /キャンセルしました/);
  assert.equal(f.notifications.length, 1);

  // Tenant B has completely separate slots and menus
  const summaryB = await f.sendPostback('salon-b', 'b-sum', 'U_STAFF_B', 'action=admin_daily_summary', '2026-01-03');
  assert.match(validateFlex(summaryB).texts.join('\n'), /空き枠：0件 \/ 停止枠：0件/);
  const menusB = await f.sendPostback('salon-b', 'b-menus', 'U_STAFF_B', 'action=admin_list_menus');
  assert.match(menusB.text, /通常予約（30分）/);
});
