import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { inspect } from 'node:util';

import {
  createFirestoreAdapter,
  createInMemoryFirestoreAdapter,
} from '../dist/data/firestore-adapter.js';
import { createLiffCustomerApi } from '../dist/routes/liff-customer-api.js';
import {
  findOpenSlotsForDate,
  findOpenSlotsForFlexWaitlist,
} from '../dist/services/open-slot-finder.js';

const SHOP_A = 'shop-a';
const SHOP_B = 'shop-b';
const SHOP_NO_MENU = 'shop-no-menu';
const SHOP_PAUSED_MENU = 'shop-paused-menu';

const LIFF_ID_A = '2001111111-ShopALiff';
const LIFF_ID_B = '2002222222-ShopBLiff';
const LIFF_ID_NO_MENU = '2003333333-NoMenuLiff';
const LIFF_ID_PAUSED = '2004444444-PausedLiff';

function createBaseEnv() {
  return {
    LINE_TENANT_LIFF_ID_SHOP_A: LIFF_ID_A,
    LINE_TENANT_STAFF_USER_IDS_SHOP_A: 'Ustaff-a',
    LINE_TENANT_LIFF_ID_SHOP_B: LIFF_ID_B,
    LINE_TENANT_STAFF_USER_IDS_SHOP_B: 'Ustaff-b',
    LINE_TENANT_LIFF_ID_SHOP_NO_MENU: LIFF_ID_NO_MENU,
    LINE_TENANT_STAFF_USER_IDS_SHOP_NO_MENU: 'Ustaff-no-menu',
    LINE_TENANT_LIFF_ID_SHOP_PAUSED_MENU: LIFF_ID_PAUSED,
    LINE_TENANT_LIFF_ID_BROKEN_SHOP: 'not-a-valid-liff-id',
  };
}

function createTokenVerifier(tokenMap) {
  return async ({ idToken, clientId }) => {
    const entry = tokenMap[idToken];
    if (!entry) return { ok: false, reason: 'invalid_token' };
    if (entry.clientId !== undefined && entry.clientId !== clientId) {
      return { ok: false, reason: 'client_id_mismatch' };
    }
    return { ok: true, userId: entry.userId };
  };
}

function assertSecurityHeaders(res) {
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
}

function createHarness({
  nowDate = new Date('2026-12-13T15:30:00Z'), // 2026-12-14 00:30:00 JST
  env = createBaseEnv(),
  tokenMap = {
    'tok-a-user1': { userId: 'Uuser-a1', clientId: '2001111111' },
    'tok-a-user2': { userId: 'Uuser-a2', clientId: '2001111111' },
    'tok-a-staff': { userId: 'Ustaff-a', clientId: '2001111111' },
    'tok-b-user1': { userId: 'Uuser-a1', clientId: '2002222222' },
    'tok-b-staff-a': { userId: 'Ustaff-a', clientId: '2002222222' },
    'tok-nomenu-user1': { userId: 'Uuser-nm1', clientId: '2003333333' },
    'tok-paused-user1': { userId: 'Uuser-pm1', clientId: '2004444444' },
  },
  store: customStore,
  pushMessage: customPush,
  scheduleApplicationTimeout: customScheduleTimeout,
} = {}) {
  let currentTime = new Date(nowDate);
  const now = () => new Date(currentTime);
  const store = customStore ?? createInMemoryFirestoreAdapter(now);
  const pushes = [];
  const timeouts = [];
  const errorLogs = [];

  const pushMessage = customPush ?? (async (tenantId, to, messages, retryKey) => {
    pushes.push({ tenantId, to, messages, retryKey });
  });
  const scheduleApplicationTimeout = customScheduleTimeout ?? (async (input) => {
    timeouts.push(input);
  });

  const app = createLiffCustomerApi({
    getStore: () => store,
    verifyToken: createTokenVerifier(tokenMap),
    pushMessage,
    scheduleApplicationTimeout,
    env,
    now,
    logError: (msg) => {
      errorLogs.push(typeof msg === 'string' ? msg : inspect(msg));
    },
  });

  async function request(method, path, { token, body, rawBody, headers = {} } = {}) {
    const reqHeaders = new Headers(headers);
    if (token !== undefined) {
      reqHeaders.set('Authorization', `Bearer ${token}`);
    }
    let payload;
    if (rawBody !== undefined) {
      payload = rawBody;
    } else if (body !== undefined) {
      reqHeaders.set('Content-Type', 'application/json');
      payload = JSON.stringify(body);
    }
    const res = await app.request(path, {
      method,
      headers: reqHeaders,
      ...(payload !== undefined && { body: payload }),
    });
    assertSecurityHeaders(res);
    const json = await res.json();
    return { status: res.status, headers: res.headers, json };
  }

  return {
    app,
    store,
    pushes,
    timeouts,
    errorLogs,
    setNow(nextDate) {
      currentTime = new Date(nextDate);
    },
    request,
  };
}

test('GET /api/liff/:tenantId/config is public, returns minimal active menus, and rejects unknown/invalid tenants', async () => {
  const h = createHarness();
  await h.store.createMenu(SHOP_A, 'cut', { name: 'カット', durationMinutes: 60, active: true });
  await h.store.createMenu(SHOP_A, 'color', { name: 'カラー', durationMinutes: 90 }); // active undefined => active
  await h.store.createMenu(SHOP_A, 'paused', { name: '休止メニュー', durationMinutes: 30, active: false });
  await h.store.createMenu(SHOP_PAUSED_MENU, 'only-paused', { name: '停止中', durationMinutes: 30, active: false });

  // Active menus store (no auth header)
  const okA = await h.request('GET', `/api/liff/${SHOP_A}/config`);
  assert.equal(okA.status, 200);
  assert.deepEqual(okA.json, {
    tenantId: SHOP_A,
    liffId: LIFF_ID_A,
    menus: [
      { id: 'color', name: 'カラー', durationMinutes: 90 },
      { id: 'cut', name: 'カット', durationMinutes: 60 },
    ],
    hasMenus: true,
  });
  assert.equal('loginChannelId' in okA.json, false);
  assert.equal('staffUserIds' in okA.json, false);

  // Store with 0 menus
  const noMenu = await h.request('GET', `/api/liff/${SHOP_NO_MENU}/config`);
  assert.equal(noMenu.status, 200);
  assert.deepEqual(noMenu.json, {
    tenantId: SHOP_NO_MENU,
    liffId: LIFF_ID_NO_MENU,
    menus: [],
    hasMenus: false,
  });

  // Store where all menus are inactive => active menus list is empty
  const paused = await h.request('GET', `/api/liff/${SHOP_PAUSED_MENU}/config`);
  assert.equal(paused.status, 200);
  assert.deepEqual(paused.json, {
    tenantId: SHOP_PAUSED_MENU,
    liffId: LIFF_ID_PAUSED,
    menus: [],
    hasMenus: false,
  });

  // Unconfigured tenant => 404
  const unknown = await h.request('GET', '/api/liff/unconfigured-shop/config');
  assert.equal(unknown.status, 404);
  assert.equal(unknown.json.error, 'not_found');

  // Invalid tenant ID => 404
  for (const invalidTenant of ['Invalid_Shop', '1bad-tenant', '-leading-dash']) {
    const res = await h.request('GET', `/api/liff/${invalidTenant}/config`);
    assert.equal(res.status, 404);
    assert.equal(res.json.error, 'not_found');
  }

  // Misconfigured LIFF ID => 503
  const broken = await h.request('GET', '/api/liff/broken-shop/config');
  assert.equal(broken.status, 503);
  assert.equal(broken.json.error, 'liff_misconfigured');
});

test('all protected endpoints enforce requireLiffAuth (401 on missing/invalid/wrong-channel token, 404 on unknown tenant)', async () => {
  const h = createHarness();
  const protectedEndpoints = [
    ['GET', `/api/liff/${SHOP_A}/me`],
    ['PUT', `/api/liff/${SHOP_A}/profile`],
    ['POST', `/api/liff/${SHOP_A}/waitlists`],
    ['DELETE', `/api/liff/${SHOP_A}/waitlists/wl-1`],
    ['PUT', `/api/liff/${SHOP_A}/flex-waitlist`],
    ['POST', `/api/liff/${SHOP_A}/flex-waitlist/extend`],
    ['DELETE', `/api/liff/${SHOP_A}/flex-waitlist`],
    ['GET', `/api/liff/${SHOP_A}/slots/slot-1/apply`],
    ['POST', `/api/liff/${SHOP_A}/slots/slot-1/apply`],
  ];

  for (const [method, path] of protectedEndpoints) {
    // No Authorization header
    const noAuth = await h.request(method, path);
    assert.equal(noAuth.status, 401, `${method} ${path} without auth must be 401`);
    assert.equal(noAuth.json.error, 'unauthorized');

    // Invalid token
    const badAuth = await h.request(method, path, { token: 'invalid-token' });
    assert.equal(badAuth.status, 401, `${method} ${path} with invalid token must be 401`);
    assert.equal(badAuth.json.error, 'unauthorized');

    // Token minted for shop-b channel used on shop-a => client_id_mismatch => 401
    const wrongChannel = await h.request(method, path, { token: 'tok-b-user1' });
    assert.equal(wrongChannel.status, 401, `${method} ${path} with wrong channel token must be 401`);
    assert.equal(wrongChannel.json.error, 'unauthorized');
  }

  // Unconfigured tenant on protected endpoint => 404
  const unconfigured = await h.request('GET', '/api/liff/unconfigured-shop/me', { token: 'tok-a-user1' });
  assert.equal(unconfigured.status, 404);
  assert.equal(unconfigured.json.error, 'liff_not_configured');
});

test('PUT /profile validates store with active menus (required fields, boundaries, first save -> reuse -> update)', async () => {
  const h = createHarness();
  await h.store.createMenu(SHOP_A, 'cut', { name: 'カット', durationMinutes: 60, active: true });
  await h.store.createMenu(SHOP_A, 'perm', { name: 'パーマ', durationMinutes: 120, active: true });
  await h.store.createMenu(SHOP_A, 'inactive-menu', { name: '休止中', durationMinutes: 30, active: false });

  // Initially profile is null, isStaff is false for customer and true for staff
  const initialMe = await h.request('GET', `/api/liff/${SHOP_A}/me`, { token: 'tok-a-user1' });
  assert.equal(initialMe.status, 200);
  assert.deepEqual(initialMe.json, {
    tenantId: SHOP_A,
    userId: 'Uuser-a1',
    isStaff: false,
    profile: null,
    waitlists: [],
    flexWaitlist: null,
    flexOpenSlots: [],
  });

  const staffMe = await h.request('GET', `/api/liff/${SHOP_A}/me`, { token: 'tok-a-staff' });
  assert.equal(staffMe.status, 200);
  assert.equal(staffMe.json.isStaff, true);

  // Staff in shop-a is NOT staff in shop-b
  const staffInB = await h.request('GET', `/api/liff/${SHOP_B}/me`, { token: 'tok-b-staff-a' });
  assert.equal(staffInB.status, 200);
  assert.equal(staffInB.json.isStaff, false);

  // Invalid JSON / non-object / oversized payload
  assert.equal((await h.request('PUT', `/api/liff/${SHOP_A}/profile`, {
    token: 'tok-a-user1',
    rawBody: '{not-json',
  })).status, 400);
  assert.equal((await h.request('PUT', `/api/liff/${SHOP_A}/profile`, {
    token: 'tok-a-user1',
    rawBody: '[]',
  })).status, 400);
  assert.equal((await h.request('PUT', `/api/liff/${SHOP_A}/profile`, {
    token: 'tok-a-user1',
    rawBody: JSON.stringify({ customerName: 'a'.repeat(70 * 1024) }),
  })).status, 413);

  // Invalid customerName cases
  for (const badName of ['', '   \n\t  ', 'あ'.repeat(101), '山田\u0007太郎', 123, null, undefined]) {
    const res = await h.request('PUT', `/api/liff/${SHOP_A}/profile`, {
      token: 'tok-a-user1',
      body: { customerName: badName, visitType: 'new', menuId: 'cut' },
    });
    assert.equal(res.status, 400);
    assert.equal(res.json.error, 'invalid_customer_name');
  }

  // Invalid visitType cases
  for (const badVisit of ['', 'first', 'repeat', null, undefined, 1]) {
    const res = await h.request('PUT', `/api/liff/${SHOP_A}/profile`, {
      token: 'tok-a-user1',
      body: { customerName: '山田花子', visitType: badVisit, menuId: 'cut' },
    });
    assert.equal(res.status, 400);
    assert.equal(res.json.error, 'invalid_visit_type');
  }

  // Active menu required on menu-enabled store
  const noMenuId = await h.request('PUT', `/api/liff/${SHOP_A}/profile`, {
    token: 'tok-a-user1',
    body: { customerName: '山田花子', visitType: 'new' },
  });
  assert.equal(noMenuId.status, 400);
  assert.equal(noMenuId.json.error, 'menu_required');

  const onlyFreeText = await h.request('PUT', `/api/liff/${SHOP_A}/profile`, {
    token: 'tok-a-user1',
    body: { customerName: '山田花子', visitType: 'new', freeTextMenu: 'カット希望' },
  });
  assert.equal(onlyFreeText.status, 400);
  assert.equal(onlyFreeText.json.error, 'menu_required');

  const bothProvided = await h.request('PUT', `/api/liff/${SHOP_A}/profile`, {
    token: 'tok-a-user1',
    body: { customerName: '山田花子', visitType: 'new', menuId: 'cut', freeTextMenu: 'カット希望' },
  });
  assert.equal(bothProvided.status, 400);
  assert.equal(bothProvided.json.error, 'menu_or_free_text_conflict');

  for (const badMenuId of ['unknown-menu', 'inactive-menu', '../bad', 42]) {
    const res = await h.request('PUT', `/api/liff/${SHOP_A}/profile`, {
      token: 'tok-a-user1',
      body: { customerName: '山田花子', visitType: 'new', menuId: badMenuId },
    });
    assert.equal(res.status, 400);
    assert.equal(res.json.error, 'invalid_menu');
  }

  // Boundary: 1-char name works
  const minName = await h.request('PUT', `/api/liff/${SHOP_A}/profile`, {
    token: 'tok-a-user1',
    body: { customerName: '  あ  ', visitType: 'new', menuId: 'cut', freeTextMenu: '' },
  });
  assert.equal(minName.status, 200);
  assert.equal(minName.json.profile.customerName, 'あ');
  assert.equal(minName.json.profile.visitType, 'new');
  assert.equal(minName.json.profile.menuId, 'cut');
  assert.equal(minName.json.profile.menuName, 'カット');
  assert.equal(minName.json.profile.freeTextMenu, undefined);

  // Boundary: 100-char name works, and updates existing profile (2nd time update)
  const maxNameStr = '山'.repeat(100);
  const updated = await h.request('PUT', `/api/liff/${SHOP_A}/profile`, {
    token: 'tok-a-user1',
    body: { customerName: `  ${maxNameStr}\n`, visitType: 'returning', menuId: 'perm' },
  });
  assert.equal(updated.status, 200);
  assert.equal(updated.json.profile.customerName, maxNameStr);
  assert.equal(updated.json.profile.visitType, 'returning');
  assert.equal(updated.json.profile.menuId, 'perm');
  assert.equal(updated.json.profile.menuName, 'パーマ');

  // Verify GET /me reuses saved profile
  const afterMe = await h.request('GET', `/api/liff/${SHOP_A}/me`, { token: 'tok-a-user1' });
  assert.equal(afterMe.status, 200);
  assert.equal(afterMe.json.profile.customerName, maxNameStr);
  assert.equal(afterMe.json.profile.visitType, 'returning');
  assert.equal(afterMe.json.profile.menuId, 'perm');
  assert.equal(afterMe.json.profile.menuName, 'パーマ');
});

test('PUT /profile validates stores with 0 active menus (freeTextMenu required, 1-200 chars, menuId rejected)', async () => {
  const h = createHarness();
  await h.store.createMenu(SHOP_PAUSED_MENU, 'paused', { name: '休止中', durationMinutes: 30, active: false });

  for (const [tenantId, token] of [
    [SHOP_NO_MENU, 'tok-nomenu-user1'],
    [SHOP_PAUSED_MENU, 'tok-paused-user1'],
  ]) {
    // Missing freeTextMenu
    const missing = await h.request('PUT', `/api/liff/${tenantId}/profile`, {
      token,
      body: { customerName: '佐藤太郎', visitType: 'new' },
    });
    assert.equal(missing.status, 400);
    assert.equal(missing.json.error, 'free_text_required');

    // Empty / whitespace / >200 chars / control char freeTextMenu
    for (const badFreeText of ['', '   \t\n ', 'あ'.repeat(201), 'カット\u0000カラー', 99]) {
      const res = await h.request('PUT', `/api/liff/${tenantId}/profile`, {
        token,
        body: { customerName: '佐藤太郎', visitType: 'new', freeTextMenu: badFreeText },
      });
      assert.equal(res.status, 400);
      assert.equal(res.json.error, 'invalid_free_text_menu');
    }

    // menuId rejected on 0 active menus store
    const withMenu = await h.request('PUT', `/api/liff/${tenantId}/profile`, {
      token,
      body: { customerName: '佐藤太郎', visitType: 'new', menuId: 'paused' },
    });
    assert.equal(withMenu.status, 400);
    assert.equal(withMenu.json.error, 'invalid_menu');

    // Boundary: 1 char & 200 chars freeTextMenu accepted
    const oneChar = await h.request('PUT', `/api/liff/${tenantId}/profile`, {
      token,
      body: { customerName: '佐藤太郎', visitType: 'new', freeTextMenu: '  a  ', menuId: '' },
    });
    assert.equal(oneChar.status, 200);
    assert.equal(oneChar.json.profile.freeTextMenu, 'a');
    assert.equal(oneChar.json.profile.menuId, undefined);

    const maxFree = '施'.repeat(200);
    const maxRes = await h.request('PUT', `/api/liff/${tenantId}/profile`, {
      token,
      body: { customerName: '佐藤太郎', visitType: 'returning', freeTextMenu: `\n${maxFree} ` },
    });
    assert.equal(maxRes.status, 200);
    assert.equal(maxRes.json.profile.freeTextMenu, maxFree);
    assert.equal(maxRes.json.profile.visitType, 'returning');
  }
});

test('POST/DELETE /waitlists enforces JST date range (today..+30d), duplicate prevention, ownership, and profile reuse', async () => {
  // 2026-12-13T15:30:00Z == 2026-12-14 00:30:00 JST
  const h = createHarness({ nowDate: new Date('2026-12-13T15:30:00Z') });
  await h.store.createMenu(SHOP_A, 'cut', { name: 'カット', durationMinutes: 60, active: true });
  await h.store.createMenu(SHOP_A, 'color', { name: 'カラー', durationMinutes: 90, active: true });

  // Without saved profile => 400 profile_required
  const noProfile = await h.request('POST', `/api/liff/${SHOP_A}/waitlists`, {
    token: 'tok-a-user1',
    body: { targetDate: '2026-12-14' },
  });
  assert.equal(noProfile.status, 400);
  assert.equal(noProfile.json.error, 'profile_required');

  // Save profile once
  const saved = await h.request('PUT', `/api/liff/${SHOP_A}/profile`, {
    token: 'tok-a-user1',
    body: { customerName: '山田花子', visitType: 'new', menuId: 'cut' },
  });
  assert.equal(saved.status, 200);

  // Invalid / out-of-range dates => 400
  for (const badDate of [
    '2026-12-13', // yesterday in JST (even though today in UTC)
    '2027-01-14', // +31 days from 2026-12-14 JST
    '2026-02-30', // non-existent date
    '2026-13-01', // invalid month
    '2026-12-14\n',
    '',
    null,
    12345,
  ]) {
    const res = await h.request('POST', `/api/liff/${SHOP_A}/waitlists`, {
      token: 'tok-a-user1',
      body: { targetDate: badDate },
    });
    assert.equal(res.status, 400, `targetDate=${String(badDate)} should be 400`);
    assert.equal(res.json.error, 'invalid_date');
  }

  // Today JST (offset 0) => 201
  const regToday = await h.request('POST', `/api/liff/${SHOP_A}/waitlists`, {
    token: 'tok-a-user1',
    body: { targetDate: '2026-12-14' },
  });
  assert.equal(regToday.status, 201);
  assert.equal(regToday.json.waitlist.targetDate, '2026-12-14');
  assert.equal(regToday.json.waitlist.menuId, 'cut');
  assert.equal(regToday.json.waitlist.menuName, 'カット');
  assert.equal(regToday.json.waitlist.status, 'waiting');
  const waitlistTodayId = regToday.json.waitlist.id;

  // +30 days JST (2027-01-13) => 201 (reusing saved profile without re-sending profile)
  const regMax = await h.request('POST', `/api/liff/${SHOP_A}/waitlists`, {
    token: 'tok-a-user1',
    body: { targetDate: '2027-01-13' },
  });
  assert.equal(regMax.status, 201);
  assert.equal(regMax.json.waitlist.targetDate, '2027-01-13');

  // Same-day duplicate => 409 already_waiting
  const dupSameMenu = await h.request('POST', `/api/liff/${SHOP_A}/waitlists`, {
    token: 'tok-a-user1',
    body: { targetDate: '2026-12-14' },
  });
  assert.equal(dupSameMenu.status, 409);
  assert.equal(dupSameMenu.json.error, 'already_waiting');

  // Even after switching profile to another menu, same-day duplicate is prevented => 409
  await h.request('PUT', `/api/liff/${SHOP_A}/profile`, {
    token: 'tok-a-user1',
    body: { customerName: '山田花子', visitType: 'returning', menuId: 'color' },
  });
  const dupDiffMenu = await h.request('POST', `/api/liff/${SHOP_A}/waitlists`, {
    token: 'tok-a-user1',
    body: { targetDate: '2026-12-14' },
  });
  assert.equal(dupDiffMenu.status, 409);
  assert.equal(dupDiffMenu.json.error, 'already_waiting');

  // GET /me lists both active waitlists
  const meList = await h.request('GET', `/api/liff/${SHOP_A}/me`, { token: 'tok-a-user1' });
  assert.equal(meList.status, 200);
  assert.equal(meList.json.waitlists.length, 2);
  assert.deepEqual(
    meList.json.waitlists.map((w) => w.targetDate),
    ['2026-12-14', '2027-01-13'],
  );

  // Another user (user2) CANNOT delete user1's waitlist => 404
  const otherDelete = await h.request('DELETE', `/api/liff/${SHOP_A}/waitlists/${waitlistTodayId}`, {
    token: 'tok-a-user2',
  });
  assert.equal(otherDelete.status, 404);
  assert.equal(otherDelete.json.error, 'not_found');

  // Confirm user1's waitlist is still waiting
  const stillThere = await h.request('GET', `/api/liff/${SHOP_A}/me`, { token: 'tok-a-user1' });
  assert.equal(stillThere.json.waitlists.length, 2);

  // Owner deletes own waitlist => 200 cancelled
  const ownDelete = await h.request('DELETE', `/api/liff/${SHOP_A}/waitlists/${waitlistTodayId}`, {
    token: 'tok-a-user1',
  });
  assert.equal(ownDelete.status, 200);
  assert.deepEqual(ownDelete.json, { id: waitlistTodayId, status: 'cancelled' });

  // Deleting again is idempotent => 200 already_cancelled
  const deleteAgain = await h.request('DELETE', `/api/liff/${SHOP_A}/waitlists/${waitlistTodayId}`, {
    token: 'tok-a-user1',
  });
  assert.equal(deleteAgain.status, 200);
  assert.deepEqual(deleteAgain.json, { id: waitlistTodayId, status: 'already_cancelled' });

  // GET /me now only shows remaining waiting entry
  const afterDelete = await h.request('GET', `/api/liff/${SHOP_A}/me`, { token: 'tok-a-user1' });
  assert.equal(afterDelete.json.waitlists.length, 1);
  assert.equal(afterDelete.json.waitlists[0].targetDate, '2027-01-13');

  // Re-registering the cancelled date succeeds (201) with updated profile menu
  const rereg = await h.request('POST', `/api/liff/${SHOP_A}/waitlists`, {
    token: 'tok-a-user1',
    body: { targetDate: '2026-12-14' },
  });
  assert.equal(rereg.status, 201);
  assert.equal(rereg.json.waitlist.menuId, 'color');

  // Free-text store (0 menus) waitlist registration works end-to-end
  await h.request('PUT', `/api/liff/${SHOP_NO_MENU}/profile`, {
    token: 'tok-nomenu-user1',
    body: { customerName: '田中一郎', visitType: 'new', freeTextMenu: 'カットとヘッドスパ' },
  });
  const freeReg = await h.request('POST', `/api/liff/${SHOP_NO_MENU}/waitlists`, {
    token: 'tok-nomenu-user1',
    body: { targetDate: '2026-12-20' },
  });
  assert.equal(freeReg.status, 201);
  assert.equal(freeReg.json.waitlist.freeTextMenu, 'カットとヘッドスパ');
  assert.equal(freeReg.json.waitlist.menuId, undefined);

  // Deactivating the user's saved menu while another menu remains active => 400 invalid_menu
  await h.store.setMenuActive(SHOP_A, 'color', false);
  const pausedMenuReg = await h.request('POST', `/api/liff/${SHOP_A}/waitlists`, {
    token: 'tok-a-user1',
    body: { targetDate: '2026-12-18' },
  });
  assert.equal(pausedMenuReg.status, 400);
  assert.equal(pausedMenuReg.json.error, 'invalid_menu');

  // Deactivating all menus => 400 free_text_required
  await h.store.setMenuActive(SHOP_A, 'cut', false);
  const allPausedReg = await h.request('POST', `/api/liff/${SHOP_A}/waitlists`, {
    token: 'tok-a-user1',
    body: { targetDate: '2026-12-18' },
  });
  assert.equal(allPausedReg.status, 400);
  assert.equal(allPausedReg.json.error, 'free_text_required');

  // Invalid / reserved / non-existent waitlistId on DELETE => 404
  for (const badId of ['__reserved__', 'non-existent-id']) {
    const res = await h.request('DELETE', `/api/liff/${SHOP_A}/waitlists/${badId}`, {
      token: 'tok-a-user1',
    });
    assert.equal(res.status, 404);
    assert.equal(res.json.error, 'not_found');
  }
});

test('GET/POST /slots/:slotId/apply integrates with application-flow (confirm -> submit -> notify + timeout)', async () => {
  const nowDate = new Date('2026-12-14T01:00:00Z'); // 10:00 JST
  const h = createHarness({ nowDate });
  await h.store.createMenu(SHOP_A, 'cut', { name: 'カット', durationMinutes: 60, active: true });

  // Slot 3 hours in future (eligible)
  const slotStart = new Date('2026-12-14T04:00:00Z'); // 13:00 JST
  await h.store.createSlot(SHOP_A, 'slot-open', { startAt: slotStart, durationMinutes: 60 });

  // Slot 30 minutes in future (too close: lead time is 60 min)
  await h.store.createSlot(SHOP_A, 'slot-soon', {
    startAt: new Date('2026-12-14T01:30:00Z'),
    durationMinutes: 60,
  });

  // Closed slot
  await h.store.createSlot(SHOP_A, 'slot-closed', { startAt: slotStart, durationMinutes: 60 });
  await h.store.closeSlot(SHOP_A, { slotId: 'slot-closed', reason: 'staff_cancelled' });

  // Non-existent slot => 404
  const missingGet = await h.request('GET', `/api/liff/${SHOP_A}/slots/no-such-slot/apply`, {
    token: 'tok-a-user1',
  });
  assert.equal(missingGet.status, 404);
  assert.equal(missingGet.json.error, 'not_found');
  assert.equal(missingGet.json.reason, 'slot_not_found');

  // Before saving profile => GET returns profile_required, POST without profile returns 400
  const beforeProfile = await h.request('GET', `/api/liff/${SHOP_A}/slots/slot-open/apply`, {
    token: 'tok-a-user1',
  });
  assert.equal(beforeProfile.status, 200);
  assert.equal(beforeProfile.json.canApply, false);
  assert.equal(beforeProfile.json.reason, 'profile_required');
  assert.equal(beforeProfile.json.profile, null);
  assert.equal(beforeProfile.json.slot.id, 'slot-open');
  assert.equal(beforeProfile.json.slot.durationMinutes, 60);

  const postNoProfile = await h.request('POST', `/api/liff/${SHOP_A}/slots/slot-open/apply`, {
    token: 'tok-a-user1',
  });
  assert.equal(postNoProfile.status, 400);
  assert.equal(postNoProfile.json.error, 'profile_required');

  // Save profile
  await h.request('PUT', `/api/liff/${SHOP_A}/profile`, {
    token: 'tok-a-user1',
    body: { customerName: '山田花子', visitType: 'returning', menuId: 'cut' },
  });

  // GET apply context => canApply: true with slot + saved profile
  const ctx = await h.request('GET', `/api/liff/${SHOP_A}/slots/slot-open/apply`, {
    token: 'tok-a-user1',
  });
  assert.equal(ctx.status, 200);
  assert.equal(ctx.json.canApply, true);
  assert.equal(ctx.json.slot.id, 'slot-open');
  assert.equal(ctx.json.slot.status, 'open');
  assert.equal(ctx.json.slot.durationMinutes, 60);
  assert.equal(typeof ctx.json.slot.timeRange, 'string');
  assert.equal(ctx.json.durationMinutes, 60);
  assert.equal(ctx.json.timeRange, ctx.json.slot.timeRange);
  assert.equal(ctx.json.menuName, 'カット');
  assert.equal('reviewingApplicationId' in ctx.json.slot, false);
  assert.equal('approvedApplicationId' in ctx.json.slot, false);
  assert.equal(ctx.json.profile.customerName, '山田花子');
  assert.equal(ctx.json.profile.visitType, 'returning');
  assert.equal(ctx.json.profile.menuName, 'カット');

  // POST apply (1-tap, empty body + Idempotency-Key) => 201 submitted + staff push + timeout scheduled
  const idempotencyKey = `apply-${randomUUID()}`;
  const submitted = await h.request('POST', `/api/liff/${SHOP_A}/slots/slot-open/apply`, {
    token: 'tok-a-user1',
    headers: { 'Idempotency-Key': idempotencyKey },
  });
  assert.equal(submitted.status, 201);
  assert.equal(submitted.json.status, 'submitted');
  assert.equal(submitted.json.promotedToReview, true);
  assert.equal(submitted.json.application.slotId, 'slot-open');
  assert.equal(submitted.json.application.status, 'reviewing');
  assert.equal(submitted.json.application.customerName, '山田花子');
  assert.equal(submitted.json.application.menuName, 'カット');

  // Staff notification and review timeout were executed
  assert.equal(h.pushes.length, 1);
  assert.equal(h.pushes[0].tenantId, SHOP_A);
  assert.equal(h.pushes[0].to, 'Ustaff-a');
  assert.equal(h.timeouts.length, 1);
  assert.equal(h.timeouts[0].tenantId, SHOP_A);
  assert.equal(h.timeouts[0].slotId, 'slot-open');
  assert.equal(h.timeouts[0].applicationId, submitted.json.application.id);

  // Idempotent retry with same Idempotency-Key => 200 retried: true
  const retried = await h.request('POST', `/api/liff/${SHOP_A}/slots/slot-open/apply`, {
    token: 'tok-a-user1',
    headers: { 'Idempotency-Key': idempotencyKey },
  });
  assert.equal(retried.status, 200);
  assert.equal(retried.json.status, 'already_applied');
  assert.equal(retried.json.retried, true);
  assert.equal(retried.json.application.id, submitted.json.application.id);

  // Duplicate apply with different request => 409 already_applied
  const duplicate = await h.request('POST', `/api/liff/${SHOP_A}/slots/slot-open/apply`, {
    token: 'tok-a-user1',
    body: {},
  });
  assert.equal(duplicate.status, 409);
  assert.equal(duplicate.json.error, 'already_applied');
  assert.equal(duplicate.json.retried, false);

  // GET after applying => canApply: false, reason: already_applied, existingApplication included
  const afterApply = await h.request('GET', `/api/liff/${SHOP_A}/slots/slot-open/apply`, {
    token: 'tok-a-user1',
  });
  assert.equal(afterApply.status, 200);
  assert.equal(afterApply.json.canApply, false);
  assert.equal(afterApply.json.reason, 'already_applied');
  assert.equal(afterApply.json.existingApplication.id, submitted.json.application.id);

  // Second user can submit with inline profile override (queued behind user1)
  const secondApply = await h.request('POST', `/api/liff/${SHOP_A}/slots/slot-open/apply`, {
    token: 'tok-a-user2',
    body: {
      profile: { customerName: '鈴木次郎', visitType: 'new', menuId: 'cut' },
    },
  });
  assert.equal(secondApply.status, 201);
  assert.equal(secondApply.json.promotedToReview, false);
  assert.equal(secondApply.json.application.status, 'queued');
  // Profile was persisted for user2
  const user2Me = await h.request('GET', `/api/liff/${SHOP_A}/me`, { token: 'tok-a-user2' });
  assert.equal(user2Me.json.profile.customerName, '鈴木次郎');

  // Too close slot => GET canApply: false (too_close), POST => 409 too_close
  const soonGet = await h.request('GET', `/api/liff/${SHOP_A}/slots/slot-soon/apply`, {
    token: 'tok-a-user1',
  });
  assert.equal(soonGet.status, 200);
  assert.equal(soonGet.json.canApply, false);
  assert.equal(soonGet.json.reason, 'too_close');

  const soonPost = await h.request('POST', `/api/liff/${SHOP_A}/slots/slot-soon/apply`, {
    token: 'tok-a-user1',
  });
  assert.equal(soonPost.status, 409);
  assert.equal(soonPost.json.error, 'too_close');

  // Closed slot => GET canApply: false (slot_closed), POST => 409 slot_closed
  const closedGet = await h.request('GET', `/api/liff/${SHOP_A}/slots/slot-closed/apply`, {
    token: 'tok-a-user1',
  });
  assert.equal(closedGet.status, 200);
  assert.equal(closedGet.json.canApply, false);
  assert.equal(closedGet.json.reason, 'slot_closed');

  const closedPost = await h.request('POST', `/api/liff/${SHOP_A}/slots/slot-closed/apply`, {
    token: 'tok-a-user1',
  });
  assert.equal(closedPost.status, 409);
  assert.equal(closedPost.json.error, 'slot_closed');

  // Invalid inline profile, invalid JSON, and invalid Idempotency-Key => 400
  const badInlineProfile = await h.request('POST', `/api/liff/${SHOP_A}/slots/slot-open/apply`, {
    token: 'tok-a-user2',
    body: { profile: { customerName: '鈴木次郎', visitType: 'new', freeTextMenu: 'メニュー未選択' } },
  });
  assert.equal(badInlineProfile.status, 400);
  assert.equal(badInlineProfile.json.error, 'menu_required');

  const badApplyJson = await h.request('POST', `/api/liff/${SHOP_A}/slots/slot-open/apply`, {
    token: 'tok-a-user2',
    rawBody: '{broken',
  });
  assert.equal(badApplyJson.status, 400);
  assert.equal(badApplyJson.json.error, 'invalid_json');

  const badIdemKey = await h.request('POST', `/api/liff/${SHOP_A}/slots/slot-open/apply`, {
    token: 'tok-a-user2',
    headers: { 'Idempotency-Key': 'a'.repeat(129) },
  });
  assert.equal(badIdemKey.status, 400);
  assert.equal(badIdemKey.json.error, 'invalid_idempotency_key');
});

test('strict tenant isolation prevents cross-tenant access to profiles, menus, waitlists, and slots', async () => {
  const h = createHarness();
  await h.store.createMenu(SHOP_A, 'menu-a', { name: 'A店カット', durationMinutes: 60, active: true });
  await h.store.createMenu(SHOP_B, 'menu-b', { name: 'B店カット', durationMinutes: 60, active: true });
  await h.store.createSlot(SHOP_A, 'slot-a-only', {
    startAt: new Date('2026-12-15T04:00:00Z'),
    durationMinutes: 60,
  });

  // Same LINE userId ('Uuser-a1') saves profile and registers waitlist in shop-a
  await h.request('PUT', `/api/liff/${SHOP_A}/profile`, {
    token: 'tok-a-user1',
    body: { customerName: '山田花子', visitType: 'new', menuId: 'menu-a' },
  });
  const wlA = await h.request('POST', `/api/liff/${SHOP_A}/waitlists`, {
    token: 'tok-a-user1',
    body: { targetDate: '2026-12-16' },
  });
  assert.equal(wlA.status, 201);

  // In shop-b, same userId sees NO profile and NO waitlists from shop-a
  const meB = await h.request('GET', `/api/liff/${SHOP_B}/me`, { token: 'tok-b-user1' });
  assert.equal(meB.status, 200);
  assert.equal(meB.json.profile, null);
  assert.deepEqual(meB.json.waitlists, []);

  // Cannot select shop-a's menu in shop-b
  const crossMenu = await h.request('PUT', `/api/liff/${SHOP_B}/profile`, {
    token: 'tok-b-user1',
    body: { customerName: '山田花子', visitType: 'new', menuId: 'menu-a' },
  });
  assert.equal(crossMenu.status, 400);
  assert.equal(crossMenu.json.error, 'invalid_menu');

  // Cannot delete shop-a's waitlist via shop-b
  const crossDelete = await h.request('DELETE', `/api/liff/${SHOP_B}/waitlists/${wlA.json.waitlist.id}`, {
    token: 'tok-b-user1',
  });
  assert.equal(crossDelete.status, 404);

  // Shop-a's waitlist is still intact
  const meA = await h.request('GET', `/api/liff/${SHOP_A}/me`, { token: 'tok-a-user1' });
  assert.equal(meA.json.waitlists.length, 1);

  // Cannot view or apply to shop-a's slot via shop-b
  const crossApplyGet = await h.request('GET', `/api/liff/${SHOP_B}/slots/slot-a-only/apply`, {
    token: 'tok-b-user1',
  });
  assert.equal(crossApplyGet.status, 404);

  const crossApplyPost = await h.request('POST', `/api/liff/${SHOP_B}/slots/slot-a-only/apply`, {
    token: 'tok-b-user1',
    body: { profile: { customerName: '山田花子', visitType: 'new', menuId: 'menu-b' } },
  });
  assert.equal(crossApplyPost.status, 404);
});

test('error logs and error responses never leak customerName, freeTextMenu, userId, or ID token', async () => {
  const secretName = `秘密氏名-${randomUUID()}`;
  const secretFreeText = `秘密施術内容-${randomUUID()}`;
  const secretUserId = `Usecret-${randomUUID().replaceAll('-', '')}`;
  const secretToken = `jwt.${randomUUID()}.secret-signature`;
  const leakedErrorMessage = `Backend boom for ${secretUserId} ${secretName} ${secretFreeText} ${secretToken}`;

  const failingStore = {
    async listMenus() {
      throw new Error(leakedErrorMessage);
    },
    async getMenu() {
      throw new Error(leakedErrorMessage);
    },
    async getWaitlistProfile() {
      throw new Error(leakedErrorMessage);
    },
    async upsertWaitlistProfile() {
      throw new Error(leakedErrorMessage);
    },
    async registerWaitlist() {
      throw new Error(leakedErrorMessage);
    },
    async listWaitlistsByUser() {
      throw new Error(leakedErrorMessage);
    },
    async cancelWaitlist() {
      throw new Error(leakedErrorMessage);
    },
    async getSlot() {
      throw new Error(leakedErrorMessage);
    },
    async submitApplication() {
      throw new Error(leakedErrorMessage);
    },
    async approveApplication() {
      throw new Error(leakedErrorMessage);
    },
    async rejectApplication() {
      throw new Error(leakedErrorMessage);
    },
    async timeoutApplication() {
      throw new Error(leakedErrorMessage);
    },
    async getApplication() {
      throw new Error(leakedErrorMessage);
    },
    async listApplicationsBySlot() {
      throw new Error(leakedErrorMessage);
    },
    async listApplicationsByUser() {
      throw new Error(leakedErrorMessage);
    },
    async listSlotsByDate() {
      throw new Error(leakedErrorMessage);
    },
    async listOpenSlots() {
      throw new Error(leakedErrorMessage);
    },
    async closeSlot() {
      throw new Error(leakedErrorMessage);
    },
    async getFlexWaitlist() {
      throw new Error(leakedErrorMessage);
    },
    async saveFlexWaitlist() {
      throw new Error(leakedErrorMessage);
    },
    async saveFlexWaitlistWithCondition() {
      throw new Error(leakedErrorMessage);
    },
    async saveProfileAndFlexWaitlist() {
      throw new Error(leakedErrorMessage);
    },
    async extendFlexWaitlist() {
      throw new Error(leakedErrorMessage);
    },
    async deleteFlexWaitlist() {
      throw new Error(leakedErrorMessage);
    },
  };

  const h = createHarness({
    store: failingStore,
    tokenMap: {
      [secretToken]: { userId: secretUserId, clientId: '2003333333' },
    },
  });

  const responses = [
    await h.request('GET', `/api/liff/${SHOP_NO_MENU}/config`),
    await h.request('GET', `/api/liff/${SHOP_NO_MENU}/me`, { token: secretToken }),
    await h.request('PUT', `/api/liff/${SHOP_NO_MENU}/profile`, {
      token: secretToken,
      body: { customerName: secretName, visitType: 'new', freeTextMenu: secretFreeText },
    }),
    await h.request('POST', `/api/liff/${SHOP_NO_MENU}/waitlists`, {
      token: secretToken,
      body: { targetDate: '2026-12-15' },
    }),
    await h.request('DELETE', `/api/liff/${SHOP_NO_MENU}/waitlists/wl-1`, { token: secretToken }),
    await h.request('PUT', `/api/liff/${SHOP_NO_MENU}/flex-waitlist`, {
      token: secretToken,
      body: {
        bands: ['weekday_evening'],
        profile: { customerName: secretName, visitType: 'new', freeTextMenu: secretFreeText },
      },
    }),
    await h.request('POST', `/api/liff/${SHOP_NO_MENU}/flex-waitlist/extend`, { token: secretToken }),
    await h.request('DELETE', `/api/liff/${SHOP_NO_MENU}/flex-waitlist`, { token: secretToken }),
    await h.request('GET', `/api/liff/${SHOP_NO_MENU}/slots/slot-1/apply`, { token: secretToken }),
    await h.request('POST', `/api/liff/${SHOP_NO_MENU}/slots/slot-1/apply`, {
      token: secretToken,
      body: { profile: { customerName: secretName, visitType: 'new', freeTextMenu: secretFreeText } },
    }),
  ];

  assert.equal(h.errorLogs.length, responses.length);

  for (const res of responses) {
    assert.equal(res.status, 500);
    assert.equal(res.json.error, 'internal_error');
    const serializedBody = JSON.stringify(res.json);
    for (const secret of [secretName, secretFreeText, secretUserId, secretToken]) {
      assert.equal(serializedBody.includes(secret), false);
    }
  }

  const allLogs = h.errorLogs.join('\n');
  for (const secret of [secretName, secretFreeText, secretUserId, secretToken]) {
    assert.equal(allLogs.includes(secret), false, `Error logs must not contain secret: ${secret}`);
  }

  // Also verify PII does not leak when staff push or timeout scheduling fails during POST /apply
  const h2 = createHarness({
    tokenMap: {
      [secretToken]: { userId: secretUserId, clientId: '2003333333' },
    },
    pushMessage: async () => {
      throw new Error(leakedErrorMessage);
    },
    scheduleApplicationTimeout: async () => {
      throw new Error(leakedErrorMessage);
    },
  });
  await h2.store.createSlot(SHOP_NO_MENU, 'slot-err', {
    startAt: new Date('2026-12-15T04:00:00Z'),
    durationMinutes: 60,
  });
  const applyRes = await h2.request('POST', `/api/liff/${SHOP_NO_MENU}/slots/slot-err/apply`, {
    token: secretToken,
    body: {
      profile: { customerName: secretName, visitType: 'new', freeTextMenu: secretFreeText },
    },
  });
  assert.equal(applyRes.status, 201);
  assert.ok(h2.errorLogs.length >= 2);
  const allApplyLogs = h2.errorLogs.join('\n');
  for (const secret of [secretName, secretFreeText, secretUserId, secretToken]) {
    assert.equal(allApplyLogs.includes(secret), false, `Apply logs must not contain secret: ${secret}`);
  }
});

test('POST /waitlists and GET /me return eligible openSlots sorted by startAt without sending Push', async () => {
  // 2026-12-14 10:00:00 JST
  const nowDate = new Date('2026-12-14T01:00:00Z');
  const h = createHarness({ nowDate });

  await h.store.createMenu(SHOP_A, 'cut', { name: 'カット', durationMinutes: 60, active: true });
  await h.store.createMenu(SHOP_A, 'perm', { name: 'パーマ', durationMinutes: 90, active: true });

  // Target date D1 = 2026-12-14 (JST)
  // 1) Eligible open slot at 14:00 JST (90m >= 60m)
  await h.store.createSlot(SHOP_A, 'slot-1400', {
    startAt: new Date('2026-12-14T05:00:00Z'), // 14:00 JST
    durationMinutes: 90,
  });
  // 2) Eligible open slot at 11:00 JST (exact 60m lead time boundary, 60m >= 60m)
  await h.store.createSlot(SHOP_A, 'slot-1100-exact-lead', {
    startAt: new Date('2026-12-14T02:00:00Z'), // 11:00 JST (now + 60m exactly)
    durationMinutes: 60,
  });
  // 3) Excluded: 59m59s ahead (past lead time boundary)
  await h.store.createSlot(SHOP_A, 'slot-1059-too-close', {
    startAt: new Date('2026-12-14T01:59:59Z'), // 10:59:59 JST
    durationMinutes: 60,
  });
  // 4) Excluded: shorter than menu duration (45m < 60m)
  await h.store.createSlot(SHOP_A, 'slot-1200-too-short', {
    startAt: new Date('2026-12-14T03:00:00Z'), // 12:00 JST
    durationMinutes: 45,
  });
  // 5) Excluded: default duration (30m < 60m)
  await h.store.createSlot(SHOP_A, 'slot-1230-default-30m', {
    startAt: new Date('2026-12-14T03:30:00Z'), // 12:30 JST
  });
  // 6) Excluded: blocked slot
  await h.store.createSlot(SHOP_A, 'slot-1300-blocked', {
    startAt: new Date('2026-12-14T04:00:00Z'), // 13:00 JST
    durationMinutes: 60,
  });
  await h.store.setSlotBlocked(SHOP_A, 'slot-1300-blocked', true);
  // 7) Excluded: closed slot
  await h.store.createSlot(SHOP_A, 'slot-1330-closed', {
    startAt: new Date('2026-12-14T04:30:00Z'), // 13:30 JST
    durationMinutes: 60,
  });
  await h.store.closeSlot(SHOP_A, { slotId: 'slot-1330-closed', reason: 'staff_cancelled' });
  // 8) Excluded: reserved slot (approved another user's application)
  await h.store.createSlot(SHOP_A, 'slot-1500-reserved', {
    startAt: new Date('2026-12-14T06:00:00Z'), // 15:00 JST
    durationMinutes: 60,
  });
  await h.store.submitApplication(SHOP_A, {
    applicationId: 'app-reserved-other',
    slotId: 'slot-1500-reserved',
    userId: 'Uother-1',
    customerName: '他顧客1',
    visitType: 'returning',
    menuId: 'cut',
    menuName: 'カット',
  });
  await h.store.approveApplication(SHOP_A, {
    slotId: 'slot-1500-reserved',
    applicationId: 'app-reserved-other',
  });
  // 9) Included: open slot already notified via Push AND has another user's reviewing application
  await h.store.createSlot(SHOP_A, 'slot-1600-push-and-reviewing', {
    startAt: new Date('2026-12-14T07:00:00Z'), // 16:00 JST
    durationMinutes: 60,
  });
  const acquired = await h.store.acquireRefillDispatch(SHOP_A, 'dispatch-1', {
    slotId: 'slot-1600-push-and-reviewing',
    recipients: [{ userId: 'Uother-2', menuId: 'cut', menuName: 'カット' }],
    batchNumber: 1,
  });
  assert.notEqual(acquired, 'busy');
  assert.notEqual(acquired, 'complete');
  await h.store.updateRefillDispatch(SHOP_A, 'dispatch-1', acquired.leaseUntil, {
    userId: 'Uother-2',
    failed: false,
  });
  await h.store.updateRefillDispatch(SHOP_A, 'dispatch-1', acquired.leaseUntil, { complete: true });
  await h.store.submitApplication(SHOP_A, {
    applicationId: 'app-reviewing-other',
    slotId: 'slot-1600-push-and-reviewing',
    userId: 'Uother-2',
    customerName: '他顧客2',
    visitType: 'new',
    menuId: 'cut',
    menuName: 'カット',
  });
  // 10) Excluded: open slot on a DIFFERENT date (2026-12-15)
  await h.store.createSlot(SHOP_A, 'slot-other-day', {
    startAt: new Date('2026-12-15T05:00:00Z'), // 2026-12-15 14:00 JST
    durationMinutes: 90,
  });
  // 11) Excluded: open slot on a DIFFERENT tenant (SHOP_B) on the same date
  await h.store.createSlot(SHOP_B, 'slot-other-tenant', {
    startAt: new Date('2026-12-14T05:00:00Z'),
    durationMinutes: 90,
  });

  // Save profile for user1 (cut = 60m)
  await h.request('PUT', `/api/liff/${SHOP_A}/profile`, {
    token: 'tok-a-user1',
    body: { customerName: '山田花子', visitType: 'returning', menuId: 'cut' },
  });

  // User1 already applied to slots in various statuses (reviewing, queued, rejected, timed_out) -> all excluded
  await h.store.createSlot(SHOP_A, 'slot-1700-self-reviewing', {
    startAt: new Date('2026-12-14T08:00:00Z'), // 17:00 JST
    durationMinutes: 60,
  });
  await h.store.submitApplication(SHOP_A, {
    applicationId: 'app-self-rev',
    slotId: 'slot-1700-self-reviewing',
    userId: 'Uuser-a1',
    customerName: '山田花子',
    visitType: 'returning',
    menuId: 'cut',
    menuName: 'カット',
  });

  await h.store.createSlot(SHOP_A, 'slot-1730-self-rejected', {
    startAt: new Date('2026-12-14T08:30:00Z'), // 17:30 JST
    durationMinutes: 60,
  });
  await h.store.submitApplication(SHOP_A, {
    applicationId: 'app-self-rej',
    slotId: 'slot-1730-self-rejected',
    userId: 'Uuser-a1',
    customerName: '山田花子',
    visitType: 'returning',
    menuId: 'cut',
    menuName: 'カット',
  });
  await h.store.rejectApplication(SHOP_A, {
    slotId: 'slot-1730-self-rejected',
    applicationId: 'app-self-rej',
  });

  await h.store.createSlot(SHOP_A, 'slot-1800-self-timedout', {
    startAt: new Date('2026-12-14T09:00:00Z'), // 18:00 JST
    durationMinutes: 60,
  });
  await h.store.submitApplication(SHOP_A, {
    applicationId: 'app-self-to',
    slotId: 'slot-1800-self-timedout',
    userId: 'Uuser-a1',
    customerName: '山田花子',
    visitType: 'returning',
    menuId: 'cut',
    menuName: 'カット',
    reviewTimeoutMinutes: 1,
  });
  h.setNow(new Date('2026-12-14T01:02:00Z')); // advance 2 minutes to allow timeout
  await h.store.timeoutApplication(SHOP_A, {
    slotId: 'slot-1800-self-timedout',
    applicationId: 'app-self-to',
  });
  // Restore clock to 10:00:00 JST so exact 60m lead boundary still holds
  h.setNow(nowDate);

  // Register waitlist for 2026-12-14
  const regD1 = await h.request('POST', `/api/liff/${SHOP_A}/waitlists`, {
    token: 'tok-a-user1',
    body: { targetDate: '2026-12-14' },
  });
  assert.equal(regD1.status, 201);
  assert.equal(h.pushes.length, 0, 'Waitlist registration must never send Push notifications');
  assert.deepEqual(
    regD1.json.openSlots.map((s) => s.slotId),
    ['slot-1100-exact-lead', 'slot-1400', 'slot-1600-push-and-reviewing'],
  );
  assert.deepEqual(regD1.json.openSlots[0], {
    slotId: 'slot-1100-exact-lead',
    startAt: '2026-12-14T02:00:00.000Z',
    endAt: '2026-12-14T03:00:00.000Z',
    durationMinutes: 60,
    timeRange: '12/14 11:00〜12:00',
  });
  assert.equal(regD1.json.openSlots[1].durationMinutes, 90);
  assert.equal(regD1.json.openSlots[1].timeRange, '12/14 14:00〜15:30');
  assert.equal('reviewingApplicationId' in regD1.json.openSlots[2], false);

  // Register waitlist for 2026-12-16 (no open slots)
  const regD3 = await h.request('POST', `/api/liff/${SHOP_A}/waitlists`, {
    token: 'tok-a-user1',
    body: { targetDate: '2026-12-16' },
  });
  assert.equal(regD3.status, 201);
  assert.deepEqual(regD3.json.openSlots, []);

  // GET /me returns openSlots per waitlist entry
  const meRes = await h.request('GET', `/api/liff/${SHOP_A}/me`, { token: 'tok-a-user1' });
  assert.equal(meRes.status, 200);
  assert.equal(h.pushes.length, 0, 'GET /me must never send Push notifications');
  assert.equal(meRes.json.waitlists.length, 2);
  assert.equal(meRes.json.waitlists[0].targetDate, '2026-12-14');
  assert.deepEqual(
    meRes.json.waitlists[0].openSlots.map((s) => s.slotId),
    ['slot-1100-exact-lead', 'slot-1400', 'slot-1600-push-and-reviewing'],
  );
  assert.equal(meRes.json.waitlists[1].targetDate, '2026-12-16');
  assert.deepEqual(meRes.json.waitlists[1].openSlots, []);

  // Advance clock by 1 second -> slot-1100-exact-lead is now 59m59s away and disappears from GET /me
  h.setNow(new Date('2026-12-14T01:00:01Z'));
  const meAfter1s = await h.request('GET', `/api/liff/${SHOP_A}/me`, { token: 'tok-a-user1' });
  assert.equal(meAfter1s.status, 200);
  assert.deepEqual(
    meAfter1s.json.waitlists[0].openSlots.map((s) => s.slotId),
    ['slot-1400', 'slot-1600-push-and-reviewing'],
  );
});

test('free-text menu customers receive openSlots regardless of slot duration', async () => {
  const nowDate = new Date('2026-12-14T01:00:00Z'); // 10:00 JST
  const h = createHarness({ nowDate });

  await h.store.createSlot(SHOP_NO_MENU, 'slot-default-30m', {
    startAt: new Date('2026-12-14T03:00:00Z'), // 12:00 JST (default 30m)
  });
  await h.store.createSlot(SHOP_NO_MENU, 'slot-15m', {
    startAt: new Date('2026-12-14T02:30:00Z'), // 11:30 JST (15m)
    durationMinutes: 15,
  });
  await h.store.createSlot(SHOP_NO_MENU, 'slot-120m', {
    startAt: new Date('2026-12-14T05:00:00Z'), // 14:00 JST (120m)
    durationMinutes: 120,
  });
  await h.store.createSlot(SHOP_NO_MENU, 'slot-blocked', {
    startAt: new Date('2026-12-14T04:00:00Z'),
    durationMinutes: 60,
  });
  await h.store.setSlotBlocked(SHOP_NO_MENU, 'slot-blocked', true);

  await h.request('PUT', `/api/liff/${SHOP_NO_MENU}/profile`, {
    token: 'tok-nomenu-user1',
    body: { customerName: '田中一郎', visitType: 'new', freeTextMenu: 'フルコース希望' },
  });

  const reg = await h.request('POST', `/api/liff/${SHOP_NO_MENU}/waitlists`, {
    token: 'tok-nomenu-user1',
    body: { targetDate: '2026-12-14' },
  });
  assert.equal(reg.status, 201);
  assert.deepEqual(
    reg.json.openSlots.map((s) => [s.slotId, s.durationMinutes]),
    [
      ['slot-15m', 15],
      ['slot-default-30m', 30],
      ['slot-120m', 120],
    ],
  );

  const me = await h.request('GET', `/api/liff/${SHOP_NO_MENU}/me`, { token: 'tok-nomenu-user1' });
  assert.equal(me.status, 200);
  assert.deepEqual(
    me.json.waitlists[0].openSlots.map((s) => s.slotId),
    ['slot-15m', 'slot-default-30m', 'slot-120m'],
  );
  assert.equal(h.pushes.length, 0);
});

test('openSlots extraction failures fall back to [] without failing POST /waitlists or GET /me and never log PII', async () => {
  const nowDate = new Date('2026-12-14T01:00:00Z');
  const secretName = `秘匿氏名-${randomUUID()}`;
  const secretFreeText = `秘匿施術-${randomUUID()}`;
  const secretUserId = `Usecret-${randomUUID().replaceAll('-', '')}`;
  const secretToken = `tok-${randomUUID()}`;
  const leakedMsg = `Store error for ${secretUserId} ${secretName} ${secretFreeText} ${secretToken}`;

  const baseStore = createInMemoryFirestoreAdapter(() => nowDate);
  await baseStore.createSlot(SHOP_NO_MENU, 'slot-1', {
    startAt: new Date('2026-12-14T05:00:00Z'),
    durationMinutes: 60,
  });

  // Case 1: listSlotsByDate throws
  let failSlots = true;
  let failApps = false;
  const wrappedStore = new Proxy(baseStore, {
    get(target, prop, receiver) {
      if (prop === 'listOpenSlots') {
        return async (...args) => {
          if (failSlots) throw new Error(leakedMsg);
          return target.listOpenSlots(...args);
        };
      }
      if (prop === 'listSlotsByDate') {
        return async (...args) => {
          if (failSlots) throw new Error(leakedMsg);
          return target.listSlotsByDate(...args);
        };
      }
      if (prop === 'listApplicationsByUser') {
        return async (...args) => {
          if (failApps) throw new Error(leakedMsg);
          return target.listApplicationsByUser(...args);
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });

  const h = createHarness({
    nowDate,
    store: wrappedStore,
    tokenMap: {
      [secretToken]: { userId: secretUserId, clientId: '2003333333' },
    },
  });

  await h.request('PUT', `/api/liff/${SHOP_NO_MENU}/profile`, {
    token: secretToken,
    body: { customerName: secretName, visitType: 'new', freeTextMenu: secretFreeText },
  });

  const regWhenSlotsFail = await h.request('POST', `/api/liff/${SHOP_NO_MENU}/waitlists`, {
    token: secretToken,
    body: { targetDate: '2026-12-14' },
  });
  assert.equal(regWhenSlotsFail.status, 201);
  assert.deepEqual(regWhenSlotsFail.json.openSlots, []);

  const meWhenSlotsFail = await h.request('GET', `/api/liff/${SHOP_NO_MENU}/me`, {
    token: secretToken,
  });
  assert.equal(meWhenSlotsFail.status, 200);
  assert.equal(meWhenSlotsFail.json.waitlists.length, 1);
  assert.deepEqual(meWhenSlotsFail.json.waitlists[0].openSlots, []);

  // Case 2: listApplicationsByUser throws (slots exist, so app lookup runs and fails)
  failSlots = false;
  failApps = true;

  const meWhenAppsFail = await h.request('GET', `/api/liff/${SHOP_NO_MENU}/me`, {
    token: secretToken,
  });
  assert.equal(meWhenAppsFail.status, 200);
  assert.deepEqual(meWhenAppsFail.json.waitlists[0].openSlots, []);

  const regWhenAppsFail = await h.request('POST', `/api/liff/${SHOP_NO_MENU}/waitlists`, {
    token: secretToken,
    body: { targetDate: '2026-12-15' },
  });
  assert.equal(regWhenAppsFail.status, 201);
  assert.deepEqual(regWhenAppsFail.json.openSlots, []);

  assert.ok(h.errorLogs.length >= 3, 'Expected safe error logs when open-slot finder fails');
  const allLogs = h.errorLogs.join('\n');
  for (const secret of [secretName, secretFreeText, secretUserId, secretToken]) {
    assert.equal(allLogs.includes(secret), false, `Logs must not contain secret: ${secret}`);
  }
  assert.equal(h.pushes.length, 0);
});

test('findOpenSlotsForDate supports listApplicationsBySlot fallback and direct getMenu resolution', async () => {
  const nowDate = new Date('2026-12-14T01:00:00Z');
  const baseStore = createInMemoryFirestoreAdapter(() => nowDate);
  await baseStore.createMenu(SHOP_A, 'cut', { name: 'カット', durationMinutes: 60, active: true });
  await baseStore.createSlot(SHOP_A, 'slot-applied', {
    startAt: new Date('2026-12-14T04:00:00Z'),
    durationMinutes: 60,
  });
  await baseStore.createSlot(SHOP_A, 'slot-open', {
    startAt: new Date('2026-12-14T05:00:00Z'),
    durationMinutes: 60,
  });
  await baseStore.submitApplication(SHOP_A, {
    applicationId: 'app-1',
    slotId: 'slot-applied',
    userId: 'Uuser-a1',
    customerName: '山田花子',
    visitType: 'new',
    menuId: 'cut',
    menuName: 'カット',
  });

  // Minimal repository without listApplicationsByUser -> falls back to listApplicationsBySlot
  const slotOnlyRepo = {
    listSlotsByDate: (tenantId, targetDate) => baseStore.listSlotsByDate(tenantId, targetDate),
    getMenu: (tenantId, menuId) => baseStore.getMenu(tenantId, menuId),
    listApplicationsBySlot: (tenantId, slotId) => baseStore.listApplicationsBySlot(tenantId, slotId),
  };

  const results = await findOpenSlotsForDate({
    store: slotOnlyRepo,
    tenantId: SHOP_A,
    targetDate: '2026-12-14',
    userId: 'Uuser-a1',
    menuId: 'cut',
    now: nowDate,
  });
  assert.deepEqual(
    results.map((s) => s.slotId),
    ['slot-open'],
  );
});

test('PUT/POST extend/DELETE /flex-waitlist lifecycle, validation, 60-day TTL, and tenant/user isolation', async () => {
  // 2026-12-17 10:00:00 JST (Thursday)
  const startNow = new Date('2026-12-17T01:00:00Z');
  const h = createHarness({ nowDate: startNow });
  await h.store.createMenu(SHOP_A, 'cut', { name: 'カット', durationMinutes: 60, active: true });
  await h.store.createMenu(SHOP_A, 'inactive', { name: '休止', durationMinutes: 30, active: false });

  // Invalid JSON / oversized body
  assert.equal((await h.request('PUT', `/api/liff/${SHOP_A}/flex-waitlist`, {
    token: 'tok-a-user1',
    rawBody: '{bad',
  })).status, 400);
  assert.equal((await h.request('PUT', `/api/liff/${SHOP_A}/flex-waitlist`, {
    token: 'tok-a-user1',
    rawBody: JSON.stringify({ bands: ['weekday_morning'], pad: 'a'.repeat(70 * 1024) }),
  })).status, 413);

  // Invalid bands: empty, non-array, invalid item, >6 items
  for (const badBands of [
    [],
    null,
    undefined,
    'weekday_morning',
    ['weekday_midnight'],
    ['weekday_morning', 123],
    [
      'weekday_morning',
      'weekday_afternoon',
      'weekday_evening',
      'holiday_morning',
      'holiday_afternoon',
      'holiday_evening',
      'weekday_morning',
    ],
  ]) {
    const res = await h.request('PUT', `/api/liff/${SHOP_A}/flex-waitlist`, {
      token: 'tok-a-user1',
      body: { bands: badBands },
    });
    assert.equal(res.status, 400);
    assert.equal(res.json.error, 'invalid_bands');
  }

  // Without profile -> 400 profile_required
  const noProfile = await h.request('PUT', `/api/liff/${SHOP_A}/flex-waitlist`, {
    token: 'tok-a-user1',
    body: { bands: ['holiday_morning'] },
  });
  assert.equal(noProfile.status, 400);
  assert.equal(noProfile.json.error, 'profile_required');

  // Invalid inline profile -> 400 and does NOT save flexWaitlist
  const badInlineProfile = await h.request('PUT', `/api/liff/${SHOP_A}/flex-waitlist`, {
    token: 'tok-a-user1',
    body: {
      bands: ['holiday_morning'],
      profile: { customerName: '山田花子', visitType: 'new', menuId: 'inactive' },
    },
  });
  assert.equal(badInlineProfile.status, 400);
  assert.equal(badInlineProfile.json.error, 'invalid_menu');
  assert.equal(await h.store.getFlexWaitlist(SHOP_A, 'Uuser-a1', startNow), null);

  // First-time save with inline profile + 2 bands (out of canonical order -> normalized)
  const firstSave = await h.request('PUT', `/api/liff/${SHOP_A}/flex-waitlist`, {
    token: 'tok-a-user1',
    body: {
      bands: ['holiday_morning', 'weekday_evening'],
      profile: { customerName: '山田花子', visitType: 'returning', menuId: 'cut' },
    },
  });
  assert.equal(firstSave.status, 200);
  assert.deepEqual(firstSave.json.flexWaitlist.bands, ['weekday_evening', 'holiday_morning']);
  assert.deepEqual(firstSave.json.flexWaitlist.bandLabels, ['平日 夜', '土日祝 午前']);
  assert.equal(firstSave.json.flexWaitlist.expiresAt, '2027-02-15T01:00:00.000Z');
  assert.equal(firstSave.json.flexWaitlist.expiresAtDate, '2027-02-15');
  assert.equal(firstSave.json.flexWaitlist.expiresAtLabel, '2/15');
  assert.equal(firstSave.json.profile.customerName, '山田花子');
  assert.equal(firstSave.json.profile.menuId, 'cut');
  assert.deepEqual(firstSave.json.openSlots, []);

  // Update bands (all 6 bands) reusing existing profile without passing profile in body
  const updateAll6 = await h.request('PUT', `/api/liff/${SHOP_A}/flex-waitlist`, {
    token: 'tok-a-user1',
    body: {
      bands: [
        'holiday_evening',
        'holiday_afternoon',
        'holiday_morning',
        'weekday_evening',
        'weekday_afternoon',
        'weekday_morning',
      ],
    },
  });
  assert.equal(updateAll6.status, 200);
  assert.deepEqual(updateAll6.json.flexWaitlist.bands, [
    'weekday_morning',
    'weekday_afternoon',
    'weekday_evening',
    'holiday_morning',
    'holiday_afternoon',
    'holiday_evening',
  ]);
  assert.equal(updateAll6.json.flexWaitlist.bandLabels.length, 6);

  // Isolation: user2 in shop-a and user1 in shop-b cannot see or extend user1's flex waitlist
  const meUser2 = await h.request('GET', `/api/liff/${SHOP_A}/me`, { token: 'tok-a-user2' });
  assert.equal(meUser2.status, 200);
  assert.equal(meUser2.json.flexWaitlist, null);
  assert.deepEqual(meUser2.json.flexOpenSlots, []);

  const extendUser2 = await h.request('POST', `/api/liff/${SHOP_A}/flex-waitlist/extend`, {
    token: 'tok-a-user2',
  });
  assert.equal(extendUser2.status, 404);

  const meShopB = await h.request('GET', `/api/liff/${SHOP_B}/me`, { token: 'tok-b-user1' });
  assert.equal(meShopB.status, 200);
  assert.equal(meShopB.json.flexWaitlist, null);

  const deleteShopB = await h.request('DELETE', `/api/liff/${SHOP_B}/flex-waitlist`, {
    token: 'tok-b-user1',
  });
  assert.equal(deleteShopB.status, 200);
  assert.deepEqual(deleteShopB.json, { deleted: false, status: 'not_found' });

  // Advance clock by 10 days -> extend refreshes expiresAt to now + 60 days (2027-02-25)
  h.setNow(new Date('2026-12-27T01:00:00Z'));
  const extended = await h.request('POST', `/api/liff/${SHOP_A}/flex-waitlist/extend`, {
    token: 'tok-a-user1',
  });
  assert.equal(extended.status, 200);
  assert.equal(extended.json.flexWaitlist.expiresAt, '2027-02-25T01:00:00.000Z');
  assert.equal(extended.json.flexWaitlist.expiresAtDate, '2027-02-25');
  assert.equal(extended.json.flexWaitlist.expiresAtLabel, '2/25');

  // Advance clock past expiration (61 days after extend) -> GET /me returns null, extend returns 404
  h.setNow(new Date('2027-02-26T01:00:00Z'));
  const expiredMe = await h.request('GET', `/api/liff/${SHOP_A}/me`, { token: 'tok-a-user1' });
  assert.equal(expiredMe.status, 200);
  assert.equal(expiredMe.json.flexWaitlist, null);
  assert.deepEqual(expiredMe.json.flexOpenSlots, []);

  const extendExpired = await h.request('POST', `/api/liff/${SHOP_A}/flex-waitlist/extend`, {
    token: 'tok-a-user1',
  });
  assert.equal(extendExpired.status, 404);

  // Re-register on fresh clock, then delete twice (idempotent: deleted: true then deleted: false)
  h.setNow(startNow);
  const reSave = await h.request('PUT', `/api/liff/${SHOP_A}/flex-waitlist`, {
    token: 'tok-a-user1',
    body: { bands: ['holiday_morning'] },
  });
  assert.equal(reSave.status, 200);

  const del1 = await h.request('DELETE', `/api/liff/${SHOP_A}/flex-waitlist`, {
    token: 'tok-a-user1',
  });
  assert.equal(del1.status, 200);
  assert.deepEqual(del1.json, { deleted: true, status: 'deleted' });

  const del2 = await h.request('DELETE', `/api/liff/${SHOP_A}/flex-waitlist`, {
    token: 'tok-a-user1',
  });
  assert.equal(del2.status, 200);
  assert.deepEqual(del2.json, { deleted: false, status: 'not_found' });

  const afterDelMe = await h.request('GET', `/api/liff/${SHOP_A}/me`, { token: 'tok-a-user1' });
  assert.equal(afterDelMe.status, 200);
  assert.equal(afterDelMe.json.flexWaitlist, null);
  assert.deepEqual(afterDelMe.json.flexOpenSlots, []);
  assert.equal(h.pushes.length, 0);
});

test('PUT /flex-waitlist and GET /me return matching flexOpenSlots (excluding wrong band, filled, closed, past lead time, >30d, short duration, applied) without Push', async () => {
  // 2026-12-17 16:00:00 JST (Thursday, weekday)
  const nowDate = new Date('2026-12-17T07:00:00Z');
  const h = createHarness({ nowDate });
  await h.store.createMenu(SHOP_A, 'cut', { name: 'カット', durationMinutes: 60, active: true });

  // User will choose: ['weekday_evening', 'holiday_morning']
  // 1a) Excluded: today (Thu 2026-12-17) 17:00:00 JST (exact 60m00s lead boundary -> must be excluded for flex!)
  await h.store.createSlot(SHOP_A, 'slot-thu-1700-exact-60m', {
    startAt: new Date('2026-12-17T08:00:00Z'), // 17:00:00 JST (exact 60m ahead)
    durationMinutes: 60,
  });
  // 1b) Included: today (Thu 2026-12-17) 17:00:01 JST (60m01s lead -> strictly > 60m, 60m duration)
  await h.store.createSlot(SHOP_A, 'slot-thu-170001-ok', {
    startAt: new Date('2026-12-17T08:00:01Z'), // 17:00:01 JST
    durationMinutes: 60,
  });
  // 2) Included: Saturday 2026-12-19 10:00 JST (holiday_morning, 90m >= 60m)
  await h.store.createSlot(SHOP_A, 'slot-sat-1000-ok', {
    startAt: new Date('2026-12-19T01:00:00Z'), // 10:00 JST
    durationMinutes: 90,
  });
  // 3) Included: National holiday Friday 2027-01-01 (元日) 11:00 JST (holiday_morning, within 30d)
  await h.store.createSlot(SHOP_A, 'slot-jan1-1100-holiday-ok', {
    startAt: new Date('2027-01-01T02:00:00Z'), // 11:00 JST
    durationMinutes: 60,
  });
  // 4) Included: Exact +30 days JST = Saturday 2027-01-16 09:30 JST (holiday_morning)
  await h.store.createSlot(SHOP_A, 'slot-day30-sat-0930-ok', {
    startAt: new Date('2027-01-16T00:30:00Z'), // 09:30 JST
    durationMinutes: 60,
  });
  // 5) Excluded: +31 days JST = Sunday 2027-01-17 10:00 JST (beyond 30-day window!)
  await h.store.createSlot(SHOP_A, 'slot-day31-sun-1000-too-far', {
    startAt: new Date('2027-01-17T01:00:00Z'), // 10:00 JST
    durationMinutes: 60,
  });
  // 6) Excluded: Wrong band (Fri 2026-12-18 10:00 JST -> weekday_morning)
  await h.store.createSlot(SHOP_A, 'slot-fri-1000-wrong-band', {
    startAt: new Date('2026-12-18T01:00:00Z'), // 10:00 JST
    durationMinutes: 60,
  });
  // 7) Excluded: Wrong band (Sat 2026-12-19 14:00 JST -> holiday_afternoon)
  await h.store.createSlot(SHOP_A, 'slot-sat-1400-wrong-band', {
    startAt: new Date('2026-12-19T05:00:00Z'), // 14:00 JST
    durationMinutes: 60,
  });
  // 8) Excluded: Past lead-time boundary (Thu 2026-12-17 16:59:59 JST -> weekday_afternoon anyway; also test 17:00 after +1s)
  await h.store.createSlot(SHOP_A, 'slot-thu-1730-short', {
    startAt: new Date('2026-12-17T08:30:00Z'), // 17:30 JST (weekday_evening)
    durationMinutes: 45, // < 60m
  });
  // 9) Excluded: blocked slot
  await h.store.createSlot(SHOP_A, 'slot-sat-1030-blocked', {
    startAt: new Date('2026-12-19T01:30:00Z'),
    durationMinutes: 60,
  });
  await h.store.setSlotBlocked(SHOP_A, 'slot-sat-1030-blocked', true);
  // 10) Excluded: closed slot
  await h.store.createSlot(SHOP_A, 'slot-sat-1100-closed', {
    startAt: new Date('2026-12-19T02:00:00Z'),
    durationMinutes: 60,
  });
  await h.store.closeSlot(SHOP_A, { slotId: 'slot-sat-1100-closed', reason: 'staff_cancelled' });
  // 11) Excluded: reserved slot
  await h.store.createSlot(SHOP_A, 'slot-sat-1130-reserved', {
    startAt: new Date('2026-12-19T02:30:00Z'),
    durationMinutes: 60,
  });
  await h.store.submitApplication(SHOP_A, {
    applicationId: 'app-other-res',
    slotId: 'slot-sat-1130-reserved',
    userId: 'Uother-1',
    customerName: '他客',
    visitType: 'returning',
    menuId: 'cut',
    menuName: 'カット',
  });
  await h.store.approveApplication(SHOP_A, {
    slotId: 'slot-sat-1130-reserved',
    applicationId: 'app-other-res',
  });
  // 12) Excluded: already applied by same user (Uuser-a1)
  await h.store.createSlot(SHOP_A, 'slot-sun-1000-self-applied', {
    startAt: new Date('2026-12-20T01:00:00Z'), // Sun 10:00 JST (holiday_morning)
    durationMinutes: 60,
  });
  await h.store.submitApplication(SHOP_A, {
    applicationId: 'app-self-1',
    slotId: 'slot-sun-1000-self-applied',
    userId: 'Uuser-a1',
    customerName: '山田花子',
    visitType: 'returning',
    menuId: 'cut',
    menuName: 'カット',
  });
  // 13) Excluded: other tenant slot in same band
  await h.store.createSlot(SHOP_B, 'slot-shop-b-sat-1000', {
    startAt: new Date('2026-12-19T01:00:00Z'),
    durationMinutes: 60,
  });

  // Save profile + register a date waitlist on 2026-12-19 AND flex waitlist
  await h.request('PUT', `/api/liff/${SHOP_A}/profile`, {
    token: 'tok-a-user1',
    body: { customerName: '山田花子', visitType: 'returning', menuId: 'cut' },
  });
  const dateReg = await h.request('POST', `/api/liff/${SHOP_A}/waitlists`, {
    token: 'tok-a-user1',
    body: { targetDate: '2026-12-19' },
  });
  assert.equal(dateReg.status, 201);
  // Date waitlist matches both 10:00 and 14:00 on 12/19
  assert.deepEqual(
    dateReg.json.openSlots.map((s) => s.slotId),
    ['slot-sat-1000-ok', 'slot-sat-1400-wrong-band'],
  );

  const flexReg = await h.request('PUT', `/api/liff/${SHOP_A}/flex-waitlist`, {
    token: 'tok-a-user1',
    body: { bands: ['holiday_morning', 'weekday_evening'] },
  });
  assert.equal(flexReg.status, 200);
  assert.deepEqual(
    flexReg.json.openSlots.map((s) => s.slotId),
    [
      'slot-thu-170001-ok',
      'slot-sat-1000-ok',
      'slot-jan1-1100-holiday-ok',
      'slot-day30-sat-0930-ok',
    ],
  );
  assert.equal(h.pushes.length, 0);

  // GET /me returns BOTH date waitlists (#126 intact) AND flexWaitlist + flexOpenSlots
  const me = await h.request('GET', `/api/liff/${SHOP_A}/me`, { token: 'tok-a-user1' });
  assert.equal(me.status, 200);
  assert.equal(me.json.waitlists.length, 1);
  assert.deepEqual(
    me.json.waitlists[0].openSlots.map((s) => s.slotId),
    ['slot-sat-1000-ok', 'slot-sat-1400-wrong-band'],
  );
  assert.deepEqual(me.json.flexWaitlist.bands, ['weekday_evening', 'holiday_morning']);
  assert.deepEqual(
    me.json.flexOpenSlots.map((s) => s.slotId),
    [
      'slot-thu-170001-ok',
      'slot-sat-1000-ok',
      'slot-jan1-1100-holiday-ok',
      'slot-day30-sat-0930-ok',
    ],
  );

  // Advance clock by 1 second -> slot-thu-170001-ok is now exact 60m00s away -> excluded!
  h.setNow(new Date('2026-12-17T07:00:01Z'));
  const meAfter1s = await h.request('GET', `/api/liff/${SHOP_A}/me`, { token: 'tok-a-user1' });
  assert.equal(meAfter1s.status, 200);
  assert.deepEqual(
    meAfter1s.json.flexOpenSlots.map((s) => s.slotId),
    [
      'slot-sat-1000-ok',
      'slot-jan1-1100-holiday-ok',
      'slot-day30-sat-0930-ok',
    ],
  );
  assert.equal(h.pushes.length, 0);
});

test('flex-waitlist free-text store matches any slot duration and openSlots extraction errors fall back to [] without PII logs', async () => {
  const nowDate = new Date('2026-12-17T01:00:00Z'); // Thu 10:00 JST
  const secretName = `秘匿ゆる客-${randomUUID()}`;
  const secretFreeText = `秘匿ゆる施術-${randomUUID()}`;
  const secretUserId = `Uflexsec-${randomUUID().replaceAll('-', '')}`;
  const secretToken = `tok-flex-${randomUUID()}`;
  const leakedMsg = `Flex store fail for ${secretUserId} ${secretName} ${secretFreeText} ${secretToken}`;

  const baseStore = createInMemoryFirestoreAdapter(() => nowDate);
  await baseStore.createSlot(SHOP_NO_MENU, 'slot-sat-15m', {
    startAt: new Date('2026-12-19T01:00:00Z'), // Sat 10:00 JST (holiday_morning)
    durationMinutes: 15,
  });

  let failSlots = false;
  let failApps = false;
  const wrappedStore = new Proxy(baseStore, {
    get(target, prop, receiver) {
      if (prop === 'listOpenSlots') {
        return async (...args) => {
          if (failSlots) throw new Error(leakedMsg);
          return target.listOpenSlots(...args);
        };
      }
      if (prop === 'listSlotsByDate') {
        return async (...args) => {
          if (failSlots) throw new Error(leakedMsg);
          return target.listSlotsByDate(...args);
        };
      }
      if (prop === 'listApplicationsByUser') {
        return async (...args) => {
          if (failApps) throw new Error(leakedMsg);
          return target.listApplicationsByUser(...args);
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });

  const h = createHarness({
    nowDate,
    store: wrappedStore,
    tokenMap: {
      [secretToken]: { userId: secretUserId, clientId: '2003333333' },
    },
  });

  // Free-text store: 15m slot matches
  const okSave = await h.request('PUT', `/api/liff/${SHOP_NO_MENU}/flex-waitlist`, {
    token: secretToken,
    body: {
      bands: ['holiday_morning'],
      profile: { customerName: secretName, visitType: 'new', freeTextMenu: secretFreeText },
    },
  });
  assert.equal(okSave.status, 200);
  assert.deepEqual(okSave.json.openSlots.map((s) => s.slotId), ['slot-sat-15m']);

  // listSlotsByDate throws -> PUT /flex-waitlist and GET /me both succeed with []
  failSlots = true;
  const saveWhenSlotsFail = await h.request('PUT', `/api/liff/${SHOP_NO_MENU}/flex-waitlist`, {
    token: secretToken,
    body: { bands: ['holiday_morning'] },
  });
  assert.equal(saveWhenSlotsFail.status, 200);
  assert.deepEqual(saveWhenSlotsFail.json.openSlots, []);

  const meWhenSlotsFail = await h.request('GET', `/api/liff/${SHOP_NO_MENU}/me`, {
    token: secretToken,
  });
  assert.equal(meWhenSlotsFail.status, 200);
  assert.ok(meWhenSlotsFail.json.flexWaitlist);
  assert.deepEqual(meWhenSlotsFail.json.flexOpenSlots, []);

  // listApplicationsByUser throws -> fallback to []
  failSlots = false;
  failApps = true;
  const meWhenAppsFail = await h.request('GET', `/api/liff/${SHOP_NO_MENU}/me`, {
    token: secretToken,
  });
  assert.equal(meWhenAppsFail.status, 200);
  assert.deepEqual(meWhenAppsFail.json.flexOpenSlots, []);

  assert.ok(h.errorLogs.length >= 3);
  const allLogs = h.errorLogs.join('\n');
  for (const secret of [secretName, secretFreeText, secretUserId, secretToken]) {
    assert.equal(allLogs.includes(secret), false, `Flex logs must not contain secret: ${secret}`);
  }
  assert.equal(h.pushes.length, 0);
});

test('findOpenSlotsForFlexWaitlist supports listApplicationsBySlot fallback and direct getMenu resolution', async () => {
  const nowDate = new Date('2026-12-17T01:00:00Z'); // Thu 10:00 JST
  const baseStore = createInMemoryFirestoreAdapter(() => nowDate);
  await baseStore.createMenu(SHOP_A, 'cut', { name: 'カット', durationMinutes: 60, active: true });
  await baseStore.createSlot(SHOP_A, 'slot-sat-applied', {
    startAt: new Date('2026-12-19T01:00:00Z'), // Sat 10:00 JST
    durationMinutes: 60,
  });
  await baseStore.createSlot(SHOP_A, 'slot-sat-open', {
    startAt: new Date('2026-12-19T02:00:00Z'), // Sat 11:00 JST
    durationMinutes: 60,
  });
  await baseStore.submitApplication(SHOP_A, {
    applicationId: 'app-flex-1',
    slotId: 'slot-sat-applied',
    userId: 'Uuser-a1',
    customerName: '山田花子',
    visitType: 'new',
    menuId: 'cut',
    menuName: 'カット',
  });

  const slotOnlyRepo = {
    listSlotsByDate: (tenantId, targetDate) => baseStore.listSlotsByDate(tenantId, targetDate),
    getMenu: (tenantId, menuId) => baseStore.getMenu(tenantId, menuId),
    listApplicationsBySlot: (tenantId, slotId) => baseStore.listApplicationsBySlot(tenantId, slotId),
  };

  const results = await findOpenSlotsForFlexWaitlist({
    store: slotOnlyRepo,
    tenantId: SHOP_A,
    userId: 'Uuser-a1',
    bands: ['holiday_morning'],
    menuId: 'cut',
    now: nowDate,
  });
  assert.deepEqual(results.map((s) => s.slotId), ['slot-sat-open']);

  // Invalid bands safely return []
  const invalidBands = await findOpenSlotsForFlexWaitlist({
    store: slotOnlyRepo,
    tenantId: SHOP_A,
    userId: 'Uuser-a1',
    bands: [],
    menuId: 'cut',
    now: nowDate,
  });
  assert.deepEqual(invalidBands, []);
});

test('findOpenSlotsForFlexWaitlist executes a single open-slot Firestore query even when all 6 bands are selected', async () => {
  const nowDate = new Date('2026-12-17T07:00:00Z'); // Thu 16:00:00 JST
  const docs = new Map();
  const slotQueries = [];

  function makeCollection(path) {
    return {
      async get() {
        const prefix = `${path}/`;
        const matched = [];
        for (const [key, data] of docs.entries()) {
          if (key.startsWith(prefix) && !key.slice(prefix.length).includes('/')) {
            matched.push({ id: key.slice(prefix.length), data: () => structuredClone(data) });
          }
        }
        return { docs: matched };
      },
      where(field, op, value) {
        return {
          async get() {
            if (path.endsWith('/slots')) {
              slotQueries.push({ path, field, op, value });
            }
            const prefix = `${path}/`;
            const matched = [];
            for (const [key, data] of docs.entries()) {
              if (!key.startsWith(prefix) || key.slice(prefix.length).includes('/')) continue;
              const fv = data[field];
              const ok = op === 'array-contains'
                ? Array.isArray(fv) && fv.includes(value)
                : fv === value;
              if (ok) {
                matched.push({ id: key.slice(prefix.length), data: () => structuredClone(data) });
              }
            }
            return { docs: matched };
          },
        };
      },
    };
  }

  const fakeFirestore = {
    collection: (path) => makeCollection(path),
    doc: (path) => ({
      path,
      async get() {
        return { data: () => (docs.has(path) ? structuredClone(docs.get(path)) : undefined) };
      },
      async create(data) {
        if (docs.has(path)) throw new Error('ALREADY_EXISTS');
        docs.set(path, structuredClone(data));
      },
    }),
    async runTransaction(fn) {
      const staged = new Map();
      const deleted = new Set();
      const tx = {
        async get(target) {
          if (typeof target.get === 'function') return target.get();
          const p = target.path;
          return { data: () => (docs.has(p) ? structuredClone(docs.get(p)) : undefined) };
        },
        set(ref, data) {
          deleted.delete(ref.path);
          staged.set(ref.path, structuredClone(data));
        },
        create(ref, data) {
          if (docs.has(ref.path) || staged.has(ref.path)) throw new Error('ALREADY_EXISTS');
          staged.set(ref.path, structuredClone(data));
        },
        update(ref, patch) {
          const prev = staged.get(ref.path) ?? docs.get(ref.path) ?? {};
          staged.set(ref.path, { ...structuredClone(prev), ...structuredClone(patch) });
        },
        delete(ref) {
          staged.delete(ref.path);
          deleted.add(ref.path);
        },
      };
      const result = await fn(tx);
      for (const p of deleted) docs.delete(p);
      for (const [p, v] of staged.entries()) docs.set(p, v);
      return result;
    },
  };

  const adapter = createFirestoreAdapter(fakeFirestore, () => nowDate);
  await adapter.createMenu(SHOP_A, 'cut', { name: 'カット', durationMinutes: 60, active: true });
  await adapter.createSlot(SHOP_A, 'slot-open-ok', {
    startAt: new Date('2026-12-19T01:00:00Z'), // Sat 10:00 JST
    durationMinutes: 60,
  });
  await adapter.createSlot(SHOP_A, 'slot-exact-60m', {
    startAt: new Date('2026-12-17T08:00:00Z'), // Thu 17:00:00 JST (exact 60m -> excluded)
    durationMinutes: 60,
  });
  await adapter.createSlot(SHOP_A, 'slot-too-far', {
    startAt: new Date('2027-01-17T01:00:00Z'), // +31d JST -> excluded
    durationMinutes: 60,
  });
  await adapter.createSlot(SHOP_A, 'slot-blocked', {
    startAt: new Date('2026-12-20T01:00:00Z'),
    durationMinutes: 60,
  });
  await adapter.setSlotBlocked(SHOP_A, 'slot-blocked', true);

  slotQueries.length = 0;
  const results = await findOpenSlotsForFlexWaitlist({
    store: adapter,
    tenantId: SHOP_A,
    userId: 'Uuser-a1',
    bands: [
      'weekday_morning',
      'weekday_afternoon',
      'weekday_evening',
      'holiday_morning',
      'holiday_afternoon',
      'holiday_evening',
    ],
    menuId: 'cut',
    now: nowDate,
  });

  assert.deepEqual(results.map((s) => s.slotId), ['slot-open-ok']);
  assert.equal(slotQueries.length, 1, `Expected exactly 1 Firestore slot query for all 6 bands, got ${slotQueries.length}`);
  assert.deepEqual(slotQueries[0], {
    path: `tenants/${SHOP_A}/slots`,
    field: 'status',
    op: '==',
    value: 'open',
  });
});

test('PUT /flex-waitlist with inline profile uses real FirestoreAdapter.saveProfileAndFlexWaitlist transaction atomically (0 docs on mid-tx or commit failure)', async () => {
  const nowDate = new Date('2026-12-17T01:00:00Z');
  const docs = new Map();
  let txCount = 0;
  let failOnFlexWrite = false;
  let failOnCommit = false;

  function makeCollection(path) {
    return {
      async get() {
        const prefix = `${path}/`;
        const matched = [];
        for (const [key, data] of docs.entries()) {
          if (key.startsWith(prefix) && !key.slice(prefix.length).includes('/')) {
            matched.push({ id: key.slice(prefix.length), data: () => structuredClone(data) });
          }
        }
        return { docs: matched };
      },
      where(field, op, value) {
        return {
          async get() {
            const prefix = `${path}/`;
            const matched = [];
            for (const [key, data] of docs.entries()) {
              if (!key.startsWith(prefix) || key.slice(prefix.length).includes('/')) continue;
              const fv = data[field];
              const ok = op === 'array-contains'
                ? Array.isArray(fv) && fv.includes(value)
                : fv === value;
              if (ok) {
                matched.push({ id: key.slice(prefix.length), data: () => structuredClone(data) });
              }
            }
            return { docs: matched };
          },
        };
      },
    };
  }

  const fakeFirestore = {
    collection: (path) => makeCollection(path),
    doc: (path) => ({
      path,
      async get() {
        return { data: () => (docs.has(path) ? structuredClone(docs.get(path)) : undefined) };
      },
      async create(data) {
        if (docs.has(path)) throw new Error('ALREADY_EXISTS');
        docs.set(path, structuredClone(data));
      },
    }),
    async runTransaction(fn) {
      txCount += 1;
      const staged = new Map();
      const deleted = new Set();
      const tx = {
        async get(target) {
          if (typeof target.get === 'function') return target.get();
          const p = target.path;
          return { data: () => (docs.has(p) ? structuredClone(docs.get(p)) : undefined) };
        },
        set(ref, data) {
          if (failOnFlexWrite && ref.path.includes('/flexWaitlists/')) {
            throw new Error('Mid-transaction flex write failed');
          }
          deleted.delete(ref.path);
          staged.set(ref.path, structuredClone(data));
        },
        create(ref, data) {
          if (docs.has(ref.path) || staged.has(ref.path)) throw new Error('ALREADY_EXISTS');
          staged.set(ref.path, structuredClone(data));
        },
        update(ref, patch) {
          const prev = staged.get(ref.path) ?? docs.get(ref.path) ?? {};
          staged.set(ref.path, { ...structuredClone(prev), ...structuredClone(patch) });
        },
        delete(ref) {
          staged.delete(ref.path);
          deleted.add(ref.path);
        },
      };
      const result = await fn(tx);
      if (failOnCommit) {
        throw new Error('Firestore transaction commit failed');
      }
      for (const p of deleted) docs.delete(p);
      for (const [p, v] of staged.entries()) docs.set(p, v);
      return result;
    },
  };

  const adapter = createFirestoreAdapter(fakeFirestore, () => nowDate);
  await adapter.createMenu(SHOP_A, 'cut', { name: 'カット', durationMinutes: 60, active: true });
  await adapter.createMenu(SHOP_A, 'perm', { name: 'パーマ', durationMinutes: 90, active: true });

  const h = createHarness({ nowDate, store: adapter });

  // 1) Mid-transaction failure on 2nd write (after profile write staged): 500 and 0 documents persisted
  failOnFlexWrite = true;
  txCount = 0;
  const resMidFail = await h.request('PUT', `/api/liff/${SHOP_A}/flex-waitlist`, {
    token: 'tok-a-user1',
    body: {
      bands: ['holiday_morning'],
      profile: { customerName: '新規太郎', visitType: 'new', menuId: 'cut' },
    },
  });
  assert.equal(resMidFail.status, 500);
  assert.equal(txCount, 1, 'Expected exactly 1 transaction attempt');
  assert.equal(await adapter.getWaitlistProfile(SHOP_A, 'Uuser-a1'), undefined);
  assert.equal(await adapter.getFlexWaitlist(SHOP_A, 'Uuser-a1', nowDate), null);

  // 2) Transaction commit failure after both writes staged: 500 and 0 documents persisted
  failOnFlexWrite = false;
  failOnCommit = true;
  txCount = 0;
  const resCommitFail = await h.request('PUT', `/api/liff/${SHOP_A}/flex-waitlist`, {
    token: 'tok-a-user1',
    body: {
      bands: ['holiday_morning'],
      profile: { customerName: 'コミット失敗太郎', visitType: 'new', menuId: 'cut' },
    },
  });
  assert.equal(resCommitFail.status, 500);
  assert.equal(txCount, 1);
  assert.equal(await adapter.getWaitlistProfile(SHOP_A, 'Uuser-a1'), undefined);
  assert.equal(await adapter.getFlexWaitlist(SHOP_A, 'Uuser-a1', nowDate), null);

  // 3) Existing user: mid-transaction failure leaves original profile completely untouched
  failOnCommit = false;
  await adapter.upsertWaitlistProfile(SHOP_A, 'Uuser-a1', {
    customerName: '元の名前',
    visitType: 'returning',
    menuId: 'cut',
  });
  failOnFlexWrite = true;
  const resExistingFail = await h.request('PUT', `/api/liff/${SHOP_A}/flex-waitlist`, {
    token: 'tok-a-user1',
    body: {
      bands: ['holiday_morning'],
      profile: { customerName: '変更後の名前', visitType: 'new', menuId: 'perm' },
    },
  });
  assert.equal(resExistingFail.status, 500);
  const unchanged = await adapter.getWaitlistProfile(SHOP_A, 'Uuser-a1');
  assert.equal(unchanged?.customerName, '元の名前');
  assert.equal(unchanged?.visitType, 'returning');
  assert.equal(unchanged?.menuId, 'cut');
  assert.equal(await adapter.getFlexWaitlist(SHOP_A, 'Uuser-a1', nowDate), null);

  // 4) Success path commits both profile and flexWaitlist in a single transaction
  failOnFlexWrite = false;
  txCount = 0;
  const resOk = await h.request('PUT', `/api/liff/${SHOP_A}/flex-waitlist`, {
    token: 'tok-a-user1',
    body: {
      bands: ['holiday_morning'],
      profile: { customerName: '確定花子', visitType: 'returning', menuId: 'perm' },
    },
  });
  assert.equal(resOk.status, 200);
  assert.equal(txCount, 1, 'Both profile and flexWaitlist must commit in a single transaction');
  const savedProfile = await adapter.getWaitlistProfile(SHOP_A, 'Uuser-a1');
  const savedFlex = await adapter.getFlexWaitlist(SHOP_A, 'Uuser-a1', nowDate);
  assert.equal(savedProfile?.customerName, '確定花子');
  assert.equal(savedProfile?.menuId, 'perm');
  assert.deepEqual(savedFlex?.bands, ['holiday_morning']);
});

test('PUT /flex-waitlist with requireExisting/expectedUpdatedAt rejects 409 after DELETE or concurrent update and never resurrects on GET /me', async () => {
  const t1 = new Date('2026-12-17T01:00:00Z');
  const h = createHarness({ nowDate: t1 });
  await h.store.createMenu(SHOP_A, 'cut', { name: 'カット', durationMinutes: 60, active: true });
  await h.request('PUT', `/api/liff/${SHOP_A}/profile`, {
    token: 'tok-a-user1',
    body: { customerName: '山田花子', visitType: 'returning', menuId: 'cut' },
  });

  // Validation of requireExisting / expectedUpdatedAt
  const badReqExisting = await h.request('PUT', `/api/liff/${SHOP_A}/flex-waitlist`, {
    token: 'tok-a-user1',
    body: { bands: ['holiday_morning'], requireExisting: 'yes' },
  });
  assert.equal(badReqExisting.status, 400);
  assert.equal(badReqExisting.json.error, 'invalid_request');

  const badExpectedTs = await h.request('PUT', `/api/liff/${SHOP_A}/flex-waitlist`, {
    token: 'tok-a-user1',
    body: { bands: ['holiday_morning'], expectedUpdatedAt: '' },
  });
  assert.equal(badExpectedTs.status, 400);
  assert.equal(badExpectedTs.json.error, 'invalid_request');

  // Initial creation without requireExisting succeeds
  const created = await h.request('PUT', `/api/liff/${SHOP_A}/flex-waitlist`, {
    token: 'tok-a-user1',
    body: { bands: ['holiday_morning'] },
  });
  assert.equal(created.status, 200);
  const updatedAt1 = created.json.flexWaitlist.updatedAt;
  assert.equal(updatedAt1, t1.toISOString());

  // Conditional update with matching expectedUpdatedAt succeeds
  const t2 = new Date('2026-12-17T01:05:00Z');
  h.setNow(t2);
  const updated = await h.request('PUT', `/api/liff/${SHOP_A}/flex-waitlist`, {
    token: 'tok-a-user1',
    body: {
      bands: ['weekday_evening'],
      requireExisting: true,
      expectedUpdatedAt: updatedAt1,
    },
  });
  assert.equal(updated.status, 200);
  assert.deepEqual(updated.json.flexWaitlist.bands, ['weekday_evening']);
  const updatedAt2 = updated.json.flexWaitlist.updatedAt;
  assert.equal(updatedAt2, t2.toISOString());

  // Conditional update with stale expectedUpdatedAt returns 409 without overwriting
  const staleConflict = await h.request('PUT', `/api/liff/${SHOP_A}/flex-waitlist`, {
    token: 'tok-a-user1',
    body: {
      bands: ['holiday_afternoon'],
      requireExisting: true,
      expectedUpdatedAt: updatedAt1,
    },
  });
  assert.equal(staleConflict.status, 409);
  assert.equal(staleConflict.json.code, 'flex_waitlist_conflict');

  // DELETE succeeds -> delayed bands-update PUT arrives after DELETE -> 409 and NEVER resurrects!
  const delRes = await h.request('DELETE', `/api/liff/${SHOP_A}/flex-waitlist`, {
    token: 'tok-a-user1',
  });
  assert.equal(delRes.status, 200);
  assert.equal(delRes.json.deleted, true);

  const delayedUpdateWithTs = await h.request('PUT', `/api/liff/${SHOP_A}/flex-waitlist`, {
    token: 'tok-a-user1',
    body: {
      bands: ['holiday_morning'],
      requireExisting: true,
      expectedUpdatedAt: updatedAt2,
    },
  });
  assert.equal(delayedUpdateWithTs.status, 409);
  assert.equal(delayedUpdateWithTs.json.code, 'flex_waitlist_conflict');

  const delayedUpdateRequireOnly = await h.request('PUT', `/api/liff/${SHOP_A}/flex-waitlist`, {
    token: 'tok-a-user1',
    body: {
      bands: ['holiday_morning'],
      requireExisting: true,
    },
  });
  assert.equal(delayedUpdateRequireOnly.status, 409);
  assert.equal(delayedUpdateRequireOnly.json.code, 'flex_waitlist_conflict');

  // Verify subsequent GET /me still shows flexWaitlist: null (not resurrected!)
  const meAfterDelete = await h.request('GET', `/api/liff/${SHOP_A}/me`, { token: 'tok-a-user1' });
  assert.equal(meAfterDelete.status, 200);
  assert.equal(meAfterDelete.json.flexWaitlist, null);
  assert.deepEqual(meAfterDelete.json.flexOpenSlots, []);

  // Invalid expectedVersion values return 400
  for (const badVer of [0, -1, 1.5, '1', null]) {
    const badRes = await h.request('PUT', `/api/liff/${SHOP_A}/flex-waitlist`, {
      token: 'tok-a-user1',
      body: { bands: ['holiday_morning'], expectedVersion: badVer },
    });
    assert.equal(badRes.status, 400);
    assert.equal(badRes.json.error, 'invalid_request');
  }

  // Same-millisecond double update: monotonic integer version ensures 2nd update returns 409!
  const sameMs = new Date('2026-12-17T02:00:00.123Z');
  h.setNow(sameMs);
  const freshCreate = await h.request('PUT', `/api/liff/${SHOP_A}/flex-waitlist`, {
    token: 'tok-a-user1',
    body: { bands: ['holiday_morning'] },
  });
  assert.equal(freshCreate.status, 200);
  assert.equal(freshCreate.json.flexWaitlist.version, 1);
  assert.equal(freshCreate.json.flexWaitlist.updatedAt, sameMs.toISOString());

  // 1st update at the EXACT SAME millisecond succeeds and bumps version 1 -> 2
  const sameMsUpdate1 = await h.request('PUT', `/api/liff/${SHOP_A}/flex-waitlist`, {
    token: 'tok-a-user1',
    body: {
      bands: ['weekday_evening'],
      requireExisting: true,
      expectedVersion: 1,
      expectedUpdatedAt: sameMs.toISOString(),
    },
  });
  assert.equal(sameMsUpdate1.status, 200);
  assert.equal(sameMsUpdate1.json.flexWaitlist.version, 2);
  assert.equal(sameMsUpdate1.json.flexWaitlist.updatedAt, sameMs.toISOString());

  // 2nd update at the EXACT SAME millisecond with expectedVersion: 1 returns 409!
  const sameMsUpdate2 = await h.request('PUT', `/api/liff/${SHOP_A}/flex-waitlist`, {
    token: 'tok-a-user1',
    body: {
      bands: ['holiday_afternoon'],
      requireExisting: true,
      expectedVersion: 1,
      expectedUpdatedAt: sameMs.toISOString(),
    },
  });
  assert.equal(sameMsUpdate2.status, 409);
  assert.equal(sameMsUpdate2.json.code, 'flex_waitlist_conflict');

  // Extend also increments version (2 -> 3)
  const extVer = await h.request('POST', `/api/liff/${SHOP_A}/flex-waitlist/extend`, {
    token: 'tok-a-user1',
  });
  assert.equal(extVer.status, 200);
  assert.equal(extVer.json.flexWaitlist.version, 3);

  // Inline-profile repair PUT with requireExisting + expectedVersion after DELETE returns 409 and mutates neither profile nor flexWaitlist
  await h.request('DELETE', `/api/liff/${SHOP_A}/flex-waitlist`, { token: 'tok-a-user1' });
  const repairAfterDel = await h.request('PUT', `/api/liff/${SHOP_A}/flex-waitlist`, {
    token: 'tok-a-user1',
    body: {
      bands: ['holiday_morning'],
      profile: { customerName: '更新されてはいけない名前', visitType: 'new', menuId: 'cut' },
      requireExisting: true,
      expectedVersion: 3,
      expectedUpdatedAt: extVer.json.flexWaitlist.updatedAt,
    },
  });
  assert.equal(repairAfterDel.status, 409);
  assert.equal(repairAfterDel.json.code, 'flex_waitlist_conflict');
  assert.equal((await h.store.getWaitlistProfile(SHOP_A, 'Uuser-a1'))?.customerName, '山田花子');
  assert.equal(await h.store.getFlexWaitlist(SHOP_A, 'Uuser-a1', sameMs), null);

  // Same-millisecond DELETE -> re-register: version=1 and updatedAt match, but revisionToken differs -> pre-delete PUT returns 409!
  const sameMsRe = new Date('2026-12-17T03:00:00.456Z');
  h.setNow(sameMsRe);
  const beforeDel = await h.request('PUT', `/api/liff/${SHOP_A}/flex-waitlist`, {
    token: 'tok-a-user1',
    body: { bands: ['holiday_morning'] },
  });
  assert.equal(beforeDel.status, 200);
  const tokenBeforeDel = beforeDel.json.flexWaitlist.revisionToken;
  assert.equal(typeof tokenBeforeDel, 'string');
  assert.equal(beforeDel.json.flexWaitlist.version, 1);

  await h.request('DELETE', `/api/liff/${SHOP_A}/flex-waitlist`, { token: 'tok-a-user1' });
  const recreatedSameMs = await h.request('PUT', `/api/liff/${SHOP_A}/flex-waitlist`, {
    token: 'tok-a-user1',
    body: { bands: ['weekday_morning'] },
  });
  assert.equal(recreatedSameMs.status, 200);
  assert.equal(recreatedSameMs.json.flexWaitlist.version, 1);
  assert.equal(recreatedSameMs.json.flexWaitlist.updatedAt, sameMsRe.toISOString());
  assert.notEqual(recreatedSameMs.json.flexWaitlist.revisionToken, tokenBeforeDel);

  // Pre-delete conditional PUT with expectedRevisionToken fails with 409 and does NOT overwrite the newly registered bands!
  const staleAfterRecreate = await h.request('PUT', `/api/liff/${SHOP_A}/flex-waitlist`, {
    token: 'tok-a-user1',
    body: {
      bands: ['holiday_evening'],
      requireExisting: true,
      expectedVersion: 1,
      expectedUpdatedAt: sameMsRe.toISOString(),
      expectedRevisionToken: tokenBeforeDel,
    },
  });
  assert.equal(staleAfterRecreate.status, 409);
  assert.equal(staleAfterRecreate.json.code, 'flex_waitlist_conflict');

  const currentAfterConflict = await h.request('GET', `/api/liff/${SHOP_A}/me`, { token: 'tok-a-user1' });
  assert.deepEqual(currentAfterConflict.json.flexWaitlist.bands, ['weekday_morning']);
  assert.equal(currentAfterConflict.json.flexWaitlist.revisionToken, recreatedSameMs.json.flexWaitlist.revisionToken);
});

test('PUT /flex-waitlist with inline profile enforces profile CAS (409 profile_conflict) so stale bundled PUT never rolls back newer PUT /profile', async () => {
  const h = createHarness();
  const baseNow = new Date('2026-12-17T04:00:00.000Z');
  h.setNow(baseNow);
  await h.store.createMenuIfAbsent(SHOP_A, 'cut30', { name: 'カット30', durationMinutes: 30, active: true });
  await h.store.createMenuIfAbsent(SHOP_A, 'perm90', { name: 'パーマ90', durationMinutes: 90, active: true });

  // 1) First-time flex registration expects absent profile, but a concurrent PUT /profile creates a profile first
  const createdByProfilePut = await h.request('PUT', `/api/liff/${SHOP_A}/profile`, {
    token: 'tok-a-user1',
    body: { customerName: '新しいプロフィール', visitType: 'returning', menuId: 'perm90' },
  });
  assert.equal(createdByProfilePut.status, 200);
  const rev1 = createdByProfilePut.json.profile.revisionToken;
  assert.equal(typeof rev1, 'string');
  assert.ok(rev1.length > 0);

  // Stale first-time bundled PUT /flex-waitlist (requireProfileAbsent: true / expectedProfileRevisionToken: null) -> 409 profile_conflict!
  const staleFirstTime = await h.request('PUT', `/api/liff/${SHOP_A}/flex-waitlist`, {
    token: 'tok-a-user1',
    body: {
      bands: ['weekday_morning'],
      profile: { customerName: '古い初回入力', visitType: 'new', menuId: 'cut30' },
      requireProfileAbsent: true,
      expectedProfileRevisionToken: null,
    },
  });
  assert.equal(staleFirstTime.status, 409);
  assert.equal(staleFirstTime.json.error, 'profile_conflict');
  assert.equal(staleFirstTime.json.code, 'profile_conflict');

  const meAfterFirstConflict = await h.request('GET', `/api/liff/${SHOP_A}/me`, { token: 'tok-a-user1' });
  assert.equal(meAfterFirstConflict.status, 200);
  assert.equal(meAfterFirstConflict.json.profile.customerName, '新しいプロフィール');
  assert.equal(meAfterFirstConflict.json.profile.menuId, 'perm90');
  assert.equal(meAfterFirstConflict.json.profile.revisionToken, rev1);
  assert.equal(meAfterFirstConflict.json.flexWaitlist, null);

  // 2) Existing profile updated by a newer PUT /profile at the EXACT SAME millisecond -> stale bundled PUT with rev1 gets 409 profile_conflict
  const updatedByProfilePut = await h.request('PUT', `/api/liff/${SHOP_A}/profile`, {
    token: 'tok-a-user1',
    body: { customerName: '最新90分ユーザー', visitType: 'returning', menuId: 'perm90' },
  });
  assert.equal(updatedByProfilePut.status, 200);
  const rev2 = updatedByProfilePut.json.profile.revisionToken;
  assert.equal(typeof rev2, 'string');
  assert.notEqual(rev2, rev1);

  const staleRepairPut = await h.request('PUT', `/api/liff/${SHOP_A}/flex-waitlist`, {
    token: 'tok-a-user1',
    body: {
      bands: ['holiday_morning'],
      profile: { customerName: '古い30分ユーザー', visitType: 'new', menuId: 'cut30' },
      expectedProfileRevisionToken: rev1,
      expectedProfileUpdatedAt: createdByProfilePut.json.profile.updatedAt,
    },
  });
  assert.equal(staleRepairPut.status, 409);
  assert.equal(staleRepairPut.json.error, 'profile_conflict');
  assert.equal(staleRepairPut.json.code, 'profile_conflict');

  const meAfterSecondConflict = await h.request('GET', `/api/liff/${SHOP_A}/me`, { token: 'tok-a-user1' });
  assert.equal(meAfterSecondConflict.status, 200);
  assert.equal(meAfterSecondConflict.json.profile.customerName, '最新90分ユーザー');
  assert.equal(meAfterSecondConflict.json.profile.menuId, 'perm90');
  assert.equal(meAfterSecondConflict.json.profile.revisionToken, rev2);
  assert.equal(meAfterSecondConflict.json.flexWaitlist, null);

  // 3) Bundled PUT with matching latest expectedProfileRevisionToken succeeds and rotates profile.revisionToken
  const freshBundledPut = await h.request('PUT', `/api/liff/${SHOP_A}/flex-waitlist`, {
    token: 'tok-a-user1',
    body: {
      bands: ['holiday_morning'],
      profile: { customerName: '最新90分ユーザー', visitType: 'returning', menuId: 'perm90' },
      expectedProfileRevisionToken: rev2,
    },
  });
  assert.equal(freshBundledPut.status, 200);
  assert.equal(typeof freshBundledPut.json.profile.revisionToken, 'string');
  assert.notEqual(freshBundledPut.json.profile.revisionToken, rev2);
  assert.deepEqual(freshBundledPut.json.flexWaitlist.bands, ['holiday_morning']);

  // 4) Invalid profile CAS inputs return 400 invalid_request
  for (const badBody of [
    { bands: ['holiday_morning'], requireProfileAbsent: 'yes' },
    { bands: ['holiday_morning'], expectedProfileRevisionToken: '' },
    { bands: ['holiday_morning'], expectedProfileRevisionToken: 123 },
    { bands: ['holiday_morning'], requireProfileAbsent: true, expectedProfileRevisionToken: 'rev-x' },
    { bands: ['holiday_morning'], expectedProfileRevisionToken: null, expectedProfileUpdatedAt: '2026-12-17T04:00:00.000Z' },
  ]) {
    const badRes = await h.request('PUT', `/api/liff/${SHOP_A}/flex-waitlist`, {
      token: 'tok-a-user1',
      body: badBody,
    });
    assert.equal(badRes.status, 400);
    assert.equal(badRes.json.error, 'invalid_request');
  }
});

test('PUT /flex-waitlist with requireAbsent: true rejects concurrent new registrations with 409 and allows re-creating after expiry', async () => {
  const h = createHarness();
  const baseNow = new Date('2026-12-17T05:00:00.000Z');
  h.setNow(baseNow);
  await h.store.createMenuIfAbsent(SHOP_A, 'cut30', { name: 'カット30', durationMinutes: 30, active: true });
  await h.store.upsertWaitlistProfile(SHOP_A, 'Uuser-a1', {
    customerName: '山田花子',
    visitType: 'returning',
    menuId: 'cut30',
  });

  // Client A creates a new flex registration with requireAbsent: true -> 200
  const clientACreate = await h.request('PUT', `/api/liff/${SHOP_A}/flex-waitlist`, {
    token: 'tok-a-user1',
    body: {
      bands: ['weekday_evening'],
      requireAbsent: true,
    },
  });
  assert.equal(clientACreate.status, 200);
  assert.deepEqual(clientACreate.json.flexWaitlist.bands, ['weekday_evening']);
  const revA = clientACreate.json.flexWaitlist.revisionToken;

  // Client B had opened a new-registration form before Client A saved and submits requireAbsent: true -> 409 flex_waitlist_conflict!
  const clientBCreate = await h.request('PUT', `/api/liff/${SHOP_A}/flex-waitlist`, {
    token: 'tok-a-user1',
    body: {
      bands: ['holiday_morning'],
      requireAbsent: true,
    },
  });
  assert.equal(clientBCreate.status, 409);
  assert.equal(clientBCreate.json.error, 'flex_waitlist_conflict');
  assert.equal(clientBCreate.json.code, 'flex_waitlist_conflict');

  // Client A's registration must remain untouched
  const meAfterB = await h.request('GET', `/api/liff/${SHOP_A}/me`, { token: 'tok-a-user1' });
  assert.deepEqual(meAfterB.json.flexWaitlist.bands, ['weekday_evening']);
  assert.equal(meAfterB.json.flexWaitlist.revisionToken, revA);

  // Profile-bundled PUT with requireAbsent: true also returns 409 flex_waitlist_conflict without mutating profile
  const clientBBundled = await h.request('PUT', `/api/liff/${SHOP_A}/flex-waitlist`, {
    token: 'tok-a-user1',
    body: {
      bands: ['holiday_evening'],
      profile: { customerName: '別画面の上書き禁止', visitType: 'new', menuId: 'cut30' },
      requireAbsent: true,
    },
  });
  assert.equal(clientBBundled.status, 409);
  assert.equal(clientBBundled.json.code, 'flex_waitlist_conflict');
  assert.equal((await h.store.getWaitlistProfile(SHOP_A, 'Uuser-a1'))?.customerName, '山田花子');

  // Validation: requireAbsent combined with requireExisting / expectedVersion / expectedRevisionToken / expectedUpdatedAt, or non-boolean -> 400
  for (const badBody of [
    { bands: ['holiday_morning'], requireAbsent: 'true' },
    { bands: ['holiday_morning'], requireAbsent: true, requireExisting: true },
    { bands: ['holiday_morning'], requireAbsent: true, expectedVersion: 1 },
    { bands: ['holiday_morning'], requireAbsent: true, expectedRevisionToken: revA },
    { bands: ['holiday_morning'], requireAbsent: true, expectedUpdatedAt: baseNow.toISOString() },
  ]) {
    const badRes = await h.request('PUT', `/api/liff/${SHOP_A}/flex-waitlist`, {
      token: 'tok-a-user1',
      body: badBody,
    });
    assert.equal(badRes.status, 400);
    assert.equal(badRes.json.error, 'invalid_request');
  }

  // After Client A's 60-day TTL expires (expiresAt <= now), requireAbsent: true succeeds as a fresh registration!
  const expiredAt = new Date(Date.parse(clientACreate.json.flexWaitlist.expiresAt));
  h.setNow(expiredAt);
  const recreateAfterExpiry = await h.request('PUT', `/api/liff/${SHOP_A}/flex-waitlist`, {
    token: 'tok-a-user1',
    body: {
      bands: ['holiday_morning'],
      requireAbsent: true,
    },
  });
  assert.equal(recreateAfterExpiry.status, 200);
  assert.deepEqual(recreateAfterExpiry.json.flexWaitlist.bands, ['holiday_morning']);
  assert.equal(recreateAfterExpiry.json.flexWaitlist.version, 1);
  assert.notEqual(recreateAfterExpiry.json.flexWaitlist.revisionToken, revA);
});
