import { liveQuery } from 'dexie';
import { Check, Cpu, Database, Info, Link2, LogIn, LogOut, Moon, PenLine, RotateCcw, ScanText, Sun, Palette, X } from 'lucide-react';
import { useEffect, useId, useRef, useState, useSyncExternalStore, type CSSProperties, type ReactNode } from 'react';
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
import { useI18n, type LanguagePreference, type MessageKey } from '../i18n';
import { runtimeAdapter, type RuntimeInfo } from '../runtime/adapter';
import { APP_VERSION } from '../runtime/appUpdater';
import { clearHandwritingFont, restoreHandwritingFont, setHandwritingFont } from '../runtime/handwritingFont';
import type { DesktopUpdaterController } from '../runtime/useDesktopUpdater';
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
import { requestAccountLogout } from './LogoutConfirmModals';
import { requestOfflineDetachWizard } from './OfflineDetachWizardModal';
import './settingsModal.css';

const accents: { color: string; nameKey: MessageKey }[] = [
  { color: DEFAULT_ACCENT, nameKey: 'settings.appearance.accent.neutral' },
  { color: '#34C759', nameKey: 'settings.appearance.accent.green' },
  { color: '#FF9500', nameKey: 'settings.appearance.accent.orange' },
  { color: '#FF3B30', nameKey: 'settings.appearance.accent.red' },
  { color: '#32ADE6', nameKey: 'settings.appearance.accent.sky' },
  { color: '#147A80', nameKey: 'settings.appearance.accent.teal' },
];

const buttonActionKeys: { value: StylusButtonAction; labelKey: MessageKey }[] = [
  { value: 'eraser', labelKey: 'settings.input.action.eraser' },
  { value: 'pan', labelKey: 'settings.input.action.pan' },
  { value: 'lasso', labelKey: 'settings.input.action.lasso' },
  { value: 'highlighter', labelKey: 'settings.input.action.highlighter' },
  { value: 'undo', labelKey: 'settings.input.action.undo' },
  { value: 'none', labelKey: 'settings.input.action.none' },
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
  const { t } = useI18n();
  const points = Array.from({ length: 49 }, (_, index) => {
    const pressure = index / 48;
    return `${20 + pressure * 260},${94 - applyPressureCurve(pressure, gamma) * 76}`;
  });
  return <svg className="ink-pressure-graph" viewBox="0 0 300 116" role="img" aria-label={t('settings.input.pressureCurveAria')}>
    <path className="ink-pressure-grid" d="M20 18H280M20 37H280M20 56H280M20 75H280M20 94H280M20 18V94M85 18V94M150 18V94M215 18V94M280 18V94" />
    <polygon className="ink-pressure-area" points={`${points.join(' ')} 280,94`} />
    <path className="ink-pressure-baseline" d="M20 94L280 18" />
    <polyline className="ink-pressure-curve" points={points.join(' ')} />
    <text x="20" y="108">0</text><text x="280" y="108" textAnchor="end">1.0</text>
    <text x="150" y="108" textAnchor="middle">{t('settings.input.pressureAxis')}</text>
  </svg>;
}

const hardwareControls = [
  ['sideButton1', 'settings.input.sideButton1', 'settings.input.sideButton1Desc'],
  ['sideButton2', 'settings.input.sideButton2', 'settings.input.sideButton2Desc'],
  ['tailEraser', 'settings.input.tailEraser', 'settings.input.tailEraserDesc'],
] as const satisfies readonly [keyof StylusSettings, MessageKey, MessageKey][];

const penBoxStyles: { value: PenBoxStyle; labelKey: MessageKey; subKey: MessageKey }[] = [
  { value: 'wheel', labelKey: 'settings.appearance.penBoxWheel', subKey: 'settings.appearance.penBoxWheelSub' },
  { value: 'capsule', labelKey: 'settings.appearance.penBoxCapsule', subKey: 'settings.appearance.penBoxCapsuleSub' },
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
  const { t, preference, setLanguage } = useI18n();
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
    <Section title={t('settings.appearance.languageSection')}>
      <Row label={t('settings.appearance.language')}>
        <LiquidSegmented<LanguagePreference> compact ariaLabel={t('settings.appearance.language')} value={preference} onChange={setLanguage}
          options={[
            { value: 'system', label: t('settings.appearance.languageSystem') },
            { value: 'zh-CN', label: '简体中文' },
            { value: 'en-US', label: 'English' },
          ]} />
      </Row>
      <div className="apple-row settings-language-sync-note">
        <Link2 size={13} strokeWidth={1.6} aria-hidden="true" />
        <span>{t('settings.appearance.languageSyncNote')}</span>
      </div>
    </Section>
    <Section title={t('settings.appearance.displaySection')}>
      <Row label={t('settings.appearance.theme')}>
        <LiquidSegmented<typeof theme.mode> compact ariaLabel={t('settings.appearance.theme')} value={theme.mode} onChange={(mode) => setTheme({ mode })}
          options={[
            { value: 'light', label: <span className="settings-theme-option"><Sun size={13} aria-hidden="true" />{t('settings.appearance.themeLight')}</span> },
            { value: 'dark', label: <span className="settings-theme-option"><Moon size={13} aria-hidden="true" />{t('settings.appearance.themeDark')}</span> },
          ]} />
      </Row>
      <Row label={t('settings.appearance.optics')} desc={t('settings.appearance.opticsDesc')}>
        <LiquidSegmented compact ariaLabel={t('settings.appearance.optics')} value={tier} onChange={setOpticalTier}
          options={[
            { value: 'specular', label: t('settings.appearance.opticsSpecular') },
            { value: 'full', label: t('settings.appearance.opticsFull') },
            { value: 'satin', label: t('settings.appearance.opticsSatin') },
          ]} />
      </Row>
      <Row label={t('settings.appearance.uiScale')} desc={t('settings.appearance.uiScaleDesc')}>
        <LiquidSegmented compact ariaLabel={t('settings.appearance.uiScale')} value={theme.uiScale} onChange={(uiScale) => setTheme({ uiScale })}
          options={([[100, t('settings.appearance.uiScale100')], [110, t('settings.appearance.uiScale110')], [120, t('settings.appearance.uiScale120')]] as const).map(([value, label]) => ({
            value, label, dataProps: { 'data-ui-scale-option': String(value), 'aria-pressed': String(theme.uiScale === value) },
          }))} />
      </Row>
    </Section>
    <Section title={t('settings.appearance.accentSection')} aside={<div className="settings-accent-value">
      <span className="font-mono-tabular">{effectiveAccent(theme.mode, active)}</span>
      <LiquidPillButton size="sm" iconOnly aria-label={t('settings.appearance.resetAccent')} title={t('settings.appearance.resetAccent')} onClick={() => setTheme({ accentColor: DEFAULT_ACCENT })}>
        <RotateCcw size={13} />
      </LiquidPillButton>
    </div>}>
      <div className="settings-swatches">
        {accents.map(({ color, nameKey }) => {
          const name = t(nameKey);
          const selected = active === color.toUpperCase();
          return <button key={color} type="button" className="settings-swatch" aria-label={name} title={name} aria-pressed={selected}
            onClick={() => setTheme({ accentColor: color })}>
            <span className="settings-swatch-chip" style={{ backgroundColor: color }}>
              {selected && <Check size={12} aria-hidden="true" />}
            </span>
            <span>{name}</span>
          </button>;
        })}
        <label title={t('settings.appearance.customAccentTitle')} className="settings-swatch" data-selected={custom}>
          <span className="settings-swatch-chip settings-custom-accent" />
          <span>{t('settings.appearance.customAccent')}</span>
          <input type="color" aria-label={t('settings.appearance.customAccentTitle')} value={effectiveAccent(theme.mode, active).toLowerCase()}
            onChange={(event) => setTheme({ accentColor: event.currentTarget.value })} />
        </label>
      </div>
    </Section>
    <Section title={t('settings.appearance.penBoxSection')}>
      <div className="apple-row settings-choice-grid" role="radiogroup" aria-label={t('settings.appearance.penBoxAria')}>
        {penBoxStyles.map(({ value, labelKey, subKey }, index) => {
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
              <span className="apple-row-title block">{t(labelKey)}</span>
              <span className="apple-row-desc block">{t(subKey)}</span>
            </span>
          </button>;
        })}
      </div>
      {penBoxStyle === 'capsule' && <Row label={t('settings.appearance.capsuleDock')} desc={t('settings.appearance.capsuleDockDesc')}>
        <LiquidSegmented compact ariaLabel={t('settings.appearance.capsuleDock')} value={dock} onChange={setDock}
          options={[
            { value: 'bottom', label: t('settings.appearance.dockBottom') },
            { value: 'left', label: t('settings.appearance.dockLeft') },
            { value: 'right', label: t('settings.appearance.dockRight') },
          ]} />
      </Row>}
      <Row label={t('settings.appearance.handedness')} desc={t('settings.appearance.handednessDesc')}>
        <LiquidSegmented<typeof handedness> compact ariaLabel={t('settings.appearance.handedness')} value={handedness} onChange={(value) => setSettings({ handedness: value })}
          options={[{ value: 'right', label: t('settings.appearance.rightHand') }, { value: 'left', label: t('settings.appearance.leftHand') }]} />
      </Row>
    </Section>
    <SettingsPaperControls />
  </div>;
}

const paperPatternKeys: { value: PaperPattern; labelKey: MessageKey }[] = [
  { value: 'blank', labelKey: 'settings.paper.pattern.blank' },
  { value: 'ruled', labelKey: 'settings.paper.pattern.ruled' },
  { value: 'dot-ruled', labelKey: 'settings.paper.pattern.dot-ruled' },
  { value: 'dot', labelKey: 'settings.paper.pattern.dot' },
  { value: 'grid', labelKey: 'settings.paper.pattern.grid' },
  { value: 'engineering', labelKey: 'settings.paper.pattern.engineering' },
  { value: 'isometric', labelKey: 'settings.paper.pattern.isometric' },
  { value: 'cornell', labelKey: 'settings.paper.pattern.cornell' },
];

const paperTones: PaperTone[] = [
  'auto', 'cream', 'white', 'mist', 'sage', 'ice', 'blush', 'kraft', 'dark', 'chalkboard', 'blueprint',
];

const paperToneLabelKeys: Record<PaperTone, MessageKey> = {
  auto: 'settings.paper.tone.auto',
  cream: 'settings.paper.tone.cream',
  white: 'settings.paper.tone.white',
  mist: 'settings.paper.tone.mist',
  sage: 'settings.paper.tone.sage',
  ice: 'settings.paper.tone.ice',
  blush: 'settings.paper.tone.blush',
  kraft: 'settings.paper.tone.kraft',
  dark: 'settings.paper.tone.dark',
  chalkboard: 'settings.paper.tone.chalkboard',
  blueprint: 'settings.paper.tone.blueprint',
  kokuyo: 'settings.paper.tone.cream',
  sepia: 'settings.paper.tone.kraft',
  'soft-gray': 'settings.paper.tone.mist',
};

function SettingsPaperControls() {
  const { t } = useI18n();
  const paper = useInkStore((state) => resolveBoardPaper(state));
  const darkTheme = useInkStore((state) => state.themeSettings.mode === 'dark');
  const change = useInkStore((state) => state.setBoardPaper);
  const background = resolvePaperBackground(paper, darkTheme);
  const line = resolvePaperLineColor(paper, darkTheme);
  const paperPatterns = paperPatternKeys.map(({ value, labelKey }) => ({ value, label: t(labelKey) }));

  return <Section title={t('settings.paper.section')}>
    <Row label={t('settings.paper.pattern')}>
      <Select label={t('settings.paper.pattern')} value={paper.pattern} options={paperPatterns} change={(pattern) => change({ pattern })} />
    </Row>
    <div className="apple-row settings-paper-tones">
      <div className="settings-slider-label">
        <span className="apple-row-title">{t('settings.paper.tone')}</span>
        <span className="apple-row-desc">{t(paperToneLabelKeys[paper.tone])}</span>
      </div>
      <div className="settings-swatches settings-paper-swatches">
        {paperTones.map((tone) => {
          const { dark } = PAPER_TONE_PRESETS[tone];
          const label = t(paperToneLabelKeys[tone]);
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
    <Row label={t('settings.paper.customColors')}>
      <label className="settings-paper-color">{t('settings.paper.bgColor')}<input type="color" aria-label={t('settings.paper.bgColorAria')} value={background} onChange={(event) => change({ customBgColor: event.currentTarget.value })} /></label>
      <label className="settings-paper-color">{t('settings.paper.lineColor')}<input type="color" aria-label={t('settings.paper.lineColorAria')} value={line} onChange={(event) => change({ customLineColor: event.currentTarget.value })} /></label>
      {(paper.customBgColor || paper.customLineColor) && <LiquidPillButton size="sm" iconOnly title={t('settings.paper.resetColors')} aria-label={t('settings.paper.resetColors')}
        onClick={() => change({ customBgColor: undefined, customLineColor: undefined })}><RotateCcw size={13} /></LiquidPillButton>}
    </Row>
    <Row label={t('settings.paper.spacingPresets')}>
      <LiquidSegmented compact ariaLabel={t('settings.paper.spacingPresets')} value={paper.spacing} onChange={(spacing) => change({ spacing })}
        options={[
          { value: 20, label: t('settings.paper.spacingTight') },
          { value: 28, label: t('settings.paper.spacingMedium') },
          { value: 36, label: t('settings.paper.spacingWide') },
        ]} />
    </Row>
    <Slider label={t('settings.paper.spacing')} ariaLabel={t('settings.paper.spacingAria')} min={12} max={48} value={paper.spacing} formatted={`${paper.spacing}px`}
      change={(spacing) => change({ spacing })} />
    <Slider label={t('settings.paper.opacity')} ariaLabel={t('settings.paper.opacityAria')} min={0.15} max={1} step={0.05} value={paper.opacity}
      formatted={`${Math.round(paper.opacity * 100)}%`} change={(opacity) => change({ opacity })} />
  </Section>;
}

function InputSettings({ hudOpen, onToggleHud }: { hudOpen?: boolean; onToggleHud?: () => void }) {
  const { t } = useI18n();
  const stylus = useInkStore((state) => state.stylusSettings);
  const setStylus = useInkStore((state) => state.setStylusSettings);
  const magneticSnapEnabled = useInkStore((state) => state.magneticSnapEnabled);
  const setMagneticSnapEnabled = useInkStore((state) => state.setMagneticSnapEnabled);
  const settings = useInkStore((state) => state.workspaceSettings);
  const setSettings = useInkStore((state) => state.setWorkspaceSettings);
  const wheelZoomSensitivity = settings.wheelZoomSensitivity ?? 'normal';
  const buttonActions = buttonActionKeys.map(({ value, labelKey }) => ({ value, label: t(labelKey) }));
  return <div className="settings-groups">
    <Section title={t('settings.input.wheelSection')}>
      <Row label={t('settings.input.wheelZoom')} desc={t('settings.input.wheelZoomDesc')}>
        <LiquidSegmented<typeof wheelZoomSensitivity> compact ariaLabel={t('settings.input.wheelZoom')} value={wheelZoomSensitivity} onChange={(value) => setSettings({ wheelZoomSensitivity: value })}
          options={[
            { value: 'fine', label: t('settings.input.wheelFine') },
            { value: 'normal', label: t('settings.input.wheelNormal') },
            { value: 'fast', label: t('settings.input.wheelFast') },
          ]} />
      </Row>
      <Toggle label={t('settings.input.copyPaperBg')}
        desc={t('settings.input.copyPaperBgDesc')}
        checked={settings.copyWithPaperBackground !== false} change={(copyWithPaperBackground) => setSettings({ copyWithPaperBackground })} />
    </Section>
    <Section title={t('settings.input.shortcutsSection')}>
      <Toggle label={t('settings.input.singleKeyShortcuts')}
        desc={t('settings.input.singleKeyShortcutsDesc')}
        checked={allowsSingleKeyShortcuts(settings)} change={(singleKeyShortcutsEnabled) => setSettings({ singleKeyShortcutsEnabled })} />
    </Section>
    <Section title={t('settings.input.pressureSection')}>
      <Row label={t('settings.input.pressurePreset')} desc={t('settings.input.pressurePresetDesc')}>
        <LiquidSegmented compact ariaLabel={t('settings.input.pressurePreset')} value={stylus.pressureGamma} onChange={(pressureGamma) => setStylus({ pressureGamma })}
          options={[
            { value: 0.7, label: '0.7', title: t('settings.input.pressureSoft') },
            { value: 1, label: '1.0', title: t('settings.input.pressureLinear') },
            { value: 1.5, label: '1.5', title: t('settings.input.pressureFirm') },
          ]} />
      </Row>
      <div className="apple-row settings-pressure-row"><PressureCurve gamma={stylus.pressureGamma} /></div>
      <Slider label={t('settings.input.pressureGamma')} min={0.4} max={2.2} step={0.05} value={stylus.pressureGamma}
        formatted={stylus.pressureGamma.toFixed(2)} change={(pressureGamma) => setStylus({ pressureGamma })} />
    </Section>
    <Section title={t('settings.input.inkSection')}>
      <Slider label={t('settings.input.smoothing')} min={0} max={100} value={Math.round(stylus.smoothing * 100)}
        formatted={`${Math.round(stylus.smoothing * 100)}%`} change={(smoothing) => setStylus({ smoothing: smoothing / 100 })} />
      <Toggle label={t('settings.input.palmRejection')} desc={t('settings.input.palmRejectionDesc')} checked={stylus.palmRejection} change={(palmRejection) => setStylus({ palmRejection })} />
      <Toggle label={t('settings.input.mouseAndTouch')} checked={stylus.allowMouseAndTouchDraw} change={(allowMouseAndTouchDraw) => setStylus({ allowMouseAndTouchDraw })} />
      <Toggle label={t('settings.input.previewLegacyWithV2')} desc={t('settings.input.previewLegacyWithV2Desc')}
        checked={stylus.previewLegacyWithV2 ?? false} change={(previewLegacyWithV2) => setStylus({ previewLegacyWithV2 })} />
      <Toggle label={t('settings.input.holdToSnap')} desc={t('settings.input.holdToSnapDesc')} checked={stylus.holdToSnapEnabled}
        change={(holdToSnapEnabled) => setStylus({ holdToSnapEnabled })} />
      <Slider label={t('settings.input.snapDelay')} min={200} max={1200} step={25} value={stylus.holdToSnapDelayMs}
        formatted={`${stylus.holdToSnapDelayMs} ms`} disabled={!stylus.holdToSnapEnabled} change={(holdToSnapDelayMs) => setStylus({ holdToSnapDelayMs })} />
      <Toggle label={t('settings.input.magneticSnap')} desc={t('settings.input.magneticSnapDesc')}
        checked={magneticSnapEnabled} change={setMagneticSnapEnabled} />
    </Section>
    <Section title={t('settings.input.buttonsSection')}>
      {hardwareControls.map(([key, labelKey, descKey]) => {
        const label = t(labelKey);
        return <Row key={key} label={label} desc={t(descKey)}>
          <Select label={label} value={stylus[key]} options={buttonActions} change={(value) => setStylus({ [key]: value })} />
        </Row>;
      })}
    </Section>
    {onToggleHud && <Section title={t('settings.input.debugSection')} desc={t('settings.input.debugDesc')}>
      <Toggle label={t('settings.input.stylusHud')} desc={t('settings.input.stylusHudDesc')} checked={Boolean(hudOpen)} change={() => onToggleHud()} />
    </Section>}
  </div>;
}

export function formatCacheBytes(bytes: number): string {
  if (bytes < 1024 * 1024) return `${Math.max(0, Math.round(bytes / 1024)).toLocaleString()} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function PerformanceSettings() {
  const { t } = useI18n();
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
    }).subscribe({ next: setThumb, error: () => setFeedback(t('settings.perf.readThumbFailed')) });
    const ftsSubscription = liveQuery(async () => {
      const [entries, sample] = await Promise.all([inkDb.ftsEntries.count(), inkDb.ftsEntries.limit(32).toArray()]);
      const sampleBytes = sample.reduce((sum, item) => sum + JSON.stringify(item).length * 2, 0);
      return { entries, bytes: sample.length ? entries * sampleBytes / sample.length : 0 };
    }).subscribe({ next: setFts, error: () => setFeedback(t('settings.perf.readFtsFailed')) });
    return () => { clearInterval(timer); thumbnails.unsubscribe(); ftsSubscription.unsubscribe(); };
  }, [t]);

  const summary = ({ entries, bytes }: { entries: number; bytes: number }) =>
    t('settings.perf.summary', { entries: entries.toLocaleString(), size: formatCacheBytes(bytes) });
  const card = (title: string, stats: { entries: number; bytes: number }, clear: () => void) => <Row label={title} desc={summary(stats)}>
    <LiquidPillButton size="sm" variant="danger" onClick={clear}>{t('settings.perf.clearCache')}</LiquidPillButton>
  </Row>;
  return <div className="settings-groups">
    <Section title={t('settings.perf.cacheSection')}>
      {card(t('settings.perf.tileCache'), tile, () => { clearTileCaches(); setTile(getTileCacheStats()); setFeedback(t('settings.perf.clearedTile')); })}
      {card(t('settings.perf.thumbCache'), thumb, () => {
        void inkDb.thumbnails.clear().then(() => setFeedback(t('settings.perf.clearedThumb')), () => setFeedback(t('settings.perf.failedThumb')));
      })}
      {card(t('settings.perf.ftsCache'), fts, () => {
        void clearPdfTextFtsCache().then(() => setFeedback(t('settings.perf.clearedFts')), () => setFeedback(t('settings.perf.failedFts')));
      })}
      {feedback && <Feedback>{feedback}</Feedback>}
    </Section>
    <Section title={t('settings.perf.renderSection')} desc={t('settings.perf.renderDesc')}>
      <Slider label={t('settings.perf.thumbConcurrency')} min={1} max={6} value={concurrency} formatted={t('settings.perf.threads', { count: concurrency })}
        change={(thumbnailConcurrency) => setSettings({ thumbnailConcurrency })} />
    </Section>
  </div>;
}
function SnapshotSettings({ config }: { config: SyncConfig }) {
  const { t, locale } = useI18n();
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
    void work(id).catch((error: unknown) => setFeedback(error instanceof Error ? error.message : t('settings.snapshots.failed')))
      .finally(() => setBusy(false));
  }

  async function load(id: string) {
    setResult({ id, snapshots: await listWorkspaceSnapshots(config, id) });
  }

  async function flush() {
    await Promise.all([flushLibrary(), useInkStore.getState().flushPersistence()]);
  }

  return <Section title={t('settings.snapshots.section')} desc={t('settings.snapshots.desc')}>
    <Row label={t('settings.snapshots.document')}>
      <LiquidSelect size="md" align="end" className="settings-document-select" ariaLabel={t('settings.snapshots.document')}
        value={id ?? ''} disabled={busy || !id} placeholder={t('settings.snapshots.noDocuments')} onChange={setSelected}
        options={available.map((document) => ({ value: document.id, label: document.title }))} />
    </Row>
    <div className="apple-row settings-actions">
      <LiquidPillButton size="sm" disabled={!id || busy} onClick={() => act(load)}>{t('settings.snapshots.load')}</LiquidPillButton>
      <LiquidPillButton size="sm" variant="prominent" disabled={!id || busy} onClick={() => act(async (id) => {
        await flush();
        await saveWorkspaceSnapshot(config, id);
        await load(id);
        setFeedback(t('settings.snapshots.saved'));
      })}>{t('settings.snapshots.save')}</LiquidPillButton>
    </div>
    {result && result.id === id && (result.snapshots.length ? <ul className="settings-snapshots">
      {result.snapshots.map((snapshot) => <li key={snapshot.id} className="apple-row">
        <time className="font-mono-tabular text-[11.5px]" dateTime={new Date(snapshot.createdAt).toISOString()}>{new Date(snapshot.createdAt).toLocaleString(locale)}</time>
        <LiquidPillButton size="sm" disabled={busy} onClick={() => act(async (id) => {
          await flush();
          await saveWorkspaceSnapshot(config, id);
          await restoreWorkspaceSnapshot(config, id, snapshot);
          await Promise.all([refreshLibrary(), useInkStore.getState().refreshContent()]);
          await load(id);
          setFeedback(t('settings.snapshots.restored'));
        })}>{t('settings.snapshots.restore')}</LiquidPillButton>
      </li>)}
    </ul> : <Feedback>{t('settings.snapshots.empty')}</Feedback>)}
    {busy && <Feedback>{t('settings.snapshots.loading')}</Feedback>}
    {feedback && <Feedback>{feedback}</Feedback>}
  </Section>;
}

type SyncMode = NonNullable<WorkspaceSettings['syncMode']>;
type ServerSwitch = { session: WorkspaceSettings; mode: Exclude<SyncMode, 'local'>; serverUrl: string };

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
  const { t } = useI18n();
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
      setError(reason instanceof Error ? reason.message : t('settings.sync.switch.invalidUrl'));
      return;
    }

    setWorking(true);
    setError('');
    try {
      await flushLibrary();
      await useInkStore.getState().flushPersistence();
      if (!isOriginalSession()) throw new Error(t('settings.sync.switch.sessionChanged'));
      const stoppingSync = abortAccountWorkspaceSync();
      invalidateAccountWork();
      await stoppingSync;
      if (!isOriginalSession()) throw new Error(t('settings.sync.switch.sessionChanged'));
      await signOutAccount('keep-locked');
      clearActiveSuiteProfile();
      useInkStore.getState().setWorkspaceSettings({
        authToken: '', accountId: undefined, accountProfile: undefined, syncEnabled: false, syncMode: mode, serverUrl: nextUrl,
      });
      onClose();
      onCloudAuth?.(nextUrl);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : t('settings.sync.switch.failed'));
      setWorking(false);
    }
  }

  return <Dialog title={t('settings.sync.switch.title')} className="ink-compact-dialog ink-server-switch-dialog" headless onClose={() => { if (!working) onClose(); }}>
    <div className="server-switch-title" aria-hidden="true">{t('settings.sync.switch.title')}</div>
    <p>{t('settings.sync.switch.desc')}</p>
    {mode === 'cloud' || target.serverUrl ? <p className="server-switch-destination">
      {mode === 'cloud' ? t('settings.sync.switch.cloudLabel') : t('settings.sync.switch.selfHostedLabel')} <span className="font-mono-tabular">{serverUrl || t('settings.sync.missingCloudUrl')}</span>
    </p> : <label className="server-switch-field">
      <span>{t('settings.sync.switch.targetUrlLabel')}</span>
      <input className="ink-glass-input font-mono-tabular" type="url" inputMode="url" autoComplete="off"
        placeholder="https://sync.example.com" value={serverUrl} disabled={working}
        onChange={(event) => { setCustomUrl(event.currentTarget.value); setError(''); }} />
    </label>}
    {pending === undefined && <p role="status">{t('settings.sync.switch.checkingPending')}</p>}
    {typeof pending === 'number' && pending > 0 && <p className="server-switch-warning" role="status">
      {t('settings.sync.switch.pendingPrefix')} <strong>{pending}</strong> {t('settings.sync.switch.pendingSuffix')}
    </p>}
    {pending === 'unavailable' && <p className="server-switch-warning" role="status">{t('settings.sync.switch.pendingUnavailable')}</p>}
    {error && <p className="server-switch-error" role="alert">{error}</p>}
    <div className="server-switch-actions">
      <LiquidPillButton size="lg" variant="prominent" disabled={working} onClick={onBackupExport}>{t('settings.sync.switch.goBackup')}</LiquidPillButton>
      <LiquidPillButton disabled={working || pending === undefined || !serverUrl.trim()} onClick={() => void confirmSwitch()}>
        {working ? t('settings.sync.switch.switching') : t('settings.sync.switch.confirm')}
      </LiquidPillButton>
      <LiquidPillButton variant="ghost" disabled={working} onClick={onClose}>{t('app.cancel')}</LiquidPillButton>
    </div>
  </Dialog>;
}

function SyncSettings({ onSync, syncStatus, onCloudAuth, externalDriveWorkspace, onServerSwitch }: Pick<
  SettingsModalProps, 'onSync' | 'syncStatus' | 'onCloudAuth' | 'externalDriveWorkspace'> & { onServerSwitch(target: ServerSwitch): void }) {
  const { t } = useI18n();
  const display = useSyncDisplay();
  syncStatus ??= display.status;
  const settings = useInkStore((state) => state.workspaceSettings);
  const change = useInkStore((state) => state.setWorkspaceSettings);
  const [draft, setDraft] = useState<{ serverUrl: string; authToken: string }>();
  const [connectionError, setConnectionError] = useState('');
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
      setConnectionError(reason instanceof Error ? reason.message : t('settings.sync.invalidUrl'));
      return false;
    }
    if (requestServerSwitch(mode, nextUrl)) return false;
    if (settings.authToken && settings.authToken.trim() === connection.authToken.trim()) {
      setDraft(undefined);
      return true;
    }
    if (settings.authToken && (settings.accountId || !connection.authToken.trim())) {
      requestAccountLogout();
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
  const persistPreference = (patch: { inkos_default_sync_mode?: 'cloud' | 'local'; inkos_startup_behavior?: 'restore_last' | 'always_bookshelf' }) => {
    change({ ...(patch.inkos_default_sync_mode && { defaultSyncMode: patch.inkos_default_sync_mode }),
      ...(patch.inkos_startup_behavior && { startupBehavior: patch.inkos_startup_behavior }) });
    if (settings.syncEnabled && serverUrl && settings.authToken && navigator.onLine !== false) {
      void createSyncClient({ serverUrl, authToken: settings.authToken, accountId: settings.accountId })
        .patchPreferences(patch).catch((reason: unknown) => setConnectionError(reason instanceof Error ? reason.message : t('settings.sync.prefSyncUnavailable')));
    }
  };
  function chooseMode(next: SyncMode) {
    if (next === 'local' && (settings.syncEnabled || Boolean(settings.authToken))) {
      requestOfflineDetachWizard();
      return;
    }
    if (next === mode) return;
    setConnectionError('');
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
        setConnectionError(t('settings.sync.missingCloudUrl'));
        return;
      }
      if (!requestServerSwitch(mode, officialUrl)) onCloudAuth?.(officialUrl);
      return;
    }
    if (!connection.serverUrl.trim()) {
      setConnectionError(t('settings.sync.enterUrl'));
      return;
    }
    if (saveConnection()) onCloudAuth?.();
  }
  return <div className="settings-groups">
    <Section title={t('settings.sync.section')} desc={t('settings.sync.desc')}>
      <div className="settings-sync-modes" role="radiogroup" aria-label={t('settings.sync.section')}>
        {([
          ['local', t('settings.sync.modeLocal'), t('settings.sync.modeLocalDesc')],
          ['cloud', t('settings.sync.modeCloud'), t('settings.sync.modeCloudDesc')],
          ['self-hosted', t('settings.sync.modeSelfHosted'), t('settings.sync.modeSelfHostedDesc')],
        ] as const).map(([value, label, description]) => <button key={value} type="button" role="radio" aria-checked={mode === value}
          className="settings-sync-mode" onClick={() => chooseMode(value)}>
          <span className="settings-sync-mode-radio" aria-hidden="true" /><span><strong>{label}</strong><small>{description}</small></span>
        </button>)}
      </div>
      {mode === 'local' && <p className="apple-row apple-row-desc" role="status">{t('settings.sync.localStatus')}</p>}
      {(settings.syncEnabled || Boolean(settings.authToken)) && <div className="apple-row settings-actions">
        <LiquidPillButton size="sm" onClick={requestOfflineDetachWizard}>{t('settings.sync.disconnect')}</LiquidPillButton>
      </div>}
    </Section>
    {mode !== 'local' && <Section title={mode === 'cloud' ? t('settings.sync.cloudTitle') : t('settings.sync.selfHostedTitle')} aside={<span className="apple-row-desc" role="status">{syncStatus || t('settings.sync.notConnected')}</span>}>
      {mode === 'cloud' ? <div className="apple-row settings-field-row">
        <span className="apple-row-title">{t('settings.sync.cloudUrl')}</span>
        <span className="font-mono-tabular break-all">{officialUrl || t('settings.sync.missingCloudUrl')}</span>
      </div> : (!serverUrlLocked || !connection.serverUrl) && <label className="apple-row settings-field-row">
        <span className="apple-row-title">{t('settings.sync.serverUrl')}</span>
        <input className="ink-glass-input font-mono-tabular" type="url" inputMode="url" autoComplete="off" placeholder="https://sync.example.com" value={connection.serverUrl}
          onChange={(event) => editConnection({ serverUrl: event.currentTarget.value })} />
      </label>}
      {mode === 'cloud' && <p className="apple-row apple-row-desc">{t('settings.sync.cloudHint')}</p>}
      {mode === 'self-hosted' && settings.accountId && settings.authToken && <p className="apple-row apple-row-desc" role="status">{t('settings.sync.selfHostedSignedIn')}</p>}
      {mode === 'self-hosted' && !settings.accountId && <label className="apple-row settings-field-row">
        <span className="apple-row-title">{t('settings.sync.patLabel')}</span>
        <input className="ink-glass-input" type="password" autoComplete="off" value={connection.authToken}
          onChange={(event) => editConnection({ authToken: event.currentTarget.value })} />
      </label>}
      <div className="apple-row settings-actions">
        {dirty && <LiquidPillButton size="sm" onClick={saveConnection}>{t('settings.sync.saveConnection')}</LiquidPillButton>}
        {onCloudAuth && <LiquidPillButton size="sm" variant="prominent" onClick={connect}><LogIn size={14} />{mode === 'self-hosted' ? t('settings.sync.signInServer') : t('settings.sync.signInCloud')}</LiquidPillButton>}
        {mode === 'self-hosted' && <LiquidPillButton size="sm" disabled={!connection.serverUrl.trim()} onClick={() => { if (saveConnection()) change({ syncEnabled: true, syncMode: mode }); }}>{t('settings.sync.enableServerSync')}</LiquidPillButton>}
        {mode === 'cloud' && settings.authToken && <LiquidPillButton size="sm" onClick={() => change({ syncEnabled: true, syncMode: mode })}>{t('settings.sync.enableCloudSync')}</LiquidPillButton>}
        {settings.authToken && <LiquidPillButton size="sm" onClick={requestAccountLogout}><LogOut size={14} />{t('suite.signOut')}</LiquidPillButton>}
      </div>
      {connectionError && <p className="settings-feedback text-red-600 dark:text-red-400" role="alert">{connectionError}</p>}
    </Section>}
    <Section title={t('settings.sync.storagePrefs')}>
      <Row label={t('settings.sync.defaultSyncMode')} desc={mode === 'local' ? t('settings.sync.defaultSyncModeDeferred') : undefined}
        className={mode === 'local' ? 'settings-row-deferred' : undefined}>
        <LiquidSegmented<'cloud' | 'local'> compact className="settings-cloud-choice" ariaLabel={t('settings.sync.defaultSyncMode')} value={settings.defaultSyncMode ?? 'local'}
          onChange={(inkos_default_sync_mode) => persistPreference({ inkos_default_sync_mode })}
          options={[
            { value: 'cloud', label: t('settings.sync.defaultSyncCloud') },
            { value: 'local', label: t('settings.sync.defaultSyncLocal') },
          ]} />
      </Row>
      <Row label={t('settings.sync.startupBehavior')}>
        <LiquidSegmented<'restore_last' | 'always_bookshelf'> compact className="settings-cloud-choice" ariaLabel={t('settings.sync.startupBehavior')} value={settings.startupBehavior ?? 'restore_last'}
          onChange={(inkos_startup_behavior) => persistPreference({ inkos_startup_behavior })}
          options={[
            { value: 'restore_last', label: t('settings.sync.startupRestore') },
            { value: 'always_bookshelf', label: t('settings.sync.startupBookshelf') },
          ]} />
      </Row>
    </Section>
    <CloudStorageManager />
    {mode !== 'local' && settings.syncEnabled && Boolean(settings.serverUrl.trim()) && Boolean(settings.authToken.trim()) &&
      <McpTokensSection serverUrl={settings.serverUrl} authToken={settings.authToken} accountId={settings.accountId} />}
    <ExternalDriveSettingsSection {...externalDriveWorkspace} />
    {mode !== 'local' && settings.syncEnabled && <Section title={t('settings.sync.statusSection')} aside={<span className={`flex items-center gap-1.5 text-[11px] ${failed ? 'text-amber-600 dark:text-amber-400' : 'text-[var(--ink-text-muted)]'}`} role="status">
      <span className={`h-1.5 w-1.5 rounded-full ${failed ? 'bg-amber-500' : syncStatus?.startsWith('上次同步') ? 'bg-emerald-500' : 'bg-[var(--ink-text-muted)]'}`} />{syncStatus || t('suite.notSynced')}</span>}>
      <Slider label={t('settings.sync.snapshotInterval')} min={0} max={120} step={5} value={settings.snapshotInterval}
        formatted={settings.snapshotInterval ? t('settings.sync.minutes', { count: settings.snapshotInterval }) : t('settings.sync.off')} change={(snapshotInterval) => change({ snapshotInterval })} />
      <div className="apple-row settings-actions">
        <LifeosAccountLink className="settings-lifeos-account-link" />
        <LiquidPillButton size="sm" disabled={!serverUrl || !onSync} onClick={onSync}>{t('suite.syncNow')}</LiquidPillButton>
        <span className="apple-row-desc">{t('settings.sync.autoSyncHint')}</span>
      </div>
    </Section>}
    <Section title={t('settings.sync.desktopTraySection')}>
      <Toggle label={<>
        <span>{t('settings.sync.minimizeToTray')}</span>
        {runtimeAdapter.platform !== 'tauri' && <span aria-hidden="true"
          className="ml-1.5 inline-block rounded-[7px] border border-[var(--ink-border)] bg-[var(--ink-subtle)] px-1.5 text-[10px] text-[var(--ink-text-muted)]">{t('settings.sync.desktopOnly')}</span>}
      </>} desc={t('settings.sync.minimizeToTrayDesc')}
        checked={settings.minimizeToTray !== false} change={(minimizeToTray) => {
          change({ minimizeToTray });
          void runtimeAdapter.setMinimizeToTray(minimizeToTray).catch(() => undefined);
        }} />
    </Section>
    {settings.syncEnabled && serverUrl && <SnapshotSettings config={{ serverUrl, authToken: settings.authToken || undefined, accountId: settings.accountId }} />}
  </div>;
}

function OcrSettings() {
  const { t } = useI18n();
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
    <Section title={t('settings.ocr.section')} desc={t('settings.ocr.desc')}>
      <Row label={t('settings.ocr.engine')}>
        <Select label={t('settings.ocr.engine')} value={settings.ocrProvider} change={(ocrProvider) => change({ ocrProvider })}
          options={[
            { value: 'disabled', label: t('settings.ocr.disabled') },
            { value: 'rapidocr', label: 'RapidOCR' },
            { value: 'pix2text', label: t('settings.ocr.pix2text') },
          ]} />
      </Row>
      <label className="apple-row settings-field-row">
        <span className="apple-row-title">{t('settings.ocr.backendUrl')}</span>
        <input className="ink-glass-input font-mono-tabular" type="url" inputMode="url" placeholder="http://localhost:8000/api/ocr"
          disabled={settings.ocrProvider === 'disabled'} value={settings.ocrBackendUrl ?? ''}
          onChange={(event) => change({ ocrBackendUrl: event.currentTarget.value })} />
      </label>
    </Section>
    <Section title={t('settings.ocr.mathSection')}>
      <Row label={t('settings.ocr.mathMode')} desc={t('settings.ocr.mathModeDesc')}>
        <LiquidSegmented<MathAutoMode> compact ariaLabel={t('settings.ocr.mathMode')} value={resolveMathAutoMode(settings)} options={[
          { value: 'silent-suggest', label: t('settings.ocr.mathSilent') },
          { value: 'off', label: t('settings.ocr.mathOff') },
          { value: 'always', label: t('settings.ocr.mathAlways') },
        ]} onChange={(mathAutoMode) => change({ mathAutoMode, mathAutoEval: mathAutoMode !== 'off' })} />
      </Row>
      <Row label={t('settings.ocr.resultFormat')} desc={t('settings.ocr.resultFormatDesc')}>
        <LiquidSegmented<MathResultFormat> compact ariaLabel={t('settings.ocr.resultFormat')} value={settings.mathResultFormat ?? 'exact'} options={[
          { value: 'exact', label: t('settings.ocr.formatExact') },
          { value: 'decimal', label: t('settings.ocr.formatDecimal') },
        ]} onChange={(mathResultFormat) => change({ mathResultFormat })} />
      </Row>
    </Section>
    <Section title={t('settings.ocr.glyphSection')} desc={t('settings.ocr.glyphDesc')}>
      <PersonalGlyphSettings autoLearn={settings.autoLearnHandwriting ?? true}
        onAutoLearnChange={(autoLearnHandwriting) => change({ autoLearnHandwriting })} />
    </Section>
    <Section title={t('settings.ocr.fontSection')} desc={t('settings.ocr.fontDesc')}>
      <div className="apple-row settings-actions">
        <LiquidPillButton size="sm" disabled={loading} onClick={() => fontInput.current?.click()}>
          {loading ? t('settings.ocr.fontLoading') : t('settings.ocr.fontChoose')}
        </LiquidPillButton>
        <input ref={fontInput} type="file" accept=".ttf,font/ttf" disabled={loading} hidden onChange={(event) => {
          const file = event.currentTarget.files?.[0];
          event.currentTarget.value = '';
          if (!file) return;
          setLoading(true);
          setFontStatus(t('settings.ocr.fontLoadingStatus'));
          void setHandwritingFont(file).then(
            (name) => { setFontName(name); setFontStatus(t('settings.ocr.fontLoaded', { name })); },
            (error: unknown) => setFontStatus(error instanceof Error ? error.message : t('settings.ocr.fontFailed')),
          ).finally(() => setLoading(false));
        }} />
        {fontName && <>
          <span className="text-[12px] text-[var(--ink-text-secondary)]">{fontName}</span>
          <LiquidPillButton size="sm" variant="danger" disabled={loading} onClick={() => {
            void clearHandwritingFont().then(() => { setFontName(''); setFontStatus(t('settings.ocr.fontRemoved')); }, () => setFontStatus(t('settings.ocr.fontRemoveFailed')));
          }}>{t('settings.ocr.fontRemove')}</LiquidPillButton>
        </>}
      </div>
      <div className="apple-row"><p className="ink-settings-font-preview font-handwriting">{t('settings.ocr.fontPreview')}</p></div>
      {fontStatus && <Feedback>{fontStatus}</Feedback>}
    </Section>
  </div>;
}
function AboutSettings({ onAbout, updater }: Pick<SettingsModalProps, 'onAbout' | 'updater'>) {
  const { t } = useI18n();
  const [runtime, setRuntime] = useState<RuntimeInfo>();
  useEffect(() => {
    let active = true;
    void runtimeAdapter.getRuntimeInfo().then((info) => { if (active) setRuntime(info); }).catch(() => undefined);
    return () => { active = false; };
  }, []);
  const shortcuts: readonly [readonly string[], string][] = [
    [['Ctrl', 'K'], t('settings.about.shortcut.search')],
    [['Ctrl', 'F'], t('settings.about.shortcut.find')],
    [['Ctrl', 'Shift', '\\'], t('settings.about.shortcut.zen')],
    [['Esc'], t('settings.about.shortcut.esc')],
    [['Space', t('settings.about.keyDrag')], t('settings.about.shortcut.pan')],
    [['Ctrl', t('settings.about.keyWheel')], t('settings.about.shortcut.zoom')],
    [['Ctrl', 'Z'], t('settings.about.shortcut.undo')],
    [['Ctrl', 'Shift', 'Z'], t('settings.about.shortcut.redo')],
    [['Ctrl', 'C'], t('settings.about.shortcut.copy')],
    [['Ctrl', 'V'], t('settings.about.shortcut.paste')],
    [['Ctrl', 'D'], t('settings.about.shortcut.duplicate')],
    [['Delete'], t('settings.about.shortcut.delete')],
    [['T'], t('settings.about.shortcut.note')],
    [['='], t('settings.about.shortcut.math')],
  ];
  return <div className="settings-groups">
    <Section title={t('settings.about.appSection')}>
      <div className="apple-row settings-identity">
        <span className="flex h-9 w-9 items-center justify-center rounded-[9px] bg-[var(--accent)] text-white"><PenLine className="h-4 w-4" /></span>
        <div>
          <div className="font-display inline-flex flex-wrap items-center gap-1.5 text-[15px] font-semibold">
            <span>{t('app.fullName')}</span>
            <BetaBadge />
            <span className="font-mono-tabular text-[11px] font-normal text-[var(--ink-text-muted)]">v{runtime?.version ?? APP_VERSION}</span>
          </div>
          <div className="text-[11.5px] text-[var(--ink-text-muted)]">{t('settings.about.edition')}</div>
        </div>
      </div>
      <dl className="apple-row settings-metadata">
        {[[t('settings.about.runtime'), runtimeAdapter.platform === 'web' ? 'Web' : `Tauri · ${runtime?.platform ?? 'Native'}`],
          [t('settings.about.pdfEngine'), runtimeAdapter.pdfEngine === 'pdfium' ? 'PDFium' : 'PDF.js'],
          [t('settings.about.storageEngine'), runtimeAdapter.storageEngine === 'sqlite' ? 'SQLite' : 'IndexedDB']].map(([label, value]) =>
          <div key={label}>
            <dt className="text-[10.5px] text-[var(--ink-text-muted)]">{label}</dt>
            <dd className="font-mono-tabular m-0 mt-0.5 text-[12px]">{value}</dd>
          </div>)}
      </dl>
      <p className="apple-row settings-license">
        {t('settings.about.licenseBody')}
      </p>
    </Section>
    <DesktopUpdaterSection updater={updater} />
    <Section title={t('settings.about.ossSection')} desc={t('settings.about.ossDesc')} aside={onAbout && <LiquidPillButton size="sm" onClick={onAbout}>{t('settings.about.fullList')}</LiquidPillButton>}>
      {libraries.map(([name, author, license]) => <Row key={name} label={name} desc={author}>
        <span className="font-mono-tabular apple-row-desc">{license}</span>
      </Row>)}
    </Section>
    <Section title={t('settings.about.shortcutsSection')}>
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
  initialTab?: number | 'appearance' | 'input' | 'performance' | 'cloud' | 'sync' | 'ocr' | 'about';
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

const tabDefs: { id: string; labelKey: MessageKey; subKey: MessageKey; icon: typeof Palette; color: string }[] = [
  { id: 'appearance', labelKey: 'settings.tabs.appearance', subKey: 'settings.tabs.appearanceSub', icon: Palette, color: '#0A0A0A' },
  { id: 'input', labelKey: 'settings.tabs.input', subKey: 'settings.tabs.inputSub', icon: PenLine, color: '#5856D6' },
  { id: 'performance', labelKey: 'settings.tabs.performance', subKey: 'settings.tabs.performanceSub', icon: Cpu, color: '#34C759' },
  { id: 'sync', labelKey: 'settings.tabs.sync', subKey: 'settings.tabs.syncSub', icon: Database, color: '#0A0A0A' },
  { id: 'ocr', labelKey: 'settings.tabs.ocr', subKey: 'settings.tabs.ocrSub', icon: ScanText, color: '#FF9500' },
  { id: 'about', labelKey: 'settings.tabs.about', subKey: 'settings.tabs.aboutSub', icon: Info, color: '#8E8E93' },
];

const MOBILE_SETTINGS_QUERY = '(width < 40rem)';

function readIsMobileSettings(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  return window.matchMedia(MOBILE_SETTINGS_QUERY).matches;
}

export function SettingsModal({ onClose, onCloudAuth, onBackupExport, onSync, syncStatus, onAbout, stylusHudOpen, onToggleStylusHud, updater,
  initialTab, externalDriveWorkspace }: SettingsModalProps) {
  const { t } = useI18n();
  const tabs = tabDefs.map((tab) => ({ ...tab, label: t(tab.labelKey), sub: t(tab.subKey) }));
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
  const [selected, setSelected] = useState(() => typeof initialTab === 'number' ? Math.max(0, Math.min(tabDefs.length - 1, initialTab))
    : initialTab ? ({ appearance: 0, input: 1, performance: 2, cloud: 3, sync: 3, ocr: 4, about: 5 }[initialTab]) : 0);
  useEffect(() => {
    if (initialTab === undefined) return;
    setSelected(typeof initialTab === 'number' ? Math.max(0, Math.min(tabDefs.length - 1, initialTab))
      : { appearance: 0, input: 1, performance: 2, cloud: 3, sync: 3, ocr: 4, about: 5 }[initialTab]);
  }, [initialTab]);
  const tabId = useId();
  const panel = useRef<HTMLDivElement>(null);
  const nav = useRef<HTMLElement>(null);
  const railLens = useRef<ReturnType<typeof mountSpringLens>>(null);
  const buttons = useRef<Array<HTMLButtonElement | null>>([]);
  useEffect(() => {
    if (!nav.current) return;
    const lens = mountSpringLens(nav.current, {
      lensSelector: ':scope > .lg-sel-lens',
      activeSelector: '[role="tab"][aria-selected="true"]',
      axis: isMobile ? 'x' : 'y',
      trackPointer: !isMobile,
      onDragSelect: (item) => {
        const index = buttons.current.indexOf(item as HTMLButtonElement);
        if (index >= 0) {
          setSelected(index);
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
      buttons.current[selected]?.scrollIntoView?.({ inline: 'nearest', block: 'nearest' });
    }
    railLens.current?.sync(true);
  }, [selected, isMobile]);
  const contents = [
    <AppearanceSettings />, <InputSettings hudOpen={stylusHudOpen} onToggleHud={onToggleStylusHud} />, <PerformanceSettings />,
    <SyncSettings onSync={onSync} syncStatus={syncStatus} onCloudAuth={onCloudAuth} externalDriveWorkspace={externalDriveWorkspace}
      onServerSwitch={setServerSwitch} />,
    <OcrSettings />, <AboutSettings onAbout={onAbout} updater={updater} />,
  ];
  return <><Dialog title={t('settings.title')} onClose={onClose} className="ink-settings-dialog" headless twoMaterial>
    <div className="settings-window">
      <aside className="settings-rail">
        <span className="lg-refract-backdrop" data-refract-bucket="sidebar" aria-hidden="true" />
        <div className="settings-rail-head">
          <div className="settings-rail-title">{t('settings.title')}</div>
          {isMobile && <button type="button" onClick={onClose} aria-label={t('app.close')} title={t('app.close')} className="ink-dialog-close-btn">
            <X size={15} strokeWidth={1.75} />
          </button>}
        </div>
        <nav ref={nav} className="settings-rail-nav" role="tablist" aria-label={t('settings.categoriesAria')}
          aria-orientation={isMobile ? 'horizontal' : 'vertical'} onKeyDown={(event) => {
          const change = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[event.key];
          if (!change && event.key !== 'Home' && event.key !== 'End') return;
          event.preventDefault();
          const next = event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1 : (selected + (change ?? 0) + tabs.length) % tabs.length;
          setSelected(next);
          buttons.current[next]?.focus();
        }}>
          <span className="lg-sel-lens lg-sel-lens-prominent" aria-hidden="true">
            <span className="lg-refract-backdrop" data-refract-bucket="lens" />
          </span>
          {tabs.map(({ id, label, icon: Icon, color }, index) => <button key={id} ref={(button) => { buttons.current[index] = button; }}
            type="button" role="tab" id={`${tabId}-tab-${index}`} aria-controls={`${tabId}-panel`}
            aria-label={index === 3 ? label : undefined}
            aria-selected={selected === index} tabIndex={selected === index ? 0 : -1} onClick={() => setSelected(index)}
            className="settings-tab-btn">
            <span className="settings-tab-icon" style={{ '--settings-tab-color': color } as CSSProperties} aria-hidden="true"><Icon size={13} strokeWidth={1.8} /></span>
            <span>{label}</span>
          </button>)}
        </nav>
        {!isMobile && <footer className="settings-rail-version font-mono-tabular">
          <span className="inline-flex items-center gap-1 whitespace-nowrap">{t('app.shortName')} <BetaBadge /></span> v{APP_VERSION} · AGPL-3.0
        </footer>}
      </aside>
      <div className="settings-content">
        <header className="settings-header">
          <div>
            <h2>{tabs[selected].label}</h2>
            <p className="apple-row-desc">{tabs[selected].sub}</p>
          </div>
          {!isMobile && <button type="button" onClick={onClose} aria-label={t('app.close')} title={t('app.close')} className="ink-dialog-close-btn">
            <X size={15} strokeWidth={1.75} />
          </button>}
        </header>
        <div className="ink-settings-panel" role="tabpanel" ref={panel} tabIndex={0}
          id={`${tabId}-panel`} aria-labelledby={`${tabId}-tab-${selected}`}>
          {contents[selected]}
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
