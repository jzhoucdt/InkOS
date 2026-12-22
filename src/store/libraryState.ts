import type { Folder, InkDocument, MathAutoMode, ReadingState, WorkspaceSettings } from '../types/ink';

export interface WorkspaceSession {
  openTabIds: string[];
  activeTabId: string | null;
  recentIds: string[];
}

export interface LibraryState extends WorkspaceSession {
  documents: InkDocument[];
  folders: Folder[];
  libraryReady: boolean;
}

export const initialLibrary: LibraryState = {
  documents: [],
  folders: [],
  openTabIds: [],
  activeTabId: null,
  recentIds: [],
  libraryReady: false,
};

export const defaultReadingState: ReadingState = {
  page: 1, scrollY: 0, zoom: 1, cameraX: 0, cameraY: 0,
  scratchpadOpen: false, scratchpadSplitRatio: 0.34,
};

export const defaultWorkspaceSettings: WorkspaceSettings = {
  syncMode: 'local', defaultSyncMode: 'cloud', startupBehavior: 'restore_last',
  onDemandCacheMaxBytes: 2 * 1024 * 1024 * 1024, onDemandCacheTtlDays: 14,
  handedness: 'right', thumbnailConcurrency: 3, syncEnabled: false,
  wheelZoomSensitivity: 'normal', copyWithPaperBackground: true, singleKeyShortcutsEnabled: true,
  minimizeToTray: true,
  serverUrl: '', authToken: '', snapshotInterval: 30, ocrProvider: 'disabled', mathAutoEval: true,
  mathAutoMode: 'silent-suggest', mathResultFormat: 'exact', autoLearnHandwriting: true,
};

export function resolveMathAutoMode(settings: Pick<WorkspaceSettings, 'mathAutoEval' | 'mathAutoMode'>): MathAutoMode {
  if (settings.mathAutoMode === 'silent-suggest' || settings.mathAutoMode === 'off' || settings.mathAutoMode === 'always') {
    return settings.mathAutoMode;
  }
  return settings.mathAutoEval === false ? 'off' : 'silent-suggest';
}
