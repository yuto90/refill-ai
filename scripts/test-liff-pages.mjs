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
} from '../public/liff/common.js';
import { mountCustomerView } from '../public/liff/customer.js';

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

  // #102 Customer API endpoints + #126 openSlots guidance
  for (const snippet of [
    "'/config'",
    "'/me'",
    "'/profile'",
    "'/waitlists'",
    '/waitlists/${encodeURIComponent(',
    '/slots/${encodeURIComponent(slotId)}/apply',
    'openSlots',
    '?view=apply&slotId=',
    'この日に募集中の空き枠があります',
    'この枠に応募する',
  ]) {
    assert.ok(customerSrc.includes(snippet), `customer.js should call ${snippet}`);
  }

  // #103 Staff Admin API endpoints + non-staff ID copy UI
  for (const snippet of [
    "'/me'",
    '/admin/summary?date=',
    "'/admin/slots'",
    '/admin/slots/${encodeURIComponent(slot.id)}/block',
    '/admin/slots/${encodeURIComponent(slot.id)}/cancel',
    '/admin/slots/${encodeURIComponent(slotId)}/applications/${encodeURIComponent(applicationId)}',
    '/approve',
    '/reject',
    "'/admin/menus'",
    '/admin/menus/${encodeURIComponent(menu.id)}',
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
  function createFakeNode(tag) {
    const attrs = new Map();
    const listeners = new Map();
    const dataset = {};
    const classSet = new Set();
    const node = {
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

  // Before registering, no openSlots card is shown
  assert.equal(
    collectNodes(registerRoot).some((n) => n.textContent === 'この日に募集中の空き枠があります'),
    false,
  );

  // Submit registration when openSlots has 1 slot
  const registerForm = collectNodes(registerRoot).find((n) => n.tagName === 'FORM');
  assert.ok(registerForm);
  registerForm._listeners.get('submit')({ preventDefault() {} });
  // Wait for async submit handler microtasks to flush
  await new Promise((resolveFn) => setTimeout(resolveFn, 10));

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
