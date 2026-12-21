import { BookOpen, Check, RotateCcw } from 'lucide-react';
import { hasBoardPaperOverride, hasScratchpadPaperOverride, resolveBoardPaper, resolveScratchpadPaper, useInkStore } from '../store/useInkStore';
import type { ArtboardPreset, InkDocument, PaperConfig, PaperPattern, PaperTone } from '../types/ink';
import { artboardPresets, makeArtboard, PAPER_TONE_PRESETS, paperColors, paperLineColors, resolvePaperTone } from '../canvas/paperRenderer';
import { promoteDocumentPaper, updateCanvasSettings, updateDocument, updateDocumentPaper } from '../store/library';
import { LiquidSlider } from '../ui/glass/LiquidSlider';
import { LiquidPillButton } from '../ui/glass/LiquidPillButton';
import { LiquidSelect } from '../ui/glass/LiquidSelect';
import { LiquidSurface } from '../ui/glass/LiquidSurface';
import { Popover } from './Popover';

const patterns: { value: PaperPattern; label: string; full: string }[] = [
  { value: 'blank', label: '空白', full: '空白纸' },
  { value: 'ruled', label: '纯横线', full: '纯横线纸 · 无红竖线' },
  { value: 'dot-ruled', label: '点线横', full: '国誉点线横线' },
  { value: 'dot', label: '点阵', full: '点阵网格' },
  { value: 'grid', label: '方格', full: '方格纸' },
  { value: 'engineering', label: '工程格', full: '5×5 工程坐标纸' },
  { value: 'isometric', label: '等轴', full: '等轴测 3D 网格' },
  { value: 'cornell', label: '康奈尔', full: '康奈尔页边横线' },
];

const selectableTones: PaperTone[] = [
  'auto', 'cream', 'white', 'mist', 'sage', 'ice',
  'blush', 'kraft', 'dark', 'chalkboard', 'blueprint',
];

/** Concise visible labels for tone buttons (full names in title/aria-label). */
const toneChipLabel: Record<PaperTone, string> = {
  auto: '跟随外观',
  kokuyo: '国誉米白', cream: '巴川暖纸', white: '纯净素白', mist: '雾凇浅灰',
  sage: '豆沙绿', ice: '工程淡蓝', blush: '樱花浅粉',
  kraft: '牛皮纸', dark: '深色石墨', chalkboard: '黑板绿', blueprint: '建筑蓝图',
  sepia: '米色', 'soft-gray': '浅灰',
};

const label = 'mb-1.5 text-[11px] font-medium text-[var(--ink-text-secondary)]';
const swatchButton = 'flex flex-col items-center justify-center gap-1.5 rounded-[9px] border border-[var(--ink-hairline)] bg-[var(--lg-well-bg)] px-1 py-1.5 text-[10px] font-medium text-[var(--ink-text-primary)] transition-[background-color,border-color,scale] hover:border-[var(--ink-hairline-strong)] hover:bg-[var(--lg-well-hover)] active:scale-[0.97] aria-pressed:border-[var(--accent)] aria-pressed:bg-[var(--accent-soft)] aria-pressed:text-[var(--accent)]';
const swatchSample = 'relative flex h-5 w-10 items-center justify-center rounded-[5px] border border-[var(--ink-hairline-strong)] shadow-[inset_0_1px_0_var(--lg-rim-mid)]';

type PaperTarget = 'board' | 'scratchpad';

/** Lightweight paper picker for virtual PDF pages (8 patterns + 11 tones + custom colors). */
export function PaperPickerBody({ paper, onChange }: { paper: PaperConfig; onChange: (patch: Partial<PaperConfig>) => void }) {
  return <div className="ink-paper-controls w-[308px] max-w-full text-[var(--ink-text-primary)]">
    <PaperPickerFields paper={paper} onChange={onChange} />
  </div>;
}

function PaperPickerFields({ paper, onChange }: { paper: PaperConfig; onChange: (patch: Partial<PaperConfig>) => void }) {
  const tonePreset = PAPER_TONE_PRESETS[paper.tone];
  const resolvedTone = resolvePaperTone(paper.tone, document.documentElement.classList.contains('dark'));
  const resolvedBgColor = paper.customBgColor && isValidHex(paper.customBgColor) ? paper.customBgColor : paperColors[resolvedTone];
  const resolvedLineColor = paper.customLineColor && isValidHex(paper.customLineColor) ? paper.customLineColor : paperLineColors[paper.tone];

  return <>
    <div className="mb-3">
      <div className={label}>网格样式</div>
      <div className="grid grid-cols-4 gap-1.5">
        {patterns.map(({ value, label: text, full }) => <button key={value} type="button" title={full} aria-pressed={paper.pattern === value}
          onClick={() => onChange({ pattern: value })} className={swatchButton}>
          <span className={`${swatchSample} bg-[var(--lg-control-bg)]`}><PatternGlyph pattern={value} /></span>
          <span className="w-full truncate text-center leading-none">{text}</span>
        </button>)}
      </div>
    </div>
    <div className="mb-3.5">
      <div className="mb-1.5 flex items-center justify-between text-[11px]">
        <span className="font-medium text-[var(--ink-text-secondary)]">纸张色调</span>
        {tonePreset && <span className="text-[10.5px] text-[var(--ink-text-muted)]">{tonePreset.label}</span>}
      </div>
      <div className="grid grid-cols-4 gap-1.5">
        {selectableTones.map((value) => {
          const preset = PAPER_TONE_PRESETS[value];
          const fixedTone = resolvePaperTone(value, document.documentElement.classList.contains('dark'));
          const bgColor = paperColors[fixedTone];
          const lineColor = paperLineColors[fixedTone];
          return <button key={value} type="button" title={preset.label} aria-label={preset.label}
            aria-pressed={paper.tone === value} onClick={() => onChange({ tone: value })} className={swatchButton}>
            <span className={swatchSample} style={{ backgroundColor: bgColor }}>
              <svg width="28" height="12" viewBox="0 0 28 12" className="absolute" aria-hidden="true">
                <path d="M0 3.5 H28 M0 8.5 H28" fill="none" stroke={lineColor} />
              </svg>
              {paper.tone === value && <Check size={12} strokeWidth={1.5} aria-hidden="true" className={`relative ${preset.dark ? 'text-white' : 'text-[#16171A]'}`} />}
            </span>
            <span className="w-full text-center leading-none">{toneChipLabel[value]}</span>
          </button>;
        })}
      </div>
    </div>
    <div className="mb-3 space-y-2 rounded-[10px] border border-[var(--ink-hairline)] bg-[var(--lg-well-bg)] p-2.5">
      <div className="text-[11px] font-medium text-[var(--ink-text-primary)]">自定义颜色</div>
      <div className="grid grid-cols-2 gap-2">
        {([['底色', 'customBgColor', resolvedBgColor], ['线色', 'customLineColor', resolvedLineColor]] as const)
          .map(([name, field, color]) => <label key={field} className="flex cursor-pointer items-center gap-1.5 whitespace-nowrap text-[11px] text-[var(--ink-text-secondary)]">
            {name}
            <span className="rpw-tool-color-well shrink-0 focus-within:outline-2 focus-within:outline-[var(--accent)]" style={{ backgroundColor: color }}>
              <input className="rpw-tool-color-input" type="color" aria-label={`自定义${name}`} value={color}
                onChange={(event) => onChange({ [field]: event.currentTarget.value })} />
            </span>
            <span className="font-mono-tabular text-[10px] uppercase">{color}</span>
          </label>)}
      </div>
      {(paper.customBgColor || paper.customLineColor) && <button type="button" title="重置自定义颜色" aria-label="重置自定义颜色"
        onClick={() => onChange({ customBgColor: undefined, customLineColor: undefined })}
        className="flex h-6 w-full items-center justify-center gap-1 rounded-[6px] text-[10px] text-[var(--ink-text-muted)] hover:bg-[var(--ink-surface)] hover:text-[var(--accent)]">
        <RotateCcw size={12} strokeWidth={1.5} aria-hidden="true" /><span>重置</span>
      </button>}
    </div>
    <div className="space-y-2.5 border-t border-[var(--ink-border)] pt-2.5">
      <div className="grid grid-cols-3 gap-1 rounded-[8px] bg-[var(--ink-subtle)] p-0.5" role="group" aria-label="网格间距预设">
        {([[20, '密'], [28, '中'], [36, '疏']] as const).map(([spacing, text]) => <button key={spacing} type="button" aria-pressed={paper.spacing === spacing}
          onClick={() => onChange({ spacing })} className={`rounded-[6px] py-1 text-[11px] font-medium transition-colors ${paper.spacing === spacing
            ? 'bg-[var(--ink-surface)] text-[var(--accent)] shadow-xs' : 'text-[var(--ink-text-secondary)] hover:text-[var(--ink-text-primary)]'}`}>
          {text} <span className="font-mono-tabular opacity-70">{spacing}</span></button>)}
      </div>
      <label className="block">
        <div className="mb-1 flex items-center justify-between text-[11px]"><span className="text-[var(--ink-text-secondary)]">网格间距</span>
          <span className="font-mono-tabular text-[var(--ink-text-primary)]">{paper.spacing}px</span></div>
        <LiquidSlider ariaLabel="自定义网格间距" min={12} max={48} step={1} value={paper.spacing}
          onChange={(spacing) => onChange({ spacing })} />
      </label>
      <label className="block">
        <div className="mb-1 flex items-center justify-between text-[11px]"><span className="text-[var(--ink-text-secondary)]">线条不透明度</span>
          <span className="font-mono-tabular text-[var(--ink-text-primary)]">{Math.round(paper.opacity * 100)}%</span></div>
        <LiquidSlider ariaLabel="网格不透明度" min={0.15} max={1} step={0.05} value={paper.opacity}
          onChange={(opacity) => onChange({ opacity })} />
      </label>
    </div>
  </>;
}

function isValidHex(raw: string | null | undefined): boolean {
  if (typeof raw !== 'string') return false;
  const value = raw.trim().replace(/^#/, '');
  return /^[0-9a-f]{3}$/i.test(value) || /^[0-9a-f]{6}$/i.test(value);
}

export function PaperControls({ target, document, resourceId, scope = document ? 'document' : 'global' }: {
  target: PaperTarget; document?: InkDocument; resourceId?: string; scope?: 'document' | 'global';
}) {
  const doc = useInkStore((state) => scope === 'document' && document
    ? state.documents.find((item) => item.id === document.id) ?? document : undefined);
  const resource = doc?.workspace?.resources.find(({ id, kind }) => kind === 'canvas' && id === resourceId);
  const legacy = !resourceId || resourceId === doc?.id ? doc : undefined;
  const paper = useInkStore((state) => resource?.paperOverride ?? (target === 'board'
    ? resolveBoardPaper(state, legacy) : resolveScratchpadPaper(state, doc)));
  const setBoard = useInkStore((state) => state.setBoardPaper);
  const setPaper = (patch?: Partial<PaperConfig>) => {
    if (doc && resourceId) void updateCanvasSettings(doc.id, resourceId, { paperOverride: patch });
    else if (doc) void updateDocumentPaper(doc.id, target, patch);
    else if (patch) setBoard(patch);
  };
  const hasOverride = target === 'board' ? Boolean(resource?.paperOverride || hasBoardPaperOverride(legacy)) : hasScratchpadPaperOverride(doc);
  const artboard = resource?.artboard ?? legacy?.artboard ?? makeArtboard('infinite');
  const setArtboard = (value: ReturnType<typeof makeArtboard>) => {
    if (!doc) return;
    if (resourceId) void updateCanvasSettings(doc.id, resourceId, { artboard: value });
    else void updateDocument(doc.id, { artboard: value });
  };

  return <div className="ink-paper-controls w-[308px] max-w-full text-[var(--ink-text-primary)]">
    <div className="mb-3 flex items-center justify-between gap-2">
      <h2 className="!m-0">{scope === 'global' ? '全局默认纸张模板' : target === 'scratchpad' ? '草稿纸背景' : '纸张背景'}</h2>
      {doc && <span className={`rounded-full px-2 py-0.5 text-[11px] ${hasOverride
        ? 'bg-[var(--accent-soft)] text-[light-dark(#0056a6,#a9d8ff)]' : 'bg-[var(--lg-well-bg)] text-[var(--ink-text-secondary)]'}`}>
        {hasOverride ? resourceId ? '当前画布独立设置' : '当前文档独立设置' : '跟随全局默认'}
      </span>}
    </div>
    {doc && target === 'board' && <div className="mb-3">
      <div className={label}>画板画幅</div>
      <LiquidSelect size="sm" fullWidth ariaLabel="画板画幅" value={artboard.preset} onChange={(preset) => {
        setArtboard(makeArtboard(preset));
      }} options={(Object.keys(artboardPresets) as ArtboardPreset[]).map((value) => ({ value, label: artboardPresets[value].label }))} />
      {artboard.preset === 'custom' && <div className="mt-2 grid grid-cols-2 gap-2">
        {(['width', 'height'] as const).map((dimension) => <label key={dimension} className="flex items-center gap-1.5 text-[11px] text-[var(--ink-text-secondary)]">
          {dimension === 'width' ? '宽' : '高'}
          <input key={artboard[dimension]} type="number" min={1} max={100000} defaultValue={artboard[dimension]}
            className="font-mono-tabular h-7 w-full min-w-0 rounded-[6px] border border-[var(--ink-border)] bg-[var(--ink-canvas)] px-2 text-[11.5px]"
            onBlur={(event) => {
              const next = { ...artboard, [dimension]: event.currentTarget.valueAsNumber };
              setArtboard(makeArtboard('custom', next.width, next.height));
            }} onKeyDown={(event) => { if (event.key === 'Enter') event.currentTarget.blur(); }} />
        </label>)}
      </div>}
    </div>}
    <PaperPickerFields paper={paper} onChange={setPaper} />
    {doc && <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-[var(--ink-hairline)] pt-2.5">
      <LiquidPillButton size="sm" variant="ghost" disabled={!hasOverride} onClick={() => setPaper()}
        className="enabled:hover:bg-[var(--lg-well-hover)]!">恢复跟随全局默认</LiquidPillButton>
      <LiquidPillButton size="sm" onClick={() => {
        if (resourceId) {
          setBoard(paper);
          setPaper();
        } else void promoteDocumentPaper(doc.id, target);
      }}
        className="text-[var(--accent)]! hover:bg-[var(--lg-control-hover)]!">设为全局默认</LiquidPillButton>
    </div>}
  </div>;
}

function PatternGlyph({ pattern }: { pattern: PaperPattern }) {
  return <svg width="22" height="16" viewBox="0 0 22 16" className="opacity-85" aria-hidden="true">
    {pattern === 'blank' && <rect x="2" y="2" width="18" height="12" rx="2" fill="none" stroke="currentColor" strokeWidth="1" strokeDasharray="2 2" opacity="0.5" />}
    {pattern === 'ruled' && <path d="M2 4 H20 M2 8 H20 M2 12 H20" stroke="currentColor" strokeWidth="1" fill="none" />}
    {pattern === 'dot-ruled' && <>
      <path d="M2 4 H20 M2 8 H20 M2 12 H20" stroke="currentColor" strokeWidth="1" fill="none" />
      {[4, 8, 12].flatMap((cy) => [5, 11, 17].map((cx) => <circle key={`${cx}-${cy}`} cx={cx} cy={cy} r="0.8" fill="currentColor" opacity="0.85" />))}
    </>}
    {pattern === 'dot' && [4, 8, 12].flatMap((cy) => [5, 11, 17].map((cx) => <circle key={`${cx}-${cy}`} cx={cx} cy={cy} r="1" fill="currentColor" />))}
    {pattern === 'grid' && <path d="M2 5 H20 M2 10 H20 M7 1 V15 M14 1 V15" stroke="currentColor" strokeWidth="0.9" fill="none" />}
    {pattern === 'engineering' && <>
      <path d="M2 5 H20 M2 10 H20 M7 1 V15 M14 1 V15" stroke="currentColor" strokeWidth="0.6" fill="none" opacity="0.5" />
      <path d="M2 2.5 H20 M2 7.5 H20 M2 12.5 H20 M4 1 V15 M11 1 V15 M18 1 V15" stroke="currentColor" strokeWidth="1" fill="none" />
    </>}
    {pattern === 'isometric' && <path d="M11 2 L19 6 L11 10 L3 6 Z M3 10 L11 14 L19 10" stroke="currentColor" strokeWidth="0.9" fill="none" />}
    {pattern === 'cornell' && <>
      <path d="M2 4 H20 M2 8 H20 M2 12 H20" stroke="currentColor" strokeWidth="1" fill="none" />
      <path d="M6 1 V15" stroke="currentColor" strokeWidth="1" fill="none" opacity="0.6" />
    </>}
  </svg>;
}

export function PaperSettingsPopover({ target = 'board', align, onClose, document, board, resourceId, showLabel = true }: {
  resourceId?: string;
  target?: PaperTarget; align?: 'start' | 'end'; onClose?: () => void; document?: InkDocument; board?: InkDocument; showLabel?: boolean;
}) {
  const triggerClassName = `lg-control flex h-7 min-w-7 items-center justify-center gap-1.5 rounded-full text-[11.5px] font-medium whitespace-nowrap hover:bg-[var(--lg-control-hover)]! aria-expanded:text-[var(--accent)]! ${showLabel ? 'px-2.5' : 'px-1'}`;

  return <Popover
    label={target === 'scratchpad' ? '草稿纸背景' : '纸张背景'}
    trigger={<>
      <BookOpen size={15} strokeWidth={1.5} aria-hidden="true" />
      {showLabel && <span className="max-sm:hidden">纸张</span>}
    </>}
    align={align}
    onClose={onClose}
    triggerClassName={triggerClassName}
    className="[&>.ink-popover-panel]:contents!">
    <LiquidSurface tier="modal" bucket="lg-refract-card" className={`ink-popover-panel ink-paper-popover ink-popover-${align ?? 'start'}`}
      style={{ border: '0.5px solid var(--lg-outer-border)', borderRadius: 18 }}>
      <PaperControls target={target} document={document ?? board} resourceId={resourceId} />
    </LiquidSurface>
  </Popover>;
}
