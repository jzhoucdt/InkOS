export type SyncCollection = 'documents' | 'folders' | 'strokes' | 'notes' | 'clips' | 'images' | 'docRefs' | 'pageFrames'
  | 'workspaces' | 'spatialLinks' | 'toolPresets' | 'workspaceSnapshots' | 'settings' | 'preferences' | 'sessionState';

export interface SyncVersion {
  documentId?: string;
  key: string;
  timestamp: number;
  opId: string;
  /** 删除墓碑：true 表示该实体已被删除，旧版本不得复活该实体。 */
  deleted?: boolean;
  deviceId?: string;
}

export interface SyncOperation {
  opId: string;
  documentId: string;
  collection: SyncCollection;
  entityId: string;
  action: 'put' | 'delete' | 'patch';
  value?: unknown;
  timestamp: number;
  deviceId?: string;
  authorUserId?: string;
  authorName?: string;
  via?: 'gui' | 'mcp' | 'api';
  batchId?: string;
  baseVersion?: number;
  ownerAccountId?: string | null;
  lastConflict?: { code: string; opId?: string; collection?: string; clientRequestId?: string; attempts?: number; at: number };
}
