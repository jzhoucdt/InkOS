interface PooledVideo {
  video: HTMLVideoElement;
  src: string;
  wasPlaying: boolean;
  currentTime: number;
  playbackRate: number;
  volume: number;
  muted: boolean;
  disposeTimer?: number;
}

const retained = new Map<string, PooledVideo>();
const GRACE_PERIOD_MS = 8_000;

export function createVideoElement(document: Document): HTMLVideoElement {
  const video = document.createElement('video');
  video.playsInline = true;
  video.preload = 'metadata';
  video.crossOrigin = 'anonymous';
  return video;
}

export function clearVideoElementSource(video: HTMLVideoElement) {
  if (!video.paused) video.pause();
  if (video.hasAttribute('src')) {
    video.removeAttribute('src');
    video.load();
  }
}

export function acquireVideoElement(key: string, document: Document): PooledVideo {
  const pooled = retained.get(key);
  if (pooled) {
    retained.delete(key);
    window.clearTimeout(pooled.disposeTimer);
    pooled.disposeTimer = undefined;
    return pooled;
  }
  return {
    video: createVideoElement(document),
    src: '',
    wasPlaying: false,
    currentTime: 0,
    playbackRate: 1,
    volume: 1,
    muted: false,
  };
}

export function releaseVideoElement(key: string, pooled: PooledVideo) {
  const { video } = pooled;
  pooled.wasPlaying = !video.paused && !video.ended;
  if (pooled.wasPlaying) video.pause();
  pooled.currentTime = video.currentTime;
  pooled.playbackRate = video.playbackRate;
  pooled.volume = video.volume;
  pooled.muted = video.muted;
  video.remove();

  // Two visible copies own separate elements. Only the latest detached copy waits here.
  const displaced = retained.get(key);
  if (displaced) {
    window.clearTimeout(displaced.disposeTimer);
    clearVideoElementSource(displaced.video);
  }
  retained.set(key, pooled);
  pooled.disposeTimer = window.setTimeout(() => {
    retained.delete(key);
    clearVideoElementSource(video);
  }, GRACE_PERIOD_MS);
}
