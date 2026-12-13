import { Check, RotateCcw, Trash2, X } from 'lucide-react';
import { useEffect, useId, useRef, useState, useSyncExternalStore, type PointerEvent as ReactPointerEvent } from 'react';
import { strokeBounds } from '../canvas/geometry';
import {
  clearPersonalGlyphBank, deletePersonalGlyph, deletePersonalGlyphSample, getCachedPersonalGlyphBank,
  getPersonalGlyphVerticalBounds, PERSONAL_GLYPH_CHARS, recordPersonalGlyphFromStrokes, subscribePersonalGlyphBank,
  type PersonalGlyphSample,
} from '../engine/personalGlyphBank';
import type { BrushPreset, Stroke, StrokePoint } from '../types/ink';
import { mountSpringLens } from '../ui/glass/glassEngine';
import { LiquidPillButton } from '../ui/glass/LiquidPillButton';
import { LiquidSwitch } from '../ui/glass/LiquidSwitch';

const categories = [
  { label: '数字与符号', chars: PERSONAL_GLYPH_CHARS.filter((char) => !/^[a-z]$/i.test(char)) },
  { label: '小写 a–z', chars: PERSONAL_GLYPH_CHARS.filter((char) => /^[a-z]$/.test(char)) },
  { label: '大写 A–Z', chars: PERSONAL_GLYPH_CHARS.filter((char) => /^[A-Z]$/.test(char)) },
];

const padWidth = 320;
const padHeight = 112;
const padCapHeight = 68;
const guideY = (slot: number) => 11 + padCapHeight * slot;
const padBrush: BrushPreset = { id: 'glyph-capture', name: 'Gel Pen', kind: 'gel', color: '#202124', size: 2.5, opacity: 1, smoothing: 0 };

function GlyphPath({ points, weight }: { points: readonly { x: number; y: number }[]; weight: number }) {
  if (points.length === 1) return <circle cx={points[0].x} cy={points[0].y} r={weight / 2} fill="currentColor" />;
  return <polyline points={points.map(({ x, y }) => `${x},${y}`).join(' ')}
    fill="none" stroke="currentColor" strokeWidth={weight} strokeLinecap="round" strokeLinejoin="round" />;
}

function GlyphThumbnail({ sample }: { sample: PersonalGlyphSample }) {
  const points = sample.paths.flat();
  const xs = points.map(({ x }) => x);
  const ys = points.map(({ y }) => y);
  const [left, right] = [Math.min(...xs), Math.max(...xs)];
  const [top, bottom] = [Math.min(...ys), Math.max(...ys)];
  const size = Math.max(0.8, right - left, bottom - top) + 0.2;
  return <svg className="ink-glyph-thumbnail" viewBox={`${(left + right - size) / 2} ${(top + bottom - size) / 2} ${size} ${size}`} aria-hidden="true">
    {sample.paths.map((path, index) => <GlyphPath key={index} points={path} weight={0.09} />)}
  </svg>;
}

interface DraftPath {
  pointerType: Stroke['pointerType'];
  points: StrokePoint[];
}

function padPoint(event: PointerEvent, rect: DOMRect, fallbackPressure = 0.5): StrokePoint {
  const scale = Math.min(rect.width / padWidth, rect.height / padHeight) || 1;
  const x = (event.clientX - rect.left - (rect.width - padWidth * scale) / 2) / scale;
  const y = (event.clientY - rect.top - (rect.height - padHeight * scale) / 2) / scale;
  return {
    x: Math.max(0, Math.min(padWidth, x)), y: Math.max(0, Math.min(padHeight, y)),
    pressure: event.pressure > 0 ? event.pressure : fallbackPressure,
    tiltX: event.tiltX, tiltY: event.tiltY, timestamp: event.timeStamp,
  };
}

function toCaptureStroke({ points, pointerType }: DraftPath): Stroke {
  const createdAt = Date.now();
  return {
    id: crypto.randomUUID(), targetId: 'board:glyph-capture', layerId: 'tool:gel', brush: padBrush, points, pointerType,
    bbox: strokeBounds({ brush: padBrush, points, pointerType }), cluster_id: null, dirty: false, createdAt, updatedAt: createdAt,
  };
}

function GlyphCapture({ char, samples, id, busy, save, remove, removeSample, close }: {
  char: string; samples: readonly PersonalGlyphSample[]; id: string; busy: boolean;
  save(strokes: Stroke[]): Promise<boolean>; remove(): void; removeSample(id: string): void; close(): void;
}) {
  const [paths, setPaths] = useState<DraftPath[]>([]);
  const [preview, setPreview] = useState<StrokePoint[]>([]);
  const active = useRef<(DraftPath & { pointerId: number }) | null>(null);
  const slot = getPersonalGlyphVerticalBounds(char);
  const guides = [...new Set([0, 0.42, 1, slot.minY, slot.maxY])];

  function start(event: ReactPointerEvent<SVGSVGElement>) {
    if (busy || active.current || event.button !== 0) return;
    event.preventDefault();
    const pointerType = event.pointerType === 'pen' || event.pointerType === 'touch' ? event.pointerType : 'mouse';
    const points = [padPoint(event.nativeEvent, event.currentTarget.getBoundingClientRect())];
    active.current = { pointerId: event.pointerId, points, pointerType };
    try {
      event.currentTarget.setPointerCapture?.(event.pointerId);
    } catch {
      // Synthetic or already-ended pointers cannot be captured.
    }
    setPreview(points);
  }

  function move(event: ReactPointerEvent<SVGSVGElement>) {
    const path = active.current;
    if (!path || path.pointerId !== event.pointerId) return;
    const rect = event.currentTarget.getBoundingClientRect();
    const coalesced = event.nativeEvent.getCoalescedEvents?.();
    const events = coalesced?.length ? coalesced : [event.nativeEvent];
    path.points = [...path.points, ...events.map((point) => padPoint(point, rect))];
    setPreview(path.points);
  }

  function finish(event: ReactPointerEvent<SVGSVGElement>, cancelled = false) {
    const path = active.current;
    if (!path || path.pointerId !== event.pointerId) return;
    active.current = null;
    setPreview([]);
    if (cancelled) return;
    const last = path.points[path.points.length - 1];
    const point = padPoint(event.nativeEvent, event.currentTarget.getBoundingClientRect(), last.pressure);
    const points = last.x === point.x && last.y === point.y ? path.points : [...path.points, point];
    setPaths((strokes) => [...strokes, { pointerType: path.pointerType, points }]);
  }

  const drawing = preview.length > 0;
  return <div className="ink-glyph-capture" id={id}>
    <div className="ink-glyph-capture-heading">
      <h4>手写采集小画板 <span>{char}</span></h4>
      <LiquidPillButton variant="subtle" size="sm" onClick={close}><X size={12} aria-hidden="true" />收起</LiquidPillButton>
    </div>
    <svg className="ink-glyph-pad" viewBox={`0 0 ${padWidth} ${padHeight}`} width={padWidth} height={padHeight}
      role="img" aria-label={`书写 ${char}`} onPointerDown={start} onPointerMove={move} onPointerUp={finish}
      onPointerCancel={(event) => finish(event, true)} onLostPointerCapture={(event) => finish(event, true)}>
      {guides.map((slotY) => <line key={slotY} x1={10} x2={padWidth - 10} y1={guideY(slotY)} y2={guideY(slotY)}
        className={slotY === slot.minY || slotY === slot.maxY ? 'ink-glyph-slot-guide' : 'ink-glyph-guide'} />)}
      {paths.map(({ points }, index) => <GlyphPath key={index} points={points} weight={padBrush.size} />)}
      {drawing && <GlyphPath points={preview} weight={padBrush.size} />}
    </svg>
    <div className="ink-glyph-actions">
      <LiquidPillButton variant="prominent" size="sm" disabled={busy || drawing || !paths.length}
        onClick={() => { void save(paths.map(toCaptureStroke)).then((saved) => { if (saved) setPaths([]); }); }}>
        <Check size={12} aria-hidden="true" />保存笔迹
      </LiquidPillButton>
      <LiquidPillButton variant="subtle" size="sm" disabled={busy || drawing || !paths.length} onClick={() => setPaths([])}>
        <RotateCcw size={12} aria-hidden="true" />重写
      </LiquidPillButton>
      <LiquidPillButton variant="danger" size="sm" disabled={busy || !samples.length} onClick={remove}>
        <Trash2 size={12} aria-hidden="true" />删除该字符
      </LiquidPillButton>
    </div>
    {samples.length > 0 && <ul className="ink-glyph-samples" aria-label={`${char} 的笔迹样本`}>
      {samples.map((sample, index) => <li key={sample.id}>
        <GlyphThumbnail sample={sample} />
        <LiquidPillButton variant="danger" size="sm" iconOnly disabled={busy}
          aria-label={`删除第 ${index + 1} 份笔迹`} title={`删除第 ${index + 1} 份笔迹`}
          onClick={() => removeSample(sample.id)}><X size={12} aria-hidden="true" /></LiquidPillButton>
      </li>)}
    </ul>}
  </div>;
}

export function PersonalGlyphSettings({ autoLearn, onAutoLearnChange }: {
  autoLearn: boolean;
  onAutoLearnChange: (enabled: boolean) => void;
}) {
  const bank = useSyncExternalStore(subscribePersonalGlyphBank, getCachedPersonalGlyphBank, getCachedPersonalGlyphBank);
  const [category, setCategory] = useState(0);
  const [selected, setSelected] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState('');
  const autoLearnId = useId();
  const tabId = useId();
  const captureId = useId();
  const tabList = useRef<HTMLDivElement>(null);
  const lens = useRef<ReturnType<typeof mountSpringLens>>(null);
  const tabs = useRef<(HTMLButtonElement | null)[]>([]);
  const counts = Object.values(bank).map((samples) => samples.length).filter(Boolean);
  const total = counts.reduce((sum, count) => sum + count, 0);

  useEffect(() => {
    if (!tabList.current) return;
    const mountedLens = mountSpringLens(tabList.current, {
      lensSelector: ':scope > .lg-segmented-lens',
      activeSelector: '[role="tab"][aria-selected="true"]',
      trackPointer: false,
    });
    lens.current = mountedLens;
    return () => {
      mountedLens?.destroy();
      lens.current = null;
    };
  }, []);

  useEffect(() => { lens.current?.sync(true); }, [category]);

  function selectCategory(index: number) {
    if (index === category) return;
    setCategory(index);
    setSelected(undefined);
  }

  async function updateBank(action: () => Promise<boolean>, success: string, failure: string) {
    setBusy(true);
    try {
      const updated = await action();
      setStatus(updated ? success : failure);
      return updated;
    } catch {
      setStatus('无法更新个人笔迹，请重试。');
      return false;
    } finally {
      setBusy(false);
    }
  }

  function removeFromBank(action: () => Promise<void>, success: string) {
    void updateBank(async () => { await action(); return true; }, success, '无法删除个人笔迹，请重试。');
  }

  return <div className="ink-glyph-settings">
    <div className="apple-row">
      <label className="apple-row-title" htmlFor={autoLearnId}>从日常书写自动学习数字与字母笔迹</label>
      <LiquidSwitch id={autoLearnId} checked={autoLearn} onChange={onAutoLearnChange} />
    </div>
    <div className="ink-glyph-browser">
      <div className="ink-glyph-summary">
        <span>已学习 {counts.length} / {PERSONAL_GLYPH_CHARS.length} 个字符 · {total} 份笔迹</span>
        <LiquidPillButton variant="danger" size="sm" disabled={busy || total === 0}
          onClick={() => removeFromBank(clearPersonalGlyphBank, '已清空全部个人笔迹。')}>
          <Trash2 size={12} aria-hidden="true" />清空全部
        </LiquidPillButton>
      </div>
      <div ref={tabList} className="ink-glyph-tabs lg-segmented is-compact" role="tablist" aria-label="笔迹字符分类" onKeyDown={(event) => {
        const directions: Record<string, number> = { ArrowLeft: -1, ArrowRight: 1 };
        const direction = directions[event.key];
        if (!direction && event.key !== 'Home' && event.key !== 'End') return;
        event.preventDefault();
        const next = event.key === 'Home' ? 0 : event.key === 'End' ? categories.length - 1
          : (category + direction + categories.length) % categories.length;
        selectCategory(next);
        tabs.current[next]?.focus();
      }}>
        <span className="lg-sel-lens lg-segmented-lens" aria-hidden="true" />
        {categories.map(({ label }, index) => <button key={label} type="button" role="tab"
          ref={(button) => { tabs.current[index] = button; }} id={`${tabId}-${index}`} aria-controls={`${tabId}-panel`}
          className={category === index ? 'is-active' : undefined}
          aria-selected={category === index} tabIndex={category === index ? 0 : -1} onClick={() => selectCategory(index)}>{label}</button>)}
      </div>
      <div id={`${tabId}-panel`} role="tabpanel" aria-labelledby={`${tabId}-${category}`}>
        <div className="ink-glyph-grid">
          {categories[category].chars.map((char) => {
            const samples = bank[char] ?? [];
            const latest = samples[samples.length - 1];
            return <button className="ink-glyph-tile" key={char} type="button" aria-label={`采集 ${char}`} aria-pressed={selected === char}
              aria-controls={selected === char ? captureId : undefined} onClick={() => setSelected(char)}>
              <span className="ink-glyph-tile-label">{char}</span>
              {latest && <span className="ink-glyph-count">×{samples.length}</span>}
              {latest ? <GlyphThumbnail sample={latest} /> : <span className="ink-glyph-hint" aria-hidden="true">{char}</span>}
            </button>;
          })}
        </div>
        {selected && <GlyphCapture key={selected} char={selected} samples={bank[selected] ?? []} id={captureId} busy={busy}
          save={(strokes) => updateBank(async () => Boolean(await recordPersonalGlyphFromStrokes(selected, strokes, 'manual')),
            `已保存 ${selected} 的笔迹。`, `无法识别 ${selected} 的笔迹形状，请重写。`)}
          remove={() => removeFromBank(() => deletePersonalGlyph(selected), `已删除 ${selected} 的全部笔迹。`)}
          removeSample={(id) => removeFromBank(() => deletePersonalGlyphSample(selected, id), '已删除这份笔迹。')}
          close={() => setSelected(undefined)} />}
      </div>
      <div className="ink-glyph-status" role="status">{status}</div>
    </div>
  </div>;
}
