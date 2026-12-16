import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Resvg } from '@resvg/resvg-js';

export const APPLE_TOUCH_ICON_SIZE = 180;

const DEFAULT_OUTPUT_PATH = fileURLToPath(
  new URL('../../public/lp/apple-touch-icon.png', import.meta.url),
);

export function buildAppleTouchIconSvg() {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${APPLE_TOUCH_ICON_SIZE}" height="${APPLE_TOUCH_ICON_SIZE}" viewBox="0 0 ${APPLE_TOUCH_ICON_SIZE} ${APPLE_TOUCH_ICON_SIZE}">
  <defs>
    <linearGradient id="ati-bg" x1="0" y1="0" x2="180" y2="180" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="#00C897" />
      <stop offset="100%" stop-color="#008E76" />
    </linearGradient>
    <linearGradient id="ati-header" x1="8" y1="15" x2="94" y2="37" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="#00C897" />
      <stop offset="100%" stop-color="#00B884" />
    </linearGradient>
    <linearGradient id="ati-grid" x1="17" y1="43" x2="84" y2="89" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="#00C897" />
      <stop offset="100%" stop-color="#00B884" />
    </linearGradient>
    <linearGradient id="ati-piece" x1="-18" y1="-22" x2="18" y2="18" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="#00C897" />
      <stop offset="100%" stop-color="#00B884" />
    </linearGradient>
  </defs>

  <!-- Full-bleed emerald gradient background (iOS applies rounded mask automatically) -->
  <rect x="0" y="0" width="${APPLE_TOUCH_ICON_SIZE}" height="${APPLE_TOUCH_ICON_SIZE}" fill="url(#ati-bg)" />

  <!-- Official Puzzle & Slot symbol centered with ~17% safe margin -->
  <g transform="translate(25.2, 33.6) scale(1.02)">
    <path d="M20 15H82A12 12 0 0 1 94 27V56L76 74L63.5 84V95H20A12 12 0 0 1 8 83V27A12 12 0 0 1 20 15Z" fill="#FFFFFF" />
    <path d="M8 27A12 12 0 0 1 20 15H82A12 12 0 0 1 94 27V37H8V27Z" fill="url(#ati-header)" />
    <line x1="8" y1="37" x2="94" y2="37" stroke="#1A3636" stroke-width="5" />
    <path d="M63.5 95H20A12 12 0 0 1 8 83V27A12 12 0 0 1 20 15H82A12 12 0 0 1 94 27V56" fill="none" stroke="#1A3636" stroke-width="5.5" stroke-linecap="round" stroke-linejoin="round" />
    <rect x="20.5" y="3" width="13" height="23" rx="6.5" fill="#FFFFFF" />
    <rect x="23.75" y="6" width="6.5" height="17" rx="3.25" fill="#1A3636" />
    <rect x="68.5" y="3" width="13" height="23" rx="6.5" fill="#FFFFFF" />
    <rect x="71.75" y="6" width="6.5" height="17" rx="3.25" fill="#1A3636" />
    <g fill="url(#ati-grid)">
      <rect x="34.5" y="43" width="13" height="12.5" rx="3" />
      <rect x="51.5" y="43" width="13" height="12.5" rx="3" />
      <rect x="68.5" y="43" width="13" height="12.5" rx="3" />
      <rect x="17.5" y="59.5" width="13" height="12.5" rx="3" />
      <rect x="34.5" y="59.5" width="13" height="12.5" rx="3" />
      <rect x="51.5" y="59.5" width="13" height="12.5" rx="3" />
      <rect x="17.5" y="76" width="13" height="12.5" rx="3" />
      <rect x="34.5" y="76" width="13" height="12.5" rx="3" />
    </g>
    <g stroke="#F6C728" stroke-width="3" stroke-linecap="round">
      <path d="M78.5 64.5L78 59.5" />
      <path d="M73.5 67.5L69.5 63.5" />
      <path d="M71.5 72.5L67 71.8" />
    </g>
    <path d="M111.5 44.5Q112.4 54.6 122 55.5Q112.4 56.4 111.5 66.5Q110.6 56.4 101 55.5Q110.6 54.6 111.5 44.5Z" fill="#F6C728" />
    <g transform="translate(89.5 87.5) rotate(10)">
      <path d="M-11 -15H-4.3C-4.3 -17.1 -6.3 -18.2 -6.3 -20.8C-6.3 -23.9 -3.5 -26 0 -26C3.5 -26 6.3 -23.9 6.3 -20.8C6.3 -18.2 4.3 -17.1 4.3 -15H11A4 4 0 0 1 15 -11V11A4 4 0 0 1 11 15H-11A4 4 0 0 1 -15 11V4.3C-17.1 4.3 -18.2 6.3 -20.8 6.3C-23.9 6.3 -26 3.5 -26 0C-26 -3.5 -23.9 -6.3 -20.8 -6.3C-18.2 -6.3 -17.1 -4.3 -15 -4.3V-11A4 4 0 0 1 -11 -15Z" fill="url(#ati-piece)" stroke="#1A3636" stroke-width="5" stroke-linejoin="round" />
      <path d="M-6.8 1.2L-1.8 6.2L8.4 -4.8" fill="none" stroke="#FFFFFF" stroke-width="4.5" stroke-linecap="round" stroke-linejoin="round" />
    </g>
  </g>
</svg>
`;
}

export function generateAppleTouchIconPng() {
  const svg = buildAppleTouchIconSvg();
  const resvg = new Resvg(svg, {
    fitTo: { mode: 'width', value: APPLE_TOUCH_ICON_SIZE },
  });
  const buffer = Buffer.from(resvg.render().asPng());
  return {
    buffer,
    svg,
    width: APPLE_TOUCH_ICON_SIZE,
    height: APPLE_TOUCH_ICON_SIZE,
  };
}

async function main() {
  const outArg = process.argv[2];
  const outputPath = outArg ? resolve(outArg) : DEFAULT_OUTPUT_PATH;
  const { buffer, width, height } = generateAppleTouchIconPng();
  await mkdir(dirname(outputPath), { recursive: true });
  await writeFile(outputPath, buffer);
  process.stdout.write(
    `Generated apple-touch-icon: ${outputPath} (${width}x${height}, ${buffer.byteLength} bytes)\n`,
  );
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
