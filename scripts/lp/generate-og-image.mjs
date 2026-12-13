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
  brandName = 'アキウメ（AkiUme）',
  kicker = '公式LINEに後付けできるキャンセル枠自動補充ツール',
  headlineLine1 = 'URLを1つ置くだけで',
  headlineLine2 = '公式LINEからキャンセル枠を自動補充',
  badges = [
    'Lステップ等と100%共存',
    '既存の予約台帳は変更なし',
    '先着3店舗・3か月無料',
  ],
} = {}) {
  const badgeMarkup = badges
    .slice(0, 3)
    .map((label, idx) => {
      const y = 414 + idx * 54;
      return `
  <rect x="72" y="${y}" width="440" height="42" rx="21" fill="#E8F8EE" stroke="#B7EBCB" stroke-width="2" />
  <circle cx="98" cy="${y + 21}" r="11" fill="#06C755" />
  <path d="M93 ${y + 21} L97 ${y + 25} L104 ${y + 17}" fill="none" stroke="#FFFFFF" stroke-width="3" stroke-linecap="round" stroke-linejoin="round" />
  <text x="120" y="${y + 28}" fill="#046C2D" font-family="${OG_FONT_FAMILY}" font-size="21" font-weight="700">${escapeXml(label)}</text>`;
    })
    .join('');

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${OG_IMAGE_WIDTH}" height="${OG_IMAGE_HEIGHT}" viewBox="0 0 ${OG_IMAGE_WIDTH} ${OG_IMAGE_HEIGHT}">
  <defs>
    <linearGradient id="bgGrad" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#EFFAF3" />
      <stop offset="100%" stop-color="#FFFFFF" />
    </linearGradient>
  </defs>

  <rect x="0" y="0" width="${OG_IMAGE_WIDTH}" height="${OG_IMAGE_HEIGHT}" fill="url(#bgGrad)" />
  <rect x="0" y="0" width="${OG_IMAGE_WIDTH}" height="14" fill="#06C755" />
  <rect x="0" y="616" width="${OG_IMAGE_WIDTH}" height="14" fill="#103B25" />

  <!-- Brand Header -->
  <rect x="72" y="62" width="54" height="54" rx="14" fill="#06C755" />
  <text x="99" y="100" text-anchor="middle" fill="#FFFFFF" font-family="${OG_FONT_FAMILY}" font-size="32" font-weight="700">A</text>
  <text x="144" y="99" fill="#1C2420" font-family="${OG_FONT_FAMILY}" font-size="34" font-weight="700">${escapeXml(brandName)}</text>

  <!-- Kicker Pill -->
  <rect x="72" y="140" width="548" height="44" rx="10" fill="#103B25" />
  <text x="92" y="169" fill="#FFFFFF" font-family="${OG_FONT_FAMILY}" font-size="21" font-weight="700">${escapeXml(kicker)}</text>

  <!-- Main Headline -->
  <text x="72" y="262" fill="#1C2420" font-family="${OG_FONT_FAMILY}" font-size="50" font-weight="700">${escapeXml(headlineLine1)}</text>
  <text x="72" y="330" fill="#047A33" font-family="${OG_FONT_FAMILY}" font-size="38" font-weight="700">${escapeXml(headlineLine2)}</text>

  <!-- Trust Badges -->${badgeMarkup}

  <!-- Right Phone Preview Card -->
  <rect x="832" y="72" width="308" height="486" rx="30" fill="#FFFFFF" stroke="#CFD9D3" stroke-width="4" />
  <rect x="832" y="72" width="308" height="68" rx="30" fill="#1D2D25" />
  <rect x="832" y="110" width="308" height="30" fill="#1D2D25" />
  <text x="862" y="116" fill="#FFFFFF" font-family="${OG_FONT_FAMILY}" font-size="22" font-weight="700">公式LINE 通知</text>

  <!-- Customer Notification Bubble -->
  <rect x="854" y="164" width="264" height="162" rx="16" fill="#F4F7F5" stroke="#DFE5E1" stroke-width="2" />
  <text x="872" y="198" fill="#047A33" font-family="${OG_FONT_FAMILY}" font-size="18" font-weight="700">空き枠のご案内</text>
  <text x="872" y="232" fill="#1C2420" font-family="${OG_FONT_FAMILY}" font-size="20" font-weight="700">本日 14:00〜 空きあり</text>
  <text x="872" y="262" fill="#4B5952" font-family="${OG_FONT_FAMILY}" font-size="16" font-weight="400">希望日一致のお客さまへ通知</text>
  <rect x="872" y="278" width="228" height="34" rx="8" fill="#06C755" />
  <text x="986" y="301" text-anchor="middle" fill="#FFFFFF" font-family="${OG_FONT_FAMILY}" font-size="17" font-weight="700">1タップで応募する</text>

  <!-- Staff Approval Bubble -->
  <rect x="854" y="348" width="264" height="178" rx="16" fill="#FFFFFF" stroke="#B7EBCB" stroke-width="2" />
  <text x="872" y="382" fill="#1E40AF" font-family="${OG_FONT_FAMILY}" font-size="18" font-weight="700">スタッフ承認制</text>
  <text x="872" y="416" fill="#1C2420" font-family="${OG_FONT_FAMILY}" font-size="19" font-weight="700">応募を確認してOK</text>
  <text x="872" y="446" fill="#4B5952" font-family="${OG_FONT_FAMILY}" font-size="15" font-weight="400">OKを押した1名だけ確定</text>
  <rect x="872" y="468" width="108" height="38" rx="8" fill="#06C755" />
  <text x="926" y="493" text-anchor="middle" fill="#FFFFFF" font-family="${OG_FONT_FAMILY}" font-size="18" font-weight="700">OK</text>
  <rect x="990" y="468" width="108" height="38" rx="8" fill="#E9EFEC" />
  <text x="1044" y="493" text-anchor="middle" fill="#1C2420" font-family="${OG_FONT_FAMILY}" font-size="18" font-weight="700">見送り</text>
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
