import type { WorkspaceResource } from '../types/ink';

export interface VideoResumeRecord {
  currentTime: number;
  duration: number;
  updatedAt: number;
}

const STORAGE_PREFIX = 'inkos:video-resume:v1:';
const MIN_RESUME_SECONDS = 2;
const END_MARGIN_SECONDS = 5;
const END_RATIO_THRESHOLD = 0.98;

export function getVideoResumeKeys(
  workspaceId: string,
  resource: Pick<WorkspaceResource, 'id' | 'blobId' | 'externalSource'>,
): string[] {
  const keys = [`${STORAGE_PREFIX}res:${workspaceId}:${resource.id}`];
  if (resource.blobId) {
    keys.push(`${STORAGE_PREFIX}blob:${resource.blobId}`);
  } else if (resource.externalSource?.provider === 'baidu' && resource.externalSource.fsId) {
    keys.push(`${STORAGE_PREFIX}baidu:${resource.externalSource.fsId}`);
  } else if (resource.externalSource?.provider === 'webdav' && resource.externalSource.path) {
    keys.push(`${STORAGE_PREFIX}webdav:${resource.externalSource.connectionId ?? ''}:${resource.externalSource.path}`);
  }
  return keys;
}

export function isNearVideoEnd(currentTime: number, duration: number): boolean {
  if (!Number.isFinite(currentTime) || !Number.isFinite(duration) || duration <= 0) return false;
  return currentTime >= Math.max(0, duration - END_MARGIN_SECONDS) || (currentTime / duration) >= END_RATIO_THRESHOLD;
}

export function clearVideoResumePosition(keys: readonly string[]): void {
  try {
    for (const key of keys) {
      window.localStorage.removeItem(key);
    }
  } catch {
    // localStorage may be unavailable in restricted contexts.
  }
}

export function saveVideoResumePosition(keys: readonly string[], currentTime: number, duration: number): void {
  if (!Number.isFinite(currentTime) || currentTime < 0) return;
  if (isNearVideoEnd(currentTime, duration)) {
    clearVideoResumePosition(keys);
    return;
  }
  const record: VideoResumeRecord = {
    currentTime,
    duration: Number.isFinite(duration) && duration > 0 ? duration : 0,
    updatedAt: Date.now(),
  };
  const serialized = JSON.stringify(record);
  try {
    for (const key of keys) {
      window.localStorage.setItem(key, serialized);
    }
  } catch {
    // Storage quota or restricted browsing mode.
  }
}

export function readVideoResumePosition(keys: readonly string[], duration: number): number | null {
  for (const key of keys) {
    let raw: string | null = null;
    try {
      raw = window.localStorage.getItem(key);
    } catch {
      return null;
    }
    if (!raw) continue;
    try {
      const parsed = JSON.parse(raw) as Partial<VideoResumeRecord>;
      const saved = parsed.currentTime;
      if (typeof saved !== 'number' || !Number.isFinite(saved) || saved <= MIN_RESUME_SECONDS) continue;
      const effectiveDuration = Number.isFinite(duration) && duration > 0
        ? duration
        : (typeof parsed.duration === 'number' && Number.isFinite(parsed.duration) ? parsed.duration : 0);
      if (effectiveDuration > 0 && isNearVideoEnd(saved, effectiveDuration)) continue;
      return saved;
    } catch {
      continue;
    }
  }
  return null;
}
