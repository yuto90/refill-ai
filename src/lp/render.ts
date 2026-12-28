import type {
  AssuranceIconKey,
  FlexPointIconKey,
  FlowStepItem,
  LpContent,
  StepScreenConfig,
  TimelineSlot,
} from './content.js';
import { renderBrandSymbolSvg } from './logo.js';
import {
  formatThanksReferenceCode,
  resolveOfficialLineUrl,
  resolveSelfServeCheckoutReadiness,
} from '../services/stripe-billing.js';

export const ALLOWED_LP_ASSETS = Object.freeze({
  'styles.css': 'text/css; charset=utf-8',
  'analytics.js': 'text/javascript; charset=utf-8',
  'lp.js': 'text/javascript; charset=utf-8',
  'og-image.png': 'image/png',
  'favicon.svg': 'image/svg+xml',
  'apple-touch-icon.png': 'image/png',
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
const EMAIL_LOCAL_PART_PATTERN =
  /^[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+)*$/;
const EMAIL_DOMAIN_LABEL_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/;
const EMAIL_TLD_PATTERN = /^(?:[A-Za-z]{2,63}|xn--[A-Za-z0-9-]{1,58}[A-Za-z0-9])$/i;
const VIDEO_EXT_PATTERN = /\.(mp4|webm)$/i;
const IMAGE_EXT_PATTERN = /\.(gif|webp|png|jpe?g)$/i;

const GOOGLE_FONTS_STYLESHEET_URL =
  'https://fonts.googleapis.com/css2?family=Noto+Sans+JP:wght@400;500;700&display=swap';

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

const FLEX_POINT_ICONS: Record<FlexPointIconKey, string> = {
  tap:
    '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" aria-hidden="true">'
    + '<rect x="4" y="4" width="7" height="7" rx="2" stroke="currentColor" stroke-width="2"/>'
    + '<rect x="13" y="4" width="7" height="7" rx="2" fill="currentColor" fill-opacity="0.18" stroke="currentColor" stroke-width="2"/>'
    + '<rect x="4" y="13" width="7" height="7" rx="2" fill="currentColor" fill-opacity="0.18" stroke="currentColor" stroke-width="2"/>'
    + '<rect x="13" y="13" width="7" height="7" rx="2" stroke="currentColor" stroke-width="2"/>'
    + '</svg>',
  priority:
    '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" aria-hidden="true">'
    + '<rect x="4" y="5" width="16" height="15" rx="2.5" stroke="currentColor" stroke-width="2"/>'
    + '<path d="M8 3V6.5M16 3V6.5M4 9.5H20" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>'
    + '<path d="M9 14.5L11 16.5L15.5 12" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>'
    + '</svg>',
  calm:
    '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" aria-hidden="true">'
    + '<path d="M18 15V10.5C18 7.46 15.76 5 12.75 4.58V3.75C12.75 3.34 12.41 3 12 3C11.59 3 11.25 3.34 11.25 3.75V4.58C8.24 5 6 7.46 6 10.5V15L4.5 17H19.5L18 15Z" stroke="currentColor" stroke-width="2" stroke-linejoin="round"/>'
    + '<path d="M9.75 19.25C10.25 20.15 11.06 20.75 12 20.75C12.94 20.75 13.75 20.15 14.25 19.25" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>'
    + '</svg>',
};

const SVG_FLEX_SLOT_CHECK =
  '<svg class="lp-flex-cell-check" width="14" height="14" viewBox="0 0 14 14" fill="none" aria-hidden="true">'
  + '<circle cx="7" cy="7" r="7" fill="#FFFFFF" fill-opacity="0.22"/>'
  + '<path d="M3.8 7.2L6 9.4L10.3 4.8" stroke="#FFFFFF" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"/>'
  + '</svg>';

const SVG_HERO_STAGE_PC =
  '<svg class="lp-hero-bg lp-hero-bg-pc" viewBox="0 0 1440 680" fill="none" preserveAspectRatio="xMidYMid slice" aria-hidden="true">'
  + '<defs>'
  + '<linearGradient id="lp-pc-mint-wash" x1="180" y1="620" x2="1120" y2="80" gradientUnits="userSpaceOnUse">'
  + '<stop offset="0%" stop-color="#D7F9E7" stop-opacity="0.75"/>'
  + '<stop offset="55%" stop-color="#C3F3DC" stop-opacity="0.62"/>'
  + '<stop offset="100%" stop-color="#BEEBFB" stop-opacity="0.5"/>'
  + '</linearGradient>'
  + '<linearGradient id="lp-pc-wave-halo" x1="620" y1="650" x2="1280" y2="40" gradientUnits="userSpaceOnUse">'
  + '<stop offset="0%" stop-color="#6EE7B7" stop-opacity="0.58"/>'
  + '<stop offset="52%" stop-color="#2DD4BF" stop-opacity="0.5"/>'
  + '<stop offset="100%" stop-color="#38BDF8" stop-opacity="0.46"/>'
  + '</linearGradient>'
  + '<linearGradient id="lp-pc-wave-mid" x1="680" y1="640" x2="1380" y2="60" gradientUnits="userSpaceOnUse">'
  + '<stop offset="0%" stop-color="#14D96B" stop-opacity="0.72"/>'
  + '<stop offset="52%" stop-color="#00B894" stop-opacity="0.68"/>'
  + '<stop offset="100%" stop-color="#00A8E8" stop-opacity="0.72"/>'
  + '</linearGradient>'
  + '<linearGradient id="lp-pc-wave-main" x1="760" y1="620" x2="1420" y2="40" gradientUnits="userSpaceOnUse">'
  + '<stop offset="0%" stop-color="#06C755"/>'
  + '<stop offset="46%" stop-color="#04BE7B"/>'
  + '<stop offset="100%" stop-color="#00A6E6"/>'
  + '</linearGradient>'
  + '<linearGradient id="lp-pc-cyan-fold" x1="1040" y1="10" x2="1430" y2="390" gradientUnits="userSpaceOnUse">'
  + '<stop offset="0%" stop-color="#5EEAD4" stop-opacity="0.42"/>'
  + '<stop offset="48%" stop-color="#38BDF8" stop-opacity="0.62"/>'
  + '<stop offset="100%" stop-color="#0284C7" stop-opacity="0.34"/>'
  + '</linearGradient>'
  + '<linearGradient id="lp-pc-emerald-crest" x1="830" y1="660" x2="1440" y2="430" gradientUnits="userSpaceOnUse">'
  + '<stop offset="0%" stop-color="#059B43"/>'
  + '<stop offset="54%" stop-color="#06C755"/>'
  + '<stop offset="100%" stop-color="#10D876"/>'
  + '</linearGradient>'
  + '<linearGradient id="lp-pc-gold-tongue" x1="1215" y1="472" x2="1440" y2="388" gradientUnits="userSpaceOnUse">'
  + '<stop offset="0%" stop-color="#FDE047"/>'
  + '<stop offset="55%" stop-color="#FACC15"/>'
  + '<stop offset="100%" stop-color="#F59E0B"/>'
  + '</linearGradient>'
  + '</defs>'
  + '<g fill="#86EFAC" fill-opacity="0.36">'
  + '<circle cx="64" cy="54" r="2.2"/><circle cx="86" cy="54" r="2.2"/><circle cx="108" cy="54" r="2.2"/><circle cx="130" cy="54" r="2.2"/>'
  + '<circle cx="64" cy="76" r="2.2"/><circle cx="86" cy="76" r="2.2"/><circle cx="108" cy="76" r="2.2"/><circle cx="130" cy="76" r="2.2"/>'
  + '<circle cx="64" cy="98" r="2.2"/><circle cx="86" cy="98" r="2.2"/><circle cx="108" cy="98" r="2.2"/><circle cx="130" cy="98" r="2.2"/>'
  + '</g>'
  + '<path d="M0 518C185 492 360 582 575 552C765 526 842 384 918 214C968 104 1012 36 1054 0H1440V680H0V518Z" fill="url(#lp-pc-mint-wash)"/>'
  + '<path d="M510 680C640 594 748 492 818 350C886 212 928 88 1002 0H1440V680H510Z" fill="url(#lp-pc-wave-halo)"/>'
  + '<path d="M604 680C728 584 818 468 882 324C944 184 982 74 1052 0H1440V680H604Z" fill="url(#lp-pc-wave-mid)"/>'
  + '<path d="M684 680C804 584 882 462 938 318C992 178 1034 72 1102 0H1440V680H684Z" fill="url(#lp-pc-wave-main)"/>'
  + '<path d="M1076 0C1030 122 1058 248 1172 324C1262 384 1358 398 1440 374V0H1076Z" fill="url(#lp-pc-cyan-fold)"/>'
  + '<path d="M1076 0C1030 122 1058 248 1172 324C1262 384 1358 398 1440 374" stroke="#FFFFFF" stroke-opacity="0.34" stroke-width="2"/>'
  + '<path d="M1440 368C1346 380 1258 416 1204 470C1278 486 1364 480 1440 456V368Z" fill="#FEF08A" fill-opacity="0.45"/>'
  + '<path d="M1440 382C1356 393 1274 426 1222 474C1288 486 1366 480 1440 458V382Z" fill="url(#lp-pc-gold-tongue)"/>'
  + '<path d="M804 680C932 562 1076 476 1242 446C1328 430 1392 434 1440 450V680H804Z" fill="url(#lp-pc-emerald-crest)"/>'
  + '<path d="M804 680C932 562 1076 476 1242 446C1328 430 1392 434 1440 450" stroke="#A7F3D0" stroke-opacity="0.45" stroke-width="1.8"/>'
  + '<circle cx="914" cy="112" r="24" fill="#FFFFFF" fill-opacity="0.18"/>'
  + '<circle cx="852" cy="252" r="16" fill="#FFFFFF" fill-opacity="0.22"/>'
  + '<circle cx="1348" cy="134" r="36" fill="#FFFFFF" fill-opacity="0.1"/>'
  + '<circle cx="1312" cy="540" r="28" fill="#FFFFFF" fill-opacity="0.12"/>'
  + '<circle cx="774" cy="482" r="22" stroke="#10B981" stroke-opacity="0.28" stroke-width="1.6" stroke-dasharray="4 4"/>'
  + '<polygon points="1346,184 1372,198 1352,220" stroke="#FFFFFF" stroke-opacity="0.58" stroke-width="2" fill="none"/>'
  + '<path d="M824 388L828 399L839 403L828 407L824 418L820 407L809 403L820 399Z" fill="#FACC15"/>'
  + '<path d="M884 136L886.8 143.2L894 146L886.8 148.8L884 156L881.2 148.8L874 146L881.2 143.2Z" fill="#FDE047"/>'
  + '<path d="M1384 268L1387.2 276.8L1396 280L1387.2 283.2L1384 292L1380.8 283.2L1372 280L1380.8 276.8Z" fill="#FFFFFF" fill-opacity="0.88"/>'
  + '<path d="M1354 548L1356.5 554.5L1363 557L1356.5 559.5L1354 566L1351.5 559.5L1345 557L1351.5 554.5Z" fill="#FFFFFF" fill-opacity="0.78"/>'
  + '</svg>';

const SVG_HERO_STAGE_SP =
  '<svg class="lp-hero-bg lp-hero-bg-sp" viewBox="0 0 430 880" fill="none" preserveAspectRatio="xMidYMax slice" aria-hidden="true">'
  + '<defs>'
  + '<linearGradient id="lp-sp-mint-wash" x1="20" y1="840" x2="410" y2="330" gradientUnits="userSpaceOnUse">'
  + '<stop offset="0%" stop-color="#D7F9E7" stop-opacity="0.82"/>'
  + '<stop offset="100%" stop-color="#BEEBFB" stop-opacity="0.58"/>'
  + '</linearGradient>'
  + '<linearGradient id="lp-sp-wave-halo" x1="40" y1="850" x2="410" y2="360" gradientUnits="userSpaceOnUse">'
  + '<stop offset="0%" stop-color="#6EE7B7" stop-opacity="0.62"/>'
  + '<stop offset="55%" stop-color="#2DD4BF" stop-opacity="0.54"/>'
  + '<stop offset="100%" stop-color="#38BDF8" stop-opacity="0.5"/>'
  + '</linearGradient>'
  + '<linearGradient id="lp-sp-wave-main" x1="60" y1="860" x2="420" y2="380" gradientUnits="userSpaceOnUse">'
  + '<stop offset="0%" stop-color="#06C755"/>'
  + '<stop offset="48%" stop-color="#04BE7B"/>'
  + '<stop offset="100%" stop-color="#00A6E6"/>'
  + '</linearGradient>'
  + '<linearGradient id="lp-sp-cyan-fold" x1="250" y1="360" x2="430" y2="620" gradientUnits="userSpaceOnUse">'
  + '<stop offset="0%" stop-color="#5EEAD4" stop-opacity="0.45"/>'
  + '<stop offset="55%" stop-color="#38BDF8" stop-opacity="0.65"/>'
  + '<stop offset="100%" stop-color="#0284C7" stop-opacity="0.35"/>'
  + '</linearGradient>'
  + '<linearGradient id="lp-sp-gold-tongue" x1="312" y1="696" x2="430" y2="624" gradientUnits="userSpaceOnUse">'
  + '<stop offset="0%" stop-color="#FDE047"/>'
  + '<stop offset="55%" stop-color="#FACC15"/>'
  + '<stop offset="100%" stop-color="#F59E0B"/>'
  + '</linearGradient>'
  + '<linearGradient id="lp-sp-emerald-crest" x1="90" y1="880" x2="430" y2="670" gradientUnits="userSpaceOnUse">'
  + '<stop offset="0%" stop-color="#059B43"/>'
  + '<stop offset="55%" stop-color="#06C755"/>'
  + '<stop offset="100%" stop-color="#10D876"/>'
  + '</linearGradient>'
  + '</defs>'
  + '<g fill="#86EFAC" fill-opacity="0.36">'
  + '<circle cx="28" cy="30" r="2"/><circle cx="44" cy="30" r="2"/><circle cx="60" cy="30" r="2"/>'
  + '<circle cx="28" cy="46" r="2"/><circle cx="44" cy="46" r="2"/><circle cx="60" cy="46" r="2"/>'
  + '</g>'
  + '<path d="M392 44L394.5 50.5L401 53L394.5 55.5L392 62L389.5 55.5L383 53L389.5 50.5Z" fill="#FACC15" fill-opacity="0.82"/>'
  + '<path d="M0 476C94 454 188 476 286 430C348 400 392 362 430 326V880H0V476Z" fill="url(#lp-sp-mint-wash)"/>'
  + '<path d="M0 526C106 498 214 494 312 438C362 410 398 376 430 344V880H0V526Z" fill="url(#lp-sp-wave-halo)"/>'
  + '<path d="M0 568C118 534 228 518 326 456C370 428 404 396 430 366V880H0V568Z" fill="url(#lp-sp-wave-main)"/>'
  + '<path d="M312 412C298 486 322 558 382 602C400 615 416 622 430 624V366C394 380 352 396 312 412Z" fill="url(#lp-sp-cyan-fold)"/>'
  + '<path d="M430 620C384 630 342 656 312 692C352 702 394 698 430 682V620Z" fill="url(#lp-sp-gold-tongue)"/>'
  + '<path d="M42 880C148 794 274 714 382 686C400 681 416 680 430 682V880H42Z" fill="url(#lp-sp-emerald-crest)"/>'
  + '<circle cx="48" cy="512" r="14" fill="#FFFFFF" fill-opacity="0.24"/>'
  + '<circle cx="388" cy="462" r="22" fill="#FFFFFF" fill-opacity="0.14"/>'
  + '<path d="M36 446L39 454L47 457L39 460L36 468L33 460L25 457L33 454Z" fill="#FACC15"/>'
  + '<path d="M398 738L400.6 744.8L407.5 747.5L400.6 750.2L398 757L395.4 750.2L388.5 747.5L395.4 744.8Z" fill="#FFFFFF" fill-opacity="0.88"/>'
  + '</svg>';

const SVG_HERO_BOTTOM_WAVE =
  '<svg class="lp-hero-bottom-wave" viewBox="0 0 1440 104" fill="none" preserveAspectRatio="none" aria-hidden="true">'
  + '<defs>'
  + '<linearGradient id="lp-bottom-gold-ribbon" x1="420" y1="88" x2="960" y2="26" gradientUnits="userSpaceOnUse">'
  + '<stop offset="0%" stop-color="#F59E0B"/>'
  + '<stop offset="52%" stop-color="#FACC15"/>'
  + '<stop offset="100%" stop-color="#FEF08A"/>'
  + '</linearGradient>'
  + '</defs>'
  + '<path d="M412 88C542 84 674 44 838 28C912 21 978 21 1038 25C968 27 894 33 820 44C668 66 538 92 412 88Z" fill="url(#lp-bottom-gold-ribbon)"/>'
  + '<path d="M0 46C156 68 308 92 470 86C642 80 792 30 992 24C1162 19 1312 36 1440 58V105H0V46Z" fill="#FFFFFF"/>'
  + '</svg>';

const SVG_PILL_SPARKLES =
  '<svg class="lp-hero-pill-sparkles" width="24" height="24" viewBox="0 0 24 24" fill="none" aria-hidden="true">'
  + '<path d="M9.5 3.5L11.7 9.3L17.5 11.5L11.7 13.7L9.5 19.5L7.3 13.7L1.5 11.5L7.3 9.3Z" fill="#FACC15"/>'
  + '<path d="M19 1.5L20.1 4.4L23 5.5L20.1 6.6L19 9.5L17.9 6.6L15 5.5L17.9 4.4Z" fill="#F59E0B"/>'
  + '</svg>';

const SVG_FLOAT_ALERT =
  '<svg class="lp-float-alert-svg" width="70" height="56" viewBox="0 0 70 56" fill="none" aria-hidden="true">'
  + '<defs>'
  + '<linearGradient id="lp-alert-badge-grad" x1="44" y1="3" x2="66" y2="25" gradientUnits="userSpaceOnUse">'
  + '<stop offset="0%" stop-color="#FB923C"/>'
  + '<stop offset="100%" stop-color="#EF4444"/>'
  + '</linearGradient>'
  + '</defs>'
  + '<path d="M12 11C12 7.134 15.134 4 19 4H49C52.866 4 56 7.134 56 11V33C56 36.866 52.866 40 49 40H24L14.5 47.5C13.6 48.2 12.3 47.5 12.5 46.4L13.5 39.6C12.55 38.4 12 36.85 12 35V11Z" fill="#FFFFFF" fill-opacity="0.86" stroke="#FFFFFF" stroke-width="1.6"/>'
  + '<rect x="19" y="15" width="24" height="4.5" rx="2.25" fill="#94A3B8" fill-opacity="0.62"/>'
  + '<rect x="19" y="24" width="17" height="4.5" rx="2.25" fill="#06C755" fill-opacity="0.52"/>'
  + '<circle cx="55" cy="13" r="10.5" fill="url(#lp-alert-badge-grad)" stroke="#FFFFFF" stroke-width="1.8"/>'
  + '<rect x="53.8" y="7.4" width="2.4" height="6.8" rx="1.2" fill="#FFFFFF"/>'
  + '<circle cx="55" cy="17.4" r="1.35" fill="#FFFFFF"/>'
  + '</svg>';

const SVG_FLOAT_CHECK =
  '<svg class="lp-float-check-svg" width="48" height="48" viewBox="0 0 48 48" fill="none" aria-hidden="true">'
  + '<defs>'
  + '<linearGradient id="lp-float-check-grad" x1="10" y1="10" x2="38" y2="38" gradientUnits="userSpaceOnUse">'
  + '<stop offset="0%" stop-color="#10D876"/>'
  + '<stop offset="100%" stop-color="#00B4D8"/>'
  + '</linearGradient>'
  + '</defs>'
  + '<circle cx="24" cy="24" r="22" fill="#FFFFFF" fill-opacity="0.28" stroke="#FFFFFF" stroke-opacity="0.82" stroke-width="1.6"/>'
  + '<circle cx="24" cy="24" r="14.5" fill="url(#lp-float-check-grad)"/>'
  + '<path d="M18 24.3L22.1 28.4L30.4 19.8" stroke="#FFFFFF" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"/>'
  + '</svg>';

const SVG_FLOAT_LINE =
  '<svg class="lp-float-line-svg" width="58" height="54" viewBox="0 0 58 54" fill="none" aria-hidden="true">'
  + '<rect x="3" y="3" width="52" height="48" rx="14" fill="#FFFFFF" fill-opacity="0.78" stroke="#FFFFFF" stroke-width="1.6"/>'
  + '<path d="M29 11.5C19.6 11.5 12 17.4 12 24.7C12 29.3 15 33.4 19.6 35.7L18.3 41.2C18.1 42 19 42.7 19.8 42.2L26.3 38C27.2 38.1 28.1 38.2 29 38.2C38.4 38.2 46 32.3 46 24.9C46 17.5 38.4 11.5 29 11.5Z" fill="#FFFFFF" stroke="#A7F3D0" stroke-width="1.2"/>'
  + '<path d="M17.2 21.6V28H21.2M23.8 21.6V28M26.8 28V21.6L31.6 28V21.6M34.6 21.6H39M34.6 24.8H38.2M34.6 28H39M34.6 21.6V28" stroke="#047B34" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round"/>'
  + '</svg>';

const SVG_FLOAT_SPARKLE =
  '<svg width="18" height="18" viewBox="0 0 18 18" fill="none" aria-hidden="true">'
  + '<path d="M9 1L11.1 6.9L17 9L11.1 11.1L9 17L6.9 11.1L1 9L6.9 6.9Z" fill="currentColor"/>'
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

export function resolveContactFormUrl(
  env: NodeJS.ProcessEnv,
  content: LpContent,
): string | null {
  const fromEnv = parseSafeHttpsUrl(env.LP_CONTACT_FORM_URL);
  if (fromEnv) {
    return fromEnv.toString();
  }
  const fromContent = parseSafeHttpsUrl(content.footer.defaultContactFormUrl);
  if (fromContent) {
    return fromContent.toString();
  }
  return null;
}

export function parseSafeEmail(raw: string | undefined): string | null {
  if (typeof raw !== 'string') {
    return null;
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 254) {
    return null;
  }
  const atIndex = trimmed.indexOf('@');
  if (atIndex <= 0 || atIndex !== trimmed.lastIndexOf('@')) {
    return null;
  }
  const localPart = trimmed.slice(0, atIndex);
  const domain = trimmed.slice(atIndex + 1);
  if (localPart.length > 64 || domain.length === 0 || domain.length > 253) {
    return null;
  }
  if (!EMAIL_LOCAL_PART_PATTERN.test(localPart)) {
    return null;
  }
  const labels = domain.split('.');
  if (labels.length < 2) {
    return null;
  }
  for (const label of labels) {
    if (!EMAIL_DOMAIN_LABEL_PATTERN.test(label)) {
      return null;
    }
  }
  const tld = labels[labels.length - 1];
  if (!tld || !EMAIL_TLD_PATTERN.test(tld)) {
    return null;
  }
  return trimmed;
}

export function buildMailtoHref(email: string): string {
  const atIndex = email.lastIndexOf('@');
  if (atIndex <= 0) {
    return `mailto:${encodeURIComponent(email).replaceAll("'", '%27')}`;
  }
  const localPart = email.slice(0, atIndex);
  const domain = email.slice(atIndex + 1);
  const encodedLocal = encodeURIComponent(localPart).replaceAll("'", '%27');
  const encodedDomain = encodeURIComponent(domain).replaceAll("'", '%27');
  return `mailto:${encodedLocal}@${encodedDomain}`;
}

export function resolveContactEmail(env: NodeJS.ProcessEnv): string | null {
  return parseSafeEmail(env.LP_CONTACT_EMAIL);
}

export function resolveTokushohoContactEmail(
  env: NodeJS.ProcessEnv,
  content: LpContent,
): string | null {
  return resolveContactEmail(env) ?? parseSafeEmail(content.tokushoho.defaultContactEmail);
}

export function resolveTokushohoDisclosureValue(
  raw: string | undefined,
  fallback: string,
): string {
  if (typeof raw !== 'string') {
    return fallback;
  }
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : fallback;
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
  const email = resolveContactEmail(env);
  if (email) {
    return {
      kind: 'email',
      email,
      href: buildMailtoHref(email),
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

interface LpAnalyticsConfig {
  ga4Id?: string;
}

export function resolveLpAnalyticsConfig(env: NodeJS.ProcessEnv): LpAnalyticsConfig {
  const ga4Id = env.LP_GA4_MEASUREMENT_ID?.trim();
  return ga4Id && /^G-[A-Z0-9]{6,20}$/.test(ga4Id) ? { ga4Id } : {};
}

const TAG_ORIGIN = 'https://www.googletagmanager.com';

export function buildLpContentSecurityPolicy(
  demoMedia?: ResolvedDemoMedia,
  options?: { allowSelfConnect?: boolean; analytics?: LpAnalyticsConfig },
): string {
  const imgSources = ["'self'"];
  const mediaSources = ["'self'"];
  const scriptSources = ["'self'"];
  const connectSources = options?.allowSelfConnect ? ["'self'"] : [];
  if (options?.analytics?.ga4Id) {
    const collection = ['https://www.google-analytics.com', 'https://*.google-analytics.com'];
    scriptSources.push(TAG_ORIGIN);
    connectSources.push(...collection, 'https://*.analytics.google.com');
    imgSources.push(...collection, TAG_ORIGIN);
  }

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
    `script-src ${scriptSources.join(' ')}`,
    "style-src 'self' https://fonts.googleapis.com",
    `img-src ${imgSources.join(' ')}`,
    `media-src ${mediaSources.join(' ')}`,
    "font-src 'self' https://fonts.gstatic.com",
    `connect-src ${connectSources.join(' ') || "'none'"}`,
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

function renderSelfServeScrollCta(params: {
  slot: 'header' | 'hero' | 'final';
  href: string;
  label: string;
  className: string;
  iconSvg?: string;
  smoothScrollTarget?: string;
}): string {
  const icon = params.iconSvg ?? '';
  const smoothAttr = params.smoothScrollTarget
    ? ` data-smooth-scroll="${escapeHtml(params.smoothScrollTarget)}"`
    : '';
  return `<a class="${params.className}" href="${escapeHtml(params.href)}" data-cta="${params.slot}" data-cta-mode="checkout-scroll" data-cta-state="active"${smoothAttr}><span>${escapeHtml(params.label)}</span>${icon}</a>`;
}

function renderConsultSubCta(params: {
  slot: 'hero' | 'pricing' | 'final';
  consultFormUrl: string | null;
  prefix: string;
  linkLabel: string;
  ariaSuffix: string;
  className: string;
}): string {
  if (!params.consultFormUrl) {
    return '';
  }
  const ariaLabel = escapeHtml(`${params.linkLabel}${params.ariaSuffix}`);
  return [
    `<p class="${params.className}" data-sub-cta-wrap="${params.slot}">`,
    `  <span>${escapeHtml(params.prefix)}</span>`,
    `  <a class="lp-sub-cta-link" href="${escapeHtml(params.consultFormUrl)}" target="_blank" rel="noopener noreferrer" aria-label="${ariaLabel}" data-sub-cta="${params.slot}">${escapeHtml(params.linkLabel)}</a>`,
    '</p>',
  ].join('\n');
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
    '  <div class="lp-hero-phone-cluster">',
    `    <div class="lp-float-accent lp-float-alert" aria-hidden="true">${SVG_FLOAT_ALERT}</div>`,
    `    <div class="lp-float-accent lp-float-check" aria-hidden="true">${SVG_FLOAT_CHECK}</div>`,
    `    <div class="lp-float-accent lp-float-line" aria-hidden="true">${SVG_FLOAT_LINE}</div>`,
    `    <span class="lp-float-sparkle lp-float-sparkle-top" aria-hidden="true">${SVG_FLOAT_SPARKLE}</span>`,
    `    <span class="lp-float-sparkle lp-float-sparkle-left" aria-hidden="true">${SVG_FLOAT_SPARKLE}</span>`,
    '    <div class="lp-phone-shell lp-phone-hero">',
    '      <div class="lp-phone-screen-bg" aria-hidden="true">',
    '        <div class="lp-phone-status-bar"></div>',
    '        <div class="lp-phone-app-header"></div>',
    '        <div class="lp-phone-home-bar"></div>',
    '      </div>',
    '      <div class="lp-pop-card lp-pop-chat">',
    `        <div class="lp-pop-chat-icon">${SVG_LINE_BUBBLE}</div>`,
    '        <div class="lp-pop-chat-body">',
    `          <p class="lp-pop-chat-text"><span>${escapeHtml(visual.chatLine1)}</span><span>${escapeHtml(visual.chatLine2)}</span></p>`,
    `          <span class="lp-mock-btn lp-mock-btn-emerald" aria-hidden="true">${escapeHtml(visual.chatActionLabel)}</span>`,
    '        </div>',
    '      </div>',
    '      <div class="lp-pop-card lp-pop-approval">',
    '        <div class="lp-pop-approval-head">',
    `          ${SVG_AVATAR_ICON}`,
    `          <p class="lp-pop-approval-customer">${escapeHtml(visual.approvalCustomer)}</p>`,
    '        </div>',
    '        <div class="lp-pop-approval-actions" aria-hidden="true">',
    `          <span class="lp-mock-btn lp-mock-btn-emerald">${escapeHtml(visual.approvalApproveLabel)}</span>`,
    `          <span class="lp-mock-btn lp-mock-btn-muted">${escapeHtml(visual.approvalPassLabel)}</span>`,
    '        </div>',
    '      </div>',
    '      <div class="lp-pop-card lp-pop-timeline">',
    `        <p class="lp-pop-timeline-title">${escapeHtml(visual.timelineHeading)}</p>`,
    '        <ol class="lp-tl-list">',
    renderTimelineRows(visual.timeline, false),
    '        </ol>',
    '      </div>',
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

function renderFlexWaitSection(content: LpContent): string {
  const flex = content.flexWait;

  const rowsHtml = flex.rows
    .map((row) => {
      const cellsHtml = row.slots
        .map((slot) => {
          const selectedClass = slot.selected ? ' is-selected' : '';
          const checkHtml = slot.selected ? SVG_FLEX_SLOT_CHECK : '<span class="lp-flex-cell-ring" aria-hidden="true"></span>';
          const stateSuffix = slot.selected ? ` (${flex.selectedStateLabel})` : '';
          const cellAriaLabel = `${row.label} ${slot.periodLabel} ${slot.timeRange}${stateSuffix}`;
          return [
            `<div class="lp-flex-cell${selectedClass}" data-flex-slot="${escapeHtml(slot.id)}" data-selected="${slot.selected ? 'true' : 'false'}" aria-label="${escapeHtml(cellAriaLabel)}">`,
            '  <div class="lp-flex-cell-top">',
            `    <span class="lp-flex-cell-period">${escapeHtml(slot.periodLabel)}</span>`,
            `    ${checkHtml}`,
            '  </div>',
            `  <span class="lp-flex-cell-time">${escapeHtml(slot.timeRange)}</span>`,
            '</div>',
          ].join('\n');
        })
        .join('\n');

      return [
        `<div class="lp-flex-row" data-flex-row="${escapeHtml(row.id)}">`,
        `  <p class="lp-flex-row-label">${escapeHtml(row.label)}</p>`,
        '  <div class="lp-flex-row-cells">',
        cellsHtml,
        '  </div>',
        '</div>',
      ].join('\n');
    })
    .join('\n');

  const pointsHtml = flex.points
    .map(
      (point) => [
        '<li class="lp-flex-point">',
        `  <span class="lp-flex-point-icon" aria-hidden="true">${FLEX_POINT_ICONS[point.icon]}</span>`,
        '  <div class="lp-flex-point-body">',
        `    <h3 class="lp-flex-point-title">${escapeHtml(point.title)}</h3>`,
        `    <p class="lp-flex-point-desc">${escapeHtml(point.body)}</p>`,
        '  </div>',
        '</li>',
      ].join('\n'),
    )
    .join('\n');

  const headingHtml = flex.headingLines
    .map((part) => `<span class="lp-flex-title-part">${escapeHtml(part)}</span>`)
    .join('');

  return [
    '    <section class="lp-section lp-surface-white" id="flex-wait">',
    '      <div class="lp-container">',
    `        <h2 class="lp-section-title">${headingHtml}</h2>`,
    `        <p class="lp-section-lead lp-flex-lead">${escapeHtml(flex.lead)}</p>`,
    '        <div class="lp-flex-layout">',
    `          <div class="lp-flex-phone-wrap" role="img" aria-label="${escapeHtml(flex.phoneAriaLabel)}">`,
    '            <div class="lp-phone-shell lp-phone-flex">',
    '              <div class="lp-flex-phone-screen">',
    '                <div class="lp-flex-phone-notch" aria-hidden="true"></div>',
    '                <div class="lp-step-phone-top lp-flex-phone-top" aria-hidden="true"></div>',
    '                <div class="lp-flex-screen-body">',
    `                  <p class="lp-flex-screen-title">${escapeHtml(flex.screenTitle)}</p>`,
    '                  <div class="lp-flex-matrix" data-flex-grid="2x3">',
    rowsHtml,
    '                  </div>',
    `                  <span class="lp-mock-btn lp-mock-btn-emerald lp-mock-btn-full lp-flex-mock-submit" aria-hidden="true">${escapeHtml(flex.submitLabel)}</span>`,
    `                  <p class="lp-flex-mock-expiry">${escapeHtml(flex.expiryNote)}</p>`,
    '                </div>',
    '              </div>',
    '            </div>',
    '          </div>',
    '          <ul class="lp-flex-points">',
    pointsHtml,
    '          </ul>',
    '        </div>',
    `        <p class="lp-flex-footnote">${escapeHtml(flex.footnote)}</p>`,
    '      </div>',
    '    </section>',
  ].join('\n');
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
  forceNoindex?: boolean;
  content: LpContent;
  includeScript: boolean;
  analytics: LpAnalyticsConfig;
}): string {
  const { title, description, canonicalUrl, ogImageUrl, isProd, forceNoindex, content, includeScript } = params;
  const lines = [
    '<head>',
    '  <meta charset="utf-8">',
    '  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">',
    `  <title>${escapeHtml(title)}</title>`,
    `  <meta name="description" content="${escapeHtml(description)}">`,
  ];

  if (!isProd || forceNoindex === true) {
    lines.push('  <meta name="robots" content="noindex, nofollow">');
  }

  lines.push(
    `  <link rel="canonical" href="${escapeHtml(canonicalUrl)}">`,
    `  <link rel="icon" type="image/svg+xml" href="${escapeHtml(content.seo.faviconPath)}">`,
    `  <link rel="apple-touch-icon" sizes="180x180" href="${escapeHtml(content.seo.appleTouchIconPath)}">`,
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

  const { ga4Id } = params.analytics;
  if (ga4Id) {
    lines.push(
      `  <script async src="${TAG_ORIGIN}/gtag/js?id=${ga4Id}"></script>`,
      `  <script defer src="/lp/assets/analytics.js" data-ga4-id="${ga4Id}"></script>`,
    );
  }
  if (includeScript) {
    lines.push('  <script defer src="/lp/assets/lp.js"></script>');
  }

  lines.push('</head>');
  return lines.join('\n');
}

function renderHeader(
  content: LpContent,
  consultFormUrl: string | null,
  options?: { stripeCheckoutEnabled?: boolean; isTopPage?: boolean },
): string {
  const headerCta = options?.stripeCheckoutEnabled
    ? renderSelfServeScrollCta({
        slot: 'header',
        href: options.isTopPage ? '#pricing' : '/#pricing',
        label: content.cta.selfServe.headerLabel,
        className: 'lp-header-cta',
        ...(options.isTopPage && { smoothScrollTarget: 'pricing' }),
      })
    : renderCtaControl({
        slot: 'header',
        consultFormUrl,
        label: content.cta.headerLabel,
        pendingLabel: content.cta.pendingLabel,
        ariaSuffix: content.cta.externalLinkAriaSuffix,
        className: 'lp-header-cta',
      });

  const headerLogoSvg = renderBrandSymbolSvg({
    idPrefix: 'lp-header-logo',
    className: 'lp-logo-mark',
    width: 40,
    height: 37,
  });

  return [
    '<header class="lp-header" data-lp-header>',
    '  <div class="lp-container lp-header-inner">',
    '    <a class="lp-logo" href="/">',
    `      ${headerLogoSvg}`,
    '      <span class="lp-logo-wordmark">',
    `        <span class="lp-logo-name">${escapeHtml(content.brand.name)}</span>`,
    `        <span class="lp-logo-slug">${escapeHtml(content.brand.slug)}</span>`,
    '      </span>',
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
  contactFormUrl: string | null,
  contactEmail: string | null,
  includeTopLink: boolean,
): string {
  const contactTarget: ResolvedContactTarget = contactFormUrl
    ? { kind: 'form', href: contactFormUrl }
    : { kind: 'pending' };
  const contactHtml = renderContactLink(
    content,
    contactTarget,
    'lp-footer-link',
    content.ui.contactLinkLabel,
  );
  const topLinkHtml = includeTopLink
    ? `<a class="lp-footer-link" href="/">${escapeHtml(content.ui.backToTopLabel)}</a>`
    : '';
  const emailHtml = contactEmail
    ? `<a class="lp-footer-domain lp-footer-email" href="${escapeHtml(buildMailtoHref(contactEmail))}" data-contact-link="email">${escapeHtml(contactEmail)}</a>`
    : '';
  const separatorHtml = contactEmail
    ? `<span class="lp-footer-sep" aria-hidden="true">${escapeHtml(content.ui.footerDomainSeparator)}</span>`
    : '';
  const operatorLabelText = `${content.footer.operatorPrefix}${content.footer.operatorName}`;
  const operatorUrl = parseSafeHttpsUrl(content.footer.operatorUrl)?.toString() ?? null;
  const operatorHtml = operatorUrl
    ? `<p class="lp-footer-operator"><a class="lp-footer-operator-link" href="${escapeHtml(operatorUrl)}" target="_blank" rel="noopener noreferrer" aria-label="${escapeHtml(`${operatorLabelText}${content.cta.externalLinkAriaSuffix}`)}" data-operator-link="true"><span class="lp-footer-operator-prefix">${escapeHtml(content.footer.operatorPrefix)}</span><span class="lp-footer-operator-name">${escapeHtml(content.footer.operatorName)}</span></a></p>`
    : '';
  const footerLogoSvg = renderBrandSymbolSvg({
    idPrefix: 'lp-footer-logo',
    className: 'lp-logo-mark lp-footer-logo-mark',
    width: 44,
    height: 40,
  });

  return [
    '<footer class="lp-footer">',
    '  <div class="lp-container lp-footer-inner">',
    '    <a class="lp-footer-brand" href="/">',
    `      ${footerLogoSvg}`,
    '      <span class="lp-logo-wordmark lp-footer-wordmark">',
    `        <span class="lp-logo-name lp-footer-name">${escapeHtml(content.footer.serviceName)}</span>`,
    '        <span class="lp-footer-tagline">',
    `          <span class="lp-footer-slug">${escapeHtml(content.footer.serviceSlug)}</span>`,
    `          <span class="lp-footer-tagline-sep" aria-hidden="true">${escapeHtml(content.ui.logoTaglineSeparator)}</span>`,
    `          <span class="lp-footer-tagline-text">${escapeHtml(content.brand.logoTagline)}</span>`,
    '        </span>',
    '      </span>',
    '    </a>',
    '    <div class="lp-footer-meta">',
    `      <nav class="lp-footer-links" aria-label="${escapeHtml(content.ui.footerNavAriaLabel)}">`,
    topLinkHtml ? `        ${topLinkHtml}` : '',
    `        <a class="lp-footer-link" href="/privacy">${escapeHtml(content.ui.privacyLinkLabel)}</a>`,
    `        <a class="lp-footer-link" href="/tokushoho">${escapeHtml(content.ui.tokushohoLinkLabel)}</a>`,
    `        ${contactHtml}`,
    '      </nav>',
    '      <div class="lp-footer-sub">',
    operatorHtml ? `        ${operatorHtml}` : '',
    '        <div class="lp-footer-legal-line">',
    emailHtml ? `          ${emailHtml}` : '',
    separatorHtml ? `          ${separatorHtml}` : '',
    `          <p class="lp-footer-copy">${escapeHtml(content.footer.copyright)}</p>`,
    '        </div>',
    '      </div>',
    '    </div>',
    '  </div>',
    '</footer>',
  ].filter(Boolean).join('\n');
}

export function renderLpHtml(ctx: RenderPageContext): {
  html: string;
  csp: string;
  demoMedia: ResolvedDemoMedia;
  consultFormUrl: string | null;
  stripeCheckoutEnabled: boolean;
} {
  const { content, env, requestUrl, headers } = ctx;
  const isProd = isProdEnv(env);
  const siteBase = resolveSiteBaseUrl(env, requestUrl, headers);
  const canonicalUrl = `${siteBase}/`;
  const ogImageUrl = `${siteBase}${content.seo.ogImagePath}`;
  const consultFormUrl = resolveConsultFormUrl(env, content);
  const contactFormUrl = resolveContactFormUrl(env, content);
  const contactEmail = resolveContactEmail(env);
  const demoMedia = resolveDemoMedia(env, content);
  const stripeCheckoutEnabled = resolveSelfServeCheckoutReadiness(env).enabled;
  const analytics = resolveLpAnalyticsConfig(env);
  const csp = buildLpContentSecurityPolicy(demoMedia, {
    analytics,
    allowSelfConnect: stripeCheckoutEnabled,
  });

  const heroCta = stripeCheckoutEnabled
    ? renderSelfServeScrollCta({
        slot: 'hero',
        href: '#pricing',
        label: content.cta.selfServe.heroLabel,
        className: 'lp-btn lp-btn-primary',
        iconSvg: SVG_ARROW_RIGHT,
        smoothScrollTarget: 'pricing',
      })
    : renderCtaControl({
        slot: 'hero',
        consultFormUrl,
        label: content.cta.mainLabel,
        pendingLabel: content.cta.pendingLabel,
        ariaSuffix: content.cta.externalLinkAriaSuffix,
        className: 'lp-btn lp-btn-primary',
        iconSvg: SVG_ARROW_RIGHT,
      });

  const finalCtaBtn = stripeCheckoutEnabled
    ? renderSelfServeScrollCta({
        slot: 'final',
        href: '#pricing',
        label: content.cta.selfServe.finalLabel,
        className: 'lp-btn lp-btn-primary',
        iconSvg: SVG_ARROW_RIGHT,
        smoothScrollTarget: 'pricing',
      })
    : renderCtaControl({
        slot: 'final',
        consultFormUrl,
        label: content.cta.finalLabel,
        pendingLabel: content.cta.pendingLabel,
        ariaSuffix: content.cta.externalLinkAriaSuffix,
        className: 'lp-btn lp-btn-primary',
        iconSvg: SVG_ARROW_RIGHT,
      });

  const heroCtaNote = stripeCheckoutEnabled
    ? content.cta.selfServe.heroCtaNote
    : content.hero.ctaNote;

  const heroSubCtaHtml = stripeCheckoutEnabled
    ? renderConsultSubCta({
        slot: 'hero',
        consultFormUrl,
        prefix: content.cta.selfServe.subConsultHeroPrefix,
        linkLabel: content.cta.selfServe.subConsultLinkLabel,
        ariaSuffix: content.cta.externalLinkAriaSuffix,
        className: 'lp-sub-cta-row',
      })
    : '';

  const pricingSubCtaHtml = stripeCheckoutEnabled
    ? renderConsultSubCta({
        slot: 'pricing',
        consultFormUrl,
        prefix: content.cta.selfServe.subConsultPricingPrefix,
        linkLabel: content.cta.selfServe.subConsultLinkLabel,
        ariaSuffix: content.cta.externalLinkAriaSuffix,
        className: 'lp-sub-cta-row lp-pricing-sub-cta',
      })
    : '';

  const finalSubCtaHtml = stripeCheckoutEnabled
    ? renderConsultSubCta({
        slot: 'final',
        consultFormUrl,
        prefix: content.cta.selfServe.subConsultFinalPrefix,
        linkLabel: content.cta.selfServe.subConsultLinkLabel,
        ariaSuffix: content.cta.externalLinkAriaSuffix,
        className: 'lp-sub-cta-row',
      })
    : '';

  const headline = content.hero.headline;
  const catchHtml = [
    `<span class="lp-hero-catch-line">${escapeHtml(headline.line1)}</span>`,
    `<span class="lp-hero-catch-line"><span class="lp-hero-accent-word">${escapeHtml(headline.line2Accent)}</span>${escapeHtml(headline.line2Suffix)}</span>`,
    `<span class="lp-hero-catch-line"><span class="lp-hero-marker">${escapeHtml(headline.line3Marker)}</span></span>`,
  ].join('');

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
      (item) => {
        const answerText = stripeCheckoutEnabled && item.selfServeAnswer
          ? item.selfServeAnswer
          : item.answer;
        return [
          '<details class="lp-faq-item">',
          '  <summary class="lp-faq-question">',
          `    <span class="lp-faq-q-mark" aria-hidden="true">${escapeHtml(content.ui.faqQPrefix)}</span>`,
          `    <span class="lp-faq-q-text">${escapeHtml(item.question)}</span>`,
          '    <span class="lp-faq-toggle-icon" aria-hidden="true"></span>',
          '  </summary>',
          '  <div class="lp-faq-answer">',
          `    <span class="lp-faq-a-mark" aria-hidden="true">${escapeHtml(content.ui.faqAPrefix)}</span>`,
          `    <p>${escapeHtml(answerText)}</p>`,
          '  </div>',
          '</details>',
        ].join('\n');
      },
    )
    .join('\n');

  const pendingHintHtml = stripeCheckoutEnabled || consultFormUrl
    ? ''
    : `<p class="lp-cta-pending-note">${escapeHtml(content.cta.pendingNote)}</p>`;

  const pricingLeadText = stripeCheckoutEnabled
    ? content.pricing.selfServeLead
    : content.pricing.lead;

  const checkoutErrorGeneric = consultFormUrl
    ? content.cta.selfServe.errorGeneric
    : content.cta.selfServe.errorGenericNoConsult;
  const checkoutErrorNetwork = consultFormUrl
    ? content.cta.selfServe.errorNetwork
    : content.cta.selfServe.errorNetworkNoConsult;
  const checkoutErrorInvalidUrl = consultFormUrl
    ? content.cta.selfServe.errorInvalidUrl
    : content.cta.selfServe.errorInvalidUrlNoConsult;
  const checkoutErrorUnavailable = consultFormUrl
    ? content.cta.selfServe.errorUnavailable
    : content.cta.selfServe.errorUnavailableNoConsult;

  const pricingCardHtml = stripeCheckoutEnabled
    ? [
        '        <div class="lp-pricing-grid lp-pricing-grid-checkout">',
        '          <article class="lp-plan-card lp-plan-standard lp-plan-standard-checkout" data-pricing-plan="standard" data-billing-mode="self-serve">',
        '            <div class="lp-plan-accent-bar" aria-hidden="true"></div>',
        `            <h3 class="lp-plan-name">${escapeHtml(content.pricing.standard.name)}</h3>`,
        `            <p class="lp-plan-trial-pill">${escapeHtml(content.pricing.standard.selfServeTrialLabel)}</p>`,
        '            <p class="lp-plan-price">',
        `              <span class="lp-price-prefix">${escapeHtml(content.pricing.standard.pricePrefix)}</span>`,
        `              <strong class="lp-price-amount">${escapeHtml(content.pricing.standard.priceAmount)}</strong>`,
        `              <span class="lp-price-tax">${escapeHtml(content.pricing.standard.priceTax)}</span>`,
        '            </p>',
        `            <p class="lp-plan-yearly-price">${escapeHtml(content.pricing.standard.selfServeYearlySummary)}</p>`,
        `            <p class="lp-plan-note">${escapeHtml(content.pricing.standard.selfServeDetails)}</p>`,
        `            <div class="lp-checkout-actions" data-billing-checkout-group data-loading-label="${escapeHtml(content.cta.selfServe.loadingLabel)}" data-error-generic="${escapeHtml(checkoutErrorGeneric)}" data-error-network="${escapeHtml(checkoutErrorNetwork)}" data-error-invalid-url="${escapeHtml(checkoutErrorInvalidUrl)}" data-error-unavailable="${escapeHtml(checkoutErrorUnavailable)}">`,
        `              <button type="button" class="lp-btn lp-btn-primary lp-checkout-btn lp-checkout-btn-monthly" data-billing-checkout="true" data-billing-plan="monthly" aria-busy="false"><span data-billing-btn-label>${escapeHtml(content.cta.selfServe.monthlyButtonLabel)}</span>${SVG_ARROW_RIGHT}</button>`,
        `              <button type="button" class="lp-btn lp-checkout-btn lp-checkout-btn-yearly" data-billing-checkout="true" data-billing-plan="yearly" aria-busy="false"><span data-billing-btn-label>${escapeHtml(content.cta.selfServe.yearlyButtonLabel)}</span>${SVG_ARROW_RIGHT}</button>`,
        '            </div>',
        `            <p class="lp-checkout-trial-note">${escapeHtml(content.pricing.standard.selfServeTrialDisclosure)}</p>`,
        `            <p class="lp-checkout-onboarding-note">${escapeHtml(content.pricing.standard.selfServeOnboardingNote)}</p>`,
        '            <p class="lp-checkout-error" data-billing-error role="alert" aria-live="polite" hidden></p>',
        pricingSubCtaHtml ? `            ${pricingSubCtaHtml}` : '',
        '          </article>',
        '        </div>',
      ].filter(Boolean).join('\n')
    : [
        '        <div class="lp-pricing-grid">',
        '          <article class="lp-plan-card lp-plan-standard" data-pricing-plan="standard">',
        '            <div class="lp-plan-accent-bar" aria-hidden="true"></div>',
        `            <h3 class="lp-plan-name">${escapeHtml(content.pricing.standard.name)}</h3>`,
        '            <p class="lp-plan-price">',
        `              <span class="lp-price-prefix">${escapeHtml(content.pricing.standard.pricePrefix)}</span>`,
        `              <strong class="lp-price-amount">${escapeHtml(content.pricing.standard.priceAmount)}</strong>`,
        `              <span class="lp-price-tax">${escapeHtml(content.pricing.standard.priceTax)}</span>`,
        '            </p>',
        `            <p class="lp-plan-note">${escapeHtml(content.pricing.standard.details)}</p>`,
        '          </article>',
        '        </div>',
      ].join('\n');

  const finalLeadText = stripeCheckoutEnabled
    ? content.finalCta.selfServeLead
    : content.finalCta.lead;

  const html = [
    '<!DOCTYPE html>',
    '<html lang="ja">',
    renderHead({
      title: content.seo.lpTitle,
      description: stripeCheckoutEnabled
        ? content.seo.lpSelfServeDescription
        : content.seo.lpDescription,
      canonicalUrl,
      ogImageUrl,
      isProd,
      content,
      analytics,
      includeScript: true,
    }),
    '<body>',
    `  <a class="lp-skip-link" href="#main-content">${escapeHtml(content.ui.skipToMain)}</a>`,
    renderHeader(content, consultFormUrl, { stripeCheckoutEnabled, isTopPage: true }),
    '  <main id="main-content">',
    '    <section class="lp-hero" id="top">',
    `      ${SVG_HERO_STAGE_PC}`,
    `      ${SVG_HERO_STAGE_SP}`,
    `      ${SVG_HERO_BOTTOM_WAVE}`,
    '      <div class="lp-container lp-hero-grid">',
    '        <div class="lp-hero-copy">',
    '          <div class="lp-hero-intro">',
    '            <p class="lp-hero-lead">',
    '              <span class="lp-hero-lead-slash" aria-hidden="true">\\</span>',
    `              <span class="lp-hero-lead-text">${escapeHtml(content.hero.leadText)}</span>`,
    '              <span class="lp-hero-lead-slash" aria-hidden="true">/</span>',
    '            </p>',
    '            <div class="lp-hero-pill-row">',
    `              <span class="lp-hero-pill">${escapeHtml(content.hero.systemPillText)}</span>`,
    `              ${SVG_PILL_SPARKLES}`,
    '            </div>',
    '          </div>',
    `          <h1 class="lp-hero-title">${catchHtml}</h1>`,
    `          <p class="lp-hero-sub">${subCopyHtml}</p>`,
    '          <div class="lp-cta-block lp-hero-cta-block">',
    '            <div class="lp-hero-cta-wrap">',
    `              ${heroCta}`,
    '            </div>',
    `            <p class="lp-cta-note">${escapeHtml(heroCtaNote)}</p>`,
    heroSubCtaHtml ? `            ${heroSubCtaHtml}` : '',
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
    renderFlexWaitSection(content),
    '',
    '    <section class="lp-section lp-surface-gray" id="report">',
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
    '    <section class="lp-section lp-surface-white" id="pricing">',
    '      <div class="lp-container">',
    `        <h2 class="lp-section-title" data-pricing-heading tabindex="-1">${escapeHtml(content.pricing.heading)}</h2>`,
    `        <p class="lp-section-lead">${escapeHtml(pricingLeadText)}</p>`,
    pricingCardHtml,
    '      </div>',
    '    </section>',
    '',
    '    <section class="lp-section lp-surface-gray" id="faq">',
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
    `        <p class="lp-final-lead">${escapeHtml(finalLeadText)}</p>`,
    '        <div class="lp-cta-block lp-cta-block-center">',
    `          ${finalCtaBtn}`,
    finalSubCtaHtml ? `          ${finalSubCtaHtml}` : '',
    pendingHintHtml ? `          ${pendingHintHtml}` : '',
    '        </div>',
    '      </div>',
    '    </section>',
    '  </main>',
    renderFooter(content, contactFormUrl, contactEmail, false),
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

  return { html, csp, demoMedia, consultFormUrl, stripeCheckoutEnabled };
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
  const contactFormUrl = resolveContactFormUrl(env, content);
  const contactEmail = resolveContactEmail(env);
  const contact = resolveContactTarget(env, consultFormUrl);
  const stripeCheckoutEnabled = resolveSelfServeCheckoutReadiness(env).enabled;
  const analytics = resolveLpAnalyticsConfig(env);
  const csp = buildLpContentSecurityPolicy(undefined, { analytics });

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
      analytics,
      includeScript: false,
    }),
    '<body>',
    `  <a class="lp-skip-link" href="#main-content">${escapeHtml(content.ui.skipToMain)}</a>`,
    renderHeader(content, consultFormUrl, { stripeCheckoutEnabled, isTopPage: false }),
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
    renderFooter(content, contactFormUrl, contactEmail, true),
    '</body>',
    '</html>',
  ].join('\n');

  return { html, csp };
}

export function renderTokushohoHtml(ctx: RenderPageContext): {
  html: string;
  csp: string;
} {
  const { content, env, requestUrl, headers } = ctx;
  const isProd = isProdEnv(env);
  const siteBase = resolveSiteBaseUrl(env, requestUrl, headers);
  const canonicalUrl = `${siteBase}/tokushoho`;
  const ogImageUrl = `${siteBase}${content.seo.ogImagePath}`;
  const consultFormUrl = resolveConsultFormUrl(env, content);
  const contactFormUrl = resolveContactFormUrl(env, content);
  const footerContactEmail = resolveContactEmail(env);
  const tokushohoContactEmail = resolveTokushohoContactEmail(env, content);
  const stripeCheckoutEnabled = resolveSelfServeCheckoutReadiness(env).enabled;
  const analytics = resolveLpAnalyticsConfig(env);
  const csp = buildLpContentSecurityPolicy(undefined, { analytics });
  const fallbackText = content.tokushoho.disclosureOnRequestText;

  const rowsHtml = content.tokushoho.rows
    .map((row) => {
      let valueHtml: string;
      if (row.dynamicSource === 'representative') {
        const value = resolveTokushohoDisclosureValue(env.LP_TOKUSHOHO_REPRESENTATIVE, fallbackText);
        valueHtml = escapeHtml(value);
      } else if (row.dynamicSource === 'address') {
        const value = resolveTokushohoDisclosureValue(env.LP_TOKUSHOHO_ADDRESS, fallbackText);
        valueHtml = escapeHtml(value);
      } else if (row.dynamicSource === 'phone') {
        const value = resolveTokushohoDisclosureValue(env.LP_TOKUSHOHO_PHONE, fallbackText);
        valueHtml = escapeHtml(value);
      } else if (row.dynamicSource === 'contactEmail') {
        if (tokushohoContactEmail) {
          const escapedEmail = escapeHtml(tokushohoContactEmail);
          const escapedHref = escapeHtml(buildMailtoHref(tokushohoContactEmail));
          valueHtml = `<a class="lp-inline-link lp-tokushoho-email" href="${escapedHref}" data-contact-link="email">${escapedEmail}</a>`;
        } else {
          valueHtml = escapeHtml(fallbackText);
        }
      } else {
        valueHtml = escapeHtml(row.value ?? '');
      }

      return [
        `          <div class="lp-tokushoho-row" data-tokushoho-field="${escapeHtml(row.id)}">`,
        `            <dt>${escapeHtml(row.label)}</dt>`,
        `            <dd>${valueHtml}</dd>`,
        '          </div>',
      ].join('\n');
    })
    .join('\n');

  const html = [
    '<!DOCTYPE html>',
    '<html lang="ja">',
    renderHead({
      title: content.seo.tokushohoTitle,
      description: content.seo.tokushohoDescription,
      canonicalUrl,
      ogImageUrl,
      isProd,
      content,
      analytics,
      includeScript: false,
    }),
    '<body>',
    `  <a class="lp-skip-link" href="#main-content">${escapeHtml(content.ui.skipToMain)}</a>`,
    renderHeader(content, consultFormUrl, { stripeCheckoutEnabled, isTopPage: false }),
    '  <main id="main-content" class="lp-privacy-main">',
    '    <div class="lp-container">',
    '      <article class="lp-privacy-article lp-tokushoho-article">',
    `        <h1 class="lp-privacy-title">${escapeHtml(content.tokushoho.heading)}</h1>`,
    `        <p class="lp-privacy-lead">${escapeHtml(content.tokushoho.lead)}</p>`,
    '        <dl class="lp-tokushoho-dl">',
    rowsHtml,
    '        </dl>',
    '        <div class="lp-privacy-back">',
    `          <a class="lp-btn lp-btn-outline" href="/">${escapeHtml(content.ui.backToTopLabel)}</a>`,
    '        </div>',
    '      </article>',
    '    </div>',
    '  </main>',
    renderFooter(content, contactFormUrl, footerContactEmail, true),
    '</body>',
    '</html>',
  ].join('\n');

  return { html, csp };
}

export interface RenderSignupThanksContext extends RenderPageContext {
  sessionId?: string | null;
  trial?: string | null;
}

export function renderSignupThanksHtml(ctx: RenderSignupThanksContext): {
  html: string;
  csp: string;
  officialLineUrl: string;
  referenceCode: string | null;
} {
  const { content, env, requestUrl, headers, sessionId, trial } = ctx;
  const isProd = isProdEnv(env);
  const siteBase = resolveSiteBaseUrl(env, requestUrl, headers);
  const canonicalUrl = `${siteBase}/signup/thanks`;
  const ogImageUrl = `${siteBase}${content.seo.ogImagePath}`;
  const consultFormUrl = resolveConsultFormUrl(env, content);
  const contactFormUrl = resolveContactFormUrl(env, content);
  const footerContactEmail = resolveContactEmail(env);
  const officialLineUrl = resolveOfficialLineUrl(env);
  const referenceCode = formatThanksReferenceCode(sessionId);
  const stripeCheckoutEnabled = resolveSelfServeCheckoutReadiness(env).enabled;
  const analytics = resolveLpAnalyticsConfig(env);
  const csp = buildLpContentSecurityPolicy(undefined, { analytics });
  const thanks = content.signupThanks;
  const variant = trial === '0' ? 'no_trial' : 'trial';
  const copy = variant === 'no_trial' ? thanks.noTrial : thanks;
  const headingText = copy.heading;
  const leadText = copy.lead;
  const reminderText = copy.trialReminder;
  const descriptionText = variant === 'no_trial' ? thanks.noTrial.description : content.seo.signupThanksDescription;

  const stepsHtml = thanks.steps
    .map(
      (step, index) => [
        '          <li class="lp-thanks-step">',
        `            <span class="lp-thanks-step-num" aria-hidden="true">${String(index + 1)}</span>`,
        `            <span class="lp-thanks-step-text">${escapeHtml(step)}</span>`,
        '          </li>',
      ].join('\n'),
    )
    .join('\n');

  const referenceHtml = referenceCode
    ? [
        '        <div class="lp-thanks-ref" data-thanks-reference>',
        `          <p class="lp-thanks-ref-label">${escapeHtml(thanks.referenceLabel)}</p>`,
        `          <p class="lp-thanks-ref-code" data-thanks-reference-code>${escapeHtml(referenceCode)}</p>`,
        `          <p class="lp-thanks-ref-note">${escapeHtml(thanks.referenceNote)}</p>`,
        '        </div>',
      ].join('\n')
    : '';

  const lineAriaLabel = escapeHtml(`${thanks.lineButtonLabel}${content.cta.externalLinkAriaSuffix}`);

  const html = [
    '<!DOCTYPE html>',
    '<html lang="ja">',
    renderHead({
      title: content.seo.signupThanksTitle,
      description: descriptionText,
      canonicalUrl,
      ogImageUrl,
      isProd,
      forceNoindex: true,
      content,
      analytics,
      includeScript: false,
    }),
    '<body>',
    `  <a class="lp-skip-link" href="#main-content">${escapeHtml(content.ui.skipToMain)}</a>`,
    renderHeader(content, consultFormUrl, { stripeCheckoutEnabled, isTopPage: false }),
    '  <main id="main-content" class="lp-privacy-main lp-thanks-main">',
    '    <div class="lp-container">',
    '      <article class="lp-privacy-article lp-thanks-article" data-thanks-variant="' + variant + '">',
    '        <div class="lp-plan-accent-bar" aria-hidden="true"></div>',
    '        <div class="lp-thanks-hero">',
    `          <span class="lp-thanks-check" aria-hidden="true">${SVG_CHECK_CIRCLE}</span>`,
    `          <h1 class="lp-privacy-title lp-thanks-title">${escapeHtml(headingText)}</h1>`,
    `          <p class="lp-privacy-lead lp-thanks-lead">${escapeHtml(leadText)}</p>`,
    '        </div>',
    '        <section class="lp-thanks-line-card" data-official-line-card>',
    '          <div class="lp-thanks-line-head">',
    `            ${SVG_LINE_BUBBLE}`,
    '            <div class="lp-thanks-line-title-group">',
    `              <h2 class="lp-thanks-line-title">${escapeHtml(thanks.lineCardTitle)}</h2>`,
    `              <p class="lp-thanks-line-id"><span>${escapeHtml(thanks.lineBasicIdLabel)}</span><strong>${escapeHtml(thanks.lineBasicId)}</strong></p>`,
    '            </div>',
    '          </div>',
    `          <p class="lp-thanks-notice">${escapeHtml(thanks.onboardingNotice)}</p>`,
    `          <a class="lp-btn lp-btn-primary lp-thanks-line-btn" href="${escapeHtml(officialLineUrl)}" target="_blank" rel="noopener noreferrer" aria-label="${lineAriaLabel}" data-official-line-cta="true"><span>${escapeHtml(thanks.lineButtonLabel)}</span>${SVG_ARROW_RIGHT}</a>`,
    `          <p class="lp-thanks-line-help">${escapeHtml(thanks.lineHelpNote)}</p>`,
    '        </section>',
    referenceHtml,
    '        <section class="lp-thanks-steps-section">',
    `          <h2 class="lp-thanks-steps-heading">${escapeHtml(thanks.stepsHeading)}</h2>`,
    '          <ol class="lp-thanks-steps">',
    stepsHtml,
    '          </ol>',
    '        </section>',
    `        <p class="lp-thanks-trial-note">${escapeHtml(reminderText)}</p>`,
    '        <div class="lp-privacy-back">',
    `          <a class="lp-btn lp-btn-outline" href="/">${escapeHtml(content.ui.backToTopLabel)}</a>`,
    '        </div>',
    '      </article>',
    '    </div>',
    '  </main>',
    renderFooter(content, contactFormUrl, footerContactEmail, true),
    '</body>',
    '</html>',
  ].filter(Boolean).join('\n');

  return { html, csp, officialLineUrl, referenceCode };
}
