import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import test from 'node:test';
import { createInMemoryFirestoreAdapter } from '../dist/data/firestore-adapter.js';
import { lineReceiptTaskId } from '../dist/line-receipt.js';
import { createLineWorker } from '../dist/routes/line-worker.js';
import { createWebhook } from '../dist/routes/webhook.js';
import { getStaffUserIds, isStaffUser, staffUserIdsEnvKey } from '../dist/services/staff-auth.js';
import { formatSlotAutoClosedStaffMessage } from '../dist/services/store-admin.js';
import { createStoreAdminLine, isStoreAdminEvent } from '../dist/services/store-admin-line.js';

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
    enqueueTimeout: async () => {},
    enqueueAutoClose: async () => {},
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

  const sendPostback = (tenantId, eventId, userId, data, params) => {
    const normalizedParams = typeof params === 'string' ? { date: params } : params;
    return dispatch(tenantId, {
      webhookEventId: eventId,
      type: 'postback',
      replyToken: eventId,
      source: { userId },
      postback: { data, ...(normalizedParams !== undefined && { params: normalizedParams }) },
    });
  };

  return { store, replies, notifications, sendText, sendPostback, deliver };
}

function createDirectHarness({ currentNow = now, env = { LINE_TENANT_STAFF_USER_IDS_SALON_A: 'U_STAFF_A' } } = {}) {
  const store = createInMemoryFirestoreAdapter(currentNow);
  const replies = [];
  const pushes = [];
  const slotCreatedEvents = [];
  const slotCancelledEvents = [];
  const errorLogs = [];
  let pushImplementation = async (tenantId, toUserId, messages, retryKey) => {
    pushes.push({ tenantId, toUserId, messages, retryKey });
  };

  const adminLine = createStoreAdminLine({
    getStore: () => store,
    replyMessage: async (tenantId, replyToken, messages) => {
      replies.push({ tenantId, replyToken, messages });
    },
    pushMessage: async (tenantId, toUserId, messages, retryKey) => pushImplementation(tenantId, toUserId, messages, retryKey),
    onSlotCreated: async (event) => { slotCreatedEvents.push(event); },
    onSlotCancelled: async (event) => { slotCancelledEvents.push(event); },
    now: currentNow,
    env,
    logError: (message) => { errorLogs.push(message); },
  });

  let seq = 0;
  const invoke = async (tenantId, event) => {
    const eventId = `direct-${++seq}`;
    const before = replies.length;
    await adminLine.handleEvent({ replyToken: eventId, ...event }, { tenantId, eventId });
    return replies.length > before ? replies[replies.length - 1].messages[0] : undefined;
  };

  return {
    store,
    replies,
    pushes,
    slotCreatedEvents,
    slotCancelledEvents,
    errorLogs,
    setPushImplementation: (fn) => { pushImplementation = fn; },
    invoke,
  };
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
  assert.equal(await f.sendText('salon-a', 'unauth-2', 'U_CUSTOMER', 'メニュー追加 カラー 60'), undefined);
  assert.equal(await f.sendPostback('salon-a', 'unauth-3', 'U_CUSTOMER', 'action=admin_slot_pick_datetime', { datetime: '2026-01-04T10:00' }), undefined);
  assert.equal(await f.sendPostback('salon-a', 'unauth-4', 'U_CUSTOMER', 'action=admin_slot_confirm_register&datetime=2026-01-04T10%3A00&duration=60'), undefined);
  assert.equal(await f.sendPostback('salon-a', 'unauth-5', 'U_CUSTOMER', 'action=admin_daily_summary', '2026-01-03'), undefined);
  assert.equal(await f.sendPostback('salon-a', 'unauth-6', 'U_CUSTOMER', 'action=admin_list_slots', '2026-01-03'), undefined);
  assert.equal(await f.sendPostback('salon-a', 'unauth-7', 'U_CUSTOMER', 'action=admin_toggle_slot&slotId=slot-20260103-1000&blocked=1&date=2026-01-03'), undefined);
  assert.equal(await f.sendPostback('salon-a', 'unauth-8', 'U_CUSTOMER', 'action=admin_cancel_slot&slotId=slot-20260103-1000&date=2026-01-03'), undefined);
  assert.equal(await f.sendPostback('salon-a', 'unauth-9', 'U_CUSTOMER', 'action=admin_list_menus'), undefined);
  assert.equal(await f.sendPostback('salon-a', 'unauth-10', 'U_CUSTOMER', 'action=admin_toggle_menu&menuId=menu-cut&active=0'), undefined);

  // Staff of salon-a trying to operate on salon-b (unset staff env) and default
  assert.equal(await f.sendText('salon-b', 'cross-1', 'U_STAFF_A', '管理'), undefined);
  assert.equal(await f.sendPostback('salon-b', 'cross-2', 'U_STAFF_A', 'action=admin_slot_confirm_register&datetime=2026-01-04T10%3A00&duration=30'), undefined);
  assert.equal(await f.sendPostback('salon-b', 'cross-3', 'U_STAFF_A', 'action=admin_toggle_slot&slotId=slot-20260103-1000&blocked=1&date=2026-01-03'), undefined);
  assert.equal(await f.sendPostback('salon-b', 'cross-4', 'U_STAFF_A', 'action=admin_cancel_slot&slotId=slot-20260103-1000&date=2026-01-03'), undefined);
  assert.equal(await f.sendText('default', 'cross-5', 'U_STAFF_A', '管理'), undefined);

  assert.equal(f.replies.size, 0);
  assert.equal((await f.store.listSlotsByDate('salon-a', '2026-01-04')).length, 0);
  assert.equal((await f.store.getSlot('salon-a', 'slot-20260103-1000')).status, 'open');
  assert.equal((await f.store.getMenu('salon-a', 'menu-cut')).active, true);
  assert.equal((await f.store.listMenus('salon-a')).length, 1);
  assert.equal((await f.store.listSlotsByDate('salon-b', '2026-01-04')).length, 0);
  assert.equal((await f.store.getSlot('salon-b', 'slot-20260103-1000')).status, 'open');
});

test('renders button+calendar top admin menu, redirects legacy slot help, and no longer handles hand-typed 枠追加', async (t) => {
  const f = createFixture(t, {
    staffEnv: {
      LINE_STAFF_USER_IDS: 'U_DEFAULT_STAFF',
      LINE_TENANT_STAFF_USER_IDS_SALON_A: 'U_STAFF_A',
    },
  });

  assert.equal(isStoreAdminEvent({ eventType: 'message', text: '枠追加 2026-01-03 10:00' }), false);
  assert.equal(isStoreAdminEvent({ eventType: 'message', text: '管理' }), true);
  assert.equal(isStoreAdminEvent({ eventType: 'message', text: 'メニュー追加 カット 45' }), true);

  const card = await f.sendText('salon-a', 'top-1', 'U_STAFF_A', '  管理　');
  const { buttons } = validateFlex(card);
  assert.equal(buttons.length, 4);
  assert.equal(buttons[0].type, 'datetimepicker');
  assert.equal(buttons[0].mode, 'datetime');
  assert.equal(buttons[0].data, 'action=admin_slot_pick_datetime');
  assert.equal(buttons[0].min, '2026-01-02T00:01');
  assert.equal(buttons[0].initial, '2026-01-02T01:01');
  assert.equal(buttons[1].type, 'datetimepicker');
  assert.equal(buttons[1].mode, 'date');
  assert.equal(buttons[1].data, 'action=admin_daily_summary');
  assert.equal(buttons[2].type, 'datetimepicker');
  assert.equal(buttons[2].mode, 'date');
  assert.equal(buttons[2].data, 'action=admin_list_slots');
  assert.equal(buttons[3].type, 'postback');
  assert.equal(buttons[3].data, 'action=admin_list_menus');

  // Legacy help postback redirects to calendar datetimepicker (no hand-typed syntax)
  const help = await f.sendPostback('salon-a', 'help-1', 'U_STAFF_A', 'action=admin_slot_help');
  const { buttons: helpButtons, texts: helpTexts } = validateFlex(help);
  assert.equal(helpButtons[0].type, 'datetimepicker');
  assert.equal(helpButtons[0].mode, 'datetime');
  assert.equal(helpButtons[0].data, 'action=admin_slot_pick_datetime');
  assert.equal(helpTexts.join('\n').includes('枠追加'), false);

  // Hand-typed 枠追加 does not register any slot
  await f.sendText('salon-a', 'legacy-text', 'U_STAFF_A', '枠追加 2026-01-03 10:00');
  assert.equal((await f.store.listSlotsByDate('salon-a', '2026-01-03')).length, 0);

  const defaultCard = await f.sendText('default', 'top-default', 'U_DEFAULT_STAFF', '管理');
  assert.equal(validateFlex(defaultCard).buttons.length, 4);
});

test('registers cancellation slot via calendar picker -> duration -> confirm and triggers onSlotCreated with autoCloseAt', async () => {
  const h = createDirectHarness();

  // Step 0: Reject datetime within 1 hour of now (now is 2026-01-02 00:01 JST)
  const tooClose = await h.invoke('salon-a', {
    eventType: 'postback',
    userId: 'U_STAFF_A',
    postbackData: 'action=admin_slot_pick_datetime',
    postbackDatetime: '2026-01-02T00:30',
  });
  const { buttons: retryBtns, texts: retryTexts } = validateFlex(tooClose);
  assert.match(retryTexts.join('\n'), /1時間前/);
  assert.equal(retryBtns[0].type, 'datetimepicker');
  assert.equal(h.slotCreatedEvents.length, 0);

  // Step 1: Pick valid datetime (2026-01-03 14:30 JST)
  const durationMsg = await h.invoke('salon-a', {
    eventType: 'postback',
    userId: 'U_STAFF_A',
    postbackData: 'action=admin_slot_pick_datetime',
    postbackDatetime: '2026-01-03T14:30',
  });
  const { buttons: durBtns, texts: durTexts } = validateFlex(durationMsg);
  assert.match(durTexts.join('\n'), /2026-01-03 14:30/);
  const dur60Btn = durBtns.find((b) => b.label === '60分');
  assert.ok(dur60Btn);

  const stateAfterDatetime = await h.store.getConversationState('salon-a', 'U_STAFF_A');
  assert.equal(stateAfterDatetime.flow, 'staff_slot_register');
  assert.equal(stateAfterDatetime.step, 'select_duration');
  assert.equal(stateAfterDatetime.data.slotDatetime, '2026-01-03T14:30');

  // Step 2: Pick duration 60m -> confirmation card with auto-close time (13:30)
  const confirmMsg = await h.invoke('salon-a', {
    eventType: 'postback',
    userId: 'U_STAFF_A',
    postbackData: dur60Btn.data,
  });
  const { buttons: confBtns, texts: confTexts } = validateFlex(confirmMsg);
  assert.match(confTexts.join('\n'), /1\/3 14:30〜15:30（60分）/);
  assert.match(confTexts.join('\n'), /2026-01-03 13:30（開始1時間前）/);
  const confirmBtn = confBtns.find((b) => b.label === '登録を確定する');
  assert.ok(confirmBtn);

  const stateAfterDuration = await h.store.getConversationState('salon-a', 'U_STAFF_A');
  assert.equal(stateAfterDuration.step, 'confirm');
  assert.equal(stateAfterDuration.data.durationMinutes, 60);

  // Step 3: Confirm registration -> creates slot, clears conversation state, triggers onSlotCreated
  const doneMsg = await h.invoke('salon-a', {
    eventType: 'postback',
    userId: 'U_STAFF_A',
    postbackData: confirmBtn.data,
  });
  const { buttons: doneBtns, texts: doneTexts } = validateFlex(doneMsg);
  assert.match(doneTexts.join('\n'), /キャンセル枠を登録しました/);
  assert.match(doneTexts.join('\n'), /1\/3 14:30〜15:30（60分）/);
  assert.match(doneTexts.join('\n'), /2026-01-03 13:30（開始1時間前）/);
  assert.ok(doneBtns.some((b) => b.label === '募集の取り消し' && b.data.includes('slot-20260103-1430')));

  assert.equal(await h.store.getConversationState('salon-a', 'U_STAFF_A'), undefined);
  const stored = await h.store.getSlot('salon-a', 'slot-20260103-1430');
  assert.equal(stored.status, 'open');
  assert.equal(stored.durationMinutes, 60);
  assert.equal(stored.startAt.toISOString(), '2026-01-03T05:30:00.000Z');

  assert.equal(h.slotCreatedEvents.length, 1);
  assert.equal(h.slotCreatedEvents[0].tenantId, 'salon-a');
  assert.equal(h.slotCreatedEvents[0].slotId, 'slot-20260103-1430');
  assert.equal(h.slotCreatedEvents[0].startAt.toISOString(), '2026-01-03T05:30:00.000Z');
  assert.equal(h.slotCreatedEvents[0].durationMinutes, 60);
  assert.equal(h.slotCreatedEvents[0].autoCloseAt.toISOString(), '2026-01-03T04:30:00.000Z');

  // Re-submitting same slot confirmation returns already-registered notice without firing onSlotCreated again
  const dupMsg = await h.invoke('salon-a', {
    eventType: 'postback',
    userId: 'U_STAFF_A',
    postbackData: confirmBtn.data,
  });
  assert.match(validateFlex(dupMsg).texts.join('\n'), /すでに登録されています/);
  assert.equal(h.slotCreatedEvents.length, 1);

  // ConversationState fallback on confirm (when postback omits datetime/duration params)
  await h.invoke('salon-a', {
    eventType: 'postback',
    userId: 'U_STAFF_A',
    postbackData: 'action=admin_slot_pick_datetime',
    postbackDatetime: '2026-01-04T15:00',
  });
  await h.invoke('salon-a', {
    eventType: 'postback',
    userId: 'U_STAFF_A',
    postbackData: 'action=admin_slot_pick_duration&duration=45',
  });
  const fallbackDone = await h.invoke('salon-a', {
    eventType: 'postback',
    userId: 'U_STAFF_A',
    postbackData: 'action=admin_slot_confirm_register',
  });
  assert.match(validateFlex(fallbackDone).texts.join('\n'), /キャンセル枠を登録しました/);
  assert.equal((await h.store.getSlot('salon-a', 'slot-20260104-1500')).durationMinutes, 45);
  assert.equal(h.slotCreatedEvents.length, 2);

  // Cancel registration flow clears ConversationState and creates no slot
  await h.invoke('salon-a', {
    eventType: 'postback',
    userId: 'U_STAFF_A',
    postbackData: 'action=admin_slot_pick_datetime',
    postbackDatetime: '2026-01-05T11:00',
  });
  const cancelledText = await h.invoke('salon-a', {
    eventType: 'postback',
    userId: 'U_STAFF_A',
    postbackData: 'action=admin_slot_cancel_register',
  });
  assert.equal(cancelledText.type, 'text');
  assert.match(cancelledText.text, /中止しました/);
  assert.equal(await h.store.getConversationState('salon-a', 'U_STAFF_A'), undefined);
  assert.equal((await h.store.listSlotsByDate('salon-a', '2026-01-05')).length, 0);

  // Rejects confirm when clock advances within 1 hour of startAt
  let clock = new Date('2026-01-03T00:00:00Z'); // 09:00 JST
  const timedHarness = createDirectHarness({ currentNow: () => clock });
  await timedHarness.invoke('salon-a', {
    eventType: 'postback',
    userId: 'U_STAFF_A',
    postbackData: 'action=admin_slot_pick_datetime',
    postbackDatetime: '2026-01-03T10:30',
  });
  const timedConf = await timedHarness.invoke('salon-a', {
    eventType: 'postback',
    userId: 'U_STAFF_A',
    postbackData: 'action=admin_slot_pick_duration&datetime=2026-01-03T10%3A30&duration=30',
  });
  const timedConfirmBtn = validateFlex(timedConf).buttons.find((b) => b.label === '登録を確定する');
  clock = new Date('2026-01-03T00:31:00Z'); // 09:31 JST -> 59m before 10:30 JST
  const expiredConfirm = await timedHarness.invoke('salon-a', {
    eventType: 'postback',
    userId: 'U_STAFF_A',
    postbackData: timedConfirmBtn.data,
  });
  assert.match(validateFlex(expiredConfirm).texts.join('\n'), /1時間前/);
  assert.equal(timedHarness.slotCreatedEvents.length, 0);
  assert.equal(await timedHarness.store.getSlot('salon-a', 'slot-20260103-1030'), undefined);
});

test('cancels slot recruitment via button, closes slot, notifies all applicants without PII in error logs, and is idempotent', async () => {
  const h = createDirectHarness();
  await h.store.createSlot('salon-a', 'slot-20260103-1000', {
    startAt: new Date('2026-01-03T01:00:00Z'), durationMinutes: 60,
  });
  await h.store.createSlot('salon-a', 'slot-20260103-1200', {
    startAt: new Date('2026-01-03T03:00:00Z'), durationMinutes: 30,
  });

  // 3 applicants: app-1 rejected, app-2 reviewing, app-3 queued
  await h.store.submitApplication('salon-a', {
    applicationId: 'app-1',
    slotId: 'slot-20260103-1000',
    userId: 'U_SECRET_USER_1',
    customerName: '機密太郎',
    visitType: 'returning',
    freeTextMenu: '秘密の施術メモ',
  });
  await h.store.submitApplication('salon-a', {
    applicationId: 'app-2',
    slotId: 'slot-20260103-1000',
    userId: 'U_SECRET_USER_2',
    customerName: '機密花子',
    visitType: 'new',
    freeTextMenu: 'カット',
  });
  await h.store.submitApplication('salon-a', {
    applicationId: 'app-3',
    slotId: 'slot-20260103-1000',
    userId: 'U_SECRET_USER_3',
    customerName: '機密次郎',
    visitType: 'returning',
    freeTextMenu: 'カラー',
  });
  await h.store.rejectApplication('salon-a', { slotId: 'slot-20260103-1000', applicationId: 'app-1' });

  // Slot list renders 「募集の取り消し」 button
  const listMsg = await h.invoke('salon-a', {
    eventType: 'postback',
    userId: 'U_STAFF_A',
    postbackData: 'action=admin_list_slots',
    postbackDate: '2026-01-03',
  });
  const { buttons: listBtns } = validateFlex(listMsg);
  const cancelFlowBtn = listBtns.find((b) => b.label === '募集の取り消し' && b.data.includes('slot-20260103-1000'));
  assert.ok(cancelFlowBtn);

  // Confirm card shows applicant count
  const confirmMsg = await h.invoke('salon-a', {
    eventType: 'postback',
    userId: 'U_STAFF_A',
    postbackData: cancelFlowBtn.data,
  });
  const { buttons: confirmBtns, texts: confirmTexts } = validateFlex(confirmMsg);
  assert.match(confirmTexts.join('\n'), /現在 3 名の応募/);
  const execCancelBtn = confirmBtns.find((b) => b.label === '募集を取り消す');
  assert.ok(execCancelBtn);

  // Simulate push failure for 1 applicant while other 2 succeed; verify no PII in error logs
  h.setPushImplementation(async (tenantId, toUserId, messages, retryKey) => {
    if (toUserId === 'U_SECRET_USER_2') {
      throw new Error('push failed for U_SECRET_USER_2 機密花子');
    }
    h.pushes.push({ tenantId, toUserId, messages, retryKey });
  });

  const doneMsg = await h.invoke('salon-a', {
    eventType: 'postback',
    userId: 'U_STAFF_A',
    postbackData: execCancelBtn.data,
  });
  const { texts: doneTexts } = validateFlex(doneMsg);
  assert.match(doneTexts.join('\n'), /募集を取り消しました/);
  assert.match(doneTexts.join('\n'), /3名中2名/);

  // Slot and applications updated in store
  const closedSlot = await h.store.getSlot('salon-a', 'slot-20260103-1000');
  assert.equal(closedSlot.status, 'closed');
  assert.equal(closedSlot.closedReason, 'staff_cancelled');
  const appsAfter = await h.store.listApplicationsBySlot('salon-a', 'slot-20260103-1000');
  assert.deepEqual(appsAfter.map((a) => a.status), ['rejected', 'closed', 'closed']);

  // Pushes sent to non-failing applicants with recruitment-closed / 埋まりました wording & UUID retry keys
  assert.equal(h.pushes.length, 2);
  assert.deepEqual(h.pushes.map((p) => p.toUserId).sort(), ['U_SECRET_USER_1', 'U_SECRET_USER_3']);
  for (const push of h.pushes) {
    assert.match(push.messages[0].text, /埋まりました/);
    assert.match(push.messages[0].text, /募集を終了/);
    assert.match(push.retryKey, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  }
  assert.equal(h.slotCancelledEvents.length, 1);
  assert.equal(h.slotCancelledEvents[0].reason, 'staff_cancelled');

  // Error log must NOT contain userId, customerName, or freeTextMenu
  assert.equal(h.errorLogs.length, 1);
  assert.equal(h.errorLogs[0].includes('U_SECRET_USER'), false);
  assert.equal(h.errorLogs[0].includes('機密'), false);
  assert.equal(h.errorLogs[0].includes('秘密'), false);

  // Re-clicking cancel is idempotent and sends no duplicate pushes
  const dupCancelMsg = await h.invoke('salon-a', {
    eventType: 'postback',
    userId: 'U_STAFF_A',
    postbackData: execCancelBtn.data,
  });
  assert.match(validateFlex(dupCancelMsg).texts.join('\n'), /すでに募集終了/);
  assert.equal(h.pushes.length, 2);
  assert.equal(h.slotCancelledEvents.length, 1);

  // Toggling closed slot is rejected clearly
  const toggleClosed = await h.invoke('salon-a', {
    eventType: 'postback',
    userId: 'U_STAFF_A',
    postbackData: 'action=admin_toggle_slot&slotId=slot-20260103-1000&blocked=0&date=2026-01-03',
  });
  assert.match(validateFlex(toggleClosed).texts.join('\n'), /募集終了しているため/);

  // Approved/reserved slot cannot be cancelled
  await h.store.submitApplication('salon-a', {
    applicationId: 'app-approved',
    slotId: 'slot-20260103-1200',
    userId: 'U_APPROVED',
    customerName: '確定花子',
    visitType: 'returning',
    freeTextMenu: 'カット',
  });
  await h.store.approveApplication('salon-a', { slotId: 'slot-20260103-1200', applicationId: 'app-approved' });
  const reservedCancel = await h.invoke('salon-a', {
    eventType: 'postback',
    userId: 'U_STAFF_A',
    postbackData: 'action=admin_cancel_slot&slotId=slot-20260103-1200&date=2026-01-03',
  });
  assert.match(validateFlex(reservedCancel).texts.join('\n'), /確定済みのため、募集を取り消せません/);
});

test('shows daily slot, application, auto-closed, and waitlist summary without reservations', async (t) => {
  const f = createFixture(t, {
    staffEnv: { LINE_TENANT_STAFF_USER_IDS_SALON_A: 'U_STAFF_A' },
  });
  await f.store.createSlot('salon-a', 'slot-20260103-0900', {
    startAt: new Date('2026-01-03T00:00:00Z'), durationMinutes: 60,
  });
  await f.store.createSlot('salon-a', 'slot-20260103-1000', {
    startAt: new Date('2026-01-03T01:00:00Z'), durationMinutes: 60,
  });
  await f.store.createSlot('salon-a', 'slot-20260103-1100', {
    startAt: new Date('2026-01-03T02:00:00Z'), durationMinutes: 45,
  });
  await f.store.createSlot('salon-a', 'slot-20260103-1300', {
    startAt: new Date('2026-01-03T04:00:00Z'), durationMinutes: 30,
  });

  // 09:00 -> approved (reserved)
  await f.store.submitApplication('salon-a', {
    applicationId: 'app-r1',
    slotId: 'slot-20260103-0900',
    userId: 'U_CUST_1',
    customerName: '山田太郎',
    visitType: 'returning',
    freeTextMenu: 'カット',
  });
  await f.store.approveApplication('salon-a', { slotId: 'slot-20260103-0900', applicationId: 'app-r1' });

  // 10:00 -> open with 2 active applications (1 reviewing, 1 queued)
  await f.store.submitApplication('salon-a', {
    applicationId: 'app-o1',
    slotId: 'slot-20260103-1000',
    userId: 'U_CUST_2',
    customerName: '佐藤花子',
    visitType: 'new',
    freeTextMenu: 'カラー',
  });
  await f.store.submitApplication('salon-a', {
    applicationId: 'app-o2',
    slotId: 'slot-20260103-1000',
    userId: 'U_CUST_3',
    customerName: '高橋次郎',
    visitType: 'returning',
    freeTextMenu: 'パーマ',
  });

  // 11:00 -> blocked
  await f.store.setSlotBlocked('salon-a', 'slot-20260103-1100', true);

  // 13:00 -> auto_closed (1 hour before start with no winner)
  await f.store.closeSlot('salon-a', { slotId: 'slot-20260103-1300', reason: 'auto_closed' });

  // 2 waiting waitlists (including free-text)
  await f.store.createWaitlist('salon-a', 'w-1', { targetDate: '2026-01-03', userId: 'U_W1', freeTextMenu: 'カット' });
  await f.store.createWaitlist('salon-a', 'w-2', { targetDate: '2026-01-03', userId: 'U_W2', freeTextMenu: 'カラー' });

  const summaryMsg = await f.sendPostback('salon-a', 'sum-1', 'U_STAFF_A', 'action=admin_daily_summary', '2026-01-03');
  const { buttons, texts } = validateFlex(summaryMsg);
  const fullText = texts.join('\n');
  assert.match(fullText, /2026-01-03 の枠・応募・待機状況/);
  assert.match(fullText, /募集中：1件 \/ 確定済：1件/);
  assert.match(fullText, /停止中：1件 \/ 募集終了：1件/);
  assert.match(fullText, /応募（確認中\/待機）：1件 \/ 1件/);
  assert.match(fullText, /キャンセル待ち：2件/);
  assert.match(fullText, /09:00 \(60分\) 確定済/);
  assert.match(fullText, /10:00 \(60分\) 募集中（応募2件）/);
  assert.match(fullText, /11:00 \(45分\) 停止中/);
  assert.match(fullText, /13:00 \(30分\) 自動締切/);
  assert.ok(buttons.some((b) => b.data === 'action=admin_list_slots&date=2026-01-03'));
  assert.ok(buttons.some((b) => b.type === 'datetimepicker' && b.data === 'action=admin_slot_pick_datetime'));

  // Auto-closed staff notification wording alignment
  assert.match(
    formatSlotAutoClosedStaffMessage({ startAt: new Date('2026-01-03T04:00:00Z'), durationMinutes: 30 }),
    /誰も決まらず募集が終わりました/,
  );

  // Empty day summary
  const emptySummary = await f.sendPostback('salon-a', 'sum-2', 'U_STAFF_A', 'action=admin_daily_summary', '2026-01-09');
  assert.match(validateFlex(emptySummary).texts.join('\n'), /登録されているキャンセル枠はありません/);
});

test('lists slots with carousel pagination, toggles open/blocked slots, and protects reserved and closed slots', async (t) => {
  const f = createFixture(t, {
    staffEnv: { LINE_TENANT_STAFF_USER_IDS_SALON_A: 'U_STAFF_A' },
  });

  // Empty day -> Flex prompt with calendar registration button (no hand-typed syntax)
  const emptyMsg = await f.sendPostback('salon-a', 'ls-empty', 'U_STAFF_A', 'action=admin_list_slots', '2026-01-05');
  const { buttons: emptyBtns, texts: emptyTexts } = validateFlex(emptyMsg);
  assert.match(emptyTexts.join('\n'), /キャンセル枠はありません/);
  assert.equal(emptyTexts.join('\n').includes('枠追加'), false);
  assert.equal(emptyBtns[0].type, 'datetimepicker');
  assert.equal(emptyBtns[0].mode, 'datetime');

  // 4 slots: open, open, reserved, auto_closed
  await f.store.createSlot('salon-a', 'slot-20260103-1000', { startAt: new Date('2026-01-03T01:00:00Z'), durationMinutes: 30 });
  await f.store.createSlot('salon-a', 'slot-20260103-1030', { startAt: new Date('2026-01-03T01:30:00Z'), durationMinutes: 30 });
  await f.store.createSlot('salon-a', 'slot-20260103-1100', { startAt: new Date('2026-01-03T02:00:00Z'), durationMinutes: 30 });
  await f.store.createSlot('salon-a', 'slot-20260103-1130', { startAt: new Date('2026-01-03T02:30:00Z'), durationMinutes: 30 });
  await f.store.submitApplication('salon-a', {
    applicationId: 'app-lock',
    slotId: 'slot-20260103-1100',
    userId: 'U_CUST_1',
    customerName: '確定テスト',
    visitType: 'new',
    freeTextMenu: 'カット',
  });
  await f.store.approveApplication('salon-a', { slotId: 'slot-20260103-1100', applicationId: 'app-lock' });
  await f.store.closeSlot('salon-a', { slotId: 'slot-20260103-1130', reason: 'auto_closed' });

  const list1 = await f.sendPostback('salon-a', 'ls-1', 'U_STAFF_A', 'action=admin_list_slots', '2026-01-03');
  const { buttons: btns1, texts: texts1 } = validateFlex(list1);
  assert.equal(list1.contents.type, 'bubble');
  // 2 open slots * 2 buttons (停止する + 募集の取り消し) = 4 buttons; reserved and closed have 0 buttons
  assert.equal(btns1.length, 4);
  assert.ok(texts1.some((line) => line.includes('11:00') && line.includes('確定済')));
  assert.ok(texts1.some((line) => line.includes('11:30') && line.includes('自動締切')));
  const stopBtn = btns1.find((b) => b.label === '停止する' && b.data.includes('slot-20260103-1000'));
  assert.ok(stopBtn);

  // Block open slot
  const blockedRes = await f.sendPostback('salon-a', 'tg-1', 'U_STAFF_A', stopBtn.data);
  const { buttons: blockedBtns, texts: blockedTexts } = validateFlex(blockedRes);
  assert.match(blockedTexts.join('\n'), /停止しました/);
  assert.equal(blockedBtns[0].data, 'action=admin_list_slots&date=2026-01-03');
  assert.equal((await f.store.getSlot('salon-a', 'slot-20260103-1000')).status, 'blocked');

  // Re-list and resume blocked slot
  const list2 = await f.sendPostback('salon-a', 'ls-2', 'U_STAFF_A', blockedBtns[0].data);
  const { buttons: btns2 } = validateFlex(list2);
  const resumeBtn = btns2.find((b) => b.label === '再開する' && b.data.includes('slot-20260103-1000'));
  assert.ok(resumeBtn);

  const resumedRes = await f.sendPostback('salon-a', 'tg-2', 'U_STAFF_A', resumeBtn.data);
  assert.match(validateFlex(resumedRes).texts.join('\n'), /再開しました/);
  assert.equal((await f.store.getSlot('salon-a', 'slot-20260103-1000')).status, 'open');

  // Direct toggle against reserved and closed slots are rejected
  const reservedToggle = await f.sendPostback(
    'salon-a', 'tg-res', 'U_STAFF_A',
    'action=admin_toggle_slot&slotId=slot-20260103-1100&blocked=1&date=2026-01-03',
  );
  assert.match(validateFlex(reservedToggle).texts.join('\n'), /確定済みのため/);
  assert.equal((await f.store.getSlot('salon-a', 'slot-20260103-1100')).status, 'reserved');

  const closedToggle = await f.sendPostback(
    'salon-a', 'tg-closed', 'U_STAFF_A',
    'action=admin_toggle_slot&slotId=slot-20260103-1130&blocked=0&date=2026-01-03',
  );
  assert.match(validateFlex(closedToggle).texts.join('\n'), /募集終了しているため/);
  assert.equal((await f.store.getSlot('salon-a', 'slot-20260103-1130')).status, 'closed');

  // Carousel pagination for >12 slots and cap at 24 slots (still < 30KB)
  for (let i = 0; i < 26; i++) {
    const minutes = 9 * 60 + i * 30;
    const hh = String(Math.floor(minutes / 60)).padStart(2, '0');
    const mm = String(minutes % 60).padStart(2, '0');
    await f.store.createSlot('salon-a', `slot-20260106-${hh}${mm}`, {
      startAt: new Date(Date.UTC(2026, 0, 6, Math.floor(minutes / 60) - 9, minutes % 60)),
      durationMinutes: 30,
    });
  }
  const manyMsg = await f.sendPostback('salon-a', 'ls-many', 'U_STAFF_A', 'action=admin_list_slots', '2026-01-06');
  const { buttons: manyBtns, texts: manyTexts } = validateFlex(manyMsg);
  assert.equal(manyMsg.contents.type, 'carousel');
  assert.equal(manyMsg.contents.contents.length, 2);
  assert.equal(manyBtns.length, 48); // 24 slots * 2 buttons each
  assert.ok(manyTexts.some((text) => text.includes('全26件中 先頭24件を表示')));
});

test('manages menus with free-text empty guidance, idempotent retry on same eventId, toggle, and 20-item cap', async (t) => {
  const f = createFixture(t, {
    staffEnv: { LINE_TENANT_STAFF_USER_IDS_SALON_A: 'U_STAFF_A' },
  });

  // 0 menus -> explains free-text specification (no DEFAULT_MENU_NAME) and add syntax
  const emptyMenus = await f.sendPostback('salon-a', 'm-empty', 'U_STAFF_A', 'action=admin_list_menus');
  assert.equal(emptyMenus.type, 'text');
  assert.match(emptyMenus.text, /自由記述/);
  assert.equal(emptyMenus.text.includes('通常予約（30分）'), false);
  assert.match(emptyMenus.text, /メニュー追加 <メニュー名> <所要分>/);

  // Add menu with half-width spaces and full-width spaces + space in name
  const add1 = await f.sendText('salon-a', 'm-add-1', 'U_STAFF_A', 'メニュー追加 カット 45');
  assert.match(add1.text, /カット.*45分.*追加しました/);
  const add2 = await f.sendText('salon-a', 'm-add-2', 'U_STAFF_A', 'メニュー追加　カラー トリートメント　90');
  assert.match(add2.text, /カラー トリートメント.*90分.*追加しました/);

  // Idempotency test: invoke storeAdminLine handler directly twice with same eventId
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

test('supports end-to-end webhook datetimepicker registration and enforces tenant isolation', async (t) => {
  const f = createFixture(t, {
    staffEnv: {
      LINE_TENANT_STAFF_USER_IDS_SALON_A: 'U_STAFF_A',
      LINE_TENANT_STAFF_USER_IDS_SALON_B: 'U_STAFF_B',
    },
  });

  // Staff A registers a cancellation slot end-to-end through webhook -> line-worker
  const durCard = await f.sendPostback('salon-a', 'e2e-1', 'U_STAFF_A', 'action=admin_slot_pick_datetime', {
    datetime: '2026-01-03T10:00',
  });
  const dur30Btn = validateFlex(durCard).buttons.find((b) => b.label === '30分');
  const confCard = await f.sendPostback('salon-a', 'e2e-2', 'U_STAFF_A', dur30Btn.data);
  const confirmBtn = validateFlex(confCard).buttons.find((b) => b.label === '登録を確定する');
  const doneCard = await f.sendPostback('salon-a', 'e2e-3', 'U_STAFF_A', confirmBtn.data);
  assert.match(validateFlex(doneCard).texts.join('\n'), /キャンセル枠を登録しました/);

  // Staff A adds menus and pauses one
  await f.sendText('salon-a', 'setup-menu-1', 'U_STAFF_A', 'メニュー追加 カット 30');
  await f.sendText('salon-a', 'setup-menu-2', 'U_STAFF_A', 'メニュー追加 休止メニュー 30');
  const menus = await f.store.listMenus('salon-a');
  const paused = menus.find((m) => m.name === '休止メニュー');
  await f.sendPostback('salon-a', 'pause-m', 'U_STAFF_A', `action=admin_toggle_menu&menuId=${paused.id}&active=0`);

  // Tenant B has completely separate slots and menus
  const summaryB = await f.sendPostback('salon-b', 'b-sum', 'U_STAFF_B', 'action=admin_daily_summary', '2026-01-03');
  assert.match(validateFlex(summaryB).texts.join('\n'), /募集中：0件 \/ 確定済：0件/);
  const menusB = await f.sendPostback('salon-b', 'b-menus', 'U_STAFF_B', 'action=admin_list_menus');
  assert.match(menusB.text, /自由記述/);
});
