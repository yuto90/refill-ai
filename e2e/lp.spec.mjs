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
  const responsesByOriginAndPath = new Map();

  const onConsole = (msg) => {
    if (msg.type() === 'error') {
      consoleErrors.push(msg.text());
    }
  };

  const onPageError = (error) => {
    pageErrors.push(error?.message ?? String(error));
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
    const errorText = request.failure()?.errorText ?? 'unknown';
    failedRequests.push(`${request.url()} (${errorText})`);
  };

  page.on('console', onConsole);
  page.on('pageerror', onPageError);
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
    dispose() {
      page.off('console', onConsole);
      page.off('pageerror', onPageError);
      page.off('response', onResponse);
      page.off('requestfailed', onRequestFailed);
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

  // Scroll lazy-loaded images into view so they finish decoding before assertions or screenshots.
  const images = page.locator('img');
  const count = await images.count();
  for (let i = 0; i < count; i += 1) {
    const img = images.nth(i);
    await img.scrollIntoViewIfNeeded();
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

test.describe('LP (/ and /privacy) visual, asset, and UI E2E suite', () => {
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
  });

  test('verifies interactive UI on /: sticky header scroll state, FAQ toggle + aria-expanded sync, and demo zoom dialog', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    const collectors = attachRuntimeCollectors(page);

    const response = await page.goto('/', { waitUntil: 'load' });
    expect(response, '/ must return a response').not.toBeNull();
    expect(response.status(), '/ must return HTTP 200').toBe(200);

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
});
