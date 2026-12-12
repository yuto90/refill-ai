export const DEFAULT_WIDTH = 2500;
export const DEFAULT_HEIGHT = 843;
export const DEFAULT_THEME_COLOR = '#1E6B52';
export const CHAT_BAR_TEXT = 'メニュー';
export const BOOKING_LABEL = '新規予約';
export const BOOKING_POSTBACK_DATA = 'action=start_booking';
export const CANCEL_LABEL = '予約の変更・キャンセル';
export const CANCEL_POSTBACK_DATA = 'action=start_cancel';
export const FONT_FAMILY = 'BIZ UDPGothic';

function escapeXml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

function hexToRgb(hex) {
  const normalized = hex.slice(1);
  return {
    r: Number.parseInt(normalized.slice(0, 2), 16),
    g: Number.parseInt(normalized.slice(2, 4), 16),
    b: Number.parseInt(normalized.slice(4, 6), 16),
  };
}

function rgbToHex({ r, g, b }) {
  const toHex = (channel) =>
    Math.max(0, Math.min(255, Math.round(channel)))
      .toString(16)
      .padStart(2, '0');
  return `#${toHex(r)}${toHex(g)}${toHex(b)}`;
}

function mixColors(hexA, hexB, weightB) {
  const a = hexToRgb(hexA);
  const b = hexToRgb(hexB);
  const weightA = 1 - weightB;
  return rgbToHex({
    r: a.r * weightA + b.r * weightB,
    g: a.g * weightA + b.g * weightB,
    b: a.b * weightA + b.b * weightB,
  });
}

function relativeLuminance(hex) {
  const { r, g, b } = hexToRgb(hex);
  const linear = [r, g, b].map((channel) => {
    const s = channel / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * linear[0] + 0.7152 * linear[1] + 0.0722 * linear[2];
}

function storeNameFontSize(storeName) {
  const length = [...storeName].length;
  if (length <= 16) return 68;
  if (length <= 24) return 56;
  if (length <= 34) return 46;
  return 38;
}

export function buildRichMenuSvg({
  storeName,
  color = DEFAULT_THEME_COLOR,
  width = DEFAULT_WIDTH,
  height = DEFAULT_HEIGHT,
} = {}) {
  const trimmedStoreName = typeof storeName === 'string' ? storeName.trim() : '';
  const hasStoreName = trimmedStoreName.length > 0;

  const isLightTheme = relativeLuminance(color) > 0.55;
  const onThemeText = isLightTheme ? '#1A202C' : '#FFFFFF';
  const primaryPanelBg = color;
  const primaryIconBg = isLightTheme
    ? mixColors(color, '#000000', 0.12)
    : mixColors(color, '#FFFFFF', 0.16);
  const primarySubText = isLightTheme ? '#334155' : mixColors(color, '#FFFFFF', 0.85);

  const secondaryPanelBg = '#F8FAFC';
  const secondaryText = '#1E293B';
  const secondarySubText = '#475569';
  const secondaryIconBg = mixColors(color, '#FFFFFF', 0.86);
  const secondaryIconStroke = isLightTheme ? '#1E293B' : color;

  const headerBg = mixColors(color, '#000000', isLightTheme ? 0.1 : 0.24);
  const headerText = relativeLuminance(headerBg) > 0.55 ? '#1A202C' : '#FFFFFF';
  const dividerColor = isLightTheme ? 'rgba(15, 23, 42, 0.16)' : 'rgba(255, 255, 255, 0.24)';

  const halfWidth = Math.floor(width / 2);
  const headerHeight = hasStoreName ? 176 : 0;
  const contentTop = headerHeight;
  const contentHeight = height - contentTop;
  const leftCenterX = Math.floor(halfWidth / 2);
  const rightCenterX = halfWidth + Math.floor((width - halfWidth) / 2);

  const iconCenterY = contentTop + Math.round(contentHeight * 0.34);
  const titleY = contentTop + Math.round(contentHeight * 0.65);
  const subTitleY = contentTop + Math.round(contentHeight * 0.78);
  const iconRadius = hasStoreName ? 84 : 96;

  const headerMarkup = hasStoreName
    ? `
  <rect x="0" y="0" width="${width}" height="${headerHeight}" fill="${headerBg}" />
  <line x1="0" y1="${headerHeight}" x2="${width}" y2="${headerHeight}" stroke="${dividerColor}" stroke-width="4" />
  <text x="${Math.floor(width / 2)}" y="${Math.round(headerHeight * 0.63)}" text-anchor="middle" fill="${headerText}" font-family="${FONT_FAMILY}" font-size="${storeNameFontSize(trimmedStoreName)}" font-weight="700" letter-spacing="4">${escapeXml(trimmedStoreName)}</text>`
    : '';

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">
  <rect x="0" y="${contentTop}" width="${halfWidth}" height="${contentHeight}" fill="${primaryPanelBg}" />
  <rect x="${halfWidth}" y="${contentTop}" width="${width - halfWidth}" height="${contentHeight}" fill="${secondaryPanelBg}" />
  <line x1="${halfWidth}" y1="${contentTop}" x2="${halfWidth}" y2="${height}" stroke="#CBD5E1" stroke-width="4" />
  <rect x="${halfWidth}" y="${height - 16}" width="${width - halfWidth}" height="16" fill="${color}" />${headerMarkup}

  <!-- Left panel: New booking -->
  <circle cx="${leftCenterX}" cy="${iconCenterY}" r="${iconRadius}" fill="${primaryIconBg}" />
  <g transform="translate(${leftCenterX - 44}, ${iconCenterY - 44})" fill="none" stroke="${onThemeText}" stroke-width="7" stroke-linecap="round" stroke-linejoin="round">
    <rect x="8" y="16" width="72" height="64" rx="10" />
    <line x1="8" y1="36" x2="80" y2="36" />
    <line x1="28" y1="6" x2="28" y2="24" />
    <line x1="60" y1="6" x2="60" y2="24" />
    <line x1="44" y1="48" x2="44" y2="68" />
    <line x1="34" y1="58" x2="54" y2="58" />
  </g>
  <text x="${leftCenterX}" y="${titleY}" text-anchor="middle" fill="${onThemeText}" font-family="${FONT_FAMILY}" font-size="96" font-weight="700" letter-spacing="4">${escapeXml(BOOKING_LABEL)}</text>
  <text x="${leftCenterX}" y="${subTitleY}" text-anchor="middle" fill="${primarySubText}" font-family="${FONT_FAMILY}" font-size="40" font-weight="400">日時を選んでかんたん予約</text>

  <!-- Right panel: Change / Cancel -->
  <circle cx="${rightCenterX}" cy="${iconCenterY}" r="${iconRadius}" fill="${secondaryIconBg}" />
  <g transform="translate(${rightCenterX - 44}, ${iconCenterY - 44})" fill="none" stroke="${secondaryIconStroke}" stroke-width="7" stroke-linecap="round" stroke-linejoin="round">
    <rect x="8" y="16" width="72" height="64" rx="10" />
    <line x1="8" y1="36" x2="80" y2="36" />
    <line x1="28" y1="6" x2="28" y2="24" />
    <line x1="60" y1="6" x2="60" y2="24" />
    <path d="M30 58 H58 M48 48 L58 58 L48 68" />
  </g>
  <text x="${rightCenterX}" y="${titleY}" text-anchor="middle" fill="${secondaryText}" font-family="${FONT_FAMILY}" font-size="80" font-weight="700" letter-spacing="2">${escapeXml(CANCEL_LABEL)}</text>
  <text x="${rightCenterX}" y="${subTitleY}" text-anchor="middle" fill="${secondarySubText}" font-family="${FONT_FAMILY}" font-size="40" font-weight="400">予約日時の変更・取り消し</text>
</svg>
`;
}
