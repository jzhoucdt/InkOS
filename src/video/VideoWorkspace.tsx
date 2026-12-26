import { ArrowUpRight, Camera, Cloud, CloudOff, Download, LoaderCircle, Maximize, Minimize, MonitorPlay, Pause, Play, Repeat2,
  RotateCcw, SkipBack, SkipForward, Volume2, VolumeX, X } from 'lucide-react';
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent } from 'react';
import { allowsSingleKeyShortcuts, isEditing, isShortcutBlocked } from '../canvas/canvasInteraction';
import { suiteConfig } from '../config/suiteConfig';
import { buildDesktopDeepLinkUrl } from '../runtime/deepLink';
import { openExternalUrl } from '../runtime/externalUrl';
import { isTauriDesktopRuntime } from '../runtime/windowManager';
import { routeToPathname } from '../runtime/urlRouter';
import { getGuestShareAuthHeaders, useCollabStore } from '../store/collabStore';
import { captureResourceAnchor, useResourceJump, type ResourcePaneProps } from '../store/resourceAnchors';
import { formatMediaTime } from '../store/spatialLinks';
import { useInkStore } from '../store/useInkStore';
import { ExternalDriveError } from '../sync/externalDriveClient';
import { LiquidPillButton } from '../ui/glass/LiquidPillButton';
import { LiquidSelect } from '../ui/glass/LiquidSelect';
import { LiquidSurface } from '../ui/glass/LiquidSurface';
import { acquireVideoElement, clearVideoElementSource, createVideoElement, releaseVideoElement } from './videoElementPool';
import { createExternalVideoRangeSource, createVideoRangeSource } from './videoRangeSource';
import { readVideoAutoplayPreference, subscribeVideoAutoplayPreference, writeVideoAutoplayPreference } from './videoAutoplayPreference';
import { readVideoVolumePreference, writeVideoVolumePreference } from './videoVolumePreference';
import {
  clearVideoResumePosition, getVideoResumeKeys, isNearVideoEnd, readVideoResumePosition, saveVideoResumePosition,
} from './videoResumeMemory';
import type { WorkspaceVideoEntry } from './workspaceVideoPlaylist';
import './videoWorkspace.css';

const rates = [0.5, 0.75, 1, 1.25, 1.5, 2, 2.5, 3].map((value) => ({
  value: String(value), label: (Number.isInteger(value) ? value.toFixed(1) : value) + '×',
}));
const AUTO_HIDE_MS = 2500;
const OSD_DURATION_MS = 800;
const OSD_FADE_MS = 180;
const mediaEvents = [
  'loadstart', 'loadedmetadata', 'loadeddata', 'durationchange', 'canplay', 'canplaythrough', 'progress', 'timeupdate', 'seeking', 'seeked',
  'play', 'playing', 'pause', 'ended', 'ratechange', 'volumechange', 'error', 'stalled', 'waiting', 'click',
];

const videoCopy = {
  zh: {
    previous: '上一集', next: '下一集', autoplay: '自动连播', playNow: '立即播放', cancel: '取消',
    resolving: '正在解析网盘播放流…', buffering: '正在缓冲视频…', reconnecting: '正在重连播放流…',
    countdown: (seconds: number, title: string) => `${seconds} 秒后播放下一集：${title}`,
  },
  en: {
    previous: 'Previous episode', next: 'Next episode', autoplay: 'Autoplay next', playNow: 'Play now', cancel: 'Cancel',
    resolving: 'Resolving cloud playback stream…', buffering: 'Buffering video…', reconnecting: 'Reconnecting playback stream…',
    countdown: (seconds: number, title: string) => `Next episode in ${seconds}s: ${title}`,
  },
};

const videoOsdCopy = {
  zh: {
    backward: '-5s', forward: '+5s', volume: (value: number) => `音量 ${value}%`,
    muted: '已静音', unmuted: (value: number) => `取消静音 · ${value}%`, playing: '播放', paused: '暂停',
  },
  en: {
    backward: '-5s', forward: '+5s', volume: (value: number) => `Volume ${value}%`,
    muted: 'Muted', unmuted: (value: number) => `Unmuted · ${value}%`, playing: 'Play', paused: 'Pause',
  },
};

type LoadingStage = 'resolving' | 'buffering' | 'reconnecting';

export interface VideoNavigation {
  previous: WorkspaceVideoEntry | null;
  next: WorkspaceVideoEntry | null;
  nextPending?: boolean;
  select(entry: WorkspaceVideoEntry): void;
}

type VideoWorkspaceProps = ResourcePaneProps & { navigation?: VideoNavigation; onAutoplayHandled?: () => void };

export function playbackConfig() {
  const shareHeaders = getGuestShareAuthHeaders();
  if (shareHeaders) return { serverUrl: useCollabStore.getState().serverUrl, shareHeaders };
  const { serverUrl, syncEnabled, authToken, accountId } = useInkStore.getState().workspaceSettings;
  if (syncEnabled && serverUrl.trim() && (!suiteConfig.cloud?.enabled || authToken)) {
    return { serverUrl, authToken, accountId };
  }
}

async function captureFrame(video: HTMLVideoElement): Promise<Blob | undefined> {
  if (!video.videoWidth || !video.videoHeight) return;
  const frame = document.createElement('canvas');
  frame.width = video.videoWidth;
  frame.height = video.videoHeight;
  try {
    const context = frame.getContext('2d');
    if (!context) return;
    context.drawImage(video, 0, 0);
    return await new Promise<Blob | undefined>((resolve) => frame.toBlob((blob) => resolve(blob ?? undefined)));
  } catch {
    // Cross-origin media may allow playback but deny pixel access. Keep the time anchor.
    return undefined;
  }
}

function desktopVideoLink(workspaceId: string, resourceId: string) {
  const path = routeToPathname({ kind: 'workspace', workspaceId });
  const serverUrl = useInkStore.getState().workspaceSettings.serverUrl;
  const base = new URL(serverUrl.trim() || window.location.origin, window.location.href);
  const target = new URL(path, base.origin);
  target.searchParams.set('resource', resourceId);
  return buildDesktopDeepLinkUrl(target.href);
}

export function VideoWorkspace(props: VideoWorkspaceProps) {
  const { workspaceId, resource } = props;
  const guest = useCollabStore((state) => state.mode === 'guest') || Boolean(getGuestShareAuthHeaders());
  if (resource.externalSource && guest) {
    return <section data-video-resource={resource.id} className="video-workspace video-workspace-private" aria-label={resource.label}>
      <div className="video-screen">
        <LiquidSurface as="aside" tier="modal" className="video-source-notice" role="note">
          <CloudOff aria-hidden="true" />
          <span>该视频来自所有者私有外部云盘，未随分享同步；您的笔记与截帧引用可正常查看</span>
        </LiquidSurface>
      </div>
    </section>;
  }
  const poolKey = `${workspaceId}:${resource.id}`;
  return <VideoPlayer key={poolKey} poolKey={poolKey} {...props} />;
}

function VideoPlayer({ workspaceId, paneId, resource, readOnly, getCanvasCenter, poolKey, navigation,
  onAutoplayHandled }: VideoWorkspaceProps & { poolKey: string }) {
  const workspace = useRef<HTMLElement>(null);
  const host = useRef<HTMLDivElement>(null);
  const controls = useRef<HTMLElement>(null);
  const player = useRef<HTMLVideoElement | null>(null);
  const pooled = useRef<ReturnType<typeof acquireVideoElement> | null>(null);
  const standby = useRef<HTMLVideoElement | null>(null);
  const mediaListener = useRef<(event: Event) => void>(undefined);
  const stream = useRef<ReturnType<typeof createExternalVideoRangeSource> | ReturnType<typeof createVideoRangeSource> | null>(null);
  const pendingJump = useRef<number | undefined>(undefined);
  const resumeApplied = useRef(false);
  const recoveryTime = useRef<number | null>(null);
  const pausedAtRef = useRef<number | null>(null);
  const playbackIntended = useRef(false);
  const probingVideo = useRef<HTMLVideoElement | null>(null);
  const autoplayPending = useRef(false);
  const awaitingNextEpisode = useRef(false);
  const countdownTimers = useRef<{ update: number; finish: number } | null>(null);
  const nextVideo = useRef(navigation);
  nextVideo.current = navigation;
  const recoveryAttempts = useRef(0);
  const recoveryPromise = useRef<Promise<void> | null>(null);
  const stallTimer = useRef<number | undefined>(undefined);
  const stablePlaybackTimer = useRef<number | undefined>(undefined);
  const recoverySequence = useRef(0);
  const lastValidTime = useRef(0);
  const lastSavedAt = useRef(0);
  const lastPosition = useRef<{ currentTime: number; duration: number; ended: boolean }>({
    currentTime: 0, duration: 0, ended: false,
  });
  const [hasSource, setHasSource] = useState(false);
  const [retry, setRetry] = useState(0);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState<{ stage: LoadingStage; visible: boolean }>({
    stage: resource.externalSource ? 'resolving' : 'buffering', visible: true,
  });
  const autoplayEnabled = useSyncExternalStore(subscribeVideoAutoplayPreference, readVideoAutoplayPreference, () => true);
  const [countdown, setCountdown] = useState<{ seconds: number; video: WorkspaceVideoEntry } | null>(null);
  const [desktopRequired, setDesktopRequired] = useState(false);
  const [feedback, setFeedback] = useState('');
  const [resumeToast, setResumeToast] = useState<number | null>(null);
  const [capturing, setCapturing] = useState(false);
  const [playing, setPlaying] = useState(false);
  const [osd, setOsd] = useState<{ message: string; fading: boolean } | null>(null);
  const [time, setTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [buffered, setBuffered] = useState<{ start: number; end: number }[]>([]);
  const [volume, setVolume] = useState(readVideoVolumePreference);
  const [muted, setMuted] = useState(false);
  const [rate, setRate] = useState(1);
  const [a, setA] = useState<number>();
  const [b, setB] = useState<number>();
  const [loop, setLoop] = useState(false);
  const [controlsHidden, setControlsHidden] = useState(false);
  const [overlayHovered, setOverlayHovered] = useState(false);
  const [scrubbing, setScrubbing] = useState(false);
  const [speedOpen, setSpeedOpen] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);
  const fullscreenRef = useRef(false);
  fullscreenRef.current = fullscreen;
  const tauriFullscreen = useRef(false);
  const controlsTimer = useRef<number | undefined>(undefined);
  const osdFadeTimer = useRef<number | undefined>(undefined);
  const osdRemoveTimer = useRef<number | undefined>(undefined);
  const handoffTitle = useId();
  const copy = /^en\b/i.test(document.documentElement.lang || navigator.language) ? videoCopy.en : videoCopy.zh;
  const osdCopy = /^en\b/i.test(document.documentElement.lang || navigator.language) ? videoOsdCopy.en : videoOsdCopy.zh;

  const showLoading = useCallback((stage: LoadingStage) => {
    setLoading((current) => current.stage === stage && current.visible ? current : { stage, visible: true });
  }, []);

  const clearLoading = useCallback(() => {
    setLoading((current) => current.visible ? { ...current, visible: false } : current);
  }, []);

  const showOsd = useCallback((message: string) => {
    if (error || desktopRequired) return;
    window.clearTimeout(osdFadeTimer.current);
    window.clearTimeout(osdRemoveTimer.current);
    setOsd({ message, fading: false });
    osdFadeTimer.current = window.setTimeout(() => {
      setOsd((current) => current ? { ...current, fading: true } : null);
    }, OSD_DURATION_MS - OSD_FADE_MS);
    osdRemoveTimer.current = window.setTimeout(() => setOsd(null), OSD_DURATION_MS);
  }, [desktopRequired, error]);

  useEffect(() => () => {
    window.clearTimeout(osdFadeTimer.current);
    window.clearTimeout(osdRemoveTimer.current);
  }, []);

  function showBuffering() {
    setLoading((current) => current.visible && current.stage === 'reconnecting' ? current : { stage: 'buffering', visible: true });
  }

  const clearCountdownTimers = useCallback(() => {
    const timers = countdownTimers.current;
    if (!timers) return;
    window.clearInterval(timers.update);
    window.clearTimeout(timers.finish);
    countdownTimers.current = null;
  }, []);

  const cancelCountdown = useCallback(() => {
    awaitingNextEpisode.current = false;
    clearCountdownTimers();
    setCountdown(null);
  }, [clearCountdownTimers]);

  useLayoutEffect(() => clearCountdownTimers, [clearCountdownTimers]);

  function selectEpisode(video: WorkspaceVideoEntry) {
    cancelCountdown();
    navigation?.select(video);
  }

  const startCountdown = useCallback(() => {
    const upcoming = navigation?.next;
    if (!autoplayEnabled || error || desktopRequired || countdownTimers.current) return;
    awaitingNextEpisode.current = !upcoming && Boolean(navigation?.nextPending);
    if (!upcoming) return;
    const deadline = Date.now() + 3000;
    setCountdown({ seconds: 3, video: upcoming });
    const update = window.setInterval(() => {
      const seconds = Math.max(1, Math.ceil((deadline - Date.now()) / 1000));
      setCountdown({ seconds, video: upcoming });
    }, 1000);
    const finish = window.setTimeout(() => {
      cancelCountdown();
      const current = nextVideo.current;
      if (current?.next?.key === upcoming.key && readVideoAutoplayPreference()) current.select(current.next);
    }, 3000);
    countdownTimers.current = { update, finish };
  }, [autoplayEnabled, cancelCountdown, desktopRequired, error, navigation?.next, navigation?.nextPending]);

  useLayoutEffect(() => {
    if (!autoplayEnabled || error || desktopRequired || (countdown && navigation?.next?.key !== countdown.video.key)) {
      cancelCountdown();
    } else if (awaitingNextEpisode.current) startCountdown();
  }, [autoplayEnabled, cancelCountdown, countdown, desktopRequired, error, navigation?.next?.key, startCountdown]);
  const exitFullscreen = useCallback(async () => {
    if (document.fullscreenElement || (document as Document & { webkitFullscreenElement?: Element }).webkitFullscreenElement) {
      try {
        if (document.exitFullscreen) await document.exitFullscreen();
        else await (document as Document & { webkitExitFullscreen?: () => Promise<void> }).webkitExitFullscreen?.();
      } catch { /* Keep the current fullscreen state if the platform rejects the request. */ }
    }
    const video = player.current as (HTMLVideoElement & { webkitDisplayingFullscreen?: boolean; webkitExitFullscreen?: () => void }) | null;
    if (video?.webkitDisplayingFullscreen) video.webkitExitFullscreen?.();
    if (tauriFullscreen.current) {
      try {
        const { getCurrentWindow } = await import('@tauri-apps/api/window');
        await getCurrentWindow().setFullscreen(false);
      } catch { /* The browser fallback remains available when Tauri is unavailable. */ }
      tauriFullscreen.current = false;
    }
    setFullscreen(false);
  }, []);
  const enterFullscreen = useCallback(async () => {
    const section = workspace.current;
    if (!section) return;
    try {
      if (section.requestFullscreen) {
        await section.requestFullscreen();
        return;
      }
      const webkitRequest = (section as HTMLElement & { webkitRequestFullscreen?: () => Promise<void> }).webkitRequestFullscreen;
      if (webkitRequest) {
        await webkitRequest.call(section);
        return;
      }
    } catch { /* Try the native window or video element fallback below. */ }
    if (isTauriDesktopRuntime()) {
      try {
        const { getCurrentWindow } = await import('@tauri-apps/api/window');
        await getCurrentWindow().setFullscreen(true);
        tauriFullscreen.current = true;
        setFullscreen(true);
        return;
      } catch { /* Fall through to Safari's media fullscreen support. */ }
    }
    const video = player.current as (HTMLVideoElement & { webkitEnterFullscreen?: () => void }) | null;
    if (video?.webkitEnterFullscreen) {
      video.webkitEnterFullscreen();
      setFullscreen(true);
    }
  }, []);
  const toggleFullscreen = useCallback(() => {
    if (fullscreen) void exitFullscreen();
    else void enterFullscreen();
  }, [enterFullscreen, exitFullscreen, fullscreen]);
  const { provider, fsId, path, connectionId } = resource.externalSource ?? {};
  const resumeKeys = useMemo(
    () => getVideoResumeKeys(workspaceId, {
      id: resource.id,
      blobId: resource.blobId,
      externalSource: provider ? { provider, fsId, path: path ?? '', connectionId } : undefined,
    }),
    [workspaceId, resource.id, resource.blobId, provider, fsId, path, connectionId],
  );
  const externalError = provider === 'baidu'
    ? '百度网盘授权已失效或已断开，请重新连接' : 'WebDAV 连接异常，请检查云盘配置';

  const persistPosition = useCallback((currentTime: number, totalDuration: number, force = false) => {
    if (!Number.isFinite(currentTime) || currentTime < 0) return;
    if (currentTime === 0 && lastValidTime.current > 0) return;
    if (currentTime > 0) lastValidTime.current = currentTime;
    const validDuration = Number.isFinite(totalDuration) && totalDuration > 0 ? totalDuration : 0;
    if (isNearVideoEnd(currentTime, validDuration)) {
      lastPosition.current = { currentTime: 0, duration: validDuration, ended: true };
      lastSavedAt.current = Date.now();
      clearVideoResumePosition(resumeKeys);
      return;
    }
    lastPosition.current = { currentTime, duration: validDuration, ended: false };
    const now = Date.now();
    if (!force && now - lastSavedAt.current < 3000) return;
    lastSavedAt.current = now;
    saveVideoResumePosition(resumeKeys, currentTime, validDuration);
  }, [resumeKeys]);

  const captureResumeTime = useCallback(() => {
    const video = player.current;
    const currentTime = video && Number.isFinite(video.currentTime) && video.currentTime > 0
      ? video.currentTime
      : lastValidTime.current || lastPosition.current.currentTime;
    const totalDuration = video && Number.isFinite(video.duration) ? video.duration : lastPosition.current.duration;
    if (currentTime > 0) {
      recoveryTime.current = currentTime;
      persistPosition(currentTime, totalDuration, true);
    }
    return currentTime;
  }, [persistPosition]);

  useEffect(() => {
    if (!playing) return;
    const timer = window.setInterval(() => {
      const video = player.current;
      if (video && video.currentTime > 0) persistPosition(video.currentTime, video.duration, true);
    }, 3000);
    return () => window.clearInterval(timer);
  }, [persistPosition, playing]);

  useEffect(() => {
    const flush = () => {
      const video = player.current;
      if (video && Number.isFinite(video.currentTime)) {
        if (video.ended || isNearVideoEnd(video.currentTime, video.duration)) {
          clearVideoResumePosition(resumeKeys);
        } else if (video.currentTime > 0) {
          saveVideoResumePosition(resumeKeys, video.currentTime, video.duration);
        } else if (lastValidTime.current > 0) {
          saveVideoResumePosition(resumeKeys, lastValidTime.current, lastPosition.current.duration);
        }
        return;
      }
      const snapshot = lastPosition.current;
      if (snapshot.ended) clearVideoResumePosition(resumeKeys);
      else if (snapshot.currentTime > 0) saveVideoResumePosition(resumeKeys, snapshot.currentTime, snapshot.duration);
    };
    window.addEventListener('beforeunload', flush);
    return () => {
      window.removeEventListener('beforeunload', flush);
      flush();
    };
  }, [resumeKeys]);

  useEffect(() => {
    let disposed = false;
    const onError = (reason: unknown) => {
      if (disposed) return;
      if (reason instanceof ExternalDriveError) {
        if (provider === 'baidu' && reason.code === 'DESKTOP_REQUIRED') {
          showDesktopHandoff();
          return;
        }
        if (reason.code === 'DESKTOP_DIRECT_LINK' || reason.code === 'DESKTOP_DIRECT_STREAM') {
          setError(reason.message);
          return;
        }
      }
      setError(provider ? externalError : '无法载入视频，请检查同步连接');
    };
    const source = provider
      ? createExternalVideoRangeSource({ provider, fsId, path: path ?? '', connectionId }, offerSource, onError, poolKey)
      : createVideoRangeSource(resource.blobId ?? '', playbackConfig(), offerSource, resource.mimeType, workspaceId);
    stream.current = source;
    void source.ready.catch(onError);
    return () => {
      disposed = true;
      source.dispose();
      if (stream.current === source) stream.current = null;
    };
  }, [provider, fsId, path, connectionId, externalError, poolKey, resource.blobId, resource.mimeType, retry, workspaceId]);

  useEffect(() => {
    if (!feedback) return;
    const timer = window.setTimeout(() => setFeedback(''), 3200);
    return () => window.clearTimeout(timer);
  }, [feedback]);

  useEffect(() => {
    if (resumeToast === null) return;
    const timer = window.setTimeout(() => setResumeToast(null), 6000);
    return () => window.clearTimeout(timer);
  }, [resumeToast]);

  const play = useCallback(async (video: HTMLVideoElement) => {
    cancelCountdown();
    autoplayPending.current = false;
    const streamHandle = stream.current;
    const pausedLongEnough = pausedAtRef.current !== null && Date.now() - pausedAtRef.current >= 60_000;
    const nearExpiry = streamHandle?.expiresAt !== undefined && streamHandle.expiresAt - Date.now() <= 60_000;
    if ((pausedLongEnough || nearExpiry) && streamHandle?.forceRenew) {
      if (recoveryPromise.current) await recoveryPromise.current.catch(() => undefined);
      else {
        showLoading('reconnecting');
        const currentTime = video.currentTime;
        const renewal = streamHandle.forceRenew();
        recoveryPromise.current = renewal;
        try { await renewal; } catch { /* Playback recovery handles renewal failures. */ }
        finally { if (recoveryPromise.current === renewal) recoveryPromise.current = null; }
        if (currentTime > 0 && video.currentTime === 0) video.currentTime = currentTime;
      }
    }
    if (video !== player.current) return;
    void video.play().then(() => { pausedAtRef.current = null; }).catch(() => {
      if (video === player.current) {
        if (video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA && !video.seeking) clearLoading();
        setFeedback('请点击播放继续');
      }
    });
  }, [cancelCountdown, clearLoading, showLoading]);

  const tryAutoplay = useCallback((video: HTMLVideoElement) => {
    if (!autoplayPending.current || !video.hasAttribute('src') || video.readyState < HTMLMediaElement.HAVE_FUTURE_DATA) return;
    autoplayPending.current = false;
    if (video.paused) void play(video);
  }, [play]);

  async function recoverPlayback(video: HTMLVideoElement) {
    if (video !== player.current || recoveryPromise.current) return recoveryPromise.current ?? undefined;
    if (recoveryAttempts.current >= 2) {
      setError(provider ? externalError : '视频连接已断开，请重试');
      return;
    }
    recoveryAttempts.current += 1;
    showLoading('reconnecting');
    const wasPlaying = playbackIntended.current || (!video.paused && !video.ended);
    const currentTime = video.currentTime > 0 ? video.currentTime : lastValidTime.current;
    captureResumeTime();
    const source = stream.current;
    const run = (async () => {
      try {
        await source?.forceRenew?.();
        if (video !== player.current) return;
        const renewedVideo = standby.current;
        const currentSrc = renewedVideo?.getAttribute('src') ?? renewedVideo?.src ?? video.getAttribute('src') ?? video.src;
        if (!currentSrc) throw new Error('Missing video source');
        dropStandby();
        const url = new URL(currentSrc, window.location.href);
        url.searchParams.set('r', String(++recoverySequence.current));
        const restored = () => {
          if (video !== player.current) return;
          if (currentTime > 0 && Number.isFinite(video.duration) && currentTime < video.duration) {
            video.currentTime = currentTime;
            lastValidTime.current = currentTime;
            setTime(currentTime);
          }
          if (wasPlaying) void video.play().catch(() => undefined);
        };
        video.addEventListener('loadedmetadata', restored, { once: true });
        video.src = url.href;
        video.load();
      } catch (reason) {
        const terminal = reason instanceof ExternalDriveError &&
          (reason.code === 'DESKTOP_REQUIRED' || [401, 403, 404].includes(reason.status));
        if (terminal || recoveryAttempts.current >= 2) {
          if (reason instanceof ExternalDriveError && reason.code === 'DESKTOP_REQUIRED') showDesktopHandoff();
          else setError(provider ? externalError : '视频连接已断开，请重试');
        } else {
          window.clearTimeout(stallTimer.current);
          stallTimer.current = window.setTimeout(() => {
            if (video === player.current && !video.ended) void recoverPlayback(video);
          }, 2000);
        }
      }
    })().finally(() => { recoveryPromise.current = null; });
    recoveryPromise.current = run;
    return run;
  }

  function jump(video: HTMLVideoElement): boolean {
    if (pendingJump.current === undefined) return false;
    video.currentTime = pendingJump.current;
    pendingJump.current = undefined;
    resumeApplied.current = true;
    setResumeToast(null);
    setTime(video.currentTime);
    persistPosition(video.currentTime, video.duration, true);
    play(video);
    return true;
  }

  function applySavedResume(video: HTMLVideoElement) {
    if (resumeApplied.current) return;
    resumeApplied.current = true;
    const saved = recoveryTime.current ?? readVideoResumePosition(resumeKeys, video.duration);
    recoveryTime.current = null;
    if (saved === null) return;
    video.currentTime = saved;
    lastValidTime.current = saved;
    setTime(saved);
    lastPosition.current = {
      currentTime: saved,
      duration: Number.isFinite(video.duration) && video.duration > 0 ? video.duration : 0,
      ended: false,
    };
    setResumeToast(saved);
  }

  function restartFromBeginning() {
    cancelCountdown();
    const video = player.current;
    if (video) {
      video.currentTime = 0;
    }
    setTime(0);
    recoveryTime.current = null;
    lastValidTime.current = 0;
    lastPosition.current = { currentTime: 0, duration: video?.duration ?? duration, ended: true };
    clearVideoResumePosition(resumeKeys);
    setResumeToast(null);
  }

  useResourceJump(workspaceId, paneId, resource.id, (anchor) => {
    if (anchor.kind !== 'video-timestamp' || anchor.timestampSec === undefined || !Number.isFinite(anchor.timestampSec)) return;
    pendingJump.current = Math.max(0, anchor.timestampSec);
    cancelCountdown();
    setLoop(false);
    setResumeToast(null);
    if (player.current?.readyState) jump(player.current);
  });

  function updateBuffered(video: HTMLVideoElement) {
    const ranges = video.buffered;
    const total = Number.isFinite(video.duration) ? video.duration : 0;
    const next = Array.from({ length: ranges.length }, (_, i) => ({
      start: Math.max(0, ranges.start(i)), end: Math.min(total, ranges.end(i)),
    })).filter(({ start, end }) => start < end);
    setBuffered((previous) => previous.length === next.length && previous.every(({ start, end }, i) =>
      start === next[i].start && end === next[i].end) ? previous : next);
  }

  function updateTime(video: HTMLVideoElement, forceSave = false) {
    if (loop && a !== undefined && b !== undefined && video.currentTime >= b) {
      const ended = video.ended;
      video.currentTime = a;
      if (ended) play(video);
    }
    setTime(video.currentTime);
    persistPosition(video.currentTime, video.duration, forceSave);
  }

  function dropStandby() {
    const video = standby.current;
    if (!video) return;
    standby.current = null;
    video.remove();
    clearVideoElementSource(video);
  }

  function offerSource(url: string) {
    const entry = pooled.current;
    const container = host.current;
    if (!entry || !container || entry.src === url || standby.current?.getAttribute('src') === url) return;
    dropStandby();
    if (!entry.src) {
      entry.src = url;
      showLoading('buffering');
      entry.video.preload = 'auto';
      entry.video.src = url;
      setHasSource(true);
      return;
    }
    // Warm the new source in parallel so renewal keeps the current decoder playing.
    const next = createVideoElement(container.ownerDocument);
    next.setAttribute('aria-hidden', 'true');
    next.preload = 'auto';
    standby.current = next;
    container.append(next);
    next.src = url;
  }

  function resetSource() {
    captureResumeTime();
    resumeApplied.current = false;
    dropStandby();
    const entry = pooled.current;
    if (entry) {
      entry.src = '';
      clearVideoElementSource(entry.video);
      entry.video.crossOrigin = 'anonymous';
    }
    setHasSource(false);
    setPlaying(false);
    setTime(0);
    setDuration(0);
    setBuffered([]);
    setResumeToast(null);
  }

  function showDesktopHandoff() {
    resetSource();
    setError('');
    clearLoading();
    setDesktopRequired(true);
  }

  function updateAudio(video: HTMLVideoElement) {
    setRate(video.playbackRate);
    setVolume(video.volume);
    setMuted(video.muted);
  }

  async function handOff(next: HTMLVideoElement) {
    const previous = player.current;
    const entry = pooled.current;
    if (!previous || !entry || standby.current !== next || !next.paused) return;
    next.playbackRate = previous.playbackRate;
    if (!previous.paused) {
      // Keep the old decoder audible until the replacement has actually started.
      next.muted = true;
      next.currentTime = previous.currentTime;
      try {
        await next.play();
      } catch {
        return;
      }
      if (previous !== player.current || standby.current !== next || !next.isConnected) {
        if (!next.paused) next.pause();
        return;
      }
    }
    if (previous.paused || Math.abs(next.currentTime - previous.currentTime) > 0.1) {
      next.currentTime = previous.currentTime;
    }
    if (previous.paused && !next.paused) next.pause();
    next.volume = previous.volume;
    next.muted = previous.muted;
    next.playbackRate = previous.playbackRate;
    standby.current = null;
    entry.video = next;
    entry.src = next.getAttribute('src') ?? next.src;
    player.current = next;
    next.removeAttribute('aria-hidden');
    previous.remove();
    clearVideoElementSource(previous);
    setPlaying(!next.paused);
    setError('');
    setTime(next.currentTime);
    setDuration(Number.isFinite(next.duration) ? next.duration : 0);
    updateBuffered(next);
    if (!next.seeking && next.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA) clearLoading();
  }

  async function handleMediaError(video: HTMLVideoElement) {
    const url = video.getAttribute('src');
    if (!url || probingVideo.current === video) return;
    const source = stream.current;
    const failure = video.error;
    if (provider === 'baidu' && source?.checkDesktopRequired) {
      probingVideo.current = video;
      if (video === player.current) showLoading('reconnecting');
      const required = await source.checkDesktopRequired(url).catch(() => false);
      if (probingVideo.current === video) probingVideo.current = null;
      if (video !== player.current && video !== standby.current) return;
      if (required) { showDesktopHandoff(); return; }
    }
    if (video === standby.current) {
      dropStandby();
      return;
    }
    // External ticket failures can also surface as SRC_NOT_SUPPORTED, so refresh those once before failing.
    if (failure && (failure.code === failure.MEDIA_ERR_DECODE ||
      (!provider && failure.code === failure.MEDIA_ERR_SRC_NOT_SUPPORTED))) {
      setError('无法解码此视频，请检查文件及视频格式');
      return;
    }
    void recoverPlayback(video);
  }

  function queueStallRecovery(video: HTMLVideoElement) {
    window.clearTimeout(stallTimer.current);
    stallTimer.current = window.setTimeout(() => {
      if (!video.ended && (video.seeking || (!video.paused && video.readyState < HTMLMediaElement.HAVE_FUTURE_DATA))) {
        void recoverPlayback(video);
      }
    }, 5000);
  }

  function handleMediaEvent({ type, target }: Event) {
    if (!(target instanceof HTMLVideoElement)) return;
    if (target === standby.current) {
      if (type === 'loadedmetadata') target.currentTime = player.current?.currentTime ?? 0;
      else if (type === 'canplay') void handOff(target);
      else if (type === 'error') void handleMediaError(target);
      return;
    }
    if (target !== player.current) return;
    switch (type) {
      case 'loadstart':
        if (target.hasAttribute('src')) {
          setBuffered([]);
          showBuffering();
        }
        break;
      case 'loadedmetadata':
        if (!jump(target)) applySavedResume(target);
        updateBuffered(target);
        setDuration(Number.isFinite(target.duration) ? target.duration : 0);
        tryAutoplay(target);
        break;
      case 'loadeddata':
        if (target.paused && !target.seeking && target.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA) clearLoading();
        break;
      case 'canplay':
      case 'canplaythrough':
        if (!jump(target)) applySavedResume(target);
        updateBuffered(target);
        if (!target.seeking && target.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA) {
          window.clearTimeout(stallTimer.current);
          clearLoading();
        }
        tryAutoplay(target);
        break;
      case 'durationchange':
        setDuration(Number.isFinite(target.duration) ? target.duration : 0);
        updateBuffered(target);
        break;
      case 'progress': updateBuffered(target); break;
      case 'timeupdate': updateTime(target); updateBuffered(target); break;
      case 'seeking': cancelCountdown(); showBuffering(); queueStallRecovery(target); break;
      case 'seeked':
        window.clearTimeout(stallTimer.current);
        updateTime(target, true);
        updateBuffered(target);
        if (target.readyState >= (target.paused ? HTMLMediaElement.HAVE_CURRENT_DATA : HTMLMediaElement.HAVE_FUTURE_DATA)) clearLoading();
        break;
      case 'play': cancelCountdown(); playbackIntended.current = true; setPlaying(true); break;
      case 'playing':
        pausedAtRef.current = null;
        playbackIntended.current = true;
        window.clearTimeout(stallTimer.current);
        window.clearTimeout(stablePlaybackTimer.current);
        stablePlaybackTimer.current = window.setTimeout(() => { recoveryAttempts.current = 0; }, 3000);
        clearLoading();
        setPlaying(true);
        break;
      case 'pause':
        pausedAtRef.current = Date.now();
        playbackIntended.current = false;
        window.clearTimeout(stallTimer.current);
        setPlaying(false);
        if (!target.seeking && target.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA) clearLoading();
        persistPosition(target.currentTime, target.duration, true);
        break;
      case 'stalled':
      case 'waiting':
        if (target.seeking || (!target.paused && !target.ended &&
          (type === 'waiting' || target.readyState < HTMLMediaElement.HAVE_FUTURE_DATA))) showBuffering();
        captureResumeTime();
        if (target.seeking || (!target.paused && !target.ended)) queueStallRecovery(target);
        break;
      case 'error':
        window.clearTimeout(stallTimer.current);
        captureResumeTime();
        void handleMediaError(target);
        break;
      case 'ended':
        playbackIntended.current = false;
        window.clearTimeout(stallTimer.current);
        setPlaying(false);
        clearLoading();
        lastPosition.current = { currentTime: 0, duration: Number.isFinite(target.duration) ? target.duration : 0, ended: true };
        clearVideoResumePosition(resumeKeys);
        setResumeToast(null);
        if (loop && a !== undefined && b !== undefined) {
          target.currentTime = a;
          void play(target);
        } else startCountdown();
        break;
      case 'ratechange':
      case 'volumechange': updateAudio(target); break;
      case 'click':
        cancelCountdown();
        if (target.paused) play(target);
        else target.pause();
        break;
    }
  }

  useLayoutEffect(() => { mediaListener.current = handleMediaEvent; });
  useLayoutEffect(() => {
    const container = host.current;
    if (!container) return;
    const entry = acquireVideoElement(poolKey, container.ownerDocument);
    const { video, src, wasPlaying, currentTime, playbackRate, volume, muted } = entry;
    const receive = (event: Event) => mediaListener.current?.(event);
    for (const event of mediaEvents) container.addEventListener(event, receive, true);
    player.current = video;
    pooled.current = entry;
    container.append(video);
    if (video.currentTime !== currentTime) video.currentTime = currentTime;
    if (video.playbackRate !== playbackRate) video.playbackRate = playbackRate;
    const preferredVolume = readVideoVolumePreference(volume);
    if (video.volume !== preferredVolume) video.volume = preferredVolume;
    entry.volume = preferredVolume;
    if (video.muted !== muted) video.muted = muted;
    resumeApplied.current = Boolean(src && (currentTime > 0 || video.readyState));
    lastValidTime.current = currentTime > 0 ? currentTime : lastValidTime.current;
    lastSavedAt.current = 0;
    setHasSource(Boolean(src));
    if (src) {
      if (video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA && !video.seeking) clearLoading();
      else showLoading('buffering');
    }
    setTime(video.currentTime);
    setDuration(Number.isFinite(video.duration) ? video.duration : 0);
    setPlaying(!video.paused && !video.ended);
    updateAudio(video);
    updateBuffered(video);
    if (wasPlaying && video.paused) play(video);
    return () => {
      captureResumeTime();
      window.clearTimeout(stallTimer.current);
      window.clearTimeout(stablePlaybackTimer.current);
      for (const event of mediaEvents) container.removeEventListener(event, receive, true);
      dropStandby();
      releaseVideoElement(poolKey, entry);
      lastPosition.current = {
        currentTime: entry.currentTime,
        duration: entry.video.duration,
        ended: entry.video.ended || isNearVideoEnd(entry.currentTime, entry.video.duration),
      };
      player.current = null;
      pooled.current = null;
    };
  }, [captureResumeTime, clearLoading, play, poolKey, resumeKeys, showLoading]);

  useLayoutEffect(() => {
    if (!onAutoplayHandled) return;
    autoplayPending.current = true;
    onAutoplayHandled();
    if (player.current) tryAutoplay(player.current);
  }, [onAutoplayHandled, tryAutoplay]);

  useLayoutEffect(() => {
    const section = workspace.current;
    const bar = controls.current;
    if (!section || !bar) return;
    const measure = () => section.style.setProperty('--video-controls-height', `${bar.offsetHeight}px`);
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(bar);
    return () => observer.disconnect();
  }, []);

  const autoHide = playing && !error && !desktopRequired && !overlayHovered && !scrubbing && !speedOpen;
  const revealControls = useCallback(() => {
    window.clearTimeout(controlsTimer.current);
    setControlsHidden(false);
    if (autoHide) controlsTimer.current = window.setTimeout(() => setControlsHidden(true), AUTO_HIDE_MS);
  }, [autoHide]);
  useLayoutEffect(() => {
    revealControls();
    return () => window.clearTimeout(controlsTimer.current);
  }, [revealControls]);

  useLayoutEffect(() => {
    const trigger = controls.current?.querySelector('[role="combobox"]');
    if (!trigger) return;
    const syncOpen = () => setSpeedOpen(trigger.getAttribute('aria-expanded') === 'true');
    const observer = new MutationObserver(syncOpen);
    observer.observe(trigger, { attributes: true, attributeFilter: ['aria-expanded'] });
    return () => observer.disconnect();
  }, []);

  useLayoutEffect(() => {
    if (!scrubbing) return;
    const stop = () => setScrubbing(false);
    window.addEventListener('pointerup', stop);
    window.addEventListener('pointercancel', stop);
    window.addEventListener('blur', stop);
    return () => {
      window.removeEventListener('pointerup', stop);
      window.removeEventListener('pointercancel', stop);
      window.removeEventListener('blur', stop);
    };
  }, [scrubbing]);

  useEffect(() => {
    const isVideoFullscreen = () => Boolean((player.current as (HTMLVideoElement & { webkitDisplayingFullscreen?: boolean }) | null)?.webkitDisplayingFullscreen);
    const syncFullscreen = () => setFullscreen(Boolean(document.fullscreenElement
      || (document as Document & { webkitFullscreenElement?: Element }).webkitFullscreenElement
      || tauriFullscreen.current || isVideoFullscreen()));
    const onVideoBeginFullscreen = () => setFullscreen(true);
    const onVideoEndFullscreen = () => setFullscreen(Boolean(document.fullscreenElement || tauriFullscreen.current));
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && fullscreenRef.current) {
        event.preventDefault();
        void exitFullscreen();
        return;
      }
      if (event.key.toLowerCase() !== 'f' || event.ctrlKey || event.metaKey || event.altKey
        || isShortcutBlocked(event)
        || !allowsSingleKeyShortcuts(useInkStore.getState().workspaceSettings)) return;
      event.preventDefault();
      if (fullscreenRef.current) void exitFullscreen();
      else void enterFullscreen();
    };
    document.addEventListener('fullscreenchange', syncFullscreen);
    document.addEventListener('webkitfullscreenchange', syncFullscreen);
    window.addEventListener('keydown', onKeyDown);
    const video = player.current;
    video?.addEventListener('webkitbeginfullscreen', onVideoBeginFullscreen);
    video?.addEventListener('webkitendfullscreen', onVideoEndFullscreen);
    return () => {
      document.removeEventListener('fullscreenchange', syncFullscreen);
      document.removeEventListener('webkitfullscreenchange', syncFullscreen);
      window.removeEventListener('keydown', onKeyDown);
      video?.removeEventListener('webkitbeginfullscreen', onVideoBeginFullscreen);
      video?.removeEventListener('webkitendfullscreen', onVideoEndFullscreen);
      if (tauriFullscreen.current) void exitFullscreen();
    };
  }, [enterFullscreen, exitFullscreen]);

  const toggleFullscreenFromScreen = (event: { target: EventTarget | null }) => {
    if (event.target instanceof Element
      && event.target.closest('button, a, input, .video-desktop-handoff, .video-source-notice, .video-resume-toast, .video-next-toast, .video-source-badge')) return;
    toggleFullscreen();
  };

  async function capture() {
    const video = player.current;
    if (!video || readOnly || capturing) return;
    const timestampSec = video.currentTime;
    setCapturing(true);
    try {
      const frame = await captureFrame(video);
      await captureResourceAnchor(workspaceId, resource, { kind: 'video-timestamp', timestampSec }, frame, getCanvasCenter);
      setFeedback(frame ? '已将画面添加到画布' : '已将时间链接添加到画布');
    } catch {
      setFeedback('无法添加到画布，请重试');
    } finally {
      setCapturing(false);
    }
  }

  function focusWorkspaceFromScreen(event: ReactMouseEvent<HTMLDivElement>) {
    const target = event.target instanceof Element ? event.target : null;
    if (target?.closest('button, a, input, select, textarea, .video-source-notice, .video-resume-toast, .video-next-toast, .video-source-badge, .video-desktop-handoff')) return;
    workspace.current?.focus({ preventScroll: true });
  }

  function handleVideoKeyDown(event: ReactKeyboardEvent<HTMLElement>) {
    const isSpace = event.code === 'Space' || event.key === ' ';
    const key = event.key.toLowerCase();
    const isSeekBackward = key === 'arrowleft';
    const isSeekForward = key === 'arrowright';
    const isVolumeUp = key === 'arrowup';
    const isVolumeDown = key === 'arrowdown';
    const isMute = key === 'm';
    if (!isSpace && !isSeekBackward && !isSeekForward && !isVolumeUp && !isVolumeDown && !isMute) return;
    if (event.ctrlKey || event.metaKey || event.altKey || isShortcutBlocked(event.nativeEvent)) return;
    const section = workspace.current;
    const target = event.target instanceof Element ? event.target : null;
    const activeElement = document.activeElement;
    if (!section || !target || !section.contains(target) || !section.contains(activeElement)
      || isEditing(activeElement)) return;
    if (target.closest('[role="combobox"][aria-expanded="true"]')) return;

    event.preventDefault();
    event.stopPropagation();
    const video = player.current;
    if (isSpace) {
      cancelCountdown();
      if (!video || error || desktopRequired) return;
      if (video.paused) {
        showOsd(osdCopy.playing);
        play(video);
      } else {
        video.pause();
        showOsd(osdCopy.paused);
      }
      return;
    }
    if (!video || error || desktopRequired) return;
    if (isSeekBackward || isSeekForward) {
      if (!Number.isFinite(video.duration) || video.duration <= 0) return;
      const currentTime = Number.isFinite(video.currentTime) ? video.currentTime : 0;
      const direction = isSeekBackward ? -1 : 1;
      const nextTime = Math.min(video.duration, Math.max(0, currentTime + direction * 5));
      cancelCountdown();
      video.currentTime = nextTime;
      setTime(nextTime);
      persistPosition(nextTime, video.duration, true);
      showOsd(isSeekBackward ? osdCopy.backward : osdCopy.forward);
      return;
    }
    if (isVolumeUp || isVolumeDown) {
      const currentVolume = Number.isFinite(video.volume) ? video.volume : volume;
      const change = isVolumeUp ? 0.05 : -0.05;
      const nextVolume = Math.min(1, Math.max(0, Math.round((currentVolume + change) * 100) / 100));
      video.volume = nextVolume;
      video.muted = false;
      setVolume(nextVolume);
      setMuted(false);
      writeVideoVolumePreference(nextVolume);
      showOsd(osdCopy.volume(Math.round(nextVolume * 100)));
      return;
    }
    video.muted = !video.muted;
    setMuted(video.muted);
    showOsd(video.muted ? osdCopy.muted : osdCopy.unmuted(Math.round(video.volume * 100)));
  }

  const hidden = autoHide && controlsHidden;
  const downloadDesktop = () => {
    const url = import.meta.env.VITE_DESKTOP_DOWNLOAD_URL || 'https://github.com/jzhoucdt/folven-canvas/releases/latest';
    void openExternalUrl(url).catch(() => setFeedback('无法打开下载页面，请重试'));
  };

  return <section ref={workspace} data-video-resource={resource.id} data-controls-hidden={hidden || undefined}
    data-fullscreen={fullscreen || undefined}
    className={desktopRequired ? 'video-workspace video-workspace-desktop' : 'video-workspace'}
    aria-label={resource.label} tabIndex={0} onPointerMove={revealControls} onMouseMove={revealControls}
    onPointerEnter={revealControls} onTouchStart={revealControls}
    onKeyDownCapture={(event) => { revealControls(); handleVideoKeyDown(event); }}
    onFocusCapture={revealControls}>
    <div className="video-screen" onClick={focusWorkspaceFromScreen} onDoubleClick={toggleFullscreenFromScreen}>
      <div ref={host} className="video-element-host" />
      {!error && !desktopRequired && <div className="video-loading" data-visible={loading.visible || undefined}
        data-stage={loading.stage} role={loading.visible ? 'status' : undefined} aria-hidden={!loading.visible || undefined}>
        <div className="video-loading-indicator"><LoaderCircle aria-hidden="true" /><span>{copy[loading.stage]}</span></div>
      </div>}
      {provider && !desktopRequired && <LiquidSurface tier="control" className="video-source-badge" darkTone
        onPointerEnter={() => setOverlayHovered(true)} onPointerLeave={() => setOverlayHovered(false)}
        onMouseEnter={() => setOverlayHovered(true)} onMouseLeave={() => setOverlayHovered(false)}
        title="从外部云盘流式播放，零占用 素幅 云存储">
        <Cloud aria-hidden="true" />
        <span>{provider === 'baidu' ? '百度网盘流式' : 'WebDAV 流式'}</span>
      </LiquidSurface>}
      {desktopRequired && <LiquidSurface as="section" tier="modal" bucket="lg-refract-card"
        className="video-desktop-handoff" aria-labelledby={handoffTitle}>
        <LiquidSurface tier="control" className="video-desktop-icon">
          <MonitorPlay aria-hidden="true" size={25} strokeWidth={1.65} />
        </LiquidSurface>
        <h2 id={handoffTitle}>
          <span className="video-desktop-handoff-segment">百度网盘高清视频需使用</span>{' '}
          <span className="video-desktop-handoff-segment">素幅 桌面端直连播放</span>
        </h2>
        <p>桌面端直连网盘 CDN，享满速播放且零云端带宽占用</p>
        <div className="video-desktop-actions">
          <a className="lg-control lg-pill-button lg-btn-prominent video-desktop-open" href={desktopVideoLink(workspaceId, resource.id)}>
            在 素幅 桌面端打开 <ArrowUpRight aria-hidden="true" size={15} />
          </a>
          <LiquidPillButton onClick={downloadDesktop}>
            <Download aria-hidden="true" size={15} /> 下载 素幅 桌面端
          </LiquidPillButton>
        </div>
      </LiquidSurface>}
      {error && <LiquidSurface role="alert" tier="modal" className="video-source-notice" darkTone>
        <span>{error}</span>
        <LiquidPillButton size="sm" onClick={() => {
          recoveryAttempts.current = 0;
          stream.current?.dispose(true);
          resetSource();
          showLoading(provider ? 'reconnecting' : 'buffering');
          setError('');
          setRetry((attempt) => attempt + 1);
        }}>重试</LiquidPillButton>
      </LiquidSurface>}
      {resumeToast !== null && <LiquidSurface tier="control" className="video-resume-toast" role="status" darkTone>
        <span>已续播至 {formatMediaTime(resumeToast)}</span>
        <button type="button" className="video-resume-restart" onClick={restartFromBeginning}>
          <RotateCcw aria-hidden="true" />
          <span>从头播放</span>
        </button>
      </LiquidSurface>}
      {countdown && !error && !desktopRequired && <div className="video-next-toast">
        <span role="status" title={countdown.video.label}>{copy.countdown(countdown.seconds, countdown.video.label)}</span>
        <button type="button" className="video-resume-restart" onClick={() => selectEpisode(countdown.video)}>{copy.playNow}</button>
        <button type="button" className="video-resume-restart" onClick={cancelCountdown}>{copy.cancel}</button>
      </div>}
      {osd && !error && !desktopRequired && <span className="video-osd" data-fading={osd.fading || undefined} aria-hidden="true">
        {osd.message}
      </span>}
      {feedback && <span className="video-feedback" role="status">{feedback}</span>}
    </div>
    <LiquidSurface ref={controls} className="video-controls" darkTone
      onPointerEnter={() => setOverlayHovered(true)} onPointerLeave={() => setOverlayHovered(false)}
      onMouseEnter={() => setOverlayHovered(true)} onMouseLeave={() => setOverlayHovered(false)}>
      <div className="video-timeline">
        <div className="video-track">
          {duration > 0 && buffered.map(({ start, end }) => <span key={start} className="video-buffer"
            style={{ left: start / duration * 100 + '%', width: (end - start) / duration * 100 + '%' }} />)}
          {duration > 0 && <span className="video-played" style={{ width: time / duration * 100 + '%' }} />}
          <input type="range" min={0} max={duration} step="any" value={time} aria-label="播放进度"
            aria-valuetext={formatMediaTime(time)} disabled={!duration}
            onPointerDown={() => { cancelCountdown(); setScrubbing(true); }}
            onLostPointerCapture={() => setScrubbing(false)} onChange={(event) => {
              cancelCountdown();
              const video = player.current;
              if (video) {
                video.currentTime = Number(event.target.value);
                updateTime(video, true);
              }
            }} />
        </div>
        <span>{formatMediaTime(time)} / {formatMediaTime(duration)}</span>
      </div>
      <div className="video-actions">
        <button type="button" aria-label={playing ? '暂停' : '播放'} disabled={!hasSource}
          onClick={() => {
            cancelCountdown();
            const video = player.current;
            if (video) {
              if (video.paused) play(video);
              else video.pause();
            }
          }}>{playing ? <Pause /> : <Play />}</button>
        <button type="button" aria-label={copy.previous} title={navigation?.previous?.label ?? copy.previous}
          disabled={!navigation?.previous} onClick={() => { if (navigation?.previous) selectEpisode(navigation.previous); }}><SkipBack /></button>
        <button type="button" aria-label={copy.next} title={navigation?.next?.label ?? copy.next}
          disabled={!navigation?.next} onClick={() => { if (navigation?.next) selectEpisode(navigation.next); }}><SkipForward /></button>
        <button type="button" className="video-autoplay-toggle" aria-label={copy.autoplay} aria-pressed={autoplayEnabled} title={copy.autoplay}
          onClick={() => { cancelCountdown(); writeVideoAutoplayPreference(!autoplayEnabled); }}><MonitorPlay /></button>
        <button type="button" aria-label={muted ? '取消静音' : '静音'} onClick={() => {
          if (player.current) player.current.muted = !muted;
          setMuted(!muted);
        }}>{muted || !volume ? <VolumeX /> : <Volume2 />}</button>
        <input type="range" min="0" max="1" step="0.01" value={muted ? 0 : volume} aria-label="音量"
          onChange={(event) => {
            const value = Number(event.target.value);
            if (player.current) {
              player.current.volume = value;
              player.current.muted = false;
            }
            setVolume(value);
            setMuted(false);
            writeVideoVolumePreference(value);
          }} />
        <LiquidSelect value={String(rate)} aria-label="播放速度" size="sm" className="video-speed-select-trigger"
          menuClassName="video-speed-select-menu" options={rates} onChange={(selected) => {
          const value = Number(selected);
          if (player.current) player.current.playbackRate = value;
          setRate(value);
        }} />
        <div className="video-loop">
          <button type="button" aria-label="设置 A 点" disabled={!hasSource} onClick={() => {
            const start = player.current?.currentTime ?? time;
            setA(start);
            if (b !== undefined && b <= start) {
              setB(undefined);
              setLoop(false);
            }
          }}>A {a !== undefined && formatMediaTime(a)}</button>
          <button type="button" aria-label="设置 B 点" disabled={a === undefined || time <= a}
            onClick={() => {
              const end = player.current?.currentTime ?? time;
              if (a !== undefined && end > a) setB(end);
            }}>B {b !== undefined && formatMediaTime(b)}</button>
          <button type="button" aria-label="A-B 循环" title="A-B 循环" aria-pressed={loop} disabled={b === undefined}
            onClick={() => {
              setLoop(!loop);
              if (!loop && player.current && a !== undefined && b !== undefined && player.current.currentTime >= b) {
                player.current.currentTime = a;
                setTime(a);
              }
            }}><Repeat2 /></button>
          <button type="button" aria-label="清除 A-B" title="清除 A-B" disabled={a === undefined}
            onClick={() => { setA(undefined); setB(undefined); setLoop(false); }}><X /></button>
        </div>
        {!readOnly && <button type="button" title="截帧到画布" aria-label="截帧到画布" className="video-capture"
          disabled={!hasSource || capturing} onClick={() => void capture()}><Camera /><span>截帧到画布</span></button>}
        <button type="button" className="video-fullscreen" aria-label={fullscreen ? '退出全屏' : '全屏'}
          title={fullscreen ? '退出全屏 (F)' : '全屏 (F)'} aria-pressed={fullscreen} onClick={toggleFullscreen}>
          {fullscreen ? <Minimize /> : <Maximize />}
        </button>
      </div>
    </LiquidSurface>
  </section>;
}
