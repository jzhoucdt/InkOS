import type { StudyWorkspaceConfig } from '../types/ink';

export type StoredPdfImportMode = NonNullable<StudyWorkspaceConfig['mode']>;

/**
 * Centralized registry of UI-owned localStorage keys.
 * Key names are preserved verbatim to maintain backward compatibility with persisted user state.
 */
export const UI_STORAGE_KEYS = {
  pdfImportMode: 'inkos.shelf.pdfImportMode',
  shareNickname: 'inkos-share-nickname',
  penWheelAnchor: 'inkos.radialPenWheel.position.v1',
  collapsedFolders: 'inkos.library.collapsedFolders.v1',
  welcomeDismissed: 'folven-canvas-welcome-dismissed',
  clipboardMirror: 'inkos-clipboard-v1',
  videoResumePrefix: 'inkos:video-resume:v1:',
  lastServerUrl: 'inkos-last-server-url',
} as const;

function getStorage(): Storage | null {
  try {
    return typeof window !== 'undefined' && window.localStorage ? window.localStorage : globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

export function readStorageString(key: string): string | null {
  try {
    return getStorage()?.getItem(key) ?? null;
  } catch {
    return null;
  }
}

export function writeStorageString(key: string, value: string): boolean {
  try {
    const storage = getStorage();
    if (!storage) return false;
    storage.setItem(key, value);
    return true;
  } catch {
    return false;
  }
}

export function removeStorageKey(key: string): boolean {
  try {
    const storage = getStorage();
    if (!storage) return false;
    storage.removeItem(key);
    return true;
  } catch {
    return false;
  }
}

export function readPdfImportMode(): StoredPdfImportMode | undefined {
  const value = readStorageString(UI_STORAGE_KEYS.pdfImportMode);
  if (value === 'workspace' || value === 'quick-pdf') return value;
  return undefined;
}

export function writePdfImportMode(mode?: StoredPdfImportMode): boolean {
  return mode
    ? writeStorageString(UI_STORAGE_KEYS.pdfImportMode, mode)
    : removeStorageKey(UI_STORAGE_KEYS.pdfImportMode);
}

export function readShareNickname(): string {
  return readStorageString(UI_STORAGE_KEYS.shareNickname) ?? '';
}

export function writeShareNickname(nickname: string): boolean {
  return writeStorageString(UI_STORAGE_KEYS.shareNickname, nickname);
}

export function readPenWheelAnchorRaw(): string | null {
  return readStorageString(UI_STORAGE_KEYS.penWheelAnchor);
}

export function writePenWheelAnchorRaw(serialized: string | null): boolean {
  return serialized === null
    ? removeStorageKey(UI_STORAGE_KEYS.penWheelAnchor)
    : writeStorageString(UI_STORAGE_KEYS.penWheelAnchor, serialized);
}

export function readCollapsedFolderIds(): Set<string> {
  try {
    const raw = readStorageString(UI_STORAGE_KEYS.collapsedFolders);
    const value: unknown = JSON.parse(raw ?? '[]');
    return new Set(Array.isArray(value) ? value.filter((id): id is string => typeof id === 'string') : []);
  } catch {
    return new Set();
  }
}

export function writeCollapsedFolderIds(ids: Iterable<string>): boolean {
  try {
    return writeStorageString(UI_STORAGE_KEYS.collapsedFolders, JSON.stringify([...ids]));
  } catch {
    return false;
  }
}

export function readWelcomeDismissed(): boolean {
  return readStorageString(UI_STORAGE_KEYS.welcomeDismissed) === 'true';
}

export function writeWelcomeDismissed(dismissed: boolean): boolean {
  return dismissed
    ? writeStorageString(UI_STORAGE_KEYS.welcomeDismissed, 'true')
    : removeStorageKey(UI_STORAGE_KEYS.welcomeDismissed);
}

export function readClipboardMirror(): string | null {
  return readStorageString(UI_STORAGE_KEYS.clipboardMirror);
}

export function writeClipboardMirror(serialized: string): boolean {
  return writeStorageString(UI_STORAGE_KEYS.clipboardMirror, serialized);
}

export function readLastServerUrl(): string | undefined {
  return readStorageString(UI_STORAGE_KEYS.lastServerUrl)?.trim() || undefined;
}

export function writeLastServerUrl(serverUrl: string): boolean {
  return writeStorageString(UI_STORAGE_KEYS.lastServerUrl, serverUrl);
}

export function readVideoResumeRaw(key: string): string | null {
  return readStorageString(key);
}

export function writeVideoResumeRaw(keys: readonly string[], serialized: string): boolean {
  try {
    const storage = getStorage();
    if (!storage) return false;
    for (const key of keys) {
      storage.setItem(key, serialized);
    }
    return true;
  } catch {
    return false;
  }
}

export function removeVideoResumeKeys(keys: readonly string[]): boolean {
  try {
    const storage = getStorage();
    if (!storage) return false;
    for (const key of keys) {
      storage.removeItem(key);
    }
    return true;
  } catch {
    return false;
  }
}

/** Clear all registered static UI storage keys and prefixed video resume keys. */
export function clearRegisteredUiStorage(): void {
  const storage = getStorage();
  if (!storage) return;
  try {
    storage.removeItem(UI_STORAGE_KEYS.pdfImportMode);
    storage.removeItem(UI_STORAGE_KEYS.shareNickname);
    storage.removeItem(UI_STORAGE_KEYS.penWheelAnchor);
    storage.removeItem(UI_STORAGE_KEYS.collapsedFolders);
    storage.removeItem(UI_STORAGE_KEYS.welcomeDismissed);
    storage.removeItem(UI_STORAGE_KEYS.clipboardMirror);
    storage.removeItem(UI_STORAGE_KEYS.lastServerUrl);
    const dynamicKeys: string[] = [];
    for (let i = 0; i < storage.length; i++) {
      const key = storage.key(i);
      if (key?.startsWith(UI_STORAGE_KEYS.videoResumePrefix)) {
        dynamicKeys.push(key);
      }
    }
    for (const key of dynamicKeys) {
      storage.removeItem(key);
    }
  } catch {
    // Storage cleanup is best-effort in restricted contexts.
  }
}
