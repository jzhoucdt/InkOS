import { normalizeLayers, resolveImageLayerId, resolveNoteLayerId, resolveStrokeLayerId } from '../store/layers';
import type { InkSelection, LayerMeta } from '../types/ink';

export function groupLayerContent(content: InkSelection, layers: readonly LayerMeta[] = normalizeLayers()) {
  const groups = new Map<string, { opacity: number; content: InkSelection }>();
  for (const { id, visible, opacity } of layers) {
    if (visible && opacity > 0) groups.set(id, { opacity, content: { strokes: [], images: [], clips: [], notes: [], pageFrames: [] } });
  }
  for (const stroke of content.strokes) groups.get(resolveStrokeLayerId(stroke, layers))?.content.strokes.push(stroke);
  for (const image of content.images) groups.get(resolveImageLayerId(image, layers))?.content.images.push(image);
  for (const clip of content.clips) groups.get(resolveImageLayerId(clip, layers))?.content.clips.push(clip);
  for (const card of content.docRefs ?? []) {
    const group = groups.get(resolveImageLayerId(card, layers));
    if (group) (group.content.docRefs ??= []).push(card);
  }
  for (const note of content.notes) groups.get(resolveNoteLayerId(note, layers))?.content.notes.push(note);
  for (const frame of content.pageFrames) groups.get(resolveImageLayerId(frame, layers))?.content.pageFrames.push(frame);
  return [...groups.values()].filter(({ content }) =>
    content.strokes.length || content.images.length || content.clips.length || content.notes.length || content.docRefs?.length || content.pageFrames.length);
}

export function visibleLayerContent(content: InkSelection, layers: readonly LayerMeta[]): InkSelection {
  const groups = groupLayerContent(content, layers);
  return {
    strokes: groups.flatMap(({ content }) => content.strokes),
    images: groups.flatMap(({ content }) => content.images),
    clips: groups.flatMap(({ content }) => content.clips),
    ...(content.docRefs && { docRefs: groups.flatMap(({ content }) => content.docRefs ?? []) }),
    notes: groups.flatMap(({ content }) => content.notes),
    pageFrames: groups.flatMap(({ content }) => content.pageFrames),
  };
}
