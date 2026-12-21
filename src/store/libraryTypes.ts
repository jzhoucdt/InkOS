import type { CanvasTargetId, InkDocument, StudyWorkspaceConfig, WorkspaceResource, WorkspaceResourceGroup } from '../types/ink';

export type PaperTarget = 'board' | 'scratchpad';

export interface WorkspaceStructureSnapshot {
  mode?: StudyWorkspaceConfig['mode'];
  resources: WorkspaceResource[];
  groups: WorkspaceResourceGroup[];
  removedLegacyTargets?: CanvasTargetId[];
  rootSource?: Pick<InkDocument, 'kind' | 'sourceSha256' | 'pageCount' | 'virtualPages' | 'hiddenPages'>;
  detachedSourceSha256?: string;
  dock?: Pick<StudyWorkspaceConfig, 'dockRoot' | 'activeGroupId' | 'focusedDocId'>;
}

export interface WorkspaceChildTrashEdit {
  docId: string;
  before: number | null;
  after: number | null;
}

export interface WorkspaceChildTrash {
  docId: string;
  trashedAt: number | null;
}
