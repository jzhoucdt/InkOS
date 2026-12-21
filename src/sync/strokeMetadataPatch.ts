import type { Stroke } from '../types/ink';

const strokeMetadataFields = ['cluster_id', 'dirty', 'transcription', 'transcriptionFingerprint', 'updatedAt'] as const;

export function mergeStrokeMetadata(stroke: Stroke, patch: Record<string, unknown>): Stroke {
  const metadata: Record<string, unknown> = {};
  for (const field of strokeMetadataFields) {
    if (Object.prototype.hasOwnProperty.call(patch, field)) metadata[field] = patch[field];
  }
  if (patch.transcription && typeof patch.transcription === 'object' && !Array.isArray(patch.transcription)) {
    const transcription = patch.transcription as Record<string, unknown>;
    metadata.transcription = {
      ...(stroke.transcription ?? {}),
      ...transcription,
      ...(transcription.clusterId === undefined && typeof patch.cluster_id === 'string' ? { clusterId: patch.cluster_id } : {}),
      ...(transcription.updatedAt === undefined && typeof patch.updatedAt === 'number' ? { updatedAt: patch.updatedAt } : {}),
    };
  }
  return { ...stroke, ...metadata } as Stroke;
}

export function strokeMetadataPatchValue(stroke: Stroke): Record<string, unknown> {
  const transcription = stroke.transcription;
  const compactTranscription = transcription && {
    ...transcription,
    ...(transcription.clusterId === stroke.cluster_id ? { clusterId: undefined } : {}),
    ...(transcription.updatedAt === stroke.updatedAt ? { updatedAt: undefined } : {}),
  };
  return {
    id: stroke.id,
    targetId: stroke.targetId,
    updatedAt: stroke.updatedAt,
    cluster_id: stroke.cluster_id,
    dirty: stroke.dirty,
    ...(compactTranscription !== undefined ? { transcription: compactTranscription } : {}),
    ...(stroke.transcriptionFingerprint !== undefined ? { transcriptionFingerprint: stroke.transcriptionFingerprint } : {}),
  };
}

export function isStrokeMetadataOnlyUpdate(previous: Stroke, next: Stroke): boolean {
  const metadata = new Set(['cluster_id', 'dirty', 'transcription', 'transcriptionFingerprint', 'updatedAt']);
  const keys = new Set([...Object.keys(previous), ...Object.keys(next)]);
  for (const key of keys) {
    if (!metadata.has(key) && !Object.is(previous[key as keyof Stroke], next[key as keyof Stroke])) return false;
  }
  return previous.id === next.id && previous.targetId === next.targetId;
}
