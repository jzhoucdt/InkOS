import { hasLegacyTranscriptionStrokeIds, stripLegacyTranscriptionStrokeIds } from '../engine/transcriptionFingerprint';
import { normalizePageFrame } from '../store/pageFrames';
import type { CanvasPageFrame, Stroke } from '../types/ink';
import type { SyncOperation } from './syncClient';

function isStrokePut<T extends SyncOperation>(operation: T): operation is T & { value: Stroke } {
  return operation.collection === 'strokes' && operation.action === 'put' &&
    !!operation.value && typeof operation.value === 'object';
}

export function hasLegacyStrokeIdsInSyncOp(operation: SyncOperation): boolean {
  return isStrokePut(operation) && hasLegacyTranscriptionStrokeIds(operation.value);
}

export function stripSyncOperationLegacyPayload<T extends SyncOperation>(operation: T): T {
  const { collection, action, value: incoming } = operation;
  if (collection === 'pageFrames' && action === 'put' && incoming && typeof incoming === 'object' && !Array.isArray(incoming)) {
    // Keep page-frame operations reference-only at storage and wire boundaries.
    return { ...operation, value: normalizePageFrame(incoming as CanvasPageFrame) };
  }
  if (!isStrokePut(operation)) return operation;
  const value = stripLegacyTranscriptionStrokeIds(operation.value);
  return value === operation.value ? operation : { ...operation, value };
}
