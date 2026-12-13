/**
 * Concepts-style seamless horizontal parameter slider drawer.
 * Extends from the hub circle with same height, warm olive-cream material,
 * 4 preset value slots with white active highlight, click-to-edit numeric input,
 * pointer-capture track that never slips, and step buttons.
 */

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { normalizeWheelDelta } from '../canvas/wheelRouter';
import { useInkStore } from '../store/useInkStore';
import type { BrushKind, ShapeFillMode, ShapeToolKind } from '../types/ink';
import type { PenBoxController, ScrubAttribute } from './usePenBoxController';
import { useRadialWheelInput } from './usePenBoxController';
import {
  attributeConfig,
  clampAttributeValue,
  formatAttributeValue,
  parseNumericInput,
  progressToValue,
  resolvePresetSlots,
  valueToProgress,
} from './penSliderScale';
import { normalizeHex, visibleInkOnDark } from './colorWheelPalette';
import { LiquidSurface } from '../ui/glass/LiquidSurface';
import { LiquidSegmented } from '../ui/glass/LiquidSegmented';
import { LiquidSlider } from '../ui/glass/LiquidSlider';
import { ShapeGlyph, shapeLabels, useDarkPenSurface } from './penBoxShared';
import './conceptsParamDrawer.css';

const shapeKinds = Object.keys(shapeLabels) as ShapeToolKind[];
const fillModes = [['stroke', '仅描边'], ['fill', '仅实心'], ['both', '描边+实心']] as const;

function ToolColor({ label, color, onChange }: { label: string; color: string; onChange(color: string): void }) {
  const hex = normalizeHex(color) ?? '#202124';
  return <label className="rpw-tool-color">
    <span>{label}</span>
    <span className="rpw-tool-readout font-mono-tabular">{hex}</span>
    <span className="rpw-tool-color-well" style={{ backgroundColor: hex }}>
      <input className="rpw-tool-color-input" type="color" aria-label={label} value={hex}
        onChange={(event) => onChange(event.currentTarget.value.toUpperCase())} />
    </span>
  </label>;
}

function ToolRange({ label, min, max, step, value, readout, onChange }: {
  label: string; min: number; max: number; step: number; value: number; readout: string; onChange(value: number): void;
}) {
  return <label className="rpw-tool-range">
    <span>{label}</span><span className="rpw-tool-readout font-mono-tabular">{readout}</span>
    <LiquidSlider className="rpw-tool-range-slider" ariaLabel={label} min={min} max={max} step={step} value={value}
      onChange={onChange} />
  </label>;
}

export function WheelToolParameters({ tool, onDone, hideHeader = false }: {
  tool: 'shape' | 'laser'; onDone(): void; hideHeader?: boolean;
}) {
  const shape = useInkStore((state) => state.shapeConfig);
  const laser = useInkStore((state) => state.laserConfig);
  const { setShapeConfig, setLaserConfig } = useInkStore.getState();
  const canMask = shape.shapeKind !== 'line' && shape.shapeKind !== 'arrow';
  const title = tool === 'shape' ? '图形 / 遮挡胶带' : '激光笔';
  return <div className="rpw-tool-params">
    {!hideHeader && <div className="rpw-tool-header">
      <span className="font-semibold text-[var(--ink-text-primary)]">{title}</span>
      <button type="button" onClick={onDone} className="rpw-done-pill">完成</button>
    </div>}
    <div className="rpw-param-card">
      {tool === 'shape' ? <>
        <div className="rpw-tool-section-label">图形类型</div>
        <div className="rpw-shape-options" role="group" aria-label="图形类型">
          {shapeKinds.map((kind) => <button key={kind} type="button" aria-pressed={shape.shapeKind === kind}
            className="rpw-shape-tile"
            onClick={() => setShapeConfig({ shapeKind: kind, maskReveal: kind !== 'line' && kind !== 'arrow' && shape.maskReveal })}>
            <svg viewBox="-14 -11 28 22" aria-hidden="true"><ShapeGlyph kind={kind} /></svg>
            {shapeLabels[kind]}
          </button>)}
        </div>
        <div className="rpw-tool-control-row">
          <span className="rpw-tool-section-label">图形样式</span>
          <LiquidSegmented<ShapeFillMode> options={fillModes.map(([value, label]) => ({ value, label }))}
            value={shape.fillMode} onChange={(fillMode) => setShapeConfig({ fillMode })}
            compact stretch ariaLabel="图形样式" className="rpw-liquid-segmented" />
        </div>
        {canMask && <button type="button" role="switch" aria-checked={Boolean(shape.maskReveal)} className="rpw-mask-switch"
          onClick={() => setShapeConfig({ maskReveal: !shape.maskReveal, fillMode: !shape.maskReveal && shape.fillMode === 'stroke' ? 'fill' : shape.fillMode })}>
          刷题遮挡（点击揭晓）<span aria-hidden="true" />
        </button>}
        <ToolRange label="线宽" min={0.5} max={20} step={0.1} value={shape.strokeWidth} readout={`${shape.strokeWidth.toFixed(1)} pt`}
          onChange={(strokeWidth) => setShapeConfig({ strokeWidth })} />
        <ToolRange label="不透明度" min={0} max={1} step={0.01} value={shape.opacity} readout={`${Math.round(shape.opacity * 100)}%`}
          onChange={(opacity) => setShapeConfig({ opacity })} />
        <ToolColor label="描边颜色" color={shape.color} onChange={(color) => setShapeConfig({ color })} />
        {(shape.fillMode !== 'stroke' || shape.maskReveal) && <ToolColor label="填充颜色" color={shape.fillColor ?? shape.color}
          onChange={(fillColor) => setShapeConfig({ fillColor })} />}
      </> : <>
        <ToolRange label="激光尺寸" min={0.5} max={20} step={0.1} value={laser.size} readout={`${laser.size.toFixed(1)} pt`}
          onChange={(size) => setLaserConfig({ size })} />
        <ToolColor label="激光颜色" color={laser.color} onChange={(color) => setLaserConfig({ color })} />
      </>}
    </div>
  </div>;
}
export interface ConceptsParamDrawerProps {
  attribute: ScrubAttribute;
  controller: PenBoxController;
  wheelCenter: { x: number; y: number };
  hubRadius: number;
  uiScale: number;
  onClose(): void;
}

const attributeTitle: Record<ScrubAttribute, string> = {
  size: '线宽（笔画尺寸）',
  opacity: '不透明度',
  smoothing: '平滑度',
};

const attributeTitleEraser: Record<ScrubAttribute, string> = {
  size: '擦除半径',
  opacity: '不透明度',
  smoothing: '平滑度',
};

/** Attribute-matched icons for step buttons (matching Concepts reference PNGs). */
const attributeStepIcons: Record<ScrubAttribute, React.ReactElement> = {
  size: <svg viewBox="0 0 14 10" width="14" height="10" fill="none" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <rect x="0.5" y="0.5" width="13" height="1.3" rx="0.65" strokeWidth="1" />
    <rect x="0.5" y="4.5" width="13" height="4.5" rx="2.25" strokeWidth="1" />
  </svg>,
  opacity: <svg viewBox="0 0 12 12" width="12" height="12" fill="currentColor" aria-hidden="true">
    <path d="M 6 0.8 A 5.2 5.2 0 0 1 6 11.2 A 5.2 5.2 0 0 1 6 0.8 Z" opacity="0.5" />
    <path d="M 6 0.8 A 5.2 5.2 0 0 0 6 11.2 Z" />
  </svg>,
  smoothing: <svg viewBox="0 0 14 10" width="14" height="10" fill="none" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M 1 7 C 3.5 1, 5 1, 7 5 S 10.5 9, 13 3" strokeWidth="1.6" />
  </svg>,
};

export function ConceptsParamDrawer({
  attribute,
  controller,
  wheelCenter,
  hubRadius,
  uiScale,
  onClose,
}: ConceptsParamDrawerProps) {
  const { display } = controller;
  const recentColors = useInkStore((state) => state.recentColors);
  const darkSurface = useDarkPenSurface();
  const kind: BrushKind | null = display.mixedKind ? null : display.kind;
  const isEraser = kind === 'eraser';

  const config = attributeConfig(attribute, kind);
  const currentValue = display[attribute];
  const mixed = display[attribute === 'size' ? 'mixedSize' : attribute === 'opacity' ? 'mixedOpacity' : 'mixedSmoothing'];

  const { presets, activeSlotIndex } = resolvePresetSlots(attribute, kind, currentValue);

  const drawerRef = useRef<HTMLDivElement>(null);
  const trackRef = useRef<HTMLDivElement>(null);
  const [capturedPointer, setCapturedPointer] = useState<number | null>(null);
  const [editingSlot, setEditingSlot] = useState<number | null>(null);
  const [editText, setEditText] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);
  const skipBlurCommitRef = useRef(false);

  // Auto-direction: extend right when left half, left when right half
  const extendRight = wheelCenter.x <= window.innerWidth / 2;

  // Hub geometry in wheel-local coordinates
  const wheelDiameter = Math.round(240 * uiScale);
  const hubDiameter = hubRadius * 2;
  const hubLeft = (wheelDiameter - hubDiameter) / 2;
  const hubTop = (wheelDiameter - hubDiameter) / 2;

  // Drawer body dimensions
  const bodyWidth = Math.round(316 * uiScale);
  const minMargin = 14;

  // Compute available viewport room on the expansion side
  const availableSpace = extendRight
    ? window.innerWidth - (wheelCenter.x + hubRadius) - minMargin
    : (wheelCenter.x - hubRadius) - minMargin;
  const actualBody = Math.min(bodyWidth, Math.max(220, availableSpace));
  const totalWidth = hubDiameter + actualBody;

  // Position in wheel-local coordinates
  const drawerLeft = extendRight ? hubLeft : hubLeft - actualBody;
  const drawerTop = hubTop;

  // Border radius
  const innerRadius = hubRadius;
  const outerRadius = Math.round(12 * uiScale);
  const borderRadius = extendRight
    ? `${innerRadius}px ${outerRadius}px ${outerRadius}px ${innerRadius}px`
    : `${outerRadius}px ${innerRadius}px ${innerRadius}px ${outerRadius}px`;

  // Inner content padding
  const paddingLeft = extendRight ? hubDiameter + Math.round(18 * uiScale) : Math.round(18 * uiScale);
  const paddingRight = extendRight ? Math.round(18 * uiScale) : hubDiameter + Math.round(18 * uiScale);

  // Register wheel input with gentle single-step increments
  useRadialWheelInput(drawerRef, (input) => {
    const dy = normalizeWheelDelta(input.deltaY, input.deltaMode);
    if (!dy) return;
    const steps = dy < 0 ? 1 : -1;
    const delta = steps * config.step;
    const newValue = clampAttributeValue(attribute, kind, currentValue + delta);
    controller.scrub(attribute, newValue);
    controller.commitScrub(attribute, newValue);
  });

  // Handle pointer track drag
  const handlePointerDown = useCallback((e: React.PointerEvent) => {
    if (e.button !== 0 && e.pointerType === 'mouse') return;
    e.preventDefault();
    e.stopPropagation();

    const track = trackRef.current;
    if (!track) return;

    track.setPointerCapture(e.pointerId);
    setCapturedPointer(e.pointerId);

    const rect = track.getBoundingClientRect();
    const progress = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    const newValue = progressToValue(attribute, kind, progress);
    controller.scrub(attribute, newValue);
  }, [attribute, kind, controller]);

  const handlePointerMove = useCallback((e: React.PointerEvent) => {
    if (capturedPointer !== e.pointerId) return;

    const track = trackRef.current;
    if (!track) return;

    const rect = track.getBoundingClientRect();
    const progress = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    const newValue = progressToValue(attribute, kind, progress);
    controller.scrub(attribute, newValue);
  }, [attribute, kind, controller, capturedPointer]);

  const handlePointerUp = useCallback((e: React.PointerEvent) => {
    if (capturedPointer !== e.pointerId) return;

    const track = trackRef.current;
    if (track) track.releasePointerCapture(e.pointerId);
    setCapturedPointer(null);

    const rect = track?.getBoundingClientRect();
    if (rect) {
      const progress = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
      const newValue = progressToValue(attribute, kind, progress);
      controller.commitScrub(attribute, newValue);
    }
  }, [attribute, kind, controller, capturedPointer]);


  const handlePointerCancel = useCallback(() => {
    if (capturedPointer !== null) {
      const track = trackRef.current;
      if (track) track.releasePointerCapture(capturedPointer);
      setCapturedPointer(null);
      controller.commitScrub(attribute, null);
    }
  }, [attribute, controller, capturedPointer]);

  // Keyboard navigation on track
  const handleTrackKeyDown = useCallback((e: React.KeyboardEvent) => {
    let delta = 0;
    if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') delta = -1;
    else if (e.key === 'ArrowRight' || e.key === 'ArrowUp') delta = 1;
    else if (e.key === 'Home') {
      e.preventDefault();
      controller.commitScrub(attribute, config.min);
      return;
    }
    else if (e.key === 'End') {
      e.preventDefault();
      controller.commitScrub(attribute, config.max);
      return;
    }

    if (delta !== 0) {
      e.preventDefault();
      const step = config.step * (e.shiftKey ? 5 : 1) * delta;
      const newValue = clampAttributeValue(attribute, kind, currentValue + step);
      controller.commitScrub(attribute, newValue);
    }
  }, [attribute, kind, controller, currentValue, config]);

  // Step buttons
  const handleStepDown = useCallback(() => {
    const newValue = clampAttributeValue(attribute, kind, currentValue - config.step * 5);
    controller.commitScrub(attribute, newValue);
  }, [attribute, kind, controller, currentValue, config]);

  const handleStepUp = useCallback(() => {
    const newValue = clampAttributeValue(attribute, kind, currentValue + config.step * 5);
    controller.commitScrub(attribute, newValue);
  }, [attribute, kind, controller, currentValue, config]);

  // Preset click
  const handlePresetClick = useCallback((slotIndex: number) => {
    if (slotIndex === activeSlotIndex && !mixed) {
      // Clicking active slot -> enter edit mode
      setEditingSlot(slotIndex);
      setEditText(formatAttributeValue(attribute, kind, currentValue));
    } else {
      // Jump to preset
      controller.commitScrub(attribute, presets[slotIndex]);
    }
  }, [attribute, kind, controller, currentValue, presets, activeSlotIndex, mixed]);

  // Inline edit
  const handleEditKeyDown = useCallback((e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      e.stopPropagation();
      skipBlurCommitRef.current = true;
      const parsed = parseNumericInput(attribute, kind, editText);
      if (parsed !== null) {
        controller.commitScrub(attribute, parsed);
      }
      setEditingSlot(null);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      skipBlurCommitRef.current = true;
      setEditingSlot(null);
    }
  }, [attribute, kind, controller, editText]);

  const handleEditBlur = useCallback(() => {
    if (skipBlurCommitRef.current) {
      skipBlurCommitRef.current = false;
      return;
    }
    const parsed = parseNumericInput(attribute, kind, editText);
    if (parsed !== null) {
      controller.commitScrub(attribute, parsed);
    }
    setEditingSlot(null);
  }, [attribute, kind, controller, editText]);

  // Auto-focus input when editing starts
  useEffect(() => {
    if (editingSlot !== null && inputRef.current) {
      skipBlurCommitRef.current = false;
      inputRef.current.focus();
      inputRef.current.select();
    }
  }, [editingSlot]);

  // Current progress for thumb position
  const progress = valueToProgress(attribute, kind, currentValue);

  // Smoothness preview wave generation
  const smoothnessWavePath = useMemo(() => {
    if (attribute !== 'smoothing') return null;
    const rawJitter = 1 - currentValue; // 0 at 100% smoothing, 1 at 0% smoothing
    const sampleCount = 28;
    const points: { x: number; y: number }[] = [];

    for (let i = 0; i < sampleCount; i++) {
      const t = i / (sampleCount - 1);
      const x = 12 + t * (208 - 12);

      // Multi-frequency hand-like jitter with smooth endpoints
      const multiFreq = Math.sin(t * Math.PI * 5) * 9.5 + Math.sin(t * Math.PI * 11) * 3.8;
      const endpointTaper = Math.sin(t * Math.PI); // 0 at both ends, 1 at center
      const jitter = multiFreq * endpointTaper * Math.pow(rawJitter, 1.15);

      const y = 17 + jitter;
      points.push({ x, y });
    }

    // Build smooth path
    let pathData = `M ${points[0].x.toFixed(1)} ${points[0].y.toFixed(1)}`;
    for (let i = 1; i < points.length; i++) {
      pathData += ` L ${points[i].x.toFixed(1)} ${points[i].y.toFixed(1)}`;
    }

    return pathData;
  }, [attribute, currentValue]);

  const strokeColor = useMemo(() => {
    if (attribute !== 'smoothing') return '#202124';
    if (display.mixedColor) return darkSurface ? '#ECEDEF' : '#202124';
    return darkSurface ? visibleInkOnDark(display.color) : display.color;
  }, [attribute, darkSurface, display.color, display.mixedColor]);

  const strokeWidth = useMemo(() => {
    if (attribute !== 'smoothing') return 2.5;
    return Math.min(4.2, Math.max(1.8, display.size * 0.75));
  }, [attribute, display.size]);

  // Render
  const title = isEraser ? attributeTitleEraser[attribute] : attributeTitle[attribute];

  return (
    <LiquidSurface
      as="div"
      ref={drawerRef}
      className="concepts-param-drawer"
      tier="surface"
      bucket="lg-refract-card"
      darkTone={darkSurface}
      data-ink-pen-ui="wheel-slider"
      data-attribute={attribute}
      role="dialog"
      aria-label={title}
      style={{
        position: 'absolute',
        left: `${drawerLeft}px`,
        top: `${drawerTop}px`,
        width: `${totalWidth}px`,
        height: `${hubDiameter}px`,
        borderRadius,
        paddingLeft: `${paddingLeft}px`,
        paddingRight: `${paddingRight}px`,
        paddingTop: `calc(7px * ${uiScale})`,
        paddingBottom: `calc(7px * ${uiScale})`,
        zIndex: 2,
      }}
    >
      {/* Smoothness live preview (above drawer when smoothing) */}
      {attribute === 'smoothing' && smoothnessWavePath && (
        <div
          className="smoothness-preview-bar"
          data-smoothing-preview="true"
          style={{
            position: 'absolute',
            bottom: 'calc(100% + 10px)',
            [extendRight ? 'left' : 'right']: `${hubDiameter}px`,
            width: `${actualBody}px`,
            pointerEvents: 'none',
            userSelect: 'none',
          }}
        >
          <svg viewBox="0 0 220 34" width="100%" height="34" style={{ display: 'block' }}>
            {/* Reference hairline */}
            <line
              x1="12"
              y1="17"
              x2="208"
              y2="17"
              stroke="currentColor"
              strokeWidth="1"
              strokeDasharray="3 3"
              opacity="0.14"
            />
            {/* Live wave */}
            <path
              d={smoothnessWavePath}
              stroke={strokeColor}
              strokeWidth={strokeWidth}
              strokeLinecap="round"
              strokeLinejoin="round"
              fill="none"
            />
          </svg>
          <div
            style={{
              display: 'flex',
              justifyContent: 'space-between',
              marginTop: `calc(4px * ${uiScale})`,
              paddingLeft: `calc(14px * ${uiScale})`,
              paddingRight: `calc(14px * ${uiScale})`,
              fontSize: `calc(10px * ${uiScale})`,
              fontWeight: 500,
            }}
          >
            <span>0% 原始</span>
            <span>平滑预览 {Math.round(currentValue * 100)}%</span>
            <span>100% 拉直</span>
          </div>
        </div>
      )}

      {/* Preset slots */}
      <div className="cpd-presets">
        {presets.map((presetValue, slotIndex) => {
          const isActive = slotIndex === activeSlotIndex;
          const isEditing = editingSlot === slotIndex;
          const displayValue = isActive && !mixed
            ? (isEditing ? null : formatAttributeValue(attribute, kind, currentValue))
            : formatAttributeValue(attribute, kind, presetValue);

          return (
            <button
              key={slotIndex}
              type="button"
              className={`cpd-preset${isActive ? ' is-active' : ''}`}
              data-preset-active={isActive}
              onClick={() => handlePresetClick(slotIndex)}
              aria-label={`预设 ${formatAttributeValue(attribute, kind, presetValue)}`}
            >
              {isEditing ? (
                <input
                  ref={inputRef}
                  type="text"
                  inputMode="decimal"
                  className="cpd-preset-input"
                  data-inline-numeric-edit="true"
                  value={editText}
                  onClick={(e) => e.stopPropagation()}
                  onChange={(e) => setEditText(e.target.value)}
                  onKeyDown={handleEditKeyDown}
                  onBlur={handleEditBlur}
                  aria-label="精确输入数值"
                />
              ) : (
                <span className="cpd-preset-value font-mono-tabular">
                  {mixed && isActive ? '混合' : displayValue}
                </span>
              )}
            </button>
          );
        })}
      </div>

      {/* Track */}
      <div
        ref={trackRef}
        className={`cpd-track-container${capturedPointer !== null ? ' is-liquid-open' : ''}`}
        role="slider"
        tabIndex={0}
        aria-label={title}
        aria-valuemin={config.min}
        aria-valuemax={config.max}
        aria-valuenow={currentValue}
        aria-valuetext={formatAttributeValue(attribute, kind, currentValue)}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerCancel}
        onKeyDown={handleTrackKeyDown}
      >
        <div className="cpd-track-rail" />
        <div className="cpd-track-active" style={{ width: `${progress * 100}%` }} />
        <div className="cpd-track-ticks">
          {[0, 0.25, 0.5, 0.75, 1].map((tick) => (
            <div key={tick} className="cpd-track-tick" style={{ left: `${tick * 100}%` }} />
          ))}
        </div>
        <div className="cpd-track-thumb" style={{ left: `${progress * 100}%` }}>
          <span className="lg-refract-backdrop" data-refract-bucket="droplet" aria-hidden="true" />
        </div>
      </div>

      {/* Bottom control row */}
      <div className="cpd-controls">
        <button
          type="button"
          className="cpd-step-btn"
          onClick={handleStepDown}
          aria-label={`减小${title}`}
        >
          <span className="cpd-step-icon-group">
            {attributeStepIcons[attribute]}
            <span className="cpd-step-sign">−</span>
          </span>
        </button>
        <span className="cpd-title">{title}</span>
        <button
          type="button"
          className="cpd-step-btn"
          onClick={handleStepUp}
          aria-label={`增大${title}`}
        >
          <span className="cpd-step-icon-group">
            {attributeStepIcons[attribute]}
            <span className="cpd-step-sign">+</span>
          </span>
        </button>
      </div>
      <div className="cpd-recent-inks" role="group" aria-label="最近使用的墨色">
        {recentColors.slice(0, 4).map((color, index) => {
          const swatch = normalizeHex(color);
          if (!swatch) return null;
          const outline = darkSurface ? visibleInkOnDark(swatch) : swatch;
          return <button key={`${swatch}-${index}`} type="button" className="cpd-recent-ink"
            style={{ backgroundColor: swatch, '--swatch-outline': outline } as React.CSSProperties}
            aria-label={`使用墨色 ${swatch}`} title={swatch} onClick={() => controller.applyColor(swatch)} />;
        })}
      </div>
    </LiquidSurface>
  );
}
