import { mkdir, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Resvg } from '@resvg/resvg-js';

export const OG_IMAGE_WIDTH = 1200;
export const OG_IMAGE_HEIGHT = 630;
export const OG_FONT_FAMILY = 'BIZ UDPGothic';

const require = createRequire(import.meta.url);
const DEFAULT_OUTPUT_PATH = fileURLToPath(new URL('../../public/lp/og-image.png', import.meta.url));

function resolveBundledFontFiles() {
  return [
    require.resolve('@expo-google-fonts/biz-udpgothic/400Regular/BIZUDPGothic_400Regular.ttf'),
    require.resolve('@expo-google-fonts/biz-udpgothic/700Bold/BIZUDPGothic_700Bold.ttf'),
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

export function buildOgImageSvg({
  brandName = 'アキウメ',
  brandSlug = 'akiume',
  domain = 'akiume.sagaraka.jp',
  headlineLine1 = '今の公式LINEはそのまま。',
  headlineLine2 = 'キャンセル枠だけ、',
  headlineLine3 = '自動で埋める。',
  subLine1 = '予約台帳も普段のLINE運用も変えずに、URLを1つ置くだけ',
  subLine2 = '月額2,980円（税込）・初期費用0円 ／ 先着3店舗・3か月無料',
} = {}) {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${OG_IMAGE_WIDTH}" height="${OG_IMAGE_HEIGHT}" viewBox="0 0 ${OG_IMAGE_WIDTH} ${OG_IMAGE_HEIGHT}">
  <defs>
    <linearGradient id="whatyaBg" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="#FFFFFF" />
      <stop offset="100%" stop-color="#F5F7FA" />
    </linearGradient>
    <linearGradient id="phoneBar" x1="0" y1="0" x2="1" y2="0">
      <stop offset="0%" stop-color="#06C755" />
      <stop offset="100%" stop-color="#00A2DE" />
    </linearGradient>
    <linearGradient id="multiLine" x1="0" y1="0" x2="1" y2="0">
      <stop offset="0%" stop-color="#E7316E" />
      <stop offset="36%" stop-color="#F6AC0E" />
      <stop offset="72%" stop-color="#06C755" />
      <stop offset="100%" stop-color="#00A2DE" />
    </linearGradient>
    <filter id="cardShadow" x="-10%" y="-10%" width="125%" height="125%">
      <feDropShadow dx="0" dy="14" stdDeviation="20" flood-color="#0F172A" flood-opacity="0.09" />
    </filter>
  </defs>

  <!-- Clean white to pale cool-gray backdrop -->
  <rect x="0" y="0" width="${OG_IMAGE_WIDTH}" height="${OG_IMAGE_HEIGHT}" fill="url(#whatyaBg)" />
  <rect x="0" y="0" width="${OG_IMAGE_WIDTH}" height="6" fill="url(#multiLine)" />

  <!-- Subtle WhatYa-style geometric accents -->
  <circle cx="1175" cy="48" r="108" fill="none" stroke="#F6AC0E" stroke-width="4" />
  <circle cx="42" cy="596" r="96" fill="none" stroke="#F6AC0E" stroke-width="4" />
  <circle cx="468" cy="146" r="22" fill="none" stroke="#CBD5E1" stroke-width="2" stroke-dasharray="5 5" />
  <polygon points="620,124 638,134 620,144" fill="#00A2DE" />
  <polygon points="106,500 122,490 122,510" fill="#00A2DE" />
  <circle cx="644" cy="516" r="6" fill="#E7316E" fill-opacity="0.8" />

  <!-- Header Brand Mark + Wordmark -->
  <g transform="translate(72, 48)">
    <path d="M10 26L20 6" stroke="#1A1A1A" stroke-width="3.6" stroke-linecap="round" />
    <circle cx="6" cy="10" r="3" fill="#06C755" />
    <circle cx="24" cy="10" r="2.8" fill="#00A2DE" />
    <circle cx="7.5" cy="22" r="2.6" fill="#E7316E" />
    <circle cx="24" cy="22" r="3" fill="#F6AC0E" />
  </g>
  <text x="114" y="74" fill="#1A1A1A" font-family="${OG_FONT_FAMILY}" font-size="32" font-weight="700" letter-spacing="1">${escapeXml(brandName)}</text>
  <text x="256" y="72" fill="#666666" font-family="${OG_FONT_FAMILY}" font-size="20" font-weight="400">${escapeXml(brandSlug)}</text>
  <text x="1128" y="72" text-anchor="end" fill="#666666" font-family="${OG_FONT_FAMILY}" font-size="18" font-weight="400">${escapeXml(domain)}</text>

  <line x1="72" y1="106" x2="1128" y2="106" stroke="#E2E8F0" stroke-width="1" />

  <!-- Left Bold SaaS Headline -->
  <text x="72" y="210" fill="#1A1A1A" font-family="${OG_FONT_FAMILY}" font-size="44" font-weight="700">${escapeXml(headlineLine1)}</text>
  <text x="72" y="274" fill="#05863A" font-family="${OG_FONT_FAMILY}" font-size="46" font-weight="700">${escapeXml(headlineLine2)}</text>
  <text x="72" y="338" fill="#05863A" font-family="${OG_FONT_FAMILY}" font-size="46" font-weight="700">${escapeXml(headlineLine3)}</text>

  <line x1="72" y1="386" x2="628" y2="386" stroke="#E2E8F0" stroke-width="1.5" />
  <text x="72" y="428" fill="#666666" font-family="${OG_FONT_FAMILY}" font-size="20" font-weight="400">${escapeXml(subLine1)}</text>
  <text x="72" y="468" fill="#1A1A1A" font-family="${OG_FONT_FAMILY}" font-size="19" font-weight="700">${escapeXml(subLine2)}</text>

  <!-- Right White-Bezel Phone Preview -->
  <g filter="url(#cardShadow)">
    <rect x="694" y="138" width="434" height="404" rx="28" fill="#FFFFFF" stroke="#E2E8F0" stroke-width="2" />
  </g>
  <rect x="712" y="156" width="398" height="22" rx="11" fill="url(#phoneBar)" />

  <!-- Approval Card Inside Phone -->
  <rect x="716" y="194" width="390" height="122" rx="14" fill="#F8FAFC" stroke="#E2E8F0" stroke-width="1.2" />
  <text x="736" y="226" fill="#666666" font-family="${OG_FONT_FAMILY}" font-size="15" font-weight="400">本日 15:00〜（90分）空き枠への応募</text>
  <text x="736" y="256" fill="#1A1A1A" font-family="${OG_FONT_FAMILY}" font-size="20" font-weight="700">山田 花子 様（再来）・90分コース</text>
  <rect x="736" y="270" width="164" height="34" rx="8" fill="#05863A" />
  <text x="818" y="293" text-anchor="middle" fill="#FFFFFF" font-family="${OG_FONT_FAMILY}" font-size="16" font-weight="700">OK・確定</text>
  <rect x="914" y="270" width="110" height="34" rx="8" fill="#FFFFFF" stroke="#CBD5E1" stroke-width="1.2" />
  <text x="969" y="293" text-anchor="middle" fill="#1A1A1A" font-family="${OG_FONT_FAMILY}" font-size="16" font-weight="400">見送り</text>

  <!-- Timeline Ascending Order Inside Phone -->
  <rect x="716" y="330" width="390" height="192" rx="14" fill="#FFFFFF" stroke="#E2E8F0" stroke-width="1.2" />
  <rect x="732" y="346" width="358" height="34" rx="8" fill="#F5F7FA" />
  <text x="752" y="369" fill="#666666" font-family="${OG_FONT_FAMILY}" font-size="16" font-weight="700">11:00   満席</text>

  <rect x="732" y="388" width="358" height="34" rx="8" fill="#F5F7FA" />
  <text x="752" y="411" fill="#666666" font-family="${OG_FONT_FAMILY}" font-size="16" font-weight="700">13:00   満席</text>

  <rect x="732" y="430" width="358" height="38" rx="8" fill="#ECFDF3" stroke="#06C755" stroke-width="1.2" />
  <circle cx="754" cy="449" r="9" fill="#06C755" />
  <path d="M749.5 449.2L752.8 452.2L758.5 446" fill="none" stroke="#FFFFFF" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" />
  <text x="774" y="455" fill="#047A34" font-family="${OG_FONT_FAMILY}" font-size="17" font-weight="700">15:00   補充完了・満席</text>

  <rect x="732" y="476" width="358" height="34" rx="8" fill="#F5F7FA" />
  <text x="752" y="499" fill="#666666" font-family="${OG_FONT_FAMILY}" font-size="16" font-weight="700">17:00   満席</text>

  <!-- Bottom Footer Strip -->
  <line x1="72" y1="566" x2="1128" y2="566" stroke="#E2E8F0" stroke-width="1" />
  <text x="72" y="598" fill="#666666" font-family="${OG_FONT_FAMILY}" font-size="16" font-weight="400">既存の予約台帳・配信ツールと100%共存</text>
  <text x="1128" y="598" text-anchor="end" fill="#666666" font-family="${OG_FONT_FAMILY}" font-size="16" font-weight="400">合わなければURLを消すだけ</text>
</svg>
`;
}

export function generateOgImagePng(options = {}) {
  const svg = buildOgImageSvg(options);
  const resvg = new Resvg(svg, {
    fitTo: { mode: 'width', value: OG_IMAGE_WIDTH },
    font: {
      fontFiles: resolveBundledFontFiles(),
      loadSystemFonts: false,
      defaultFontFamily: OG_FONT_FAMILY,
    },
  });
  const buffer = Buffer.from(resvg.render().asPng());
  return { buffer, svg, width: OG_IMAGE_WIDTH, height: OG_IMAGE_HEIGHT };
}

async function main() {
  const outArg = process.argv[2];
  const outputPath = outArg ? resolve(outArg) : DEFAULT_OUTPUT_PATH;
  const { buffer, width, height } = generateOgImagePng();
  await mkdir(dirname(outputPath), { recursive: true });
  await writeFile(outputPath, buffer);
  process.stdout.write(`Generated OGP image: ${outputPath} (${width}x${height}, ${buffer.byteLength} bytes)\n`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
