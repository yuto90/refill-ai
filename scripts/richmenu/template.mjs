export const DEFAULT_WIDTH = 2500;
export const DEFAULT_HEIGHT = 843;
export const DEFAULT_THEME_COLOR = '#1E6B52';
export const CHAT_BAR_TEXT = 'メニュー';
export const LIFF_BASE_URL = 'https://liff.line.me';
export const LIFF_ID_PATTERN = /^\d+-[A-Za-z0-9]+(?![\s\S])/;
export const WAITLIST_BUTTON_LABEL = 'キャンセル待ち';
export const WAITLIST_REGISTER_TAB = 'register';
export const FONT_FAMILY = 'BIZ UDPGothic';

export function isValidLiffId(liffId) {
  return typeof liffId === 'string' && LIFF_ID_PATTERN.test(liffId);
}

export function buildLiffUri(liffId, tab = WAITLIST_REGISTER_TAB) {
  if (!isValidLiffId(liffId)) {
    throw new Error('LIFF ID の形式が不正です。数字-英数字（例: 2000000000-AbCdEfGh）の形式で指定してください。');
  }
  if (tab !== WAITLIST_REGISTER_TAB) {
    throw new Error(`LIFF タブ指定が不正です: ${String(tab)}`);
  }
  return `${LIFF_BASE_URL}/${liffId}?tab=${tab}`;
}

export function buildRichMenuAreas({
  liffId,
  width = DEFAULT_WIDTH,
  height = DEFAULT_HEIGHT,
}) {
  if (!isValidLiffId(liffId)) {
    throw new Error('LIFF ID の形式が不正です。数字-英数字（例: 2000000000-AbCdEfGh）の形式で指定してください。');
  }
  if (!Number.isInteger(width) || width < 1 || !Number.isInteger(height) || height < 1) {
    throw new Error('リッチメニューのサイズが不正です。');
  }

  return [
    {
      bounds: { x: 0, y: 0, width, height },
      action: {
        type: 'uri',
        label: WAITLIST_BUTTON_LABEL,
        uri: buildLiffUri(liffId, WAITLIST_REGISTER_TAB),
      },
    },
  ];
}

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
  const primarySubText = isLightTheme ? '#334155' : mixColors(color, '#FFFFFF', 0.86);
  const accentBarBg = isLightTheme
    ? mixColors(color, '#000000', 0.14)
    : mixColors(color, '#FFFFFF', 0.22);

  const headerBg = mixColors(color, '#000000', isLightTheme ? 0.1 : 0.24);
  const headerText = relativeLuminance(headerBg) > 0.55 ? '#1A202C' : '#FFFFFF';
  const dividerColor = isLightTheme ? 'rgba(15, 23, 42, 0.16)' : 'rgba(255, 255, 255, 0.24)';

  const headerHeight = hasStoreName ? 176 : 0;
  const contentTop = headerHeight;
  const contentHeight = height - contentTop;
  const centerX = Math.floor(width / 2);

  const frameInsetX = 88;
  const frameInsetTop = hasStoreName ? 40 : 56;
  const frameInsetBottom = hasStoreName ? 56 : 72;
  const iconCenterY = contentTop + Math.round(contentHeight * 0.30);
  const titleY = contentTop + Math.round(contentHeight * 0.63);
  const subTitleY = contentTop + Math.round(contentHeight * 0.78);
  const iconRadius = hasStoreName ? 80 : 94;
  const titleFontSize = hasStoreName ? 96 : 104;
  const subTitleFontSize = hasStoreName ? 42 : 44;

  const headerMarkup = hasStoreName
    ? `
  <rect x="0" y="0" width="${width}" height="${headerHeight}" fill="${headerBg}" />
  <line x1="0" y1="${headerHeight}" x2="${width}" y2="${headerHeight}" stroke="${dividerColor}" stroke-width="4" />
  <text x="${centerX}" y="${Math.round(headerHeight * 0.63)}" text-anchor="middle" fill="${headerText}" font-family="${FONT_FAMILY}" font-size="${storeNameFontSize(trimmedStoreName)}" font-weight="700" letter-spacing="4">${escapeXml(trimmedStoreName)}</text>`
    : '';

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">
  <rect x="0" y="${contentTop}" width="${width}" height="${contentHeight}" fill="${primaryPanelBg}" />
  <rect x="0" y="${height - 16}" width="${width}" height="16" fill="${accentBarBg}" />
  <rect x="${frameInsetX}" y="${contentTop + frameInsetTop}" width="${width - frameInsetX * 2}" height="${contentHeight - frameInsetTop - frameInsetBottom}" rx="32" fill="none" stroke="${dividerColor}" stroke-width="4" />${headerMarkup}

  <!-- Single full-width waitlist button -->
  <circle cx="${centerX}" cy="${iconCenterY}" r="${iconRadius}" fill="${primaryIconBg}" />
  <g transform="translate(${centerX - 44}, ${iconCenterY - 44})" fill="none" stroke="${onThemeText}" stroke-width="7" stroke-linecap="round" stroke-linejoin="round">
    <path d="M44 10 V18" />
    <path d="M24 44 C24 28 32 18 44 18 C56 18 64 28 64 44 L70 58 H18 L24 44 Z" />
    <path d="M36 66 C38 73 50 73 52 66" />
  </g>
  <text x="${centerX}" y="${titleY}" text-anchor="middle" fill="${onThemeText}" font-family="${FONT_FAMILY}" font-size="${titleFontSize}" font-weight="700" letter-spacing="4">${escapeXml(WAITLIST_BUTTON_LABEL)}</text>
  <text x="${centerX}" y="${subTitleY}" text-anchor="middle" fill="${primarySubText}" font-family="${FONT_FAMILY}" font-size="${subTitleFontSize}" font-weight="400">登録・確認・解除はこちら（空きが出たら LINE でお知らせ）</text>
</svg>
`;
}
