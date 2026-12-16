/**
 * Pure non-linear scale & presets module for Concepts-style parameter sliders.
 * Provides piecewise/logarithmic mapping optimized for precise daily handwriting control,
 * plus 4 quick presets per brush type/attribute.
 */

import type { BrushKind } from '../types/ink';
import type { ScrubAttribute } from './usePenBoxController';

export interface AttributeRange {
  min: number;
  max: number;
  step: number;
  unit: 'pt' | 'px' | 'mm' | '%';
}

export interface AttributePresets {
  presets: readonly number[];
}

export type AttributeConfig = AttributeRange & AttributePresets;

// ── Fine Writing Pens: 0.5–20pt with 60% travel for 0.5–3.0pt ─────────────
const FINE_PEN_MIN = 0.5;
const FINE_PEN_MAX = 20;
const FINE_PEN_PRECISE_ZONE = 3.0; // Up to this value gets 60% of slider travel
const FINE_PEN_PRECISE_PROGRESS = 0.6; // 0.00–0.60 progress

function finePenValueToProgress(value: number): number {
  if (value <= FINE_PEN_PRECISE_ZONE) {
    // Linear 0.5–3.0 → 0.00–0.60
    return ((value - FINE_PEN_MIN) / (FINE_PEN_PRECISE_ZONE - FINE_PEN_MIN)) * FINE_PEN_PRECISE_PROGRESS;
  }
  // Smooth log ramp 3.0–20.0 → 0.60–1.00
  const logMin = Math.log(FINE_PEN_PRECISE_ZONE);
  const logMax = Math.log(FINE_PEN_MAX);
  const logValue = Math.log(value);
  const logProgress = (logValue - logMin) / (logMax - logMin);
  return FINE_PEN_PRECISE_PROGRESS + logProgress * (1 - FINE_PEN_PRECISE_PROGRESS);
}

function finePenProgressToValue(progress: number): number {
  if (progress <= FINE_PEN_PRECISE_PROGRESS) {
    // Linear 0.00–0.60 → 0.5–3.0
    return FINE_PEN_MIN + (progress / FINE_PEN_PRECISE_PROGRESS) * (FINE_PEN_PRECISE_ZONE - FINE_PEN_MIN);
  }
  // Smooth log ramp 0.60–1.00 → 3.0–20.0
  const logMin = Math.log(FINE_PEN_PRECISE_ZONE);
  const logMax = Math.log(FINE_PEN_MAX);
  const logProgress = (progress - FINE_PEN_PRECISE_PROGRESS) / (1 - FINE_PEN_PRECISE_PROGRESS);
  return Math.exp(logMin + logProgress * (logMax - logMin));
}

// ── Highlighter: 6–48pt with smooth log curve ──────────────────────────────
const HIGHLIGHTER_MIN = 6;
const HIGHLIGHTER_MAX = 48;

function highlighterValueToProgress(value: number): number {
  const logMin = Math.log(HIGHLIGHTER_MIN);
  const logMax = Math.log(HIGHLIGHTER_MAX);
  const logValue = Math.log(value);
  return (logValue - logMin) / (logMax - logMin);
}

function highlighterProgressToValue(progress: number): number {
  const logMin = Math.log(HIGHLIGHTER_MIN);
  const logMax = Math.log(HIGHLIGHTER_MAX);
  return Math.exp(logMin + progress * (logMax - logMin));
}

// ── Eraser: 4–64px with smooth log curve ───────────────────────────────────
const ERASER_MIN = 4;
const ERASER_MAX = 64;

function eraserValueToProgress(value: number): number {
  const logMin = Math.log(ERASER_MIN);
  const logMax = Math.log(ERASER_MAX);
  const logValue = Math.log(value);
  return (logValue - logMin) / (logMax - logMin);
}

function eraserProgressToValue(progress: number): number {
  const logMin = Math.log(ERASER_MIN);
  const logMax = Math.log(ERASER_MAX);
  return Math.exp(logMin + progress * (logMax - logMin));
}

// ── Mixed Selection Size: 0.5–48pt with log weighting ──────────────────────
const MIXED_MIN = 0.5;
const MIXED_MAX = 48;

function mixedValueToProgress(value: number): number {
  const logMin = Math.log(MIXED_MIN);
  const logMax = Math.log(MIXED_MAX);
  const logValue = Math.log(value);
  return (logValue - logMin) / (logMax - logMin);
}

function mixedProgressToValue(progress: number): number {
  const logMin = Math.log(MIXED_MIN);
  const logMax = Math.log(MIXED_MAX);
  return Math.exp(logMin + progress * (logMax - logMin));
}

// ── Configuration per brush type/attribute ──────────────────────────────────
const FINE_PEN_KINDS: readonly BrushKind[] = ['gel', 'fountain', 'ballpoint', 'pencil', 'engineering', 'neon'];

export function attributeConfig(attribute: ScrubAttribute, kind: BrushKind | null): AttributeConfig {
  if (attribute === 'size') {
    if (kind === 'highlighter') {
      return { min: HIGHLIGHTER_MIN, max: HIGHLIGHTER_MAX, step: 1, unit: 'pt', presets: [10, 16, 24, 36] };
    }
    if (kind === 'eraser') {
      return { min: ERASER_MIN, max: ERASER_MAX, step: 1, unit: 'px', presets: [10, 18, 30, 48] };
    }
    if (kind === null) {
      // Mixed selection
      return { min: MIXED_MIN, max: MIXED_MAX, step: 0.5, unit: 'pt', presets: [1.0, 2.5, 6.0, 16.0] };
    }
    // Fine writing pens
    return { min: FINE_PEN_MIN, max: FINE_PEN_MAX, step: 0.1, unit: 'pt', presets: [0.8, 1.5, 2.5, 4.0] };
  }
  if (attribute === 'opacity') {
    return { min: 0, max: 1, step: 0.01, unit: '%', presets: [0, 0.3, 0.6, 1] };
  }
  // smoothing
  return { min: 0, max: 1, step: 0.01, unit: '%', presets: [0, 0.1, 0.5, 1] };
}

/**
 * Converts a value to progress [0, 1] using the non-linear mapping for the given attribute/kind.
 */
export function valueToProgress(attribute: ScrubAttribute, kind: BrushKind | null, value: number): number {
  if (attribute === 'size') {
    if (kind === 'highlighter') return highlighterValueToProgress(value);
    if (kind === 'eraser') return eraserValueToProgress(value);
    if (kind === null) return mixedValueToProgress(value);
    return finePenValueToProgress(value);
  }
  // Opacity and smoothing are linear 0–1
  const config = attributeConfig(attribute, kind);
  return (value - config.min) / (config.max - config.min);
}

/**
 * Converts progress [0, 1] to value using the inverse non-linear mapping.
 */
export function progressToValue(attribute: ScrubAttribute, kind: BrushKind | null, progress: number): number {
  const clamped = Math.max(0, Math.min(1, progress));
  if (attribute === 'size') {
    if (kind === 'highlighter') return highlighterProgressToValue(clamped);
    if (kind === 'eraser') return eraserProgressToValue(clamped);
    if (kind === null) return mixedProgressToValue(clamped);
    return finePenProgressToValue(clamped);
  }
  // Opacity and smoothing are linear 0–1
  const config = attributeConfig(attribute, kind);
  return config.min + clamped * (config.max - config.min);
}

/**
 * Returns the 4 quick presets and determines which slot (0..3) is active for the current value.
 */
export function resolvePresetSlots(
  attribute: ScrubAttribute,
  kind: BrushKind | null,
  currentValue: number,
): { presets: readonly number[]; activeSlotIndex: number } {
  const config = attributeConfig(attribute, kind);
  const { presets } = config;

  if (presets.length !== 4) {
    // Safety fallback
    return { presets: [0, 0.33, 0.67, 1].map((p) => progressToValue(attribute, kind, p)), activeSlotIndex: 0 };
  }

  // Find nearest preset
  let minDist = Infinity;
  let activeSlotIndex = 0;
  for (let i = 0; i < presets.length; i++) {
    const dist = Math.abs(currentValue - presets[i]);
    if (dist < minDist) {
      minDist = dist;
      activeSlotIndex = i;
    }
  }

  // If value is below first preset, slot 0; if above last, slot 3
  if (currentValue < presets[0]) activeSlotIndex = 0;
  if (currentValue > presets[presets.length - 1]) activeSlotIndex = presets.length - 1;

  return { presets, activeSlotIndex };
}

/**
 * Formats a value for display with unit.
 */
export function formatAttributeValue(attribute: ScrubAttribute, kind: BrushKind | null, value: number): string {
  const config = attributeConfig(attribute, kind);
  if (config.unit === '%') {
    return `${Math.round(value * 100)}%`;
  }
  if (config.unit === 'px') {
    return `${Math.round(value)}${config.unit}`;
  }
  // pt or mm
  const decimals = attribute === 'size' && kind && FINE_PEN_KINDS.includes(kind) ? 1 : 0;
  return `${value.toFixed(decimals)}${config.unit}`;
}

/**
 * Parses numeric input from user (strips units, parses, divides by 100 for %, clamps).
 */
export function parseNumericInput(attribute: ScrubAttribute, kind: BrushKind | null, rawText: string): number | null {
  // Strip units and whitespace
  const cleaned = rawText.trim().replace(/\s*(pt|px|mm|%)\s*$/i, '');
  const parsed = parseFloat(cleaned);
  if (!Number.isFinite(parsed)) return null;

  let value = parsed;
  const config = attributeConfig(attribute, kind);

  // For % unit, divide by 100 if user typed e.g. "50" meaning 50%
  if (config.unit === '%' && value > 1) {
    value = value / 100;
  }

  // Clamp
  return Math.max(config.min, Math.min(config.max, value));
}

/**
 * Clamps a value to the valid range for this attribute/kind.
 */
export function clampAttributeValue(attribute: ScrubAttribute, kind: BrushKind | null, value: number): number {
  const config = attributeConfig(attribute, kind);
  return Math.max(config.min, Math.min(config.max, value));
}
