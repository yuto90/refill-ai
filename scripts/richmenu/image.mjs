import { createRequire } from 'node:module';
import { Resvg } from '@resvg/resvg-js';
import {
  buildRichMenuSvg,
  DEFAULT_HEIGHT,
  DEFAULT_THEME_COLOR,
  DEFAULT_WIDTH,
  FONT_FAMILY,
} from './template.mjs';

export const MAX_IMAGE_BYTES = 1024 * 1024;
export const MIN_IMAGE_WIDTH = 800;
export const MAX_IMAGE_WIDTH = 2500;
export const MIN_IMAGE_HEIGHT = 250;
export const MIN_ASPECT_RATIO = 1.45;

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const JPEG_SOF_MARKERS = new Set([
  0xc0, 0xc1, 0xc2, 0xc3,
  0xc5, 0xc6, 0xc7,
  0xc9, 0xca, 0xcb,
  0xcd, 0xce, 0xcf,
]);

const require = createRequire(import.meta.url);

function resolveBundledFontFiles() {
  return [
    require.resolve('@expo-google-fonts/biz-udpgothic/400Regular/BIZUDPGothic_400Regular.ttf'),
    require.resolve('@expo-google-fonts/biz-udpgothic/700Bold/BIZUDPGothic_700Bold.ttf'),
  ];
}

function parsePngDimensions(buffer) {
  if (buffer.length < 24) {
    throw new Error('PNG 画像のデータが破損しています（ヘッダ不足）。');
  }
  const chunkType = buffer.subarray(12, 16).toString('ascii');
  if (chunkType !== 'IHDR') {
    throw new Error('PNG 画像の IHDR チャンクが見つかりません。');
  }
  const width = buffer.readUInt32BE(16);
  const height = buffer.readUInt32BE(20);
  if (width === 0 || height === 0) {
    throw new Error('PNG 画像のサイズが不正です。');
  }
  return { format: 'png', contentType: 'image/png', width, height };
}

function parseJpegDimensions(buffer) {
  let offset = 2;
  while (offset + 1 < buffer.length) {
    while (offset < buffer.length && buffer[offset] === 0xff) {
      offset += 1;
    }
    if (offset >= buffer.length) break;
    const marker = buffer[offset];
    offset += 1;

    // Standalone markers without length
    if (marker === 0xd8 || marker === 0xd9 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      if (marker === 0xd9) break;
      continue;
    }
    // Start of scan: image data follows
    if (marker === 0xda) break;

    if (offset + 2 > buffer.length) {
      throw new Error('JPEG 画像のデータが破損しています。');
    }
    const segmentLength = buffer.readUInt16BE(offset);
    if (segmentLength < 2 || offset + segmentLength > buffer.length) {
      throw new Error('JPEG 画像のセグメント長が不正です。');
    }
    if (JPEG_SOF_MARKERS.has(marker)) {
      if (segmentLength < 7) {
        throw new Error('JPEG 画像の SOF ヘッダが不正です。');
      }
      const height = buffer.readUInt16BE(offset + 3);
      const width = buffer.readUInt16BE(offset + 5);
      if (width === 0 || height === 0) {
        throw new Error('JPEG 画像のサイズが不正です。');
      }
      return { format: 'jpeg', contentType: 'image/jpeg', width, height };
    }
    offset += segmentLength;
  }
  throw new Error('JPEG 画像のサイズ情報を読み取れませんでした。');
}

export function inspectImageBuffer(input) {
  const buffer = Buffer.isBuffer(input) ? input : Buffer.from(input);
  if (buffer.length === 0) {
    throw new Error('画像ファイルが空です。PNG または JPEG 形式の画像を指定してください。');
  }
  if (buffer.length >= 8 && buffer.subarray(0, 8).equals(PNG_SIGNATURE)) {
    return { ...parsePngDimensions(buffer), byteLength: buffer.length };
  }
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return { ...parseJpegDimensions(buffer), byteLength: buffer.length };
  }
  throw new Error('未対応の画像形式です。PNG または JPEG 形式の画像を指定してください。');
}

export function validateRichMenuImage(input) {
  const buffer = Buffer.isBuffer(input) ? input : Buffer.from(input);
  const meta = inspectImageBuffer(buffer);
  if (meta.byteLength > MAX_IMAGE_BYTES) {
    throw new Error(
      `画像サイズが上限を超えています（${meta.byteLength} bytes > 1MB / ${MAX_IMAGE_BYTES} bytes）。`,
    );
  }
  if (meta.width < MIN_IMAGE_WIDTH || meta.width > MAX_IMAGE_WIDTH) {
    throw new Error(
      `画像の幅が LINE リッチメニューの仕様外です（幅 ${meta.width}px、許容範囲 ${MIN_IMAGE_WIDTH}〜${MAX_IMAGE_WIDTH}px）。`,
    );
  }
  if (meta.height < MIN_IMAGE_HEIGHT) {
    throw new Error(
      `画像の高さが LINE リッチメニューの仕様外です（高さ ${meta.height}px、下限 ${MIN_IMAGE_HEIGHT}px）。`,
    );
  }
  const aspectRatio = meta.width / meta.height;
  if (aspectRatio < MIN_ASPECT_RATIO) {
    throw new Error(
      `画像のアスペクト比（幅/高さ）が LINE リッチメニューの仕様外です（${aspectRatio.toFixed(2)} < ${MIN_ASPECT_RATIO}）。`,
    );
  }
  return meta;
}

export function renderRichMenuPng({
  storeName,
  color = DEFAULT_THEME_COLOR,
  width = DEFAULT_WIDTH,
  height = DEFAULT_HEIGHT,
} = {}) {
  const svg = buildRichMenuSvg({ storeName, color, width, height });
  const fontFiles = resolveBundledFontFiles();
  const resvg = new Resvg(svg, {
    fitTo: { mode: 'width', value: width },
    font: {
      fontFiles,
      loadSystemFonts: false,
      defaultFontFamily: FONT_FAMILY,
    },
  });
  const buffer = Buffer.from(resvg.render().asPng());
  const meta = validateRichMenuImage(buffer);
  return { buffer, meta, svg };
}
