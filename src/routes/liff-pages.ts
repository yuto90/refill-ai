import { readFile } from 'node:fs/promises';
import { relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Hono, type Context } from 'hono';
import { tryResolveLiffConfig } from '../services/liff-config.js';

export const LIFF_SDK_URL = 'https://static.line-scdn.net/liff/edge/2/sdk.js';

export const ALLOWED_LIFF_ASSETS = Object.freeze({
  'styles.css': 'text/css; charset=utf-8',
  'common.js': 'text/javascript; charset=utf-8',
  'customer.js': 'text/javascript; charset=utf-8',
  'admin.js': 'text/javascript; charset=utf-8',
} as const);

export type AllowedLiffAssetName = keyof typeof ALLOWED_LIFF_ASSETS;

export interface LiffPagesOptions {
  env?: NodeJS.ProcessEnv;
  assetsDir?: string;
}

const DEFAULT_ASSETS_DIR = fileURLToPath(new URL('../../public/liff', import.meta.url));

const LIFF_CSP = [
  "default-src 'self'",
  "script-src 'self' https://static.line-scdn.net",
  "style-src 'self'",
  "img-src 'self' data:",
  "font-src 'self'",
  "connect-src 'self' https://api.line.me https://liffsdk.line-scdn.net https://access.line.me",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

export function resolvePublicLiffDir(): string {
  return DEFAULT_ASSETS_DIR;
}

export function buildLiffContentSecurityPolicy(): string {
  return LIFF_CSP;
}

function escapeHtmlAttr(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

function isAllowedAssetName(name: string): name is AllowedLiffAssetName {
  return Object.prototype.hasOwnProperty.call(ALLOWED_LIFF_ASSETS, name);
}

function extractRawPathname(url: string): string {
  const withoutOrigin = url.replace(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/?#]*/, '');
  const queryIndex = withoutOrigin.search(/[?#]/);
  return queryIndex === -1 ? withoutOrigin : withoutOrigin.slice(0, queryIndex);
}

function resolveLiffTitle(url: string): string {
  const params = new URL(url).searchParams;
  let view = params.get('view');
  const liffState = params.get('liff.state');
  // Match the client route's LIFF redirect fallback when view and tab are absent.
  if (!view && !params.get('tab') && liffState) {
    const queryIndex = liffState.indexOf('?');
    const stateQuery = queryIndex === -1 ? liffState.replace(/^\/+/, '') : liffState.slice(queryIndex + 1);
    view = new URLSearchParams(stateQuery).get('view');
  }
  return view === 'admin' || view === 'admin-review'
    ? 'キャンセル待ち | refill-ai'
    : 'キャンセル待ち | アキウメ';
}

function renderLiffShellHtml(tenantId: string, liffId: string, title: string): string {
  const safeTenantId = escapeHtmlAttr(tenantId);
  const safeLiffId = escapeHtmlAttr(liffId);
  const safeApiBase = escapeHtmlAttr(`/api/liff/${encodeURIComponent(tenantId)}`);

  return [
    '<!DOCTYPE html>',
    '<html lang="ja">',
    '<head>',
    '  <meta charset="utf-8">',
    '  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">',
    '  <meta name="referrer" content="no-referrer">',
    `  <title>${title}</title>`,
    '  <link rel="stylesheet" href="/liff/assets/styles.css">',
    '  <script defer src="' + LIFF_SDK_URL + '"></script>',
    '  <script type="module" src="/liff/assets/common.js"></script>',
    '  <script type="module" src="/liff/assets/customer.js"></script>',
    '  <script type="module" src="/liff/assets/admin.js"></script>',
    '</head>',
    '<body>',
    `  <div id="liff-app" class="app-shell" data-tenant-id="${safeTenantId}" data-liff-id="${safeLiffId}" data-api-base="${safeApiBase}">`,
    '    <main class="container" aria-live="polite">',
    '      <div class="card loading-card">',
    '        <div class="spinner" aria-hidden="true"></div>',
    '        <p class="loading-text">読み込み中...</p>',
    '      </div>',
    '    </main>',
    '  </div>',
    '</body>',
    '</html>',
  ].join('\n');
}

function notFoundResponse(c: Context): Response {
  c.header('Cache-Control', 'no-store');
  c.header('X-Content-Type-Options', 'nosniff');
  c.header('Referrer-Policy', 'no-referrer');
  return c.text('Not Found', 404);
}

export function createLiffPagesApp(options: LiffPagesOptions = {}) {
  const env = options.env ?? process.env;
  const resolvedAssetsDir = resolve(options.assetsDir ?? DEFAULT_ASSETS_DIR);
  const app = new Hono();

  // Explicitly reject bare /liff/assets and any traversal/non-allowlisted paths.
  app.get('/liff/assets', (c) => notFoundResponse(c));

  app.get('/liff/assets/*', async (c) => {
    const rawPathname = extractRawPathname(c.req.url);
    const prefix = '/liff/assets/';
    if (!rawPathname.startsWith(prefix)) {
      return notFoundResponse(c);
    }

    const rawRemainder = rawPathname.slice(prefix.length);
    // Reject empty names, subdirectories, backslashes, dots, or percent-encoded segments.
    if (
      rawRemainder.length === 0 ||
      rawRemainder.includes('/') ||
      rawRemainder.includes('\\') ||
      rawRemainder.includes('%') ||
      rawRemainder.includes('..') ||
      !isAllowedAssetName(rawRemainder)
    ) {
      return notFoundResponse(c);
    }

    const candidatePath = resolve(resolvedAssetsDir, rawRemainder);
    const rel = relative(resolvedAssetsDir, candidatePath);
    if (!rel || rel.startsWith('..') || rel.includes('/') || rel.includes('\\')) {
      return notFoundResponse(c);
    }

    let content: Buffer;
    try {
      content = await readFile(candidatePath);
    } catch {
      return notFoundResponse(c);
    }

    c.header('Content-Type', ALLOWED_LIFF_ASSETS[rawRemainder]);
    c.header('X-Content-Type-Options', 'nosniff');
    c.header('Cache-Control', 'no-cache');
    c.header('Referrer-Policy', 'no-referrer');
    return c.body(new Uint8Array(content), 200);
  });

  app.get('/liff/:tenantId', (c) => {
    const rawPathname = extractRawPathname(c.req.url);
    if (rawPathname.includes('%') || rawPathname.includes('..')) {
      return notFoundResponse(c);
    }

    const tenantId = c.req.param('tenantId');
    const resolved = tryResolveLiffConfig(tenantId, env);
    if (!resolved.ok) {
      if (resolved.kind === 'invalid_tenant' || resolved.kind === 'missing_liff_id') {
        return notFoundResponse(c);
      }
      c.header('Cache-Control', 'no-store');
      c.header('X-Content-Type-Options', 'nosniff');
      c.header('Referrer-Policy', 'no-referrer');
      return c.text('Service Unavailable', 503);
    }

    c.header('Content-Type', 'text/html; charset=utf-8');
    c.header('Cache-Control', 'no-store');
    c.header('X-Content-Type-Options', 'nosniff');
    c.header('Content-Security-Policy', LIFF_CSP);
    c.header('Referrer-Policy', 'no-referrer');
    const title = resolveLiffTitle(c.req.url);
    return c.body(renderLiffShellHtml(resolved.config.tenantId, resolved.config.liffId, title), 200);
  });

  app.all('/liff', (c) => notFoundResponse(c));
  app.all('/liff/*', (c) => notFoundResponse(c));
  app.notFound((c) => notFoundResponse(c));

  return app;
}
