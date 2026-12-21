import type { BBox, CanvasTargetId, InkTranscription } from '../types/ink';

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
