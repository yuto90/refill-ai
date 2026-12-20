import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { inspect } from 'node:util';
import { test } from 'node:test';

import {
  ALLOWED_LIFF_ASSETS,
  LIFF_SDK_URL,
  buildLiffContentSecurityPolicy,
  createLiffPagesApp,
  resolvePublicLiffDir,
} from '../dist/routes/liff-pages.js';
import {
  buildApiPath,
  buildQueryForRoute,
  createApiClient,
  getWaitlistDateBounds,
  parseRoute,
  registerView,
  startLiffApp,
} from '../public/liff/common.js';
import { mountCustomerView, parseFlexQueryOptions } from '../public/liff/customer.js';
import { mountAdminView, resolveAdminSection } from '../public/liff/admin.js';

const DEFAULT_LIFF_ID = '1657000001-DefAult1';
const SHOP_A_LIFF_ID = '2001234567-ShopALiff';

function createBaseEnv() {
  return {
    LINE_LIFF_ID: DEFAULT_LIFF_ID,
    LINE_TENANT_LIFF_ID_SHOP_A: SHOP_A_LIFF_ID,
  };
}

function captureConsole() {
  const records = [];
  const methods = ['log', 'info', 'warn', 'error', 'debug'];
  const originals = new Map();
  for (const method of methods) {
    originals.set(method, console[method]);
    console[method] = (...args) => {
      records.push(args.map((arg) => (typeof arg === 'string' ? arg : inspect(arg, { showHidden: true }))).join(' '));
    };
  }
  return {
    records,
    restore() {
      for (const [method, fn] of originals.entries()) {
        console[method] = fn;
      }
    },
  };
}

test('GET /liff/:tenantId returns mobile HTML shell with required security headers for default and named tenants', async () => {
  const app = createLiffPagesApp({ env: createBaseEnv() });

  for (const [tenantId, expectedLiffId] of [
    ['default', DEFAULT_LIFF_ID],
    ['shop-a', SHOP_A_LIFF_ID],
  ]) {
    const res = await app.request(`/liff/${tenantId}`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'text/html; charset=utf-8');
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(res.headers.get('referrer-policy'), 'no-referrer');

    const csp = res.headers.get('content-security-policy');
    assert.equal(csp, buildLiffContentSecurityPolicy());
    assert.ok(csp.includes("script-src 'self' https://static.line-scdn.net"));
    assert.ok(csp.includes("object-src 'none'"));
    assert.ok(csp.includes("base-uri 'self'"));
    assert.ok(csp.includes("frame-ancestors 'none'"));
    assert.equal(csp.includes("'unsafe-inline'"), false);
    assert.equal(csp.includes("'unsafe-eval'"), false);

    const html = await res.text();
    assert.ok(html.includes('<!DOCTYPE html>'));
    assert.ok(html.includes('<html lang="ja">'));
    assert.ok(html.includes('<meta name="viewport"'));
    assert.ok(html.includes('<title>キャンセル待ち | アキウメ</title>'));
    assert.ok(html.includes(`src="${LIFF_SDK_URL}"`));
    assert.ok(html.includes('href="/liff/assets/styles.css"'));
    assert.ok(html.includes('<script type="module" src="/liff/assets/common.js"></script>'));
    assert.ok(html.includes('<script type="module" src="/liff/assets/customer.js"></script>'));
    assert.ok(html.includes('<script type="module" src="/liff/assets/admin.js"></script>'));
    assert.ok(html.includes(`data-tenant-id="${tenantId}"`));
    assert.ok(html.includes(`data-liff-id="${expectedLiffId}"`));

    // Ensure there are no inline executable scripts in the HTML shell.
    const scriptTags = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)];
    assert.equal(scriptTags.length, 4);
    for (const [, attrs, body] of scriptTags) {
      assert.ok(/\bsrc="/i.test(attrs), 'Every script tag must load an external src');
      assert.equal(body.trim(), '', 'Script tags must have empty inline body');
    }
  }
});

test('LIFF titles follow customer and admin views, including LIFF redirect state', async () => {
  const app = createLiffPagesApp({ env: createBaseEnv() });

  for (const [query, brand] of [
    ['?tab=manage', 'アキウメ'],
    ['?view=apply&slotId=slot-1', 'アキウメ'],
    ['?view=admin', 'refill-ai'],
    ['?view=admin-review', 'refill-ai'],
    ['?liff.state=%3Fview%3Dadmin', 'refill-ai'],
    ['?liff.state=%2Fview%3Dadmin-review', 'refill-ai'],
    ['?tab=register&liff.state=%3Fview%3Dadmin', 'アキウメ'],
  ]) {
    const response = await app.request(`/liff/shop-a${query}`);
    assert.equal(response.status, 200);
    assert.ok((await response.text()).includes(`<title>キャンセル待ち | ${brand}</title>`), query);
  }
});

function createFakeNode(tag) {
  const attrs = new Map();
  const listeners = new Map();
  const dataset = {};
  const classSet = new Set();
  const node = {
    tagName: tag.toUpperCase(),
    children: [],
    style: {},
    textContent: '',
    value: '',
    checked: false,
    disabled: false,
    readOnly: false,
    required: false,
    dataset,
    classList: {
      toggle(name, force) {
        if (force) classSet.add(name);
        else classSet.delete(name);
      },
      contains(name) {
        return classSet.has(name);
      },
    },
    get className() {
      return [...classSet].join(' ');
    },
    set className(val) {
      classSet.clear();
      for (const token of String(val || '').split(/\s+/).filter(Boolean)) {
        classSet.add(token);
      }
    },
    get firstChild() {
      return this.children[0] ?? null;
    },
    replaceChildren(...children) {
      this.children = children;
    },
    appendChild(child) {
      this.children.push(child);
      return child;
    },
    removeChild(child) {
      const idx = this.children.indexOf(child);
      if (idx >= 0) this.children.splice(idx, 1);
      return child;
    },
    setAttribute(name, val) {
      attrs.set(name, String(val));
      if (name.startsWith('data-')) {
        const camel = name
          .slice(5)
          .replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
        dataset[camel] = String(val);
      }
    },
    getAttribute(name) {
      return attrs.get(name) ?? null;
    },
    removeAttribute(name) {
      attrs.delete(name);
    },
    addEventListener(event, fn) {
      listeners.set(event, fn);
    },
    _attrs: attrs,
    _listeners: listeners,
  };
  return node;
}

function collectNodes(rootNode) {
  const out = [];
  const visit = (n) => {
    if (!n) return;
    out.push(n);
    if (Array.isArray(n.children)) {
      for (const child of n.children) visit(child);
    }
  };
  visit(rootNode);
  return out;
}

function setupLiffRouter(t) {
  const root = createFakeNode('div');
  Object.assign(root.dataset, { tenantId: 'shop-a', liffId: SHOP_A_LIFF_ID });
  const document = {
    title: 'キャンセル待ち | refill-ai',
    getElementById: (id) => id === 'liff-app' ? root : null,
    createElement: createFakeNode,
    createTextNode: (text) => ({ nodeType: 3, textContent: String(text), children: [] }),
  };
  const location = { search: '?view=admin', hash: '' };
  const liff = { init: async () => {}, isLoggedIn: () => true, getIDToken: () => 'test-token' };
  const history = {
    replaceState: t.mock.fn((_state, _unused, query) => { location.search = query; }),
  };
  const window = Object.assign(new EventTarget(), { location, liff, history });
  for (const [name, value] of Object.entries({ document, window, history })) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { value, configurable: true });
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, name, previous);
      else delete globalThis[name];
    });
  }
  const traverse = async (search, hash = '') => {
    Object.assign(location, { search, hash });
    window.dispatchEvent(new Event('popstate'));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(location.search, search);
  };
  return { root, document, location, history, traverse };
}

test('LIFF synchronizes the view and title on in-page navigation and history traversal', async (t) => {
  const { document, location, history, traverse } = setupLiffRouter(t);
  let navigate;
  const rendered = [];
  const recordRender = (context) => {
    navigate = context.navigate;
    rendered.push([context.route.view, location.search, document.title]);
  };
  registerView('admin', recordRender);
  registerView('customer', recordRender);
  t.after(() => {
    registerView('admin', mountAdminView);
    registerView('customer', mountCustomerView);
  });

  await startLiffApp();
  await navigate({ mode: 'customer', view: 'register', tab: 'register' });
  await navigate({ mode: 'admin', view: 'admin-review', slotId: 'slot-1', applicationId: 'app-1' });
  await navigate({ mode: 'customer', view: 'manage', tab: 'manage' });
  await navigate({ mode: 'admin', view: 'admin' });

  assert.deepEqual(rendered, [
    ['admin', '?view=admin', 'キャンセル待ち | refill-ai'],
    ['register', '?tab=register', 'キャンセル待ち | アキウメ'],
    ['admin-review', '?view=admin-review&slotId=slot-1&applicationId=app-1', 'キャンセル待ち | refill-ai'],
    ['manage', '?tab=manage', 'キャンセル待ち | アキウメ'],
    ['admin', '?view=admin', 'キャンセル待ち | refill-ai'],
  ]);

  // Restart on the same window, then replace the hash entry via the normal app navigation.
  await startLiffApp();
  location.hash = '#details';
  await navigate({ mode: 'customer', view: 'register', tab: 'register' });
  const replacements = history.replaceState.mock.callCount();
  rendered.length = 0;

  await traverse('?view=admin');
  await traverse('?tab=register');
  await traverse('?tab=register', '#details');
  await traverse('?tab=register&mode=flex');
  await traverse('?view=apply&slotId=slot-1');
  await traverse('?view=apply&slotId=slot-2');
  assert.deepEqual(rendered, [
    ['admin', '?view=admin', 'キャンセル待ち | refill-ai'],
    ['register', '?tab=register', 'キャンセル待ち | アキウメ'],
    ['register', '?tab=register&mode=flex', 'キャンセル待ち | アキウメ'],
    ['apply', '?view=apply&slotId=slot-1', 'キャンセル待ち | アキウメ'],
    ['apply', '?view=apply&slotId=slot-2', 'キャンセル待ち | アキウメ'],
  ]);
  assert.equal(history.replaceState.mock.callCount(), replacements);
});

function setupPendingAdminMenus(t) {
  const router = setupLiffRouter(t);
  const menus = [];
  t.mock.method(globalThis, 'fetch', async (path) => {
    const endpoint = path.replace('/api/liff/shop-a', '');
    if (endpoint === '/me') return Response.json({ userId: 'U_STAFF', isStaff: true });
    if (endpoint === '/config' || endpoint === '/admin/billing') return Response.json({});
    if (endpoint === '/admin/menus') {
      const pending = Promise.withResolvers();
      menus.push(pending);
      return pending.promise;
    }
    assert.fail(`Unexpected API request: ${path}`);
  });

  const findText = (text) => collectNodes(router.root).find((node) => node.textContent === text);
  const click = (text) => findText(text)._listeners.get('click')();
  return { ...router, menus, findText, click };
}

test('LIFF retains a pending admin menu read on hash-only traversal', async (t) => {
  const { root, document, location, history, traverse, menus, findText, click } = setupPendingAdminMenus(t);
  await startLiffApp();
  click('メニュー管理');
  assert.equal(location.search, '?view=admin&section=menus');
  const initialMount = root.firstChild;
  const replacements = history.replaceState.mock.callCount();
  location.hash = '#review';
  await traverse('?view=admin&section=menus');
  assert.equal(menus.length, 1);
  assert.equal(root.firstChild, initialMount);
  assert.equal(history.replaceState.mock.callCount(), replacements);
  menus[0].resolve(Response.json({ menus: [] }));
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(findText('登録済みメニュー（0件）'));
  assert.equal(document.title, 'キャンセル待ち | refill-ai');
});

test('LIFF isolates a pending admin menu read after forwarding to the customer view', async (t) => {
  const { document, location, history, traverse, menus, findText, click } = setupPendingAdminMenus(t);
  await startLiffApp();
  location.hash = '#review';
  await click('お客さま画面');
  await traverse('?view=admin');
  click('メニュー管理');
  assert.equal(menus.length, 1);
  await traverse('?tab=register');
  const customerHeading = findText('キャンセル待ち');
  assert.ok(customerHeading);
  const customerReplacements = history.replaceState.mock.callCount();
  menus[0].resolve(Response.json({ menus: [] }));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(findText('キャンセル待ち'), customerHeading);
  assert.equal(findText('スタッフ管理メニュー'), undefined);
  assert.equal(location.search, '?tab=register');
  assert.equal(document.title, 'キャンセル待ち | アキウメ');
  assert.equal(history.replaceState.mock.callCount(), customerReplacements);
});

test('GET /liff/:tenantId returns 404 for unconfigured or invalid tenants and 503 for misconfigured LIFF ID without leaking secrets', async () => {
  const secretInvalidLiffId = `invalid-secret-${randomUUID()}`;
  const env = {
    ...createBaseEnv(),
    LINE_TENANT_LIFF_ID_BROKEN_SHOP: secretInvalidLiffId,
  };
  const app = createLiffPagesApp({ env });
  const consoleCapture = captureConsole();

  try {
    // Unconfigured tenant -> 404
    const missingRes = await app.request('/liff/unknown-shop');
    assert.equal(missingRes.status, 404);
    assert.equal(missingRes.headers.get('cache-control'), 'no-store');
    assert.equal(missingRes.headers.get('x-content-type-options'), 'nosniff');

    // Invalid tenant IDs -> 404
    for (const invalidPath of [
      '/liff/INVALID',
      '/liff/shop_a',
      '/liff/1shop',
      '/liff/-shop',
      `/liff/${'a'.repeat(49)}`,
      '/liff/%2e%2e',
      '/liff/shop-a/extra',
    ]) {
      const res = await app.request(invalidPath);
      assert.equal(res.status, 404, `Expected 404 for ${invalidPath}`);
      assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    }

    // Misconfigured LIFF ID -> 503 and no secret leakage
    const brokenRes = await app.request('/liff/broken-shop');
    assert.equal(brokenRes.status, 503);
    assert.equal(brokenRes.headers.get('cache-control'), 'no-store');
    assert.equal(brokenRes.headers.get('x-content-type-options'), 'nosniff');
    const brokenBody = await brokenRes.text();
    assert.equal(brokenBody.includes(secretInvalidLiffId), false);
  } finally {
    consoleCapture.restore();
  }

  const allLogs = consoleCapture.records.join('\n');
  assert.equal(allLogs.includes(secretInvalidLiffId), false);
});

test('GET /liff/assets/:filename serves all 4 allowlisted static assets from resolved public/liff directory', async () => {
  const assetsDir = resolvePublicLiffDir();
  assert.ok(assetsDir.endsWith('/public/liff'));

  const app = createLiffPagesApp({ env: createBaseEnv() });

  for (const [filename, expectedContentType] of Object.entries(ALLOWED_LIFF_ASSETS)) {
    const res = await app.request(`/liff/assets/${filename}`);
    assert.equal(res.status, 200, `Expected 200 for ${filename}`);
    assert.equal(res.headers.get('content-type'), expectedContentType);
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    const body = await res.text();
    assert.ok(body.length > 0, `Expected non-empty content for ${filename}`);

    const diskContent = await readFile(resolve(assetsDir, filename), 'utf8');
    assert.equal(body, diskContent);
  }
});

test('GET /liff/assets/* rejects path traversal, encoded dots, subdirectories, and unknown files with 404', async () => {
  const app = createLiffPagesApp({ env: createBaseEnv() });

  const blockedPaths = [
    '/liff/assets',
    '/liff/assets/',
    '/liff/assets/../package.json',
    '/liff/assets/../../package.json',
    '/liff/assets/%2e%2e/package.json',
    '/liff/assets/%2e%2e%2fpackage.json',
    '/liff/assets/..%2fpackage.json',
    '/liff/assets/%2E%2E/package.json',
    '/liff/assets/styles.css%00.txt',
    '/liff/assets/sub/common.js',
    '/liff/assets/common.js/extra',
    '/liff/assets/unknown.js',
    '/liff/assets/package.json',
    '/liff/assets/.env',
    '/liff/assets/..',
  ];

  for (const path of blockedPaths) {
    const res = await app.request(path);
    assert.equal(res.status, 404, `Expected 404 for traversal/unknown path: ${path}`);
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(res.headers.get('cache-control'), 'no-store');
  }
});

test('Frontend JS modules pass Node syntax checks and avoid unsafe DOM sinks', async () => {
  const assetsDir = resolvePublicLiffDir();
  const jsFiles = ['common.js', 'customer.js', 'admin.js'];

  for (const filename of jsFiles) {
    const fullPath = resolve(assetsDir, filename);
    execFileSync(process.execPath, ['--check', fullPath], { stdio: 'pipe' });

    const source = await readFile(fullPath, 'utf8');
    assert.equal(/\binnerHTML\b/.test(source), false, `${filename} must not use innerHTML`);
    assert.equal(/\bouterHTML\b/.test(source), false, `${filename} must not use outerHTML`);
    assert.equal(/\binsertAdjacentHTML\b/.test(source), false, `${filename} must not use insertAdjacentHTML`);
    assert.equal(/\bdocument\.write\b/.test(source), false, `${filename} must not use document.write`);
    assert.equal(/\beval\s*\(/.test(source), false, `${filename} must not use eval()`);
    assert.equal(/\bconsole\.(log|info|debug|warn|error)\b/.test(source), false, `${filename} must not log PII/tokens to console`);
  }
});

test('common.js route parsing, date bounds, and Bearer API client match #102/#103 contracts', async () => {
  assert.deepEqual(parseRoute(''), { mode: 'customer', view: 'register', tab: 'register' });
  assert.deepEqual(parseRoute('?tab=register'), { mode: 'customer', view: 'register', tab: 'register' });
  assert.deepEqual(parseRoute('?tab=manage'), { mode: 'customer', view: 'manage', tab: 'manage' });
  assert.deepEqual(parseRoute('?view=apply&slotId=slot-20261220-1400'), {
    mode: 'customer',
    view: 'apply',
    slotId: 'slot-20261220-1400',
  });
  assert.deepEqual(parseRoute('?view=admin'), { mode: 'admin', view: 'admin', section: 'register' });
  assert.deepEqual(parseRoute('?view=admin&section=summary'), { mode: 'admin', view: 'admin', section: 'summary' });
  assert.deepEqual(parseRoute('?view=admin-review&slotId=slot-1&applicationId=app-9'), {
    mode: 'admin',
    view: 'admin-review',
    slotId: 'slot-1',
    applicationId: 'app-9',
  });

  // LIFF liff.state fallback parsing
  assert.deepEqual(parseRoute('?liff.state=%3Fview%3Dapply%26slotId%3Dslot-42'), {
    mode: 'customer',
    view: 'apply',
    slotId: 'slot-42',
  });

  assert.equal(buildQueryForRoute({ view: 'manage' }), '?tab=manage');
  assert.equal(buildQueryForRoute({ view: 'admin-review', slotId: 's1', applicationId: 'a1' }), '?view=admin-review&slotId=s1&applicationId=a1');
  assert.equal(buildApiPath('shop-a', '/me'), '/api/liff/shop-a/me');

  // Date bounds: JST today through +30 days
  const bounds = getWaitlistDateBounds(new Date('2026-12-13T16:00:00Z')); // 2026-12-14 01:00 JST
  assert.deepEqual(bounds, { min: '2026-12-14', max: '2027-01-13' });

  // API client attaches Bearer token for authenticated endpoints and omits it for public /config
  const calls = [];
  const api = createApiClient({
    tenantId: 'shop-a',
    getIdToken: () => 'id-tok-123',
    fetchFn: async (url, init) => {
      calls.push({ url, init });
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    },
  });

  await api.get('/config', { auth: false });
  await api.put('/profile', { customerName: 'テスト', visitType: 'new', menuId: 'menu-1' });

  assert.equal(calls.length, 2);
  assert.equal(calls[0].url, '/api/liff/shop-a/config');
  assert.equal(calls[0].init.headers.Authorization, undefined);
  assert.equal(calls[1].url, '/api/liff/shop-a/profile');
  assert.equal(calls[1].init.method, 'PUT');
  assert.equal(calls[1].init.headers.Authorization, 'Bearer id-tok-123');
});

test('customer.js and admin.js cover all #102 customer and #103 staff API endpoints plus non-staff ID copy flow', async () => {
  const assetsDir = resolvePublicLiffDir();
  const customerSrc = await readFile(resolve(assetsDir, 'customer.js'), 'utf8');
  const adminSrc = await readFile(resolve(assetsDir, 'admin.js'), 'utf8');

  // #102 Customer API endpoints + #126 openSlots guidance + #159 flex-waitlist endpoints
  for (const snippet of [
    "'/config'",
    "'/me'",
    "'/profile'",
    "'/waitlists'",
    "'/flex-waitlist'",
    "'/flex-waitlist/extend'",
    '/waitlists/${encodeURIComponent(',
    '/slots/${encodeURIComponent(slotId)}/apply',
    'openSlots',
    'flexOpenSlots',
    '?view=apply&slotId=',
    'この日に募集中の空き枠があります',
    'この枠に応募する',
    '曜日・時間帯でゆるく待つ',
    'この内容で待つ',
    'ゆる登録を止めますか？',
  ]) {
    assert.ok(customerSrc.includes(snippet), `customer.js should call ${snippet}`);
  }

  // #103 Staff Admin API endpoints + non-staff ID copy UI + #174 preview/escape hatch
  for (const snippet of [
    "'/me'",
    '/admin/summary?date=',
    '/admin/slots/preview?',
    "'/admin/slots'",
    'ignoreDurationFilter',
    '時間条件を無視して待機者全員に送る',
    'この枠の長さに入るキャンセル待ちは現在 0 人です',
    '/admin/slots/${encodeURIComponent(slot.id)}/block',
    '/admin/slots/${encodeURIComponent(slot.id)}/cancel',
    '/admin/slots/${encodeURIComponent(slotId)}/applications/${encodeURIComponent(applicationId)}',
    '/approve',
    '/reject',
    "'/admin/menus'",
    '/admin/menus/${encodeURIComponent(menu.id)}',
    '/admin/report?month=',
    '/admin/recoveries?month=',
    '/admin/recoveries/${encodeURIComponent(rec.slotId)}',
    "'/admin/report-settings'",
    'レポート',
    'copyTextToClipboard',
    'my-staff-id-input',
  ]) {
    assert.ok(adminSrc.includes(snippet), `admin.js should include ${snippet}`);
  }

  // Customer UI must never expose a staff admin navigation link
  assert.equal(customerSrc.includes('スタッフ管理'), false, 'customer.js must not include スタッフ管理 link');
  assert.equal(/\bview\s*:\s*['"]admin/.test(customerSrc), false, 'customer.js must not navigate to admin view');
  assert.equal(/\bmode\s*:\s*['"]admin/.test(customerSrc), false, 'customer.js must not navigate to admin mode');
  assert.equal(customerSrc.includes('?view=admin'), false, 'customer.js must not contain ?view=admin link');
});

test('Customer views omit staff admin link even for registered staff (isStaff: true), while admin routes remain accessible', async (t) => {
  const prevDocument = globalThis.document;
  globalThis.document = {
    createElement: (tag) => createFakeNode(tag),
    createTextNode: (text) => ({ nodeType: 3, textContent: String(text), children: [] }),
  };
  t.after(() => {
    if (prevDocument === undefined) {
      delete globalThis.document;
    } else {
      globalThis.document = prevDocument;
    }
  });

  const staffApi = {
    async get(path) {
      if (path === '/config') {
        return { tenantId: 'demo-salon', hasRegisteredMenus: false, menus: [] };
      }
      if (path === '/me') {
        return {
          userId: 'U_STAFF_001',
          isStaff: true,
          profile: { customerName: 'スタッフ太郎', visitType: 'returning', freeTextMenu: 'カット' },
          waitlists: [],
        };
      }
      if (path === '/slots/slot-1/apply') {
        return {
          canApply: true,
          slot: { id: 'slot-1', startAt: '2026-12-20T05:00:00Z', durationMinutes: 60 },
          durationMinutes: 60,
          timeRange: '12/20 14:00〜15:00',
          profile: { customerName: 'スタッフ太郎', visitType: 'returning', freeTextMenu: 'カット' },
        };
      }
      throw new Error(`Unexpected GET ${path}`);
    },
  };

  for (const route of [
    { mode: 'customer', view: 'register', tab: 'register' },
    { mode: 'customer', view: 'manage', tab: 'manage' },
    { mode: 'customer', view: 'apply', slotId: 'slot-1' },
  ]) {
    const root = createFakeNode('div');
    const navigations = [];
    await mountCustomerView({
      root,
      api: staffApi,
      route,
      navigate: (next) => navigations.push(next),
      closeWindow: () => {},
      liff: { isInClient: () => true },
    });

    const allNodes = collectNodes(root);
    const header = allNodes.find((n) => n.tagName === 'HEADER');
    assert.ok(header, `Header should render for customer view ${route.view}`);
    const headerNodes = collectNodes(header);
    assert.equal(
      headerNodes.some((n) => n.tagName === 'BUTTON' || n.tagName === 'A'),
      false,
      `Customer header must not render any navigation button/link for ${route.view} even when isStaff is true`,
    );
    assert.equal(
      allNodes.some((n) => String(n.textContent || '').includes('スタッフ管理')),
      false,
      `Customer view ${route.view} must never render スタッフ管理 text`,
    );
    assert.equal(
      allNodes.some((n) => String(n._attrs?.get('href') || '').includes('view=admin')),
      false,
      `Customer view ${route.view} must never link to ?view=admin`,
    );
    assert.deepEqual(navigations, []);
  }

  // Direct ?view=admin and Push card ?view=admin-review routes remain intact
  assert.deepEqual(parseRoute('?view=admin'), { mode: 'admin', view: 'admin', section: 'register' });
  assert.deepEqual(parseRoute('?view=admin-review&slotId=slot-1&applicationId=app-1'), {
    mode: 'admin',
    view: 'admin-review',
    slotId: 'slot-1',
    applicationId: 'app-1',
  });
});

test('Customer register completion and manage tab render openSlots cards with ?view=apply&slotId= navigation and omit cards when empty', async (t) => {
  function createFakeNode(tag) {
    const attrs = new Map();
    const listeners = new Map();
    const dataset = {};
    const classSet = new Set();
    return {
      tagName: tag.toUpperCase(),
      children: [],
      textContent: '',
      value: '',
      checked: false,
      disabled: false,
      readOnly: false,
      required: false,
      dataset,
      classList: {
        toggle(name, force) {
          if (force) classSet.add(name);
          else classSet.delete(name);
        },
        contains(name) {
          return classSet.has(name);
        },
      },
      get className() {
        return [...classSet].join(' ');
      },
      set className(val) {
        classSet.clear();
        for (const token of String(val || '').split(/\s+/).filter(Boolean)) {
          classSet.add(token);
        }
      },
      get firstChild() {
        return this.children[0] ?? null;
      },
      appendChild(child) {
        this.children.push(child);
        return child;
      },
      removeChild(child) {
        const idx = this.children.indexOf(child);
        if (idx >= 0) this.children.splice(idx, 1);
        return child;
      },
      setAttribute(name, val) {
        attrs.set(name, String(val));
        if (name.startsWith('data-')) {
          const camel = name
            .slice(5)
            .replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
          dataset[camel] = String(val);
        }
      },
      getAttribute(name) {
        return attrs.get(name) ?? null;
      },
      removeAttribute(name) {
        attrs.delete(name);
      },
      addEventListener(event, fn) {
        listeners.set(event, fn);
      },
      _attrs: attrs,
      _listeners: listeners,
    };
  }

  function collectNodes(rootNode) {
    const out = [];
    const visit = (n) => {
      if (!n) return;
      out.push(n);
      if (Array.isArray(n.children)) {
        for (const child of n.children) visit(child);
      }
    };
    visit(rootNode);
    return out;
  }

  const prevDocument = globalThis.document;
  globalThis.document = {
    createElement: (tag) => createFakeNode(tag),
    createTextNode: (text) => ({ nodeType: 3, textContent: String(text), children: [] }),
  };
  t.after(() => {
    if (prevDocument === undefined) {
      delete globalThis.document;
    } else {
      globalThis.document = prevDocument;
    }
  });

  const sampleOpenSlot = {
    slotId: 'slot-open-1',
    startAt: '2026-12-20T05:00:00.000Z',
    endAt: '2026-12-20T06:00:00.000Z',
    durationMinutes: 60,
    timeRange: '12/20 14:00〜15:00',
  };

  // 1) Manage tab: one date with openSlots, one date without openSlots
  const manageNavigations = [];
  const manageRoot = createFakeNode('div');
  await mountCustomerView({
    root: manageRoot,
    api: {
      async get(path) {
        if (path === '/config') {
          return {
            tenantId: 'demo-salon',
            hasMenus: true,
            menus: [{ id: 'cut', name: 'カット', durationMinutes: 60 }],
          };
        }
        if (path === '/me') {
          return {
            userId: 'U_CUST_1',
            isStaff: true,
            profile: { customerName: '山田花子', visitType: 'returning', menuId: 'cut', menuName: 'カット' },
            waitlists: [
              {
                id: 'wl-1',
                targetDate: '2026-12-20',
                menuId: 'cut',
                menuName: 'カット',
                status: 'waiting',
                openSlots: [sampleOpenSlot],
              },
              {
                id: 'wl-2',
                targetDate: '2026-12-21',
                menuId: 'cut',
                menuName: 'カット',
                status: 'waiting',
                openSlots: [],
              },
            ],
          };
        }
        throw new Error(`Unexpected GET ${path}`);
      },
    },
    route: { mode: 'customer', view: 'manage', tab: 'manage' },
    navigate: (next) => manageNavigations.push(next),
    closeWindow: () => {},
    liff: { isInClient: () => true },
  });

  const manageNodes = collectNodes(manageRoot);
  const articles = manageNodes.filter((n) => n.tagName === 'ARTICLE' && n.classList.contains('list-item'));
  assert.equal(articles.length, 2);

  // First waitlist article has openSlots guidance + apply link
  const firstArticleNodes = collectNodes(articles[0]);
  assert.ok(firstArticleNodes.some((n) => n.textContent === 'この日に募集中の空き枠があります'));
  assert.ok(firstArticleNodes.some((n) => n.textContent === '12/20 14:00〜15:00'));
  assert.ok(firstArticleNodes.some((n) => n.textContent === '60分'));
  const applyLink = firstArticleNodes.find((n) => n.tagName === 'A' && n.textContent === 'この枠に応募する');
  assert.ok(applyLink, 'Manage tab should render この枠に応募する link for open slot');
  assert.equal(applyLink.getAttribute('href'), '?view=apply&slotId=slot-open-1');

  let prevented = false;
  applyLink._listeners.get('click')({ preventDefault() { prevented = true; } });
  assert.equal(prevented, true);
  assert.deepEqual(manageNavigations, [{ mode: 'customer', view: 'apply', slotId: 'slot-open-1' }]);

  // Second waitlist article (empty openSlots) has NO openSlots card
  const secondArticleNodes = collectNodes(articles[1]);
  assert.equal(secondArticleNodes.some((n) => n.textContent === 'この日に募集中の空き枠があります'), false);
  assert.equal(secondArticleNodes.some((n) => n.textContent === 'この枠に応募する'), false);

  // Staff admin link must still never appear
  assert.equal(manageNodes.some((n) => String(n.textContent || '').includes('スタッフ管理')), false);

  // 2) Register tab: submitting a waitlist with openSlots renders the completion guidance card
  const registerNavigations = [];
  const registerRoot = createFakeNode('div');
  let nextPostOpenSlots = [sampleOpenSlot];
  const waitlistsAfterReg = [];
  await mountCustomerView({
    root: registerRoot,
    search: '?tab=register&mode=flex',
    api: {
      async get(path) {
        if (path === '/config') {
          return {
            tenantId: 'demo-salon',
            hasMenus: true,
            menus: [{ id: 'cut', name: 'カット', durationMinutes: 60 }],
          };
        }
        if (path === '/me') {
          return {
            userId: 'U_CUST_1',
            isStaff: false,
            profile: { customerName: '山田花子', visitType: 'returning', menuId: 'cut', menuName: 'カット' },
            waitlists: waitlistsAfterReg,
          };
        }
        throw new Error(`Unexpected GET ${path}`);
      },
      async post(path, body) {
        if (path === '/waitlists') {
          const created = {
            id: `wl-${waitlistsAfterReg.length + 1}`,
            targetDate: body.targetDate,
            menuId: 'cut',
            menuName: 'カット',
            status: 'waiting',
            openSlots: nextPostOpenSlots,
          };
          waitlistsAfterReg.push(created);
          return { waitlist: created, openSlots: nextPostOpenSlots };
        }
        throw new Error(`Unexpected POST ${path}`);
      },
    },
    route: { mode: 'customer', view: 'register', tab: 'register' },
    navigate: (next) => registerNavigations.push(next),
    closeWindow: () => {},
    liff: { isInClient: () => true },
  });

  const dateTab = collectNodes(registerRoot).find((n) => n.dataset?.registerMode === 'date');
  assert.equal(dateTab.getAttribute('aria-selected'), 'false');
  assert.deepEqual(dateTab.children.map((n) => n.textContent), ['日付で待つ']);
  assert.ok(collectNodes(registerRoot).every((n) => !String(n.textContent || '').includes('今まで通り')));
  dateTab._listeners.get('click')();
  assert.equal(
    collectNodes(registerRoot).find((n) => n.dataset?.registerMode === 'date').getAttribute('aria-selected'),
    'true',
  );

  // Before registering, no openSlots card is shown
  assert.equal(
    collectNodes(registerRoot).some((n) => n.textContent === 'この日に募集中の空き枠があります'),
    false,
  );

  // Submit registration when openSlots has 1 slot
  const registerForm = collectNodes(registerRoot).find((n) => n.tagName === 'FORM');
  assert.ok(registerForm);
  const targetDate = collectNodes(registerForm).find((n) => n.getAttribute?.('id') === 'waitlist-target-date').value;
  assert.match(targetDate, /^\d{4}-\d{2}-\d{2}$/);
  registerForm._listeners.get('submit')({ preventDefault() {} });
  // Wait for async submit handler microtasks to flush
  await new Promise((resolveFn) => setTimeout(resolveFn, 10));
  assert.deepEqual(waitlistsAfterReg.map((entry) => entry.targetDate), [targetDate]);

  const afterRegNodes = collectNodes(registerRoot);
  assert.ok(afterRegNodes.some((n) => n.textContent === 'この日に募集中の空き枠があります'));
  const regApplyLink = afterRegNodes.find((n) => n.tagName === 'A' && n.textContent === 'この枠に応募する');
  assert.ok(regApplyLink, 'Register completion should render この枠に応募する link');
  assert.equal(regApplyLink.getAttribute('href'), '?view=apply&slotId=slot-open-1');

  let regPrevented = false;
  regApplyLink._listeners.get('click')({ preventDefault() { regPrevented = true; } });
  assert.equal(regPrevented, true);
  assert.deepEqual(registerNavigations, [{ mode: 'customer', view: 'apply', slotId: 'slot-open-1' }]);

  // Submit another registration when openSlots is empty -> card is omitted
  nextPostOpenSlots = [];
  const secondForm = collectNodes(registerRoot).find((n) => n.tagName === 'FORM');
  assert.ok(secondForm);
  secondForm._listeners.get('submit')({ preventDefault() {} });
  await new Promise((resolveFn) => setTimeout(resolveFn, 10));

  const afterEmptyRegNodes = collectNodes(registerRoot);
  assert.equal(
    afterEmptyRegNodes.some((n) => n.textContent === 'この日に募集中の空き枠があります'),
    false,
    'Register completion must omit openSlots card when no open slots match',
  );
  assert.equal(afterEmptyRegNodes.some((n) => String(n.textContent || '').includes('スタッフ管理')), false);
});

test('Admin report tab supports ?view=admin&section=report, KPI & 6-month trend rendering, inline amount save, push switch, zero-count copy, and non-staff isolation', async (t) => {
  function createFakeNode(tag) {
    const attrs = new Map();
    const listeners = new Map();
    const dataset = {};
    const classSet = new Set();
    return {
      tagName: tag.toUpperCase(),
      children: [],
      textContent: '',
      value: '',
      checked: false,
      disabled: false,
      readOnly: false,
      required: false,
      style: {},
      dataset,
      classList: {
        toggle(name, force) {
          if (force) classSet.add(name);
          else classSet.delete(name);
        },
        contains(name) {
          return classSet.has(name);
        },
      },
      get className() {
        return [...classSet].join(' ');
      },
      set className(val) {
        classSet.clear();
        for (const token of String(val || '').split(/\s+/).filter(Boolean)) {
          classSet.add(token);
        }
      },
      get firstChild() {
        return this.children[0] ?? null;
      },
      appendChild(child) {
        this.children.push(child);
        return child;
      },
      removeChild(child) {
        const idx = this.children.indexOf(child);
        if (idx >= 0) this.children.splice(idx, 1);
        return child;
      },
      setAttribute(name, val) {
        attrs.set(name, String(val));
        if (name.startsWith('data-')) {
          const camel = name
            .slice(5)
            .replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
          dataset[camel] = String(val);
        }
      },
      getAttribute(name) {
        return attrs.get(name) ?? null;
      },
      removeAttribute(name) {
        attrs.delete(name);
      },
      addEventListener(event, fn) {
        listeners.set(event, fn);
      },
      _attrs: attrs,
      _listeners: listeners,
    };
  }

  function collectNodes(rootNode) {
    const out = [];
    const visit = (n) => {
      if (!n) return;
      out.push(n);
      if (Array.isArray(n.children)) {
        for (const child of n.children) visit(child);
      }
    };
    visit(rootNode);
    return out;
  }

  // resolveAdminSection handles direct section=report and liff.state fallback
  assert.equal(resolveAdminSection({ mode: 'admin', view: 'admin', section: 'report' }), 'report');
  assert.equal(
    resolveAdminSection(parseRoute('?view=admin&section=report'), '?view=admin&section=report'),
    'report',
  );
  assert.equal(
    resolveAdminSection(
      parseRoute('?liff.state=%3Fview%3Dadmin%26section%3Dreport'),
      '?liff.state=%3Fview%3Dadmin%26section%3Dreport',
    ),
    'report',
  );
  assert.equal(resolveAdminSection({ mode: 'admin', view: 'admin', section: 'summary' }), 'summary');
  assert.equal(resolveAdminSection({ mode: 'admin', view: 'admin', section: 'menus' }), 'menus');
  assert.equal(resolveAdminSection(parseRoute('?view=admin'), '?view=admin'), 'register');

  const prevDocument = globalThis.document;
  const prevWindow = globalThis.window;
  globalThis.document = {
    createElement: (tag) => createFakeNode(tag),
    createTextNode: (text) => ({ nodeType: 3, textContent: String(text), children: [] }),
  };
  globalThis.window = {
    location: { search: '?view=admin&section=report' },
  };
  t.after(() => {
    if (prevDocument === undefined) delete globalThis.document;
    else globalThis.document = prevDocument;
    if (prevWindow === undefined) delete globalThis.window;
    else globalThis.window = prevWindow;
  });

  // 1) Staff opens ?view=admin&section=report -> report tab loads, saves recovery amount, toggles push setting
  let amountForSlot2 = null;
  let pushEnabled = true;
  const apiCalls = [];

  const staffApi = {
    async get(path) {
      apiCalls.push({ method: 'GET', path });
      if (path === '/me') {
        return { userId: 'U_STAFF_001', isStaff: true };
      }
      if (path === '/admin/billing') {
        return { status: 'unbilled', planType: 'unbilled', canPostSlots: true, hasPortal: false };
      }
      if (path.startsWith('/admin/report?month=')) {
        const month = decodeURIComponent(path.split('month=')[1]);
        const amountTotalYen = 6600 + (typeof amountForSlot2 === 'number' ? amountForSlot2 : 0);
        const unpricedCount = typeof amountForSlot2 === 'number' ? 0 : 1;
        const currentReport = {
          month,
          slotsPosted: 4,
          applications: 5,
          filled: 2,
          fillRate: 0.5,
          amountTotalYen,
          unpricedCount,
          newCount: 1,
          returningCount: 1,
          waitlistAdded: 3,
        };
        return {
          month,
          currentMonth: month,
          report: currentReport,
          history: [
            { month: '2026-07', slotsPosted: 0, applications: 0, filled: 0, fillRate: null, amountTotalYen: 0, unpricedCount: 0, newCount: 0, returningCount: 0, waitlistAdded: 0 },
            { month: '2026-08', slotsPosted: 1, applications: 1, filled: 1, fillRate: 1, amountTotalYen: 5500, unpricedCount: 0, newCount: 0, returningCount: 1, waitlistAdded: 1 },
            { month: '2026-09', slotsPosted: 0, applications: 0, filled: 0, fillRate: null, amountTotalYen: 0, unpricedCount: 0, newCount: 0, returningCount: 0, waitlistAdded: 0 },
            { month: '2026-10', slotsPosted: 2, applications: 2, filled: 1, fillRate: 0.5, amountTotalYen: 8800, unpricedCount: 0, newCount: 1, returningCount: 0, waitlistAdded: 2 },
            { month: '2026-11', slotsPosted: 2, applications: 3, filled: 2, fillRate: 1, amountTotalYen: 13200, unpricedCount: 0, newCount: 1, returningCount: 1, waitlistAdded: 2 },
            currentReport,
          ],
          settings: { monthlyPushEnabled: pushEnabled },
        };
      }
      if (path.startsWith('/admin/recoveries?month=')) {
        const month = decodeURIComponent(path.split('month=')[1]);
        return {
          month,
          recoveries: [
            {
              slotId: 'slot-1',
              startAt: '2026-12-10T05:00:00.000Z',
              timeRange: '12/10 14:00〜15:00',
              month,
              durationMinutes: 60,
              menuLabel: 'カット',
              visitType: 'returning',
              visitTypeLabel: '再来',
              amountYen: 6600,
              amountSource: 'menu',
            },
            {
              slotId: 'slot-2',
              startAt: '2026-12-12T07:00:00.000Z',
              timeRange: '12/12 16:00〜17:00',
              month,
              durationMinutes: 60,
              menuLabel: '自由記入カラー',
              visitType: 'new',
              visitTypeLabel: '新規',
              amountYen: amountForSlot2,
              amountSource: amountForSlot2 === null ? null : 'manual',
            },
          ],
        };
      }
      throw new Error(`Unexpected GET ${path}`);
    },
    async patch(path, body) {
      apiCalls.push({ method: 'PATCH', path, body });
      if (path === '/admin/recoveries/slot-2') {
        amountForSlot2 = body.amountYen;
        return { status: 'updated', slotId: 'slot-2', recovery: { slotId: 'slot-2', amountYen: amountForSlot2 } };
      }
      throw new Error(`Unexpected PATCH ${path}`);
    },
    async put(path, body) {
      apiCalls.push({ method: 'PUT', path, body });
      if (path === '/admin/report-settings') {
        pushEnabled = body.monthlyPushEnabled;
        return { status: 'updated', settings: { monthlyPushEnabled: pushEnabled } };
      }
      throw new Error(`Unexpected PUT ${path}`);
    },
  };

  const staffRoot = createFakeNode('div');
  await mountAdminView({
    root: staffRoot,
    api: staffApi,
    route: parseRoute('?view=admin&section=report'),
    navigate: () => {},
  });

  const nodes = collectNodes(staffRoot);
  assert.ok(nodes.some((n) => n.textContent === '検証・課金連携前'));
  assert.ok(nodes.some((n) => n.textContent === 'ご利用中'));
  const adminJs = await readFile(new URL('../public/liff/admin.js', import.meta.url), 'utf8');
  assert.doesNotMatch(adminJs, /モニター|1,?980/);

  for (const status of ['active', 'trialing', 'past_due', 'canceled']) {
    const root = createFakeNode('div');
    await mountAdminView({
      root,
      api: {
        ...staffApi,
        async get(path) {
          if (path !== '/admin/billing') return staffApi.get(path);
          return { status, planType: 'unbilled', canPostSlots: ['active', 'trialing'].includes(status), hasPortal: true };
        },
      },
      route: parseRoute('?view=admin&section=report'),
      navigate: () => {},
    });
    const labels = collectNodes(root).map((node) => node.textContent);
    assert.ok(labels.includes('ご契約プラン'));
    assert.doesNotMatch(labels.join(' '), /検証・課金連携前|月額 2,980円|年額 29,800円/);
  }

  const tabButtons = nodes.filter((n) => n.getAttribute?.('role') === 'tab');
  assert.deepEqual(tabButtons.map((b) => b.textContent), ['枠登録', '日別状況', 'メニュー管理', 'レポート']);
  const reportTab = tabButtons.find((b) => b.textContent === 'レポート');
  assert.equal(reportTab.getAttribute('aria-selected'), 'true');

  // Verify KPI figures, unpriced count, and 6-month trend rows
  assert.ok(nodes.some((n) => n.textContent === '¥6,600'));
  assert.ok(nodes.some((n) => n.textContent === '2件'));
  assert.ok(nodes.some((n) => n.textContent === '埋まり率 50%'));
  assert.ok(nodes.some((n) => n.textContent === '金額未入力：1件'));
  const trendRows = nodes.filter((n) => n.classList?.contains('report-trend-row'));
  assert.equal(trendRows.length, 6);

  // Enter amount on slot-2 and save -> PATCH fires and KPI totals update immediately
  const slot2Article = nodes.find((n) => n.dataset?.slotId === 'slot-2');
  assert.ok(slot2Article);
  const slot2Nodes = collectNodes(slot2Article);
  const slot2Input = slot2Nodes.find((n) => n.tagName === 'INPUT');
  const slot2SaveBtn = slot2Nodes.find((n) => n.tagName === 'BUTTON' && n.textContent === '保存');
  slot2Input.value = '8800';
  slot2SaveBtn._listeners.get('click')();
  await new Promise((resolveFn) => setTimeout(resolveFn, 15));

  assert.ok(apiCalls.some((c) => c.method === 'PATCH' && c.path === '/admin/recoveries/slot-2' && c.body.amountYen === 8800));
  const updatedNodes = collectNodes(staffRoot);
  assert.ok(updatedNodes.some((n) => n.textContent === '¥15,400'), 'Total amount should update immediately after save');
  assert.ok(updatedNodes.some((n) => n.textContent === '金額未入力：0件'), 'Unpriced count should drop to 0');

  // Toggle monthly push switch OFF -> PUT /admin/report-settings fires
  const pushToggle = updatedNodes.find((n) => n.getAttribute?.('id') === 'admin-report-push-toggle');
  assert.ok(pushToggle);
  pushToggle.checked = false;
  await pushToggle._listeners.get('change')({ target: pushToggle });
  assert.ok(apiCalls.some((c) => c.method === 'PUT' && c.path === '/admin/report-settings' && c.body.monthlyPushEnabled === false));

  // 2) Zero-count month renders positive message instead of error
  const zeroRoot = createFakeNode('div');
  await mountAdminView({
    root: zeroRoot,
    api: {
      async get(path) {
        if (path === '/me') return { userId: 'U_STAFF_001', isStaff: true };
        if (path.startsWith('/admin/report?month=')) {
          const month = decodeURIComponent(path.split('month=')[1]);
          const empty = {
            month,
            slotsPosted: 0,
            applications: 0,
            filled: 0,
            fillRate: null,
            amountTotalYen: 0,
            unpricedCount: 0,
            newCount: 0,
            returningCount: 0,
            waitlistAdded: 4,
          };
          return { month, currentMonth: month, report: empty, history: [empty], settings: { monthlyPushEnabled: true } };
        }
        if (path.startsWith('/admin/recoveries?month=')) {
          return { month: '2026-12', recoveries: [] };
        }
        throw new Error(`Unexpected GET ${path}`);
      },
    },
    route: { mode: 'admin', view: 'admin', section: 'report' },
    navigate: () => {},
  });
  const zeroNodes = collectNodes(zeroRoot);
  assert.ok(zeroNodes.some((n) => String(n.textContent).includes('キャンセル待ち登録が＋4人増えました')));
  assert.ok(zeroNodes.some((n) => n.textContent === '埋まり率 −'));
  assert.equal(zeroNodes.some((n) => n.classList?.contains('banner-error')), false);

  // 3) Non-staff user opening ?view=admin&section=report sees staff ID copy screen and never calls report APIs
  const nonStaffCalls = [];
  const nonStaffRoot = createFakeNode('div');
  await mountAdminView({
    root: nonStaffRoot,
    api: {
      async get(path) {
        nonStaffCalls.push(path);
        if (path === '/me') return { userId: 'U_NON_STAFF', isStaff: false };
        throw new Error(`Non-staff should never call ${path}`);
      },
    },
    route: { mode: 'admin', view: 'admin', section: 'report' },
    navigate: () => {},
  });
  assert.deepEqual(nonStaffCalls, ['/me']);
  const nonStaffNodes = collectNodes(nonStaffRoot);
  assert.ok(nonStaffNodes.some((n) => n.textContent === 'スタッフ権限が未登録です'));
  assert.ok(nonStaffNodes.some((n) => n.getAttribute?.('id') === 'my-staff-id-input'));
  assert.equal(nonStaffNodes.some((n) => String(n.textContent).includes('回復金額の合計')), false);
});

test('Flex waitlist query parsing, 6-cell register UI, manage actions with deduped openSlots, and ?flex=stop 1-tap view', async (t) => {
  // 1) Query parameter parsing (direct and liff.state wrapped)
  assert.deepEqual(parseFlexQueryOptions(''), { flexStop: false, registerMode: 'date' });
  assert.deepEqual(parseFlexQueryOptions('?tab=register&mode=flex'), { flexStop: false, registerMode: 'flex' });
  assert.deepEqual(parseFlexQueryOptions('?mode=flex'), { flexStop: false, registerMode: 'flex' });
  assert.deepEqual(parseFlexQueryOptions('?flex=stop'), { flexStop: true, registerMode: 'date' });
  assert.deepEqual(parseFlexQueryOptions('?liff.state=%3Fflex%3Dstop'), { flexStop: true, registerMode: 'date' });
  assert.deepEqual(
    parseFlexQueryOptions('?liff.state=%3Ftab%3Dregister%26mode%3Dflex'),
    { flexStop: false, registerMode: 'flex' },
  );
  assert.deepEqual(
    parseFlexQueryOptions('?flex=stop', { flexStop: false }),
    { flexStop: false, registerMode: 'date' },
  );

  function createFakeNode(tag) {
    const attrs = new Map();
    const listeners = new Map();
    const dataset = {};
    const classSet = new Set();
    return {
      tagName: tag.toUpperCase(),
      children: [],
      textContent: '',
      value: '',
      checked: false,
      disabled: false,
      readOnly: false,
      required: false,
      dataset,
      classList: {
        toggle(name, force) {
          if (force) classSet.add(name);
          else classSet.delete(name);
        },
        contains(name) {
          return classSet.has(name);
        },
      },
      get className() {
        return [...classSet].join(' ');
      },
      set className(val) {
        classSet.clear();
        for (const token of String(val || '').split(/\s+/).filter(Boolean)) {
          classSet.add(token);
        }
      },
      get firstChild() {
        return this.children[0] ?? null;
      },
      appendChild(child) {
        this.children.push(child);
        return child;
      },
      removeChild(child) {
        const idx = this.children.indexOf(child);
        if (idx >= 0) this.children.splice(idx, 1);
        return child;
      },
      setAttribute(name, val) {
        attrs.set(name, String(val));
        if (name.startsWith('data-')) {
          const camel = name
            .slice(5)
            .replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
          dataset[camel] = String(val);
        }
      },
      getAttribute(name) {
        return attrs.get(name) ?? null;
      },
      removeAttribute(name) {
        attrs.delete(name);
      },
      addEventListener(event, fn) {
        listeners.set(event, fn);
      },
      _attrs: attrs,
      _listeners: listeners,
    };
  }

  function collectNodes(rootNode) {
    const out = [];
    const visit = (n) => {
      if (!n) return;
      out.push(n);
      if (Array.isArray(n.children)) {
        for (const child of n.children) visit(child);
      }
    };
    visit(rootNode);
    return out;
  }

  const prevDocument = globalThis.document;
  globalThis.document = {
    createElement: (tag) => createFakeNode(tag),
    createTextNode: (text) => ({ nodeType: 3, textContent: String(text), children: [] }),
  };
  t.after(() => {
    if (prevDocument === undefined) delete globalThis.document;
    else globalThis.document = prevDocument;
  });

  const sharedOpenSlot = {
    slotId: 'slot-shared-1',
    startAt: '2026-12-19T01:00:00.000Z',
    endAt: '2026-12-19T02:00:00.000Z',
    durationMinutes: 60,
    timeRange: '12/19 10:00〜11:00',
  };
  const flexOnlyOpenSlot = {
    slotId: 'slot-flex-only-2',
    startAt: '2026-12-20T01:00:00.000Z',
    endAt: '2026-12-20T02:00:00.000Z',
    durationMinutes: 60,
    timeRange: '12/20 10:00〜11:00',
  };

  // 2) Register tab opened with ?tab=register&mode=flex -> 6-cell grid, disabled at 0, enabled at 2, PUT /flex-waitlist -> openSlots card
  let savedFlexState = null;
  const putCalls = [];
  const registerRoot = createFakeNode('div');
  const registerNavs = [];
  await mountCustomerView({
    root: registerRoot,
    search: '?tab=register&mode=flex',
    api: {
      async get(path) {
        if (path === '/config') {
          return {
            tenantId: 'demo-salon',
            hasMenus: true,
            menus: [{ id: 'cut', name: 'カット', durationMinutes: 60 }],
          };
        }
        if (path === '/me') {
          return {
            userId: 'U_FLEX_1',
            isStaff: true,
            profile: { customerName: '山田花子', visitType: 'returning', menuId: 'cut', menuName: 'カット' },
            waitlists: [],
            flexWaitlist: savedFlexState,
            flexOpenSlots: savedFlexState ? [flexOnlyOpenSlot] : [],
          };
        }
        throw new Error(`Unexpected GET ${path}`);
      },
      async put(path, body) {
        putCalls.push({ path, body });
        if (path === '/flex-waitlist') {
          savedFlexState = {
            bands: body.bands,
            bandLabels: ['平日 夜', '土日祝 午前'],
            expiresAt: '2027-02-15T01:00:00.000Z',
            expiresAtDate: '2027-02-15',
            expiresAtLabel: '2/15',
          };
          return { flexWaitlist: savedFlexState, openSlots: [flexOnlyOpenSlot] };
        }
        throw new Error(`Unexpected PUT ${path}`);
      },
    },
    route: { mode: 'customer', view: 'register', tab: 'register' },
    navigate: (next) => registerNavs.push(next),
    closeWindow: () => {},
    liff: { isInClient: () => true },
  });

  const flexInitialNodes = collectNodes(registerRoot);
  const flexModeBtn = flexInitialNodes.find((n) => n.dataset?.registerMode === 'flex');
  assert.ok(flexModeBtn);
  assert.equal(flexModeBtn.getAttribute('aria-selected'), 'true');
  const bandButtons = flexInitialNodes.filter((n) => Boolean(n.dataset?.band));
  assert.equal(bandButtons.length, 6, 'Flex grid must render 6 toggle buttons');
  for (const btn of bandButtons) {
    assert.equal(btn.getAttribute('aria-pressed'), 'false');
  }
  const flexSubmitBtn = flexInitialNodes.find((n) => n.tagName === 'BUTTON' && n.textContent === 'この内容で待つ');
  assert.ok(flexSubmitBtn);
  assert.equal(flexSubmitBtn.disabled, true, 'Submit must be disabled when 0 bands are selected');

  // Toggle 土日祝 午前 and 平日 夜
  const holidayMorningBtn = bandButtons.find((n) => n.dataset.band === 'holiday_morning');
  const weekdayEveningBtn = bandButtons.find((n) => n.dataset.band === 'weekday_evening');
  holidayMorningBtn._listeners.get('click')({});
  weekdayEveningBtn._listeners.get('click')({});
  assert.equal(holidayMorningBtn.getAttribute('aria-pressed'), 'true');
  assert.equal(weekdayEveningBtn.getAttribute('aria-pressed'), 'true');
  assert.equal(flexSubmitBtn.disabled, false, 'Submit must enable once >= 1 band is selected');

  // Submit form -> calls PUT /flex-waitlist and renders openSlots card
  const flexForm = flexInitialNodes.find((n) => n.tagName === 'FORM');
  flexForm._listeners.get('submit')({ preventDefault() {} });
  await new Promise((r) => setTimeout(r, 10));

  assert.equal(putCalls.length, 1);
  assert.equal(putCalls[0].path, '/flex-waitlist');
  assert.deepEqual(putCalls[0].body, {
    bands: ['weekday_evening', 'holiday_morning'],
    requireAbsent: true,
  });

  const afterSaveNodes = collectNodes(registerRoot);
  assert.ok(afterSaveNodes.some((n) => n.textContent === '条件に合う募集中の空き枠があります'));
  const flexApplyLink = afterSaveNodes.find((n) => n.tagName === 'A' && n.textContent === 'この枠に応募する');
  assert.ok(flexApplyLink);
  assert.equal(flexApplyLink.getAttribute('href'), '?view=apply&slotId=slot-flex-only-2');
  assert.equal(afterSaveNodes.some((n) => String(n.textContent || '').includes('スタッフ管理')), false);

  // 3) First-time user (no profile) in flex mode sends both bands and profile to PUT /flex-waitlist
  const firstTimePuts = [];
  const firstRoot = createFakeNode('div');
  await mountCustomerView({
    root: firstRoot,
    search: '?mode=flex',
    api: {
      async get(path) {
        if (path === '/config') {
          return { tenantId: 'demo-salon', hasMenus: false, menus: [] };
        }
        if (path === '/me') {
          return { userId: 'U_NEW', isStaff: false, profile: null, waitlists: [], flexWaitlist: null, flexOpenSlots: [] };
        }
        throw new Error(`Unexpected GET ${path}`);
      },
      async put(path, body) {
        firstTimePuts.push({ path, body });
        return {
          flexWaitlist: {
            bands: body.bands,
            bandLabels: ['土日祝 午前'],
            expiresAtDate: '2027-02-15',
            expiresAtLabel: '2/15',
          },
          profile: body.profile,
          openSlots: [],
        };
      },
    },
    route: { mode: 'customer', view: 'register', tab: 'register' },
    navigate: () => {},
    closeWindow: () => {},
    liff: { isInClient: () => false },
  });
  const firstNodes = collectNodes(firstRoot);
  const nameInput = firstNodes.find((n) => n.getAttribute?.('id') === 'profile-customer-name');
  const freeTextInput = firstNodes.find((n) => n.getAttribute?.('id') === 'profile-free-text');
  assert.ok(nameInput && freeTextInput);
  nameInput._listeners.get('input')({ target: { value: '初回太郎' } });
  freeTextInput._listeners.get('input')({ target: { value: 'カット希望' } });
  const firstBandBtn = firstNodes.find((n) => n.dataset?.band === 'holiday_morning');
  firstBandBtn._listeners.get('click')({});
  const firstForm = firstNodes.find((n) => n.tagName === 'FORM');
  firstForm._listeners.get('submit')({ preventDefault() {} });
  await new Promise((r) => setTimeout(r, 10));

  assert.equal(firstTimePuts.length, 1);
  assert.equal(firstTimePuts[0].path, '/flex-waitlist');
  assert.deepEqual(firstTimePuts[0].body, {
    bands: ['holiday_morning'],
    profile: { customerName: '初回太郎', visitType: 'returning', freeTextMenu: 'カット希望' },
    requireAbsent: true,
    requireProfileAbsent: true,
    expectedProfileRevisionToken: null,
  });

  // 4) Manage tab: displays summary, dedupes flexOpenSlots vs date openSlots, extend, edit bands, delete
  const manageApiCalls = [];
  let manageFlex = {
    bands: ['weekday_evening', 'holiday_morning'],
    bandLabels: ['土日祝 午前', '平日 夜'],
    expiresAtDate: '2027-02-15',
    expiresAtLabel: '2/15',
  };
  const manageRoot = createFakeNode('div');
  await mountCustomerView({
    root: manageRoot,
    api: {
      async get(path) {
        if (path === '/config') {
          return { tenantId: 'demo-salon', hasMenus: true, menus: [{ id: 'cut', name: 'カット', durationMinutes: 60 }] };
        }
        if (path === '/me') {
          return {
            userId: 'U_FLEX_1',
            isStaff: false,
            profile: { customerName: '山田花子', visitType: 'returning', menuId: 'cut', menuName: 'カット' },
            waitlists: [
              {
                id: 'wl-1',
                targetDate: '2026-12-19',
                menuId: 'cut',
                menuName: 'カット',
                status: 'waiting',
                openSlots: [sharedOpenSlot],
              },
            ],
            flexWaitlist: manageFlex,
            flexOpenSlots: manageFlex ? [sharedOpenSlot, flexOnlyOpenSlot] : [],
          };
        }
        throw new Error(`Unexpected GET ${path}`);
      },
      async post(path) {
        manageApiCalls.push(['POST', path]);
        if (path === '/flex-waitlist/extend') {
          manageFlex = { ...manageFlex, expiresAtDate: '2027-03-01', expiresAtLabel: '3/1' };
          return { flexWaitlist: manageFlex };
        }
        throw new Error(`Unexpected POST ${path}`);
      },
      async delete(path) {
        manageApiCalls.push(['DELETE', path]);
        if (path === '/flex-waitlist') {
          manageFlex = null;
          return { deleted: true, status: 'deleted' };
        }
        throw new Error(`Unexpected DELETE ${path}`);
      },
    },
    route: { mode: 'customer', view: 'manage', tab: 'manage' },
    navigate: () => {},
    closeWindow: () => {},
    liff: { isInClient: () => true },
  });

  const manageNodes = collectNodes(manageRoot);
  assert.ok(manageNodes.some((n) => n.textContent === 'ゆる登録中：土日祝 午前・平日 夜（2/15 まで）'));
  // Deduplication: sharedOpenSlot appears only in date waitlist, flex card only shows slot-flex-only-2
  const flexCard = manageNodes.find((n) => n.dataset?.flexWaitlistCard === 'true');
  assert.ok(flexCard);
  const flexCardOpenSlotIds = collectNodes(flexCard)
    .filter((n) => Boolean(n.dataset?.openSlotId))
    .map((n) => n.dataset.openSlotId);
  assert.deepEqual(flexCardOpenSlotIds, ['slot-flex-only-2']);

  // Click 延長（今日から60日）
  const extendBtn = collectNodes(flexCard).find((n) => n.tagName === 'BUTTON' && n.textContent === '延長（今日から60日）');
  assert.ok(extendBtn);
  extendBtn._listeners.get('click')({});
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(manageApiCalls[0], ['POST', '/flex-waitlist/extend']);
  assert.ok(collectNodes(manageRoot).some((n) => n.textContent === 'ゆる登録中：土日祝 午前・平日 夜（3/1 まで）'));

  // Click マスを変える -> switches to register tab in flex mode with existing bands pre-selected
  const editBandsBtn = collectNodes(manageRoot).find((n) => n.tagName === 'BUTTON' && n.textContent === 'マスを変える');
  assert.ok(editBandsBtn);
  editBandsBtn._listeners.get('click')({});
  const editFlexNodes = collectNodes(manageRoot);
  assert.equal(
    editFlexNodes.find((n) => n.dataset?.registerMode === 'flex')?.getAttribute('aria-selected'),
    'true',
  );
  assert.equal(
    editFlexNodes.find((n) => n.dataset?.band === 'weekday_evening')?.getAttribute('aria-pressed'),
    'true',
  );
  assert.equal(
    editFlexNodes.find((n) => n.dataset?.band === 'holiday_morning')?.getAttribute('aria-pressed'),
    'true',
  );
  assert.equal(
    editFlexNodes.find((n) => n.dataset?.band === 'weekday_morning')?.getAttribute('aria-pressed'),
    'false',
  );
  // Switch back to manage tab via tab button to test 解除
  const manageTabBtn = editFlexNodes.find((n) => n.tagName === 'BUTTON' && n.getAttribute('role') === 'tab' && n.classList.contains('tab-btn') && n.getAttribute('aria-selected') === 'false');
  assert.ok(manageTabBtn);
  manageTabBtn._listeners.get('click')({});

  // Click 解除 -> inline confirm -> 解除を確定
  const updatedFlexCard = collectNodes(manageRoot).find((n) => n.dataset?.flexWaitlistCard === 'true');
  const deleteTrigger = collectNodes(updatedFlexCard).find((n) => n.tagName === 'BUTTON' && n.textContent === '解除');
  deleteTrigger._listeners.get('click')({});
  const confirmDeleteBtn = collectNodes(updatedFlexCard).find((n) => n.tagName === 'BUTTON' && n.textContent === '解除を確定');
  assert.ok(confirmDeleteBtn);
  confirmDeleteBtn._listeners.get('click')({});
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(manageApiCalls[1], ['DELETE', '/flex-waitlist']);
  assert.equal(collectNodes(manageRoot).some((n) => n.dataset?.flexWaitlistCard === 'true'), false);

  // 5) ?flex=stop 1-tap stop view (active -> 1 tap stops; empty -> "現在、ゆる登録はありません。")
  const stopDeleteCalls = [];
  const stopNavs = [];
  const stopRoot = createFakeNode('div');
  await mountCustomerView({
    root: stopRoot,
    search: '?flex=stop',
    api: {
      async get(path) {
        if (path === '/me') {
          return {
            userId: 'U_STOP_1',
            isStaff: true,
            profile: null,
            waitlists: [],
            flexWaitlist: {
              bands: ['holiday_morning'],
              bandLabels: ['土日祝 午前'],
              expiresAtDate: '2027-02-15',
              expiresAtLabel: '2/15',
            },
            flexOpenSlots: [],
          };
        }
        throw new Error(`Unexpected GET ${path}`);
      },
      async delete(path) {
        stopDeleteCalls.push(path);
        return { deleted: true, status: 'deleted' };
      },
    },
    route: { mode: 'customer', view: 'register', tab: 'register' },
    navigate: (next) => stopNavs.push(next),
    closeWindow: () => {},
    liff: { isInClient: () => true },
  });

  const stopConfirmNodes = collectNodes(stopRoot);
  assert.ok(stopConfirmNodes.some((n) => n.textContent === 'ゆる登録を止めますか？'));
  assert.ok(stopConfirmNodes.some((n) => n.textContent === '土日祝 午前'));
  assert.equal(stopConfirmNodes.some((n) => String(n.textContent || '').includes('スタッフ管理')), false);

  const stopBtn = stopConfirmNodes.find((n) => n.tagName === 'BUTTON' && n.textContent === '止める');
  assert.ok(stopBtn);
  stopBtn._listeners.get('click')({});
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(stopDeleteCalls, ['/flex-waitlist']);
  assert.ok(collectNodes(stopRoot).some((n) => n.textContent === 'ゆる登録を止めました'));

  // Empty ?flex=stop view
  const emptyStopRoot = createFakeNode('div');
  const emptyStopNavs = [];
  await mountCustomerView({
    root: emptyStopRoot,
    search: '?flex=stop',
    api: {
      async get(path) {
        if (path === '/me') {
          return { userId: 'U_STOP_2', isStaff: false, profile: null, waitlists: [], flexWaitlist: null, flexOpenSlots: [] };
        }
        throw new Error(`Unexpected GET ${path}`);
      },
    },
    route: { mode: 'customer', view: 'register', tab: 'register' },
    navigate: (next) => emptyStopNavs.push(next),
    closeWindow: () => {},
    liff: { isInClient: () => false },
  });
  const emptyStopNodes = collectNodes(emptyStopRoot);
  assert.ok(emptyStopNodes.some((n) => n.textContent === '現在、ゆる登録はありません。'));
  const backBtn = emptyStopNodes.find((n) => n.tagName === 'BUTTON' && n.textContent === 'キャンセル待ち画面を開く');
  assert.ok(backBtn);
  backBtn._listeners.get('click')({});
  assert.deepEqual(emptyStopNavs, [{ mode: 'customer', view: 'register', tab: 'register', flexStop: false }]);
});

test('Manage tab re-fetches /me on both tab click and programmatic transition, soft-handles /me errors after mutations, and locks flex inputs during submit', async (t) => {
  function createFakeNode(tag) {
    const attrs = new Map();
    const listeners = new Map();
    const dataset = {};
    const classSet = new Set();
    return {
      tagName: tag.toUpperCase(),
      children: [],
      textContent: '',
      value: '',
      checked: false,
      disabled: false,
      readOnly: false,
      required: false,
      dataset,
      classList: {
        toggle(name, force) {
          if (force) classSet.add(name);
          else classSet.delete(name);
        },
        contains(name) {
          return classSet.has(name);
        },
      },
      get className() {
        return [...classSet].join(' ');
      },
      set className(val) {
        classSet.clear();
        for (const token of String(val || '').split(/\s+/).filter(Boolean)) {
          classSet.add(token);
        }
      },
      get firstChild() {
        return this.children[0] ?? null;
      },
      appendChild(child) {
        this.children.push(child);
        return child;
      },
      removeChild(child) {
        const idx = this.children.indexOf(child);
        if (idx >= 0) this.children.splice(idx, 1);
        return child;
      },
      setAttribute(name, val) {
        attrs.set(name, String(val));
        if (name.startsWith('data-')) {
          const camel = name
            .slice(5)
            .replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
          dataset[camel] = String(val);
        }
      },
      getAttribute(name) {
        return attrs.get(name) ?? null;
      },
      removeAttribute(name) {
        attrs.delete(name);
      },
      addEventListener(event, fn) {
        listeners.set(event, fn);
      },
      _attrs: attrs,
      _listeners: listeners,
    };
  }

  function collectNodes(rootNode) {
    const out = [];
    const visit = (n) => {
      if (!n) return;
      out.push(n);
      if (Array.isArray(n.children)) {
        for (const child of n.children) visit(child);
      }
    };
    visit(rootNode);
    return out;
  }

  const prevDocument = globalThis.document;
  globalThis.document = {
    createElement: (tag) => createFakeNode(tag),
    createTextNode: (text) => ({ nodeType: 3, textContent: String(text), children: [] }),
  };
  t.after(() => {
    if (prevDocument === undefined) delete globalThis.document;
    else globalThis.document = prevDocument;
  });

  // 1) Manage tab re-fetches /me on BOTH tab click AND programmatic transition ("登録済みのキャンセル待ちを確認")
  let meFetchCount = 0;
  let serverFlexOpenSlots = [];
  const refreshRoot = createFakeNode('div');
  await mountCustomerView({
    root: refreshRoot,
    search: '?tab=register&mode=flex',
    api: {
      async get(path) {
        if (path === '/config') {
          return { tenantId: 'demo-salon', hasMenus: true, menus: [{ id: 'cut', name: 'カット', durationMinutes: 60 }] };
        }
        if (path === '/me') {
          meFetchCount += 1;
          return {
            userId: 'U_REF_1',
            isStaff: false,
            profile: { customerName: '山田花子', visitType: 'returning', menuId: 'cut', menuName: 'カット' },
            waitlists: [],
            flexWaitlist: {
              bands: ['holiday_morning'],
              bandLabels: ['土日祝 午前'],
              expiresAtDate: '2027-02-15',
              expiresAtLabel: '2/15',
            },
            flexOpenSlots: serverFlexOpenSlots,
          };
        }
        throw new Error(`Unexpected GET ${path}`);
      },
    },
    route: { mode: 'customer', view: 'register', tab: 'register' },
    navigate: () => {},
    closeWindow: () => {},
    liff: { isInClient: () => false },
  });
  assert.equal(meFetchCount, 1);

  // Store adds slot-later-1 after initial mount -> user clicks 確認・解除 tab
  serverFlexOpenSlots = [{
    slotId: 'slot-later-1',
    startAt: '2026-12-19T01:00:00.000Z',
    endAt: '2026-12-19T02:00:00.000Z',
    durationMinutes: 60,
    timeRange: '12/19 10:00〜11:00',
  }];
  const manageTabBtn = collectNodes(refreshRoot).find(
    (n) => n.tagName === 'BUTTON' && n.classList.contains('tab-btn') && n.getAttribute('aria-selected') === 'false',
  );
  assert.ok(manageTabBtn);
  manageTabBtn._listeners.get('click')({});
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(meFetchCount, 2, 'Clicking 確認・解除 tab must re-fetch /me');
  assert.ok(
    collectNodes(refreshRoot).some((n) => n.dataset?.openSlotId === 'slot-later-1'),
    'Newly added slot must appear after clicking 確認・解除 tab',
  );

  // Switch back to register tab; store adds slot-later-2 -> click programmatic "登録済みのキャンセル待ちを確認" button
  const regTabBtn = collectNodes(refreshRoot).find(
    (n) => n.tagName === 'BUTTON' && n.classList.contains('tab-btn') && n.textContent === 'キャンセル待ち登録',
  );
  regTabBtn._listeners.get('click')({});
  serverFlexOpenSlots = [
    ...serverFlexOpenSlots,
    {
      slotId: 'slot-later-2',
      startAt: '2026-12-20T01:00:00.000Z',
      endAt: '2026-12-20T02:00:00.000Z',
      durationMinutes: 60,
      timeRange: '12/20 10:00〜11:00',
    },
  ];
  const openManageBtn = collectNodes(refreshRoot).find(
    (n) => n.tagName === 'BUTTON' && n.textContent === '登録済みのキャンセル待ちを確認',
  );
  assert.ok(openManageBtn);
  openManageBtn._listeners.get('click')({});
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(meFetchCount, 3, 'Programmatic openManage button must re-fetch /me');
  assert.ok(
    collectNodes(refreshRoot).some((n) => n.dataset?.openSlotId === 'slot-later-2'),
    'Newly added slot must appear after programmatic switch to manage tab',
  );

  // 2) Mutation succeeds, then follow-up GET /me fails -> success state & banner preserved, NO error banner
  let failSubsequentMe = false;
  const softRoot = createFakeNode('div');
  const returnedOpenSlot = {
    slotId: 'slot-put-ok',
    startAt: '2026-12-19T01:00:00.000Z',
    endAt: '2026-12-19T02:00:00.000Z',
    durationMinutes: 60,
    timeRange: '12/19 10:00〜11:00',
  };
  await mountCustomerView({
    root: softRoot,
    search: '?tab=register&mode=flex',
    api: {
      async get(path) {
        if (path === '/config') {
          return { tenantId: 'demo-salon', hasMenus: true, menus: [{ id: 'cut', name: 'カット', durationMinutes: 60 }] };
        }
        if (path === '/me') {
          if (failSubsequentMe) throw new Error('Transient /me failure');
          return {
            userId: 'U_SOFT_1',
            isStaff: false,
            profile: { customerName: '山田花子', visitType: 'returning', menuId: 'cut', menuName: 'カット' },
            waitlists: [],
            flexWaitlist: null,
            flexOpenSlots: [],
          };
        }
        throw new Error(`Unexpected GET ${path}`);
      },
      async put(path, body) {
        if (path === '/flex-waitlist') {
          failSubsequentMe = true;
          return {
            flexWaitlist: {
              bands: body.bands,
              bandLabels: ['土日祝 午前'],
              expiresAtDate: '2027-02-15',
              expiresAtLabel: '2/15',
            },
            openSlots: [returnedOpenSlot],
          };
        }
        throw new Error(`Unexpected PUT ${path}`);
      },
      async post(path) {
        if (path === '/flex-waitlist/extend') {
          return {
            flexWaitlist: {
              bands: ['holiday_morning'],
              bandLabels: ['土日祝 午前'],
              expiresAtDate: '2027-03-01',
              expiresAtLabel: '3/1',
            },
          };
        }
        throw new Error(`Unexpected POST ${path}`);
      },
      async delete(path) {
        if (path === '/flex-waitlist') {
          return { deleted: true, status: 'deleted' };
        }
        throw new Error(`Unexpected DELETE ${path}`);
      },
    },
    route: { mode: 'customer', view: 'register', tab: 'register' },
    navigate: () => {},
    closeWindow: () => {},
    liff: { isInClient: () => false },
  });

  // PUT /flex-waitlist succeeds while follow-up /me throws
  collectNodes(softRoot).find((n) => n.dataset?.band === 'holiday_morning')._listeners.get('click')({});
  collectNodes(softRoot).find((n) => n.tagName === 'FORM')._listeners.get('submit')({ preventDefault() {} });
  await new Promise((r) => setTimeout(r, 10));
  const afterPutNodes = collectNodes(softRoot);
  assert.ok(afterPutNodes.some((n) => n.classList?.contains('banner-success')));
  assert.equal(afterPutNodes.some((n) => n.classList?.contains('banner-error')), false);
  assert.ok(afterPutNodes.some((n) => n.dataset?.openSlotId === 'slot-put-ok'));

  // Switch to manage tab (where /me also fails softly, keeping local flexWaitlist), then test extend & delete when /me fails
  collectNodes(softRoot)
    .find((n) => n.tagName === 'BUTTON' && n.classList.contains('tab-btn') && n.getAttribute('aria-selected') === 'false')
    ._listeners.get('click')({});
  await new Promise((r) => setTimeout(r, 10));
  assert.ok(collectNodes(softRoot).some((n) => n.textContent === 'ゆる登録中：土日祝 午前（2/15 まで）'));

  collectNodes(softRoot).find((n) => n.tagName === 'BUTTON' && n.textContent === '延長（今日から60日）')._listeners.get('click')({});
  await new Promise((r) => setTimeout(r, 10));
  const afterExtendNodes = collectNodes(softRoot);
  assert.ok(afterExtendNodes.some((n) => n.classList?.contains('banner-success')));
  assert.equal(afterExtendNodes.some((n) => n.classList?.contains('banner-error')), false);
  assert.ok(afterExtendNodes.some((n) => n.textContent === 'ゆる登録中：土日祝 午前（3/1 まで）'));

  collectNodes(softRoot).find((n) => n.tagName === 'BUTTON' && n.textContent === '解除')._listeners.get('click')({});
  collectNodes(softRoot).find((n) => n.tagName === 'BUTTON' && n.textContent === '解除を確定')._listeners.get('click')({});
  await new Promise((r) => setTimeout(r, 10));
  const afterDelNodes = collectNodes(softRoot);
  assert.ok(afterDelNodes.some((n) => n.classList?.contains('banner-success')));
  assert.equal(afterDelNodes.some((n) => n.classList?.contains('banner-error')), false);
  assert.equal(afterDelNodes.some((n) => n.dataset?.flexWaitlistCard === 'true'), false);

  // 3) Submit lock prevents band toggles and double submit while PUT /flex-waitlist is in-flight
  let putAttemptCount = 0;
  let rejectPendingPut = null;
  const lockRoot = createFakeNode('div');
  await mountCustomerView({
    root: lockRoot,
    search: '?tab=register&mode=flex',
    api: {
      async get(path) {
        if (path === '/config') {
          return { tenantId: 'demo-salon', hasMenus: true, menus: [{ id: 'cut', name: 'カット', durationMinutes: 60 }] };
        }
        if (path === '/me') {
          return {
            userId: 'U_LOCK_1',
            isStaff: false,
            profile: { customerName: '山田花子', visitType: 'returning', menuId: 'cut', menuName: 'カット' },
            waitlists: [],
            flexWaitlist: null,
            flexOpenSlots: [],
          };
        }
        throw new Error(`Unexpected GET ${path}`);
      },
      put(path) {
        if (path === '/flex-waitlist') {
          putAttemptCount += 1;
          return new Promise((_, reject) => {
            rejectPendingPut = reject;
          });
        }
        throw new Error(`Unexpected PUT ${path}`);
      },
    },
    route: { mode: 'customer', view: 'register', tab: 'register' },
    navigate: () => {},
    closeWindow: () => {},
    liff: { isInClient: () => false },
  });

  const lockNodes = collectNodes(lockRoot);
  const lockBandBtns = lockNodes.filter((n) => Boolean(n.dataset?.band));
  const lockHolidayMorning = lockBandBtns.find((n) => n.dataset.band === 'holiday_morning');
  const lockWeekdayEvening = lockBandBtns.find((n) => n.dataset.band === 'weekday_evening');
  const lockSubmitBtn = lockNodes.find((n) => n.tagName === 'BUTTON' && n.textContent === 'この内容で待つ');
  const lockForm = lockNodes.find((n) => n.tagName === 'FORM');

  lockHolidayMorning._listeners.get('click')({});
  assert.equal(lockSubmitBtn.disabled, false);

  // Fire submit -> PUT is now in-flight
  lockForm._listeners.get('submit')({ preventDefault() {} });
  assert.equal(putAttemptCount, 1);
  assert.equal(lockSubmitBtn.disabled, true, 'Submit button must remain locked while PUT is in-flight');
  for (const btn of lockBandBtns) {
    assert.equal(btn.disabled, true, 'All 6 band toggle buttons must be disabled while PUT is in-flight');
  }

  // Tapping another band AND trying to submit again during in-flight PUT must have no effect
  lockWeekdayEvening._listeners.get('click')({});
  assert.equal(lockWeekdayEvening.getAttribute('aria-pressed'), 'false', 'Band must not toggle while submitting');
  assert.equal(lockSubmitBtn.disabled, true, 'Submit button must stay disabled after band tap during submit');
  lockForm._listeners.get('submit')({ preventDefault() {} });
  assert.equal(putAttemptCount, 1, 'Double submission must be blocked while PUT is in-flight');

  // Settle (reject) pending PUT -> lock releases cleanly
  rejectPendingPut(new Error('Network error'));
  await new Promise((r) => setTimeout(r, 10));
  for (const btn of lockBandBtns) {
    assert.equal(btn.disabled, false, 'Band buttons must unlock after submit finishes');
  }
  assert.equal(lockSubmitBtn.disabled, false, 'Submit button must unlock after submit finishes when bands remain selected');
  assert.ok(collectNodes(lockRoot).some((n) => n.classList?.contains('banner-error')));
});

test('Stale GET /me cannot resurrect deleted flexWaitlist, tab round-trip preserves flex submit lock, and profile menu change clears stale openSlots', async (t) => {
  function createFakeNode(tag) {
    const attrs = new Map();
    const listeners = new Map();
    const dataset = {};
    const classSet = new Set();
    return {
      tagName: tag.toUpperCase(),
      children: [],
      textContent: '',
      value: '',
      checked: false,
      disabled: false,
      readOnly: false,
      required: false,
      dataset,
      classList: {
        toggle(name, force) {
          if (force) classSet.add(name);
          else classSet.delete(name);
        },
        contains(name) {
          return classSet.has(name);
        },
      },
      get className() {
        return [...classSet].join(' ');
      },
      set className(val) {
        classSet.clear();
        for (const token of String(val || '').split(/\s+/).filter(Boolean)) {
          classSet.add(token);
        }
      },
      get firstChild() {
        return this.children[0] ?? null;
      },
      appendChild(child) {
        this.children.push(child);
        return child;
      },
      removeChild(child) {
        const idx = this.children.indexOf(child);
        if (idx >= 0) this.children.splice(idx, 1);
        return child;
      },
      setAttribute(name, val) {
        attrs.set(name, String(val));
        if (name.startsWith('data-')) {
          const camel = name
            .slice(5)
            .replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
          dataset[camel] = String(val);
        }
      },
      getAttribute(name) {
        return attrs.get(name) ?? null;
      },
      removeAttribute(name) {
        attrs.delete(name);
      },
      addEventListener(event, fn) {
        listeners.set(event, fn);
      },
      _attrs: attrs,
      _listeners: listeners,
    };
  }

  function collectNodes(rootNode) {
    const out = [];
    const visit = (n) => {
      if (!n) return;
      out.push(n);
      if (Array.isArray(n.children)) {
        for (const child of n.children) visit(child);
      }
    };
    visit(rootNode);
    return out;
  }

  const prevDocument = globalThis.document;
  globalThis.document = {
    createElement: (tag) => createFakeNode(tag),
    createTextNode: (text) => ({ nodeType: 3, textContent: String(text), children: [] }),
  };
  t.after(() => {
    if (prevDocument === undefined) delete globalThis.document;
    else globalThis.document = prevDocument;
  });

  // 1) Stale GET /me resolving after DELETE /flex-waitlist must NOT resurrect deleted flexWaitlist
  const activeFlex = {
    bands: ['holiday_morning'],
    bandLabels: ['土日祝 午前'],
    expiresAtDate: '2027-02-15',
    expiresAtLabel: '2/15',
  };
  let raceMeCall = 0;
  let resolveStaleMe = null;
  const raceRoot = createFakeNode('div');
  await mountCustomerView({
    root: raceRoot,
    search: '?tab=register&mode=flex',
    api: {
      get(path) {
        if (path === '/config') {
          return Promise.resolve({ tenantId: 'demo-salon', hasMenus: true, menus: [{ id: 'cut', name: 'カット', durationMinutes: 60 }] });
        }
        if (path === '/me') {
          raceMeCall += 1;
          if (raceMeCall === 1) {
            return Promise.resolve({
              userId: 'U_RACE_1',
              isStaff: false,
              profile: { customerName: '山田花子', visitType: 'returning', menuId: 'cut', menuName: 'カット' },
              waitlists: [],
              flexWaitlist: activeFlex,
              flexOpenSlots: [],
            });
          }
          if (raceMeCall === 2) {
            // Slow /me triggered by switching to manage tab
            return new Promise((resolve) => {
              resolveStaleMe = resolve;
            });
          }
          // Fast /me triggered after DELETE succeeds
          return Promise.resolve({
            userId: 'U_RACE_1',
            isStaff: false,
            profile: { customerName: '山田花子', visitType: 'returning', menuId: 'cut', menuName: 'カット' },
            waitlists: [],
            flexWaitlist: null,
            flexOpenSlots: [],
          });
        }
        throw new Error(`Unexpected GET ${path}`);
      },
      async delete(path) {
        if (path === '/flex-waitlist') return { deleted: true, status: 'deleted' };
        throw new Error(`Unexpected DELETE ${path}`);
      },
    },
    route: { mode: 'customer', view: 'register', tab: 'register' },
    navigate: () => {},
    closeWindow: () => {},
    liff: { isInClient: () => false },
  });

  // Switch to manage tab -> starts slow GET /me #2
  collectNodes(raceRoot)
    .find((n) => n.tagName === 'BUTTON' && n.classList.contains('tab-btn') && n.getAttribute('aria-selected') === 'false')
    ._listeners.get('click')({});
  assert.equal(raceMeCall, 2);
  assert.ok(resolveStaleMe);

  // User deletes flex waitlist before slow GET /me #2 finishes
  collectNodes(raceRoot).find((n) => n.tagName === 'BUTTON' && n.textContent === '解除')._listeners.get('click')({});
  collectNodes(raceRoot).find((n) => n.tagName === 'BUTTON' && n.textContent === '解除を確定')._listeners.get('click')({});
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(collectNodes(raceRoot).some((n) => n.dataset?.flexWaitlistCard === 'true'), false);

  // Now the stale slow GET /me #2 resolves with the OLD activeFlex -> must be discarded!
  resolveStaleMe({
    userId: 'U_RACE_1',
    isStaff: false,
    profile: { customerName: '山田花子', visitType: 'returning', menuId: 'cut', menuName: 'カット' },
    waitlists: [],
    flexWaitlist: activeFlex,
    flexOpenSlots: [],
  });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(
    collectNodes(raceRoot).some((n) => n.dataset?.flexWaitlistCard === 'true'),
    false,
    'Stale GET /me response must not resurrect a deleted flex waitlist',
  );

  // 2) Tab round-trip during in-flight PUT /flex-waitlist preserves submit lock and blocks double PUT
  let tabPutCalls = 0;
  let rejectTabPut = null;
  const tabLockRoot = createFakeNode('div');
  await mountCustomerView({
    root: tabLockRoot,
    search: '?tab=register&mode=flex',
    api: {
      async get(path) {
        if (path === '/config') {
          return { tenantId: 'demo-salon', hasMenus: true, menus: [{ id: 'cut', name: 'カット', durationMinutes: 60 }] };
        }
        if (path === '/me') {
          return {
            userId: 'U_TABLOCK_1',
            isStaff: false,
            profile: { customerName: '山田花子', visitType: 'returning', menuId: 'cut', menuName: 'カット' },
            waitlists: [],
            flexWaitlist: activeFlex,
            flexOpenSlots: [],
          };
        }
        throw new Error(`Unexpected GET ${path}`);
      },
      put(path) {
        if (path === '/flex-waitlist') {
          tabPutCalls += 1;
          return new Promise((_, reject) => {
            rejectTabPut = reject;
          });
        }
        throw new Error(`Unexpected PUT ${path}`);
      },
    },
    route: { mode: 'customer', view: 'register', tab: 'register' },
    navigate: () => {},
    closeWindow: () => {},
    liff: { isInClient: () => false },
  });

  // Start PUT /flex-waitlist
  collectNodes(tabLockRoot).find((n) => n.tagName === 'FORM')._listeners.get('submit')({ preventDefault() {} });
  assert.equal(tabPutCalls, 1);

  // Switch to manage tab, then switch BACK to register tab while PUT is still in-flight
  collectNodes(tabLockRoot)
    .find((n) => n.tagName === 'BUTTON' && n.classList.contains('tab-btn') && n.getAttribute('aria-selected') === 'false')
    ._listeners.get('click')({});
  collectNodes(tabLockRoot)
    .find((n) => n.tagName === 'BUTTON' && n.classList.contains('tab-btn') && n.textContent === 'キャンセル待ち登録')
    ._listeners.get('click')({});

  const reRenderedNodes = collectNodes(tabLockRoot);
  const reRenderedBandBtns = reRenderedNodes.filter((n) => Boolean(n.dataset?.band));
  const reRenderedSubmit = reRenderedNodes.find((n) => n.tagName === 'BUTTON' && n.textContent === 'この内容で待つ');
  const reRenderedForm = reRenderedNodes.find((n) => n.tagName === 'FORM');

  assert.equal(reRenderedBandBtns.length, 6);
  for (const btn of reRenderedBandBtns) {
    assert.equal(btn.disabled, true, 'Band buttons must remain disabled after tab round-trip during in-flight PUT');
  }
  assert.equal(reRenderedSubmit.disabled, true, 'Submit button must remain disabled after tab round-trip during in-flight PUT');

  // Attempt toggle + double submit on the re-rendered form -> must be blocked
  reRenderedBandBtns.find((n) => n.dataset.band === 'weekday_evening')._listeners.get('click')({});
  reRenderedForm._listeners.get('submit')({ preventDefault() {} });
  assert.equal(tabPutCalls, 1, 'Double PUT must be blocked even after tab round-trip');

  // Settle in-flight PUT -> re-rendered controls unlock cleanly
  rejectTabPut(new Error('Network error'));
  await new Promise((r) => setTimeout(r, 10));
  for (const btn of reRenderedBandBtns) {
    assert.equal(btn.disabled, false, 'Re-rendered band buttons must unlock once PUT settles');
  }
  assert.equal(reRenderedSubmit.disabled, false, 'Re-rendered submit button must unlock once PUT settles');

  // 3) Profile menu change (30m -> 90m) clears stale 30m openSlots immediately and re-syncs with 90m openSlots
  const slot30m = {
    slotId: 'slot-30m-old',
    startAt: '2026-12-19T01:00:00.000Z',
    endAt: '2026-12-19T01:30:00.000Z',
    durationMinutes: 30,
    timeRange: '12/19 10:00〜10:30',
  };
  const slot90m = {
    slotId: 'slot-90m-ok',
    startAt: '2026-12-19T02:00:00.000Z',
    endAt: '2026-12-19T03:30:00.000Z',
    durationMinutes: 90,
    timeRange: '12/19 11:00〜12:30',
  };
  let serverMenuId = 'cut30';
  let failProfileSyncMe = false;
  const profileSyncRoot = createFakeNode('div');
  await mountCustomerView({
    root: profileSyncRoot,
    api: {
      async get(path) {
        if (path === '/config') {
          return {
            tenantId: 'demo-salon',
            hasMenus: true,
            menus: [
              { id: 'cut30', name: '前髪カット', durationMinutes: 30 },
              { id: 'perm90', name: 'パーマ', durationMinutes: 90 },
            ],
          };
        }
        if (path === '/me') {
          if (failProfileSyncMe) throw new Error('Sync failed');
          return {
            userId: 'U_PROF_1',
            isStaff: false,
            profile: {
              customerName: '山田花子',
              visitType: 'returning',
              menuId: serverMenuId,
              menuName: serverMenuId === 'perm90' ? 'パーマ' : '前髪カット',
            },
            waitlists: [],
            flexWaitlist: activeFlex,
            flexOpenSlots: serverMenuId === 'perm90' ? [slot90m] : [slot30m, slot90m],
          };
        }
        throw new Error(`Unexpected GET ${path}`);
      },
      async put(path, body) {
        if (path === '/profile') {
          serverMenuId = body.menuId;
          return {
            profile: {
              ...body,
              menuName: body.menuId === 'perm90' ? 'パーマ' : '前髪カット',
            },
          };
        }
        throw new Error(`Unexpected PUT ${path}`);
      },
    },
    route: { mode: 'customer', view: 'manage', tab: 'manage' },
    navigate: () => {},
    closeWindow: () => {},
    liff: { isInClient: () => false },
  });

  // Initially both 30m and 90m open slots are visible for cut30
  assert.ok(collectNodes(profileSyncRoot).some((n) => n.dataset?.openSlotId === 'slot-30m-old'));
  assert.ok(collectNodes(profileSyncRoot).some((n) => n.dataset?.openSlotId === 'slot-90m-ok'));

  // Edit profile -> switch to perm90 (90m) -> save
  collectNodes(profileSyncRoot).find((n) => n.tagName === 'BUTTON' && n.textContent === '変更')._listeners.get('click')({});
  collectNodes(profileSyncRoot).find((n) => n.dataset?.menuId === 'perm90')._listeners.get('click')({});
  collectNodes(profileSyncRoot).find((n) => n.tagName === 'FORM')._listeners.get('submit')({ preventDefault() {} });
  await new Promise((r) => setTimeout(r, 10));

  const afterProfileChangeNodes = collectNodes(profileSyncRoot);
  assert.equal(
    afterProfileChangeNodes.some((n) => n.dataset?.openSlotId === 'slot-30m-old'),
    false,
    'Stale 30-minute open slot must not remain after switching to 90-minute menu',
  );
  assert.ok(
    afterProfileChangeNodes.some((n) => n.dataset?.openSlotId === 'slot-90m-ok'),
    'Eligible 90-minute open slot must appear after re-sync',
  );

  // Even if follow-up /me fails after profile edit, stale openSlots must still be cleared (never left stale)
  failProfileSyncMe = true;
  collectNodes(profileSyncRoot).find((n) => n.tagName === 'BUTTON' && n.textContent === '変更')._listeners.get('click')({});
  collectNodes(profileSyncRoot).find((n) => n.dataset?.menuId === 'cut30')._listeners.get('click')({});
  collectNodes(profileSyncRoot).find((n) => n.tagName === 'FORM')._listeners.get('submit')({ preventDefault() {} });
  await new Promise((r) => setTimeout(r, 10));
  const afterSoftFailProfileNodes = collectNodes(profileSyncRoot);
  assert.ok(afterSoftFailProfileNodes.some((n) => n.classList?.contains('banner-success')));
  assert.equal(afterSoftFailProfileNodes.some((n) => n.dataset?.openSlotId === 'slot-90m-ok'), false);
});

test('Async concurrency guards: /me completion never unlocks subsequent PUT, delayed PUT never resurrects DELETEd flex, and profile save while switching to manage re-renders new openSlots', async (t) => {
  function createFakeNode(tag) {
    const attrs = new Map();
    const listeners = new Map();
    const dataset = {};
    const classSet = new Set();
    return {
      tagName: tag.toUpperCase(),
      children: [],
      textContent: '',
      value: '',
      checked: false,
      disabled: false,
      readOnly: false,
      required: false,
      dataset,
      classList: {
        toggle(name, force) {
          if (force) classSet.add(name);
          else classSet.delete(name);
        },
        contains(name) {
          return classSet.has(name);
        },
      },
      get className() {
        return [...classSet].join(' ');
      },
      set className(val) {
        classSet.clear();
        for (const token of String(val || '').split(/\s+/).filter(Boolean)) {
          classSet.add(token);
        }
      },
      get firstChild() {
        return this.children[0] ?? null;
      },
      appendChild(child) {
        this.children.push(child);
        return child;
      },
      removeChild(child) {
        const idx = this.children.indexOf(child);
        if (idx >= 0) this.children.splice(idx, 1);
        return child;
      },
      setAttribute(name, val) {
        attrs.set(name, String(val));
        if (name.startsWith('data-')) {
          const camel = name
            .slice(5)
            .replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
          dataset[camel] = String(val);
        }
      },
      getAttribute(name) {
        return attrs.get(name) ?? null;
      },
      removeAttribute(name) {
        attrs.delete(name);
      },
      addEventListener(event, fn) {
        listeners.set(event, fn);
      },
      _attrs: attrs,
      _listeners: listeners,
    };
  }

  function collectNodes(rootNode) {
    const out = [];
    const visit = (n) => {
      if (!n) return;
      out.push(n);
      if (Array.isArray(n.children)) {
        for (const child of n.children) visit(child);
      }
    };
    visit(rootNode);
    return out;
  }

  const prevDocument = globalThis.document;
  globalThis.document = {
    createElement: (tag) => createFakeNode(tag),
    createTextNode: (text) => ({ nodeType: 3, textContent: String(text), children: [] }),
  };
  t.after(() => {
    if (prevDocument === undefined) delete globalThis.document;
    else globalThis.document = prevDocument;
  });

  const activeFlex = {
    bands: ['holiday_morning'],
    bandLabels: ['土日祝 午前'],
    expiresAtDate: '2027-02-15',
    expiresAtLabel: '2/15',
  };

  // 1) Prior PUT #1's follow-up GET /me completing must NEVER unlock subsequent in-flight PUT #2 (preventing 3rd submit)
  let seqMeCount = 0;
  let resolvePut1Me = null;
  let seqPutCount = 0;
  let resolvePut2 = null;
  const seqRoot = createFakeNode('div');
  await mountCustomerView({
    root: seqRoot,
    search: '?tab=register&mode=flex',
    api: {
      get(path) {
        if (path === '/config') {
          return Promise.resolve({ tenantId: 'demo-salon', hasMenus: true, menus: [{ id: 'cut', name: 'カット', durationMinutes: 60 }] });
        }
        if (path === '/me') {
          seqMeCount += 1;
          if (seqMeCount === 1) {
            return Promise.resolve({
              userId: 'U_SEQ_1',
              isStaff: false,
              profile: { customerName: '山田花子', visitType: 'returning', menuId: 'cut', menuName: 'カット' },
              waitlists: [],
              flexWaitlist: activeFlex,
              flexOpenSlots: [],
            });
          }
          if (seqMeCount === 2) {
            // Delayed /me triggered by PUT #1
            return new Promise((resolve) => {
              resolvePut1Me = resolve;
            });
          }
          return Promise.resolve({
            userId: 'U_SEQ_1',
            isStaff: false,
            profile: { customerName: '山田花子', visitType: 'returning', menuId: 'cut', menuName: 'カット' },
            waitlists: [],
            flexWaitlist: activeFlex,
            flexOpenSlots: [],
          });
        }
        throw new Error(`Unexpected GET ${path}`);
      },
      put(path) {
        if (path === '/flex-waitlist') {
          seqPutCount += 1;
          if (seqPutCount === 1) {
            return Promise.resolve({ flexWaitlist: activeFlex, openSlots: [] });
          }
          // PUT #2 stays in-flight
          return new Promise((resolve) => {
            resolvePut2 = resolve;
          });
        }
        throw new Error(`Unexpected PUT ${path}`);
      },
    },
    route: { mode: 'customer', view: 'register', tab: 'register' },
    navigate: () => {},
    closeWindow: () => {},
    liff: { isInClient: () => false },
  });

  // Submit PUT #1 -> succeeds immediately, starts slow GET /me #2
  collectNodes(seqRoot).find((n) => n.tagName === 'FORM')._listeners.get('submit')({ preventDefault() {} });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(seqPutCount, 1);
  assert.equal(seqMeCount, 2);
  assert.ok(resolvePut1Me);

  // Immediately submit PUT #2 while PUT #1's GET /me #2 is still pending
  const put2Nodes = collectNodes(seqRoot);
  const put2Form = put2Nodes.find((n) => n.tagName === 'FORM');
  const put2SubmitBtn = put2Nodes.find((n) => n.tagName === 'BUTTON' && n.textContent === 'この内容で待つ');
  const put2BandBtns = put2Nodes.filter((n) => Boolean(n.dataset?.band));
  put2Form._listeners.get('submit')({ preventDefault() {} });
  assert.equal(seqPutCount, 2);
  assert.equal(put2SubmitBtn.disabled, true);

  // Now PUT #1's follow-up GET /me #2 resolves while PUT #2 is STILL in-flight!
  resolvePut1Me({
    userId: 'U_SEQ_1',
    isStaff: false,
    profile: { customerName: '山田花子', visitType: 'returning', menuId: 'cut', menuName: 'カット' },
    waitlists: [],
    flexWaitlist: activeFlex,
    flexOpenSlots: [],
  });
  await new Promise((r) => setTimeout(r, 10));

  // PUT #2 MUST still be locked, and a 3rd submit must be blocked!
  assert.equal(put2SubmitBtn.disabled, true, 'PUT #1 /me completion must not unlock PUT #2 submit button');
  for (const btn of put2BandBtns) {
    assert.equal(btn.disabled, true, 'PUT #1 /me completion must not unlock PUT #2 band toggles');
  }
  put2Form._listeners.get('submit')({ preventDefault() {} });
  assert.equal(seqPutCount, 2, '3rd PUT must be blocked while PUT #2 is in-flight');

  // Resolve PUT #2 cleanly
  resolvePut2({ flexWaitlist: activeFlex, openSlots: [] });
  await new Promise((r) => setTimeout(r, 10));
  const afterPut2SubmitBtn = collectNodes(seqRoot).find((n) => n.tagName === 'BUTTON' && n.textContent === 'この内容で待つ');
  assert.equal(afterPut2SubmitBtn.disabled, false);

  // 2) Delayed PUT response arriving AFTER DELETE succeeds must NOT resurrect deleted flexWaitlist or cause profile/banner/re-fetch side effects
  let resolveDelayedPut = null;
  let serverDeleted = false;
  let delRaceMeCalls = 0;
  const delRaceRoot = createFakeNode('div');
  await mountCustomerView({
    root: delRaceRoot,
    search: '?tab=register&mode=flex',
    api: {
      async get(path) {
        if (path === '/config') {
          return { tenantId: 'demo-salon', hasMenus: true, menus: [{ id: 'cut', name: 'カット', durationMinutes: 60 }] };
        }
        if (path === '/me') {
          delRaceMeCalls += 1;
          return {
            userId: 'U_DELRACE_1',
            isStaff: false,
            profile: { customerName: '山田花子', visitType: 'returning', menuId: 'cut', menuName: 'カット' },
            waitlists: [],
            flexWaitlist: serverDeleted ? null : activeFlex,
            flexOpenSlots: [],
          };
        }
        throw new Error(`Unexpected GET ${path}`);
      },
      put(path) {
        if (path === '/flex-waitlist') {
          return new Promise((resolve) => {
            resolveDelayedPut = resolve;
          });
        }
        throw new Error(`Unexpected PUT ${path}`);
      },
      async delete(path) {
        if (path === '/flex-waitlist') {
          serverDeleted = true;
          return { deleted: true, status: 'deleted' };
        }
        throw new Error(`Unexpected DELETE ${path}`);
      },
    },
    route: { mode: 'customer', view: 'register', tab: 'register' },
    navigate: () => {},
    closeWindow: () => {},
    liff: { isInClient: () => false },
  });

  // Start slow PUT #1
  collectNodes(delRaceRoot).find((n) => n.tagName === 'FORM')._listeners.get('submit')({ preventDefault() {} });
  assert.ok(resolveDelayedPut);

  // User switches to manage tab and deletes flexWaitlist BEFORE slow PUT #1 resolves
  collectNodes(delRaceRoot)
    .find((n) => n.tagName === 'BUTTON' && n.classList.contains('tab-btn') && n.getAttribute('aria-selected') === 'false')
    ._listeners.get('click')({});
  await new Promise((r) => setTimeout(r, 10));
  collectNodes(delRaceRoot).find((n) => n.tagName === 'BUTTON' && n.textContent === '解除')._listeners.get('click')({});
  collectNodes(delRaceRoot).find((n) => n.tagName === 'BUTTON' && n.textContent === '解除を確定')._listeners.get('click')({});
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(collectNodes(delRaceRoot).some((n) => n.dataset?.flexWaitlistCard === 'true'), false);

  // Now the delayed PUT #1 finally resolves with activeFlex + echoed stale profile -> MUST be discarded with ZERO side effects!
  const meCallsBeforeDelayedPut = delRaceMeCalls;
  resolveDelayedPut({
    flexWaitlist: activeFlex,
    profile: { customerName: '古い名前', visitType: 'new', menuId: 'cut', menuName: 'カット' },
    openSlots: [{
      slotId: 'slot-ghost',
      startAt: '2026-12-19T01:00:00.000Z',
      endAt: '2026-12-19T02:00:00.000Z',
      durationMinutes: 60,
      timeRange: '12/19 10:00〜11:00',
    }],
  });
  await new Promise((r) => setTimeout(r, 10));
  const afterDelayedPutNodes = collectNodes(delRaceRoot);
  assert.equal(
    afterDelayedPutNodes.some((n) => n.dataset?.flexWaitlistCard === 'true'),
    false,
    'Delayed PUT arriving after DELETE must not resurrect deleted flex waitlist card',
  );
  assert.equal(
    afterDelayedPutNodes.some((n) => n.dataset?.openSlotId === 'slot-ghost'),
    false,
    'Delayed PUT arriving after DELETE must not resurrect flex openSlots',
  );
  assert.equal(
    delRaceMeCalls,
    meCallsBeforeDelayedPut,
    'Delayed PUT arriving after DELETE must not trigger an extra GET /me refresh',
  );
  assert.ok(
    afterDelayedPutNodes.some((n) => n.classList?.contains('banner-success') && n.textContent === 'ゆる登録を解除しました。'),
    'Success banner must remain the DELETE confirmation and not be overwritten by delayed PUT',
  );
  assert.equal(
    afterDelayedPutNodes.some((n) => n.textContent === '古い名前'),
    false,
    'Delayed PUT must not overwrite profile display',
  );
  assert.ok(
    afterDelayedPutNodes.some((n) => n.textContent === '山田花子'),
    'Existing profile display must remain intact',
  );

  // 3) Profile save initiated on register tab completes AFTER user switched to manage tab -> manage tab re-renders new menu openSlots
  const slot30m = {
    slotId: 'slot-30m-stale',
    startAt: '2026-12-19T01:00:00.000Z',
    endAt: '2026-12-19T01:30:00.000Z',
    durationMinutes: 30,
    timeRange: '12/19 10:00〜10:30',
  };
  const slot90m = {
    slotId: 'slot-90m-fresh',
    startAt: '2026-12-19T02:00:00.000Z',
    endAt: '2026-12-19T03:30:00.000Z',
    durationMinutes: 90,
    timeRange: '12/19 11:00〜12:30',
  };
  let profMenuId = 'cut30';
  let resolveSlowProfilePut = null;
  const profTabRoot = createFakeNode('div');
  await mountCustomerView({
    root: profTabRoot,
    search: '?tab=register&mode=flex',
    api: {
      async get(path) {
        if (path === '/config') {
          return {
            tenantId: 'demo-salon',
            hasMenus: true,
            menus: [
              { id: 'cut30', name: '前髪カット', durationMinutes: 30 },
              { id: 'perm90', name: 'パーマ', durationMinutes: 90 },
            ],
          };
        }
        if (path === '/me') {
          return {
            userId: 'U_PROFTAB_1',
            isStaff: false,
            profile: {
              customerName: '山田花子',
              visitType: 'returning',
              menuId: profMenuId,
              menuName: profMenuId === 'perm90' ? 'パーマ' : '前髪カット',
            },
            waitlists: [],
            flexWaitlist: activeFlex,
            flexOpenSlots: profMenuId === 'perm90' ? [slot90m] : [slot30m],
          };
        }
        throw new Error(`Unexpected GET ${path}`);
      },
      put(path, body) {
        if (path === '/profile') {
          return new Promise((resolve) => {
            resolveSlowProfilePut = () => {
              profMenuId = body.menuId;
              resolve({
                profile: {
                  ...body,
                  menuName: body.menuId === 'perm90' ? 'パーマ' : '前髪カット',
                },
              });
            };
          });
        }
        throw new Error(`Unexpected PUT ${path}`);
      },
    },
    route: { mode: 'customer', view: 'register', tab: 'register' },
    navigate: () => {},
    closeWindow: () => {},
    liff: { isInClient: () => false },
  });

  // Start editing profile on register tab, pick perm90, submit slow PUT /profile
  collectNodes(profTabRoot).find((n) => n.tagName === 'BUTTON' && n.textContent === '変更')._listeners.get('click')({});
  collectNodes(profTabRoot).find((n) => n.dataset?.menuId === 'perm90')._listeners.get('click')({});
  collectNodes(profTabRoot).find((n) => n.tagName === 'FORM')._listeners.get('submit')({ preventDefault() {} });
  assert.ok(resolveSlowProfilePut);

  // Switch to manage tab BEFORE PUT /profile completes (initially fetches old 30m slot)
  collectNodes(profTabRoot)
    .find((n) => n.tagName === 'BUTTON' && n.classList.contains('tab-btn') && n.getAttribute('aria-selected') === 'false')
    ._listeners.get('click')({});
  await new Promise((r) => setTimeout(r, 10));
  assert.ok(collectNodes(profTabRoot).some((n) => n.dataset?.openSlotId === 'slot-30m-stale'));

  // Now slow PUT /profile completes while user is on manage tab -> manage tab must re-fetch /me and render fresh 90m slot!
  resolveSlowProfilePut();
  await new Promise((r) => setTimeout(r, 20));
  const afterCrossTabProfNodes = collectNodes(profTabRoot);
  assert.equal(
    afterCrossTabProfNodes.some((n) => n.dataset?.openSlotId === 'slot-30m-stale'),
    false,
    'Old 30m open slot must disappear on manage tab once cross-tab profile save finishes',
  );
  assert.ok(
    afterCrossTabProfNodes.some((n) => n.dataset?.openSlotId === 'slot-90m-fresh'),
    'New 90m open slot must render on manage tab once cross-tab profile save finishes',
  );

  // 4) Bands-only PUT /flex-waitlist echoing old profile must NOT invalidate a concurrent PUT /profile
  let resolveBandsOnlyPut = null;
  let resolveConcurrentProfilePut = null;
  let concurrentProfileMenuId = 'cut30';
  const concurrentRoot = createFakeNode('div');
  await mountCustomerView({
    root: concurrentRoot,
    search: '?tab=register&mode=flex',
    api: {
      async get(path) {
        if (path === '/config') {
          return {
            tenantId: 'demo-salon',
            hasMenus: true,
            menus: [
              { id: 'cut30', name: '前髪カット', durationMinutes: 30 },
              { id: 'perm90', name: 'パーマ', durationMinutes: 90 },
            ],
          };
        }
        if (path === '/me') {
          return {
            userId: 'U_CONC_1',
            isStaff: false,
            profile: {
              customerName: '山田花子',
              visitType: 'returning',
              menuId: concurrentProfileMenuId,
              menuName: concurrentProfileMenuId === 'perm90' ? 'パーマ' : '前髪カット',
            },
            waitlists: [],
            flexWaitlist: activeFlex,
            flexOpenSlots: concurrentProfileMenuId === 'perm90' ? [slot90m] : [slot30m],
          };
        }
        throw new Error(`Unexpected GET ${path}`);
      },
      put(path, body) {
        if (path === '/flex-waitlist') {
          return new Promise((resolve) => {
            resolveBandsOnlyPut = () => resolve({
              flexWaitlist: activeFlex,
              profile: { customerName: '山田花子', visitType: 'returning', menuId: 'cut30', menuName: '前髪カット' },
              openSlots: [slot30m],
            });
          });
        }
        if (path === '/profile') {
          return new Promise((resolve) => {
            resolveConcurrentProfilePut = () => {
              concurrentProfileMenuId = body.menuId;
              resolve({
                profile: {
                  ...body,
                  menuName: body.menuId === 'perm90' ? 'パーマ' : '前髪カット',
                },
              });
            };
          });
        }
        throw new Error(`Unexpected PUT ${path}`);
      },
    },
    route: { mode: 'customer', view: 'register', tab: 'register' },
    navigate: () => {},
    closeWindow: () => {},
    liff: { isInClient: () => false },
  });

  // Start bands-only PUT /flex-waitlist
  collectNodes(concurrentRoot).find((n) => n.tagName === 'FORM')._listeners.get('submit')({ preventDefault() {} });
  assert.ok(resolveBandsOnlyPut);

  // Switch to manage tab and start concurrent PUT /profile (cut30 -> perm90)
  collectNodes(concurrentRoot)
    .find((n) => n.tagName === 'BUTTON' && n.classList.contains('tab-btn') && n.getAttribute('aria-selected') === 'false')
    ._listeners.get('click')({});
  await new Promise((r) => setTimeout(r, 10));
  collectNodes(concurrentRoot).find((n) => n.tagName === 'BUTTON' && n.textContent === '変更')._listeners.get('click')({});
  collectNodes(concurrentRoot).find((n) => n.dataset?.menuId === 'perm90')._listeners.get('click')({});
  collectNodes(concurrentRoot).find((n) => n.tagName === 'FORM')._listeners.get('submit')({ preventDefault() {} });
  assert.ok(resolveConcurrentProfilePut);

  // Bands-only PUT /flex-waitlist resolves FIRST (echoing old cut30 profile), THEN PUT /profile resolves with perm90
  resolveBandsOnlyPut();
  await new Promise((r) => setTimeout(r, 10));
  resolveConcurrentProfilePut();
  await new Promise((r) => setTimeout(r, 20));

  const afterConcurrentNodes = collectNodes(concurrentRoot);
  assert.ok(
    afterConcurrentNodes.some((n) => n.textContent === 'パーマ'),
    'Concurrent PUT /profile result must NOT be invalidated by bands-only PUT /flex-waitlist',
  );
  assert.ok(
    afterConcurrentNodes.some((n) => n.dataset?.openSlotId === 'slot-90m-fresh'),
    'Open slots must reflect the newly saved perm90 profile',
  );

  // 5) Soft /me refresh while editing profile in manage tab preserves form DOM & unsaved inputs while updating flex openSlots
  let editPreserveMeCalls = 0;
  let resolveEditPreserveMe = null;
  const savedProfilePayloads = [];
  const editPreserveRoot = createFakeNode('div');
  await mountCustomerView({
    root: editPreserveRoot,
    search: '?tab=register&mode=flex',
    api: {
      get(path) {
        if (path === '/config') {
          return Promise.resolve({
            tenantId: 'demo-salon',
            hasMenus: true,
            menus: [
              { id: 'cut30', name: '前髪カット', durationMinutes: 30 },
              { id: 'perm90', name: 'パーマ', durationMinutes: 90 },
            ],
          });
        }
        if (path === '/me') {
          editPreserveMeCalls += 1;
          if (editPreserveMeCalls === 1) {
            return Promise.resolve({
              userId: 'U_EDIT_1',
              isStaff: false,
              profile: { customerName: '山田花子', visitType: 'returning', menuId: 'cut30', menuName: '前髪カット' },
              waitlists: [],
              flexWaitlist: activeFlex,
              flexOpenSlots: [],
            });
          }
          if (editPreserveMeCalls === 2) {
            return new Promise((resolve) => {
              resolveEditPreserveMe = resolve;
            });
          }
          return Promise.resolve({
            userId: 'U_EDIT_1',
            isStaff: false,
            profile: { customerName: '編集中のお名前', visitType: 'returning', menuId: 'perm90', menuName: 'パーマ' },
            waitlists: [],
            flexWaitlist: activeFlex,
            flexOpenSlots: [slot90m],
          });
        }
        throw new Error(`Unexpected GET ${path}`);
      },
      async put(path, body) {
        if (path === '/profile') {
          savedProfilePayloads.push(body);
          return { profile: { ...body, menuName: 'パーマ' } };
        }
        throw new Error(`Unexpected PUT ${path}`);
      },
    },
    route: { mode: 'customer', view: 'register', tab: 'register' },
    navigate: () => {},
    closeWindow: () => {},
    liff: { isInClient: () => false },
  });

  // Switch to manage tab -> triggers pending GET /me #2
  collectNodes(editPreserveRoot)
    .find((n) => n.tagName === 'BUTTON' && n.classList.contains('tab-btn') && n.getAttribute('aria-selected') === 'false')
    ._listeners.get('click')({});
  assert.ok(resolveEditPreserveMe);

  // User opens profile edit form and types unsaved edits BEFORE GET /me #2 completes
  collectNodes(editPreserveRoot).find((n) => n.tagName === 'BUTTON' && n.textContent === '変更')._listeners.get('click')({});
  const originalNameInput = collectNodes(editPreserveRoot).find((n) => n.getAttribute?.('id') === 'profile-customer-name');
  const originalPermBtn = collectNodes(editPreserveRoot).find((n) => n.dataset?.menuId === 'perm90');
  assert.ok(originalNameInput && originalPermBtn);
  originalNameInput.value = '編集中のお名前';
  originalNameInput._listeners.get('input')({ target: { value: '編集中のお名前' } });
  originalPermBtn._listeners.get('click')({});

  // Pending soft /me #2 resolves with a new open slot -> must preserve edit form DOM/input AND render the new open slot
  resolveEditPreserveMe({
    userId: 'U_EDIT_1',
    isStaff: false,
    profile: { customerName: '山田花子', visitType: 'returning', menuId: 'cut30', menuName: '前髪カット' },
    waitlists: [],
    flexWaitlist: activeFlex,
    flexOpenSlots: [slot90m],
  });
  await new Promise((r) => setTimeout(r, 10));

  const afterSoftMeNodes = collectNodes(editPreserveRoot);
  const currentNameInput = afterSoftMeNodes.find((n) => n.getAttribute?.('id') === 'profile-customer-name');
  const currentPermBtn = afterSoftMeNodes.find((n) => n.dataset?.menuId === 'perm90');
  assert.equal(currentNameInput, originalNameInput, 'Profile edit input DOM node must not be destroyed by soft /me refresh');
  assert.equal(currentNameInput.value, '編集中のお名前', 'Unsaved customerName input must survive soft /me refresh');
  assert.equal(currentPermBtn.getAttribute('aria-pressed'), 'true', 'Unsaved menu selection must survive soft /me refresh');
  assert.ok(
    afterSoftMeNodes.some((n) => n.dataset?.openSlotId === 'slot-90m-fresh'),
    'Dynamic flex openSlots section must still update during soft /me refresh',
  );

  // Submitting the preserved edit form sends the user's unsaved edits cleanly
  afterSoftMeNodes.find((n) => n.tagName === 'FORM')._listeners.get('submit')({ preventDefault() {} });
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(savedProfilePayloads, [{
    customerName: '編集中のお名前',
    visitType: 'returning',
    menuId: 'perm90',
  }]);

  // 6) Saving flex waitlist and switching to manage tab displays newly matching openSlots with apply link
  let savedFlexOpenSlotVisible = false;
  const flexToManageRoot = createFakeNode('div');
  await mountCustomerView({
    root: flexToManageRoot,
    search: '?tab=register&mode=flex',
    api: {
      async get(path) {
        if (path === '/config') {
          return { tenantId: 'demo-salon', hasMenus: true, menus: [{ id: 'cut', name: 'カット', durationMinutes: 60 }] };
        }
        if (path === '/me') {
          return {
            userId: 'U_F2M_1',
            isStaff: false,
            profile: { customerName: '山田花子', visitType: 'returning', menuId: 'cut', menuName: 'カット' },
            waitlists: [],
            flexWaitlist: savedFlexOpenSlotVisible ? activeFlex : null,
            flexOpenSlots: savedFlexOpenSlotVisible ? [slot90m] : [],
          };
        }
        throw new Error(`Unexpected GET ${path}`);
      },
      async put(path) {
        if (path === '/flex-waitlist') {
          savedFlexOpenSlotVisible = true;
          return { flexWaitlist: activeFlex, openSlots: [slot90m] };
        }
        throw new Error(`Unexpected PUT ${path}`);
      },
    },
    route: { mode: 'customer', view: 'register', tab: 'register' },
    navigate: () => {},
    closeWindow: () => {},
    liff: { isInClient: () => false },
  });

  collectNodes(flexToManageRoot).find((n) => n.dataset?.band === 'holiday_morning')._listeners.get('click')({});
  collectNodes(flexToManageRoot).find((n) => n.tagName === 'FORM')._listeners.get('submit')({ preventDefault() {} });
  await new Promise((r) => setTimeout(r, 10));
  collectNodes(flexToManageRoot)
    .find((n) => n.tagName === 'BUTTON' && n.textContent === '登録済みのキャンセル待ちを確認')
    ._listeners.get('click')({});
  await new Promise((r) => setTimeout(r, 10));

  const f2mManageNodes = collectNodes(flexToManageRoot);
  assert.ok(f2mManageNodes.some((n) => n.dataset?.flexWaitlistCard === 'true'));
  assert.ok(f2mManageNodes.some((n) => n.dataset?.openSlotId === 'slot-90m-fresh'));
  const f2mApplyLink = f2mManageNodes.find((n) => n.tagName === 'A' && n.textContent === 'この枠に応募する');
  assert.ok(f2mApplyLink);
  assert.equal(f2mApplyLink.getAttribute('href'), '?view=apply&slotId=slot-90m-fresh');

  // 7) PUT /profile (30m -> 90m) completes FIRST, then concurrent bands-only PUT resolves with stale 30m openSlots AND /me refresh fails -> 30m slot must NOT remain displayed
  let resolveSlowBandsPut2 = null;
  let resolveFastProfilePut2 = null;
  let failMeAfterStalePut = false;
  let menuAfterChange2 = 'cut30';
  const staleSlotRoot = createFakeNode('div');
  await mountCustomerView({
    root: staleSlotRoot,
    search: '?tab=register&mode=flex',
    api: {
      async get(path) {
        if (path === '/config') {
          return {
            tenantId: 'demo-salon',
            hasMenus: true,
            menus: [
              { id: 'cut30', name: '前髪カット', durationMinutes: 30 },
              { id: 'perm90', name: 'パーマ', durationMinutes: 90 },
            ],
          };
        }
        if (path === '/me') {
          if (failMeAfterStalePut) throw new Error('Soft /me refresh failed');
          return {
            userId: 'U_STALE30_1',
            isStaff: false,
            profile: {
              customerName: '山田花子',
              visitType: 'returning',
              menuId: menuAfterChange2,
              menuName: menuAfterChange2 === 'perm90' ? 'パーマ' : '前髪カット',
            },
            waitlists: [],
            flexWaitlist: { ...activeFlex, updatedAt: '2026-12-17T01:00:00.000Z' },
            flexOpenSlots: menuAfterChange2 === 'perm90' ? [slot90m] : [slot30m],
          };
        }
        throw new Error(`Unexpected GET ${path}`);
      },
      put(path, body) {
        if (path === '/flex-waitlist') {
          return new Promise((resolve) => {
            resolveSlowBandsPut2 = () => resolve({
              flexWaitlist: { ...activeFlex, updatedAt: '2026-12-17T01:01:00.000Z' },
              profile: { customerName: '山田花子', visitType: 'returning', menuId: 'cut30', menuName: '前髪カット' },
              openSlots: [slot30m],
            });
          });
        }
        if (path === '/profile') {
          return new Promise((resolve) => {
            resolveFastProfilePut2 = () => {
              menuAfterChange2 = body.menuId;
              resolve({
                profile: { ...body, menuName: 'パーマ' },
              });
            };
          });
        }
        throw new Error(`Unexpected PUT ${path}`);
      },
    },
    route: { mode: 'customer', view: 'register', tab: 'register' },
    navigate: () => {},
    closeWindow: () => {},
    liff: { isInClient: () => false },
  });

  // Issue bands-only PUT while profile is still cut30
  collectNodes(staleSlotRoot).find((n) => n.tagName === 'FORM')._listeners.get('submit')({ preventDefault() {} });
  assert.ok(resolveSlowBandsPut2);

  // Switch to manage tab, edit profile to perm90, and let PUT /profile finish FIRST
  collectNodes(staleSlotRoot)
    .find((n) => n.tagName === 'BUTTON' && n.classList.contains('tab-btn') && n.getAttribute('aria-selected') === 'false')
    ._listeners.get('click')({});
  await new Promise((r) => setTimeout(r, 10));
  collectNodes(staleSlotRoot).find((n) => n.tagName === 'BUTTON' && n.textContent === '変更')._listeners.get('click')({});
  collectNodes(staleSlotRoot).find((n) => n.dataset?.menuId === 'perm90')._listeners.get('click')({});
  collectNodes(staleSlotRoot).find((n) => n.tagName === 'FORM')._listeners.get('submit')({ preventDefault() {} });
  assert.ok(resolveFastProfilePut2);

  // Now fail subsequent /me refreshes, resolve PUT /profile (90m), THEN resolve old bands-only PUT (with 30m openSlots)
  failMeAfterStalePut = true;
  resolveFastProfilePut2();
  await new Promise((r) => setTimeout(r, 10));
  resolveSlowBandsPut2();
  await new Promise((r) => setTimeout(r, 20));

  const afterStaleBandsNodes = collectNodes(staleSlotRoot);
  assert.equal(
    afterStaleBandsNodes.some((n) => n.dataset?.openSlotId === 'slot-30m-stale'),
    false,
    '30-minute openSlot from old-profile bands PUT must never be displayed after profile changed to 90-minute menu even when /me fails',
  );

  // 8) Existing flex update sends requireExisting + expectedVersion + expectedUpdatedAt, and 409 conflict handler ITSELF triggers GET /me immediately (without switching tabs)
  const conditionalPutBodies = [];
  let conflictDeletedOnServer = false;
  let conflictMeCalls = 0;
  const conflictRoot = createFakeNode('div');
  await mountCustomerView({
    root: conflictRoot,
    search: '?tab=register&mode=flex',
    api: {
      async get(path) {
        if (path === '/config') {
          return { tenantId: 'demo-salon', hasMenus: true, menus: [{ id: 'cut', name: 'カット', durationMinutes: 60 }] };
        }
        if (path === '/me') {
          conflictMeCalls += 1;
          return {
            userId: 'U_CONF_1',
            isStaff: false,
            profile: { customerName: '山田花子', visitType: 'returning', menuId: 'cut', menuName: 'カット' },
            waitlists: [],
            flexWaitlist: conflictDeletedOnServer
              ? null
              : {
                  ...activeFlex,
                  version: 2,
                  revisionToken: 'rev-tok-2',
                  updatedAt: '2026-12-17T01:00:00.000Z',
                },
            flexOpenSlots: [],
          };
        }
        throw new Error(`Unexpected GET ${path}`);
      },
      async put(path, body) {
        if (path === '/flex-waitlist') {
          conditionalPutBodies.push(body);
          conflictDeletedOnServer = true;
          const err = new Error('ゆる登録の状態が更新または解除されています。');
          err.status = 409;
          err.code = 'flex_waitlist_conflict';
          throw err;
        }
        throw new Error(`Unexpected PUT ${path}`);
      },
    },
    route: { mode: 'customer', view: 'register', tab: 'register' },
    navigate: () => {},
    closeWindow: () => {},
    liff: { isInClient: () => false },
  });

  assert.equal(conflictMeCalls, 1);
  collectNodes(conflictRoot).find((n) => n.tagName === 'FORM')._listeners.get('submit')({ preventDefault() {} });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(conditionalPutBodies.length, 1);
  assert.deepEqual(conditionalPutBodies[0], {
    bands: ['holiday_morning'],
    requireExisting: true,
    expectedVersion: 2,
    expectedRevisionToken: 'rev-tok-2',
    expectedUpdatedAt: '2026-12-17T01:00:00.000Z',
  });
  assert.equal(
    conflictMeCalls,
    2,
    '409 conflict handler itself must trigger immediate GET /me re-fetch without waiting for tab navigation',
  );
  // 409 conflict error banner MUST remain visible even AFTER the /me re-fetch completes!
  assert.ok(
    collectNodes(conflictRoot).some(
      (n) => n.classList?.contains('banner-error') && String(n.textContent).includes('ゆる登録の状態が更新または解除されています'),
    ),
    '409 conflict error banner must remain visible after /me re-fetch completes',
  );
  // Switching to manage tab confirms deleted flex card is gone
  collectNodes(conflictRoot)
    .find((n) => n.tagName === 'BUTTON' && n.classList.contains('tab-btn') && n.getAttribute('aria-selected') === 'false')
    ._listeners.get('click')({});
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(
    collectNodes(conflictRoot).some((n) => n.dataset?.flexWaitlistCard === 'true'),
    false,
    'Deleted flex waitlist must not reappear after 409 conflict',
  );

  // 9) Profile repair form with existing flexWaitlist sends requireExisting + expectedVersion + expectedUpdatedAt and handles 409 with immediate /me refresh
  const repairPutBodies = [];
  let repairMeCalls = 0;
  let repairDeletedOnServer = false;
  const repairRoot = createFakeNode('div');
  await mountCustomerView({
    root: repairRoot,
    search: '?tab=register&mode=flex',
    api: {
      async get(path) {
        if (path === '/config') {
          return {
            tenantId: 'demo-salon',
            hasMenus: true,
            menus: [{ id: 'cut-new', name: '新カット', durationMinutes: 60 }],
          };
        }
        if (path === '/me') {
          repairMeCalls += 1;
          return {
            userId: 'U_REPAIR_1',
            isStaff: false,
            // Profile has old menuId not in activeMenus -> triggers needsProfileRepair!
            profile: {
              customerName: '山田花子',
              visitType: 'returning',
              menuId: 'old-removed-menu',
              menuName: '旧メニュー',
              revisionToken: 'prof-rev-4',
              updatedAt: '2026-12-17T01:25:00.000Z',
            },
            waitlists: [],
            flexWaitlist: repairDeletedOnServer
              ? null
              : {
                  ...activeFlex,
                  version: 4,
                  revisionToken: 'rev-tok-4',
                  updatedAt: '2026-12-17T01:30:00.000Z',
                },
            flexOpenSlots: [],
          };
        }
        throw new Error(`Unexpected GET ${path}`);
      },
      async put(path, body) {
        if (path === '/flex-waitlist') {
          repairPutBodies.push(body);
          repairDeletedOnServer = true;
          const err = new Error('ゆる登録の状態が更新または解除されています。');
          err.status = 409;
          err.code = 'flex_waitlist_conflict';
          throw err;
        }
        throw new Error(`Unexpected PUT ${path}`);
      },
    },
    route: { mode: 'customer', view: 'register', tab: 'register' },
    navigate: () => {},
    closeWindow: () => {},
    liff: { isInClient: () => false },
  });

  assert.equal(repairMeCalls, 1);
  collectNodes(repairRoot).find((n) => n.tagName === 'FORM')._listeners.get('submit')({ preventDefault() {} });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(repairPutBodies.length, 1);
  assert.deepEqual(repairPutBodies[0], {
    bands: ['holiday_morning'],
    profile: { customerName: '山田花子', visitType: 'returning', menuId: 'cut-new' },
    expectedProfileRevisionToken: 'prof-rev-4',
    expectedProfileUpdatedAt: '2026-12-17T01:25:00.000Z',
    requireExisting: true,
    expectedVersion: 4,
    expectedRevisionToken: 'rev-tok-4',
    expectedUpdatedAt: '2026-12-17T01:30:00.000Z',
  });
  assert.equal(
    repairMeCalls,
    2,
    'Profile repair form 409 handler must immediately trigger GET /me re-fetch',
  );
  // 409 error banner and user's repair form inputs must both remain intact after /me re-fetch completes
  assert.ok(
    collectNodes(repairRoot).some(
      (n) => n.classList?.contains('banner-error') && String(n.textContent).includes('ゆる登録の状態が更新または解除されています'),
    ),
    'Repair form 409 error banner must remain visible after /me re-fetch completes',
  );

  // 10) Admin shortens menu duration from 90m -> 30m after /config loaded: client must NOT hide server-returned 30m openSlots
  const shortenedMenuRoot = createFakeNode('div');
  await mountCustomerView({
    root: shortenedMenuRoot,
    search: '?tab=register&mode=flex',
    api: {
      async get(path) {
        if (path === '/config') {
          // Stale /config fetched before admin shortened perm90 from 90m to 30m
          return {
            tenantId: 'demo-salon',
            hasMenus: true,
            menus: [{ id: 'perm90', name: 'パーマ', durationMinutes: 90 }],
          };
        }
        if (path === '/me') {
          return {
            userId: 'U_SHORT_1',
            isStaff: false,
            profile: { customerName: '山田花子', visitType: 'returning', menuId: 'perm90', menuName: 'パーマ' },
            waitlists: [],
            flexWaitlist: { ...activeFlex, version: 1, updatedAt: '2026-12-17T01:00:00.000Z' },
            // Server already sees updated 30m menu duration and returns a valid 30m slot
            flexOpenSlots: [slot30m],
          };
        }
        throw new Error(`Unexpected GET ${path}`);
      },
      async put(path) {
        if (path === '/flex-waitlist') {
          return {
            flexWaitlist: { ...activeFlex, version: 2, updatedAt: '2026-12-17T01:05:00.000Z' },
            openSlots: [slot30m],
          };
        }
        throw new Error(`Unexpected PUT ${path}`);
      },
    },
    route: { mode: 'customer', view: 'register', tab: 'register' },
    navigate: () => {},
    closeWindow: () => {},
    liff: { isInClient: () => false },
  });

  // Save flex waitlist -> 30m slot returned by server must be rendered (not hidden by stale 90m /config)
  collectNodes(shortenedMenuRoot).find((n) => n.tagName === 'FORM')._listeners.get('submit')({ preventDefault() {} });
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(
    collectNodes(shortenedMenuRoot).some((n) => n.dataset?.openSlotId === 'slot-30m-stale'),
    'Server-returned 30m slot after admin shortened 90m menu must be displayed on register completion',
  );
  // Manage tab also displays server-returned 30m slot
  collectNodes(shortenedMenuRoot)
    .find((n) => n.tagName === 'BUTTON' && n.classList.contains('tab-btn') && n.getAttribute('aria-selected') === 'false')
    ._listeners.get('click')({});
  await new Promise((r) => setTimeout(r, 10));
  assert.ok(
    collectNodes(shortenedMenuRoot).some((n) => n.dataset?.openSlotId === 'slot-30m-stale'),
    'Server-returned 30m slot after admin shortened 90m menu must be displayed on manage tab',
  );

  // 11) Profile-bundled PUT /flex-waitlist arriving AFTER newer PUT /profile (90m) + failed /me must NOT leave stale 30m openSlots on manage tab
  let resolveBundledPut = null;
  let resolveNewerProfilePut = null;
  let failMeAfterBundled = false;
  let bundledMenuId = 'cut30';
  const bundledRaceRoot = createFakeNode('div');
  await mountCustomerView({
    root: bundledRaceRoot,
    search: '?tab=register&mode=flex',
    api: {
      async get(path) {
        if (path === '/config') {
          return {
            tenantId: 'demo-salon',
            hasMenus: true,
            menus: [
              { id: 'cut30', name: '前髪カット', durationMinutes: 30 },
              { id: 'perm90', name: 'パーマ', durationMinutes: 90 },
            ],
          };
        }
        if (path === '/me') {
          if (failMeAfterBundled) throw new Error('Soft /me failed');
          return {
            userId: 'U_BUNDLED_1',
            isStaff: false,
            // Invalid old menu triggers profile repair form (profile-bundled PUT /flex-waitlist)
            profile: { customerName: '山田花子', visitType: 'returning', menuId: 'removed-menu', menuName: '旧メニュー' },
            waitlists: [],
            flexWaitlist: { ...activeFlex, version: 1, revisionToken: 'rev-b-1', updatedAt: '2026-12-17T01:00:00.000Z' },
            flexOpenSlots: [],
          };
        }
        throw new Error(`Unexpected GET ${path}`);
      },
      put(path, body) {
        if (path === '/flex-waitlist') {
          return new Promise((resolve) => {
            resolveBundledPut = () => resolve({
              flexWaitlist: { ...activeFlex, version: 2, revisionToken: 'rev-b-2', updatedAt: '2026-12-17T01:01:00.000Z' },
              profile: { ...body.profile, menuName: '前髪カット' },
              openSlots: [slot30m],
            });
          });
        }
        if (path === '/profile') {
          return new Promise((resolve) => {
            resolveNewerProfilePut = () => {
              bundledMenuId = body.menuId;
              resolve({
                profile: { ...body, menuName: 'パーマ' },
              });
            };
          });
        }
        throw new Error(`Unexpected PUT ${path}`);
      },
    },
    route: { mode: 'customer', view: 'register', tab: 'register' },
    navigate: () => {},
    closeWindow: () => {},
    liff: { isInClient: () => false },
  });

  // Start profile-bundled PUT /flex-waitlist with cut30
  collectNodes(bundledRaceRoot).find((n) => n.dataset?.menuId === 'cut30')._listeners.get('click')({});
  collectNodes(bundledRaceRoot).find((n) => n.tagName === 'FORM')._listeners.get('submit')({ preventDefault() {} });
  assert.ok(resolveBundledPut);

  // Switch to manage tab and save a newer PUT /profile with perm90 (90m)
  collectNodes(bundledRaceRoot)
    .find((n) => n.tagName === 'BUTTON' && n.classList.contains('tab-btn') && n.getAttribute('aria-selected') === 'false')
    ._listeners.get('click')({});
  await new Promise((r) => setTimeout(r, 10));
  collectNodes(bundledRaceRoot).find((n) => n.tagName === 'BUTTON' && n.textContent === '変更')._listeners.get('click')({});
  collectNodes(bundledRaceRoot).find((n) => n.dataset?.menuId === 'perm90')._listeners.get('click')({});
  collectNodes(bundledRaceRoot).find((n) => n.tagName === 'FORM')._listeners.get('submit')({ preventDefault() {} });
  assert.ok(resolveNewerProfilePut);

  // Fail subsequent /me, resolve newer PUT /profile (perm90) FIRST, then resolve older profile-bundled PUT (cut30 + slot30m)
  failMeAfterBundled = true;
  resolveNewerProfilePut();
  await new Promise((r) => setTimeout(r, 10));
  resolveBundledPut();
  await new Promise((r) => setTimeout(r, 20));

  const afterBundledRaceNodes = collectNodes(bundledRaceRoot);
  assert.equal(bundledMenuId, 'perm90');
  assert.ok(
    afterBundledRaceNodes.some((n) => n.textContent === 'パーマ'),
    'Newer 90m profile must not be overwritten by older profile-bundled PUT /flex-waitlist',
  );
  assert.equal(
    afterBundledRaceNodes.some((n) => n.dataset?.openSlotId === 'slot-30m-stale'),
    false,
    'Older profile-bundled PUT 30m openSlot must not remain on manage tab after newer 90m profile save even when /me fails',
  );

  // 12) Retained bands-only edit form after 409 (deleted on server): re-submitting MUST keep frozen CAS (NOT resurrect deleted flex!)
  const resubmitConfig = {
    tenantId: 'demo-salon',
    hasMenus: true,
    menus: [
      { id: 'cut30', name: '前髪カット', durationMinutes: 30 },
      { id: 'perm90', name: 'パーマ', durationMinutes: 90 },
    ],
  };
  const resubmitDelBodies = [];
  let serverFlexAfterDel = {
    ...activeFlex,
    bands: ['holiday_morning'],
    version: 2,
    revisionToken: 'rev-frozen-del-1',
    updatedAt: '2026-12-17T01:00:00.000Z',
  };
  const resubmitDelRoot = createFakeNode('div');
  await mountCustomerView({
    root: resubmitDelRoot,
    search: '?tab=register&mode=flex',
    api: {
      async get(path) {
        if (path === '/config') return resubmitConfig;
        if (path === '/me') {
          return {
            userId: 'U_RESUBMIT_DEL',
            isStaff: false,
            profile: { customerName: '山田花子', visitType: 'returning', menuId: 'cut30', menuName: 'カット' },
            waitlists: [],
            flexWaitlist: serverFlexAfterDel,
            flexOpenSlots: [],
          };
        }
        throw new Error(`Unexpected GET ${path}`);
      },
      async put(path, body) {
        if (path === '/flex-waitlist') {
          resubmitDelBodies.push(body);
          if (body.requireExisting) {
            // Simulate deleted on server -> reject every conditional PUT with 409
            serverFlexAfterDel = null;
            const err = new Error('別の操作で内容が更新または解除されました。最新状態を確認してからやり直してください。');
            err.status = 409;
            err.code = 'flex_waitlist_conflict';
            throw err;
          }
          serverFlexAfterDel = {
            ...activeFlex,
            bands: body.bands,
            version: 1,
            revisionToken: 'rev-fresh-create-1',
            updatedAt: '2026-12-17T01:10:00.000Z',
          };
          return { flexWaitlist: serverFlexAfterDel, openSlots: [] };
        }
        throw new Error(`Unexpected PUT ${path}`);
      },
    },
    route: { mode: 'customer', view: 'register', tab: 'register' },
    navigate: () => {},
    closeWindow: () => {},
    liff: { isInClient: () => false },
  });

  // 1st submit -> 409 + soft /me updates state.flexWaitlist to null
  collectNodes(resubmitDelRoot).find((n) => n.tagName === 'FORM')._listeners.get('submit')({ preventDefault() {} });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(resubmitDelBodies.length, 1);
  assert.equal(resubmitDelBodies[0].requireExisting, true);
  assert.equal(resubmitDelBodies[0].expectedRevisionToken, 'rev-frozen-del-1');
  assert.equal(serverFlexAfterDel, null);

  // 2nd submit on the retained form WITHOUT clicking reload -> MUST keep frozen CAS tokens (NOT drop requireExisting and resurrect!)
  collectNodes(resubmitDelRoot).find((n) => n.tagName === 'FORM')._listeners.get('submit')({ preventDefault() {} });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(resubmitDelBodies.length, 2);
  assert.deepEqual(
    resubmitDelBodies[1],
    resubmitDelBodies[0],
    'Re-submitting a retained form after 409 must keep the frozen CAS snapshot and never drop requireExisting',
  );
  assert.equal(serverFlexAfterDel, null, 'Deleted flex waitlist must NOT be resurrected by re-submitting retained form');

  // Clicking "最新の状態でやり直す" refreshes the form session with latest state (null) so user can intentionally create anew
  const reloadDelBtn = collectNodes(resubmitDelRoot).find((n) => n.dataset?.flexReload === 'true');
  assert.ok(reloadDelBtn, '409 conflict must render a reload button to start fresh');
  reloadDelBtn._listeners.get('click')({});
  await new Promise((r) => setTimeout(r, 10));
  collectNodes(resubmitDelRoot).find((n) => n.dataset?.band === 'weekday_morning')._listeners.get('click')({});
  collectNodes(resubmitDelRoot).find((n) => n.tagName === 'FORM')._listeners.get('submit')({ preventDefault() {} });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(resubmitDelBodies.length, 3);
  assert.equal(resubmitDelBodies[2].requireAbsent, true);
  assert.equal(resubmitDelBodies[2].requireExisting, undefined);
  assert.deepEqual(resubmitDelBodies[2].bands, ['weekday_morning']);
  assert.equal(serverFlexAfterDel?.revisionToken, 'rev-fresh-create-1');

  // 13) Retained bands-only edit form after 409 (re-registered on another screen): re-submitting MUST keep old token (NOT overwrite other screen's registration!)
  const resubmitOtherBodies = [];
  let serverFlexOther = {
    ...activeFlex,
    bands: ['holiday_morning'],
    version: 1,
    revisionToken: 'rev-orig-1',
    updatedAt: '2026-12-17T02:00:00.000Z',
  };
  const resubmitOtherRoot = createFakeNode('div');
  await mountCustomerView({
    root: resubmitOtherRoot,
    search: '?tab=register&mode=flex',
    api: {
      async get(path) {
        if (path === '/config') return resubmitConfig;
        if (path === '/me') {
          return {
            userId: 'U_RESUBMIT_OTHER',
            isStaff: false,
            profile: { customerName: '山田花子', visitType: 'returning', menuId: 'cut30', menuName: 'カット' },
            waitlists: [],
            flexWaitlist: serverFlexOther,
            flexOpenSlots: [],
          };
        }
        throw new Error(`Unexpected GET ${path}`);
      },
      async put(path, body) {
        if (path === '/flex-waitlist') {
          resubmitOtherBodies.push(body);
          if (body.expectedRevisionToken !== serverFlexOther.revisionToken) {
            // Another screen already replaced with rev-other-2
            serverFlexOther = {
              ...activeFlex,
              bands: ['weekday_evening'],
              version: 1,
              revisionToken: 'rev-other-2',
              updatedAt: '2026-12-17T02:00:00.000Z',
            };
            const err = new Error('別の操作で内容が更新または解除されました。最新状態を確認してからやり直してください。');
            err.status = 409;
            err.code = 'flex_waitlist_conflict';
            throw err;
          }
          // First submit simulates concurrent replacement happening right before server check
          if (resubmitOtherBodies.length === 1) {
            serverFlexOther = {
              ...activeFlex,
              bands: ['weekday_evening'],
              version: 1,
              revisionToken: 'rev-other-2',
              updatedAt: '2026-12-17T02:00:00.000Z',
            };
            const err = new Error('別の操作で内容が更新または解除されました。最新状態を確認してからやり直してください。');
            err.status = 409;
            err.code = 'flex_waitlist_conflict';
            throw err;
          }
          serverFlexOther = {
            ...serverFlexOther,
            bands: body.bands,
            version: 2,
            revisionToken: 'rev-other-3',
          };
          return { flexWaitlist: serverFlexOther, openSlots: [] };
        }
        throw new Error(`Unexpected PUT ${path}`);
      },
    },
    route: { mode: 'customer', view: 'register', tab: 'register' },
    navigate: () => {},
    closeWindow: () => {},
    liff: { isInClient: () => false },
  });

  // 1st submit -> 409 + soft /me updates state.flexWaitlist to rev-other-2 (weekday_evening)
  collectNodes(resubmitOtherRoot).find((n) => n.tagName === 'FORM')._listeners.get('submit')({ preventDefault() {} });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(resubmitOtherBodies.length, 1);
  assert.equal(resubmitOtherBodies[0].expectedRevisionToken, 'rev-orig-1');

  // 2nd submit on retained form -> MUST still send 'rev-orig-1' (NOT swapped to 'rev-other-2'!)
  collectNodes(resubmitOtherRoot).find((n) => n.tagName === 'FORM')._listeners.get('submit')({ preventDefault() {} });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(resubmitOtherBodies.length, 2);
  assert.equal(
    resubmitOtherBodies[1].expectedRevisionToken,
    'rev-orig-1',
    'Re-submitting retained form after 409 must NEVER silently swap expectedRevisionToken to another screen token',
  );
  assert.deepEqual(serverFlexOther.bands, ['weekday_evening']);
  assert.equal(serverFlexOther.revisionToken, 'rev-other-2');

  // Clicking reload picks up 'rev-other-2' explicitly and allows saving cleanly
  collectNodes(resubmitOtherRoot).find((n) => n.dataset?.flexReload === 'true')._listeners.get('click')({});
  await new Promise((r) => setTimeout(r, 10));
  collectNodes(resubmitOtherRoot).find((n) => n.tagName === 'FORM')._listeners.get('submit')({ preventDefault() {} });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(resubmitOtherBodies.length, 3);
  assert.equal(resubmitOtherBodies[2].expectedRevisionToken, 'rev-other-2');
  assert.equal(serverFlexOther.revisionToken, 'rev-other-3');

  // 14) Retained profile-bundled form after 409 profile_conflict: keeps frozen expectedProfileRevisionToken & expectedRevisionToken on re-submit
  const resubmitProfBodies = [];
  let serverProfState = {
    customerName: '山田花子',
    visitType: 'returning',
    menuId: 'old-removed-menu',
    menuName: '旧メニュー',
    revisionToken: 'prof-frozen-1',
    updatedAt: '2026-12-17T03:00:00.000Z',
  };
  const resubmitProfRoot = createFakeNode('div');
  await mountCustomerView({
    root: resubmitProfRoot,
    search: '?tab=register&mode=flex',
    api: {
      async get(path) {
        if (path === '/config') return resubmitConfig;
        if (path === '/me') {
          return {
            userId: 'U_RESUBMIT_PROF',
            isStaff: false,
            profile: serverProfState,
            waitlists: [],
            flexWaitlist: {
              ...activeFlex,
              version: 2,
              revisionToken: 'flex-frozen-2',
              updatedAt: '2026-12-17T03:00:00.000Z',
            },
            flexOpenSlots: [],
          };
        }
        throw new Error(`Unexpected GET ${path}`);
      },
      async put(path, body) {
        if (path === '/flex-waitlist') {
          resubmitProfBodies.push(body);
          // Simulate newer PUT /profile having saved perm90 with prof-newer-2
          serverProfState = {
            customerName: '最新プロフィール',
            visitType: 'returning',
            menuId: 'perm90',
            menuName: 'パーマ',
            revisionToken: 'prof-newer-2',
            updatedAt: '2026-12-17T03:01:00.000Z',
          };
          const err = new Error('プロフィールが別の操作で更新されています。最新状態を確認してからもう一度お試しください。');
          err.status = 409;
          err.code = 'profile_conflict';
          throw err;
        }
        throw new Error(`Unexpected PUT ${path}`);
      },
    },
    route: { mode: 'customer', view: 'register', tab: 'register' },
    navigate: () => {},
    closeWindow: () => {},
    liff: { isInClient: () => false },
  });

  collectNodes(resubmitProfRoot).find((n) => n.dataset?.menuId === 'cut30')._listeners.get('click')({});
  collectNodes(resubmitProfRoot).find((n) => n.tagName === 'FORM')._listeners.get('submit')({ preventDefault() {} });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(resubmitProfBodies.length, 1);
  assert.equal(resubmitProfBodies[0].expectedProfileRevisionToken, 'prof-frozen-1');
  assert.equal(resubmitProfBodies[0].expectedRevisionToken, 'flex-frozen-2');
  assert.ok(
    collectNodes(resubmitProfRoot).some(
      (n) => n.classList?.contains('banner-error') && String(n.textContent).includes('プロフィールが別の操作で更新されています'),
    ),
    'profile_conflict error banner must remain visible after soft /me refresh',
  );

  // Re-submitting retained repair form WITHOUT clicking reload must keep prof-frozen-1 (never swap to prof-newer-2)
  collectNodes(resubmitProfRoot).find((n) => n.tagName === 'FORM')._listeners.get('submit')({ preventDefault() {} });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(resubmitProfBodies.length, 2);
  assert.equal(resubmitProfBodies[1].expectedProfileRevisionToken, 'prof-frozen-1');
  assert.equal(resubmitProfBodies[1].expectedRevisionToken, 'flex-frozen-2');

  // 15) New registration form (flexWaitlist: null) sends requireAbsent: true; if another client registered first -> 409, retained form keeps requireAbsent: true on re-submit
  const newFormBodies = [];
  let serverFlexNewRace = null;
  const newFormRoot = createFakeNode('div');
  await mountCustomerView({
    root: newFormRoot,
    search: '?tab=register&mode=flex',
    api: {
      async get(path) {
        if (path === '/config') return resubmitConfig;
        if (path === '/me') {
          return {
            userId: 'U_NEW_ABSENT_RACE',
            isStaff: false,
            profile: { customerName: '山田花子', visitType: 'returning', menuId: 'cut30', menuName: 'カット' },
            waitlists: [],
            flexWaitlist: serverFlexNewRace,
            flexOpenSlots: [],
          };
        }
        throw new Error(`Unexpected GET ${path}`);
      },
      async put(path, body) {
        if (path === '/flex-waitlist') {
          newFormBodies.push(body);
          if (body.requireAbsent) {
            // Simulate another client already having created a registration before this form submitted
            serverFlexNewRace = {
              ...activeFlex,
              bands: ['weekday_evening'],
              version: 1,
              revisionToken: 'rev-other-client-1',
              updatedAt: '2026-12-17T04:00:00.000Z',
            };
            const err = new Error('別の操作で内容が更新または解除されました。最新状態を確認してからやり直してください。');
            err.status = 409;
            err.code = 'flex_waitlist_conflict';
            throw err;
          }
          serverFlexNewRace = {
            ...serverFlexNewRace,
            bands: body.bands,
            version: 2,
            revisionToken: 'rev-other-client-2',
          };
          return { flexWaitlist: serverFlexNewRace, openSlots: [] };
        }
        throw new Error(`Unexpected PUT ${path}`);
      },
    },
    route: { mode: 'customer', view: 'register', tab: 'register' },
    navigate: () => {},
    closeWindow: () => {},
    liff: { isInClient: () => false },
  });

  // Select holiday_morning and submit new form -> sends requireAbsent: true -> 409 + soft /me loads other client's rev-other-client-1
  collectNodes(newFormRoot).find((n) => n.dataset?.band === 'holiday_morning')._listeners.get('click')({});
  collectNodes(newFormRoot).find((n) => n.tagName === 'FORM')._listeners.get('submit')({ preventDefault() {} });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(newFormBodies.length, 1);
  assert.deepEqual(newFormBodies[0], {
    bands: ['holiday_morning'],
    requireAbsent: true,
  });
  assert.ok(
    collectNodes(newFormRoot).some((n) => n.classList?.contains('banner-error')),
    '409 conflict banner must remain visible on new-registration form after soft /me refresh',
  );

  // Re-submitting retained new form WITHOUT clicking reload MUST keep requireAbsent: true (never adopt rev-other-client-1!)
  collectNodes(newFormRoot).find((n) => n.tagName === 'FORM')._listeners.get('submit')({ preventDefault() {} });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(newFormBodies.length, 2);
  assert.deepEqual(
    newFormBodies[1],
    { bands: ['holiday_morning'], requireAbsent: true },
    'Re-submitting retained new-registration form after 409 must keep requireAbsent: true and never overwrite other client registration',
  );
  assert.deepEqual(serverFlexNewRace.bands, ['weekday_evening']);
  assert.equal(serverFlexNewRace.revisionToken, 'rev-other-client-1');

  // Clicking "最新の状態でやり直す" reloads with the other client's registration and explicit requireExisting + expectedRevisionToken
  collectNodes(newFormRoot).find((n) => n.dataset?.flexReload === 'true')._listeners.get('click')({});
  await new Promise((r) => setTimeout(r, 10));
  collectNodes(newFormRoot).find((n) => n.tagName === 'FORM')._listeners.get('submit')({ preventDefault() {} });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(newFormBodies.length, 3);
  assert.equal(newFormBodies[2].requireAbsent, undefined);
  assert.equal(newFormBodies[2].requireExisting, true);
  assert.equal(newFormBodies[2].expectedRevisionToken, 'rev-other-client-1');
  assert.equal(serverFlexNewRace.revisionToken, 'rev-other-client-2');
});

test('Admin slot registration form renders recipient preview, zero-recipient guidance, stale-response guard, error resilience, and ignoreDurationFilter reset', async (t) => {
  function createFakeNode(tag) {
    const attrs = new Map();
    const listeners = new Map();
    const dataset = {};
    const classSet = new Set();
    return {
      tagName: tag.toUpperCase(),
      children: [],
      textContent: '',
      value: '',
      checked: false,
      disabled: false,
      readOnly: false,
      required: false,
      dataset,
      style: {},
      classList: {
        toggle(name, force) {
          if (force) classSet.add(name);
          else classSet.delete(name);
        },
        contains(name) {
          return classSet.has(name);
        },
      },
      get className() {
        return [...classSet].join(' ');
      },
      set className(val) {
        classSet.clear();
        for (const token of String(val || '').split(/\s+/).filter(Boolean)) {
          classSet.add(token);
        }
      },
      get firstChild() {
        return this.children[0] ?? null;
      },
      appendChild(child) {
        this.children.push(child);
        return child;
      },
      removeChild(child) {
        const idx = this.children.indexOf(child);
        if (idx >= 0) this.children.splice(idx, 1);
        return child;
      },
      setAttribute(name, val) {
        attrs.set(name, String(val));
        if (name.startsWith('data-')) {
          const camel = name
            .slice(5)
            .replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
          dataset[camel] = String(val);
        }
      },
      getAttribute(name) {
        return attrs.get(name) ?? null;
      },
      removeAttribute(name) {
        attrs.delete(name);
      },
      addEventListener(event, fn) {
        listeners.set(event, fn);
      },
      _attrs: attrs,
      _listeners: listeners,
    };
  }

  function collectNodes(rootNode) {
    const out = [];
    const visit = (n) => {
      if (!n) return;
      out.push(n);
      for (const child of n.children || []) visit(child);
    };
    visit(rootNode);
    return out;
  }

  function textOf(rootNode) {
    return collectNodes(rootNode).map((n) => n.textContent || '').join('\n');
  }

  const prevDocument = globalThis.document;
  globalThis.document = {
    createElement: (tag) => createFakeNode(tag),
    createTextNode: (text) => ({ tagName: '#TEXT', textContent: String(text), children: [] }),
  };
  t.after(() => {
    globalThis.document = prevDocument;
  });

  const previewRequests = [];
  const postBodies = [];
  let previewHandler = async (params) => {
    const dur = Number(params.get('durationMinutes'));
    const ignore = params.get('ignoreDurationFilter') === 'true';
    if (dur === 30 && !ignore) {
      return {
        dateWaitlistCount: 0,
        flexWaitlistCount: 0,
        totalEligibleCount: 0,
        totalAllWaitlistCount: 4,
        ignoreDurationFilter: false,
      };
    }
    if (ignore) {
      return {
        dateWaitlistCount: 2,
        flexWaitlistCount: 2,
        totalEligibleCount: 4,
        totalAllWaitlistCount: 4,
        ignoreDurationFilter: true,
      };
    }
    return {
      dateWaitlistCount: 2,
      flexWaitlistCount: 1,
      totalEligibleCount: 3,
      totalAllWaitlistCount: 4,
      ignoreDurationFilter: false,
    };
  };

  const api = {
    async get(path) {
      if (path === '/me') return { userId: 'U_STAFF_1', isStaff: true };
      if (path.startsWith('/admin/slots/preview?')) {
        const params = new URLSearchParams(path.split('?')[1]);
        previewRequests.push(Object.fromEntries(params.entries()));
        return previewHandler(params);
      }
      if (path.startsWith('/admin/summary?date=')) {
        const date = decodeURIComponent(path.split('date=')[1]);
        return {
          date,
          targetDate: date,
          waitingCount: 0,
          openCount: 1,
          reservedCount: 0,
          blockedCount: 0,
          closedCount: 0,
          reviewingApplicationCount: 0,
          slots: [],
        };
      }
      throw new Error(`Unexpected GET ${path}`);
    },
    async post(path, body) {
      if (path === '/admin/slots') {
        postBodies.push(body);
        return {
          status: 'created',
          slotId: 'slot-test-1',
          startAt: '2026-12-20T05:00:00.000Z',
          durationMinutes: body.durationMinutes,
          ignoreDurationFilter: body.ignoreDurationFilter,
        };
      }
      throw new Error(`Unexpected POST ${path}`);
    },
  };

  const root = createFakeNode('div');
  await mountAdminView({
    root,
    api,
    route: parseRoute('?view=admin'),
    navigate: () => {},
  });
  await new Promise((r) => setTimeout(r, 20));

  // 1) Initial mount renders 1+ eligible preview with date/flex breakdown, checkbox OFF
  assert.equal(previewRequests.length, 1);
  assert.equal(previewRequests[0].durationMinutes, '60');
  assert.equal(previewRequests[0].ignoreDurationFilter, 'false');
  const previewBox = collectNodes(root).find((n) => n.getAttribute?.('id') === 'admin-slot-preview');
  assert.ok(previewBox);
  assert.equal(previewBox.getAttribute('data-preview-state'), 'eligible');
  const initialPreviewText = textOf(previewBox);
  assert.ok(initialPreviewText.includes('合計 3 人'));
  assert.ok(initialPreviewText.includes('日付指定 2 人・ゆる登録 1 人'));
  const ignoreCheckbox = collectNodes(root).find((n) => n.getAttribute?.('id') === 'admin-slot-ignore-duration');
  assert.ok(ignoreCheckbox);
  assert.equal(ignoreCheckbox.checked, false);

  // 2) Switch duration pill to 30m -> debounced preview shows 0-recipient guidance + totalAllWaitlistCount (4人)
  const pill30 = collectNodes(root).find((n) => n.dataset?.minutes === '30');
  assert.ok(pill30);
  pill30._listeners.get('click')();
  await new Promise((r) => setTimeout(r, 310));
  assert.equal(previewRequests.length, 2);
  assert.equal(previewRequests[1].durationMinutes, '30');
  assert.equal(previewBox.getAttribute('data-preview-state'), 'zero');
  const zeroText = textOf(previewBox);
  assert.ok(zeroText.includes('この枠の長さに入るキャンセル待ちは現在 0 人です'));
  assert.ok(zeroText.includes('対象 4 人'));
  assert.ok(zeroText.includes('枠長を広げて'));
  assert.ok(zeroText.includes('後から登録されたキャンセル待ちを待つ'));

  // 3) Toggle ignoreDurationFilter checkbox ON -> immediate preview shows 4人
  ignoreCheckbox.checked = true;
  ignoreCheckbox._listeners.get('change')({ target: ignoreCheckbox });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(previewRequests.length, 3);
  assert.equal(previewRequests[2].ignoreDurationFilter, 'true');
  assert.equal(previewBox.getAttribute('data-preview-state'), 'eligible');
  const ignoreText = textOf(previewBox);
  assert.ok(ignoreText.includes('合計 4 人'));
  assert.ok(ignoreText.includes('日付指定 2 人・ゆる登録 2 人'));

  // 4) Stale preview response guard: slow older request resolving AFTER newer request MUST NOT overwrite UI
  let resolveSlow;
  const slowPromise = new Promise((resolveFn) => { resolveSlow = resolveFn; });
  let callIndex = 0;
  previewHandler = async (params) => {
    callIndex += 1;
    if (callIndex === 1) {
      await slowPromise;
      return {
        dateWaitlistCount: 99,
        flexWaitlistCount: 0,
        totalEligibleCount: 99,
        totalAllWaitlistCount: 99,
        ignoreDurationFilter: false,
      };
    }
    return {
      dateWaitlistCount: 1,
      flexWaitlistCount: 1,
      totalEligibleCount: 2,
      totalAllWaitlistCount: 4,
      ignoreDurationFilter: params.get('ignoreDurationFilter') === 'true',
    };
  };
  // Toggle OFF -> triggers callIndex=1 (slow, hangs on slowPromise)
  ignoreCheckbox.checked = false;
  ignoreCheckbox._listeners.get('change')({ target: ignoreCheckbox });
  await new Promise((r) => setTimeout(r, 10));
  // Toggle ON -> triggers callIndex=2 (fast, resolves immediately with 2人)
  ignoreCheckbox.checked = true;
  ignoreCheckbox._listeners.get('change')({ target: ignoreCheckbox });
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(textOf(previewBox).includes('合計 2 人'));
  // Now resolve stale callIndex=1 (99人) -> MUST be discarded!
  resolveSlow();
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(textOf(previewBox).includes('合計 2 人'));
  assert.equal(textOf(previewBox).includes('99'), false);

  // 5) Preview error does NOT break form submission, AND POST sends ignoreDurationFilter: true
  previewHandler = async () => {
    throw new Error('temporary failure');
  };
  const pill90 = collectNodes(root).find((n) => n.dataset?.minutes === '90');
  pill90._listeners.get('click')();
  await new Promise((r) => setTimeout(r, 310));
  assert.equal(previewBox.getAttribute('data-preview-state'), 'error');
  assert.ok(textOf(previewBox).includes('枠の登録自体はそのまま行えます'));

  // Submit form while preview is in error state -> succeeds with ignoreDurationFilter: true!
  const form = collectNodes(root).find((n) => n.tagName === 'FORM');
  form._listeners.get('submit')({ preventDefault() {} });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(postBodies.length, 1);
  assert.equal(postBodies[0].durationMinutes, 90);
  assert.equal(postBodies[0].ignoreDurationFilter, true);

  // 6) Returning to register tab resets ignoreDurationFilter checkbox back to OFF (false)
  previewHandler = async () => ({
    dateWaitlistCount: 1,
    flexWaitlistCount: 0,
    totalEligibleCount: 1,
    totalAllWaitlistCount: 1,
    ignoreDurationFilter: false,
  });
  const registerTab = collectNodes(root).find((n) => n.getAttribute?.('role') === 'tab' && n.textContent === '枠登録');
  assert.ok(registerTab);
  registerTab._listeners.get('click')();
  await new Promise((r) => setTimeout(r, 30));
  const resetCheckbox = collectNodes(root).find((n) => n.getAttribute?.('id') === 'admin-slot-ignore-duration');
  assert.ok(resetCheckbox);
  assert.equal(resetCheckbox.checked, false);
});
