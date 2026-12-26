import { StrokeSpatialIndex } from '../engine/spatialIndex';
import { getIncrementalStrokeChanges, type ErasePreviewChange } from '../store/useInkStore';
import type { Stroke } from '../types/ink';
import { strokeDisplayBounds } from './geometry';

type Replacements = ReadonlyMap<Stroke, readonly Stroke[]>;

/** Keeps the committed ordering while an eraser substitutes individual strokes in the render index. */
export class CanvasStrokeIndex {
  private previewLegacyWithV2 = false;
  readonly index = new StrokeSpatialIndex([], (stroke) => strokeDisplayBounds(stroke, this.previewLegacyWithV2));
  readonly order = new Map<string, number>();
  private source?: readonly Stroke[];
  private readonly replacements = new Map<Stroke, readonly Stroke[]>();

  setSource(strokes: readonly Stroke[], preview?: Replacements, previewLegacyWithV2 = false): void {
    const previous = this.source;
    const previewChanged = previewLegacyWithV2 !== this.previewLegacyWithV2;
    if (previous === strokes && !previewChanged) return;
    this.previewLegacyWithV2 = previewLegacyWithV2;

    for (const [original, fragments] of this.replacements) {
      for (const fragment of fragments) {
        this.index.remove(fragment.id);
        this.order.delete(fragment.id);
      }
      this.index.insert(original);
    }
    this.replacements.clear();

    const change = previous && getIncrementalStrokeChanges(previous, strokes);
    if (previewChanged || !change || !change.changed) this.index.load(strokes);
    else {
      for (const stroke of change.removed) this.index.remove(stroke.id);
      for (const stroke of change.inserted) this.index.insert(stroke);
    }

    if (previous && change?.recorded && !change.removed.length &&
      previous.length + change.inserted.length === strokes.length &&
      change.inserted.every((stroke, i) => strokes[previous.length + i] === stroke)) {
      change.inserted.forEach((stroke, i) => this.order.set(stroke.id, previous.length + i));
    } else {
      this.order.clear();
      strokes.forEach((stroke, i) => this.order.set(stroke.id, i));
    }
    this.source = strokes;

    for (const [original, fragments] of preview ?? []) {
      const position = this.order.get(original.id);
      if (position === undefined || strokes[position] !== original) continue;
      this.index.remove(original.id);
      for (const fragment of fragments) this.index.insert(fragment);
      this.setReplacement(original, position, fragments);
    }
  }

  applyErasePreview(changes: readonly ErasePreviewChange[]): { removed: Stroke[]; inserted: Stroke[] } {
    const removed: Stroke[] = [];
    const inserted: Stroke[] = [];
    for (const change of changes) {
      const { original, current } = change;
      const position = this.order.get(original.id);
      // The committed source may have changed while the preview was waiting for its frame.
      if (position === undefined || this.source?.[position] !== original) continue;
      const previous = this.replacements.get(original);
      if (previous === current || (!previous && current[0] === original)) continue;
      for (const stroke of change.removed) {
        this.index.remove(stroke.id);
        if (stroke !== original) this.order.delete(stroke.id);
        removed.push(stroke);
      }
      for (const stroke of change.inserted) {
        this.index.insert(stroke);
        inserted.push(stroke);
      }
      this.setReplacement(original, position, current);
    }
    return { removed, inserted };
  }

  *visibleStrokes(): IterableIterator<Stroke> {
    for (const stroke of this.source ?? []) {
      const fragments = this.replacements.get(stroke);
      if (fragments) yield* fragments;
      else yield stroke;
    }
  }

  private setReplacement(original: Stroke, position: number, fragments: readonly Stroke[]): void {
    if (fragments[0] === original) {
      this.replacements.delete(original);
      return;
    }
    this.replacements.set(original, fragments);
    fragments.forEach((fragment, i) => this.order.set(fragment.id, position + i / fragments.length));
  }
}
