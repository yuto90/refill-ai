import type {
  DemoMockCard,
  LpContent,
  RichText,
} from './content.js';

export const ALLOWED_LP_ASSETS = Object.freeze({
  'styles.css': 'text/css; charset=utf-8',
  'lp.js': 'text/javascript; charset=utf-8',
  'og-image.png': 'image/png',
  'favicon.svg': 'image/svg+xml',
  'demo.mp4': 'video/mp4',
  'demo.webm': 'video/webm',
  'demo.gif': 'image/gif',
  'demo.webp': 'image/webp',
  'demo-poster.png': 'image/png',
} as const);

export type AllowedLpAssetName = keyof typeof ALLOWED_LP_ASSETS;

export interface ResolvedDemoMedia {
  mode: 'mock' | 'video' | 'gif';
  src: string;
  poster?: string;
  alt: string;
  caption: string;
  externalOrigin: string | null;
}

export type ResolvedContactTarget =
  | { kind: 'email'; email: string; href: string }
  | { kind: 'form'; href: string }
  | { kind: 'pending' };

export interface RenderPageContext {
  content: LpContent;
  env: NodeJS.ProcessEnv;
  requestUrl: string;
  headers?: {
    host?: string | null;
    forwardedHost?: string | null;
    forwardedProto?: string | null;
  };
}

const VALID_HOST_PATTERN = /^[a-zA-Z0-9.-]+(?::\d{1,5})?$/;
const VALID_EMAIL_PATTERN = /^[^\s@<>'"\\]+@[^\s@<>'"\\]+\.[^\s@<>'"\\]+$/;
const VIDEO_EXT_PATTERN = /\.(mp4|webm)$/i;
const IMAGE_EXT_PATTERN = /\.(gif|webp|png|jpe?g)$/i;

export function isAllowedLpAssetName(name: string): name is AllowedLpAssetName {
  return Object.prototype.hasOwnProperty.call(ALLOWED_LP_ASSETS, name);
}

export function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

export function isProdEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.APP_ENV?.trim() === 'prod';
}

export function parseSafeHttpsUrl(raw: string | undefined): URL | null {
  if (typeof raw !== 'string') {
    return null;
  }
  const trimmed = raw.trim();
  if (!trimmed || /[\u0000-\u001f\u007f\s]/.test(trimmed)) {
    return null;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' || !parsed.hostname) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export function resolveConsultFormUrl(
  env: NodeJS.ProcessEnv,
  content: LpContent,
): string | null {
  const fromEnv = parseSafeHttpsUrl(env.LP_CONSULT_FORM_URL);
  if (fromEnv) {
    return fromEnv.toString();
  }
  const fromContent = parseSafeHttpsUrl(content.cta.defaultConsultFormUrl);
  if (fromContent) {
    return fromContent.toString();
  }
  return null;
}

function parseSafeDemoMediaSrc(raw: string | undefined): {
  src: string;
  pathname: string;
  externalOrigin: string | null;
} | null {
  if (typeof raw !== 'string') {
    return null;
  }
  const trimmed = raw.trim();
  if (!trimmed || /[\u0000-\u001f\u007f\s]/.test(trimmed)) {
    return null;
  }

  const assetPrefix = '/lp/assets/';
  if (trimmed.startsWith(assetPrefix)) {
    const remainder = trimmed.slice(assetPrefix.length);
    if (
      remainder.length > 0 &&
      !remainder.includes('/') &&
      !remainder.includes('\\') &&
      !remainder.includes('%') &&
      !remainder.includes('..') &&
      isAllowedLpAssetName(remainder)
    ) {
      return {
        src: `${assetPrefix}${remainder}`,
        pathname: `${assetPrefix}${remainder}`,
        externalOrigin: null,
      };
    }
    return null;
  }

  const parsed = parseSafeHttpsUrl(trimmed);
  if (!parsed) {
    return null;
  }
  return {
    src: parsed.toString(),
    pathname: parsed.pathname,
    externalOrigin: parsed.origin,
  };
}

function inferMediaModeFromPathname(pathname: string): 'video' | 'gif' | null {
  if (VIDEO_EXT_PATTERN.test(pathname)) {
    return 'video';
  }
  if (IMAGE_EXT_PATTERN.test(pathname)) {
    return 'gif';
  }
  return null;
}

export function resolveDemoMedia(
  env: NodeJS.ProcessEnv,
  content: LpContent,
): ResolvedDemoMedia {
  const baseAlt = content.hero.demoMedia.alt;
  const baseCaption = content.hero.demoMedia.caption;

  const envMedia = parseSafeDemoMediaSrc(env.LP_DEMO_MEDIA_URL);
  if (envMedia) {
    const inferredMode = inferMediaModeFromPathname(envMedia.pathname);
    if (inferredMode) {
      return {
        mode: inferredMode,
        src: envMedia.src,
        alt: baseAlt,
        caption: baseCaption,
        externalOrigin: envMedia.externalOrigin,
      };
    }
  }

  if (content.hero.demoMedia.mode === 'video' || content.hero.demoMedia.mode === 'gif') {
    const configured = parseSafeDemoMediaSrc(content.hero.demoMedia.src);
    if (configured) {
      const configuredPoster = parseSafeDemoMediaSrc(content.hero.demoMedia.poster);
      return {
        mode: content.hero.demoMedia.mode,
        src: configured.src,
        ...(configuredPoster && { poster: configuredPoster.src }),
        alt: baseAlt,
        caption: baseCaption,
        externalOrigin: configured.externalOrigin,
      };
    }
  }

  return {
    mode: 'mock',
    src: '',
    alt: baseAlt,
    caption: content.hero.demoMock.caption,
    externalOrigin: null,
  };
}

export function resolveSiteBaseUrl(
  env: NodeJS.ProcessEnv,
  requestUrl: string,
  headers?: RenderPageContext['headers'],
): string {
  const fromEnv = parseSafeHttpsUrl(env.LP_SITE_URL);
  if (fromEnv) {
    const cleanPath = fromEnv.pathname.replace(/\/+$/, '');
    return `${fromEnv.origin}${cleanPath}`;
  }

  const rawProto = headers?.forwardedProto?.split(',')[0]?.trim().toLowerCase();
  const rawHost = (headers?.forwardedHost ?? headers?.host)?.split(',')[0]?.trim();
  if (rawHost && VALID_HOST_PATTERN.test(rawHost)) {
    const proto = rawProto === 'https' || rawProto === 'http'
      ? rawProto
      : requestUrl.startsWith('https://')
        ? 'https'
        : 'http';
    return `${proto}://${rawHost}`;
  }

  try {
    const parsed = new URL(requestUrl);
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
      return parsed.origin;
    }
  } catch {
    // Fallback below
  }
  return 'http://localhost';
}

export function resolveContactTarget(
  env: NodeJS.ProcessEnv,
  consultFormUrl: string | null,
): ResolvedContactTarget {
  const rawEmail = env.LP_CONTACT_EMAIL?.trim();
  if (rawEmail && rawEmail.length <= 254 && VALID_EMAIL_PATTERN.test(rawEmail)) {
    return {
      kind: 'email',
      email: rawEmail,
      href: `mailto:${rawEmail}`,
    };
  }
  if (consultFormUrl) {
    return {
      kind: 'form',
      href: consultFormUrl,
    };
  }
  return { kind: 'pending' };
}

export function buildLpContentSecurityPolicy(demoMedia?: ResolvedDemoMedia): string {
  const imgSources = ["'self'"];
  const mediaSources = ["'self'"];

  if (demoMedia?.externalOrigin) {
    if (demoMedia.mode === 'video') {
      mediaSources.push(demoMedia.externalOrigin);
    } else if (demoMedia.mode === 'gif') {
      imgSources.push(demoMedia.externalOrigin);
    }
  }

  if (demoMedia?.poster) {
    const posterUrl = parseSafeHttpsUrl(demoMedia.poster);
    if (posterUrl && !imgSources.includes(posterUrl.origin)) {
      imgSources.push(posterUrl.origin);
    }
  }

  return [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self'",
    `img-src ${imgSources.join(' ')}`,
    `media-src ${mediaSources.join(' ')}`,
    "font-src 'self'",
    "connect-src 'none'",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join('; ');
}

export function renderRobotsTxt(isProd: boolean): string {
  return isProd
    ? 'User-agent: *\nAllow: /\n'
    : 'User-agent: *\nDisallow: /\n';
}

function renderRichText(segments: RichText): string {
  return segments
    .map((segment) => {
      const escaped = escapeHtml(segment.text);
      return segment.strong ? `<strong>${escaped}</strong>` : escaped;
    })
    .join('');
}

function renderCtaControl(params: {
  slot: 'header' | 'hero' | 'final';
  consultFormUrl: string | null;
  label: string;
  pendingLabel: string;
  ariaSuffix: string;
  className: string;
}): string {
  if (params.consultFormUrl) {
    const ariaLabel = escapeHtml(`${params.label}${params.ariaSuffix}`);
    return `<a class="${params.className}" href="${escapeHtml(params.consultFormUrl)}" target="_blank" rel="noopener noreferrer" aria-label="${ariaLabel}" data-cta="${params.slot}" data-cta-state="active">${escapeHtml(params.label)}</a>`;
  }
  return `<button type="button" class="${params.className} lp-btn-pending" disabled aria-disabled="true" data-cta="${params.slot}" data-cta-state="pending">${escapeHtml(params.pendingLabel)}</button>`;
}

function renderMockPhoneCard(card: DemoMockCard, variant: 'customer' | 'staff'): string {
  const linesHtml = card.messageLines
    .map((line) => `<li>${escapeHtml(line)}</li>`)
    .join('');

  const actionsHtml = card.secondaryAction
    ? `<div class="lp-mock-actions lp-mock-actions-split">
        <span class="lp-mock-btn lp-mock-btn-primary">${escapeHtml(card.primaryAction)}</span>
        <span class="lp-mock-btn lp-mock-btn-secondary">${escapeHtml(card.secondaryAction)}</span>
      </div>`
    : `<div class="lp-mock-actions">
        <span class="lp-mock-btn lp-mock-btn-primary">${escapeHtml(card.primaryAction)}</span>
      </div>`;

  return [
    `<article class="lp-mock-phone lp-mock-phone-${variant}">`,
    `  <div class="lp-mock-phone-top">`,
    `    <span class="lp-mock-badge lp-mock-badge-${variant}">${escapeHtml(card.badge)}</span>`,
    `    <span class="lp-mock-screen-title">${escapeHtml(card.screenTitle)}</span>`,
    `  </div>`,
    `  <div class="lp-mock-chat-body">`,
    `    <div class="lp-mock-card">`,
    `      <p class="lp-mock-card-kicker">${escapeHtml(card.subTitle)}</p>`,
    `      <p class="lp-mock-card-title">${escapeHtml(card.messageTitle)}</p>`,
    `      <ul class="lp-mock-list">${linesHtml}</ul>`,
    `      ${actionsHtml}`,
    `    </div>`,
    `    <p class="lp-mock-status">${escapeHtml(card.statusNote)}</p>`,
    `  </div>`,
    `</article>`,
  ].join('\n');
}

function renderDemoFrame(content: LpContent, demoMedia: ResolvedDemoMedia): string {
  if (demoMedia.mode === 'video') {
    const posterAttr = demoMedia.poster ? ` poster="${escapeHtml(demoMedia.poster)}"` : '';
    return [
      `<figure class="lp-demo-frame" data-demo-mode="video" aria-label="${escapeHtml(content.ui.heroDemoAriaLabel)}">`,
      `  <div class="lp-demo-media-wrap">`,
      `    <video class="lp-demo-video" src="${escapeHtml(demoMedia.src)}"${posterAttr} autoplay muted loop playsinline preload="metadata" width="720" height="480" aria-label="${escapeHtml(demoMedia.alt)}"></video>`,
      `  </div>`,
      `  <div class="lp-demo-footer">`,
      `    <figcaption class="lp-demo-caption">${escapeHtml(demoMedia.caption)}</figcaption>`,
      `    <button type="button" class="lp-demo-zoom-btn" data-demo-zoom="video" data-demo-src="${escapeHtml(demoMedia.src)}" data-demo-alt="${escapeHtml(demoMedia.alt)}">${escapeHtml(content.ui.demoZoomLabel)}</button>`,
      `  </div>`,
      `</figure>`,
    ].join('\n');
  }

  if (demoMedia.mode === 'gif') {
    return [
      `<figure class="lp-demo-frame" data-demo-mode="gif" aria-label="${escapeHtml(content.ui.heroDemoAriaLabel)}">`,
      `  <div class="lp-demo-media-wrap">`,
      `    <img class="lp-demo-image" src="${escapeHtml(demoMedia.src)}" alt="${escapeHtml(demoMedia.alt)}" width="720" height="480" loading="lazy" decoding="async">`,
      `  </div>`,
      `  <div class="lp-demo-footer">`,
      `    <figcaption class="lp-demo-caption">${escapeHtml(demoMedia.caption)}</figcaption>`,
      `    <button type="button" class="lp-demo-zoom-btn" data-demo-zoom="gif" data-demo-src="${escapeHtml(demoMedia.src)}" data-demo-alt="${escapeHtml(demoMedia.alt)}">${escapeHtml(content.ui.demoZoomLabel)}</button>`,
      `  </div>`,
      `</figure>`,
    ].join('\n');
  }

  return [
    `<figure class="lp-demo-frame" data-demo-mode="mock" aria-label="${escapeHtml(content.ui.heroDemoAriaLabel)}">`,
    `  <p class="lp-demo-eyebrow">${escapeHtml(content.hero.demoMock.eyebrow)}</p>`,
    `  <div class="lp-mock-grid" data-demo-mock-content>`,
    renderMockPhoneCard(content.hero.demoMock.customerCard, 'customer'),
    renderMockPhoneCard(content.hero.demoMock.staffCard, 'staff'),
    `  </div>`,
    `  <div class="lp-demo-footer">`,
    `    <figcaption class="lp-demo-caption">${escapeHtml(demoMedia.caption)}</figcaption>`,
    `    <button type="button" class="lp-demo-zoom-btn" data-demo-zoom="mock" data-demo-alt="${escapeHtml(demoMedia.alt)}">${escapeHtml(content.ui.demoZoomLabel)}</button>`,
    `  </div>`,
    `</figure>`,
  ].join('\n');
}

function renderContactLink(
  content: LpContent,
  contact: ResolvedContactTarget,
  className: string,
  label: string,
): string {
  if (contact.kind === 'email') {
    return `<a class="${className}" href="${escapeHtml(contact.href)}" data-contact-link="email">${escapeHtml(label)}</a>`;
  }
  if (contact.kind === 'form') {
    return `<a class="${className}" href="${escapeHtml(contact.href)}" target="_blank" rel="noopener noreferrer" data-contact-link="form">${escapeHtml(label)}</a>`;
  }
  return `<span class="${className} lp-link-pending" aria-disabled="true" data-contact-link="pending">${escapeHtml(content.ui.contactPendingLabel)}</span>`;
}

function renderHead(params: {
  title: string;
  description: string;
  canonicalUrl: string;
  ogImageUrl: string;
  isProd: boolean;
  content: LpContent;
  includeScript: boolean;
}): string {
  const { title, description, canonicalUrl, ogImageUrl, isProd, content, includeScript } = params;
  const lines = [
    '<head>',
    '  <meta charset="utf-8">',
    '  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">',
    `  <title>${escapeHtml(title)}</title>`,
    `  <meta name="description" content="${escapeHtml(description)}">`,
  ];

  if (!isProd) {
    lines.push('  <meta name="robots" content="noindex, nofollow">');
  }

  lines.push(
    `  <link rel="canonical" href="${escapeHtml(canonicalUrl)}">`,
    `  <link rel="icon" type="image/svg+xml" href="${escapeHtml(content.seo.faviconPath)}">`,
    `  <meta property="og:title" content="${escapeHtml(title)}">`,
    `  <meta property="og:description" content="${escapeHtml(description)}">`,
    '  <meta property="og:type" content="website">',
    `  <meta property="og:url" content="${escapeHtml(canonicalUrl)}">`,
    `  <meta property="og:image" content="${escapeHtml(ogImageUrl)}">`,
    `  <meta property="og:image:width" content="${String(content.seo.ogImageWidth)}">`,
    `  <meta property="og:image:height" content="${String(content.seo.ogImageHeight)}">`,
    `  <meta property="og:image:alt" content="${escapeHtml(content.seo.ogImageAlt)}">`,
    `  <meta property="og:site_name" content="${escapeHtml(content.seo.siteName)}">`,
    '  <meta property="og:locale" content="ja_JP">',
    `  <meta name="twitter:card" content="${escapeHtml(content.seo.twitterCard)}">`,
    `  <meta name="twitter:title" content="${escapeHtml(title)}">`,
    `  <meta name="twitter:description" content="${escapeHtml(description)}">`,
    `  <meta name="twitter:image" content="${escapeHtml(ogImageUrl)}">`,
    '  <meta name="theme-color" content="#06c755">',
    '  <link rel="stylesheet" href="/lp/assets/styles.css">',
  );

  if (includeScript) {
    lines.push('  <script defer src="/lp/assets/lp.js"></script>');
  }

  lines.push('</head>');
  return lines.join('\n');
}

function renderHeader(content: LpContent, consultFormUrl: string | null): string {
  const headerCta = renderCtaControl({
    slot: 'header',
    consultFormUrl,
    label: content.cta.headerLabel,
    pendingLabel: content.cta.pendingLabel,
    ariaSuffix: content.cta.externalLinkAriaSuffix,
    className: 'lp-btn lp-btn-header',
  });

  return [
    `<header class="lp-header">`,
    `  <div class="lp-container lp-header-inner">`,
    `    <a class="lp-logo" href="/">`,
    `      <span class="lp-logo-mark" aria-hidden="true">A</span>`,
    `      <span class="lp-logo-text">`,
    `        <span class="lp-logo-name">${escapeHtml(content.brand.name)}</span>`,
    `        <span class="lp-logo-sub">${escapeHtml(content.brand.englishName)}</span>`,
    `      </span>`,
    `    </a>`,
    `    <nav class="lp-header-nav" aria-label="${escapeHtml(content.ui.headerNavAriaLabel)}">`,
    `      ${headerCta}`,
    `    </nav>`,
    `  </div>`,
    `</header>`,
  ].join('\n');
}

function renderFooter(
  content: LpContent,
  contact: ResolvedContactTarget,
  includeTopLink: boolean,
): string {
  const contactHtml = renderContactLink(
    content,
    contact,
    'lp-footer-link',
    content.ui.contactLinkLabel,
  );
  const topLinkHtml = includeTopLink
    ? `<a class="lp-footer-link" href="/">${escapeHtml(content.ui.backToTopLabel)}</a>`
    : '';

  return [
    `<footer class="lp-footer">`,
    `  <div class="lp-container lp-footer-inner">`,
    `    <div class="lp-footer-brand">`,
    `      <p class="lp-footer-name">${escapeHtml(content.footer.serviceName)}</p>`,
    `      <p class="lp-footer-sub">${escapeHtml(content.footer.subText)}</p>`,
    `    </div>`,
    `    <nav class="lp-footer-links" aria-label="${escapeHtml(content.ui.footerNavAriaLabel)}">`,
    topLinkHtml,
    `      <a class="lp-footer-link" href="/privacy">${escapeHtml(content.ui.privacyLinkLabel)}</a>`,
    `      ${contactHtml}`,
    `    </nav>`,
    `    <p class="lp-footer-copy">${escapeHtml(content.footer.copyright)}</p>`,
    `  </div>`,
    `</footer>`,
  ].filter(Boolean).join('\n');
}

export function renderLpHtml(ctx: RenderPageContext): {
  html: string;
  csp: string;
  demoMedia: ResolvedDemoMedia;
  consultFormUrl: string | null;
} {
  const { content, env, requestUrl, headers } = ctx;
  const isProd = isProdEnv(env);
  const siteBase = resolveSiteBaseUrl(env, requestUrl, headers);
  const canonicalUrl = `${siteBase}/`;
  const ogImageUrl = `${siteBase}${content.seo.ogImagePath}`;
  const consultFormUrl = resolveConsultFormUrl(env, content);
  const demoMedia = resolveDemoMedia(env, content);
  const contact = resolveContactTarget(env, consultFormUrl);
  const csp = buildLpContentSecurityPolicy(demoMedia);

  const heroCta = renderCtaControl({
    slot: 'hero',
    consultFormUrl,
    label: content.cta.mainLabel,
    pendingLabel: content.cta.pendingLabel,
    ariaSuffix: content.cta.externalLinkAriaSuffix,
    className: 'lp-btn lp-btn-primary lp-btn-full',
  });

  const finalCtaBtn = renderCtaControl({
    slot: 'final',
    consultFormUrl,
    label: content.cta.mainLabel,
    pendingLabel: content.cta.pendingLabel,
    ariaSuffix: content.cta.externalLinkAriaSuffix,
    className: 'lp-btn lp-btn-primary lp-btn-full',
  });

  const catchHtml = content.hero.catchLines
    .map((line) => `<span class="lp-hero-catch-line">${escapeHtml(line)}</span>`)
    .join('');

  const subCopyHtml = content.hero.subCopyLines
    .map((line) => `<p class="lp-hero-sub-line">${escapeHtml(line)}</p>`)
    .join('');

  const badgesHtml = content.hero.badges
    .map((badge) => `<li class="lp-badge-item">${renderRichText(badge)}</li>`)
    .join('');

  const checklistHtml = content.empathy.checklist
    .map((item) => `<li class="lp-check-item">${renderRichText(item)}</li>`)
    .join('');

  const keepItemsHtml = content.solution.keepItems
    .map((item) => `<li>${escapeHtml(item)}</li>`)
    .join('');

  const needItemsHtml = content.solution.needItems
    .map((item) => `<li>${renderRichText(item)}</li>`)
    .join('');

  const renderSteps = (steps: LpContent['howTo']['customerSteps']) =>
    steps
      .map(
        (step) => [
          `<li class="lp-step-card">`,
          `  <span class="lp-step-num">${escapeHtml(content.ui.stepPrefix)} ${escapeHtml(step.number)}</span>`,
          `  <h4 class="lp-step-title">${escapeHtml(step.title)}</h4>`,
          `  <p class="lp-step-body">${escapeHtml(step.body)}</p>`,
          `</li>`,
        ].join('\n'),
      )
      .join('\n');

  const safetyItemsHtml = content.safety.items
    .map(
      (item) => [
        `<article class="lp-feature-card">`,
        `  <span class="lp-feature-num" aria-hidden="true">${escapeHtml(item.number)}</span>`,
        `  <h3 class="lp-feature-title">${escapeHtml(item.title)}</h3>`,
        `  <p class="lp-feature-body">${escapeHtml(item.body)}</p>`,
        `</article>`,
      ].join('\n'),
    )
    .join('\n');

  const goodItemsHtml = content.fit.goodItems
    .map((item) => `<li>${escapeHtml(item)}</li>`)
    .join('');

  const notGoodItemsHtml = content.fit.notGoodItems
    .map((item) => `<li>${escapeHtml(item)}</li>`)
    .join('');

  const monitorDetailsHtml = content.monitor.details
    .map(
      (detail) => [
        `<div class="lp-dl-row">`,
        `  <dt>${escapeHtml(detail.label)}</dt>`,
        `  <dd>${renderRichText(detail.value)}</dd>`,
        `</div>`,
      ].join('\n'),
    )
    .join('\n');

  const monitorRequestsHtml = content.monitor.requests
    .map((req) => `<li>${renderRichText(req)}</li>`)
    .join('');

  const monitorFlowHtml = content.monitor.flowSteps
    .map((step) => `<li>${escapeHtml(step)}</li>`)
    .join('');

  const faqItemsHtml = content.faq.items
    .map(
      (item) => [
        `<details class="lp-faq-item">`,
        `  <summary class="lp-faq-question">`,
        `    <span class="lp-faq-q-mark" aria-hidden="true">${escapeHtml(content.ui.faqQPrefix)}</span>`,
        `    <span class="lp-faq-q-text">${escapeHtml(item.question)}</span>`,
        `  </summary>`,
        `  <div class="lp-faq-answer">`,
        `    <span class="lp-faq-a-mark" aria-hidden="true">${escapeHtml(content.ui.faqAPrefix)}</span>`,
        `    <p>${escapeHtml(item.answer)}</p>`,
        `  </div>`,
        `</details>`,
      ].join('\n'),
    )
    .join('\n');

  const pendingHintHtml = consultFormUrl
    ? ''
    : `<p class="lp-cta-pending-note">${escapeHtml(content.cta.pendingNote)}</p>`;

  const html = [
    '<!DOCTYPE html>',
    '<html lang="ja">',
    renderHead({
      title: content.seo.lpTitle,
      description: content.seo.lpDescription,
      canonicalUrl,
      ogImageUrl,
      isProd,
      content,
      includeScript: true,
    }),
    '<body>',
    `  <a class="lp-skip-link" href="#main-content">${escapeHtml(content.ui.skipToMain)}</a>`,
    renderHeader(content, consultFormUrl),
    '  <main id="main-content">',
    '    <section class="lp-section lp-hero" id="top">',
    '      <div class="lp-container">',
    `        <h1 class="lp-hero-title">${catchHtml}</h1>`,
    `        <div class="lp-hero-sub">${subCopyHtml}</div>`,
    `        <ul class="lp-badge-list">${badgesHtml}</ul>`,
    '        <div class="lp-cta-block">',
    `          ${heroCta}`,
    `          <p class="lp-cta-note">${escapeHtml(content.hero.ctaNote)}</p>`,
    pendingHintHtml,
    '        </div>',
    renderDemoFrame(content, demoMedia),
    '      </div>',
    '    </section>',
    '',
    '    <section class="lp-section lp-section-alt" id="empathy">',
    '      <div class="lp-container">',
    `        <p class="lp-eyebrow">${escapeHtml(content.empathy.eyebrow)}</p>`,
    `        <h2 class="lp-section-title">${escapeHtml(content.empathy.heading)}</h2>`,
    `        <ul class="lp-check-list">${checklistHtml}</ul>`,
    `        <p class="lp-bridge-box">${renderRichText(content.empathy.bridge)}</p>`,
    '      </div>',
    '    </section>',
    '',
    '    <section class="lp-section" id="solution">',
    '      <div class="lp-container">',
    `        <p class="lp-eyebrow">${escapeHtml(content.solution.eyebrow)}</p>`,
    `        <h2 class="lp-section-title">${escapeHtml(content.solution.heading)}</h2>`,
    '        <div class="lp-two-col">',
    '          <div class="lp-card lp-card-keep">',
    `            <h3 class="lp-card-title">${escapeHtml(content.solution.keepTitle)}</h3>`,
    `            <ul class="lp-bullet-list">${keepItemsHtml}</ul>`,
    '          </div>',
    '          <div class="lp-card lp-card-need">',
    `            <h3 class="lp-card-title">${escapeHtml(content.solution.needTitle)}</h3>`,
    `            <ul class="lp-bullet-list">${needItemsHtml}</ul>`,
    '          </div>',
    '        </div>',
    '      </div>',
    '    </section>',
    '',
    '    <section class="lp-section lp-section-alt" id="how-to">',
    '      <div class="lp-container">',
    `        <p class="lp-eyebrow">${escapeHtml(content.howTo.eyebrow)}</p>`,
    `        <h2 class="lp-section-title">${escapeHtml(content.howTo.heading)}</h2>`,
    '        <div class="lp-role-block">',
    `          <h3 class="lp-role-title lp-role-customer">${escapeHtml(content.howTo.customerTitle)}</h3>`,
    `          <ol class="lp-step-list">${renderSteps(content.howTo.customerSteps)}</ol>`,
    '        </div>',
    '        <div class="lp-role-block">',
    `          <h3 class="lp-role-title lp-role-staff">${escapeHtml(content.howTo.staffTitle)}</h3>`,
    `          <ol class="lp-step-list">${renderSteps(content.howTo.staffSteps)}</ol>`,
    '        </div>',
    '      </div>',
    '    </section>',
    '',
    '    <section class="lp-section" id="safety">',
    '      <div class="lp-container">',
    `        <p class="lp-eyebrow">${escapeHtml(content.safety.eyebrow)}</p>`,
    `        <h2 class="lp-section-title">${escapeHtml(content.safety.heading)}</h2>`,
    `        <div class="lp-feature-grid">${safetyItemsHtml}</div>`,
    '      </div>',
    '    </section>',
    '',
    '    <section class="lp-section lp-section-alt" id="fit">',
    '      <div class="lp-container">',
    `        <p class="lp-eyebrow">${escapeHtml(content.fit.eyebrow)}</p>`,
    `        <h2 class="lp-section-title">${escapeHtml(content.fit.heading)}</h2>`,
    '        <div class="lp-two-col">',
    '          <div class="lp-card lp-card-good">',
    `            <h3 class="lp-card-title">${escapeHtml(content.fit.goodTitle)}</h3>`,
    `            <ul class="lp-bullet-list">${goodItemsHtml}</ul>`,
    '          </div>',
    '          <div class="lp-card lp-card-not-good">',
    `            <h3 class="lp-card-title">${escapeHtml(content.fit.notGoodTitle)}</h3>`,
    `            <ul class="lp-bullet-list">${notGoodItemsHtml}</ul>`,
    '          </div>',
    '        </div>',
    `        <p class="lp-fit-note">${escapeHtml(content.fit.note)}</p>`,
    '      </div>',
    '    </section>',
    '',
    '    <section class="lp-section lp-section-monitor" id="monitor">',
    '      <div class="lp-container">',
    `        <p class="lp-eyebrow">${escapeHtml(content.monitor.eyebrow)}</p>`,
    `        <h2 class="lp-section-title">${renderRichText(content.monitor.heading)}</h2>`,
    '        <div class="lp-card lp-monitor-card">',
    `          <h3 class="lp-card-title">${escapeHtml(content.monitor.detailsTitle)}</h3>`,
    `          <dl class="lp-dl">${monitorDetailsHtml}</dl>`,
    '        </div>',
    '        <div class="lp-two-col">',
    '          <div class="lp-card">',
    `            <h3 class="lp-card-title">${escapeHtml(content.monitor.requestsTitle)}</h3>`,
    `            <ol class="lp-num-list">${monitorRequestsHtml}</ol>`,
    '          </div>',
    '          <div class="lp-card">',
    `            <h3 class="lp-card-title">${escapeHtml(content.monitor.flowTitle)}</h3>`,
    `            <ol class="lp-num-list">${monitorFlowHtml}</ol>`,
    '          </div>',
    '        </div>',
    '      </div>',
    '    </section>',
    '',
    '    <section class="lp-section lp-section-alt" id="faq">',
    '      <div class="lp-container">',
    `        <p class="lp-eyebrow">${escapeHtml(content.faq.eyebrow)}</p>`,
    `        <h2 class="lp-section-title">${escapeHtml(content.faq.heading)}</h2>`,
    `        <div class="lp-faq-list" aria-label="${escapeHtml(content.ui.faqListAriaLabel)}">${faqItemsHtml}</div>`,
    '      </div>',
    '    </section>',
    '',
    '    <section class="lp-section lp-section-cta" id="consult">',
    '      <div class="lp-container">',
    `        <h2 class="lp-final-title">${escapeHtml(content.finalCta.heading)}</h2>`,
    `        <p class="lp-final-lead">${escapeHtml(content.finalCta.lead)}</p>`,
    '        <div class="lp-cta-block">',
    `          ${finalCtaBtn}`,
    `          <p class="lp-cta-note">${escapeHtml(content.finalCta.ctaNote)}</p>`,
    pendingHintHtml,
    '        </div>',
    '      </div>',
    '    </section>',
    '  </main>',
    renderFooter(content, contact, false),
    `  <dialog class="lp-dialog" id="lp-demo-dialog" aria-labelledby="lp-demo-dialog-title">`,
    `    <div class="lp-dialog-panel">`,
    `      <div class="lp-dialog-header">`,
    `        <h2 class="lp-dialog-title" id="lp-demo-dialog-title">${escapeHtml(content.ui.demoDialogTitle)}</h2>`,
    `        <button type="button" class="lp-dialog-close" data-demo-dialog-close>${escapeHtml(content.ui.demoZoomCloseLabel)}</button>`,
    `      </div>`,
    `      <div class="lp-dialog-body" data-demo-dialog-body></div>`,
    `    </div>`,
    `  </dialog>`,
    '</body>',
    '</html>',
  ].filter(Boolean).join('\n');

  return { html, csp, demoMedia, consultFormUrl };
}

export function renderPrivacyHtml(ctx: RenderPageContext): {
  html: string;
  csp: string;
} {
  const { content, env, requestUrl, headers } = ctx;
  const isProd = isProdEnv(env);
  const siteBase = resolveSiteBaseUrl(env, requestUrl, headers);
  const canonicalUrl = `${siteBase}/privacy`;
  const ogImageUrl = `${siteBase}${content.seo.ogImagePath}`;
  const consultFormUrl = resolveConsultFormUrl(env, content);
  const contact = resolveContactTarget(env, consultFormUrl);
  const csp = buildLpContentSecurityPolicy();

  const sectionsHtml = content.privacy.sections
    .map((section) => {
      const parts: string[] = [
        '<section class="lp-privacy-section">',
        `  <h2>${escapeHtml(section.heading)}</h2>`,
      ];
      if (section.paragraphs) {
        for (const p of section.paragraphs) {
          parts.push(`  <p>${escapeHtml(p)}</p>`);
        }
      }
      if (section.bullets) {
        const items = section.bullets.map((b) => `<li>${escapeHtml(b)}</li>`).join('');
        parts.push(`  <ul class="lp-bullet-list">${items}</ul>`);
      }
      if (section.includeContactAction) {
        const actionHtml = contact.kind === 'email'
          ? `<p class="lp-privacy-contact">${escapeHtml(content.privacy.contactMailPrefix)}<a href="${escapeHtml(contact.href)}" data-contact-link="email">${escapeHtml(contact.email)}</a></p>`
          : `<p class="lp-privacy-contact">${renderContactLink(content, contact, 'lp-inline-link', content.privacy.contactActionLabel)}</p>`;
        parts.push(`  ${actionHtml}`);
      }
      parts.push('</section>');
      return parts.join('\n');
    })
    .join('\n');

  const html = [
    '<!DOCTYPE html>',
    '<html lang="ja">',
    renderHead({
      title: content.seo.privacyTitle,
      description: content.seo.privacyDescription,
      canonicalUrl,
      ogImageUrl,
      isProd,
      content,
      includeScript: false,
    }),
    '<body>',
    `  <a class="lp-skip-link" href="#main-content">${escapeHtml(content.ui.skipToMain)}</a>`,
    renderHeader(content, consultFormUrl),
    '  <main id="main-content" class="lp-privacy-main">',
    '    <div class="lp-container">',
    '      <article class="lp-privacy-article">',
    `        <p class="lp-eyebrow">${escapeHtml(content.privacy.eyebrow)}</p>`,
    `        <h1 class="lp-privacy-title">${escapeHtml(content.privacy.heading)}</h1>`,
    `        <p class="lp-privacy-lead">${escapeHtml(content.privacy.lead)}</p>`,
    '        <div class="lp-privacy-meta">',
    '          <dl class="lp-dl">',
    `            <div class="lp-dl-row"><dt>${escapeHtml(content.privacy.operatorLabel)}</dt><dd>${escapeHtml(content.privacy.operatorName)}</dd></div>`,
    `            <div class="lp-dl-row"><dt>${escapeHtml(content.privacy.effectiveDateLabel)}</dt><dd>${escapeHtml(content.privacy.effectiveDate)}</dd></div>`,
    `            <div class="lp-dl-row"><dt>${escapeHtml(content.privacy.updatedDateLabel)}</dt><dd>${escapeHtml(content.privacy.updatedDate)}</dd></div>`,
    '          </dl>',
    `          <p class="lp-privacy-note">${escapeHtml(content.privacy.operatorNote)}</p>`,
    '        </div>',
    sectionsHtml,
    '        <div class="lp-privacy-back">',
    `          <a class="lp-btn lp-btn-secondary" href="/">${escapeHtml(content.ui.backToTopLabel)}</a>`,
    '        </div>',
    '      </article>',
    '    </div>',
    '  </main>',
    renderFooter(content, contact, true),
    '</body>',
    '</html>',
  ].join('\n');

  return { html, csp };
}
