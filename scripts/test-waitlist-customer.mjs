import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import test from 'node:test';
import { createInMemoryFirestoreAdapter } from '../dist/data/firestore-adapter.js';
import { CONVERSATION_STATE_TTL_MS } from '../dist/data/types.js';
import { lineReceiptTaskId } from '../dist/line-receipt.js';
import { createReceiptHandler } from '../dist/routes/line-receipt.js';
import { createWebhook } from '../dist/routes/webhook.js';
import {
  createWaitlistCustomer,
  isWaitlistCustomerEvent,
  WAITLIST_MANAGE_ACTION,
  WAITLIST_REGISTER_ACTION,
} from '../dist/services/waitlist-customer.js';
import {
  WAITLIST_MANAGE_POSTBACK_DATA,
  WAITLIST_REGISTER_POSTBACK_DATA,
} from './richmenu/template.mjs';

const BASE_NOW = new Date('2026-01-01T15:01:00Z'); // 2026-01-02 00:01 JST
const TODAY_JST = '2026-01-02';
const MAX_DATE_JST = '2026-02-01';
const TENANT_A = 'salon-a';
const TENANT_B = 'salon-b';
const QUEUE = 'fixture-waitlist-customer';

function collectButtons(node, out = []) {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const item of node) collectButtons(item, out);
    return out;
  }
  if (node.type === 'button' && node.action) {
    out.push(node.action);
  }
  if (node.contents) collectButtons(node.contents, out);
  if (node.body) collectButtons(node.body, out);
  if (node.header) collectButtons(node.header, out);
  if (node.footer) collectButtons(node.footer, out);
  return out;
}

function collectTexts(node, out = []) {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const item of node) collectTexts(item, out);
    return out;
  }
  if (node.type === 'text' && typeof node.text === 'string') {
    out.push(node.text);
  }
  if (node.contents) collectTexts(node.contents, out);
  if (node.body) collectTexts(node.body, out);
  if (node.header) collectTexts(node.header, out);
  if (node.footer) collectTexts(node.footer, out);
  return out;
}

function inspectFlex(message) {
  assert.equal(message.type, 'flex');
  assert.equal(typeof message.altText, 'string');
  assert.ok(message.altText.length > 0 && message.altText.length <= 400);
  const serialized = JSON.stringify(message.contents);
  assert.ok(Buffer.byteLength(serialized, 'utf8') < 30_000, 'Flex JSON must be under 30KB');
  const buttons = collectButtons(message.contents);
  for (const action of buttons) {
    assert.equal(typeof action.label, 'string');
    assert.ok(action.label.length > 0 && action.label.length <= 20, `label too long: ${action.label}`);
    assert.ok(!/[\uD800-\uDBFF]$/.test(action.label), 'must not split surrogate pair');
    if (action.data !== undefined) {
      assert.ok(Buffer.byteLength(action.data, 'utf8') <= 300, `data too long: ${action.data}`);
    }
  }
  const texts = collectTexts(message.contents);
  for (const t of texts) {
    assert.ok(t.length > 0, 'Flex text node must not be empty');
  }
  return { buttons, texts, allText: texts.join('\n') };
}

function createFixture({ initialNow = BASE_NOW } = {}) {
  let clock = new Date(initialNow);
  const store = createInMemoryFirestoreAdapter(() => clock);
  const replies = [];
  const repliesByToken = new Map();
  const service = createWaitlistCustomer({
    getStore: () => store,
    replyMessage: async (tenantId, replyToken, messages) => {
      const entry = { tenantId, replyToken, messages };
      replies.push(entry);
      const list = repliesByToken.get(replyToken) ?? [];
      list.push(entry);
      repliesByToken.set(replyToken, list);
    },
    now: () => clock,
  });

  let seq = 0;
  async function sendPostback(tenantId, userId, postbackData, { postbackDate, eventId } = {}) {
    const id = eventId ?? `evt-${++seq}`;
    const replyToken = `reply-${id}`;
    const handled = await service.handleEvent(
      {
        eventType: 'postback',
        userId,
        replyToken,
        postbackData,
        ...(postbackDate !== undefined ? { postbackDate } : {}),
      },
      { tenantId, eventId: id },
    );
    const sent = repliesByToken.get(replyToken) ?? [];
    return { handled, message: sent[0]?.messages[0], sent, eventId: id };
  }

  async function sendText(tenantId, userId, text, { eventId } = {}) {
    const id = eventId ?? `evt-${++seq}`;
    const replyToken = `reply-${id}`;
    const handled = await service.handleEvent(
      {
        eventType: 'message',
        userId,
        replyToken,
        ...(text !== undefined ? { text } : {}),
      },
      { tenantId, eventId: id },
    );
    const sent = repliesByToken.get(replyToken) ?? [];
    return { handled, message: sent[0]?.messages[0], sent, eventId: id };
  }

  return {
    store,
    service,
    replies,
    getClock: () => clock,
    setClock: (next) => { clock = new Date(next); },
    advanceMs: (ms) => { clock = new Date(clock.getTime() + ms); },
    sendPostback,
    sendText,
  };
}

test('rich menu postback action names strictly match #81 template constants', () => {
  assert.equal(`action=${WAITLIST_REGISTER_ACTION}`, WAITLIST_REGISTER_POSTBACK_DATA);
  assert.equal(`action=${WAITLIST_MANAGE_ACTION}`, WAITLIST_MANAGE_POSTBACK_DATA);
  assert.equal(
    isWaitlistCustomerEvent({ eventType: 'postback', postbackData: WAITLIST_REGISTER_POSTBACK_DATA }),
    true,
  );
  assert.equal(
    isWaitlistCustomerEvent({ eventType: 'postback', postbackData: WAITLIST_MANAGE_POSTBACK_DATA }),
    true,
  );
  assert.equal(
    isWaitlistCustomerEvent({ eventType: 'postback', postbackData: 'action=admin_list_menus' }),
    false,
  );
  assert.equal(
    isWaitlistCustomerEvent({ eventType: 'message', text: 'こんにちは' }),
    false,
  );
});

test('menu-registered store: first-time profile flow, waitlist registration, duplicate guard, and 2nd-time reuse', async () => {
  const f = createFixture();
  await f.store.createMenu(TENANT_A, 'cut', { name: 'カット', durationMinutes: 45 });
  await f.store.createMenu(TENANT_A, 'color', { name: 'カラー', durationMinutes: 60 });
  await f.store.createMenu(TENANT_A, 'paused', { name: '休止メニュー', durationMinutes: 30, active: false });

  // 1. Rich menu left button starts initial onboarding -> asks name
  const step0 = await f.sendPostback(TENANT_A, 'u1', WAITLIST_REGISTER_POSTBACK_DATA);
  assert.equal(step0.handled, true);
  const askName = inspectFlex(step0.message);
  assert.match(askName.allText, /お名前/);
  assert.equal((await f.store.getConversationState(TENANT_A, 'u1'))?.step, 'ask_name');

  // Invalid empty / overlong / control-char names are rejected while preserving state
  const emptyName = await f.sendText(TENANT_A, 'u1', '   　 ');
  assert.equal(emptyName.handled, true);
  assert.match(inspectFlex(emptyName.message).allText, /1〜100文字/);
  const longName = await f.sendText(TENANT_A, 'u1', 'あ'.repeat(101));
  assert.match(inspectFlex(longName.message).allText, /1〜100文字/);
  const ctrlName = await f.sendText(TENANT_A, 'u1', '山田\u0007花子');
  assert.match(inspectFlex(ctrlName.message).allText, /1〜100文字/);
  assert.equal((await f.store.getConversationState(TENANT_A, 'u1'))?.step, 'ask_name');

  // 2. Valid name -> branches to menu button selection (only active menus shown)
  const step1 = await f.sendText(TENANT_A, 'u1', '  山田 花子  ');
  assert.equal(step1.handled, true);
  const menuFlex = inspectFlex(step1.message);
  const menuButtons = menuFlex.buttons.filter((b) => b.data.startsWith('action=waitlist_select_menu'));
  assert.deepEqual(
    menuButtons.map((b) => new URLSearchParams(b.data).get('menuId')),
    ['color', 'cut'],
  );
  assert.equal((await f.store.getConversationState(TENANT_A, 'u1'))?.step, 'select_menu');

  // 3. Select menu -> asks 新規/再来
  const cutBtn = menuButtons.find((b) => b.data.includes('menuId=cut'));
  const step2 = await f.sendPostback(TENANT_A, 'u1', cutBtn.data);
  assert.equal(step2.handled, true);
  const visitFlex = inspectFlex(step2.message);
  const visitBtns = visitFlex.buttons.filter((b) => b.data.startsWith('action=waitlist_select_visit_type'));
  assert.deepEqual(
    visitBtns.map((b) => new URLSearchParams(b.data).get('visitType')),
    ['new', 'returning'],
  );

  // 4. Select 新規 -> profile persisted once & date picker returned
  const step3 = await f.sendPostback(TENANT_A, 'u1', visitBtns[0].data);
  assert.equal(step3.handled, true);
  const savedProfile = await f.store.getWaitlistProfile(TENANT_A, 'u1');
  assert.equal(savedProfile?.customerName, '山田 花子');
  assert.equal(savedProfile?.menuId, 'cut');
  assert.equal(savedProfile?.freeTextMenu, undefined);
  assert.equal(savedProfile?.visitType, 'new');

  const dateFlex = inspectFlex(step3.message);
  assert.match(dateFlex.allText, /お名前：山田 花子/);
  assert.match(dateFlex.allText, /メニュー：カット/);
  assert.match(dateFlex.allText, /ご来店：新規/);
  const picker = dateFlex.buttons.find((b) => b.type === 'datetimepicker');
  assert.deepEqual(picker, {
    type: 'datetimepicker',
    label: '希望日を選ぶ',
    data: 'action=waitlist_select_date',
    mode: 'date',
    initial: TODAY_JST,
    min: TODAY_JST,
    max: MAX_DATE_JST,
  });

  // 5. Select date -> registers waitlist and clears conversation state
  const step4 = await f.sendPostback(TENANT_A, 'u1', picker.data, { postbackDate: '2026-01-05' });
  assert.equal(step4.handled, true);
  const doneFlex = inspectFlex(step4.message);
  assert.match(doneFlex.allText, /キャンセル待ちを登録しました/);
  assert.match(doneFlex.allText, /希望日：2026-01-05/);
  assert.match(doneFlex.allText, /メニュー：カット/);
  assert.equal(await f.store.getConversationState(TENANT_A, 'u1'), undefined);

  const waitlists = await f.store.listWaitlistsByUser(TENANT_A, 'u1', { status: 'waiting' });
  assert.equal(waitlists.length, 1);
  assert.equal(waitlists[0].targetDate, '2026-01-05');
  assert.equal(waitlists[0].menuId, 'cut');
  assert.equal(waitlists[0].freeTextMenu, undefined);

  // Confirm compatibility with listMatchingWaitlists
  const matched = await f.store.listMatchingWaitlists(TENANT_A, {
    targetDate: '2026-01-05',
    slotDurationMinutes: 45,
  });
  assert.deepEqual(matched.map((w) => w.userId), ['u1']);

  // 6. Duplicate registration (same date & same menu) prevented, including concurrent double-tap
  const dup = await f.sendPostback(TENANT_A, 'u1', picker.data, { postbackDate: '2026-01-05' });
  assert.match(inspectFlex(dup.message).allText, /すでに登録/);
  assert.equal((await f.store.listWaitlistsByUser(TENANT_A, 'u1', { status: 'waiting' })).length, 1);

  const concurrent = await Promise.all([
    f.sendPostback(TENANT_A, 'u1', picker.data, { postbackDate: '2026-01-06', eventId: 'c1' }),
    f.sendPostback(TENANT_A, 'u1', picker.data, { postbackDate: '2026-01-06', eventId: 'c2' }),
  ]);
  const titles = concurrent.map((r) => inspectFlex(r.message).texts[0]).sort();
  assert.deepEqual(titles, ['すでに登録済みです', 'キャンセル待ちを登録しました'].sort());
  assert.equal((await f.store.listWaitlistsByUser(TENANT_A, 'u1', { status: 'waiting' })).length, 2);

  // 7. 2nd-time tap of rich menu left skips name/menu/visitType and immediately offers profile confirm + date picker
  const secondStart = await f.sendPostback(TENANT_A, 'u1', WAITLIST_REGISTER_POSTBACK_DATA);
  const secondFlex = inspectFlex(secondStart.message);
  assert.match(secondFlex.allText, /お名前：山田 花子/);
  assert.match(secondFlex.allText, /メニュー：カット/);
  assert.match(secondFlex.allText, /ご来店：新規/);
  const secondPicker = secondFlex.buttons.find((b) => b.type === 'datetimepicker');
  assert.ok(secondPicker);
  assert.ok(secondFlex.buttons.some((b) => b.data === 'action=waitlist_edit_profile'));
  assert.equal(await f.store.getConversationState(TENANT_A, 'u1'), undefined);

  const secondReg = await f.sendPostback(TENANT_A, 'u1', secondPicker.data, { postbackDate: '2026-01-10' });
  assert.match(inspectFlex(secondReg.message).allText, /キャンセル待ちを登録しました/);
  assert.equal((await f.store.listWaitlistsByUser(TENANT_A, 'u1', { status: 'waiting' })).length, 3);
});

test('menu-less store: branches to free-text treatment input, persists profile, prevents duplicates, and reuses profile', async () => {
  const f = createFixture();
  // No menus registered in TENANT_B

  // 1. Start -> name -> branches to free-text menu prompt (no menu buttons)
  await f.sendPostback(TENANT_B, 'u-free', WAITLIST_REGISTER_POSTBACK_DATA);
  const afterName = await f.sendText(TENANT_B, 'u-free', '鈴木\n一郎');
  const freePrompt = inspectFlex(afterName.message);
  assert.match(freePrompt.allText, /希望の施術内容/);
  assert.equal(freePrompt.buttons.some((b) => b.data.includes('waitlist_select_menu')), false);
  assert.equal((await f.store.getConversationState(TENANT_B, 'u-free'))?.step, 'ask_free_text_menu');

  // Validation: empty & >200 chars rejected
  const emptyFree = await f.sendText(TENANT_B, 'u-free', '   ');
  assert.match(inspectFlex(emptyFree.message).allText, /1〜200文字/);
  const longFree = await f.sendText(TENANT_B, 'u-free', '髪'.repeat(201));
  assert.match(inspectFlex(longFree.message).allText, /1〜200文字/);

  // 2. Valid free text -> visit type -> save profile -> select date
  const afterFree = await f.sendText(TENANT_B, 'u-free', '前髪カットとカラー相談');
  const visitFlex = inspectFlex(afterFree.message);
  const returningBtn = visitFlex.buttons.find((b) => b.data.includes('visitType=returning'));
  assert.ok(returningBtn);

  const afterVisit = await f.sendPostback(TENANT_B, 'u-free', returningBtn.data);
  const profile = await f.store.getWaitlistProfile(TENANT_B, 'u-free');
  assert.equal(profile?.customerName, '鈴木 一郎');
  assert.equal(profile?.freeTextMenu, '前髪カットとカラー相談');
  assert.equal(profile?.menuId, undefined);
  assert.equal(profile?.visitType, 'returning');

  const dateFlex = inspectFlex(afterVisit.message);
  assert.match(dateFlex.allText, /希望施術：前髪カットとカラー相談/);
  assert.match(dateFlex.allText, /ご来店：再来/);
  const picker = dateFlex.buttons.find((b) => b.type === 'datetimepicker');

  // 3. Concurrent date selection registers exactly once
  const [r1, r2] = await Promise.all([
    f.sendPostback(TENANT_B, 'u-free', picker.data, { postbackDate: '2026-01-08', eventId: 'f1' }),
    f.sendPostback(TENANT_B, 'u-free', picker.data, { postbackDate: '2026-01-08', eventId: 'f2' }),
  ]);
  assert.deepEqual(
    [inspectFlex(r1.message).texts[0], inspectFlex(r2.message).texts[0]].sort(),
    ['すでに登録済みです', 'キャンセル待ちを登録しました'].sort(),
  );

  const list = await f.store.listWaitlistsByUser(TENANT_B, 'u-free', { status: 'waiting' });
  assert.equal(list.length, 1);
  assert.equal(list[0].targetDate, '2026-01-08');
  assert.equal(list[0].freeTextMenu, '前髪カットとカラー相談');
  assert.equal(list[0].menuId, undefined);

  // 4. 2nd registration reuses free-text profile directly
  const second = await f.sendPostback(TENANT_B, 'u-free', WAITLIST_REGISTER_POSTBACK_DATA);
  const secondFlex = inspectFlex(second.message);
  assert.match(secondFlex.allText, /希望施術：前髪カットとカラー相談/);
  const reg2 = await f.sendPostback(TENANT_B, 'u-free', 'action=waitlist_select_date', { postbackDate: '2026-01-09' });
  assert.match(inspectFlex(reg2.message).allText, /キャンセル待ちを登録しました/);
  assert.equal((await f.store.listWaitlistsByUser(TENANT_B, 'u-free', { status: 'waiting' })).length, 2);
});

test('profile editing supports updating name, menu/freeText, and visitType individually and handles store menu changes', async () => {
  const f = createFixture();
  await f.store.createMenu(TENANT_A, 'cut', { name: 'カット', durationMinutes: 45 });
  await f.store.createMenu(TENANT_A, 'color', { name: 'カラー', durationMinutes: 60 });
  await f.store.upsertWaitlistProfile(TENANT_A, 'u1', {
    customerName: '旧 名前',
    visitType: 'new',
    menuId: 'cut',
  });

  // Open profile edit menu
  const editMenu = await f.sendPostback(TENANT_A, 'u1', 'action=waitlist_edit_profile');
  const editFlex = inspectFlex(editMenu.message);
  assert.ok(editFlex.buttons.some((b) => b.data === 'action=waitlist_edit_name'));
  assert.ok(editFlex.buttons.some((b) => b.data === 'action=waitlist_edit_menu'));
  assert.ok(editFlex.buttons.some((b) => b.data === 'action=waitlist_edit_visit_type'));

  // Edit name
  await f.sendPostback(TENANT_A, 'u1', 'action=waitlist_edit_name');
  assert.equal((await f.store.getConversationState(TENANT_A, 'u1'))?.flow, 'waitlist_profile_edit');
  const afterName = await f.sendText(TENANT_A, 'u1', '新 名前');
  assert.match(inspectFlex(afterName.message).allText, /お名前：新 名前/);
  assert.equal((await f.store.getWaitlistProfile(TENANT_A, 'u1'))?.customerName, '新 名前');
  assert.equal((await f.store.getWaitlistProfile(TENANT_A, 'u1'))?.menuId, 'cut');

  // Edit visitType (new -> returning)
  await f.sendPostback(TENANT_A, 'u1', 'action=waitlist_edit_visit_type');
  const afterVisit = await f.sendPostback(TENANT_A, 'u1', 'action=waitlist_select_visit_type&visitType=returning');
  assert.match(inspectFlex(afterVisit.message).allText, /ご来店：再来/);
  assert.equal((await f.store.getWaitlistProfile(TENANT_A, 'u1'))?.visitType, 'returning');

  // Register on 2026-01-05 with 'cut', then switch menu to 'color' and register same date with 'color'
  await f.sendPostback(TENANT_A, 'u1', 'action=waitlist_select_date', { postbackDate: '2026-01-05' });
  await f.sendPostback(TENANT_A, 'u1', 'action=waitlist_edit_menu');
  const afterMenu = await f.sendPostback(TENANT_A, 'u1', 'action=waitlist_select_menu&menuId=color');
  assert.match(inspectFlex(afterMenu.message).allText, /メニュー：カラー/);
  assert.equal((await f.store.getWaitlistProfile(TENANT_A, 'u1'))?.menuId, 'color');

  const regColorSameDay = await f.sendPostback(TENANT_A, 'u1', 'action=waitlist_select_date', { postbackDate: '2026-01-05' });
  assert.match(inspectFlex(regColorSameDay.message).allText, /キャンセル待ちを登録しました/);
  assert.equal((await f.store.listWaitlistsByUser(TENANT_A, 'u1', { status: 'waiting' })).length, 2);

  // Edit freeTextMenu in menu-less store
  await f.store.upsertWaitlistProfile(TENANT_B, 'u2', {
    customerName: '田中 次郎',
    visitType: 'new',
    freeTextMenu: 'カット',
  });
  const editFreeStart = await f.sendPostback(TENANT_B, 'u2', 'action=waitlist_edit_menu');
  assert.match(inspectFlex(editFreeStart.message).allText, /施術内容/);
  const editFreeDone = await f.sendText(TENANT_B, 'u2', 'パーマ相談');
  assert.match(inspectFlex(editFreeDone.message).allText, /希望施術：パーマ相談/);
  assert.equal((await f.store.getWaitlistProfile(TENANT_B, 'u2'))?.freeTextMenu, 'パーマ相談');

  // Store later adds menus -> free-text user is guided to pick a formal menu while keeping name/visitType
  await f.store.createMenu(TENANT_B, 'perm', { name: 'パーマ', durationMinutes: 90 });
  const repair = await f.sendPostback(TENANT_B, 'u2', WAITLIST_REGISTER_POSTBACK_DATA);
  const repairFlex = inspectFlex(repair.message);
  assert.ok(repairFlex.buttons.some((b) => b.data === 'action=waitlist_select_menu&menuId=perm'));
  const repaired = await f.sendPostback(TENANT_B, 'u2', 'action=waitlist_select_menu&menuId=perm');
  assert.match(inspectFlex(repaired.message).allText, /メニュー：パーマ/);
  const migratedProfile = await f.store.getWaitlistProfile(TENANT_B, 'u2');
  assert.equal(migratedProfile?.menuId, 'perm');
  assert.equal(migratedProfile?.freeTextMenu, undefined);
  assert.equal(migratedProfile?.customerName, '田中 次郎');

  // If saved menu is deactivated while another remains active, user is prompted to re-select menu
  await f.store.setMenuActive(TENANT_A, 'color', false);
  const deactivated = await f.sendPostback(TENANT_A, 'u1', WAITLIST_REGISTER_POSTBACK_DATA);
  const deactivatedFlex = inspectFlex(deactivated.message);
  assert.match(deactivatedFlex.allText, /受付対象外/);
  assert.deepEqual(
    deactivatedFlex.buttons.filter((b) => b.data.includes('waitlist_select_menu')).map((b) => b.data),
    ['action=waitlist_select_menu&menuId=cut'],
  );

  // If ALL registered menus become inactive, do NOT fall back to free text
  await f.store.setMenuActive(TENANT_A, 'cut', false);
  const allPaused = await f.sendPostback(TENANT_A, 'u1', WAITLIST_REGISTER_POSTBACK_DATA);
  assert.equal(allPaused.message.type, 'text');
  assert.match(allPaused.message.text, /受付中のメニューはありません/);
  const allPausedNewUser = await f.sendPostback(TENANT_A, 'u-brand-new', WAITLIST_REGISTER_POSTBACK_DATA);
  assert.equal(allPausedNewUser.message.type, 'text');
  assert.match(allPausedNewUser.message.text, /受付中のメニューはありません/);
});

test('manage_waitlist lists active waitlists, cancels entries safely, enforces ownership, and allows re-registration', async () => {
  const f = createFixture();
  await f.store.createMenu(TENANT_A, 'cut', { name: 'カット', durationMinutes: 45 });
  await f.store.upsertWaitlistProfile(TENANT_A, 'u1', {
    customerName: '佐藤 健',
    visitType: 'returning',
    menuId: 'cut',
  });

  // Empty list
  const empty = await f.sendPostback(TENANT_A, 'u1', WAITLIST_MANAGE_POSTBACK_DATA);
  const emptyFlex = inspectFlex(empty.message);
  assert.match(emptyFlex.allText, /登録中のキャンセル待ちはありません/);
  assert.match(emptyFlex.allText, /お名前：佐藤 健/);
  assert.ok(emptyFlex.buttons.some((b) => b.data === WAITLIST_REGISTER_POSTBACK_DATA));

  // Register 2 dates
  await f.sendPostback(TENANT_A, 'u1', 'action=waitlist_select_date', { postbackDate: '2026-01-05', eventId: 'w1' });
  await f.sendPostback(TENANT_A, 'u1', 'action=waitlist_select_date', { postbackDate: '2026-01-07', eventId: 'w2' });

  // List displays both with cancel buttons
  const listRes = await f.sendPostback(TENANT_A, 'u1', WAITLIST_MANAGE_POSTBACK_DATA);
  const listFlex = inspectFlex(listRes.message);
  assert.match(listFlex.allText, /登録中のキャンセル待ち（2件）/);
  assert.match(listFlex.allText, /2026-01-05 \/ カット/);
  assert.match(listFlex.allText, /2026-01-07 \/ カット/);
  const cancelBtns = listFlex.buttons.filter((b) => b.data.startsWith('action=waitlist_cancel_entry'));
  assert.equal(cancelBtns.length, 2);

  // Another user CANNOT cancel u1's waitlist
  const steal = await f.sendPostback(TENANT_A, 'u-attacker', cancelBtns[0].data);
  assert.equal(steal.message.type, 'text');
  assert.match(steal.message.text, /見つかりませんでした/);
  assert.equal((await f.store.listWaitlistsByUser(TENANT_A, 'u1', { status: 'waiting' })).length, 2);

  // Owner cancels first entry -> idempotent on repeat
  const cancelled = await f.sendPostback(TENANT_A, 'u1', cancelBtns[0].data);
  assert.match(inspectFlex(cancelled.message).allText, /キャンセル待ちを解除しました/);
  const repeatCancel = await f.sendPostback(TENANT_A, 'u1', cancelBtns[0].data);
  assert.match(inspectFlex(repeatCancel.message).allText, /すでに解除されています/);
  assert.equal((await f.store.listWaitlistsByUser(TENANT_A, 'u1', { status: 'waiting' })).length, 1);

  // Re-registering the cancelled date now succeeds!
  const rereg = await f.sendPostback(TENANT_A, 'u1', 'action=waitlist_select_date', { postbackDate: '2026-01-05', eventId: 'w3' });
  assert.match(inspectFlex(rereg.message).allText, /キャンセル待ちを登録しました/);
  assert.equal((await f.store.listWaitlistsByUser(TENANT_A, 'u1', { status: 'waiting' })).length, 2);
});

test('strict tenant isolation across profiles, conversation states, menus, and waitlists', async () => {
  const f = createFixture();
  await f.store.createMenu(TENANT_A, 'menu-a', { name: 'A店カット', durationMinutes: 45 });
  // TENANT_B has 0 menus (free-text mode)

  // Same LINE userId interacts with TENANT_A and TENANT_B simultaneously
  await f.sendPostback(TENANT_A, 'u-shared', WAITLIST_REGISTER_POSTBACK_DATA);
  await f.sendText(TENANT_A, 'u-shared', 'A店 太郎');
  // TENANT_B has no conversation state for u-shared yet -> text message ignored
  const unstartedB = await f.sendText(TENANT_B, 'u-shared', '雑談メッセージ');
  assert.equal(unstartedB.handled, false);
  assert.equal(unstartedB.sent.length, 0);

  // Complete registration in TENANT_A
  await f.sendPostback(TENANT_A, 'u-shared', 'action=waitlist_select_menu&menuId=menu-a');
  await f.sendPostback(TENANT_A, 'u-shared', 'action=waitlist_select_visit_type&visitType=new');
  await f.sendPostback(TENANT_A, 'u-shared', 'action=waitlist_select_date', { postbackDate: '2026-01-05', eventId: 'ta-1' });
  const [waitlistA] = await f.store.listWaitlistsByUser(TENANT_A, 'u-shared', { status: 'waiting' });

  // TENANT_B does NOT see TENANT_A's profile -> starts fresh onboarding in free-text mode
  const startB = await f.sendPostback(TENANT_B, 'u-shared', WAITLIST_REGISTER_POSTBACK_DATA);
  assert.match(inspectFlex(startB.message).allText, /初回設定/);
  await f.sendText(TENANT_B, 'u-shared', 'B店 太郎');
  await f.sendText(TENANT_B, 'u-shared', 'B店フリー施術');
  await f.sendPostback(TENANT_B, 'u-shared', 'action=waitlist_select_visit_type&visitType=returning');
  await f.sendPostback(TENANT_B, 'u-shared', 'action=waitlist_select_date', { postbackDate: '2026-01-05', eventId: 'tb-1' });

  // TENANT_B cannot cancel TENANT_A's waitlist
  const crossCancel = await f.sendPostback(TENANT_B, 'u-shared', `action=waitlist_cancel_entry&waitlistId=${waitlistA.id}`);
  assert.match(crossCancel.message.text, /見つかりませんでした/);
  assert.equal((await f.store.listWaitlistsByUser(TENANT_A, 'u-shared', { status: 'waiting' })).length, 1);

  // TENANT_A cannot select TENANT_B's menu even after TENANT_B adds one
  await f.store.createMenu(TENANT_B, 'menu-b', { name: 'B店メニュー', durationMinutes: 30 });
  await f.sendPostback(TENANT_A, 'u-other', WAITLIST_REGISTER_POSTBACK_DATA);
  await f.sendText(TENANT_A, 'u-other', '別ユーザー');
  const crossMenu = await f.sendPostback(TENANT_A, 'u-other', 'action=waitlist_select_menu&menuId=menu-b');
  assert.match(inspectFlex(crossMenu.message).allText, /受付できません/);
});

test('handles conversation state TTL expiry, flow cancel, non-interference with staff flow, invalid dates, and Flex pagination limits', async () => {
  const f = createFixture();
  await f.store.createMenu(TENANT_A, 'cut', { name: 'カット', durationMinutes: 45 });

  // 1. Does NOT touch or consume staff_slot_register conversation state
  await f.store.setConversationState(TENANT_A, 'staff-1', {
    flow: 'staff_slot_register',
    step: 'select_duration',
    data: { slotDatetime: '2026-01-05T14:00' },
  });
  const staffMsg = await f.sendText(TENANT_A, 'staff-1', '60');
  assert.equal(staffMsg.handled, false);
  assert.equal(staffMsg.sent.length, 0);
  assert.equal((await f.store.getConversationState(TENANT_A, 'staff-1'))?.flow, 'staff_slot_register');

  // 2. TTL expiration during onboarding
  await f.sendPostback(TENANT_A, 'u-exp', WAITLIST_REGISTER_POSTBACK_DATA);
  await f.sendText(TENANT_A, 'u-exp', '期限テスト');
  assert.equal((await f.store.getConversationState(TENANT_A, 'u-exp'))?.step, 'select_menu');
  f.advanceMs(CONVERSATION_STATE_TTL_MS);
  const expiredText = await f.sendText(TENANT_A, 'u-exp', 'まだいる？');
  assert.equal(expiredText.handled, false);
  const expiredPostback = await f.sendPostback(TENANT_A, 'u-exp', 'action=waitlist_select_menu&menuId=cut');
  assert.equal(expiredPostback.handled, true);
  assert.match(expiredPostback.message.text, /有効期限が切れました/);

  // 3. Cancel flow button clears state
  await f.sendPostback(TENANT_A, 'u-cancel', WAITLIST_REGISTER_POSTBACK_DATA);
  const aborted = await f.sendPostback(TENANT_A, 'u-cancel', 'action=waitlist_cancel_flow');
  assert.match(aborted.message.text, /中止しました/);
  assert.equal(await f.store.getConversationState(TENANT_A, 'u-cancel'), undefined);

  // 4. Non-text message during ask_name & text message during select_menu
  await f.sendPostback(TENANT_A, 'u-guide', WAITLIST_REGISTER_POSTBACK_DATA);
  const sticker = await f.sendText(TENANT_A, 'u-guide', undefined);
  assert.equal(sticker.handled, true);
  assert.match(inspectFlex(sticker.message).allText, /テキストメッセージ/);
  await f.sendText(TENANT_A, 'u-guide', '案内 太郎');
  const strayText = await f.sendText(TENANT_A, 'u-guide', 'カットがいいです');
  assert.equal(strayText.handled, true);
  assert.match(inspectFlex(strayText.message).allText, /ボタンからメニュー/);

  // 5. Invalid dates (past, beyond 30 days, malformed) rejected
  await f.store.upsertWaitlistProfile(TENANT_A, 'u-date', {
    customerName: '日付 太郎',
    visitType: 'new',
    menuId: 'cut',
  });
  for (const badDate of ['2026-01-01', '2026-02-02', '2026-02-30', 'invalid', undefined]) {
    const res = await f.sendPostback(TENANT_A, 'u-date', 'action=waitlist_select_date', { postbackDate: badDate });
    assert.equal(res.handled, true);
    assert.match(inspectFlex(res.message).allText, /受付期間内/);
  }

  // 6. Pagination & LINE limits: >10 menus (with emoji & oversize menuId) and >8 waitlists
  await f.store.createMenu(TENANT_A, 'oversize-' + '猫'.repeat(120), { name: '超過ID', durationMinutes: 30 });
  for (let i = 0; i < 12; i++) {
    await f.store.createMenu(TENANT_A, `m-${String(i).padStart(2, '0')}`, {
      name: '髪'.repeat(19) + '😀カット',
      durationMinutes: 45,
    });
  }
  await f.sendPostback(TENANT_A, 'u-many', WAITLIST_REGISTER_POSTBACK_DATA);
  const manyMenus = await f.sendText(TENANT_A, 'u-many', '多数 太郎');
  const manyFlex = inspectFlex(manyMenus.message);
  assert.equal(manyMenus.message.contents.type, 'carousel');
  assert.equal(manyMenus.message.contents.contents.length, 2);
  assert.equal(manyFlex.buttons.filter((b) => b.data.startsWith('action=waitlist_select_menu')).length, 13);

  for (let day = 2; day <= 11; day++) {
    const date = `2026-01-${String(day).padStart(2, '0')}`;
    await f.sendPostback(TENANT_A, 'u-date', 'action=waitlist_select_date', { postbackDate: date });
  }
  const manyWaitlists = await f.sendPostback(TENANT_A, 'u-date', WAITLIST_MANAGE_POSTBACK_DATA);
  const manyWaitlistsFlex = inspectFlex(manyWaitlists.message);
  assert.equal(manyWaitlists.message.contents.type, 'carousel');
  assert.equal(manyWaitlists.message.contents.contents.length, 2);
  assert.equal(manyWaitlistsFlex.buttons.filter((b) => b.data.startsWith('action=waitlist_cancel_entry')).length, 10);
});

test('never logs customerName, freeTextMenu, or userId across full signed webhook + receipt worker flow', async (t) => {
  const secret = 'fixture-waitlist-customer-secret';
  const envKey = 'LINE_TENANT_SECRET_' + TENANT_B.toUpperCase().replaceAll('-', '_');
  const previousSecret = process.env[envKey];
  process.env[envKey] = secret;
  t.after(() => {
    if (previousSecret === undefined) delete process.env[envKey];
    else process.env[envKey] = previousSecret;
  });

  const capturedLogs = [];
  const methods = ['log', 'info', 'warn', 'error', 'debug'];
  const originals = new Map();
  for (const m of methods) {
    originals.set(m, console[m]);
    console[m] = (...args) => {
      capturedLogs.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '));
    };
  }
  t.after(() => {
    for (const [m, fn] of originals) console[m] = fn;
  });

  const store = createInMemoryFirestoreAdapter(() => BASE_NOW);
  const replies = new Map();
  const receipts = new Set();
  const service = createWaitlistCustomer({
    getStore: () => store,
    replyMessage: async (_tenantId, token, messages) => {
      replies.set(token, messages);
    },
    now: () => BASE_NOW,
  });
  const webhook = createWebhook(async (id) => { receipts.add(id); }, () => store);
  const receiptWorker = createReceiptHandler(QUEUE, () => store, async (event, ids) => {
    await service.handleEvent(event, ids);
  });

  const SECRET_USER_ID = 'U_SECRET_USER_99999';
  const SECRET_NAME = 'SECRET_NAME_YAMADA_TARO';
  const SECRET_FREE_TEXT = 'SECRET_FREETEXT_BALAYAGE_CARE';

  async function deliverSignedEvent(eventId, lineEvent) {
    const body = JSON.stringify({ events: [{ webhookEventId: eventId, replyToken: eventId, source: { userId: SECRET_USER_ID }, ...lineEvent }] });
    const sig = createHmac('sha256', secret).update(body).digest('base64');
    const hookRes = await webhook.request(`/webhook/line/${TENANT_B}`, {
      method: 'POST',
      body,
      headers: { 'x-line-signature': sig },
    });
    assert.equal(hookRes.status, 200);
    assert.ok(receipts.has(eventId));
    const workerRes = await receiptWorker.request('/internal/line-receipt', {
      method: 'POST',
      headers: {
        'X-CloudTasks-QueueName': QUEUE,
        'X-CloudTasks-TaskName': lineReceiptTaskId(eventId, TENANT_B),
        'X-Refill-Tenant': TENANT_B,
        'X-Refill-Event-Id': eventId,
      },
    });
    assert.equal(workerRes.status, 204);
    return replies.get(eventId)?.[0];
  }

  await deliverSignedEvent('e-1', { type: 'postback', postback: { data: WAITLIST_REGISTER_POSTBACK_DATA } });
  await deliverSignedEvent('e-2', { type: 'message', message: { type: 'text', text: SECRET_NAME } });
  await deliverSignedEvent('e-3', { type: 'message', message: { type: 'text', text: SECRET_FREE_TEXT } });
  await deliverSignedEvent('e-4', { type: 'postback', postback: { data: 'action=waitlist_select_visit_type&visitType=new' } });
  const done = await deliverSignedEvent('e-5', {
    type: 'postback',
    postback: { data: 'action=waitlist_select_date', params: { date: '2026-01-12' } },
  });
  assert.match(inspectFlex(done).allText, /キャンセル待ちを登録しました/);

  const managed = await deliverSignedEvent('e-6', { type: 'postback', postback: { data: WAITLIST_MANAGE_POSTBACK_DATA } });
  const cancelBtn = inspectFlex(managed).buttons.find((b) => b.data.startsWith('action=waitlist_cancel_entry'));
  assert.ok(cancelBtn);
  const cancelled = await deliverSignedEvent('e-7', { type: 'postback', postback: { data: cancelBtn.data } });
  assert.match(inspectFlex(cancelled).allText, /解除しました/);

  // Verify zero PII leakage in any console log output
  const allLogs = capturedLogs.join('\n');
  assert.equal(allLogs.includes(SECRET_USER_ID), false, 'userId must never appear in logs');
  assert.equal(allLogs.includes(SECRET_NAME), false, 'customerName must never appear in logs');
  assert.equal(allLogs.includes(SECRET_FREE_TEXT), false, 'freeTextMenu must never appear in logs');
});
