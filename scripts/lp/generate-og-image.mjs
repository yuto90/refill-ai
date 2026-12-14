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
  headlineLine1 = 'URLを1つ置くだけで、',
  headlineLine2 = '公式LINEから美容室の',
  headlineLine3 = 'キャンセル枠を自動補充',
  subLine1 = '公式LINEに後付けできる美容室向けキャンセル枠自動補充ツール',
  subLine2 = 'ホットペッパー・Lステップと100%共存 ／ 先着3店舗・3か月無料',
} = {}) {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${OG_IMAGE_WIDTH}" height="${OG_IMAGE_HEIGHT}" viewBox="0 0 ${OG_IMAGE_WIDTH} ${OG_IMAGE_HEIGHT}">
  <defs>
    <linearGradient id="roseQuartzBg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#FAF4F6" />
      <stop offset="55%" stop-color="#FAF3F5" />
      <stop offset="100%" stop-color="#F4E7EB" />
    </linearGradient>
    <radialGradient id="marbleGlowA" cx="0.18" cy="0.22" r="0.55">
      <stop offset="0%" stop-color="#FFFFFF" stop-opacity="0.85" />
      <stop offset="100%" stop-color="#FFFFFF" stop-opacity="0" />
    </radialGradient>
    <radialGradient id="marbleGlowB" cx="0.86" cy="0.78" r="0.5">
      <stop offset="0%" stop-color="#EEDBE2" stop-opacity="0.65" />
      <stop offset="100%" stop-color="#EEDBE2" stop-opacity="0" />
    </radialGradient>
    <filter id="cardShadow" x="-10%" y="-10%" width="120%" height="125%">
      <feDropShadow dx="0" dy="14" stdDeviation="20" flood-color="#3A3331" flood-opacity="0.08" />
    </filter>
  </defs>

  <!-- Soft rose-quartz ivory marble backdrop -->
  <rect x="0" y="0" width="${OG_IMAGE_WIDTH}" height="${OG_IMAGE_HEIGHT}" fill="url(#roseQuartzBg)" />
  <rect x="0" y="0" width="${OG_IMAGE_WIDTH}" height="${OG_IMAGE_HEIGHT}" fill="url(#marbleGlowA)" />
  <rect x="0" y="0" width="${OG_IMAGE_WIDTH}" height="${OG_IMAGE_HEIGHT}" fill="url(#marbleGlowB)" />

  <!-- Subtle architectural frame hairlines -->
  <line x1="72" y1="118" x2="1128" y2="118" stroke="#DFD1D4" stroke-width="1" />
  <line x1="72" y1="564" x2="1128" y2="564" stroke="#DFD1D4" stroke-width="1" />

  <!-- Header Brand Wordmark -->
  <text x="72" y="86" fill="#3A3331" font-family="${OG_FONT_FAMILY}" font-size="34" font-weight="700" letter-spacing="1.5">${escapeXml(brandName)}</text>
  <text x="224" y="84" fill="#665C59" font-family="${OG_FONT_FAMILY}" font-size="20" font-weight="400" letter-spacing="1">${escapeXml(brandSlug)}</text>
  <text x="1128" y="84" text-anchor="end" fill="#665C59" font-family="${OG_FONT_FAMILY}" font-size="18" font-weight="400">${escapeXml(domain)}</text>

  <!-- Left Editorial Headline -->
  <text x="72" y="222" fill="#3A3331" font-family="${OG_FONT_FAMILY}" font-size="44" font-weight="700">${escapeXml(headlineLine1)}</text>
  <text x="72" y="286" fill="#3A3331" font-family="${OG_FONT_FAMILY}" font-size="44" font-weight="700">${escapeXml(headlineLine2)}</text>
  <text x="72" y="350" fill="#3A3331" font-family="${OG_FONT_FAMILY}" font-size="44" font-weight="700">${escapeXml(headlineLine3)}</text>

  <!-- Hairline divider & supporting summary -->
  <line x1="72" y1="398" x2="640" y2="398" stroke="#DFD1D4" stroke-width="1" />
  <text x="72" y="440" fill="#665C59" font-family="${OG_FONT_FAMILY}" font-size="19" font-weight="400">${escapeXml(subLine1)}</text>
  <text x="72" y="480" fill="#3A3331" font-family="${OG_FONT_FAMILY}" font-size="18" font-weight="700">${escapeXml(subLine2)}</text>

  <!-- Right Frosted Glass Live Refill Preview Card -->
  <g filter="url(#cardShadow)">
    <rect x="698" y="164" width="430" height="352" rx="18" fill="#FFFFFF" fill-opacity="0.92" stroke="#DFD1D4" stroke-width="1.5" />
  </g>

  <!-- Timeline Header Inside Card -->
  <line x1="734" y1="198" x2="734" y2="314" stroke="#DFD1D4" stroke-width="2" />
  <rect x="731.5" y="232" width="5" height="44" rx="2.5" fill="#06C755" />
  <text x="756" y="216" fill="#665C59" font-family="${OG_FONT_FAMILY}" font-size="17" font-weight="400">14:00</text>
  <text x="756" y="260" fill="#3A3331" font-family="${OG_FONT_FAMILY}" font-size="21" font-weight="700">15:00  空き枠 → 補充完了</text>
  <text x="756" y="302" fill="#665C59" font-family="${OG_FONT_FAMILY}" font-size="17" font-weight="400">16:00</text>

  <!-- Card Horizontal Hairline -->
  <line x1="726" y1="336" x2="1100" y2="336" stroke="#DFD1D4" stroke-width="1" />

  <!-- Approval Section -->
  <text x="734" y="370" fill="#665C59" font-family="${OG_FONT_FAMILY}" font-size="16" font-weight="400">公式LINE 応募</text>
  <text x="734" y="404" fill="#3A3331" font-family="${OG_FONT_FAMILY}" font-size="23" font-weight="700">山田 花子 様（再来）</text>
  <text x="734" y="434" fill="#665C59" font-family="${OG_FONT_FAMILY}" font-size="17" font-weight="400">カット＋カラー（90分）・本日 15:00〜</text>

  <!-- Single Emerald Accent Action + Secondary -->
  <rect x="734" y="454" width="166" height="42" rx="8" fill="#06C755" />
  <text x="817" y="481" text-anchor="middle" fill="#FFFFFF" font-family="${OG_FONT_FAMILY}" font-size="18" font-weight="700">OK・確定</text>
  <rect x="916" y="454" width="112" height="42" rx="8" fill="#FAF4F6" stroke="#DFD1D4" stroke-width="1.5" />
  <text x="972" y="481" text-anchor="middle" fill="#3A3331" font-family="${OG_FONT_FAMILY}" font-size="18" font-weight="400">見送り</text>

  <!-- Bottom Footer Strip -->
  <text x="72" y="596" fill="#665C59" font-family="${OG_FONT_FAMILY}" font-size="16" font-weight="400">都内美容室・先着3店舗限定 3か月無料＋初期設定代行</text>
  <text x="1128" y="596" text-anchor="end" fill="#665C59" font-family="${OG_FONT_FAMILY}" font-size="16" font-weight="400">合わなければURLを消すだけ</text>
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
