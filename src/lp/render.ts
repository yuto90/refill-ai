import type {
  AssuranceIconKey,
  FlowStepItem,
  LpContent,
  RichText,
  StepScreenConfig,
  TimelineSlot,
} from './content.js';

export const ALLOWED_LP_ASSETS = Object.freeze({
  'styles.css': 'text/css; charset=utf-8',
  'lp.js': 'text/javascript; charset=utf-8',
  'og-image.png': 'image/png',
  'favicon.svg': 'image/svg+xml',
  'illust-worry.jpg': 'image/jpeg',
  'illust-happy.jpg': 'image/jpeg',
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
  'https://fonts.googleapis.com/css2?family=Noto+Sans+JP:wght@400;500;700&display=swap';

const SVG_LOGO_MARK =
  '<svg class="lp-logo-mark" width="24" height="24" viewBox="0 0 28 28" fill="none" aria-hidden="true">'
  + '<path d="M9.5 22.5L18.5 5.5" stroke="#1A1A1A" stroke-width="3.2" stroke-linecap="round"/>'
  + '<circle cx="6" cy="9" r="2.7" fill="#06C755"/>'
  + '<circle cx="21.5" cy="9" r="2.5" fill="#00A2DE"/>'
  + '<circle cx="7" cy="19.5" r="2.3" fill="#E7316E"/>'
  + '<circle cx="21.5" cy="19.5" r="2.7" fill="#F6AC0E"/>'
  + '</svg>';

const SVG_ARROW_RIGHT =
  '<svg class="lp-arrow-icon" width="18" height="14" viewBox="0 0 18 14" fill="none" aria-hidden="true">'
  + '<path d="M1.5 7H16.5M16.5 7L11 1.75M16.5 7L11 12.25" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>'
  + '</svg>';

const SVG_CHECK_CIRCLE =
  '<svg class="lp-check-icon" width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">'
  + '<circle cx="8" cy="8" r="8" fill="#06C755"/>'
  + '<path d="M4.6 8.2L7 10.5L11.6 5.6" stroke="#FFFFFF" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>'
  + '</svg>';

const SVG_STEP_RAIL_CHECK =
  '<svg width="14" height="14" viewBox="0 0 14 14" fill="none" aria-hidden="true">'
  + '<path d="M3 7.2L5.8 10L11 4.4" stroke="#FFFFFF" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>'
  + '</svg>';

const SVG_LINE_BUBBLE =
  '<svg class="lp-line-icon" width="30" height="30" viewBox="0 0 28 28" fill="none" aria-hidden="true">'
  + '<circle cx="14" cy="14" r="14" fill="#06C755"/>'
  + '<path d="M14 7.4C9.9 7.4 6.7 10 6.7 13.2C6.7 15.2 8 17 10.1 18L9.5 20.5C9.4 20.9 9.8 21.2 10.2 21L13.1 19.2C13.4 19.2 13.7 19.2 14 19.2C18.1 19.2 21.3 16.6 21.3 13.3C21.3 10 18.1 7.4 14 7.4Z" fill="#FFFFFF"/>'
  + '<circle cx="11.2" cy="13.2" r="1.1" fill="#06C755"/>'
  + '<circle cx="14" cy="13.2" r="1.1" fill="#06C755"/>'
  + '<circle cx="16.8" cy="13.2" r="1.1" fill="#06C755"/>'
  + '</svg>';

const SVG_AVATAR_ICON =
  '<svg class="lp-avatar-icon" width="28" height="28" viewBox="0 0 28 28" fill="none" aria-hidden="true">'
  + '<circle cx="14" cy="14" r="14" fill="#FCE7F3"/>'
  + '<circle cx="14" cy="11" r="4.2" fill="#E7316E" fill-opacity="0.72"/>'
  + '<path d="M7.5 22.5C8.5 18.8 11 17 14 17C17 17 19.5 18.8 20.5 22.5" fill="#E7316E" fill-opacity="0.72"/>'
  + '</svg>';

const ASSURANCE_ICONS: Record<AssuranceIconKey, string> = {
  clock:
    '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" aria-hidden="true">'
    + '<circle cx="12" cy="12" r="9" stroke="currentColor" stroke-width="2"/>'
    + '<path d="M12 7.5V12L15 14" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>'
    + '</svg>',
  shield:
    '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" aria-hidden="true">'
    + '<path d="M12 3L19 6V11.5C19 16.2 16 19.7 12 21C8 19.7 5 16.2 5 11.5V6L12 3Z" stroke="currentColor" stroke-width="2" stroke-linejoin="round"/>'
    + '<path d="M8.8 12.2L11 14.4L15.4 9.8" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>'
    + '</svg>',
  sync:
    '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" aria-hidden="true">'
    + '<path d="M7 9H17L14.2 6.2M17 15H7L9.8 17.8" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>'
    + '</svg>',
  unlink:
    '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" aria-hidden="true">'
    + '<path d="M4 7H20M9 7V5C9 4.4 9.4 4 10 4H14C14.6 4 15 4.4 15 5V7M6.5 7L7.5 19C7.6 19.6 8 20 8.6 20H15.4C16 20 16.4 19.6 16.5 19L17.5 7" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>'
    + '<path d="M10.5 11V16M13.5 11V16" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>'
    + '</svg>',
};

const SVG_HERO_GEOMETRY =
  '<svg class="lp-hero-geo" viewBox="0 0 1440 600" fill="none" preserveAspectRatio="xMidYMid slice" aria-hidden="true">'
  + '<circle cx="1392" cy="22" r="120" stroke="#F6AC0E" stroke-width="4.5"/>'
  + '<circle cx="38" cy="576" r="114" stroke="#F6AC0E" stroke-width="4.5"/>'
  + '<circle cx="222" cy="68" r="24" stroke="#C5D2E0" stroke-width="1.8" stroke-dasharray="5 5"/>'
  + '<circle cx="848" cy="456" r="32" stroke="#C5D2E0" stroke-width="1.8" stroke-dasharray="5 5"/>'
  + '<polygon points="78,158 98,170 78,182" stroke="#00A2DE" stroke-width="2" fill="none"/>'
  + '<polygon points="710,114 730,125 710,137" fill="#00A2DE"/>'
  + '<polygon points="210,502 228,492 228,514" fill="#00A2DE"/>'
  + '<polygon points="1312,214 1332,226 1312,238" stroke="#06C755" stroke-width="2" fill="none"/>'
  + '<circle cx="672" cy="494" r="5" fill="#E7316E" fill-opacity="0.72"/>'
  + '<circle cx="1292" cy="436" r="5.5" fill="#00A2DE" fill-opacity="0.4"/>'
  + '</svg>';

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
  pendingLabel: string;
  ariaSuffix: string;
  className: string;
  iconSvg?: string;
}): string {
  if (params.consultFormUrl) {
    const ariaLabel = escapeHtml(`${params.label}${params.ariaSuffix}`);
    const icon = params.iconSvg ?? '';
    return `<a class="${params.className}" href="${escapeHtml(params.consultFormUrl)}" target="_blank" rel="noopener noreferrer" aria-label="${ariaLabel}" data-cta="${params.slot}" data-cta-state="active"><span>${escapeHtml(params.label)}</span>${icon}</a>`;
  }
  return `<button type="button" class="${params.className} lp-btn-pending" disabled aria-disabled="true" data-cta="${params.slot}" data-cta-state="pending">${escapeHtml(params.pendingLabel)}</button>`;
}

function renderTimelineRows(slots: readonly TimelineSlot[], compact: boolean): string {
  const rowClass = compact ? 'lp-tl-row lp-tl-row-compact' : 'lp-tl-row';
  return slots
    .map((slot) => {
      const highlightClass = slot.highlighted ? ' is-highlighted' : '';
      const markerHtml = slot.highlighted
        ? `<span class="lp-tl-marker lp-tl-marker-check" aria-hidden="true">${SVG_CHECK_CIRCLE}</span>`
        : '<span class="lp-tl-marker lp-tl-marker-dot" aria-hidden="true"></span>';
      return [
        `<li class="${rowClass}${highlightClass}">`,
        `  ${markerHtml}`,
        `  <span class="lp-tl-time">${escapeHtml(slot.time)}</span>`,
        `  <span class="lp-tl-status">${escapeHtml(slot.status)}</span>`,
        '</li>',
      ].join('\n');
    })
    .join('\n');
}

function renderHeroVisual(content: LpContent): string {
  const visual = content.hero.visual;
  return [
    `<aside class="lp-hero-phone-stage" aria-label="${escapeHtml(visual.ariaLabel)}">`,
    '  <div class="lp-phone-shell lp-phone-hero">',
    '    <div class="lp-phone-screen-bg">',
    '      <div class="lp-phone-status-bar" aria-hidden="true"></div>',
    '      <div class="lp-phone-app-header" aria-hidden="true"></div>',
    '    </div>',
    '    <div class="lp-pop-card lp-pop-chat">',
    `      <div class="lp-pop-chat-icon">${SVG_LINE_BUBBLE}</div>`,
    '      <div class="lp-pop-chat-body">',
    `        <p class="lp-pop-chat-text"><span>${escapeHtml(visual.chatLine1)}</span><span>${escapeHtml(visual.chatLine2)}</span></p>`,
    `        <span class="lp-mock-btn lp-mock-btn-emerald" aria-hidden="true">${escapeHtml(visual.chatActionLabel)}</span>`,
    '      </div>',
    '    </div>',
    '    <div class="lp-pop-card lp-pop-approval">',
    '      <div class="lp-pop-approval-head">',
    `        ${SVG_AVATAR_ICON}`,
    `        <p class="lp-pop-approval-customer">${escapeHtml(visual.approvalCustomer)}</p>`,
    '      </div>',
    '      <div class="lp-pop-approval-actions" aria-hidden="true">',
    `        <span class="lp-mock-btn lp-mock-btn-emerald">${escapeHtml(visual.approvalApproveLabel)}</span>`,
    `        <span class="lp-mock-btn lp-mock-btn-muted">${escapeHtml(visual.approvalPassLabel)}</span>`,
    '      </div>',
    '    </div>',
    '    <div class="lp-pop-card lp-pop-timeline">',
    `      <p class="lp-pop-timeline-title">${escapeHtml(visual.timelineHeading)}</p>`,
    '      <ol class="lp-tl-list">',
    renderTimelineRows(visual.timeline, false),
    '      </ol>',
    '    </div>',
    '  </div>',
    '</aside>',
  ].join('\n');
}

function renderStepScreen(screen: StepScreenConfig): string {
  if (screen.variant === 'setup') {
    const fieldsHtml = screen.fields
      .map(
        (field) => [
          '<div class="lp-step-field">',
          `  <span class="lp-step-field-label">${escapeHtml(field.label)}</span>`,
          `  <span class="lp-step-field-value">${escapeHtml(field.value)}</span>`,
          '</div>',
        ].join('\n'),
      )
      .join('\n');

    return [
      '<div class="lp-step-ui lp-step-ui-setup">',
      `  <p class="lp-step-ui-title">${escapeHtml(screen.title)}</p>`,
      '  <div class="lp-step-fields">',
      fieldsHtml,
      '  </div>',
      `  <span class="lp-mock-btn lp-mock-btn-emerald lp-mock-btn-full" aria-hidden="true">${escapeHtml(screen.actionLabel)}</span>`,
      '</div>',
    ].join('\n');
  }

  if (screen.variant === 'approval') {
    return [
      '<div class="lp-step-ui lp-step-ui-approval">',
      `  <p class="lp-step-ui-title">${escapeHtml(screen.title)}</p>`,
      `  <p class="lp-step-applicant">${escapeHtml(screen.applicantLine)}</p>`,
      '  <div class="lp-pop-approval-actions" aria-hidden="true">',
      `    <span class="lp-mock-btn lp-mock-btn-emerald">${escapeHtml(screen.approveLabel)}</span>`,
      `    <span class="lp-mock-btn lp-mock-btn-muted">${escapeHtml(screen.passLabel)}</span>`,
      '  </div>',
      '</div>',
    ].join('\n');
  }

  return [
    '<div class="lp-step-ui lp-step-ui-timeline">',
    '  <ol class="lp-tl-list lp-tl-list-step">',
    renderTimelineRows(screen.timeline, true),
    '  </ol>',
    '</div>',
  ].join('\n');
}

function renderStepCard(step: FlowStepItem, index: number): string {
  return [
    `<article class="lp-step-card" data-step-index="${index}">`,
    '  <div class="lp-step-rail" aria-hidden="true">',
    `    <span class="lp-step-rail-node">${SVG_STEP_RAIL_CHECK}</span>`,
    '    <span class="lp-step-rail-line"></span>',
    '  </div>',
    '  <div class="lp-step-card-inner">',
    '    <div class="lp-step-visual-card">',
    `      <div class="lp-step-phone-frame lp-step-phone-${step.screen.variant}">`,
    '        <div class="lp-step-phone-screen" aria-hidden="true">',
    '          <div class="lp-step-phone-notch"></div>',
    '          <div class="lp-step-phone-top"></div>',
    '        </div>',
    renderStepScreen(step.screen),
    '      </div>',
    '    </div>',
    '    <div class="lp-step-copy">',
    `      <span class="lp-step-mobile-label" aria-hidden="true">${escapeHtml(step.mobileBadgeLabel)}</span>`,
    '      <h3 class="lp-step-heading">',
    `        <span class="lp-step-num">${escapeHtml(step.number)}</span>`,
    `        <span class="lp-step-title">${escapeHtml(step.title)}</span>`,
    '      </h3>',
    `      <p class="lp-step-body">${escapeHtml(step.body)}</p>`,
    '    </div>',
    '  </div>',
    '</article>',
  ].join('\n');
}

function renderDemoMediaBlock(content: LpContent, demoMedia: ResolvedDemoMedia): string {
  if (demoMedia.mode === 'video') {
    const posterAttr = demoMedia.poster ? ` poster="${escapeHtml(demoMedia.poster)}"` : '';
    return [
      `<figure class="lp-demo-stage" data-demo-mode="video" aria-label="${escapeHtml(content.ui.flowStageAriaLabel)}">`,
      '  <div class="lp-demo-media-wrap">',
      `    <video class="lp-demo-video" src="${escapeHtml(demoMedia.src)}"${posterAttr} autoplay muted loop playsinline preload="metadata" width="720" height="540" aria-label="${escapeHtml(demoMedia.alt)}"></video>`,
      '  </div>',
      '  <div class="lp-demo-footer">',
      `    <figcaption class="lp-demo-caption">${escapeHtml(demoMedia.caption)}</figcaption>`,
      `    <button type="button" class="lp-demo-zoom-btn" data-demo-zoom="video" data-demo-src="${escapeHtml(demoMedia.src)}" data-demo-alt="${escapeHtml(demoMedia.alt)}">${escapeHtml(content.ui.demoZoomLabel)}</button>`,
      '  </div>',
      '</figure>',
    ].join('\n');
  }

  if (demoMedia.mode === 'gif') {
    return [
      `<figure class="lp-demo-stage" data-demo-mode="gif" aria-label="${escapeHtml(content.ui.flowStageAriaLabel)}">`,
      '  <div class="lp-demo-media-wrap">',
      `    <img class="lp-demo-image" src="${escapeHtml(demoMedia.src)}" alt="${escapeHtml(demoMedia.alt)}" width="720" height="540" loading="lazy" decoding="async">`,
      '  </div>',
      '  <div class="lp-demo-footer">',
      `    <figcaption class="lp-demo-caption">${escapeHtml(demoMedia.caption)}</figcaption>`,
      `    <button type="button" class="lp-demo-zoom-btn" data-demo-zoom="gif" data-demo-src="${escapeHtml(demoMedia.src)}" data-demo-alt="${escapeHtml(demoMedia.alt)}">${escapeHtml(content.ui.demoZoomLabel)}</button>`,
      '  </div>',
      '</figure>',
    ].join('\n');
  }

  return '';
}

function renderReportBarChartSvg(content: LpContent): string {
  const bars = content.report.chartBars;
  const barWidth = 14;
  const gap = 8;
  const chartHeight = 86;
  const baselineY = 92;
  const startX = 6;
  const viewWidth = startX * 2 + bars.length * barWidth + Math.max(0, bars.length - 1) * gap;

  const rects = bars
    .map((bar, index) => {
      const clamped = Math.max(12, Math.min(100, bar.heightPercent));
      const h = Math.round((chartHeight * clamped) / 100);
      const x = startX + index * (barWidth + gap);
      const y = baselineY - h;
      const fill = bar.tone === 'emerald'
        ? 'url(#lp-bar-emerald)'
        : bar.tone === 'cyan'
          ? 'url(#lp-bar-cyan)'
          : 'url(#lp-bar-mint)';
      return `<rect x="${x}" y="${y}" width="${barWidth}" height="${h}" rx="3.5" fill="${fill}"/>`;
    })
    .join('');

  return [
    `<svg class="lp-report-chart-svg" viewBox="0 0 ${viewWidth} 100" role="img" aria-label="${escapeHtml(content.report.chartAriaLabel)}">`,
    '  <defs>',
    '    <linearGradient id="lp-bar-mint" x1="0" y1="0" x2="0" y2="1">',
    '      <stop offset="0%" stop-color="#6EE7B7"/>',
    '      <stop offset="100%" stop-color="#34D399"/>',
    '    </linearGradient>',
    '    <linearGradient id="lp-bar-cyan" x1="0" y1="0" x2="0" y2="1">',
    '      <stop offset="0%" stop-color="#2DD4BF"/>',
    '      <stop offset="100%" stop-color="#00A2DE"/>',
    '    </linearGradient>',
    '    <linearGradient id="lp-bar-emerald" x1="0" y1="0" x2="0" y2="1">',
    '      <stop offset="0%" stop-color="#06C755"/>',
    '      <stop offset="100%" stop-color="#00A2DE"/>',
    '    </linearGradient>',
    '  </defs>',
    `  <line x1="2" y1="30" x2="${viewWidth - 2}" y2="30" stroke="#E2E8F0" stroke-width="1" stroke-dasharray="3 3"/>`,
    `  <line x1="2" y1="60" x2="${viewWidth - 2}" y2="60" stroke="#E2E8F0" stroke-width="1" stroke-dasharray="3 3"/>`,
    `  <line x1="2" y1="${baselineY}" x2="${viewWidth - 2}" y2="${baselineY}" stroke="#CBD5E1" stroke-width="1.2"/>`,
    `  ${rects}`,
    '</svg>',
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
    '  <meta name="theme-color" content="#FFFFFF">',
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
): string {
  const headerCta = renderCtaControl({
    slot: 'header',
    consultFormUrl,
    label: content.cta.headerLabel,
    pendingLabel: content.cta.pendingLabel,
    ariaSuffix: content.cta.externalLinkAriaSuffix,
    className: 'lp-header-cta',
  });

  return [
    '<header class="lp-header" data-lp-header>',
    '  <div class="lp-container lp-header-inner">',
    '    <a class="lp-logo" href="/">',
    `      ${SVG_LOGO_MARK}`,
    `      <span class="lp-logo-name">${escapeHtml(content.brand.name)}</span>`,
    `      <span class="lp-logo-slug">${escapeHtml(content.brand.slug)}</span>`,
    '    </a>',
    `    <nav class="lp-header-nav" aria-label="${escapeHtml(content.ui.headerNavAriaLabel)}">`,
    `      ${headerCta}`,
    '    </nav>',
    '  </div>',
    '</header>',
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
    '<footer class="lp-footer">',
    '  <div class="lp-container lp-footer-inner">',
    '    <div class="lp-footer-brand">',
    `      <span class="lp-footer-name">${escapeHtml(content.footer.serviceName)}</span>`,
    `      <span class="lp-footer-sep" aria-hidden="true">${escapeHtml(content.ui.footerDomainSeparator)}</span>`,
    `      <span class="lp-footer-domain">${escapeHtml(content.footer.publicDomain)}</span>`,
    '    </div>',
    `    <nav class="lp-footer-links" aria-label="${escapeHtml(content.ui.footerNavAriaLabel)}">`,
    topLinkHtml ? `      ${topLinkHtml}` : '',
    `      <a class="lp-footer-link" href="/privacy">${escapeHtml(content.ui.privacyLinkLabel)}</a>`,
    `      ${contactHtml}`,
    '    </nav>',
    `    <p class="lp-footer-copy">${escapeHtml(content.footer.copyright)}</p>`,
    '  </div>',
    '</footer>',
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
    className: 'lp-btn lp-btn-primary',
    iconSvg: SVG_ARROW_RIGHT,
  });

  const finalCtaBtn = renderCtaControl({
    slot: 'final',
    consultFormUrl,
    label: content.cta.finalLabel,
    pendingLabel: content.cta.pendingLabel,
    ariaSuffix: content.cta.externalLinkAriaSuffix,
    className: 'lp-btn lp-btn-primary',
    iconSvg: SVG_ARROW_RIGHT,
  });

  const catchHtml = content.hero.catchLines
    .map((line, idx) => {
      const accentClass = idx === 1 ? ' lp-hero-catch-accent' : '';
      return `<span class="lp-hero-catch-line${accentClass}">${escapeHtml(line)}</span>`;
    })
    .join('');

  const subCopyHtml = content.hero.subCopyLines
    .map((line) => `<span class="lp-line-block">${escapeHtml(line)}</span>`)
    .join('');

  const bridgeHtml = content.empathy.bridgeLines
    .map((line) => `<span class="lp-line-block">${escapeHtml(line)}</span>`)
    .join('');

  const stepsHtml = content.howTo.steps
    .map((step, index) => renderStepCard(step, index))
    .join('\n');

  const demoMediaHtml = renderDemoMediaBlock(content, demoMedia);

  const assurancesHtml = content.report.assurances
    .map(
      (item) => [
        '<article class="lp-assurance-card">',
        `  <span class="lp-assurance-icon" aria-hidden="true">${ASSURANCE_ICONS[item.icon]}</span>`,
        '  <div class="lp-assurance-body">',
        `    <h3 class="lp-assurance-title">${escapeHtml(item.title)}</h3>`,
        `    <p class="lp-assurance-desc">${escapeHtml(item.body)}</p>`,
        '  </div>',
        '</article>',
      ].join('\n'),
    )
    .join('\n');

  const faqItemsHtml = content.faq.items
    .map(
      (item) => [
        '<details class="lp-faq-item">',
        '  <summary class="lp-faq-question">',
        `    <span class="lp-faq-q-mark" aria-hidden="true">${escapeHtml(content.ui.faqQPrefix)}</span>`,
        `    <span class="lp-faq-q-text">${escapeHtml(item.question)}</span>`,
        '    <span class="lp-faq-toggle-icon" aria-hidden="true"></span>',
        '  </summary>',
        '  <div class="lp-faq-answer">',
        `    <span class="lp-faq-a-mark" aria-hidden="true">${escapeHtml(content.ui.faqAPrefix)}</span>`,
        `    <p>${escapeHtml(item.answer)}</p>`,
        '  </div>',
        '</details>',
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
    '    <section class="lp-hero" id="top">',
    `      ${SVG_HERO_GEOMETRY}`,
    '      <div class="lp-container lp-hero-grid">',
    '        <div class="lp-hero-copy">',
    `          <h1 class="lp-hero-title">${catchHtml}</h1>`,
    `          <p class="lp-hero-sub">${subCopyHtml}</p>`,
    '          <div class="lp-cta-block">',
    `            ${heroCta}`,
    `            <p class="lp-cta-note">${escapeHtml(content.hero.ctaNote)}</p>`,
    pendingHintHtml ? `            ${pendingHintHtml}` : '',
    '          </div>',
    '        </div>',
    renderHeroVisual(content),
    '      </div>',
    '    </section>',
    '',
    '    <section class="lp-section lp-surface-white" id="empathy">',
    '      <div class="lp-container lp-center-narrow">',
    `        <h2 class="lp-section-title">${escapeHtml(content.empathy.heading)}</h2>`,
    '        <div class="lp-illust-frame">',
    `          <img class="lp-illust lp-illust-worry" src="${escapeHtml(content.empathy.illustrationPath)}" alt="${escapeHtml(content.empathy.illustrationAlt)}" width="1152" height="864" loading="lazy" decoding="async">`,
    '        </div>',
    `        <p class="lp-empathy-bridge">${bridgeHtml}</p>`,
    '      </div>',
    '    </section>',
    '',
    '    <section class="lp-section lp-surface-gray" id="how-to">',
    '      <div class="lp-container">',
    `        <h2 class="lp-section-title">${escapeHtml(content.howTo.heading)}</h2>`,
    demoMediaHtml ? `        ${demoMediaHtml}` : '',
    `        <div class="lp-steps-grid" data-demo-mode="${demoMedia.mode === 'mock' ? 'mock' : 'steps-summary'}">`,
    stepsHtml,
    '        </div>',
    '      </div>',
    '    </section>',
    '',
    '    <section class="lp-section lp-surface-white" id="report">',
    '      <div class="lp-container">',
    `        <h2 class="lp-section-title">${escapeHtml(content.report.heading)}</h2>`,
    '        <div class="lp-report-showcase">',
    `          <div class="lp-report-phone-wrap" aria-label="${escapeHtml(content.report.phoneAriaLabel)}">`,
    '            <div class="lp-phone-shell lp-phone-report">',
    '              <div class="lp-report-phone-screen">',
    '                <div class="lp-report-phone-notch" aria-hidden="true"></div>',
    '                <div class="lp-step-phone-top lp-report-phone-top" aria-hidden="true"></div>',
    '                <div class="lp-report-card-stage">',
    '                  <div class="lp-report-card">',
    `                    <p class="lp-report-card-title">${escapeHtml(content.report.reportTitle)}</p>`,
    '                    <div class="lp-report-card-body">',
    '                      <div class="lp-report-metrics">',
    '                        <div class="lp-report-metric">',
    `                          <span class="lp-report-metric-label">${escapeHtml(content.report.filledLabel)}</span>`,
    `                          <strong class="lp-report-metric-value">${escapeHtml(content.report.filledValue)}</strong>`,
    '                        </div>',
    '                        <div class="lp-report-metric">',
    `                          <span class="lp-report-metric-label">${escapeHtml(content.report.revenueLabel)}</span>`,
    `                          <strong class="lp-report-metric-value lp-report-metric-revenue">${escapeHtml(content.report.revenueValue)}</strong>`,
    '                        </div>',
    '                      </div>',
    '                      <div class="lp-report-chart">',
    renderReportBarChartSvg(content),
    '                      </div>',
    '                    </div>',
    '                  </div>',
    '                </div>',
    '              </div>',
    '            </div>',
    '          </div>',
    '          <figure class="lp-report-illust-wrap">',
    `            <img class="lp-illust lp-illust-happy" src="${escapeHtml(content.report.illustrationPath)}" alt="${escapeHtml(content.report.illustrationAlt)}" width="1152" height="864" loading="lazy" decoding="async">`,
    `            <figcaption class="lp-report-caption">${escapeHtml(content.report.illustrationCaption)}</figcaption>`,
    '          </figure>',
    '        </div>',
    '        <div class="lp-assurances-grid">',
    assurancesHtml,
    '        </div>',
    '      </div>',
    '    </section>',
    '',
    '    <section class="lp-section lp-surface-gray" id="pricing">',
    '      <div class="lp-container">',
    `        <h2 class="lp-section-title">${escapeHtml(content.pricing.heading)}</h2>`,
    `        <p class="lp-section-lead">${escapeHtml(content.pricing.lead)}</p>`,
    '        <div class="lp-pricing-grid">',
    '          <article class="lp-plan-card lp-plan-monitor" data-pricing-plan="monitor">',
    '            <div class="lp-plan-accent-bar" aria-hidden="true"></div>',
    `            <h3 class="lp-plan-name">${escapeHtml(content.pricing.monitor.name)}</h3>`,
    `            <p class="lp-plan-offer">${escapeHtml(content.pricing.monitor.offerHeadline)}</p>`,
    `            <p class="lp-plan-note">${escapeHtml(content.pricing.monitor.noteLine1)}</p>`,
    `            <p class="lp-plan-note lp-plan-note-highlight">${renderRichText(content.pricing.monitor.noteLine2)}</p>`,
    '          </article>',
    '          <article class="lp-plan-card lp-plan-standard" data-pricing-plan="standard">',
    `            <h3 class="lp-plan-name">${escapeHtml(content.pricing.standard.name)}</h3>`,
    '            <p class="lp-plan-price">',
    `              <span class="lp-price-prefix">${escapeHtml(content.pricing.standard.pricePrefix)}</span>`,
    `              <strong class="lp-price-amount">${escapeHtml(content.pricing.standard.priceAmount)}</strong>`,
    `              <span class="lp-price-tax">${escapeHtml(content.pricing.standard.priceTax)}</span>`,
    '            </p>',
    `            <p class="lp-plan-note">${escapeHtml(content.pricing.standard.details)}</p>`,
    '          </article>',
    '        </div>',
    '      </div>',
    '    </section>',
    '',
    '    <section class="lp-section lp-surface-white" id="faq">',
    '      <div class="lp-container lp-faq-container">',
    `        <h2 class="lp-section-title">${escapeHtml(content.faq.heading)}</h2>`,
    `        <div class="lp-faq-list" aria-label="${escapeHtml(content.ui.faqListAriaLabel)}">`,
    faqItemsHtml,
    '        </div>',
    '      </div>',
    '    </section>',
    '',
    '    <section class="lp-section lp-section-final" id="consult">',
    '      <div class="lp-container lp-final-inner">',
    `        <h2 class="lp-section-title lp-final-title">${escapeHtml(content.finalCta.heading)}</h2>`,
    `        <p class="lp-final-lead">${escapeHtml(content.finalCta.lead)}</p>`,
    '        <div class="lp-cta-block lp-cta-block-center">',
    `          ${finalCtaBtn}`,
    pendingHintHtml ? `          ${pendingHintHtml}` : '',
    '        </div>',
    '      </div>',
    '    </section>',
    '  </main>',
    renderFooter(content, contact, false),
    '  <dialog class="lp-dialog" id="lp-demo-dialog" aria-labelledby="lp-demo-dialog-title">',
    '    <div class="lp-dialog-panel">',
    '      <div class="lp-dialog-header">',
    `        <h2 class="lp-dialog-title" id="lp-demo-dialog-title">${escapeHtml(content.ui.demoDialogTitle)}</h2>`,
    `        <button type="button" class="lp-dialog-close" data-demo-dialog-close>${escapeHtml(content.ui.demoZoomCloseLabel)}</button>`,
    '      </div>',
    '      <div class="lp-dialog-body" data-demo-dialog-body></div>',
    '    </div>',
    '  </dialog>',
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
        const items = section.bullets.map((b) => `<li class="lp-privacy-item">${escapeHtml(b)}</li>`).join('');
        parts.push(`  <ul class="lp-privacy-list">${items}</ul>`);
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
    renderHeader(content, consultFormUrl),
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
