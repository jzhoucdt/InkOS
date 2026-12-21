export const PRISM_ANGLE_MIN = 5;
export const PRISM_ANGLE_MAX = 85;
export const PRISM_STOPS: readonly { angle: number; hex: string }[] = [
  { angle: PRISM_ANGLE_MIN, hex: '#E11D48' }, { angle: 15, hex: '#E52521' },
  { angle: 27, hex: '#F97316' }, { angle: 38, hex: '#EAB308' },
  { angle: 49, hex: '#16A34A' }, { angle: 61, hex: '#0EA5E9' },
  { angle: 73, hex: '#2563EB' }, { angle: PRISM_ANGLE_MAX, hex: '#7C3AED' },
];

export const DEFAULT_QUICK_INKS = ['#1E2430', '#DC2626', '#2563EB'] as const;
export const MONOCHROME_LENS_RAMP = [
  '#14161A', '#2B2E35', '#474C56', '#6B7280', '#969CA8', '#C4C9D2', '#E8EBF0', '#FFFFFF',
] as const;

export interface ColorSwatch {
  code: string;
  name: string;
  hex: string;
}

export interface CuratedInkGroup {
  key: string;
  name: string;
  inks: ColorSwatch[];
}

const ink = (code: string, name: string, hex: string): ColorSwatch => ({ code, name, hex });

/** Hand-picked inks for the 「精选」 mode. */
export const CURATED_INK_GROUPS: readonly CuratedInkGroup[] = [
  {
    key: 'classic', name: '经典书写', inks: [
      ink('CL1', '墨黑', '#202124'), ink('CL2', '午夜蓝', '#172554'), ink('CL3', '钢笔蓝', '#3758CA'),
      ink('CL4', '批注红', '#C94A38'), ink('CL5', '松针绿', '#23775E'), ink('CL6', '乌贼褐', '#5B3A29'),
    ],
  },
  {
    key: 'highlight', name: '护眼荧光', inks: [
      ink('HL1', '柔光黄', '#F5D547'), ink('HL2', '嫩芽绿', '#9BD77A'), ink('HL3', '天青', '#7FC8E8'),
      ink('HL4', '樱花粉', '#F4A3B5'), ink('HL5', '杏橙', '#F7B46A'), ink('HL6', '薰衣草', '#B9A6EA'),
    ],
  },
  {
    key: 'muted', name: '莫兰迪笔记', inks: [
      ink('MD1', '雾霾蓝', '#8E9AAF'), ink('MD2', '鼠尾草绿', '#A3B18A'), ink('MD3', '豆沙粉', '#C9A9A6'),
      ink('MD4', '燕麦', '#B7A99A'), ink('MD5', '藕荷紫', '#9E8FB2'), ink('MD6', '青灰', '#7D8C8C'),
    ],
  },
  {
    key: 'drafting', name: '工程制图', inks: [
      ink('EN1', '绘图黑', '#111214'), ink('EN2', '标注蓝', '#1D4ED8'), ink('EN3', '修订红', '#B91C1C'),
      ink('EN4', '中心线绿', '#15803D'), ink('EN5', '尺寸橙', '#C2410C'), ink('EN6', '构造灰', '#6B7280'),
    ],
  },
];


export function resolveQuickInks(recent: readonly string[]): string[] {
  const colors = new Set<string>();
  for (const value of [...recent, ...DEFAULT_QUICK_INKS]) {
    const hex = normalizeHex(value);
    if (hex) colors.add(hex);
    if (colors.size === 3) break;
  }
  return [...colors];
}

export function prismColorAtAngle(angle: number): string {
  const position = Number.isNaN(angle) ? PRISM_ANGLE_MIN : Math.max(PRISM_ANGLE_MIN, Math.min(angle, PRISM_ANGLE_MAX));
  const index = Math.max(1, PRISM_STOPS.findIndex((stop) => stop.angle >= position));
  const start = PRISM_STOPS[index - 1];
  const end = PRISM_STOPS[index];
  const fraction = (position - start.angle) / (end.angle - start.angle);
  const from = hexToRgb(start.hex)!;
  const to = hexToRgb(end.hex)!;
  const channel = (index: number) => from[index] + (to[index] - from[index]) * fraction;
  return rgbToHex(channel(0), channel(1), channel(2));
}

export function prismAngleForColor(hex: string): number {
  const target = hexToRgb(hex);
  if (!target || Math.max(...target) - Math.min(...target) < 8) return 73;
  let nearest = PRISM_ANGLE_MIN;
  let bestDistance = Infinity;
  for (let index = 1; index < PRISM_STOPS.length; index++) {
    const start = PRISM_STOPS[index - 1];
    const end = PRISM_STOPS[index];
    const from = hexToRgb(start.hex)!;
    const delta = hexToRgb(end.hex)!.map((value, channel) => value - from[channel]);
    const projection = delta.reduce((sum, value, channel) => sum + value * (target[channel] - from[channel]), 0);
    const fraction = Math.max(0, Math.min(1, projection / delta.reduce((sum, value) => sum + value ** 2, 0)));
    const distance = delta.reduce((sum, value, channel) => sum + (from[channel] + value * fraction - target[channel]) ** 2, 0);
    if (distance < bestDistance) {
      nearest = start.angle + fraction * (end.angle - start.angle);
      bestDistance = distance;
    }
  }
  return nearest;
}

export function buildInkLensGradient(baseHex: string, count = 8): string[] {
  const base = normalizeHex(baseHex) ?? '#808080';
  const size = Number.isFinite(count) ? Math.max(0, Math.floor(count)) : 8;
  if (size <= 1) return size ? [base] : [];
  if (size === 8 && base === '#2563EB') return ['#DBEAFE', '#ACCFFB', '#74A9F6', base, '#2053BD', '#244892', '#213E78', '#1E3A5F'];
  const { h, s, l } = hexToHsl(base);
  const neutral = s < 5 || l <= 4 || l >= 96;
  const anchor = neutral ? Math.round((1 - l / 100) * (size - 1)) : Math.floor((size - 1) / 2);
  return Array.from({ length: size }, (_, index) => {
    if (index === anchor) return base;
    if (neutral) return hslToHex(0, 0, 96 - 92 * index / (size - 1));
    if (index < anchor) return hslToHex(h, s, l + (100 - l) * .84 * (1 - index / anchor));
    const amount = .56 * (index - anchor) / (size - 1 - anchor);
    return hslToHex(h, s * (1 - amount * .5), l * (1 - amount));
  });
}

/** Returns upper-case `#RRGGBB` for `#rgb`, `#rrggbb`, or `#rrggbbaa` input (alpha dropped), or null. */
export function normalizeHex(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const value = raw.trim().replace(/^#/, '');
  if (/^[0-9a-f]{3}$/i.test(value)) return `#${[...value].map((c) => c + c).join('')}`.toUpperCase();
  if (/^[0-9a-f]{6}([0-9a-f]{2})?$/i.test(value)) return `#${value.slice(0, 6)}`.toUpperCase();
  return null;
}

function hexToRgb(hex: string): [number, number, number] | null {
  const normalized = normalizeHex(hex);
  if (!normalized) return null;
  const n = Number.parseInt(normalized.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

export function rgbToHex(r: number, g: number, b: number): string {
  const part = (v: number) => Math.round(Math.max(0, Math.min(255, v))).toString(16).padStart(2, '0');
  return `#${part(r)}${part(g)}${part(b)}`.toUpperCase();
}

/** HSL with hue in degrees [0, 360) and saturation/lightness in [0, 100]. */
export interface Hsl {
  h: number;
  s: number;
  l: number;
}

export function hexToHsl(hex: string): Hsl {
  const rgb = hexToRgb(hex);
  if (!rgb) return { h: 0, s: 0, l: 0 };
  const [r, g, b] = rgb.map((v) => v / 255);
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  const d = max - min;
  if (d === 0) return { h: 0, s: 0, l: l * 100 };
  const s = d / (1 - Math.abs(2 * l - 1));
  let h = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  h *= 60;
  if (h < 0) h += 360;
  return { h, s: s * 100, l: l * 100 };
}

export function hslToHex(h: number, s: number, l: number): string {
  const hue = ((h % 360) + 360) % 360;
  const sat = Math.max(0, Math.min(100, s)) / 100;
  const lig = Math.max(0, Math.min(100, l)) / 100;
  const c = (1 - Math.abs(2 * lig - 1)) * sat;
  const x = c * (1 - Math.abs(((hue / 60) % 2) - 1));
  const m = lig - c / 2;
  const [r, g, b] = hue < 60 ? [c, x, 0] : hue < 120 ? [x, c, 0] : hue < 180 ? [0, c, x]
    : hue < 240 ? [0, x, c] : hue < 300 ? [x, 0, c] : [c, 0, x];
  return rgbToHex((r + m) * 255, (g + m) * 255, (b + m) * 255);
}

/** WCAG 2.x relative luminance in [0, 1]. */
export function relativeLuminance(hex: string): number {
  const rgb = hexToRgb(hex);
  if (!rgb) return 0;
  const [r, g, b] = rgb.map((v) => {
    const c = v / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

export function contrastRatio(a: string, b: string): number {
  const [hi, lo] = [relativeLuminance(a), relativeLuminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

const LIGHT_TEXT = '#FFFFFF';
const DARK_TEXT = '#16171B';

/** Picks the label color with the higher WCAG contrast against `hex`. */
export function contrastTextColor(hex: string): string {
  return contrastRatio(hex, LIGHT_TEXT) >= contrastRatio(hex, DARK_TEXT) ? LIGHT_TEXT : DARK_TEXT;
}

/** Case-insensitive hex equality that tolerates `#rgb` shorthand. */
export function sameHex(a: string | null | undefined, b: string | null | undefined): boolean {
  const x = normalizeHex(a);
  return x !== null && x === normalizeHex(b);
}

/** Inks darker than this relative luminance get a lifted display tone on dark surfaces. */
export const DARK_INK_LUMINANCE = 0.12;
/** HSL lightness (0–100) at or above which an ink is treated as a vivid mid tone, never lifted. */
const DARK_INK_MAX_LIGHTNESS = 35;

/**
 * Display-only tone for an ink drawn on a dark surface (e.g. dark-mode wheel wedges).
 * Very dark inks keep their exact hue but have lightness mirrored into a bright studio tone:
 * near-neutrals become cool silvers (`#202124` → ~`#E4E6EC`), chromatic darks become luminous
 * mids (`#172554` → ~`#7AA2F7`). Inks at or above {@link DARK_INK_LUMINANCE}, or vivid mids with
 * HSL lightness ≥ 35 (e.g. cobalt `#1D4ED8`), are returned unchanged.
 * Never use the result as a stored ink color.
 */
export function visibleInkOnDark(hex: string): string {
  const normalized = normalizeHex(hex);
  if (!normalized || relativeLuminance(normalized) >= DARK_INK_LUMINANCE) return hex;
  const { h, s, l } = hexToHsl(normalized);
  // Saturated mid tones (cobalt, violet) read as dark by luminance yet are already vivid — leave them be.
  if (l >= DARK_INK_MAX_LIGHTNESS) return hex;
  if (s < 20) return hslToHex(h, Math.min(s * 1.5 + 4, 14), Math.max(70, Math.min(92, 104 - l * 1.15)));
  return hslToHex(h, Math.max(s, 86), Math.max(66, Math.min(72, 100 - l)));
}
