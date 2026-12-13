/**
 * InkOS open color system for the radial color wheel.
 *
 * Every tone is authored in OKLCH (perceptual lightness L, chroma C, hue h) and
 * baked to sRGB hex here, with chroma reduced until the tone fits the sRGB gamut.
 * Codes are InkOS's own scientific nomenclature: a family key plus a tier number.
 *
 * - Grayscale: `W0` / `K10` anchors, warm `W1..W6`, neutral `N0..N9`, cool `C1..C6`.
 * - Hue families: tier 1 is a deep writing ink, tier 5 an airy pastel tint.
 */

export interface ColorSwatch {
  /** Scientific code, e.g. `B1`, `N5`, `W0`. */
  code: string;
  /** Human-readable Chinese name. */
  name: string;
  /** Normalized `#RRGGBB`. */
  hex: string;
}

export type GrayscaleGroup = 'anchor' | 'warm' | 'neutral' | 'cool';

export interface GrayscaleSwatch extends ColorSwatch {
  group: GrayscaleGroup;
}

export interface ColorFamily {
  key: string;
  name: string;
  /** OKLCH hue angle the family was authored around. */
  hue: number;
  /** Tier 1 (inner, deep ink) to tier 5 (outer, pastel tint). */
  tones: ColorSwatch[];
}

export interface CuratedInkGroup {
  key: string;
  name: string;
  inks: ColorSwatch[];
}

const gray = (group: GrayscaleGroup, code: string, name: string, hex: string): GrayscaleSwatch => ({ group, code, name, hex });

/** 26 steps in arc order: anchors, warm, neutral, cool. */
export const GRAYSCALE_SWATCHES: readonly GrayscaleSwatch[] = [
  gray('anchor', 'K0', '纯白', '#FFFFFF'),
  gray('anchor', 'K10', '纯黑', '#111214'),
  gray('warm', 'W0', '羊皮白', '#FAF8F4'),
  gray('warm', 'W1', '羊皮纸灰', '#E9E4DE'),
  gray('warm', 'W2', '暖雾灰', '#C9C3BD'),
  gray('warm', 'W3', '陶土灰', '#A39D97'),
  gray('warm', 'W4', '烟褐灰', '#7C766F'),
  gray('warm', 'W5', '深褐灰', '#58514A'),
  gray('warm', 'W6', '浓缩炭', '#352F28'),
  gray('neutral', 'N0', '中性灰 0', '#F4F4F6'),
  gray('neutral', 'N1', '中性灰 1', '#D9D9DC'),
  gray('neutral', 'N2', '中性灰 2', '#BEBEC1'),
  gray('neutral', 'N3', '中性灰 3', '#A4A4A7'),
  gray('neutral', 'N4', '中性灰 4', '#8B8B8E'),
  gray('neutral', 'N5', '中性灰 5', '#737375'),
  gray('neutral', 'N6', '中性灰 6', '#5B5B5E'),
  gray('neutral', 'N7', '中性灰 7', '#454547'),
  gray('neutral', 'N8', '中性灰 8', '#2F2F32'),
  gray('neutral', 'N9', '中性灰 9', '#1B1C20'),
  gray('cool', 'C0', '冰霜白', '#E8EFF6'),
  gray('cool', 'C1', '晨雾蓝灰', '#D7DFE9'),
  gray('cool', 'C2', '石板浅灰', '#B5BFCA'),
  gray('cool', 'C3', '石板灰', '#8F99A6'),
  gray('cool', 'C4', '钢青灰', '#6A7683'),
  gray('cool', 'C5', '深石板', '#485462'),
  gray('cool', 'C6', '夜航灰', '#273442'),
];

/** Concentric stepped color fan: 36 columns with staggered radial depths (3–7 chips per column). */
export interface ColorColumn {
  key: string;
  name: string;
  /** OKLCH hue angle. */
  hue: number;
  /** Inner (deep/saturated) to outer (pale/pastel) swatches. */
  tones: ColorSwatch[];
}

function column(key: string, name: string, hue: number, hexes: string[]): ColorColumn {
  return {
    key, name, hue,
    tones: hexes.map((hex, index) => ({ code: `${key}${index + 1}`, name: `${name} ${index + 1}`, hex })),
  };
}

/** 36-column staggered OKLCH fan with organic 3–7 step depths around 360°. */
export const COLOR_COLUMNS: readonly ColorColumn[] = [
  column('R', '绯红', 25, ['#9A2929', '#C44844', '#DD776F', '#F0A9A2', '#FBD8D4', '#FDE9E6', '#FEFAFA']),
  column('CM', '深红', 18, ['#A82B35', '#D04852', '#E8787F']),
  column('VR', '朱红', 12, ['#B42E1F', '#D95942', '#E98771', '#F5B5A5', '#FCDDD5']),
  column('RS', '玫瑰', 2, ['#9C3D5D', '#C15E7D', '#D98AA0', '#EDB6C4', '#FAE0E6', '#FDF2F5']),
  column('PK', '粉红', 350, ['#A8305A', '#CE527A', '#E0809D', '#F0AEC3']),
  column('MG', '洋红', 332, ['#85307C', '#AB4DA1', '#C679BC', '#DDABD5', '#F2D8ED', '#F9EDF6', '#FEFAFD']),
  column('PL', '梅紫', 320, ['#7D2F7E', '#A14FA2', '#BB76BB', '#D4A4D4']),
  column('V', '紫罗兰', 302, ['#6B2F8C', '#9051AC', '#AD78C5', '#CAA4DC', '#E5D5F1', '#F2E8F8']),
  column('LV', '淡紫', 292, ['#52339B', '#7358C2', '#9482DB', '#BBB2EA', '#E1DDFA', '#F0ECFD', '#FAF7FE']),
  column('IN', '靛青', 282, ['#4136A5', '#5D5BC8', '#8083DD']),
  column('BV', '蓝紫', 272, ['#3A42B2', '#5563D2', '#7B8BE5', '#A8B5F2', '#D3DDF9', '#E8EEFB']),
  column('B', '钴蓝', 266, ['#3050AA', '#4A70D5', '#7295E9', '#A4BDF5', '#D5E1FD', '#EAEFFD', '#F7F9FE']),
  column('SB', '天蓝', 250, ['#2458B8', '#4379D8', '#709DEA', '#A1C1F4']),
  column('CB', '晴空蓝', 238, ['#0E62C2', '#3684DF', '#67A6ED', '#9CC6F6', '#CEEAFD', '#E6F3FE']),
  column('PB', '海蓝', 232, ['#006C93', '#148FBE', '#5DB0D8', '#9DD0EB', '#D5ECF9', '#E8F5FB', '#F5FBFD']),
  column('BG', '青绿', 210, ['#016D81', '#148FA4', '#52B1C2']),
  column('TL', '碧绿', 192, ['#076966', '#0A8C89', '#4AB1AE', '#92D2CF', '#CDECEA']),
  column('AQ', '翡翠绿', 180, ['#06716F', '#0A9492', '#4CB6B4', '#8FD3D1', '#CFEDED', '#E7F5F5', '#F5FBFB']),
  column('G', '翠绿', 152, ['#126635', '#26894C', '#59AD73', '#97CDA5']),
  column('EG', '祖母绿', 162, ['#09694D', '#158C6A', '#50AE91', '#8FCCB8', '#CEEAE1', '#E6F4F0']),
  column('SG', '春绿', 142, ['#296A26', '#4D8D42', '#76AF69', '#A5CC9A', '#D4E9CE', '#E9F3E6', '#F7FBF5']),
  column('YG', '黄绿', 128, ['#4A6C1A', '#6B8F33', '#90B25E']),
  column('OL', '橄榄', 118, ['#566213', '#75832E', '#96A45A', '#BCC894', '#E2E8CE']),
  column('Y', '金黄', 95, ['#A97205', '#CE9314', '#ECB954', '#F7D792', '#FEEDD0', '#FEF7E8', '#FEFCF6']),
  column('LM', '柠檬黄', 88, ['#B88104', '#DFA110', '#F2BD55', '#FCD894']),
  column('AM', '琥珀', 78, ['#B78006', '#DE9D16', '#F2B95A', '#FCD496', '#FEECD0', '#FEF7E8']),
  column('GD', '金色', 68, ['#B07D09', '#D3A020', '#EBC262', '#F7DC9F', '#FDF0D4', '#FEF9EC', '#FEFDF8']),
  column('O', '橙色', 55, ['#A95F0E', '#D07F2A', '#E5A462']),
  column('AP', '杏橙', 48, ['#AB540D', '#D1762D', '#E69D66', '#F3C3A2', '#FCE6D7']),
  column('CR', '珊瑚', 42, ['#AC430E', '#D26538', '#E78D6A', '#F5B79F', '#FDDDD0', '#FEF0EB', '#FEF9F7']),
  column('TM', '番茄红', 35, ['#A73915', '#CE5F38', '#E48867']),
  column('E', '土棕', 55, ['#5D381E', '#815535', '#A4785A', '#C8A690', '#E5D4C8', '#F1E7E3']),
  column('UM', '赭棕', 45, ['#6D3A1C', '#925230', '#B6734F', '#D3A085', '#EDD2C4', '#F7EAE5', '#FCFAF9']),
  column('SD', '沙色', 65, ['#847348', '#A89468', '#C7B590']),
  column('OC', '赭黄', 75, ['#8F7340', '#B49561', '#D1B688', '#E6D3B0', '#F5EDD9']),
  column('TR', '陶土', 32, ['#754430', '#9A5E48', '#BB8169', '#D7AB95', '#EDD8CC', '#F7EBE5', '#FDF8F7']),
];

const tierNames = ['浓墨', '沉稳', '标准', '柔和', '浅淡'];

function family(key: string, name: string, hue: number, hexes: [string, string, string, string, string]): ColorFamily {
  return {
    key, name, hue,
    tones: hexes.map((hex, index) => ({ code: `${key}${index + 1}`, name: `${name} · ${tierNames[index]}`, hex })),
  };
}

/** Legacy 12-family API (backward compatibility). Derived from COLOR_COLUMNS. */
export const COLOR_FAMILIES: readonly ColorFamily[] = [
  family('R', '绯红', 25, ['#9A2929', '#C44844', '#DD766F', '#F0A9A2', '#FBD8D4']),
  family('CR', '珊瑚橙', 42, ['#AC430E', '#D26538', '#E78D6A', '#F5B79F', '#FDDDD0']),
  family('A', '琥珀黄', 78, ['#B78006', '#DE9D16', '#F2B95A', '#FCD496', '#FEECD0']),
  family('OL', '橄榄绿', 118, ['#566213', '#75832E', '#96A45A', '#BCC894', '#E2E8CE']),
  family('G', '翠绿', 152, ['#126635', '#26894C', '#59AD73', '#97CDA5', '#CFE9D4']),
  family('T', '青碧', 192, ['#076966', '#0A8C89', '#4AB1AE', '#92D2CF', '#CDECEA']),
  family('S', '天蓝', 232, ['#006C93', '#148FBE', '#5DB0D8', '#9DD0EB', '#D5ECF9']),
  family('B', '钴蓝', 266, ['#3050AA', '#4A70D5', '#7295E9', '#A4BDF5', '#D5E1FD']),
  family('I', '靛紫', 292, ['#52339B', '#7358C2', '#9482DB', '#BBB2EA', '#E1DDFA']),
  family('M', '洋红', 332, ['#85307C', '#AB4DA1', '#C679BC', '#DDABD5', '#F2D8ED']),
  family('RS', '玫瑰粉', 2, ['#9C3D5D', '#C15E7D', '#D98AA0', '#EDB6C4', '#FAE0E6']),
  family('E', '大地棕', 55, ['#5D381E', '#815535', '#A4785A', '#C8A690', '#E5D4C8']),
];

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

// ---------------------------------------------------------------------------
// Color math
// ---------------------------------------------------------------------------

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

export interface ScientificMatch {
  code: string;
  name: string;
  /** Family / group label, e.g. `钴蓝`, `中性灰`. */
  family: string;
  hex: string;
}

const groupNames: Record<GrayscaleGroup, string> = { anchor: '基准', warm: '暖灰', neutral: '中性灰', cool: '冷灰' };

const scientificIndex: ReadonlyMap<string, ScientificMatch> = (() => {
  const index = new Map<string, ScientificMatch>();
  const add = (match: ScientificMatch) => { if (!index.has(match.hex)) index.set(match.hex, match); };
  for (const swatch of GRAYSCALE_SWATCHES) add({ code: swatch.code, name: swatch.name, family: groupNames[swatch.group], hex: swatch.hex });
  for (const col of COLOR_COLUMNS) for (const tone of col.tones) add({ ...tone, family: col.name });
  for (const group of CURATED_INK_GROUPS) for (const item of group.inks) add({ ...item, family: group.name });
  return index;
})();

/** Looks up the scientific code for an exact palette color (case-insensitive), or null. */
export function findScientificCode(hex: string): ScientificMatch | null {
  const normalized = normalizeHex(hex);
  return normalized ? scientificIndex.get(normalized) ?? null : null;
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
