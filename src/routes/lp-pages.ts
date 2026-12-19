import { readFile } from 'node:fs/promises';
import { relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Hono, type Context } from 'hono';
import { DEFAULT_LP_CONTENT, type LpContent } from '../lp/content.js';
import {
  ALLOWED_LP_ASSETS,
  isAllowedLpAssetName,
  isProdEnv,
  renderLpHtml,
  renderPrivacyHtml,
  renderRobotsTxt,
  renderSignupThanksHtml,
  renderTokushohoHtml,
} from '../lp/render.js';

export { ALLOWED_LP_ASSETS, buildLpContentSecurityPolicy } from '../lp/render.js';
export type { AllowedLpAssetName } from '../lp/render.js';

export interface LpPagesOptions {
  env?: NodeJS.ProcessEnv;
  assetsDir?: string;
  content?: LpContent;
}

const DEFAULT_LP_ASSETS_DIR = fileURLToPath(new URL('../../public/lp', import.meta.url));

export function resolvePublicLpDir(): string {
  return DEFAULT_LP_ASSETS_DIR;
}

function extractRawPathname(url: string): string {
  const withoutOrigin = url.replace(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/?#]*/, '');
  const queryIndex = withoutOrigin.search(/[?#]/);
  return queryIndex === -1 ? withoutOrigin : withoutOrigin.slice(0, queryIndex);
}

function notFoundResponse(c: Context): Response {
  c.header('Cache-Control', 'no-store');
  c.header('X-Content-Type-Options', 'nosniff');
  c.header('Referrer-Policy', 'no-referrer');
  return c.text('Not Found', 404);
}

function applyHtmlSecurityHeaders(c: Context, csp: string): void {
  c.header('Content-Type', 'text/html; charset=utf-8');
  c.header('Cache-Control', 'public, max-age=300');
  c.header('X-Content-Type-Options', 'nosniff');
  c.header('Referrer-Policy', 'strict-origin-when-cross-origin');
  c.header('X-Frame-Options', 'DENY');
  c.header('Content-Security-Policy', csp);
}

export function createLpPagesApp(options: LpPagesOptions = {}) {
  const env = options.env ?? process.env;
  const resolvedAssetsDir = resolve(options.assetsDir ?? DEFAULT_LP_ASSETS_DIR);
  const content = options.content ?? DEFAULT_LP_CONTENT;
  const app = new Hono();

  app.get('/', (c) => {
    const rendered = renderLpHtml({
      content,
      env,
      requestUrl: c.req.url,
      headers: {
        host: c.req.header('host'),
        forwardedHost: c.req.header('x-forwarded-host'),
        forwardedProto: c.req.header('x-forwarded-proto'),
      },
    });
    applyHtmlSecurityHeaders(c, rendered.csp);
    return c.body(rendered.html, 200);
  });

  app.get('/privacy', (c) => {
    const rendered = renderPrivacyHtml({
      content,
      env,
      requestUrl: c.req.url,
      headers: {
        host: c.req.header('host'),
        forwardedHost: c.req.header('x-forwarded-host'),
        forwardedProto: c.req.header('x-forwarded-proto'),
      },
    });
    applyHtmlSecurityHeaders(c, rendered.csp);
    return c.body(rendered.html, 200);
  });

  app.get('/tokushoho', (c) => {
    const rendered = renderTokushohoHtml({
      content,
      env,
      requestUrl: c.req.url,
      headers: {
        host: c.req.header('host'),
        forwardedHost: c.req.header('x-forwarded-host'),
        forwardedProto: c.req.header('x-forwarded-proto'),
      },
    });
    applyHtmlSecurityHeaders(c, rendered.csp);
    return c.body(rendered.html, 200);
  });

  app.get('/signup/thanks', (c) => {
    const rendered = renderSignupThanksHtml({
      content,
      env,
      requestUrl: c.req.url,
      headers: {
        host: c.req.header('host'),
        forwardedHost: c.req.header('x-forwarded-host'),
        forwardedProto: c.req.header('x-forwarded-proto'),
      },
      sessionId: c.req.query('session_id') ?? null,
      plan: c.req.query('plan') ?? null,
      trial: c.req.query('trial') ?? null,
    });
    applyHtmlSecurityHeaders(c, rendered.csp);
    c.header('Cache-Control', 'no-store');
    c.header('X-Robots-Tag', 'noindex, nofollow');
    return c.body(rendered.html, 200);
  });

  app.get('/robots.txt', (c) => {
    c.header('Content-Type', 'text/plain; charset=utf-8');
    c.header('Cache-Control', 'public, max-age=300');
    c.header('X-Content-Type-Options', 'nosniff');
    c.header('Referrer-Policy', 'strict-origin-when-cross-origin');
    return c.body(renderRobotsTxt(isProdEnv(env)), 200);
  });

  app.get('/lp/assets', (c) => notFoundResponse(c));

  app.get('/lp/assets/*', async (c) => {
    const rawPathname = extractRawPathname(c.req.url);
    const prefix = '/lp/assets/';
    if (!rawPathname.startsWith(prefix)) {
      return notFoundResponse(c);
    }

    const rawRemainder = rawPathname.slice(prefix.length);
    if (
      rawRemainder.length === 0 ||
      rawRemainder.includes('/') ||
      rawRemainder.includes('\\') ||
      rawRemainder.includes('%') ||
      rawRemainder.includes('..') ||
      !isAllowedLpAssetName(rawRemainder)
    ) {
      return notFoundResponse(c);
    }

    const candidatePath = resolve(resolvedAssetsDir, rawRemainder);
    const rel = relative(resolvedAssetsDir, candidatePath);
    if (!rel || rel.startsWith('..') || rel.includes('/') || rel.includes('\\')) {
      return notFoundResponse(c);
    }

    let body: Buffer;
    try {
      body = await readFile(candidatePath);
    } catch {
      return notFoundResponse(c);
    }

    c.header('Content-Type', ALLOWED_LP_ASSETS[rawRemainder]);
    c.header('Cache-Control', 'no-cache');
    c.header('X-Content-Type-Options', 'nosniff');
    c.header('Referrer-Policy', 'strict-origin-when-cross-origin');
    return c.body(new Uint8Array(body), 200);
  });

  app.all('/lp', (c) => notFoundResponse(c));
  app.all('/lp/*', (c) => notFoundResponse(c));
  app.notFound((c) => notFoundResponse(c));

  return app;
}
