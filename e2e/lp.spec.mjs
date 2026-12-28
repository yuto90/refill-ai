import fs from 'node:fs';
import path from 'node:path';
import { test, expect } from '@playwright/test';

const DEFAULT_ARTIFACT_DIR = 'e2e-artifacts/lp';

const BREAKPOINTS = [
  { label: '375x812', width: 375, height: 812 },
  { label: '390x844', width: 390, height: 844 },
  { label: '1280x800', width: 1280, height: 800 },
  { label: '1440x900', width: 1440, height: 900 },
];

const PAGES = [
  { name: 'lp', path: '/', expectedTitlePart: 'アキウメ' },
  { name: 'privacy', path: '/privacy', expectedTitlePart: 'プライバシーポリシー' },
  { name: 'tokushoho', path: '/tokushoho', expectedTitlePart: '特定商取引法に基づく表記' },
];

function resolveArtifactDir(testInfo) {
  const fromMetadata = testInfo?.config?.metadata?.artifactDir;
  if (typeof fromMetadata === 'string' && fromMetadata.trim().length > 0) {
    return fromMetadata.trim();
  }
  const fromEnv = process.env.E2E_ARTIFACT_DIR?.trim();
  return fromEnv && fromEnv.length > 0 ? fromEnv : DEFAULT_ARTIFACT_DIR;
}

function attachRuntimeCollectors(page) {
  const consoleErrors = [];
  const pageErrors = [];
  const httpErrors = [];
  const failedRequests = [];
  const pendingNonMediaRequests = new Set();
  const responsesByOriginAndPath = new Map();

  const onConsole = (msg) => {
    if (msg.type() === 'error') {
      consoleErrors.push(msg.text());
    }
  };

  const onPageError = (error) => {
    pageErrors.push(error?.message ?? String(error));
  };

  const onRequest = (request) => {
    if (request.resourceType() !== 'media') {
      pendingNonMediaRequests.add(request);
    }
  };

  const onRequestFinished = (request) => {
    pendingNonMediaRequests.delete(request);
  };

  const onResponse = (response) => {
    const status = response.status();
    const url = response.url();
    try {
      const parsed = new URL(url);
      let byPath = responsesByOriginAndPath.get(parsed.origin);
      if (!byPath) {
        byPath = new Map();
        responsesByOriginAndPath.set(parsed.origin, byPath);
      }
      byPath.set(parsed.pathname, status);
    } catch {
      // Ignore non-standard URLs
    }
    if (status >= 400) {
      httpErrors.push(`${status} ${url}`);
    }
  };

  const onRequestFailed = (request) => {
    pendingNonMediaRequests.delete(request);
    const errorText = request.failure()?.errorText ?? 'unknown';
    failedRequests.push(`${request.url()} (${errorText})`);
  };

  page.on('console', onConsole);
  page.on('pageerror', onPageError);
  page.on('request', onRequest);
  page.on('requestfinished', onRequestFinished);
  page.on('response', onResponse);
  page.on('requestfailed', onRequestFailed);

  return {
    consoleErrors,
    pageErrors,
    httpErrors,
    failedRequests,
    getStatusForPath(pathname, pageUrl) {
      const resolvedOrigin = new URL(pageUrl).origin;
      return responsesByOriginAndPath.get(resolvedOrigin)?.get(pathname);
    },
    async waitForSettledRequests() {
      await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => resolve())));
      await expect
        .poll(() => pendingNonMediaRequests.size, {
          message: 'In-flight non-media network requests must finish before navigation',
        })
        .toBe(0);
    },
    dispose() {
      page.off('console', onConsole);
      page.off('pageerror', onPageError);
      page.off('request', onRequest);
      page.off('requestfinished', onRequestFinished);
      page.off('response', onResponse);
      page.off('requestfailed', onRequestFailed);
      pendingNonMediaRequests.clear();
    },
  };
}

function assertNoRuntimeErrors(collectors, label) {
  expect(collectors.consoleErrors, `${label}: console.error must be empty`).toEqual([]);
  expect(collectors.pageErrors, `${label}: pageerror must be empty`).toEqual([]);
  expect(collectors.httpErrors, `${label}: HTTP 4xx/5xx responses must be empty`).toEqual([]);
  expect(collectors.failedRequests, `${label}: failed network requests must be empty`).toEqual([]);
}

async function waitForPageAssetsReady(page) {
  await page.evaluate(async () => {
    if (document.fonts && typeof document.fonts.ready?.then === 'function') {
      await document.fonts.ready;
    }
  });

  // Scroll every lazy-loaded image into view first so they fetch in parallel,
  // then wait for all of them to finish decoding before assertions, screenshots, or navigation.
  const images = page.locator('img');
  const count = await images.count();
  for (let i = 0; i < count; i += 1) {
    await images.nth(i).scrollIntoViewIfNeeded();
  }
  for (let i = 0; i < count; i += 1) {
    const img = images.nth(i);
    await expect
      .poll(
        async () =>
          img.evaluate((el) => el.complete && el.naturalWidth > 0 && el.naturalHeight > 0),
        { message: `Image #${i} must finish loading with naturalWidth > 0` },
      )
      .toBe(true);

    const dims = await img.evaluate((el) => ({
      src: el.getAttribute('src') ?? '',
      complete: el.complete,
      naturalWidth: el.naturalWidth,
      naturalHeight: el.naturalHeight,
    }));
    expect(dims.complete, `Image ${dims.src} must be complete`).toBe(true);
    expect(dims.naturalWidth, `Image ${dims.src} must have naturalWidth > 0`).toBeGreaterThan(0);
    expect(dims.naturalHeight, `Image ${dims.src} must have naturalHeight > 0`).toBeGreaterThan(0);
  }

  await page.evaluate(() => window.scrollTo({ top: 0, behavior: 'instant' }));
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => resolve())));
}

async function assertInlineBrandLogosVisible(page, pageLabel) {
  const headerLogo = page.locator('header .lp-logo-mark');
  const footerLogo = page.locator('footer .lp-logo-mark');

  await expect(headerLogo, `${pageLabel}: header brand SVG must be visible`).toBeVisible();
  const headerBox = await headerLogo.boundingBox();
  expect(headerBox, `${pageLabel}: header brand SVG must have boundingBox`).not.toBeNull();
  expect(headerBox.width, `${pageLabel}: header brand SVG width > 0`).toBeGreaterThan(0);
  expect(headerBox.height, `${pageLabel}: header brand SVG height > 0`).toBeGreaterThan(0);

  await footerLogo.scrollIntoViewIfNeeded();
  await expect(footerLogo, `${pageLabel}: footer brand SVG must be visible`).toBeVisible();
  const footerBox = await footerLogo.boundingBox();
  expect(footerBox, `${pageLabel}: footer brand SVG must have boundingBox`).not.toBeNull();
  expect(footerBox.width, `${pageLabel}: footer brand SVG width > 0`).toBeGreaterThan(0);
  expect(footerBox.height, `${pageLabel}: footer brand SVG height > 0`).toBeGreaterThan(0);
}

async function assertFooterOperatorLinkAndLayout(page, pageLabel, viewportWidth) {
  const footer = page.locator('footer.lp-footer');
  await footer.scrollIntoViewIfNeeded();
  await expect(footer, `${pageLabel}: footer must be visible`).toBeVisible();

  const operatorLink = footer.locator('a[data-operator-link="true"]');
  await expect(operatorLink, `${pageLabel}: footer must render exactly one operator link`).toHaveCount(1);
  await expect(operatorLink, `${pageLabel}: footer operator link must be visible`).toBeVisible();
  await expect(operatorLink, `${pageLabel}: operator link href must target https://sagaraka.jp/`).toHaveAttribute(
    'href',
    'https://sagaraka.jp/',
  );
  await expect(operatorLink, `${pageLabel}: operator link must open in new tab`).toHaveAttribute('target', '_blank');

  const relAttr = (await operatorLink.getAttribute('rel')) ?? '';
  const relTokens = relAttr.trim().split(/\s+/).filter(Boolean);
  expect(relTokens, `${pageLabel}: operator link rel must include noopener`).toContain('noopener');
  expect(relTokens, `${pageLabel}: operator link rel must include noreferrer`).toContain('noreferrer');
  await expect(operatorLink, `${pageLabel}: operator link must display 運営：Sagaraka`).toContainText('運営：Sagaraka');

  const layout = await page.evaluate(() => {
    const footerEl = document.querySelector('footer.lp-footer');
    const footerRect = footerEl?.getBoundingClientRect();
    const operatorEl = footerEl?.querySelector('a[data-operator-link="true"]');
    const operatorRect = operatorEl?.getBoundingClientRect();
    const items = Array.from(
      footerEl?.querySelectorAll('a, .lp-footer-copy') ?? [],
    )
      .map((el) => {
        const rect = el.getBoundingClientRect();
        return {
          tag: el.tagName.toLowerCase(),
          className: el.className,
          text: (el.textContent ?? '').trim(),
          left: rect.left,
          right: rect.right,
          top: rect.top,
          bottom: rect.bottom,
          width: rect.width,
          height: rect.height,
        };
      })
      .filter((item) => item.width > 0 && item.height > 0);

    const overlaps = [];
    for (let i = 0; i < items.length; i += 1) {
      for (let j = i + 1; j < items.length; j += 1) {
        const a = items[i];
        const b = items[j];
        const overlapX = Math.min(a.right, b.right) - Math.max(a.left, b.left);
        const overlapY = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
        if (overlapX > 1 && overlapY > 1) {
          overlaps.push(`${a.text} <-> ${b.text} (${Math.round(overlapX)}x${Math.round(overlapY)}px)`);
        }
      }
    }

    return {
      footerRect: footerRect
        ? {
            left: footerRect.left,
            right: footerRect.right,
            width: footerRect.width,
            height: footerRect.height,
          }
        : null,
      operatorRect: operatorRect
        ? {
            left: operatorRect.left,
            right: operatorRect.right,
            width: operatorRect.width,
            height: operatorRect.height,
          }
        : null,
      items,
      overlaps,
    };
  });

  expect(layout.footerRect, `${pageLabel}: footer must have non-null bounding rect`).not.toBeNull();
  expect(layout.operatorRect, `${pageLabel}: operator link must have non-null bounding rect`).not.toBeNull();
  expect(layout.operatorRect.width, `${pageLabel}: operator link width > 0`).toBeGreaterThan(0);
  expect(
    layout.operatorRect.height,
    `${pageLabel}: operator link tap height must be adequate`,
  ).toBeGreaterThanOrEqual(viewportWidth < 768 ? 44 : 28);
  expect(layout.operatorRect.left, `${pageLabel}: operator link must not clip left`).toBeGreaterThanOrEqual(0);
  expect(
    layout.operatorRect.right,
    `${pageLabel}: operator link must fit within viewport width`,
  ).toBeLessThanOrEqual(viewportWidth + 1);
  expect(layout.overlaps, `${pageLabel}: footer links/items must not overlap`).toEqual([]);

  for (const item of layout.items) {
    expect(item.left, `${pageLabel}: footer item "${item.text}" must not clip left`).toBeGreaterThanOrEqual(-1);
    expect(
      item.right,
      `${pageLabel}: footer item "${item.text}" must not overflow viewport`,
    ).toBeLessThanOrEqual(viewportWidth + 1);
  }

  await page.evaluate(() => window.scrollTo({ top: 0, behavior: 'instant' }));
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => resolve())));
}

async function assertHeadImageAssetValid(page, assetPath, expectedContentType, label) {
  const assetUrl = new URL(assetPath, page.url()).toString();
  const res = await page.request.get(assetUrl);
  expect(res.status(), `${label} (${assetUrl}) must return HTTP 200`).toBe(200);
  expect(
    res.headers()['content-type'] ?? '',
    `${label} (${assetUrl}) must have content-type ${expectedContentType}`,
  ).toContain(expectedContentType);
  const body = await res.body();
  expect(body.byteLength, `${label} (${assetUrl}) response body must be non-empty`).toBeGreaterThan(0);

  if (expectedContentType === 'image/svg+xml') {
    const svgText = body.toString('utf8');
    const svgCheck = await page.evaluate((xml) => {
      const parsed = new DOMParser().parseFromString(xml, 'image/svg+xml');
      const parserError = parsed.querySelector('parsererror');
      return {
        hasParserError: Boolean(parserError),
        parserErrorText: parserError?.textContent?.trim() ?? null,
        rootLocalName: parsed.documentElement?.localName ?? null,
        rootNamespace: parsed.documentElement?.namespaceURI ?? null,
      };
    }, svgText);
    expect(
      svgCheck.hasParserError,
      `${label} (${assetUrl}) must parse as valid SVG XML: ${svgCheck.parserErrorText ?? ''}`,
    ).toBe(false);
    expect(svgCheck.rootLocalName, `${label} (${assetUrl}) must have <svg> root element`).toBe('svg');
    expect(
      svgCheck.rootNamespace,
      `${label} (${assetUrl}) must use the SVG XML namespace`,
    ).toBe('http://www.w3.org/2000/svg');
  }

  // Load the asset through Chromium's real Image decoder to catch corrupted/undecodable binaries or SVGs.
  const decodeCheck = await page.evaluate(
    (src) =>
      new Promise((resolve) => {
        const img = new Image();
        const finish = (ok, reason) =>
          resolve({
            ok,
            reason,
            complete: img.complete,
            naturalWidth: img.naturalWidth,
            naturalHeight: img.naturalHeight,
          });
        img.addEventListener('load', () => {
          if (typeof img.decode === 'function') {
            img
              .decode()
              .then(() => finish(true, null))
              .catch((err) => finish(false, `decode() rejected: ${err?.message ?? String(err)}`));
          } else {
            finish(true, null);
          }
        });
        img.addEventListener('error', () => finish(false, 'image load error event fired'));
        img.src = src;
      }),
    assetUrl,
  );
  expect(
    decodeCheck.ok,
    `${label} (${assetUrl}) must decode cleanly in Chromium: ${decodeCheck.reason ?? ''}`,
  ).toBe(true);
  expect(decodeCheck.complete, `${label} (${assetUrl}) must report complete === true`).toBe(true);
  expect(
    decodeCheck.naturalWidth,
    `${label} (${assetUrl}) must decode with naturalWidth > 0`,
  ).toBeGreaterThan(0);
  expect(
    decodeCheck.naturalHeight,
    `${label} (${assetUrl}) must decode with naturalHeight > 0`,
  ).toBeGreaterThan(0);
}

// Keep Google traffic mocked for every test, including visual checks against an enabled LP.
test.beforeEach(async ({ page }) => {
  await page.route('https://www.googletagmanager.com/gtag/js**', (route) =>
    route.fulfill({ contentType: 'text/javascript', body: 'window.tagLoaded = true;' }));
  await page.route(/^https:\/\/(?:[\w-]+\.)*(?:google-analytics\.com|analytics\.google\.com)\//,
    (route) => route.fulfill({ status: 204 }));
});

test('public analytics respects CSP, strips sensitive URLs and counts each signup once', async ({ page }) => {
  test.setTimeout(90_000);
  const collectors = attachRuntimeCollectors(page);
  const violations = [];
  await page.exposeFunction('reportViolation', (directive) => violations.push(directive));
  await page.addInitScript(() => {
    document.addEventListener('securitypolicyviolation', (e) => window.reportViolation(e.violatedDirective));
  });
  const commands = () => page.evaluate(() => (window.dataLayer || []).map((args) => Array.from(args)));
  const events = async (name) => (await commands())
    .filter(([type, event]) => type === 'event' && name === event).map(([, , fields]) => fields);
  const payloads = [];
  await page.route('https://www.google-analytics.com/g/collect', (route) => {
    payloads.push(route.request().postData());
    return route.fulfill({ status: 204 });
  });
  await page.route('https://www.googletagmanager.com/gtag/js**', (route) => route.fulfill({
    contentType: 'text/javascript',
    // The async tag may execute before or after the deferred loader.
    body: `{
      const layer = window.dataLayer = window.dataLayer || [];
      function collect(args) {
        navigator.sendBeacon('https://www.google-analytics.com/g/collect', JSON.stringify(Array.from(args)));
      }
      layer.forEach(collect);
      layer.push = function (args) {
        collect(args);
        return Array.prototype.push.call(this, args);
      };
    }`,
  }));
  const id = 'cs_test_dummy202123';
  const origin = new URL((await page.goto('/')).url()).origin;
  const enabled = await page.locator('script[data-ga4-id]').count() > 0;
  if (process.env.LP_GA4_MEASUREMENT_ID?.trim() === 'G-TEST1234AB') expect(enabled).toBe(true);

  async function checkPage(path) {
    await collectors.waitForSettledRequests();
    const calls = await commands();
    if (!enabled) {
      expect(calls).toEqual([]);
      expect(await page.locator('script[data-ga4-id],script[src*="googletagmanager"]').count()).toBe(0);
      return;
    }
    expect(calls[0][0]).toBe('js');
    const configs = calls.filter(([type]) => type === 'config');
    expect(configs).toEqual([['config', 'G-TEST1234AB', expect.objectContaining({ page_location: origin + path })]]);
    expect(JSON.stringify(calls)).not.toMatch(/session_id|cs_test_|cs_live_/);
    expect(payloads.some((body) => body.includes(origin + path))).toBe(true);
  }

  await checkPage('/');
  if (enabled) {
    const checkout = await page.locator('button[data-billing-plan]').count() > 0;
    const selector = checkout ? 'a[data-sub-cta]' : 'a[data-cta][target="_blank"]';
    const links = page.locator(selector);
    if (await links.count() || process.env.LP_CONSULT_FORM_URL) {
      const slots = checkout ? ['hero', 'pricing', 'final'] : ['header', 'hero', 'final'];
      await expect(links).toHaveCount(slots.length);
      for (const link of await links.all()) {
        await link.evaluate((el) => el.addEventListener('click', (e) => e.preventDefault(), { once: true }));
        await link.click();
      }
      expect(await events('consult_click')).toEqual(slots.map((cta_location) =>
        expect.objectContaining({ cta_location, transport_type: 'beacon' })));

      // Exercise native auxclick bubbling from the fallback's nested span too.
      const hero = page.locator(checkout ? 'a[data-sub-cta="hero"]' : 'a[data-cta="hero"] span');
      const destination = await hero.evaluate((el) => el.closest('a').href);
      await page.context().route(destination, (route) =>
        route.fulfill({ contentType: 'text/html', body: '<title>Consult</title>' }), { times: 1 });
      const popup = page.context().waitForEvent('page');
      await hero.click({ button: 'middle' });
      const consultation = await popup;
      await expect(consultation).toHaveTitle('Consult');
      await consultation.close();
      const clicks = await events('consult_click');
      expect(clicks.slice(slots.length)).toEqual([
        expect.objectContaining({ cta_location: 'hero', transport_type: 'beacon' }),
      ]);
      await hero.click({ button: 'right' });
      expect(await events('consult_click')).toEqual(clicks);
    }

    if (checkout) {
      await page.route('https://checkout.stripe.com/**', (route) =>
        route.fulfill({ contentType: 'text/html', body: '<title>Checkout</title>' }));
      // Leave A pending, return to start B, then complete A before B in the same tab.
      const sessions = [['monthly', 2980, 'trial'], ['yearly', 29800, 'no_trial']];
      for (const [plan, value] of sessions) {
        if (plan === 'yearly') await page.goBack();
        await collectors.waitForSettledRequests();
        let release;
        const hold = new Promise((resolve) => { release = resolve; });
        const url = 'https://checkout.stripe.com/c/pay/' + plan;
        await page.route('**/api/billing/checkout', async (route) => {
          await hold;
          await route.fulfill({ json: { url, sessionId: id + plan } });
        }, { times: 1 });
        const button = page.locator(`button[data-billing-plan="${plan}"]`);
        await button.click();
        await expect(button).toBeDisabled();
        await button.dispatchEvent('click');
        const fields = { plan, value, currency: 'JPY' };
        expect(await events('trial_click')).toEqual([expect.objectContaining(fields)]);
        await expect.poll(() => payloads.some((body) => body.includes('trial_click') && body.includes(plan))).toBe(true);
        release();
        await page.waitForURL(url);
      }
      for (const [plan, value, variant] of sessions) {
        const fields = { plan, value, currency: 'JPY' };
        await page.goto(`/signup/thanks?trial=${plan === 'monthly' ? 1 : 0}&session_id=${id}${plan}`);
        await expect.poll(() => events('signup_complete')).toEqual([
          expect.objectContaining({ ...fields, thanks_variant: variant, page_location: origin + '/signup/thanks' }),
        ]);
        await checkPage('/signup/thanks');
        expect(await page.content()).not.toContain(id);
        expect(await page.evaluate(() => JSON.stringify([sessionStorage, localStorage]))).not.toContain(id);
      }
    }
  }

  for (const path of ['/', '/privacy', '/tokushoho', '/signup/thanks']) {
    await page.goto(path + '?session_id=' + id);
    await checkPage(path);
    expect(await page.content()).not.toContain(id);
    if (enabled && path === '/signup/thanks') {
      await expect.poll(() => events('signup_complete')).toEqual([
        expect.objectContaining({ thanks_variant: 'trial', page_location: origin + path }),
      ]);
      // An unrelated session C must not inherit either plan.
      const [unrelated] = await events('signup_complete');
      for (const field of ['plan', 'value', 'currency']) expect(unrelated).not.toHaveProperty(field);
      expect(JSON.stringify(await commands())).not.toContain(id);
      expect(await page.evaluate(() => JSON.stringify([sessionStorage, localStorage]))).not.toContain(id);
      await page.reload();
      await checkPage(path);
    }
    expect(await events('signup_complete')).toEqual([]);
  }
  for (const suffix of ['', '?session_id=cs_test_short', '?session_id=invalid']) {
    await page.goto('/signup/thanks' + suffix);
    await checkPage('/signup/thanks');
    expect(await events('signup_complete')).toEqual([]);
  }
  expect(payloads.join('')).not.toMatch(/session_id|cs_test_|cs_live_/);
  expect(violations).toEqual([]);
  assertNoRuntimeErrors(collectors, 'LP analytics');
  collectors.dispose();
});

test('Checkout survives a throwing analytics queue, a failed POST and a retry', async ({ page }) => {
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.addInitScript(() => {
    window.dataLayer = [];
    window.dataLayer.push = () => { throw new Error('analytics unavailable'); };
  });
  await page.goto('/');
  const monthly = page.locator('button[data-billing-plan="monthly"]');
  const yearly = page.locator('button[data-billing-plan="yearly"]');
  if (!await monthly.count()) {
    await expect(page.locator('[data-cta="hero"]')).toBeVisible();
    expect(errors).toEqual([]);
    return;
  }
  const requests = [];
  const url = 'https://checkout.stripe.com/c/pay/retry';
  await page.route(url, (route) => route.fulfill({ contentType: 'text/html', body: '<title>Checkout</title>' }));
  await page.route('**/api/billing/checkout', (route) => {
    const req = route.request();
    requests.push([req.method(), req.postDataJSON().plan]);
    if (requests.length === 1) return route.fulfill({ status: 503, json: { error: 'unavailable' } });
    return route.fulfill({ json: { url, sessionId: 'cs_test_dummy_retry123' } });
  });
  await monthly.click();
  await expect(page.locator('[data-billing-error]')).toBeVisible();
  await expect(monthly).toBeEnabled();
  await expect(yearly).toBeEnabled();
  expect(requests).toEqual([['POST', 'monthly']]);
  await monthly.click();
  await page.waitForURL(url);
  expect(requests).toEqual([['POST', 'monthly'], ['POST', 'monthly']]);
  expect(errors).toEqual([]);
});

test.describe('LP (/, /privacy, and /tokushoho) visual, asset, and UI E2E suite', () => {
  for (const target of PAGES) {
    for (const bp of BREAKPOINTS) {
      test(`${target.path} renders cleanly with 0px horizontal overflow at ${bp.label}`, async ({
        page,
      }, testInfo) => {
        await page.setViewportSize({ width: bp.width, height: bp.height });
        const collectors = attachRuntimeCollectors(page);

        const response = await page.goto(target.path, { waitUntil: 'load' });
        expect(response, `${target.path} must return a response`).not.toBeNull();
        expect(response.status(), `${target.path} must return HTTP 200`).toBe(200);

        await expect(page).toHaveTitle(new RegExp(target.expectedTitlePart));
        await expect(page.locator('main#main-content')).toBeVisible();

        await waitForPageAssetsReady(page);

        const metrics = await page.evaluate(() => ({
          scrollWidth: document.documentElement.scrollWidth,
          clientWidth: document.documentElement.clientWidth,
        }));
        expect(
          metrics.scrollWidth,
          `${target.path} @ ${bp.label}: horizontal overflow detected (scrollWidth=${metrics.scrollWidth}, clientWidth=${metrics.clientWidth})`,
        ).toBeLessThanOrEqual(metrics.clientWidth);

        await assertFooterOperatorLinkAndLayout(page, `${target.path} @ ${bp.label}`, bp.width);

        const artifactDir = resolveArtifactDir(testInfo);
        fs.mkdirSync(artifactDir, { recursive: true });
        const screenshotPath = path.join(artifactDir, `${target.name}-${bp.label}.png`);
        await page.screenshot({ path: screenshotPath, fullPage: true });
        expect(fs.existsSync(screenshotPath), `Screenshot must exist at ${screenshotPath}`).toBe(true);
        expect(fs.statSync(screenshotPath).size, `Screenshot ${screenshotPath} must be non-empty`).toBeGreaterThan(0);

        assertNoRuntimeErrors(collectors, `${target.path} @ ${bp.label}`);
      });
    }
  }

  test('loads core LP assets (CSS, JS, illustrations, inline logo SVGs, favicon, icons) without broken resources', async ({
    page,
  }) => {
    test.setTimeout(90_000);
    await page.setViewportSize({ width: 1280, height: 800 });

    // 1. Verify / assets
    const lpCollectors = attachRuntimeCollectors(page);
    const lpResponse = await page.goto('/', { waitUntil: 'load' });
    expect(lpResponse, '/ must return a response').not.toBeNull();
    expect(lpResponse.status(), '/ must return HTTP 200').toBe(200);

    expect(
      lpCollectors.getStatusForPath('/lp/assets/styles.css', page.url()),
      '/lp/assets/styles.css must load with HTTP 200',
    ).toBe(200);
    expect(
      lpCollectors.getStatusForPath('/lp/assets/lp.js', page.url()),
      '/lp/assets/lp.js must load with HTTP 200',
    ).toBe(200);

    const hasStylesheetApplied = await page.evaluate(() => {
      const sheets = Array.from(document.styleSheets).map((sheet) => sheet.href ?? '');
      const header = document.querySelector('[data-lp-header]');
      const headerPosition = header ? getComputedStyle(header).position : '';
      return {
        hasLpCss: sheets.some((href) => href.includes('/lp/assets/styles.css')),
        headerPosition,
      };
    });
    expect(hasStylesheetApplied.hasLpCss, '/lp/assets/styles.css must be active in document.styleSheets').toBe(true);
    expect(hasStylesheetApplied.headerPosition, 'Header must have sticky positioning from styles.css').toBe('sticky');

    const imgCount = await page.locator('img').count();
    expect(imgCount, '/ must render illustration images').toBeGreaterThanOrEqual(2);
    await waitForPageAssetsReady(page);
    await assertInlineBrandLogosVisible(page, '/');

    // Verify head icon & OG image assets against target server
    const headAssets = await page.evaluate(() => ({
      favicon: document.querySelector('link[rel="icon"]')?.getAttribute('href') ?? '',
      appleTouchIcon: document.querySelector('link[rel="apple-touch-icon"]')?.getAttribute('href') ?? '',
      ogImage: document.querySelector('meta[property="og:image"]')?.getAttribute('content') ?? '',
    }));

    expect(headAssets.favicon, '<link rel="icon"> href must be present').toBe('/lp/assets/favicon.svg');
    expect(headAssets.appleTouchIcon, '<link rel="apple-touch-icon"> href must be present').toBe(
      '/lp/assets/apple-touch-icon.png',
    );
    expect(headAssets.ogImage, '<meta property="og:image"> content must be present').toContain(
      '/lp/assets/og-image.png',
    );

    const ogImagePath = new URL(headAssets.ogImage, page.url()).pathname;
    const assetChecks = [
      { label: '/ favicon', assetPath: headAssets.favicon, expectedContentType: 'image/svg+xml' },
      { label: '/ apple-touch-icon', assetPath: headAssets.appleTouchIcon, expectedContentType: 'image/png' },
      { label: '/ og:image', assetPath: ogImagePath, expectedContentType: 'image/png' },
    ];

    for (const check of assetChecks) {
      await assertHeadImageAssetValid(page, check.assetPath, check.expectedContentType, check.label);
    }

    assertNoRuntimeErrors(lpCollectors, '/ asset check');
    lpCollectors.dispose();

    // 2. Verify /privacy assets
    const privacyCollectors = attachRuntimeCollectors(page);
    const privacyResponse = await page.goto('/privacy', { waitUntil: 'load' });
    expect(privacyResponse, '/privacy must return a response').not.toBeNull();
    expect(privacyResponse.status(), '/privacy must return HTTP 200').toBe(200);

    expect(
      privacyCollectors.getStatusForPath('/lp/assets/styles.css', page.url()),
      '/privacy must load /lp/assets/styles.css with HTTP 200',
    ).toBe(200);
    await waitForPageAssetsReady(page);
    await assertInlineBrandLogosVisible(page, '/privacy');

    const privacyFavicon = await page.locator('link[rel="icon"]').getAttribute('href');
    expect(privacyFavicon, '/privacy must declare favicon').toBe('/lp/assets/favicon.svg');
    await assertHeadImageAssetValid(page, privacyFavicon, 'image/svg+xml', '/privacy favicon');
    assertNoRuntimeErrors(privacyCollectors, '/privacy asset check');
    privacyCollectors.dispose();

    // 3. Verify /tokushoho assets
    const tokushohoCollectors = attachRuntimeCollectors(page);
    const tokushohoResponse = await page.goto('/tokushoho', { waitUntil: 'load' });
    expect(tokushohoResponse, '/tokushoho must return a response').not.toBeNull();
    expect(tokushohoResponse.status(), '/tokushoho must return HTTP 200').toBe(200);

    expect(
      tokushohoCollectors.getStatusForPath('/lp/assets/styles.css', page.url()),
      '/tokushoho must load /lp/assets/styles.css with HTTP 200',
    ).toBe(200);
    await waitForPageAssetsReady(page);
    await assertInlineBrandLogosVisible(page, '/tokushoho');

    const tokushohoFavicon = await page.locator('link[rel="icon"]').getAttribute('href');
    expect(tokushohoFavicon, '/tokushoho must declare favicon').toBe('/lp/assets/favicon.svg');
    await assertHeadImageAssetValid(page, tokushohoFavicon, 'image/svg+xml', '/tokushoho favicon');
    assertNoRuntimeErrors(tokushohoCollectors, '/tokushoho asset check');
    tokushohoCollectors.dispose();
  });

  test('verifies interactive UI on /: sticky header scroll state, FAQ toggle + aria-expanded sync, and demo zoom dialog', async ({
    page,
  }) => {
    test.setTimeout(60_000);
    await page.setViewportSize({ width: 1280, height: 800 });
    const collectors = attachRuntimeCollectors(page);

    const response = await page.goto('/', { waitUntil: 'load' });
    expect(response, '/ must return a response').not.toBeNull();
    expect(response.status(), '/ must return HTTP 200').toBe(200);
    await waitForPageAssetsReady(page);
    await collectors.waitForSettledRequests();

    // 1. Sticky header scroll class toggle
    const header = page.locator('[data-lp-header]');
    await expect(header).toBeVisible();
    await page.evaluate(() => window.scrollTo({ top: 0, behavior: 'instant' }));
    await expect(header, 'Header must not have is-scrolled at scrollY=0').not.toHaveClass(/\bis-scrolled\b/);

    await page.evaluate(() => window.scrollTo({ top: 240, behavior: 'instant' }));
    await expect(header, 'Header must gain is-scrolled after scrolling past 12px').toHaveClass(/\bis-scrolled\b/);

    await page.evaluate(() => window.scrollTo({ top: 0, behavior: 'instant' }));
    await expect(header, 'Header must remove is-scrolled when returning to top').not.toHaveClass(/\bis-scrolled\b/);

    // 2. FAQ <details class="lp-faq-item"> open/close & summary[aria-expanded] sync
    const faqItems = page.locator('details.lp-faq-item');
    const faqCount = await faqItems.count();
    expect(faqCount, 'LP must render FAQ items').toBeGreaterThanOrEqual(2);

    for (const index of [0, 1]) {
      const item = faqItems.nth(index);
      const summary = item.locator('summary');
      const answer = item.locator('.lp-faq-answer');

      await summary.scrollIntoViewIfNeeded();
      await expect(item, `FAQ #${index} must start closed`).not.toHaveAttribute('open', '');
      await expect(summary, `FAQ #${index} summary aria-expanded must start "false"`).toHaveAttribute(
        'aria-expanded',
        'false',
      );
      await expect(answer, `FAQ #${index} answer must start hidden`).toBeHidden();

      await summary.click();
      await expect(item, `FAQ #${index} must open after clicking summary`).toHaveAttribute('open', '');
      await expect(summary, `FAQ #${index} summary aria-expanded must sync to "true"`).toHaveAttribute(
        'aria-expanded',
        'true',
      );
      await expect(answer, `FAQ #${index} answer must become visible`).toBeVisible();

      await summary.click();
      await expect(item, `FAQ #${index} must close on second click`).not.toHaveAttribute('open', '');
      await expect(summary, `FAQ #${index} summary aria-expanded must sync back to "false"`).toHaveAttribute(
        'aria-expanded',
        'false',
      );
      await expect(answer, `FAQ #${index} answer must become hidden again`).toBeHidden();
    }

    // 3. Demo zoom modal ([data-demo-zoom] -> #lp-demo-dialog open -> close)
    const dialog = page.locator('#lp-demo-dialog');
    const dialogBody = dialog.locator('[data-demo-dialog-body]');
    const dialogCloseBtn = dialog.locator('[data-demo-dialog-close]');

    await expect(dialog, '#lp-demo-dialog must exist in DOM').toBeAttached();
    await expect(dialog, '#lp-demo-dialog must start closed').not.toHaveAttribute('open', '');
    await expect(dialog, '#lp-demo-dialog must start hidden').toBeHidden();

    const nativeTriggerCount = await page.locator('[data-demo-zoom]').count();
    if (nativeTriggerCount === 0) {
      // In default mock mode (when LP_DEMO_MEDIA_URL is unset), confirm the live mock stage is present,
      // then reload / with a single same-origin demo zoom trigger injected into the server HTML so the
      // real /lp/assets/lp.js initDemoZoom() handler and CSP policy are exercised end-to-end.
      await expect(page.locator('[data-demo-mode="mock"]')).toBeVisible();

      let intercepted = false;
      const routeHandler = async (route) => {
        if (intercepted || route.request().resourceType() !== 'document') {
          await route.continue();
          return;
        }
        intercepted = true;
        const upstream = await route.fetch();
        const originalHtml = await upstream.text();
        const triggerHtml =
          '<button type="button" class="lp-demo-zoom-btn" data-demo-zoom="gif" '
          + 'data-demo-src="/lp/assets/og-image.png" data-demo-alt="アキウメ 操作デモ">'
          + '画面を拡大して見る</button>';
        const patchedHtml = originalHtml.replace('</main>', `${triggerHtml}\n  </main>`);
        expect(patchedHtml, 'HTML must contain </main> anchor for demo zoom verification').not.toBe(
          originalHtml,
        );
        const headers = { ...upstream.headers() };
        delete headers['content-length'];
        await route.fulfill({
          status: upstream.status(),
          headers,
          body: patchedHtml,
        });
      };

      const resolvedPageUrl = new URL(page.url());
      const rootDocumentMatcher = (url) =>
        url.origin === resolvedPageUrl.origin && url.pathname === resolvedPageUrl.pathname;
      await page.route(rootDocumentMatcher, routeHandler);
      try {
        const reloadRes = await page.goto(resolvedPageUrl.toString(), { waitUntil: 'load' });
        expect(reloadRes?.status()).toBe(200);
      } finally {
        await page.unroute(rootDocumentMatcher, routeHandler);
      }
      await waitForPageAssetsReady(page);
      await collectors.waitForSettledRequests();
    }

    const zoomTrigger = page.locator('[data-demo-zoom]').first();
    await zoomTrigger.scrollIntoViewIfNeeded();
    await expect(zoomTrigger).toBeVisible();

    // Open modal via click on [data-demo-zoom]
    await zoomTrigger.click();
    await expect(dialog, '#lp-demo-dialog must open on [data-demo-zoom] click').toHaveAttribute('open', '');
    await expect(dialog, '#lp-demo-dialog must be visible when open').toBeVisible();

    const dialogMedia = dialogBody.locator('.lp-dialog-media');
    await expect(dialogMedia, 'Demo dialog must render media element').toBeVisible();
    const mediaTag = await dialogMedia.evaluate((el) => el.tagName.toLowerCase());
    if (mediaTag === 'img') {
      await expect
        .poll(() => dialogMedia.evaluate((el) => el.complete && el.naturalWidth > 0))
        .toBe(true);
    }

    // Close modal via close button
    await dialogCloseBtn.click();
    await expect(dialog, '#lp-demo-dialog must close after clicking close button').not.toHaveAttribute(
      'open',
      '',
    );
    await expect(dialog, '#lp-demo-dialog must be hidden after closing').toBeHidden();
    await expect(dialogBody, 'Demo dialog body must be cleared on close').toBeEmpty();

    // Re-open and verify Escape key closes modal cleanly
    await zoomTrigger.click();
    await expect(dialog).toHaveAttribute('open', '');
    await expect(dialog).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(dialog, '#lp-demo-dialog must close on Escape key').not.toHaveAttribute('open', '');
    await expect(dialog).toBeHidden();
    await expect(dialogBody).toBeEmpty();

    assertNoRuntimeErrors(collectors, '/ interactive UI check');
  });

  test('verifies pricing CTA flow (Stripe self-serve checkout scroll, double-click lock, error recovery, open-redirect guard & bfcache restore, or safe consult fallback)', async ({
    page,
  }) => {
    test.setTimeout(90_000);
    await page.setViewportSize({ width: 1280, height: 800 });
    const collectors = attachRuntimeCollectors(page);

    const response = await page.goto('/', { waitUntil: 'load' });
    expect(response, '/ must return a response').not.toBeNull();
    expect(response.status(), '/ must return HTTP 200').toBe(200);

    const checkoutButtons = page.locator('button[data-billing-checkout="true"]');
    const checkoutBtnCount = await checkoutButtons.count();

    if (checkoutBtnCount === 0) {
      // Safe fallback mode (e.g., staging without Stripe secrets configured):
      // Verify 0 broken checkout buttons and intact header/hero/final consultation CTAs.
      await expect(page.locator('[data-billing-mode="self-serve"]')).toHaveCount(0);
      for (const slot of ['header', 'hero', 'final']) {
        const cta = page.locator(`[data-cta="${slot}"]`);
        await expect(cta, `Fallback mode must render CTA slot "${slot}"`).toBeVisible();
      }
      assertNoRuntimeErrors(collectors, '/ fallback CTA check');
      collectors.dispose();
      return;
    }

    // Stripe self-serve mode: ensure lazy images and non-media requests finish before scroll/redirect checks.
    await waitForPageAssetsReady(page);
    await collectors.waitForSettledRequests();
    expect(checkoutBtnCount, 'Stripe self-serve mode must render exactly 2 checkout buttons').toBe(2);

    const monthlyBtn = page.locator('button[data-billing-checkout="true"][data-billing-plan="monthly"]');
    const yearlyBtn = page.locator('button[data-billing-checkout="true"][data-billing-plan="yearly"]');
    const errorBox = page.locator('[data-billing-error]');

    await expect(monthlyBtn).toBeVisible();
    await expect(yearlyBtn).toBeVisible();
    await expect(monthlyBtn).toContainText('月額2,980円で30日間無料開始');
    await expect(yearlyBtn).toContainText('年額29,800円で30日間無料開始');
    await expect(errorBox).toHaveAttribute('role', 'alert');
    await expect(errorBox).toBeHidden();

    // 1. Header, Hero, and Final CTAs target #pricing and smooth-scroll to #pricing
    for (const slot of ['header', 'hero', 'final']) {
      const cta = page.locator(`[data-cta="${slot}"]`);
      await expect(cta).toHaveAttribute('href', '#pricing');
      await expect(cta).toHaveAttribute('data-cta-mode', 'checkout-scroll');
    }

    // Verify sub-CTA consult links (when configured) retain safe target/rel attributes
    const subCtas = page.locator('a[data-sub-cta]');
    const subCtaCount = await subCtas.count();
    for (let i = 0; i < subCtaCount; i += 1) {
      const subCta = subCtas.nth(i);
      await expect(subCta).toHaveAttribute('target', '_blank');
      await expect(subCta).toHaveAttribute('rel', 'noopener noreferrer');
      const href = await subCta.getAttribute('href');
      expect(href ?? '').toMatch(/^https:\/\//);
    }

    // Click Hero CTA and verify smooth scroll reaches #pricing
    await page.evaluate(() => window.scrollTo({ top: 0, behavior: 'instant' }));
    await page.locator('[data-cta="hero"]').click();
    await expect
      .poll(async () => page.evaluate(() => window.location.hash))
      .toBe('#pricing');
    await expect
      .poll(async () =>
        page.evaluate(() => {
          const el = document.getElementById('pricing');
          if (!el) return Number.POSITIVE_INFINITY;
          return Math.abs(el.getBoundingClientRect().top);
        }),
      )
      .toBeLessThan(260);

    // Verify mobile 375x812 tap targets (>= 48px) and 0px horizontal overflow on #pricing
    await page.setViewportSize({ width: 375, height: 812 });
    await monthlyBtn.scrollIntoViewIfNeeded();
    const mobileMetrics = await page.evaluate(() => {
      const monthly = document.querySelector('button[data-billing-plan="monthly"]');
      const yearly = document.querySelector('button[data-billing-plan="yearly"]');
      const headerCta = document.querySelector('[data-cta="header"]');
      return {
        scrollWidth: document.documentElement.scrollWidth,
        clientWidth: document.documentElement.clientWidth,
        monthlyHeight: monthly ? monthly.getBoundingClientRect().height : 0,
        yearlyHeight: yearly ? yearly.getBoundingClientRect().height : 0,
        headerCtaHeight: headerCta ? headerCta.getBoundingClientRect().height : 0,
      };
    });
    expect(mobileMetrics.scrollWidth).toBeLessThanOrEqual(mobileMetrics.clientWidth);
    expect(mobileMetrics.monthlyHeight).toBeGreaterThanOrEqual(48);
    expect(mobileMetrics.yearlyHeight).toBeGreaterThanOrEqual(48);
    expect(mobileMetrics.headerCtaHeight).toBeGreaterThanOrEqual(48);

    await page.setViewportSize({ width: 1280, height: 800 });
    await collectors.waitForSettledRequests();
    assertNoRuntimeErrors(collectors, '/ self-serve initial & scroll check');
    collectors.dispose();

    // 2. Double-click in-flight lock + HTTP 503 error display & unlock recovery
    let releaseSlowRequest;
    const slowGate = new Promise((resolve) => {
      releaseSlowRequest = resolve;
    });
    const receivedPlans = [];

    const slowErrorHandler = async (route) => {
      const reqBody = route.request().postDataJSON();
      receivedPlans.push(reqBody?.plan ?? null);
      await slowGate;
      await route.fulfill({
        status: 503,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'billing_provider_unavailable' }),
      });
    };

    await page.route('**/api/billing/checkout', slowErrorHandler);
    try {
      await monthlyBtn.scrollIntoViewIfNeeded();
      await monthlyBtn.click();

      // While request is in-flight, both buttons must be disabled and monthly shows loading state
      await expect(monthlyBtn).toBeDisabled();
      await expect(yearlyBtn).toBeDisabled();
      await expect(monthlyBtn).toHaveAttribute('aria-busy', 'true');
      await expect(monthlyBtn).toContainText('決済画面へ移動中...');

      // Rapid clicks while locked must not fire duplicate POSTs
      await monthlyBtn.click({ force: true });
      await yearlyBtn.click({ force: true });
      expect(receivedPlans).toEqual(['monthly']);

      releaseSlowRequest();

      // After 503 failure, error alert appears and both buttons re-enable with restored labels
      await expect(errorBox).toBeVisible();
      await expect(errorBox).toContainText('決済画面の作成に失敗しました');
      await expect(monthlyBtn).toBeEnabled();
      await expect(yearlyBtn).toBeEnabled();
      await expect(monthlyBtn).toHaveAttribute('aria-busy', 'false');
      await expect(monthlyBtn).toContainText('月額2,980円で30日間無料開始');
    } finally {
      await page.unroute('**/api/billing/checkout', slowErrorHandler);
    }

    // 3. Network failure recovery
    const networkAbortHandler = async (route) => {
      await route.abort('failed');
    };
    await page.route('**/api/billing/checkout', networkAbortHandler);
    try {
      await monthlyBtn.click();
      await expect(errorBox).toBeVisible();
      await expect(errorBox).toContainText('通信エラーが発生しました');
      await expect(monthlyBtn).toBeEnabled();
      await expect(yearlyBtn).toBeEnabled();
    } finally {
      await page.unroute('**/api/billing/checkout', networkAbortHandler);
    }

    // 4. Open-redirect & strict Stripe Checkout origin protection:
    // reject non-checkout Stripe subdomains, explicit ports, empty userinfo, evil domains, and whitespace
    const untrustedRedirectUrls = [
      'https://checkout.stripe.com.evil.com/c/pay/cs_test_evil',
      'https://support.stripe.com/',
      'https://checkout.stripe.com:8443/c/pay/cs_test_port',
      'https://checkout.stripe.com:443/c/pay/cs_test_default_port',
      'https://@checkout.stripe.com/c/pay/cs_test_empty_userinfo',
      ' https://checkout.stripe.com/c/pay/cs_test_leading_space',
    ];
    for (const badUrl of untrustedRedirectUrls) {
      const openRedirectHandler = async (route) => {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            url: badUrl,
            sessionId: 'cs_test_bad_url',
          }),
        });
      };
      await page.route('**/api/billing/checkout', openRedirectHandler);
      try {
        const originBefore = new URL(page.url()).origin;
        await monthlyBtn.click();
        await expect(errorBox, `Must show URL validation error for ${badUrl}`).toBeVisible();
        await expect(errorBox).toContainText('決済画面のURL確認に失敗しました');
        expect(new URL(page.url()).origin, `Must not redirect away for ${badUrl}`).toBe(originBefore);
        await expect(monthlyBtn).toBeEnabled();
        await expect(yearlyBtn).toBeEnabled();
        await expect(monthlyBtn).toHaveAttribute('aria-busy', 'false');
      } finally {
        await page.unroute('**/api/billing/checkout', openRedirectHandler);
      }
    }

    // 5a. Initial pageshow (persisted=false without prior pagehide) must NOT abort an in-flight checkout POST
    const initialPageshowCollectors = attachRuntimeCollectors(page);
    const mockedCheckoutPages = async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'text/html; charset=utf-8',
        body: '<!DOCTYPE html><html><body><h1>Mock Stripe Checkout</h1></body></html>',
      });
    };
    await page.route('https://checkout.stripe.com/**', mockedCheckoutPages);
    try {
      await page.goto('/', { waitUntil: 'load' });
      await waitForPageAssetsReady(page);
      await monthlyBtn.scrollIntoViewIfNeeded();
      await initialPageshowCollectors.waitForSettledRequests();

      let releaseInitialMonthly;
      const initialMonthlyGate = new Promise((resolve) => {
        releaseInitialMonthly = resolve;
      });
      let initialMonthlyAborted = false;
      const initialMonthlyHandler = async (route) => {
        await initialMonthlyGate;
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            url: 'https://checkout.stripe.com/c/pay/cs_test_monthly_initial_pageshow',
            sessionId: 'cs_test_monthly_initial_pageshow',
          }),
        });
      };
      const onInitialRequestFailed = (req) => {
        if (req.url().includes('/api/billing/checkout')) {
          initialMonthlyAborted = true;
        }
      };
      page.on('requestfailed', onInitialRequestFailed);
      await page.route('**/api/billing/checkout', initialMonthlyHandler);
      try {
        await monthlyBtn.click();
        await expect(monthlyBtn).toBeDisabled();
        await expect(monthlyBtn).toHaveAttribute('aria-busy', 'true');
        await expect(monthlyBtn).toContainText('決済画面へ移動中...');

        // Fire initial-load pageshow (persisted=false) while POST is still in-flight
        await page.evaluate(() => {
          window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: false }));
        });
        await page.evaluate(() => new Promise((r) => setTimeout(r, 80)));

        expect(initialMonthlyAborted, 'Initial pageshow(persisted=false) must NOT abort in-flight POST').toBe(false);
        await expect(monthlyBtn).toBeDisabled();
        await expect(yearlyBtn).toBeDisabled();
        await expect(monthlyBtn).toHaveAttribute('aria-busy', 'true');
        await expect(monthlyBtn).toContainText('決済画面へ移動中...');

        // Release in-flight monthly POST and confirm redirect succeeds cleanly
        releaseInitialMonthly();
        await page.waitForURL('https://checkout.stripe.com/c/pay/cs_test_monthly_initial_pageshow');
        await expect(page.locator('h1')).toHaveText('Mock Stripe Checkout');
        assertNoRuntimeErrors(initialPageshowCollectors, '/ initial pageshow(persisted=false) checkout check');
      } finally {
        page.off('requestfailed', onInitialRequestFailed);
        await page.unroute('**/api/billing/checkout', initialMonthlyHandler);
      }
    } finally {
      initialPageshowCollectors.dispose();
    }

    // 5b. Stale request race guard on pageshow (bfcache restore):
    // Pending monthly POST before pageshow must NEVER override a subsequent yearly selection
    // (tested both with real AbortController abort and with a late-resolving stale monthly promise).
    const raceCollectors = attachRuntimeCollectors(page);
    try {
      await page.goto('/', { waitUntil: 'load' });
      await waitForPageAssetsReady(page);
      await monthlyBtn.scrollIntoViewIfNeeded();
      await raceCollectors.waitForSettledRequests();

      // Install a controlled in-page fetch stub so we can keep the stale monthly response
      // unresolved even after AbortController.abort() and resolve it AFTER yearly is clicked.
      await page.evaluate(() => {
        window.__raceLog = [];
        window.__resolvers = {};
        window.__origFetch = window.fetch;
        window.fetch = (input, init) => {
          const body = init && typeof init.body === 'string' ? JSON.parse(init.body) : {};
          const plan = body.plan || 'unknown';
          const entry = { plan, aborted: false };
          window.__raceLog.push(entry);
          if (init && init.signal) {
            init.signal.addEventListener('abort', () => {
              entry.aborted = true;
            });
          }
          return new Promise((resolve) => {
            window.__resolvers[plan] = resolve;
          });
        };
      });

      // Click monthly -> stays pending
      await monthlyBtn.click();
      await expect(monthlyBtn).toBeDisabled();
      await expect(monthlyBtn).toHaveAttribute('aria-busy', 'true');

      // Simulate bfcache return via pageshow(persisted=true)
      await page.evaluate(() => {
        window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
      });
      await expect(monthlyBtn).toBeEnabled();
      await expect(yearlyBtn).toBeEnabled();
      await expect(monthlyBtn).toHaveAttribute('aria-busy', 'false');
      await expect(monthlyBtn).toContainText('月額2,980円で30日間無料開始');

      // Verify old monthly AbortController received abort signal
      const monthlyAborted = await page.evaluate(() => window.__raceLog[0]?.aborted === true);
      expect(monthlyAborted, 'pageshow must abort pending monthly AbortController').toBe(true);

      // Now click yearly -> yearly is in-flight
      await yearlyBtn.click();
      await expect(yearlyBtn).toBeDisabled();
      await expect(yearlyBtn).toHaveAttribute('aria-busy', 'true');
      await expect(yearlyBtn).toContainText('決済画面へ移動中...');

      // Late stale monthly response resolves while yearly is still in-flight:
      // must be completely ignored (no redirect to monthly, yearly stays busy & locked)
      await page.evaluate(() => {
        window.__resolvers.monthly(
          new Response(
            JSON.stringify({
              url: 'https://checkout.stripe.com/c/pay/cs_test_stale_monthly_ignored',
              sessionId: 'cs_test_stale_monthly_ignored',
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          ),
        );
      });
      // Give microtasks time to flush and confirm stale monthly response did nothing
      await page.evaluate(() => new Promise((r) => setTimeout(r, 100)));
      expect(new URL(page.url()).pathname, 'Stale monthly response must not navigate away').toBe('/');
      await expect(yearlyBtn).toBeDisabled();
      await expect(yearlyBtn).toHaveAttribute('aria-busy', 'true');
      await expect(errorBox).toBeHidden();

      // Now yearly resolves -> must navigate to yearly checkout URL
      await page.evaluate(() => {
        window.__resolvers.yearly(
          new Response(
            JSON.stringify({
              url: 'https://checkout.stripe.com/c/pay/cs_test_yearly_after_pageshow',
              sessionId: 'cs_test_yearly_after_pageshow',
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          ),
        );
      });
      await page.waitForURL('https://checkout.stripe.com/c/pay/cs_test_yearly_after_pageshow');
      await expect(page.locator('h1')).toHaveText('Mock Stripe Checkout');
      assertNoRuntimeErrors(raceCollectors, '/ pageshow stale-request race check');
    } finally {
      raceCollectors.dispose();
    }

    // 6. Successful Monthly & Yearly redirects to checkout.stripe.com + bfcache (pageshow) recovery
    const successCollectors = attachRuntimeCollectors(page);
    const checkoutPlansSeen = [];
    const checkoutSuccessHandler = async (route) => {
      const body = route.request().postDataJSON();
      const plan = body?.plan;
      checkoutPlansSeen.push(plan);
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          url: `https://checkout.stripe.com/c/pay/cs_test_${plan}_e2e_1234`,
          sessionId: `cs_test_${plan}_e2e_1234`,
        }),
      });
    };

    await page.route('**/api/billing/checkout', checkoutSuccessHandler);
    try {
      await page.goto('/', { waitUntil: 'load' });
      await waitForPageAssetsReady(page);
      await monthlyBtn.scrollIntoViewIfNeeded();
      await successCollectors.waitForSettledRequests();

      // Monthly checkout redirect
      await monthlyBtn.click();
      await page.waitForURL('https://checkout.stripe.com/c/pay/cs_test_monthly_e2e_1234');
      await expect(page.locator('h1')).toHaveText('Mock Stripe Checkout');

      // Return to / and verify bfcache pageshow event resets loading state cleanly
      await page.goto('/', { waitUntil: 'load' });
      await waitForPageAssetsReady(page);
      await page.evaluate(() => {
        const monthly = document.querySelector('button[data-billing-plan="monthly"]');
        const label = monthly?.querySelector('[data-billing-btn-label]');
        if (monthly && label) {
          monthly.disabled = true;
          monthly.setAttribute('aria-busy', 'true');
          monthly.classList.add('is-loading');
          label.textContent = '決済画面へ移動中...';
        }
        window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
      });
      await expect(monthlyBtn).toBeEnabled();
      await expect(monthlyBtn).toHaveAttribute('aria-busy', 'false');
      await expect(monthlyBtn).toContainText('月額2,980円で30日間無料開始');

      // Both external hooks may themselves throw before doing any work.
      await page.evaluate(() => {
        const fail = () => { throw new Error('broken analytics hook'); };
        window.__akiumeAnalytics = { trackTrial: fail, rememberCheckoutPlan: fail };
      });
      // Yearly checkout redirect
      await yearlyBtn.scrollIntoViewIfNeeded();
      await successCollectors.waitForSettledRequests();
      await yearlyBtn.click();
      await page.waitForURL('https://checkout.stripe.com/c/pay/cs_test_yearly_e2e_1234');
      await expect(page.locator('h1')).toHaveText('Mock Stripe Checkout');

      expect(checkoutPlansSeen).toEqual(['monthly', 'yearly']);
      assertNoRuntimeErrors(successCollectors, '/ Stripe Checkout redirect flow');
    } finally {
      successCollectors.dispose();
      await page.unroute('**/api/billing/checkout', checkoutSuccessHandler);
      await page.unroute('https://checkout.stripe.com/**', mockedCheckoutPages);
    }
  });
});
