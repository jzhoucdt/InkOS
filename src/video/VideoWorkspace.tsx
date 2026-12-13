import { Camera, Pause, Play, Repeat2, Volume2, VolumeX, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { suiteConfig } from '../config/suiteConfig';
import { getGuestShareAuthHeaders, useCollabStore } from '../store/collabStore';
import { captureResourceAnchor, useResourceJump, type ResourcePaneProps } from '../store/resourceAnchors';
import { formatMediaTime } from '../store/spatialLinks';
import { useInkStore } from '../store/useInkStore';
import { LiquidSelect } from '../ui/glass/LiquidSelect';
import { LiquidSurface } from '../ui/glass/LiquidSurface';
import { createVideoRangeSource } from './videoRangeSource';
import './videoWorkspace.css';

const rates = [0.5, 0.75, 1, 1.25, 1.5, 2, 2.5, 3].map((value) => ({
  value: String(value), label: (Number.isInteger(value) ? value.toFixed(1) : value) + '×',
}));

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

export function VideoWorkspace({ workspaceId, paneId, resource, readOnly, getCanvasCenter }: ResourcePaneProps) {
  const player = useRef<HTMLVideoElement>(null);
  const pendingJump = useRef<number | undefined>(undefined);
  const [sources, setSources] = useState<string[]>([]);
  const [retry, setRetry] = useState(0);
  const [error, setError] = useState('');
  const [feedback, setFeedback] = useState('');
  const [capturing, setCapturing] = useState(false);
  const [playing, setPlaying] = useState(false);
  const [time, setTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [buffered, setBuffered] = useState<{ start: number; end: number }[]>([]);
  const [volume, setVolume] = useState(1);
  const [muted, setMuted] = useState(false);
  const [rate, setRate] = useState(1);
  const [a, setA] = useState<number>();
  const [b, setB] = useState<number>();
  const [loop, setLoop] = useState(false);

  useEffect(() => {
    let disposed = false;
    const source = createVideoRangeSource(resource.blobId ?? '', playbackConfig(), (url) => {
      setSources(([active]) => active && active !== url ? [active, url] : [url]);
    }, resource.mimeType);
    void source.ready.catch(() => {
      if (!disposed) setError('无法载入视频，请检查同步连接');
    });
    return () => {
      disposed = true;
      source.dispose();
    };
  }, [resource.blobId, resource.mimeType, retry]);

  useEffect(() => {
    if (!feedback) return;
    const timer = window.setTimeout(() => setFeedback(''), 3200);
    return () => window.clearTimeout(timer);
  }, [feedback]);

  function play(video: HTMLVideoElement) {
    void video.play().catch(() => {
      if (video === player.current) setFeedback('请点击播放继续');
    });
  }

  function jump(video: HTMLVideoElement) {
    if (pendingJump.current === undefined) return;
    video.currentTime = pendingJump.current;
    pendingJump.current = undefined;
    setTime(video.currentTime);
    play(video);
  }

  useResourceJump(workspaceId, paneId, resource.id, (anchor) => {
    if (anchor.kind !== 'video-timestamp' || anchor.timestampSec === undefined || !Number.isFinite(anchor.timestampSec)) return;
    pendingJump.current = Math.max(0, anchor.timestampSec);
    setLoop(false);
    if (player.current?.readyState) jump(player.current);
  });

  function updateBuffered(video: HTMLVideoElement) {
    const ranges = video.buffered;
    setBuffered(Array.from({ length: ranges.length }, (_, i) => ({ start: ranges.start(i), end: ranges.end(i) })));
  }

  function updateTime(video: HTMLVideoElement) {
    if (loop && a !== undefined && b !== undefined && video.currentTime >= b) {
      const ended = video.ended;
      video.currentTime = a;
      if (ended) play(video);
    }
    setTime(video.currentTime);
  }

  async function handOff(next: HTMLVideoElement, url: string) {
    const previous = player.current;
    if (!previous || previous === next || !next.paused) return;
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
      if (previous !== player.current || !next.isConnected) {
        next.pause();
        return;
      }
    }
    if (previous.paused || Math.abs(next.currentTime - previous.currentTime) > 0.1) {
      next.currentTime = previous.currentTime;
    }
    if (previous.paused) next.pause();
    else previous.pause();
    next.volume = previous.volume;
    next.muted = previous.muted;
    next.playbackRate = previous.playbackRate;
    setSources([url]);
    setPlaying(!next.paused);
    setError('');
    updateBuffered(next);
  }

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

  return <section data-video-resource={resource.id} className="video-workspace" aria-label={resource.label}>
    <div className="video-screen">
      {sources.map((url, index) => {
        // Warm a replacement in parallel so renewal never unloads the current video mid-play.
        const standby = index !== 0;
        return <video key={url} ref={standby ? undefined : player} playsInline aria-hidden={standby}
          preload={standby ? 'auto' : 'metadata'} crossOrigin="anonymous" src={url}
          onLoadedMetadata={({ currentTarget: video }) => {
            if (standby) {
              video.currentTime = player.current?.currentTime ?? 0;
              return;
            }
            setDuration(Number.isFinite(video.duration) ? video.duration : 0);
            video.playbackRate = rate;
            video.volume = volume;
            video.muted = muted;
            jump(video);
            updateBuffered(video);
          }}
          onCanPlay={({ currentTarget }) => { if (standby) void handOff(currentTarget, url); }}
          onProgress={({ currentTarget }) => { if (!standby) updateBuffered(currentTarget); }}
          onTimeUpdate={({ currentTarget }) => { if (!standby) updateTime(currentTarget); }}
          onPlay={() => { if (!standby) setPlaying(true); }}
          onPause={() => { if (!standby) setPlaying(false); }}
          onError={({ currentTarget }) => {
            if (currentTarget.crossOrigin && /^https?:/.test(url)) {
              currentTarget.removeAttribute('crossorigin');
              currentTarget.load();
            } else if (!standby) setError('视频格式不受支持或连接已中断');
          }}
          onClick={({ currentTarget }) => currentTarget.paused ? play(currentTarget) : currentTarget.pause()} />;
      })}
      {error && <div role="alert">{error} <button type="button" onClick={() => {
        setSources([]);
        setError('');
        setPlaying(false);
        setRetry(retry + 1);
      }}>重试</button></div>}
      {feedback && <span role="status">{feedback}</span>}
    </div>
    <LiquidSurface className="video-controls" darkTone>
      <div className="video-timeline">
        <div className="video-track">
          {duration > 0 && buffered.map(({ start, end }) => <span key={start} className="video-buffer"
            style={{ left: start / duration * 100 + '%', width: (end - start) / duration * 100 + '%' }} />)}
          {duration > 0 && <span className="video-played" style={{ width: time / duration * 100 + '%' }} />}
          <input type="range" min={0} max={duration} step="any" value={time} aria-label="播放进度"
            aria-valuetext={formatMediaTime(time)} disabled={!duration} onChange={(event) => {
              const video = player.current;
              if (video) {
                video.currentTime = Number(event.target.value);
                updateTime(video);
              }
            }} />
        </div>
        <span>{formatMediaTime(time)} / {formatMediaTime(duration)}</span>
      </div>
      <div className="video-actions">
        <button type="button" aria-label={playing ? '暂停' : '播放'} disabled={!sources.length}
          onClick={() => {
            const video = player.current;
            if (video) {
              if (video.paused) play(video);
              else video.pause();
            }
          }}>{playing ? <Pause /> : <Play />}</button>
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
          }} />
        <LiquidSelect value={String(rate)} aria-label="播放速度" size="sm" options={rates} onChange={(selected) => {
          const value = Number(selected);
          if (player.current) player.current.playbackRate = value;
          setRate(value);
        }} />
        <div className="video-loop">
          <button type="button" aria-label="设置 A 点" disabled={!sources.length} onClick={() => {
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
          disabled={!sources.length || capturing} onClick={() => void capture()}><Camera /><span>截帧到画布</span></button>}
      </div>
    </LiquidSurface>
  </section>;
}
