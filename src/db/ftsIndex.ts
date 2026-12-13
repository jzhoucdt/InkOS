import { documentIdForTarget } from '../sync/syncClient';
import type { BBox, CanvasTargetId, InkTranscription, MarkdownNote, Stroke } from '../types/ink';
import { inkDb, type InkOSDB } from './inkDb';
import { hashStrokeIds } from '../engine/transcriptionFingerprint';

export interface FtsEntry {
  id: string;
  docId: string;
  targetId: CanvasTargetId;
  source: 'pdf-text' | 'markdown' | 'handwriting';
  clusterId?: string;
  bbox?: BBox;
  text: string;
  latex?: string;
  updatedAt: number;
  transcriptionSource?: InkTranscription['source'];
}

export type IndexedFtsEntry = FtsEntry & { terms: string[] };

function normalize(text: string): string {
  return text.normalize('NFKD').toLowerCase().replace(/\p{M}/gu, '');
}

function tokens(text: string): string[] {
  return [...new Set(normalize(text).match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]|(?:(?![\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}])[\p{L}\p{N}])+/gu) ?? [])];
}

function indexEntry(entry: FtsEntry): IndexedFtsEntry {
  return { ...entry, terms: tokens(`${entry.text}\n${entry.latex ?? ''}`) };
}

function shouldReplace(next: FtsEntry, previous?: FtsEntry): boolean {
  if (!previous) return true;
  if (next.source === 'handwriting' && previous.source === 'handwriting' &&
    next.transcriptionSource !== previous.transcriptionSource) {
    return next.transcriptionSource === 'cloud-vlm';
  }
  return next.updatedAt >= previous.updatedAt;
}

export async function indexFtsEntries(entries: FtsEntry[], db = inkDb): Promise<void> {
  if (!entries.length) return;
  await db.transaction('rw', db.ftsEntries, async () => {
    const previous = await db.ftsEntries.bulkGet(entries.map(({ id }) => id));
    await db.ftsEntries.bulkPut(entries.filter((entry, index) => shouldReplace(entry, previous[index])).map(indexEntry));
  });
}

export async function replaceTargetFts(targetId: CanvasTargetId, source: FtsEntry['source'], entries: FtsEntry[], db = inkDb): Promise<void> {
  await db.transaction('rw', db.ftsEntries, async () => {
    const previousIds = await db.ftsEntries.where('[targetId+source]').equals([targetId, source]).primaryKeys();
    const previous = await db.ftsEntries.bulkGet(previousIds);
    const byId = new Map(previous.filter((entry): entry is IndexedFtsEntry => Boolean(entry)).map((entry) => [entry.id, entry]));
    const currentIds = new Set(entries.map(({ id }) => id));
    await db.ftsEntries.bulkDelete(previousIds.filter((id) => !currentIds.has(String(id))));
    await db.ftsEntries.bulkPut(entries.filter((entry) => {
      const old = byId.get(entry.id);
      return shouldReplace(entry, old) && (!old || JSON.stringify(indexEntry(entry)) !== JSON.stringify(old));
    }).map(indexEntry));
  });
}

export function markdownFtsEntry(note: MarkdownNote): FtsEntry {
  const { id, targetId, content, x, y, width, height, rotation = 0, skew = 0, updatedAt } = note;
  const cos = Math.cos(rotation), sin = Math.sin(rotation);
  const corners = [[0, 0], [width, 0], [0, height], [width, height]].map(([dx, dy]) => {
    const along = dx + dy * Math.tan(skew);
    return { x: x + along * cos - dy * sin, y: y + along * sin + dy * cos };
  });
  const latex = [...content.matchAll(/\$\$([\s\S]+?)\$\$|\$([^$\n]+)\$/g)].map((match) => match[1] ?? match[2]).join('\n');
  return { id: `markdown:${id}`, docId: documentIdForTarget(targetId), targetId, source: 'markdown', text: content, latex,
    bbox: { minX: Math.min(...corners.map((p) => p.x)), minY: Math.min(...corners.map((p) => p.y)),
      maxX: Math.max(...corners.map((p) => p.x)), maxY: Math.max(...corners.map((p) => p.y)) }, updatedAt };
}

export function transcriptionFtsEntry(targetId: CanvasTargetId, transcription: InkTranscription): FtsEntry {
  const { clusterId, bbox, text, latex, updatedAt, source } = transcription;
  return { id: `handwriting:${JSON.stringify([targetId, clusterId])}`, docId: documentIdForTarget(targetId), targetId,
    source: 'handwriting', clusterId, bbox, text, latex: latex ?? undefined, updatedAt, transcriptionSource: source };
}

export function handwritingFtsEntries(targetId: CanvasTargetId, strokes: readonly Stroke[]): FtsEntry[] {
  const byId = new Map(strokes.map((stroke) => [stroke.id, stroke]));
  const clusterIds = new Map<string, string[]>();
  for (const stroke of strokes) {
    if (!stroke.cluster_id) continue;
    const ids = clusterIds.get(stroke.cluster_id);
    if (ids) ids.push(stroke.id);
    else clusterIds.set(stroke.cluster_id, [stroke.id]);
  }
  const fingerprints = new Map<string, { count: number; hash: string }>();
  const fingerprint = (clusterId: string) => {
    const cached = fingerprints.get(clusterId);
    if (cached) return cached;
    const ids = clusterIds.get(clusterId) ?? [];
    const value = { count: ids.length, hash: hashStrokeIds(ids) };
    fingerprints.set(clusterId, value);
    return value;
  };
  const entries = new Map<string, FtsEntry>();
  for (const { transcription, cluster_id } of strokes) {
    if (!transcription || cluster_id !== transcription.clusterId ||
      !(transcription.text?.trim() || transcription.latex?.trim())) continue;
    if (typeof transcription.strokeCount === 'number' && typeof transcription.strokeHash === 'string') {
      const current = fingerprint(cluster_id);
      if (current.count !== transcription.strokeCount || current.hash !== transcription.strokeHash) continue;
    } else if (Array.isArray(transcription.strokeIds) && transcription.strokeIds.some((id) => byId.get(id)?.cluster_id !== cluster_id)) {
      continue;
    }
    const entry = transcriptionFtsEntry(targetId, transcription);
    if (shouldReplace(entry, entries.get(entry.id))) entries.set(entry.id, entry);
  }
  return [...entries.values()];
}

export async function searchFts(query: string, { db = inkDb, docIds, limit = 40, visible }: {
  db?: InkOSDB; docIds?: ReadonlySet<string>; limit?: number; visible?(entry: FtsEntry): boolean;
} = {}): Promise<FtsEntry[]> {
  const terms = tokens(query).sort((a, b) => b.length - a.length);
  if (!terms.length || limit <= 0) return [];
  const phrase = normalize(query.trim());
  const score = (entry: IndexedFtsEntry) => Number(normalize(`${entry.text} ${entry.latex ?? ''}`).includes(phrase));
  const top: Array<{ entry: IndexedFtsEntry; order: number }> = [];
  let order = 0;
  const compare = (a: { entry: IndexedFtsEntry; order: number }, b: { entry: IndexedFtsEntry; order: number }) =>
    score(b.entry) - score(a.entry) || b.entry.updatedAt - a.entry.updatedAt || a.order - b.order;
  await db.ftsEntries.where('terms').startsWith(terms[0]).distinct().each((row) => {
    const currentOrder = order++;
    if ((!docIds || docIds.has(row.docId)) && (!visible || visible(row)) && terms.every((term) => row.terms.some((word) => word.startsWith(term)))) {
      top.push({ entry: row, order: currentOrder });
      top.sort(compare);
      if (top.length > limit) top.pop();
    }
  });
  return top.map(({ entry: { terms: _terms, ...entry } }) => entry);
}
