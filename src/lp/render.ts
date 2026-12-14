import type {
  FlowStepItem,
  LpContent,
  RichText,
} from './content.js';

export const ALLOWED_LP_ASSETS = Object.freeze({
  'styles.css': 'text/css; charset=utf-8',
  'lp.js': 'text/javascript; charset=utf-8',
  'og-image.png': 'image/png',
  'favicon.svg': 'image/svg+xml',
  'hero-salon.jpg': 'image/jpeg',
  'flow-salon-bg.jpg': 'image/jpeg',
  'rose-marble-bg.jpg': 'image/jpeg',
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

const GOOGLE_FONTS_STYLESHEET_URL =
  'https://fonts.googleapis.com/css2?family=Noto+Sans+JP:wght@400;500;700&family=Shippori+Mincho:wght@500;600;700&display=swap';

const SVG_ARROW_RIGHT =
  '<svg class="lp-arrow-icon" width="28" height="12" viewBox="0 0 28 12" fill="none" aria-hidden="true"><path d="M0 6H26M26 6L21 1.5M26 6L21 10.5" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round"/></svg>';

const SVG_ARROW_UP_RIGHT =
  '<svg class="lp-arrow-ne" width="13" height="13" viewBox="0 0 13 13" fill="none" aria-hidden="true"><path d="M3 10L10 3M10 3H4.5M10 3V8.5" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round"/></svg>';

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
    caption: baseCaption,
    externalOrigin: null,
  };
}

export function resolveSiteBaseUrl(
  env: NodeJS.ProcessEnv,
  requestUrl: string,
  headers?: RenderPageContext['headers'],
): string {
  const fromEnv = parseSafeHttpsUrl(env.LP_SITE_URL) ?? parseSafeHttpsUrl(env.LP_PUBLIC_BASE_URL);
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
    "style-src 'self' https://fonts.googleapis.com",
    `img-src ${imgSources.join(' ')}`,
    `media-src ${mediaSources.join(' ')}`,
    "font-src 'self' https://fonts.gstatic.com",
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
  mobileLabel?: string;
  pendingLabel: string;
  ariaSuffix: string;
  className: string;
  iconSvg: string;
}): string {
  if (params.consultFormUrl) {
    const ariaLabel = escapeHtml(`${params.label}${params.ariaSuffix}`);
    const labelHtml = params.mobileLabel
      ? `<span class="lp-label-desktop">${escapeHtml(params.label)}</span><span class="lp-label-mobile">${escapeHtml(params.mobileLabel)}</span>`
      : `<span>${escapeHtml(params.label)}</span>`;
    return `<a class="${params.className}" href="${escapeHtml(params.consultFormUrl)}" target="_blank" rel="noopener noreferrer" aria-label="${ariaLabel}" data-cta="${params.slot}" data-cta-state="active">${labelHtml}${params.iconSvg}</a>`;
  }
  return `<button type="button" class="${params.className} lp-btn-pending" disabled aria-disabled="true" data-cta="${params.slot}" data-cta-state="pending">${escapeHtml(params.pendingLabel)}</button>`;
}

function renderHeroRefillModule(content: LpContent): string {
  const mod = content.hero.refillModule;
  const timelineHtml = mod.timeline
    .map((slot) => {
      const activeClass = slot.active ? ' is-active' : '';
      const statusHtml = slot.status
        ? `<span class="lp-timeline-status">${escapeHtml(slot.status)}</span>`
        : '';
      return [
        `<li class="lp-timeline-row${activeClass}">`,
        `  <span class="lp-timeline-time">${escapeHtml(slot.time)}</span>`,
        statusHtml ? `  ${statusHtml}` : '',
        `</li>`,
      ].filter(Boolean).join('\n');
    })
    .join('\n');

  return [
    `<aside class="lp-refill-module" aria-label="${escapeHtml(mod.ariaLabel)}">`,
    `  <ol class="lp-timeline">`,
    timelineHtml,
    `  </ol>`,
    `  <div class="lp-refill-divider" aria-hidden="true"></div>`,
    `  <div class="lp-approval-preview">`,
    `    <p class="lp-approval-source">${escapeHtml(mod.sourceLabel)}</p>`,
    `    <p class="lp-approval-customer">${escapeHtml(mod.customerName)}</p>`,
    `    <p class="lp-approval-menu">${escapeHtml(mod.menuDetail)}</p>`,
    `    <div class="lp-approval-actions" aria-hidden="true">`,
    `      <span class="lp-mock-approve">${escapeHtml(mod.approveLabel)}</span>`,
    `      <span class="lp-mock-pass">${escapeHtml(mod.passLabel)}</span>`,
    `    </div>`,
    `  </div>`,
    `</aside>`,
  ].join('\n');
}

function renderFlowPhoneScreen(step: FlowStepItem, index: number, activeIndex: number): string {
  const isActive = index === activeIndex;
  const hiddenAttr = isActive ? '' : ' hidden';
  const activeClass = isActive ? ' is-active' : '';
  const rowsHtml = step.screen.rows
    .map((row) => `<li class="lp-phone-row">${escapeHtml(row)}</li>`)
    .join('\n');

  const actionsHtml = step.screen.secondaryAction
    ? [
        `<div class="lp-phone-actions lp-phone-actions-split" aria-hidden="true">`,
        `  <span class="lp-phone-btn-approve">${escapeHtml(step.screen.primaryAction)}</span>`,
        `  <span class="lp-phone-btn-pass">${escapeHtml(step.screen.secondaryAction)}</span>`,
        `</div>`,
      ].join('\n')
    : [
        `<div class="lp-phone-actions" aria-hidden="true">`,
        `  <span class="lp-phone-btn-approve">${escapeHtml(step.screen.primaryAction)}</span>`,
        `</div>`,
      ].join('\n');

  return [
    `<div class="lp-phone-screen${activeClass}" id="lp-flow-panel-${index}" role="tabpanel" aria-labelledby="lp-flow-tab-${index}" data-flow-panel="${index}"${hiddenAttr}>`,
    `  <div class="lp-phone-topbar">`,
    `    <span class="lp-phone-chevron" aria-hidden="true">&lsaquo;</span>`,
    `    <span class="lp-phone-brand">${escapeHtml(step.screen.appHeader)}</span>`,
    `    <span class="lp-phone-close" aria-hidden="true">&times;</span>`,
    `  </div>`,
    `  <div class="lp-phone-content">`,
    `    <p class="lp-phone-title">${escapeHtml(step.screen.screenTitle)}</p>`,
    `    <ul class="lp-phone-list">`,
    rowsHtml,
    `    </ul>`,
    actionsHtml,
    `  </div>`,
    `</div>`,
  ].join('\n');
}

function renderFlowStage(content: LpContent, demoMedia: ResolvedDemoMedia): string {
  if (demoMedia.mode === 'video') {
    const posterAttr = demoMedia.poster ? ` poster="${escapeHtml(demoMedia.poster)}"` : '';
    return [
      `<figure class="lp-flow-stage lp-flow-stage-media" data-demo-mode="video" aria-label="${escapeHtml(content.ui.flowStageAriaLabel)}">`,
      `  <div class="lp-demo-media-wrap">`,
      `    <video class="lp-demo-video" src="${escapeHtml(demoMedia.src)}"${posterAttr} autoplay muted loop playsinline preload="metadata" width="720" height="540" aria-label="${escapeHtml(demoMedia.alt)}"></video>`,
      `  </div>`,
      `  <div class="lp-demo-footer">`,
      `    <figcaption class="lp-flow-caption">${escapeHtml(demoMedia.caption)}</figcaption>`,
      `    <button type="button" class="lp-demo-zoom-btn" data-demo-zoom="video" data-demo-src="${escapeHtml(demoMedia.src)}" data-demo-alt="${escapeHtml(demoMedia.alt)}">${escapeHtml(content.ui.demoZoomLabel)}</button>`,
      `  </div>`,
      `</figure>`,
    ].join('\n');
  }

  if (demoMedia.mode === 'gif') {
    return [
      `<figure class="lp-flow-stage lp-flow-stage-media" data-demo-mode="gif" aria-label="${escapeHtml(content.ui.flowStageAriaLabel)}">`,
      `  <div class="lp-demo-media-wrap">`,
      `    <img class="lp-demo-image" src="${escapeHtml(demoMedia.src)}" alt="${escapeHtml(demoMedia.alt)}" width="720" height="540" loading="lazy" decoding="async">`,
      `  </div>`,
      `  <div class="lp-demo-footer">`,
      `    <figcaption class="lp-flow-caption">${escapeHtml(demoMedia.caption)}</figcaption>`,
      `    <button type="button" class="lp-demo-zoom-btn" data-demo-zoom="gif" data-demo-src="${escapeHtml(demoMedia.src)}" data-demo-alt="${escapeHtml(demoMedia.alt)}">${escapeHtml(content.ui.demoZoomLabel)}</button>`,
      `  </div>`,
      `</figure>`,
    ].join('\n');
  }

  const activeIndex = Math.min(
    Math.max(0, content.howTo.defaultActiveIndex),
    Math.max(0, content.howTo.steps.length - 1),
  );
  const activeStep = content.howTo.steps[activeIndex];
  const screensHtml = content.howTo.steps
    .map((step, index) => renderFlowPhoneScreen(step, index, activeIndex))
    .join('\n');

  return [
    `<figure class="lp-flow-stage" data-demo-mode="mock" aria-label="${escapeHtml(content.ui.flowStageAriaLabel)}">`,
    `  <img class="lp-flow-bg-photo" src="/lp/assets/flow-salon-bg.jpg" alt="" width="1152" height="864" loading="lazy" decoding="async" aria-hidden="true">`,
    `  <div class="lp-phone-device" data-demo-mock-content>`,
    `    <div class="lp-phone-notch" aria-hidden="true"></div>`,
    screensHtml,
    `  </div>`,
    `  <figcaption class="lp-flow-caption" data-flow-stage-caption>${escapeHtml(activeStep ? activeStep.screen.stageCaption : demoMedia.caption)}</figcaption>`,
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
    '  <meta name="theme-color" content="#FAF4F6">',
    '  <link rel="preconnect" href="https://fonts.googleapis.com">',
    '  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>',
    `  <link rel="stylesheet" href="${GOOGLE_FONTS_STYLESHEET_URL}">`,
    '  <link rel="stylesheet" href="/lp/assets/styles.css">',
  );

  if (includeScript) {
    lines.push('  <script defer src="/lp/assets/lp.js"></script>');
  }

  lines.push('</head>');
  return lines.join('\n');
}

function renderHeader(
  content: LpContent,
  consultFormUrl: string | null,
  variant: 'overlay' | 'solid',
): string {
  const headerCta = renderCtaControl({
    slot: 'header',
    consultFormUrl,
    label: content.cta.headerLabel,
    mobileLabel: content.cta.headerLabelMobile,
    pendingLabel: content.cta.pendingLabel,
    ariaSuffix: content.cta.externalLinkAriaSuffix,
    className: 'lp-header-link',
    iconSvg: SVG_ARROW_UP_RIGHT,
  });

  const headerClass = variant === 'overlay' ? 'lp-header lp-header-overlay' : 'lp-header lp-header-solid';

  return [
    `<header class="${headerClass}" data-lp-header>`,
    `  <div class="lp-container lp-header-inner">`,
    `    <a class="lp-logo" href="/">`,
    `      <span class="lp-logo-name">${escapeHtml(content.brand.name)}</span>`,
    `      <span class="lp-logo-slug">${escapeHtml(content.brand.slug)}</span>`,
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
    `      <p class="lp-footer-wordmark">`,
    `        <span class="lp-footer-name">${escapeHtml(content.footer.serviceName)}</span>`,
    `        <span class="lp-footer-slug">${escapeHtml(content.footer.serviceSlug)}</span>`,
    `      </p>`,
    `      <p class="lp-footer-sub">${escapeHtml(content.footer.subText)}</p>`,
    `      <p class="lp-footer-url">${escapeHtml(content.footer.publicUrl)}</p>`,
    `    </div>`,
    `    <div class="lp-footer-meta">`,
    `      <nav class="lp-footer-links" aria-label="${escapeHtml(content.ui.footerNavAriaLabel)}">`,
    topLinkHtml ? `        ${topLinkHtml}` : '',
    `        <a class="lp-footer-link" href="/privacy">${escapeHtml(content.ui.privacyLinkLabel)}</a>`,
    `        ${contactHtml}`,
    `      </nav>`,
    `      <p class="lp-footer-copy">${escapeHtml(content.footer.copyright)}</p>`,
    `    </div>`,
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
    mobileLabel: content.cta.mainLabelMobile,
    pendingLabel: content.cta.pendingLabel,
    ariaSuffix: content.cta.externalLinkAriaSuffix,
    className: 'lp-btn lp-btn-primary',
    iconSvg: SVG_ARROW_RIGHT,
  });

  const finalCtaBtn = renderCtaControl({
    slot: 'final',
    consultFormUrl,
    label: content.cta.mainLabel,
    mobileLabel: content.cta.mainLabelMobile,
    pendingLabel: content.cta.pendingLabel,
    ariaSuffix: content.cta.externalLinkAriaSuffix,
    className: 'lp-btn lp-btn-light',
    iconSvg: SVG_ARROW_RIGHT,
  });

  const catchHtml = content.hero.catchLines
    .map((line) => `<span class="lp-hero-catch-line">${escapeHtml(line)}</span>`)
    .join('');

  const checklistHtml = content.empathy.checklist
    .map((item) => `<li class="lp-hairline-item">${renderRichText(item)}</li>`)
    .join('\n');

  const keepItemsHtml = content.solution.keepItems
    .map((item) => `<li class="lp-hairline-item">${escapeHtml(item)}</li>`)
    .join('\n');

  const needItemsHtml = content.solution.needItems
    .map((item) => `<li class="lp-hairline-item">${renderRichText(item)}</li>`)
    .join('\n');

  const defaultStepIdx = Math.min(
    Math.max(0, content.howTo.defaultActiveIndex),
    Math.max(0, content.howTo.steps.length - 1),
  );

  const flowStepsHtml = content.howTo.steps
    .map((step, index) => {
      const isActive = index === defaultStepIdx;
      const activeClass = isActive ? ' is-active' : '';
      return [
        `<div class="lp-flow-step${activeClass}" data-flow-step="${index}">`,
        `  <button type="button" class="lp-flow-step-trigger" id="lp-flow-tab-${index}" role="tab" aria-selected="${isActive ? 'true' : 'false'}" aria-controls="lp-flow-panel-${index}" data-flow-step-trigger="${index}" data-flow-caption="${escapeHtml(step.screen.stageCaption)}">`,
        `    <span class="lp-flow-step-num">${escapeHtml(step.number)}</span>`,
        `    <span class="lp-flow-step-title">${escapeHtml(step.title)}</span>`,
        `  </button>`,
        `  <p class="lp-flow-step-body">${escapeHtml(step.body)}</p>`,
        `</div>`,
      ].join('\n');
    })
    .join('\n');

  const safetyItemsHtml = content.safety.items
    .map(
      (item) => [
        `<article class="lp-safety-item">`,
        `  <h3 class="lp-item-title">${escapeHtml(item.title)}</h3>`,
        `  <p class="lp-item-body">${escapeHtml(item.body)}</p>`,
        `</article>`,
      ].join('\n'),
    )
    .join('\n');

  const goodItemsHtml = content.fit.goodItems
    .map((item) => `<li class="lp-hairline-item">${escapeHtml(item)}</li>`)
    .join('\n');

  const notGoodItemsHtml = content.fit.notGoodItems
    .map((item) => `<li class="lp-hairline-item">${escapeHtml(item)}</li>`)
    .join('\n');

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
    .map((req) => `<li class="lp-ordered-item">${renderRichText(req)}</li>`)
    .join('\n');

  const monitorFlowHtml = content.monitor.flowSteps
    .map((step) => `<li class="lp-ordered-item">${renderRichText(step)}</li>`)
    .join('\n');

  const faqItemsHtml = content.faq.items
    .map(
      (item) => [
        `<details class="lp-faq-item">`,
        `  <summary class="lp-faq-question">`,
        `    <span class="lp-faq-q-mark" aria-hidden="true">${escapeHtml(content.ui.faqQPrefix)}</span>`,
        `    <span class="lp-faq-q-text">${escapeHtml(item.question)}</span>`,
        `    <span class="lp-faq-toggle-icon" aria-hidden="true"></span>`,
        `  </summary>`,
        `  <div class="lp-faq-answer">`,
        `    <span class="lp-faq-a-mark" aria-hidden="true">${escapeHtml(content.ui.faqAPrefix)}</span>`,
        `    <p>${escapeHtml(item.answer)}</p>`,
        `  </div>`,
        `</details>`,
      ].join('\n'),
    )
    .join('\n');

  const finalLeadHtml = content.finalCta.leadLines
    .map((line) => `<p class="lp-final-lead-line">${escapeHtml(line)}</p>`)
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
    renderHeader(content, consultFormUrl, 'overlay'),
    '  <main id="main-content">',
    '    <section class="lp-hero" id="top">',
    '      <div class="lp-hero-canvas">',
    `        <img class="lp-hero-photo" src="/lp/assets/hero-salon.jpg" alt="${escapeHtml(content.ui.heroImageAlt)}" width="1344" height="756" fetchpriority="high" decoding="async">`,
    '        <div class="lp-hero-veil" aria-hidden="true"></div>',
    '      </div>',
    '      <div class="lp-container lp-hero-content">',
    '        <div class="lp-hero-copy">',
    `          <h1 class="lp-hero-title">${catchHtml}</h1>`,
    `          <p class="lp-hero-sub">${escapeHtml(content.hero.subCopy)}</p>`,
    '          <div class="lp-cta-block">',
    `            ${heroCta}`,
    `            <p class="lp-cta-note">${escapeHtml(content.hero.ctaNote)}</p>`,
    pendingHintHtml ? `            ${pendingHintHtml}` : '',
    '          </div>',
    '        </div>',
    '        <div class="lp-hero-visual">',
    renderHeroRefillModule(content),
    '        </div>',
    '      </div>',
    '    </section>',
    '',
    '    <section class="lp-section lp-section-marble" id="empathy">',
    '      <div class="lp-container lp-editorial-grid">',
    '        <div class="lp-editorial-lead">',
    `          <h2 class="lp-section-title">${escapeHtml(content.empathy.heading)}</h2>`,
    '        </div>',
    '        <div class="lp-editorial-body">',
    '          <ul class="lp-hairline-list">',
    checklistHtml,
    '          </ul>',
    `          <p class="lp-bridge-statement">${renderRichText(content.empathy.bridge)}</p>`,
    '        </div>',
    '      </div>',
    '    </section>',
    '',
    '    <section class="lp-section lp-section-pearl" id="solution">',
    '      <div class="lp-container">',
    '        <div class="lp-section-intro">',
    `          <h2 class="lp-section-title">${escapeHtml(content.solution.heading)}</h2>`,
    `          <p class="lp-section-desc">${escapeHtml(content.solution.lead)}</p>`,
    '        </div>',
    '        <div class="lp-split-columns">',
    '          <div class="lp-column-group">',
    `            <h3 class="lp-column-heading">${escapeHtml(content.solution.keepTitle)}</h3>`,
    '            <ul class="lp-hairline-list">',
    keepItemsHtml,
    '            </ul>',
    '          </div>',
    '          <div class="lp-column-group">',
    `            <h3 class="lp-column-heading">${escapeHtml(content.solution.needTitle)}</h3>`,
    '            <ul class="lp-hairline-list">',
    needItemsHtml,
    '            </ul>',
    '          </div>',
    '        </div>',
    '      </div>',
    '    </section>',
    '',
    '    <section class="lp-section lp-section-flow" id="how-to">',
    '      <div class="lp-flow-layout">',
    '        <div class="lp-flow-copy">',
    `          <h2 class="lp-section-title">${escapeHtml(content.howTo.heading)}</h2>`,
    `          <div class="lp-flow-steps" role="tablist" aria-orientation="vertical" aria-label="${escapeHtml(content.ui.flowStepsAriaLabel)}">`,
    flowStepsHtml,
    '          </div>',
    '        </div>',
    renderFlowStage(content, demoMedia),
    '      </div>',
    '    </section>',
    '',
    '    <section class="lp-section lp-section-pearl" id="safety">',
    '      <div class="lp-container">',
    '        <div class="lp-section-intro">',
    `          <h2 class="lp-section-title">${escapeHtml(content.safety.heading)}</h2>`,
    '        </div>',
    '        <div class="lp-safety-grid">',
    safetyItemsHtml,
    '        </div>',
    '      </div>',
    '    </section>',
    '',
    '    <section class="lp-section lp-section-marble" id="fit">',
    '      <div class="lp-container">',
    '        <div class="lp-section-intro">',
    `          <h2 class="lp-section-title">${escapeHtml(content.fit.heading)}</h2>`,
    '        </div>',
    '        <div class="lp-split-columns">',
    '          <div class="lp-column-group lp-column-good">',
    `            <h3 class="lp-column-heading">${escapeHtml(content.fit.goodTitle)}</h3>`,
    '            <ul class="lp-hairline-list">',
    goodItemsHtml,
    '            </ul>',
    '          </div>',
    '          <div class="lp-column-group lp-column-not-good">',
    `            <h3 class="lp-column-heading">${escapeHtml(content.fit.notGoodTitle)}</h3>`,
    '            <ul class="lp-hairline-list">',
    notGoodItemsHtml,
    '            </ul>',
    '          </div>',
    '        </div>',
    `        <p class="lp-fit-note">${escapeHtml(content.fit.note)}</p>`,
    '      </div>',
    '    </section>',
    '',
    '    <section class="lp-section lp-section-blush" id="monitor">',
    '      <div class="lp-container">',
    '        <div class="lp-section-intro">',
    '          <h2 class="lp-section-title">',
    `            <span class="lp-title-line">${escapeHtml(content.monitor.headingLine1)}</span>`,
    `            <span class="lp-title-line">${renderRichText(content.monitor.headingLine2)}</span>`,
    '          </h2>',
    '        </div>',
    '        <div class="lp-monitor-summary">',
    `          <h3 class="lp-column-heading">${escapeHtml(content.monitor.detailsTitle)}</h3>`,
    '          <dl class="lp-dl">',
    monitorDetailsHtml,
    '          </dl>',
    '        </div>',
    '        <div class="lp-split-columns lp-monitor-columns">',
    '          <div class="lp-column-group">',
    `            <h3 class="lp-column-heading">${escapeHtml(content.monitor.requestsTitle)}</h3>`,
    '            <ol class="lp-ordered-list">',
    monitorRequestsHtml,
    '            </ol>',
    '          </div>',
    '          <div class="lp-column-group">',
    `            <h3 class="lp-column-heading">${escapeHtml(content.monitor.flowTitle)}</h3>`,
    '            <ol class="lp-ordered-list">',
    monitorFlowHtml,
    '            </ol>',
    '          </div>',
    '        </div>',
    '      </div>',
    '    </section>',
    '',
    '    <section class="lp-section lp-section-pearl" id="faq">',
    '      <div class="lp-container lp-faq-layout">',
    '        <div class="lp-faq-intro">',
    `          <h2 class="lp-section-title">${escapeHtml(content.faq.heading)}</h2>`,
    '        </div>',
    `        <div class="lp-faq-list" aria-label="${escapeHtml(content.ui.faqListAriaLabel)}">`,
    faqItemsHtml,
    '        </div>',
    '      </div>',
    '    </section>',
    '',
    '    <section class="lp-section lp-section-final" id="consult">',
    '      <div class="lp-container lp-final-inner">',
    `        <h2 class="lp-final-title">${escapeHtml(content.finalCta.heading)}</h2>`,
    '        <div class="lp-final-lead">',
    finalLeadHtml,
    '        </div>',
    '        <div class="lp-cta-block lp-cta-block-final">',
    `          ${finalCtaBtn}`,
    `          <p class="lp-cta-note lp-cta-note-final">${escapeHtml(content.finalCta.ctaNote)}</p>`,
    pendingHintHtml ? `          ${pendingHintHtml}` : '',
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
        const items = section.bullets.map((b) => `<li class="lp-hairline-item">${escapeHtml(b)}</li>`).join('');
        parts.push(`  <ul class="lp-hairline-list">${items}</ul>`);
      }
      if (section.includeContactAction) {
        const actionHtml = contact.kind === 'email'
          ? `<p class="lp-privacy-contact">${escapeHtml(content.privacy.contactMailPrefix)}<a class="lp-inline-link" href="${escapeHtml(contact.href)}" data-contact-link="email">${escapeHtml(contact.email)}</a></p>`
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
    renderHeader(content, consultFormUrl, 'solid'),
    '  <main id="main-content" class="lp-privacy-main">',
    '    <div class="lp-container">',
    '      <article class="lp-privacy-article">',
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
    `          <a class="lp-btn lp-btn-outline" href="/">${escapeHtml(content.ui.backToTopLabel)}</a>`,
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
