import type { InkTranscription, Stroke } from '../types/ink';

/** Return a compact, order-independent fingerprint for a cluster's stroke IDs. */
export function hashStrokeIds(ids: readonly string[]): string {
  const sorted = [...new Set(ids)].sort();
  const bytes = new TextEncoder().encode(sorted.join('\0'));
  let first = 0x811c9dc5;
  let second = 0x9e3779b1;
  for (const byte of bytes) {
    first = Math.imul(first ^ byte, 0x01000193);
    second = Math.imul(second ^ byte, 0x01000193);
  }
  return `${(first >>> 0).toString(16).padStart(8, '0')}${(second >>> 0).toString(16).padStart(8, '0')}`;
}

export function sanitizeInkTranscription(transcription: InkTranscription): InkTranscription {
  if (!('strokeIds' in transcription)) return transcription;
  const sanitized = { ...transcription };
  delete sanitized.strokeIds;
  const { strokeIds, strokeCount, strokeHash } = transcription;
  if (Array.isArray(strokeIds) && (typeof strokeCount !== 'number' || typeof strokeHash !== 'string')) {
    const ids = new Set(strokeIds);
    sanitized.strokeCount ??= ids.size;
    sanitized.strokeHash ??= hashStrokeIds([...ids]);
  }
  return sanitized;
}

export function hasLegacyTranscriptionStrokeIds(stroke: Pick<Stroke, 'transcription'>): boolean {
  return !!stroke.transcription && typeof stroke.transcription === 'object' && 'strokeIds' in stroke.transcription;
}

export function stripLegacyTranscriptionStrokeIds<T extends Stroke>(stroke: T): T {
  if (!stroke.transcription || !hasLegacyTranscriptionStrokeIds(stroke)) return stroke;
  return { ...stroke, transcription: sanitizeInkTranscription(stroke.transcription) };
}
