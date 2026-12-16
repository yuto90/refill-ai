export const LOGO_COLORS = Object.freeze({
  emerald: '#00B884',
  mint: '#00C897',
  deepTeal: '#008E76',
  outline: '#1A3636',
  wordmark: '#1E2D3D',
  gold: '#F6C728',
  goldBright: '#FACC15',
  white: '#FFFFFF',
} as const);

export const LOGO_SYMBOL_VIEWBOX = '0 0 124 114';

export interface BrandSymbolSvgOptions {
  idPrefix: string;
  className?: string;
  width?: number;
  height?: number;
  ariaHidden?: boolean;
}

/**
 * Pure-vector geometry for the official Akiume "Puzzle & Slot" symbol mark
 * in the 124x114 coordinate space. Every gradient ID is prefixed by `idPrefix`
 * so multiple inline SVGs on a single HTML page never collide.
 */
export function renderBrandSymbolDefs(idPrefix: string): string {
  const safePrefix = idPrefix.replace(/[^a-zA-Z0-9_-]/g, '-');
  return [
    '<defs>',
    `  <linearGradient id="${safePrefix}-header" x1="8" y1="15" x2="94" y2="37" gradientUnits="userSpaceOnUse">`,
    `    <stop offset="0%" stop-color="${LOGO_COLORS.mint}"/>`,
    `    <stop offset="100%" stop-color="${LOGO_COLORS.emerald}"/>`,
    '  </linearGradient>',
    `  <linearGradient id="${safePrefix}-grid" x1="17" y1="43" x2="84" y2="89" gradientUnits="userSpaceOnUse">`,
    `    <stop offset="0%" stop-color="${LOGO_COLORS.mint}"/>`,
    `    <stop offset="100%" stop-color="${LOGO_COLORS.emerald}"/>`,
    '  </linearGradient>',
    `  <linearGradient id="${safePrefix}-piece" x1="-18" y1="-22" x2="18" y2="18" gradientUnits="userSpaceOnUse">`,
    `    <stop offset="0%" stop-color="${LOGO_COLORS.mint}"/>`,
    `    <stop offset="100%" stop-color="${LOGO_COLORS.emerald}"/>`,
    '  </linearGradient>',
    '</defs>',
  ].join('');
}

export function renderBrandSymbolContent(idPrefix: string): string {
  const safePrefix = idPrefix.replace(/[^a-zA-Z0-9_-]/g, '-');
  return [
    renderBrandSymbolDefs(safePrefix),
    // Calendar white body (boundary tucked completely behind the puzzle piece so zero stray white shows on colored backgrounds)
    `<path d="M20 15H82A12 12 0 0 1 94 27V56L76 74L63.5 84V95H20A12 12 0 0 1 8 83V27A12 12 0 0 1 20 15Z" fill="${LOGO_COLORS.white}"/>`,
    // Emerald top header bar
    `<path d="M8 27A12 12 0 0 1 20 15H82A12 12 0 0 1 94 27V37H8V27Z" fill="url(#${safePrefix}-header)"/>`,
    // Header bottom divider
    `<line x1="8" y1="37" x2="94" y2="37" stroke="${LOGO_COLORS.outline}" stroke-width="5"/>`,
    // Open-slot calendar outline (stops cleanly before the bottom-right puzzle piece)
    `<path d="M63.5 95H20A12 12 0 0 1 8 83V27A12 12 0 0 1 20 15H82A12 12 0 0 1 94 27V56" fill="none" stroke="${LOGO_COLORS.outline}" stroke-width="5.5" stroke-linecap="round" stroke-linejoin="round"/>`,
    // Top binding rings (2 vertical rounded pills with white cutout halo)
    `<rect x="20.5" y="3" width="13" height="23" rx="6.5" fill="${LOGO_COLORS.white}"/>`,
    `<rect x="23.75" y="6" width="6.5" height="17" rx="3.25" fill="${LOGO_COLORS.outline}"/>`,
    `<rect x="68.5" y="3" width="13" height="23" rx="6.5" fill="${LOGO_COLORS.white}"/>`,
    `<rect x="71.75" y="6" width="6.5" height="17" rx="3.25" fill="${LOGO_COLORS.outline}"/>`,
    // 4x3 calendar grid cells (Row 1: cols 2-4, Row 2: cols 1-3, Row 3: cols 1-2)
    `<g fill="url(#${safePrefix}-grid)">`,
    '<rect x="34.5" y="43" width="13" height="12.5" rx="3"/>',
    '<rect x="51.5" y="43" width="13" height="12.5" rx="3"/>',
    '<rect x="68.5" y="43" width="13" height="12.5" rx="3"/>',
    '<rect x="17.5" y="59.5" width="13" height="12.5" rx="3"/>',
    '<rect x="34.5" y="59.5" width="13" height="12.5" rx="3"/>',
    '<rect x="51.5" y="59.5" width="13" height="12.5" rx="3"/>',
    '<rect x="17.5" y="76" width="13" height="12.5" rx="3"/>',
    '<rect x="34.5" y="76" width="13" height="12.5" rx="3"/>',
    '</g>',
    // 3 small gold radial motion lines at top-left of the snapping puzzle piece
    `<g stroke="${LOGO_COLORS.gold}" stroke-width="3" stroke-linecap="round">`,
    '<path d="M78.5 64.5L78 59.5"/>',
    '<path d="M73.5 67.5L69.5 63.5"/>',
    '<path d="M71.5 72.5L67 71.8"/>',
    '</g>',
    // 4-point gold sparkle beside the right edge of the calendar
    `<path d="M111.5 44.5Q112.4 54.6 122 55.5Q112.4 56.4 111.5 66.5Q110.6 56.4 101 55.5Q110.6 54.6 111.5 44.5Z" fill="${LOGO_COLORS.gold}"/>`,
    // Snapping puzzle piece with top & left outward tabs and white checkmark
    '<g transform="translate(89.5 87.5) rotate(10)">',
    `<path d="M-11 -15H-4.3C-4.3 -17.1 -6.3 -18.2 -6.3 -20.8C-6.3 -23.9 -3.5 -26 0 -26C3.5 -26 6.3 -23.9 6.3 -20.8C6.3 -18.2 4.3 -17.1 4.3 -15H11A4 4 0 0 1 15 -11V11A4 4 0 0 1 11 15H-11A4 4 0 0 1 -15 11V4.3C-17.1 4.3 -18.2 6.3 -20.8 6.3C-23.9 6.3 -26 3.5 -26 0C-26 -3.5 -23.9 -6.3 -20.8 -6.3C-18.2 -6.3 -17.1 -4.3 -15 -4.3V-11A4 4 0 0 1 -11 -15Z" fill="url(#${safePrefix}-piece)" stroke="${LOGO_COLORS.outline}" stroke-width="5" stroke-linejoin="round"/>`,
    `<path d="M-6.8 1.2L-1.8 6.2L8.4 -4.8" fill="none" stroke="${LOGO_COLORS.white}" stroke-width="4.5" stroke-linecap="round" stroke-linejoin="round"/>`,
    '</g>',
  ].join('');
}

export function renderBrandSymbolSvg(options: BrandSymbolSvgOptions): string {
  const {
    idPrefix,
    className = 'lp-logo-mark',
    width = 40,
    height = 37,
    ariaHidden = true,
  } = options;
  const ariaAttr = ariaHidden ? ' aria-hidden="true"' : '';
  return (
    `<svg class="${className}" width="${String(width)}" height="${String(height)}" viewBox="${LOGO_SYMBOL_VIEWBOX}" fill="none"${ariaAttr}>`
    + renderBrandSymbolContent(idPrefix)
    + '</svg>'
  );
}
