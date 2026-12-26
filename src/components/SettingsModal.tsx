import { liveQuery } from 'dexie';
import { Check, LogIn, LogOut, Moon, PenLine, RotateCcw, Sun, X } from 'lucide-react';
import { Fragment, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties, type ReactNode } from 'react';
import { allowsSingleKeyShortcuts } from '../canvas/canvasInteraction';
import { PAPER_TONE_PRESETS, paperColors, paperLineColors, resolvePaperBackground, resolvePaperLineColor, resolvePaperTone } from '../canvas/paperRenderer';
import { clearTileCaches, getTileCacheStats } from '../canvas/tileCache';
import { useSyncDisplay } from '../sync/syncDisplay';
import { DEFAULT_ACCENT, effectiveAccent, suiteConfig } from '../config/suiteConfig';
import { remoteHttpServerUrl } from '../config/tauriOrigin';
import { invalidateAccountWork, signOutAccount } from '../db/accountSessionGuard';
import { inkDb } from '../db/inkDb';
import { clearPdfTextFtsCache } from '../db/pdfTextIndex';
import type { MathResultFormat } from '../engine/mathNotes';
import { applyPressureCurve } from '../engine/pressure';
import { runtimeAdapter, type RuntimeInfo } from '../runtime/adapter';
import { APP_VERSION } from '../runtime/appUpdater';
import { clearHandwritingFont, restoreHandwritingFont, setHandwritingFont } from '../runtime/handwritingFont';
import type { DesktopUpdaterController } from '../runtime/useDesktopUpdater';
import { executeSafeOfflineDetach } from '../services/offlineDetachAudit';
import { flushLibrary, refreshLibrary } from '../store/library';
import type { ExternalDriveWorkspace } from './ExternalDriveModal';
import { resolveMathAutoMode } from '../store/libraryState';
import { resolveBoardPaper, useInkStore } from '../store/useInkStore';
import { createSyncClient, normalizeSyncUrl, type SyncConfig } from '../sync/syncClient';
import { clearActiveSuiteProfile } from '../sync/ssoClient';
import { abortAccountWorkspaceSync, countPendingAccountSyncOps, listWorkspaceSnapshots, restoreWorkspaceSnapshot, saveWorkspaceSnapshot, type WorkspaceSnapshot } from '../sync/workspaceSync';
import type { MathAutoMode, PaperPattern, PaperTone, PenBoxStyle, StylusButtonAction, StylusSettings, WorkspaceSettings } from '../types/ink';
import { getOpticalTier, mountSpringLens, setOpticalTier, subscribeGlassTelemetry } from '../ui/glass/glassEngine';
import { LiquidPillButton } from '../ui/glass/LiquidPillButton';
import { LiquidSegmented } from '../ui/glass/LiquidSegmented';
import { LiquidSelect } from '../ui/glass/LiquidSelect';
import { LiquidSlider } from '../ui/glass/LiquidSlider';
import { LiquidSwitch } from '../ui/glass/LiquidSwitch';
import { libraries } from './AboutModal';
import { BetaBadge } from './BetaBadge';
import { DesktopUpdaterSection } from './DesktopUpdaterSection';
import { Dialog } from './Dialog';
import { CloudStorageManager } from './CloudStorageManager';
import { ExternalDriveSettingsSection } from './ExternalDriveModal';
import { PersonalGlyphSettings } from './PersonalGlyphSettings';
import { LifeosAccountLink } from './SuiteControls';
import { McpTokensSection } from './McpTokensSection';
import {
  GROUP_LABELS, GROUP_ORDER, getVisibleSettingsSections, resolveInitialSettingsSection,
  type SettingsInitialTab, type SettingsSectionId,
} from './settingsSections';
import './settingsModal.css';

const accents = [
  { color: DEFAULT_ACCENT, name: '中性黑白' },
  { color: '#34C759', name: '绿色' },
  { color: '#FF9500', name: '橙色' },
  { color: '#FF3B30', name: '红色' },
  { color: '#32ADE6', name: '天蓝' },
  { color: '#147A80', name: '青釉' },
];

const buttonActions: { value: StylusButtonAction; label: string }[] = [
  { value: 'eraser', label: '橡皮擦' },
  { value: 'pan', label: '平移' },
  { value: 'lasso', label: '自由套索' },
  { value: 'highlighter', label: '荧光笔' },
  { value: 'undo', label: '撤销' },
  { value: 'none', label: '无操作' },
];

function Section({ title, desc, children, aside }: { title: string; desc?: ReactNode; children: ReactNode; aside?: ReactNode }) {
  return <section className="ink-settings-section">
    <div className="apple-group-caption settings-group-caption">
      <div>
        <h3>{title}</h3>
        {desc && <p className="apple-row-desc">{desc}</p>}
      </div>
      {aside}
    </div>
    <div className="apple-inset-card">{children}</div>
  </section>;
}

function Row({ label, desc, children, className = '' }: { label: ReactNode; desc?: ReactNode; children: ReactNode; className?: string }) {
  return <div className={`apple-row settings-control-row ${className}`}>
    <div className="min-w-0">
      <div className="apple-row-title">{label}</div>
      {desc && <div className="apple-row-desc">{desc}</div>}
    </div>
    <div className="settings-row-control">{children}</div>
  </div>;
}

function Toggle({ label, desc, checked, change }: { label: ReactNode; desc?: ReactNode; checked: boolean; change(value: boolean): void }) {
  const id = useId();
  return <Row label={<label htmlFor={id} className="cursor-pointer">{label}</label>} desc={desc}>
    <LiquidSwitch id={id} checked={checked} onChange={change} />
  </Row>;
}

function Slider({ label, min, max, step = 1, value, formatted, change, disabled, ariaLabel = label }: {
  label: string; min: number; max: number; step?: number; value: number; formatted: string;
  change(value: number): void; disabled?: boolean; ariaLabel?: string;
}) {
  return <div className="apple-row settings-slider-row">
    <div className="settings-slider-label">
      <span className="apple-row-title">{label}</span>
      <output className="apple-row-desc font-mono-tabular" aria-hidden="true">{formatted}</output>
    </div>
    <LiquidSlider ariaLabel={ariaLabel} min={min} max={max} step={step} value={value} disabled={disabled} onChange={change} />
  </div>;
}

function Select<T extends string>({ value, options, change, label, disabled }: {
  value: T; options: { value: T; label: string }[]; change(value: T): void; label: string; disabled?: boolean;
}) {
  return <LiquidSelect size="md" align="end" ariaLabel={label} value={value} options={options} disabled={disabled} onChange={change} />;
}

function Feedback({ children }: { children: ReactNode }) {
  return <p className="settings-feedback" role="status">{children}</p>;
}

function PressureCurve({ gamma }: { gamma: number }) {
  const points = Array.from({ length: 49 }, (_, index) => {
    const pressure = index / 48;
    return `${20 + pressure * 260},${94 - applyPressureCurve(pressure, gamma) * 76}`;
  });
  return <svg className="ink-pressure-graph" viewBox="0 0 300 116" role="img" aria-label="压感响应曲线">
    <path className="ink-pressure-grid" d="M20 18H280M20 37H280M20 56H280M20 75H280M20 94H280M20 18V94M85 18V94M150 18V94M215 18V94M280 18V94" />
    <polygon className="ink-pressure-area" points={`${points.join(' ')} 280,94`} />
    <path className="ink-pressure-baseline" d="M20 94L280 18" />
    <polyline className="ink-pressure-curve" points={points.join(' ')} />
    <text x="20" y="108">0</text><text x="280" y="108" textAnchor="end">1.0</text>
    <text x="150" y="108" textAnchor="middle">输入压力</text>
  </svg>;
}

const hardwareControls = [
  ['sideButton1', '侧键 1', '笔杆下侧按键'], ['sideButton2', '侧键 2', '笔杆上侧按键'], ['tailEraser', '笔尾橡皮擦', '翻转笔身使用笔尾'],
] as const satisfies readonly [keyof StylusSettings, string, string][];

const penBoxStyles: { value: PenBoxStyle; label: string; sub: string }[] = [
  { value: 'wheel', label: '液态星轨角轮', sub: '贴角全同心 · 快捷墨水岛 · 棱镜色轨' },
  { value: 'capsule', label: '经典胶囊笔条', sub: '停靠底部或屏幕两侧' },
];

/** Miniature illustration of each pen box style for the settings cards. */
function PenBoxStylePreview({ style, selected, mirrored }: { style: PenBoxStyle; selected: boolean; mirrored: boolean }) {
  const ink = selected ? 'var(--accent)' : 'var(--ink-text-secondary)';
  return <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-[10px] border border-[var(--ink-border)] bg-[var(--ink-surface)]" aria-hidden="true">
    <svg width="34" height="34" viewBox="0 0 34 34" fill={ink}>
      {style === 'capsule' ? <>
        <rect x="1.5" y="11" width="31" height="12" rx="6" stroke={ink} fillOpacity="0.08" />
        <circle cx="8" cy="17" r="3.5" />
        {[15, 21, 27].map((center) => <circle key={center} cx={center} cy="17" r="2" opacity="0.5" />)}
      </> : <g transform={mirrored ? 'translate(34 0) scale(-1 1)' : undefined}>
        <path d="M4 26 A24 24 0 0 1 26 4 M13 25 A15 15 0 0 1 25 13" fill="none" stroke={ink}
          strokeWidth="6" strokeLinecap="round" opacity="0.13" />
        {Array.from({ length: 8 }, (_, index) => <circle key={index} cx="4" cy="28" r="1.65"
          transform={`rotate(${6 + index * 11} 28 28)`} opacity={index === 0 ? 1 : 0.55} />)}
        <circle cx="14" cy="23" r="2" /><circle cx="17.5" cy="17.5" r="2" /><circle cx="23" cy="14" r="2" />
        <circle cx="28" cy="28" r="4.5" />
      </g>}
    </svg>
  </span>;
}

function AppearanceSettings() {
  const theme = useInkStore((state) => state.themeSettings);
  const tier = useSyncExternalStore(subscribeGlassTelemetry, getOpticalTier);
  const setTheme = useInkStore((state) => state.setThemeSettings);
  const dock = useInkStore((state) => state.penBoxDock);
  const setDock = useInkStore((state) => state.setPenBoxDock);
  const penBoxStyle = useInkStore((state) => state.penBoxStyle);
  const penBoxChoices = useRef<Array<HTMLButtonElement | null>>([]);
  const setPenBoxStyle = useInkStore((state) => state.setPenBoxStyle);
  const handedness = useInkStore((state) => state.workspaceSettings.handedness);
  const setSettings = useInkStore((state) => state.setWorkspaceSettings);
  const accent = theme.accentColor.toUpperCase();
  const active = ['#4F46E5', '#5A4FD8', DEFAULT_ACCENT].includes(accent) ? DEFAULT_ACCENT : accent;
  const custom = !accents.some(({ color }) => color.toUpperCase() === active);

  return <div className="settings-groups">
    <Section title="显示与光学">
      <Row label="主题">
        <LiquidSegmented<typeof theme.mode> compact ariaLabel="主题" value={theme.mode} onChange={(mode) => setTheme({ mode })}
          options={[
            { value: 'light', label: <span className="settings-theme-option"><Sun size={13} aria-hidden="true" />浅色</span> },
            { value: 'dark', label: <span className="settings-theme-option"><Moon size={13} aria-hidden="true" />深色</span> },
          ]} />
      </Row>
      <Row label="光学效果" desc="可按设备性能调整玻璃效果">
        <LiquidSegmented compact ariaLabel="光学效果" value={tier} onChange={setOpticalTier}
          options={[{ value: 'specular', label: '微磨砂陶瓷' }, { value: 'full', label: '液态折射' }, { value: 'satin', label: '纯陶瓷' }]} />
      </Row>
      <Row label="界面缩放" desc="调整全局 UI 元素大小">
        <LiquidSegmented compact ariaLabel="界面缩放" value={theme.uiScale} onChange={(uiScale) => setTheme({ uiScale })}
          options={([[100, '标准 100%'], [110, '舒适 110%（推荐）'], [120, '大号 120%']] as const).map(([value, label]) => ({
            value, label, dataProps: { 'data-ui-scale-option': String(value), 'aria-pressed': String(theme.uiScale === value) },
          }))} />
      </Row>
    </Section>
    <Section title="强调色" aside={<div className="settings-accent-value">
      <span className="font-mono-tabular">{effectiveAccent(theme.mode, active)}</span>
      <LiquidPillButton size="sm" iconOnly aria-label="恢复默认强调色" title="恢复默认强调色" onClick={() => setTheme({ accentColor: DEFAULT_ACCENT })}>
        <RotateCcw size={13} />
      </LiquidPillButton>
    </div>}>
      <div className="settings-swatches">
        {accents.map(({ color, name }) => {
          const selected = active === color.toUpperCase();
          return <button key={color} type="button" className="settings-swatch" aria-label={name} title={name} aria-pressed={selected}
            onClick={() => setTheme({ accentColor: color })}>
            <span className="settings-swatch-chip" style={{ backgroundColor: color }}>
              {selected && <Check size={12} aria-hidden="true" />}
            </span>
            <span>{name}</span>
          </button>;
        })}
        <label title="自定义强调色" className="settings-swatch" data-selected={custom}>
          <span className="settings-swatch-chip settings-custom-accent" />
          <span>自定义</span>
          <input type="color" aria-label="自定义强调色" value={effectiveAccent(theme.mode, active).toLowerCase()}
            onChange={(event) => setTheme({ accentColor: event.currentTarget.value })} />
        </label>
      </div>
    </Section>
    <Section title="笔盒">
      <div className="apple-row settings-choice-grid" role="radiogroup" aria-label="笔盒形态">
        {penBoxStyles.map(({ value, label, sub }, index) => {
          const selected = penBoxStyle === value;
          return <button key={value} ref={(button) => { penBoxChoices.current[index] = button; }} type="button"
            className="settings-pen-choice" role="radio" aria-checked={selected} tabIndex={selected ? 0 : -1}
            onClick={() => setPenBoxStyle(value)} onKeyDown={(event) => {
              const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[event.key];
              if (!step) return;
              event.preventDefault();
              const next = (index + step + penBoxStyles.length) % penBoxStyles.length;
              setPenBoxStyle(penBoxStyles[next].value);
              penBoxChoices.current[next]?.focus();
            }}>
            <PenBoxStylePreview style={value} selected={selected} mirrored={handedness === 'left'} />
            <span>
              <span className="apple-row-title block">{label}</span>
              <span className="apple-row-desc block">{sub}</span>
            </span>
          </button>;
        })}
      </div>
      {penBoxStyle === 'capsule' && <Row label="胶囊停靠位置" desc="也可直接拖动笔盒把手到屏幕边缘">
        <LiquidSegmented compact ariaLabel="胶囊停靠位置" value={dock} onChange={setDock}
          options={[{ value: 'bottom', label: '底部' }, { value: 'left', label: '左侧' }, { value: 'right', label: '右侧' }]} />
      </Row>}
      <Row label="惯用手" desc="左手模式会将星轨角轮镜像至左下角">
        <LiquidSegmented<typeof handedness> compact ariaLabel="惯用手" value={handedness} onChange={(value) => setSettings({ handedness: value })}
          options={[{ value: 'right', label: '右手' }, { value: 'left', label: '左手' }]} />
      </Row>
    </Section>
    <SettingsPaperControls />
  </div>;
}

const paperPatterns: { value: PaperPattern; label: string }[] = [
  { value: 'blank', label: '空白' }, { value: 'ruled', label: '纯横线' },
  { value: 'dot-ruled', label: '点线横' }, { value: 'dot', label: '点阵' },
  { value: 'grid', label: '方格' }, { value: 'engineering', label: '工程格' },
  { value: 'isometric', label: '等轴' }, { value: 'cornell', label: '康奈尔' },
];

const paperTones: PaperTone[] = [
  'auto', 'cream', 'white', 'mist', 'sage', 'ice', 'blush', 'kraft', 'dark', 'chalkboard', 'blueprint',
];

function SettingsPaperControls() {
  const paper = useInkStore((state) => resolveBoardPaper(state));
  const darkTheme = useInkStore((state) => state.themeSettings.mode === 'dark');
  const change = useInkStore((state) => state.setBoardPaper);
  const background = resolvePaperBackground(paper, darkTheme);
  const line = resolvePaperLineColor(paper, darkTheme);

  return <Section title="全局默认纸张模板">
    <Row label="网格样式">
      <Select label="网格样式" value={paper.pattern} options={paperPatterns} change={(pattern) => change({ pattern })} />
    </Row>
    <div className="apple-row settings-paper-tones">
      <div className="settings-slider-label">
        <span className="apple-row-title">纸张色调</span>
        <span className="apple-row-desc">{PAPER_TONE_PRESETS[paper.tone].label}</span>
      </div>
      <div className="settings-swatches settings-paper-swatches">
        {paperTones.map((tone) => {
          const { label, dark } = PAPER_TONE_PRESETS[tone];
          const selected = tone === paper.tone;
          return <button key={tone} type="button" className="settings-swatch" title={label} aria-label={label} aria-pressed={selected} onClick={() => change({ tone })}>
            <span className="settings-paper-chip" style={{ background: paperColors[resolvePaperTone(tone, darkTheme)], color: dark ? '#FFFFFF' : '#1C1C1E' }}>
              <svg width="30" height="14" viewBox="0 0 30 14" aria-hidden="true"><path d="M0 4.5H30M0 9.5H30" stroke={paperLineColors[resolvePaperTone(tone, darkTheme)]} /></svg>
              {selected && <Check size={13} aria-hidden="true" />}
            </span>
            <span>{label}</span>
          </button>;
        })}
      </div>
    </div>
    <Row label="自定义颜色">
      <label className="settings-paper-color">底色<input type="color" aria-label="自定义底色" value={background} onChange={(event) => change({ customBgColor: event.currentTarget.value })} /></label>
      <label className="settings-paper-color">线色<input type="color" aria-label="自定义线色" value={line} onChange={(event) => change({ customLineColor: event.currentTarget.value })} /></label>
      {(paper.customBgColor || paper.customLineColor) && <LiquidPillButton size="sm" iconOnly title="重置自定义颜色" aria-label="重置自定义颜色"
        onClick={() => change({ customBgColor: undefined, customLineColor: undefined })}><RotateCcw size={13} /></LiquidPillButton>}
    </Row>
    <Row label="网格间距预设">
      <LiquidSegmented compact ariaLabel="网格间距预设" value={paper.spacing} onChange={(spacing) => change({ spacing })}
        options={[{ value: 20, label: '密 20' }, { value: 28, label: '中 28' }, { value: 36, label: '疏 36' }]} />
    </Row>
    <Slider label="网格间距" ariaLabel="自定义网格间距" min={12} max={48} value={paper.spacing} formatted={`${paper.spacing}px`}
      change={(spacing) => change({ spacing })} />
    <Slider label="线条不透明度" ariaLabel="网格不透明度" min={0.15} max={1} step={0.05} value={paper.opacity}
      formatted={`${Math.round(paper.opacity * 100)}%`} change={(opacity) => change({ opacity })} />
  </Section>;
}

function InputSettings({ hudOpen, onToggleHud }: { hudOpen?: boolean; onToggleHud?: () => void }) {
  const stylus = useInkStore((state) => state.stylusSettings);
  const setStylus = useInkStore((state) => state.setStylusSettings);
  const magneticSnapEnabled = useInkStore((state) => state.magneticSnapEnabled);
  const setMagneticSnapEnabled = useInkStore((state) => state.setMagneticSnapEnabled);
  const settings = useInkStore((state) => state.workspaceSettings);
  const setSettings = useInkStore((state) => state.setWorkspaceSettings);
  const wheelZoomSensitivity = settings.wheelZoomSensitivity ?? 'normal';
  return <div className="settings-groups">
    <Section title="滚轮与剪贴板">
      <Row label="滚轮缩放步进" desc="单格滚轮缩放幅度（默认适中约 8%/格）">
        <LiquidSegmented<typeof wheelZoomSensitivity> compact ariaLabel="滚轮缩放步进" value={wheelZoomSensitivity} onChange={(value) => setSettings({ wheelZoomSensitivity: value })}
          options={[{ value: 'fine', label: '精细' }, { value: 'normal', label: '适中' }, { value: 'fast', label: '快速' }]} />
      </Row>
      <Toggle label="拷贝选区保留纸张背景"
        desc="Ctrl+C 粘贴到外部应用时自动附带当前纸张底色与留白；素幅内部粘贴仍保持透明矢量"
        checked={settings.copyWithPaperBackground !== false} change={(copyWithPaperBackground) => setSettings({ copyWithPaperBackground })} />
    </Section>
    <Section title="键盘快捷键">
      <Toggle label="启用单键快捷键"
        desc="关闭后将停用 T、=、+、-、0、F 等无修饰键的快捷键，避免语音输入或键盘导航时误触（Ctrl/Cmd 组合键不受影响）"
        checked={allowsSingleKeyShortcuts(settings)} change={(singleKeyShortcutsEnabled) => setSettings({ singleKeyShortcutsEnabled })} />
    </Section>
    <Section title="压感曲线">
      <Row label="压感预设" desc="γ 小于 1 更轻柔，大于 1 需要更大力度">
        <LiquidSegmented compact ariaLabel="压感预设" value={stylus.pressureGamma} onChange={(pressureGamma) => setStylus({ pressureGamma })}
          options={[{ value: 0.7, label: '0.7', title: '轻柔' }, { value: 1, label: '1.0', title: '线性' }, { value: 1.5, label: '1.5', title: '硬朗' }]} />
      </Row>
      <div className="apple-row settings-pressure-row"><PressureCurve gamma={stylus.pressureGamma} /></div>
      <Slider label="压感 γ" min={0.4} max={2.2} step={0.05} value={stylus.pressureGamma}
        formatted={stylus.pressureGamma.toFixed(2)} change={(pressureGamma) => setStylus({ pressureGamma })} />
    </Section>
    <Section title="笔迹与防误触">
      <Slider label="笔迹平滑（One-Euro）" min={0} max={100} value={Math.round(stylus.smoothing * 100)}
        formatted={`${Math.round(stylus.smoothing * 100)}%`} change={(smoothing) => setStylus({ smoothing: smoothing / 100 })} />
      <Toggle label="防误触（手掌拒绝）" desc="书写时忽略手掌与手指触摸" checked={stylus.palmRejection} change={(palmRejection) => setStylus({ palmRejection })} />
      <Toggle label="允许鼠标和触摸书写" checked={stylus.allowMouseAndTouchDraw} change={(allowMouseAndTouchDraw) => setStylus({ allowMouseAndTouchDraw })} />
      <Toggle label="停顿时规整图形" desc="画完后按住不动，自动识别直线、圆、矩形等" checked={stylus.holdToSnapEnabled}
        change={(holdToSnapEnabled) => setStylus({ holdToSnapEnabled })} />
      <Slider label="规整延迟" min={200} max={1200} step={25} value={stylus.holdToSnapDelayMs}
        formatted={`${stylus.holdToSnapDelayMs} ms`} disabled={!stylus.holdToSnapEnabled} change={(holdToSnapDelayMs) => setStylus({ holdToSnapDelayMs })} />
      <Toggle label="图形与直线轻微磁吸" desc="接近水平、垂直、45°、1:1 或纸线时轻微吸附"
        checked={magneticSnapEnabled} change={setMagneticSnapEnabled} />
    </Section>
    <Section title="触控笔按键">
      {hardwareControls.map(([key, label, desc]) => <Row key={key} label={label} desc={desc}>
        <Select label={label} value={stylus[key]} options={buttonActions} change={(value) => setStylus({ [key]: value })} />
      </Row>)}
    </Section>
    {onToggleHud && <Section title="高级调试" desc="仅供排查压感与采样事件，默认关闭">
      <Toggle label="触控笔诊断 HUD" desc="实时显示压感、倾角、按键位与采样率" checked={Boolean(hudOpen)} change={() => onToggleHud()} />
    </Section>}
  </div>;
}

export function formatCacheBytes(bytes: number): string {
  if (bytes < 1024 * 1024) return `${Math.max(0, Math.round(bytes / 1024)).toLocaleString()} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function PerformanceSettings() {
  const concurrency = useInkStore((state) => state.workspaceSettings.thumbnailConcurrency);
  const setSettings = useInkStore((state) => state.setWorkspaceSettings);
  const [tile, setTile] = useState(getTileCacheStats);
  const [thumb, setThumb] = useState({ entries: 0, bytes: 0 });
  const [fts, setFts] = useState({ entries: 0, bytes: 0 });
  const [feedback, setFeedback] = useState('');
  useEffect(() => {
    const timer = setInterval(() => setTile(getTileCacheStats()), 750);
    const thumbnails = liveQuery(async () => {
      const [entries, sample] = await Promise.all([inkDb.thumbnails.count(), inkDb.thumbnails.limit(32).toArray()]);
      const sampleBytes = sample.reduce((sum, item) => sum + item.dataUrl.length * 2, 0);
      return { entries, bytes: sample.length ? entries * sampleBytes / sample.length : 0 };
    }).subscribe({ next: setThumb, error: () => setFeedback('无法读取缩略图缓存') });
    const ftsSubscription = liveQuery(async () => {
      const [entries, sample] = await Promise.all([inkDb.ftsEntries.count(), inkDb.ftsEntries.limit(32).toArray()]);
      const sampleBytes = sample.reduce((sum, item) => sum + JSON.stringify(item).length * 2, 0);
      return { entries, bytes: sample.length ? entries * sampleBytes / sample.length : 0 };
    }).subscribe({ next: setFts, error: () => setFeedback('无法读取全文索引缓存') });
    return () => { clearInterval(timer); thumbnails.unsubscribe(); ftsSubscription.unsubscribe(); };
  }, []);

  const summary = ({ entries, bytes }: { entries: number; bytes: number }) => `${entries.toLocaleString()} 项 · 约 ${formatCacheBytes(bytes)}`;
  const card = (title: string, stats: { entries: number; bytes: number }, clear: () => void) => <Row label={title} desc={summary(stats)}>
    <LiquidPillButton size="sm" variant="danger" onClick={clear}>清理缓存</LiquidPillButton>
  </Row>;
  return <div className="settings-groups">
    <Section title="缓存">
      {card('画布瓦片缓存（内存）', tile, () => { clearTileCaches(); setTile(getTileCacheStats()); setFeedback('已清理画布瓦片缓存'); })}
      {card('PDF 缩略图缓存（IndexedDB）', thumb, () => {
        void inkDb.thumbnails.clear().then(() => setFeedback('已清理 PDF 缩略图缓存'), () => setFeedback('无法清理缩略图缓存'));
      })}
      {card('全文索引缓存（IndexedDB）', fts, () => {
        void clearPdfTextFtsCache().then(() => setFeedback('已清理全文索引缓存'), () => setFeedback('无法清理全文索引缓存'));
      })}
      {feedback && <Feedback>{feedback}</Feedback>}
    </Section>
    <Section title="渲染" desc="并行渲染越多，页面管理越快出图，但会占用更多 CPU 与内存。">
      <Slider label="缩略图并行渲染" min={1} max={6} value={concurrency} formatted={`${concurrency} 线程`}
        change={(thumbnailConcurrency) => setSettings({ thumbnailConcurrency })} />
    </Section>
  </div>;
}
function SnapshotSettings({ config }: { config: SyncConfig }) {
  const activeTab = useInkStore((state) => state.activeTabId);
  const documents = useInkStore((state) => state.documents);
  const available = documents.filter((document) => document.trashedAt === null);
  const [selected, setSelected] = useState(activeTab ?? '');
  const id = available.some((document) => document.id === selected) ? selected : available[0]?.id;
  const [result, setResult] = useState<{ id: string; snapshots: WorkspaceSnapshot[] }>();
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState('');
  const { serverUrl, authToken } = config;

  useEffect(() => {
    setResult(undefined);
    setFeedback('');
  }, [id, serverUrl, authToken]);

  function act(work: (id: string) => Promise<void>) {
    if (!id || busy) return;
    setBusy(true);
    setFeedback('');
    void work(id).catch((error: unknown) => setFeedback(error instanceof Error ? error.message : '快照操作失败'))
      .finally(() => setBusy(false));
  }

  async function load(id: string) {
    setResult({ id, snapshots: await listWorkspaceSnapshots(config, id) });
  }

  async function flush() {
    await Promise.all([flushLibrary(), useInkStore.getState().flushPersistence()]);
  }

  return <Section title="版本历史与备份" desc="在服务器上保存文档快照，可随时恢复（恢复前会自动保存当前版本）。">
    <Row label="文档">
      <LiquidSelect size="md" align="end" className="settings-document-select" ariaLabel="文档"
        value={id ?? ''} disabled={busy || !id} placeholder="无可用文档" onChange={setSelected}
        options={available.map((document) => ({ value: document.id, label: document.title }))} />
    </Row>
    <div className="apple-row settings-actions">
      <LiquidPillButton size="sm" disabled={!id || busy} onClick={() => act(load)}>加载版本历史</LiquidPillButton>
      <LiquidPillButton size="sm" variant="prominent" disabled={!id || busy} onClick={() => act(async (id) => {
        await flush();
        await saveWorkspaceSnapshot(config, id);
        await load(id);
        setFeedback('已保存当前版本');
      })}>保存当前版本</LiquidPillButton>
    </div>
    {result && result.id === id && (result.snapshots.length ? <ul className="settings-snapshots">
      {result.snapshots.map((snapshot) => <li key={snapshot.id} className="apple-row">
        <time className="font-mono-tabular text-[11.5px]" dateTime={new Date(snapshot.createdAt).toISOString()}>{new Date(snapshot.createdAt).toLocaleString()}</time>
        <LiquidPillButton size="sm" disabled={busy} onClick={() => act(async (id) => {
          await flush();
          await saveWorkspaceSnapshot(config, id);
          await restoreWorkspaceSnapshot(config, id, snapshot);
          await Promise.all([refreshLibrary(), useInkStore.getState().refreshContent()]);
          await load(id);
          setFeedback('已恢复所选版本，恢复前的内容已保存在版本历史中');
        })}>恢复</LiquidPillButton>
      </li>)}
    </ul> : <Feedback>暂无快照</Feedback>)}
    {busy && <Feedback>正在请求服务器…</Feedback>}
    {feedback && <Feedback>{feedback}</Feedback>}
  </Section>;
}

type SyncMode = NonNullable<WorkspaceSettings['syncMode']>;
type ServerSwitch = { session: WorkspaceSettings; mode: Exclude<SyncMode, 'local'>; serverUrl: string };
const missingCloudUrl = '尚未配置官方云端地址';

function officialCloudUrl(settings: WorkspaceSettings): string {
  const configured = suiteConfig.cloud?.defaultServerUrl?.trim() || import.meta.env.VITE_SYNC_SERVER_URL?.trim();
  const saved = settings.syncMode === 'cloud' && remoteHttpServerUrl(settings.serverUrl);
  return configured || saved || (runtimeAdapter.platform === 'tauri' ? '' : globalThis.location.origin);
}

function syncEndpoint(url: string): string {
  const trimmed = url.trim();
  try { return trimmed ? normalizeSyncUrl(trimmed) : ''; }
  catch { return trimmed; }
}

function AccountServerSwitchDialog({ target, onClose, onBackupExport, onCloudAuth }: {
  target: ServerSwitch;
  onClose(): void;
  onBackupExport(): void;
  onCloudAuth?: SettingsModalProps['onCloudAuth'];
}) {
  const { session, mode } = target;
  const [customUrl, setCustomUrl] = useState('');
  const serverUrl = target.serverUrl || (mode === 'cloud' ? officialCloudUrl(session) : customUrl);
  const [pending, setPending] = useState<number | 'unavailable'>();
  const [working, setWorking] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    let active = true;
    void countPendingAccountSyncOps(session).then(
      (count) => { if (active) setPending(count); },
      () => { if (active) setPending('unavailable'); },
    );
    return () => { active = false; };
  }, [session]);

  function isOriginalSession() {
    const active = useInkStore.getState().workspaceSettings;
    return active.authToken === session.authToken && active.accountId === session.accountId &&
      active.syncMode === session.syncMode && syncEndpoint(active.serverUrl) === syncEndpoint(session.serverUrl);
  }

  async function confirmSwitch() {
    if (working || !serverUrl.trim()) return;
    let nextUrl: string;
    try { nextUrl = normalizeSyncUrl(serverUrl); }
    catch (reason) {
      setError(reason instanceof Error ? reason.message : '同步服务器地址无效。');
      return;
    }

    setWorking(true);
    setError('');
    try {
      await flushLibrary();
      await useInkStore.getState().flushPersistence();
      if (!isOriginalSession()) throw new Error('账号会话已变更，请重新打开设置后再切换。');
      const stoppingSync = abortAccountWorkspaceSync();
      invalidateAccountWork();
      await stoppingSync;
      if (!isOriginalSession()) throw new Error('账号会话已变更，请重新打开设置后再切换。');
      await signOutAccount('keep-locked');
      clearActiveSuiteProfile();
      useInkStore.getState().setWorkspaceSettings({
        authToken: '', accountId: undefined, accountProfile: undefined, syncEnabled: false, syncMode: mode, serverUrl: nextUrl,
      });
      onClose();
      onCloudAuth?.(nextUrl);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '暂时无法切换服务器，请重试。');
      setWorking(false);
    }
  }

  return <Dialog title="切换同步服务器" className="ink-compact-dialog ink-server-switch-dialog" headless onClose={() => { if (!working) onClose(); }}>
    <div className="server-switch-title" aria-hidden="true">切换同步服务器</div>
    <p>两端账号数据互不相通，原服务器上的数据不会被删除，随时切回并重新登录即可查看。如需迁移数据，请先导出备份，切换账号后再导入。</p>
    {mode === 'cloud' || target.serverUrl ? <p className="server-switch-destination">
      {mode === 'cloud' ? '官方云端' : '自托管服务器'} <span className="font-mono-tabular">{serverUrl || missingCloudUrl}</span>
    </p> : <label className="server-switch-field">
      <span>目标自托管服务器地址</span>
      <input className="ink-glass-input font-mono-tabular" type="url" inputMode="url" autoComplete="off"
        placeholder="https://sync.example.com" value={serverUrl} disabled={working}
        onChange={(event) => { setCustomUrl(event.currentTarget.value); setError(''); }} />
    </label>}
    {pending === undefined && <p role="status">正在检查未同步的操作…</p>}
    {typeof pending === 'number' && pending > 0 && <p className="server-switch-warning" role="status">
      还有 <strong>{pending}</strong> 项操作未同步。继续切换后，这些操作会保留在本机，重新登录原服务器后可继续同步。
    </p>}
    {pending === 'unavailable' && <p className="server-switch-warning" role="status">暂时无法检查未同步的操作。</p>}
    {error && <p className="server-switch-error" role="alert">{error}</p>}
    <div className="server-switch-actions">
      <LiquidPillButton size="lg" variant="prominent" disabled={working} onClick={onBackupExport}>前往备份与导出</LiquidPillButton>
      <LiquidPillButton disabled={working || pending === undefined || !serverUrl.trim()} onClick={() => void confirmSwitch()}>
        {working ? '正在切换…' : '已知晓，继续切换'}
      </LiquidPillButton>
      <LiquidPillButton variant="ghost" disabled={working} onClick={onClose}>取消</LiquidPillButton>
    </div>
  </Dialog>;
}

function SyncAccountSettings({ onSync, syncStatus, onCloudAuth, onServerSwitch }: Pick<
  SettingsModalProps, 'onSync' | 'syncStatus' | 'onCloudAuth'> & { onServerSwitch(target: ServerSwitch): void }) {
  const display = useSyncDisplay();
  syncStatus ??= display.status;
  const settings = useInkStore((state) => state.workspaceSettings);
  const change = useInkStore((state) => state.setWorkspaceSettings);
  const [draft, setDraft] = useState<{ serverUrl: string; authToken: string }>();
  const [connectionError, setConnectionError] = useState('');
  const [confirmAction, setConfirmAction] = useState<'disconnect' | 'logout' | null>(null);
  const [wipeOnDisconnect, setWipeOnDisconnect] = useState(false);
  const [confirmBusy, setConfirmBusy] = useState(false);
  const [confirmError, setConfirmError] = useState('');
  const officialUrl = officialCloudUrl(settings);
  const mode = settings.syncMode && (settings.syncMode !== 'local' || !settings.syncEnabled)
    ? settings.syncMode : settings.syncEnabled
      ? officialUrl && syncEndpoint(settings.serverUrl) === syncEndpoint(officialUrl) ? 'cloud' : 'self-hosted'
      : 'local';
  const serverUrlLocked = import.meta.env.VITE_LOCK_SERVER_URL === 'true' && Boolean(settings.serverUrl.trim());
  const serverUrl = settings.serverUrl.trim();
  const connection = { serverUrl: serverUrlLocked ? settings.serverUrl : (draft?.serverUrl ?? settings.serverUrl),
    authToken: draft?.authToken ?? settings.authToken };
  const dirty = mode === 'self-hosted' && (connection.serverUrl !== settings.serverUrl || connection.authToken !== settings.authToken);
  const failed = syncStatus?.startsWith('同步失败') || syncStatus?.startsWith('登录已过期');
  function openConfirm(next: 'disconnect' | 'logout') {
    setConfirmAction(next);
    setConfirmError('');
    setWipeOnDisconnect(false);
  }

  function closeConfirm() {
    if (confirmBusy) return;
    setConfirmAction(null);
    setConfirmError('');
  }

  async function confirmDisconnect() {
    if (confirmBusy) return;
    setConfirmBusy(true);
    setConfirmError('');
    try {
      await executeSafeOfflineDetach({ mode: 'keep-local-only', wipeLocalDevice: wipeOnDisconnect });
      setDraft(undefined);
      setConfirmAction(null);
    } catch (reason) {
      setConfirmError(reason instanceof Error ? reason.message : '断开同步失败，请稍后重试。');
    } finally {
      setConfirmBusy(false);
    }
  }

  async function confirmLogout(disposition: 'keep-locked' | 'wipe') {
    if (confirmBusy) return;
    setConfirmBusy(true);
    setConfirmError('');
    try {
      const current = useInkStore.getState().workspaceSettings;
      if (current.authToken && current.serverUrl.trim() && navigator.onLine !== false) {
        void createSyncClient(current).logout().catch(() => undefined);
      }
      await signOutAccount(disposition);
      setDraft(undefined);
      setConfirmAction(null);
    } catch (reason) {
      setConfirmError(reason instanceof Error ? reason.message : '暂时无法完成退出，请重试。');
    } finally {
      setConfirmBusy(false);
    }
  }

  function requestServerSwitch(nextMode: Exclude<SyncMode, 'local'>, nextUrl: string): boolean {
    if (!settings.authToken.trim() || (nextMode === mode && syncEndpoint(nextUrl) === syncEndpoint(serverUrl))) return false;
    onServerSwitch({ session: settings, mode: nextMode, serverUrl: nextUrl });
    return true;
  }

  function saveConnection(): boolean {
    if (!dirty) return true;
    const nextUrl = connection.serverUrl.trim();
    try { if (!serverUrlLocked && nextUrl) normalizeSyncUrl(nextUrl); }
    catch (reason) {
      setConnectionError(reason instanceof Error ? reason.message : '同步服务器地址无效');
      return false;
    }
    if (requestServerSwitch(mode, nextUrl)) return false;
    if (settings.authToken && settings.authToken.trim() === connection.authToken.trim()) {
      setDraft(undefined);
      return true;
    }
    if (settings.authToken && (settings.accountId || !connection.authToken.trim())) {
      openConfirm('logout');
      return false;
    }
    clearActiveSuiteProfile();
    change({ ...(!serverUrlLocked && { serverUrl: nextUrl }), authToken: connection.authToken.trim(), accountId: undefined });
    setConnectionError('');
    setDraft(undefined);
    return true;
  }
  const editConnection = (patch: Partial<NonNullable<typeof draft>>) => {
    setDraft({ serverUrl: connection.serverUrl, authToken: connection.authToken, ...patch });
    setConnectionError('');
  };
  function chooseMode(next: SyncMode) {
    if (next === 'local' && (settings.syncEnabled || Boolean(settings.authToken))) {
      openConfirm('disconnect');
      return;
    }
    if (next === mode) return;
    setConnectionError('');
    setConfirmAction(null);
    if (next === 'local') {
      change({ syncEnabled: false, syncMode: next, defaultSyncMode: 'local' });
      return;
    }
    const nextUrl = next === 'cloud' ? officialUrl : serverUrlLocked ? serverUrl : '';
    if (requestServerSwitch(next, nextUrl)) return;
    change({ syncEnabled: false, syncMode: next, authToken: '', accountId: undefined,
      ...(next === 'cloud' && officialUrl && { serverUrl: officialUrl }) });
    setDraft(undefined);
  }
  function connect() {
    if (mode === 'cloud') {
      if (!officialUrl) {
        setConnectionError(missingCloudUrl);
        return;
      }
      if (!requestServerSwitch(mode, officialUrl)) onCloudAuth?.(officialUrl);
      return;
    }
    if (!connection.serverUrl.trim()) {
      setConnectionError('请输入并确认同步服务器地址');
      return;
    }
    if (saveConnection()) onCloudAuth?.();
  }
  return <div className="settings-groups">
    <Section title="云同步与服务器" desc="选择适合你的存储方式，随时可以切换。">
      <div className="settings-sync-modes" role="radiogroup" aria-label="云同步与服务器">
        {([
          ['local', '仅本机离线', '数据保存在这台设备，随时导出 .inkos 备份或 PDF。'],
          ['cloud', '官方云同步 (Folven Cloud)', '使用织野账号 · Folven ID 连接官方云端。'],
          ['self-hosted', '自托管服务器 (Self-Hosted)', '连接自己的服务器，支持密码、PAT 与 OIDC。'],
        ] as const).map(([value, label, description]) => <button key={value} type="button" role="radio" aria-checked={mode === value}
          className="settings-sync-mode" onClick={() => chooseMode(value)}>
          <span className="settings-sync-mode-radio" aria-hidden="true" /><span><strong>{label}</strong><small>{description}</small></span>
        </button>)}
      </div>
      {mode === 'local' && <p className="apple-row apple-row-desc" role="status">仅本机离线已启用，云同步与账号网络连接已暂停。</p>}
      {(settings.syncEnabled || Boolean(settings.authToken)) && <div className="apple-row settings-actions">
        <LiquidPillButton size="sm" onClick={() => openConfirm('disconnect')}>断开同步，退回仅本机模式</LiquidPillButton>
      </div>}
      {confirmAction === 'disconnect' && <div className="settings-inline-confirm" role="region" aria-label="确认断开同步">
        <p className="settings-inline-confirm-title">确认退回仅本机离线？</p>
        <p className="settings-inline-confirm-desc">云端原件将继续安全保存在服务器，下次登录后可继续使用。</p>
        <label className="settings-inline-confirm-check">
          <input type="checkbox" checked={wipeOnDisconnect} disabled={confirmBusy}
            onChange={(event) => setWipeOnDisconnect(event.currentTarget.checked)} />
          <span>同时清空这台设备上的本地数据（适合公用电脑退出）</span>
        </label>
        {confirmError && <p className="settings-feedback text-red-600 dark:text-red-400" role="alert">{confirmError}</p>}
        <div className="settings-actions">
          <LiquidPillButton size="sm" variant={wipeOnDisconnect ? 'danger' : 'prominent'} disabled={confirmBusy}
            onClick={() => void confirmDisconnect()}>
            {confirmBusy ? '正在处理…' : wipeOnDisconnect ? '清空本机数据并退回离线' : '确认退回仅本机离线'}
          </LiquidPillButton>
          <LiquidPillButton size="sm" variant="ghost" disabled={confirmBusy} onClick={closeConfirm}>取消</LiquidPillButton>
        </div>
      </div>}
    </Section>
    {mode !== 'local' && <Section title={mode === 'cloud' ? '官方云同步' : '自托管服务器'} aside={<span className="apple-row-desc" role="status">{syncStatus || '尚未连接'}</span>}>
      {mode === 'cloud' ? <div className="apple-row settings-field-row">
        <span className="apple-row-title">官方云端地址</span>
        <span className="font-mono-tabular break-all">{officialUrl || missingCloudUrl}</span>
      </div> : (!serverUrlLocked || !connection.serverUrl) && <label className="apple-row settings-field-row">
        <span className="apple-row-title">服务器地址</span>
        <input className="ink-glass-input font-mono-tabular" type="url" inputMode="url" autoComplete="off" placeholder="https://sync.example.com" value={connection.serverUrl}
          onChange={(event) => editConnection({ serverUrl: event.currentTarget.value })} />
      </label>}
      {mode === 'cloud' && <p className="apple-row apple-row-desc">使用织野账号 · Folven ID 登录官方云端。</p>}
      {mode === 'self-hosted' && settings.accountId && settings.authToken && <p className="apple-row apple-row-desc" role="status">已登录服务器账号。当前登录会话由账号登录管理。</p>}
      {mode === 'self-hosted' && !settings.accountId && <label className="apple-row settings-field-row">
        <span className="apple-row-title">个人访问令牌 (PAT，可选)</span>
        <input className="ink-glass-input" type="password" autoComplete="off" value={connection.authToken}
          onChange={(event) => editConnection({ authToken: event.currentTarget.value })} />
      </label>}
      <div className="apple-row settings-actions">
        {dirty && <LiquidPillButton size="sm" onClick={saveConnection}>保存连接设置</LiquidPillButton>}
        {onCloudAuth && <LiquidPillButton size="sm" variant="prominent" onClick={connect}><LogIn size={14} />{mode === 'self-hosted' ? '登录 / 注册服务器账号' : '登录织野账号 · Folven ID'}</LiquidPillButton>}
        {mode === 'self-hosted' && <LiquidPillButton size="sm" disabled={!connection.serverUrl.trim()} onClick={() => { if (saveConnection()) change({ syncEnabled: true, syncMode: mode }); }}>启用服务器同步</LiquidPillButton>}
        {mode === 'cloud' && settings.authToken && <LiquidPillButton size="sm" onClick={() => change({ syncEnabled: true, syncMode: mode })}>启用云同步</LiquidPillButton>}
        {settings.authToken && <LiquidPillButton size="sm" onClick={() => openConfirm('logout')}><LogOut size={14} />退出登录</LiquidPillButton>}
      </div>
      {confirmAction === 'logout' && <div className="settings-inline-confirm" role="region" aria-label="确认退出登录">
        <p className="settings-inline-confirm-title">确认退出当前账号？</p>
        <p className="settings-inline-confirm-desc">选择退出登录时如何处理本机缓存的工作区数据。保留缓存可在重新登录后继续复用。</p>
        {confirmError && <p className="settings-feedback text-red-600 dark:text-red-400" role="alert">{confirmError}</p>}
        <div className="settings-actions">
          <LiquidPillButton size="sm" variant="prominent" disabled={confirmBusy} onClick={() => void confirmLogout('keep-locked')}>
            {confirmBusy ? '正在退出…' : '保留本机缓存并退出'}
          </LiquidPillButton>
          <LiquidPillButton size="sm" variant="danger" disabled={confirmBusy} onClick={() => void confirmLogout('wipe')}>
            清空本机缓存并退出
          </LiquidPillButton>
          <LiquidPillButton size="sm" variant="ghost" disabled={confirmBusy} onClick={closeConfirm}>取消</LiquidPillButton>
        </div>
      </div>}
      {connectionError && <p className="settings-feedback text-red-600 dark:text-red-400" role="alert">{connectionError}</p>}
    </Section>}
    {mode !== 'local' && settings.syncEnabled && <Section title="同步状态" aside={<span className={`flex items-center gap-1.5 text-[11px] ${failed ? 'text-amber-600 dark:text-amber-400' : 'text-[var(--ink-text-muted)]'}`} role="status">
      <span className={`h-1.5 w-1.5 rounded-full ${failed ? 'bg-amber-500' : syncStatus?.startsWith('上次同步') ? 'bg-emerald-500' : 'bg-[var(--ink-text-muted)]'}`} />{syncStatus || '尚未同步'}</span>}>
      <Slider label="自动快照间隔" min={0} max={120} step={5} value={settings.snapshotInterval}
        formatted={settings.snapshotInterval ? `${settings.snapshotInterval} 分钟` : '关闭'} change={(snapshotInterval) => change({ snapshotInterval })} />
      <div className="apple-row settings-actions">
        <LifeosAccountLink className="settings-lifeos-account-link" />
        <LiquidPillButton size="sm" disabled={!serverUrl || !onSync} onClick={onSync}>立即同步</LiquidPillButton>
        <span className="apple-row-desc">每 20 秒及恢复联网时自动同步</span>
      </div>
    </Section>}
  </div>;
}

function StorageBackupsSettings() {
  const settings = useInkStore((state) => state.workspaceSettings);
  const change = useInkStore((state) => state.setWorkspaceSettings);
  const [preferenceError, setPreferenceError] = useState('');
  const serverUrl = settings.serverUrl.trim();
  const isLocal = !settings.syncEnabled;
  const persistPreference = (patch: { inkos_default_sync_mode?: 'cloud' | 'local'; inkos_startup_behavior?: 'restore_last' | 'always_bookshelf' }) => {
    setPreferenceError('');
    change({ ...(patch.inkos_default_sync_mode && { defaultSyncMode: patch.inkos_default_sync_mode }),
      ...(patch.inkos_startup_behavior && { startupBehavior: patch.inkos_startup_behavior }) });
    if (settings.syncEnabled && serverUrl && settings.authToken && navigator.onLine !== false) {
      void createSyncClient({ serverUrl, authToken: settings.authToken, accountId: settings.accountId })
        .patchPreferences(patch).catch((reason: unknown) => setPreferenceError(reason instanceof Error ? reason.message : '偏好已保存在本机，账号同步暂不可用'));
    }
  };
  return <div className="settings-groups">
    <Section title="存储偏好">
      <Row label="新文档默认同步策略" desc={isLocal ? '开启云同步后生效' : undefined}
        className={isLocal ? 'settings-row-deferred' : undefined}>
        <LiquidSegmented<'cloud' | 'local'> compact className="settings-cloud-choice" ariaLabel="新文档默认同步策略" value={settings.defaultSyncMode ?? 'local'}
          onChange={(inkos_default_sync_mode) => persistPreference({ inkos_default_sync_mode })}
          options={[{ value: 'cloud', label: '默认自动上传到云端' }, { value: 'local', label: '默认仅保存在本机，按需手动上云' }]} />
      </Row>
      <Row label="启动时打开">
        <LiquidSegmented<'restore_last' | 'always_bookshelf'> compact className="settings-cloud-choice" ariaLabel="启动时打开" value={settings.startupBehavior ?? 'restore_last'}
          onChange={(inkos_startup_behavior) => persistPreference({ inkos_startup_behavior })}
          options={[{ value: 'restore_last', label: '恢复上次打开的位置' }, { value: 'always_bookshelf', label: '始终打开书架' }]} />
      </Row>
      {preferenceError && <p className="settings-feedback text-red-600 dark:text-red-400" role="alert">{preferenceError}</p>}
    </Section>
    <CloudStorageManager />
    {settings.syncEnabled && serverUrl && <SnapshotSettings config={{ serverUrl, authToken: settings.authToken || undefined, accountId: settings.accountId }} />}
  </div>;
}

function IntegrationsSettings({ externalDriveWorkspace }: Pick<SettingsModalProps, 'externalDriveWorkspace'>) {
  const settings = useInkStore((state) => state.workspaceSettings);
  const connected = settings.syncEnabled && Boolean(settings.serverUrl.trim()) && Boolean(settings.authToken.trim());
  return <div className="settings-groups">
    {connected && <McpTokensSection serverUrl={settings.serverUrl} authToken={settings.authToken} accountId={settings.accountId} />}
    <ExternalDriveSettingsSection {...externalDriveWorkspace} />
  </div>;
}

function DesktopBehaviorSettings() {
  const settings = useInkStore((state) => state.workspaceSettings);
  const change = useInkStore((state) => state.setWorkspaceSettings);
  return <div className="settings-groups">
    <Section title="桌面常驻">
      <Toggle label="关闭窗口时最小化到系统托盘"
        desc="保持后台静默同步，可随时从托盘图标一键唤醒或完全退出"
        checked={settings.minimizeToTray !== false} change={(minimizeToTray) => {
          change({ minimizeToTray });
          void runtimeAdapter.setMinimizeToTray(minimizeToTray).catch(() => undefined);
        }} />
    </Section>
  </div>;
}

function OcrSettings() {
  const settings = useInkStore((state) => state.workspaceSettings);
  const change = useInkStore((state) => state.setWorkspaceSettings);
  const [fontStatus, setFontStatus] = useState('');
  const [fontName, setFontName] = useState('');
  const [loading, setLoading] = useState(false);
  const fontInput = useRef<HTMLInputElement>(null);
  useEffect(() => {
    let active = true;
    void restoreHandwritingFont().then((name) => { if (active && name) setFontName(name); }).catch(() => undefined);
    return () => { active = false; };
  }, []);
  return <div className="settings-groups">
    <Section title="手写识别（OCR）" desc="完全本地：桌面端调用 Tauri 侧车，Web 端可指向自托管 OCR 服务。识别结果进入全文搜索。">
      <Row label="识别引擎">
        <Select label="识别引擎" value={settings.ocrProvider} change={(ocrProvider) => change({ ocrProvider })}
          options={[{ value: 'disabled', label: '关闭' }, { value: 'rapidocr', label: 'RapidOCR' }, { value: 'pix2text', label: 'Pix2Text（含公式）' }]} />
      </Row>
      <label className="apple-row settings-field-row">
        <span className="apple-row-title">OCR 后端地址（Web，可选）</span>
        <input className="ink-glass-input font-mono-tabular" type="url" inputMode="url" placeholder="http://localhost:8000/api/ocr"
          disabled={settings.ocrProvider === 'disabled'} value={settings.ocrBackendUrl ?? ''}
          onChange={(event) => change({ ocrBackendUrl: event.currentTarget.value })} />
      </label>
    </Section>
    <Section title="Math Notes">
      <Row label="手写求值模式" desc="Apple Math Notes 体验：静默建议只在算出答案时轻柔提示，落笔即隐；纯笔记不自动触发；总是提示会显示无法求值的识别结果。">
        <LiquidSegmented<MathAutoMode> compact ariaLabel="手写求值模式" value={resolveMathAutoMode(settings)} options={[
          { value: 'silent-suggest', label: '静默建议' },
          { value: 'off', label: '纯笔记' },
          { value: 'always', label: '总是提示' },
        ]} onChange={(mathAutoMode) => change({ mathAutoMode, mathAutoEval: mathAutoMode !== 'off' })} />
      </Row>
      <Row label="默认结果显示格式" desc="卡西欧 S⇔D 切换。选择精确格式时，无需化简的整数除法会优先显示小数。">
        <LiquidSegmented<MathResultFormat> compact ariaLabel="默认结果显示格式" value={settings.mathResultFormat ?? 'exact'} options={[
          { value: 'exact', label: '精确分数 / 解析式 (S)' },
          { value: 'decimal', label: '小数近似 (D)' },
        ]} onChange={(mathResultFormat) => change({ mathResultFormat })} />
      </Row>
    </Section>
    <Section title="个人笔迹学习" desc="Math Notes 回填答案时优先贴合你的真实笔迹与书写风格。">
      <PersonalGlyphSettings autoLearn={settings.autoLearnHandwriting ?? true}
        onAutoLearnChange={(autoLearnHandwriting) => change({ autoLearnHandwriting })} />
    </Section>
    <Section title="自定义手写字体" desc="上传 TrueType 字体，用于 Markdown 笔记与 Math Notes 结果。">
      <div className="apple-row settings-actions">
        <LiquidPillButton size="sm" disabled={loading} onClick={() => fontInput.current?.click()}>
          {loading ? '正在载入…' : '选择 .ttf 字体'}
        </LiquidPillButton>
        <input ref={fontInput} type="file" accept=".ttf,font/ttf" disabled={loading} hidden onChange={(event) => {
          const file = event.currentTarget.files?.[0];
          event.currentTarget.value = '';
          if (!file) return;
          setLoading(true);
          setFontStatus('正在载入字体…');
          void setHandwritingFont(file).then(
            (name) => { setFontName(name); setFontStatus(`已载入 ${name}`); },
            (error: unknown) => setFontStatus(error instanceof Error ? error.message : '无法载入字体'),
          ).finally(() => setLoading(false));
        }} />
        {fontName && <>
          <span className="text-[12px] text-[var(--ink-text-secondary)]">{fontName}</span>
          <LiquidPillButton size="sm" variant="danger" disabled={loading} onClick={() => {
            void clearHandwritingFont().then(() => { setFontName(''); setFontStatus('已恢复默认字体'); }, () => setFontStatus('无法移除字体'));
          }}>移除</LiquidPillButton>
        </>}
      </div>
      <div className="apple-row"><p className="ink-settings-font-preview font-handwriting">纸上有序，思绪自由。 素幅 · ∑ x² = 42</p></div>
      {fontStatus && <Feedback>{fontStatus}</Feedback>}
    </Section>
  </div>;
}
const shortcuts = [
  [['Ctrl', 'K'], '打开搜索与命令'], [['Ctrl', 'F'], '全文搜索'], [['Ctrl', 'Shift', '\\'], '切换禅模式'], [['Esc'], '退出当前模式或取消选择'],
  [['Space', '拖动'], '平移画布'], [['Ctrl', '滚轮'], '缩放画布或文档'],
  [['Ctrl', 'Z'], '撤销'], [['Ctrl', 'Shift', 'Z'], '重做（也可用 Ctrl + Y）'],
  [['Ctrl', 'C'], '复制选中内容'], [['Ctrl', 'V'], '粘贴内容'], [['Ctrl', 'D'], '复制选区'],
  [['Delete'], '删除选中内容'], [['T'], '添加 Markdown 笔记'], [['='], 'Math Notes 求值'],
] as const;

function AboutSettings({ onAbout, updater }: Pick<SettingsModalProps, 'onAbout' | 'updater'>) {
  const [runtime, setRuntime] = useState<RuntimeInfo>();
  useEffect(() => {
    let active = true;
    void runtimeAdapter.getRuntimeInfo().then((info) => { if (active) setRuntime(info); }).catch(() => undefined);
    return () => { active = false; };
  }, []);
  return <div className="settings-groups">
    <Section title="应用信息">
      <div className="apple-row settings-identity">
        <span className="flex h-9 w-9 items-center justify-center rounded-[9px] bg-[var(--accent)] text-white"><PenLine className="h-4 w-4" /></span>
        <div>
          <div className="font-display inline-flex flex-wrap items-center gap-1.5 text-[15px] font-semibold">
            <span>素幅 · Folven Canvas</span>
            <BetaBadge />
            <span className="font-mono-tabular text-[11px] font-normal text-[var(--ink-text-muted)]">v{runtime?.version ?? APP_VERSION}</span>
          </div>
          <div className="text-[11.5px] text-[var(--ink-text-muted)]">开源核心版 · GNU AGPL-3.0-only</div>
        </div>
      </div>
      <dl className="apple-row settings-metadata">
        {[['运行环境', runtimeAdapter.platform === 'web' ? 'Web' : `Tauri · ${runtime?.platform ?? 'Native'}`],
          ['PDF 引擎', runtimeAdapter.pdfEngine === 'pdfium' ? 'PDFium' : 'PDF.js'],
          ['存储引擎', runtimeAdapter.storageEngine === 'sqlite' ? 'SQLite' : 'IndexedDB']].map(([label, value]) =>
          <div key={label}>
            <dt className="text-[10.5px] text-[var(--ink-text-muted)]">{label}</dt>
            <dd className="font-mono-tabular m-0 mt-0.5 text-[12px]">{value}</dd>
          </div>)}
      </dl>
      <p className="apple-row settings-license">
        本程序是自由软件：你可以依据自由软件基金会发布的 GNU Affero 通用公共许可证第 3 版再发布和/或修改它。本程序不附带任何担保。
        若通过网络向用户提供修改后的版本，须同时向其提供对应源代码。
      </p>
    </Section>
    <DesktopUpdaterSection updater={updater} />
    <Section title="开源致谢" desc="素幅构建于以下开源项目之上。" aside={onAbout && <LiquidPillButton size="sm" onClick={onAbout}>完整列表</LiquidPillButton>}>
      {libraries.map(([name, author, license]) => <Row key={name} label={name} desc={author}>
        <span className="font-mono-tabular apple-row-desc">{license}</span>
      </Row>)}
    </Section>
    <Section title="键盘快捷键">
      <dl className="ink-settings-shortcuts m-0">
        {shortcuts.map(([keys, action]) => <div className="apple-row" key={action}>
          <dt>{action}</dt>
          <dd>{keys.map((key) => <kbd key={key} className="font-mono-tabular">{key}</kbd>)}</dd>
        </div>)}
      </dl>
    </Section>
  </div>;
}

interface SettingsModalProps {
  initialTab?: SettingsInitialTab;
  onClose(): void;
  onCloudAuth?(serverUrl?: string): void;
  onBackupExport?(): void;
  onSync?: () => void;
  syncStatus?: string;
  onAbout?: () => void;
  stylusHudOpen?: boolean;
  onToggleStylusHud?: () => void;
  updater?: DesktopUpdaterController;
  externalDriveWorkspace?: ExternalDriveWorkspace;
}

const MOBILE_SETTINGS_QUERY = '(width < 40rem)';

function readIsMobileSettings(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  return window.matchMedia(MOBILE_SETTINGS_QUERY).matches;
}
export function SettingsModal({ onClose, onCloudAuth, onBackupExport, onSync, syncStatus, onAbout, stylusHudOpen, onToggleStylusHud, updater,
  initialTab, externalDriveWorkspace }: SettingsModalProps) {
  const isDesktop = runtimeAdapter.platform === 'tauri';
  const visibleSections = useMemo(() => getVisibleSettingsSections({ isDesktop }), [isDesktop]);
  const [serverSwitch, setServerSwitch] = useState<ServerSwitch>();
  const [isMobile, setIsMobile] = useState(readIsMobileSettings);
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mql = window.matchMedia(MOBILE_SETTINGS_QUERY);
    setIsMobile(mql.matches);
    const onChange = (event: MediaQueryListEvent) => setIsMobile(event.matches);
    mql.addEventListener?.('change', onChange);
    return () => { mql.removeEventListener?.('change', onChange); };
  }, []);
  const [selectedId, setSelectedId] = useState<SettingsSectionId>(() => resolveInitialSettingsSection(initialTab, visibleSections));
  useEffect(() => {
    if (initialTab === undefined) return;
    setSelectedId(resolveInitialSettingsSection(initialTab, visibleSections));
  }, [initialTab, visibleSections]);
  const activeSection = visibleSections.find((section) => section.id === selectedId) ?? visibleSections[0];
  const activeIndex = visibleSections.findIndex((section) => section.id === activeSection.id);
  const tabId = useId();
  const panel = useRef<HTMLDivElement>(null);
  const nav = useRef<HTMLElement>(null);
  const railLens = useRef<ReturnType<typeof mountSpringLens>>(null);
  const buttons = useRef<Record<string, HTMLButtonElement | null>>({});
  useEffect(() => {
    if (!nav.current) return;
    const lens = mountSpringLens(nav.current, {
      lensSelector: ':scope > .lg-sel-lens',
      activeSelector: '[role="tab"][aria-selected="true"]',
      axis: isMobile ? 'x' : 'y',
      trackPointer: !isMobile,
      onDragSelect: (item) => {
        const nextId = (item as HTMLElement).dataset.sectionId as SettingsSectionId | undefined;
        if (nextId) {
          setSelectedId(nextId);
          item.focus();
        }
      },
    });
    railLens.current = lens;
    const syncLens = () => lens?.sync(true);
    window.addEventListener('resize', syncLens);
    return () => {
      window.removeEventListener('resize', syncLens);
      lens?.destroy();
      railLens.current = null;
    };
  }, [isMobile]);
  useEffect(() => {
    if (panel.current) panel.current.scrollTop = 0;
    if (isMobile) {
      buttons.current[activeSection.id]?.scrollIntoView?.({ inline: 'nearest', block: 'nearest' });
    }
    railLens.current?.sync(true);
  }, [activeSection.id, isMobile]);

  function renderSection(id: SettingsSectionId): ReactNode {
    switch (id) {
      case 'sync':
        return <SyncAccountSettings onSync={onSync} syncStatus={syncStatus} onCloudAuth={onCloudAuth} onServerSwitch={setServerSwitch} />;
      case 'storage':
        return <StorageBackupsSettings />;
      case 'integrations':
        return <IntegrationsSettings externalDriveWorkspace={externalDriveWorkspace} />;
      case 'appearance':
        return <AppearanceSettings />;
      case 'input':
        return <InputSettings hudOpen={stylusHudOpen} onToggleHud={onToggleStylusHud} />;
      case 'ocr':
        return <OcrSettings />;
      case 'performance':
        return <PerformanceSettings />;
      case 'desktop':
        return <DesktopBehaviorSettings />;
      case 'about':
        return <AboutSettings onAbout={onAbout} updater={updater} />;
    }
  }
  return <><Dialog title="设置" onClose={onClose} className="ink-settings-dialog" headless twoMaterial>
    <div className="settings-window">
      <aside className="settings-rail">
        <span className="lg-refract-backdrop" data-refract-bucket="sidebar" aria-hidden="true" />
        <div className="settings-rail-head">
          <div className="settings-rail-title">设置</div>
          {isMobile && <button type="button" onClick={onClose} aria-label="关闭" title="关闭" className="ink-dialog-close-btn">
            <X size={15} strokeWidth={1.75} />
          </button>}
        </div>
        <nav ref={nav} className="settings-rail-nav" role="tablist" aria-label="设置分类"
          aria-orientation={isMobile ? 'horizontal' : 'vertical'} onKeyDown={(event) => {
          const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[event.key];
          if (!step && event.key !== 'Home' && event.key !== 'End') return;
          event.preventDefault();
          const nextIndex = event.key === 'Home' ? 0 : event.key === 'End' ? visibleSections.length - 1
            : (activeIndex + (step ?? 0) + visibleSections.length) % visibleSections.length;
          const nextSection = visibleSections[nextIndex];
          if (!nextSection) return;
          setSelectedId(nextSection.id);
          buttons.current[nextSection.id]?.focus();
        }}>
          <span className="lg-sel-lens lg-sel-lens-prominent" aria-hidden="true">
            <span className="lg-refract-backdrop" data-refract-bucket="lens" />
          </span>
          {GROUP_ORDER.map((group) => {
            const groupSections = visibleSections.filter((section) => section.group === group);
            if (!groupSections.length) return null;
            return <Fragment key={group}>
              <div className="settings-rail-group-label" role="presentation" data-settings-group={group}>{GROUP_LABELS[group]}</div>
              {groupSections.map(({ id, label, icon: Icon, color }) => {
                const isSelected = activeSection.id === id;
                return <button key={id} ref={(button) => { buttons.current[id] = button; }}
                  type="button" role="tab" id={`${tabId}-tab-${id}`} data-section-id={id}
                  aria-controls={`${tabId}-panel`} aria-selected={isSelected} tabIndex={isSelected ? 0 : -1}
                  onClick={() => setSelectedId(id)} className="settings-tab-btn">
                  <span className="settings-tab-icon" style={{ '--settings-tab-color': color } as CSSProperties} aria-hidden="true"><Icon size={13} strokeWidth={1.8} /></span>
                  <span>{label}</span>
                </button>;
              })}
            </Fragment>;
          })}
        </nav>
        {!isMobile && <footer className="settings-rail-version font-mono-tabular">
          <span className="inline-flex items-center gap-1 whitespace-nowrap">素幅 <BetaBadge /></span> v{APP_VERSION} · AGPL-3.0
        </footer>}
      </aside>
      <div className="settings-content">
        <header className="settings-header">
          <div>
            <h2>{activeSection.label}</h2>
            <p className="apple-row-desc">{activeSection.sub}</p>
          </div>
          {!isMobile && <button type="button" onClick={onClose} aria-label="关闭" title="关闭" className="ink-dialog-close-btn">
            <X size={15} strokeWidth={1.75} />
          </button>}
        </header>
        <div className="ink-settings-panel" role="tabpanel" ref={panel} tabIndex={0}
          id={`${tabId}-panel`} aria-labelledby={`${tabId}-tab-${activeSection.id}`}>
          {renderSection(activeSection.id)}
        </div>
      </div>
    </div>
  </Dialog>
  {serverSwitch && <AccountServerSwitchDialog target={serverSwitch} onCloudAuth={onCloudAuth}
    onClose={() => setServerSwitch(undefined)} onBackupExport={() => {
      setServerSwitch(undefined);
      onClose();
      onBackupExport?.();
    }} />}
  </>;
}
