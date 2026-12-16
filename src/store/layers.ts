import type { AutoLayerKey, BrushKind, InkTool, LayerId, LayerMeta, MarkdownNote, Stroke } from '../types/ink';

const autoLayers: [AutoLayerKey, string][] = [
  ['base', 'PDF / 文档底图'], ['images', '图片底图'], ['highlighter', '荧光笔'], ['pencil', '铅笔'],
  ['gel', '签字笔'], ['fountain', '钢笔'], ['engineering', '工程辅助线'], ['neon', '霓虹发光笔'],
  ['shape', '图形 / 遮挡胶带'], ['text', '文本 / Markdown'], ['ai-notes', 'AI 笔记'],
];

export function createDefaultLayers(): LayerMeta[] {
  return autoLayers.map(([autoKey, name]) => ({
    id: autoKey === 'base' || autoKey === 'ai-notes' ? autoKey : `tool:${autoKey}`,
    name, autoKey, visible: true, locked: autoKey === 'base', opacity: 1,
    ...(autoKey === 'base' || autoKey === 'ai-notes' ? { system: true } : {}),
    ...(autoKey === 'ai-notes' ? { isAiLayer: true } : {}),
  }));
}

const defaults = createDefaultLayers();
export const brushLayerKeys = new Set<AutoLayerKey | undefined>(['highlighter', 'pencil', 'gel', 'fountain', 'engineering', 'neon']);
const normalized = new WeakMap<readonly object[], LayerMeta[]>();
type LayerInput = Omit<LayerMeta, 'opacity'> & { opacity?: number };

export function normalizeLayerOpacity(opacity?: number): number {
  return typeof opacity === 'number' && Number.isFinite(opacity) ? Math.min(1, Math.max(0, opacity)) : 1;
}

export function normalizeLayers(layers?: readonly LayerInput[]): LayerMeta[] {
  if (!layers?.length) return defaults;
  const cached = normalized.get(layers);
  if (cached) return cached;
  const legacy = new Set(['base', 'main', 'annotation', 'ai-notes']);
  const result = layers.length === 4 && new Set(layers.map(({ id }) => id)).size === 4 && layers.every(({ id }) => legacy.has(id))
    ? createDefaultLayers().map((layer) => {
      const old = layer.system ? layers.find(({ id }) => id === layer.id) : undefined;
      return old ? { ...layer, visible: old.visible, locked: old.locked, opacity: normalizeLayerOpacity(old.opacity) } : layer;
    })
    : layers.map((layer) => {
      const standard = defaults.find(({ id }) => id === layer.id);
      return { ...standard, ...layer, opacity: normalizeLayerOpacity(layer.opacity) };
    });
  normalized.set(layers, result);
  normalized.set(result, result);
  return result;
}

export function autoLayerIdForBrush(kind: BrushKind): LayerId {
  return `tool:${kind === 'eraser' || kind === 'ballpoint' ? 'gel' : kind}`;
}

export function autoLayerIdForStroke(stroke: Stroke): LayerId {
  return stroke.shape ? 'tool:shape' : autoLayerIdForBrush(stroke.brush.kind);
}

export function autoLayerIdForTool(tool: InkTool): LayerId | null {
  if (tool === 'ballpoint') return autoLayerIdForBrush(tool);
  if (tool === 'note') return 'tool:text';
  if (tool === 'clip') return 'tool:images';
  return defaults.some(({ id }) => id === `tool:${tool}`) ? `tool:${tool}` : null;
}

export function isWritableLayer(layer: LayerMeta | undefined): layer is LayerMeta {
  return !!layer && layer.visible && !layer.locked;
}

export function resolveManualLayer(layers: readonly LayerMeta[], activeId?: LayerId): LayerMeta | undefined {
  return layers.find(({ id }) => id === activeId) ?? layers.find((layer) => !layer.isPdfImportLayer && isWritableLayer(layer));
}

export function resolveStrokeLayerId(stroke: Stroke, layers: readonly LayerMeta[]): LayerId {
  if (layers.some(({ id }) => id === stroke.layerId)) return stroke.layerId;
  if (stroke.layerId === 'main' || stroke.layerId === 'annotation') return autoLayerIdForStroke(stroke);
  const fallback = 'tool:gel';
  return layers.some(({ id }) => id === fallback) ? fallback : resolveManualLayer(layers)?.id ?? fallback;
}

export function resolveNoteLayerId(note: MarkdownNote, layers: readonly LayerMeta[]): LayerId {
  return layers.some(({ id }) => id === note.layerId) ? note.layerId! : 'tool:text';
}

export function resolveImageLayerId(item: { layerId?: LayerId }, layers: readonly LayerMeta[]): LayerId {
  return layers.some(({ id }) => id === item.layerId) ? item.layerId! : 'tool:images';
}

export function ensureAutoLayer(layers: LayerMeta[], id: LayerId): LayerMeta[] {
  const layer = defaults.find((candidate) => candidate.id === id);
  if (!layer || layers.some((candidate) => candidate.id === id)) return layers;
  const rank = defaults.indexOf(layer);
  const before = layers.findIndex(({ autoKey }) => defaults.findIndex((candidate) => candidate.autoKey === autoKey) > rank);
  const afterImports = brushLayerKeys.has(layer.autoKey)
    ? layers.reduce((index, item, i) => item.isPdfImportLayer ? i + 1 : index, 0) : 0;
  const next = [...layers];
  next.splice(Math.max(afterImports, before < 0 ? next.length : before), 0, { ...layer });
  return next;
}
