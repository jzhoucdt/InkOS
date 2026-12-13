/**
 * v0.2.7 设计令牌的 TS 侧镜像。
 *
 * CSS 变量定义在 `src/styles/tokens.css`；这里只放可被测试与组件共享的
 * 结构化元数据（层级 id、展示名、对应工具类、spring 参数名），避免在
 * 测试里硬编码类名字符串时与 CSS 脱节。不引入任何运行时依赖。
 */

export const MATERIAL_TIERS = ['l0', 'l1', 'l2', 'l3'] as const;
export type MaterialTier = (typeof MATERIAL_TIERS)[number];

export interface MaterialTierMeta {
  /** 与 CSS 工具类一致的后缀，如 `ink-material-l1` */
  tier: MaterialTier;
  /** 中文层级名 */
  label: string;
  /** 一句话用途说明 */
  role: string;
  /** 是否承担 backdrop-filter 玻璃模糊 */
  glass: boolean;
  /** 对应 CSS 工具类名 */
  className: string;
}

export const MATERIAL_TIER_META: Record<MaterialTier, MaterialTierMeta> = {
  l0: { tier: 'l0', label: '纸面', role: '画布与书架底色，纯色不模糊', glass: false, className: 'ink-material-l0' },
  l1: { tier: 'l1', label: '面板', role: '常驻结构：侧边栏、工作区卡片、Dock 容器', glass: false, className: 'ink-material-l1' },
  l2: { tier: 'l2', label: '浮层', role: '临时浮起：笔盒、弹出面板、状态 pill、抽屉、Toast', glass: true, className: 'ink-material-l2' },
  l3: { tier: 'l3', label: '模态', role: '独占焦点：设置 / 关于 / 对话框 / 命令面板', glass: true, className: 'ink-material-l3' },
};

export const SPRING_PRESETS = {
  /** 弹性入场（面板浮起、抽屉滑入） */
  spring: 'spring',
  /** 标准缓出（悬停、按压、标签切换） */
  out: 'out',
  /** 对称缓动（分隔条、尺寸拖拽） */
  inOut: 'inOut',
} as const;

export type SpringPreset = keyof typeof SPRING_PRESETS;

/** 供组件读取的 spring 时长档位（与 tokens.css 的 --dur-* 对齐）。 */
export const SPRING_DURATIONS = { fast: 110, med: 200, slow: 360 } as const;

/** 层级 → 工具类名，供 JSX 按数据驱动挂载材质。 */
export function materialClass(tier: MaterialTier): string {
  return MATERIAL_TIER_META[tier].className;
}

export const OPTICAL_TIERS = ['full', 'specular', 'satin'] as const;
export type OpticalTier = (typeof OPTICAL_TIERS)[number];
export const OPTICAL_TIER_META: Record<OpticalTier, { label: string; refraction: boolean; blur: boolean }> = {
  full: { label: 'Full Optical', refraction: true, blur: true },
  specular: { label: 'Specular Translucent', refraction: false, blur: true },
  satin: { label: 'Performance Satin', refraction: false, blur: false },
};
export const REFRACT_BUCKET_IDS = [
  'lg-refract-lens', 'lg-refract-droplet', 'lg-refract-pill-sm', 'lg-refract-pill-lg',
  'lg-refract-orb', 'lg-refract-compass', 'lg-refract-sidebar', 'lg-refract-card',
] as const;
