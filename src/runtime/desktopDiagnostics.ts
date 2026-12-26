import { isTauri } from '@tauri-apps/api/core';
import { version } from '../../package.json';

const maxTimingSamples = 4096;
const maxSyncEvents = 512;
const stages = new Set(['flush', 'workspace', 'ready', 'push', 'source', 'failed', 'pending', 'done']);

class RecentSamples<T> {
  private readonly values: T[] = [];
  private next = 0;

  constructor(private readonly capacity: number) {}

  add(value: T) {
    this.values[this.next] = value;
    this.next = (this.next + 1) % this.capacity;
  }

  snapshot() {
    return this.values.length < this.capacity ? [...this.values]
      : [...this.values.slice(this.next), ...this.values.slice(0, this.next)];
  }

  clear() {
    this.values.length = 0;
    this.next = 0;
  }
}

const frameGaps = new RecentSamples<number>(maxTimingSamples);
const eventAges = new RecentSamples<number>(maxTimingSamples);
const paintAges = new RecentSamples<number>(maxTimingSamples);
const drawTimes = new RecentSamples<number>(maxTimingSamples);
const moveTimes = new RecentSamples<number>(maxTimingSamples);
const syncEvents = new RecentSamples<ReturnType<typeof readSyncEvent>>(maxSyncEvents);

let pointerType: 'pen' | 'mouse' | 'touch' | null = null;
const penBoxes = new Set<'wheel' | 'capsule'>();
let activeCanvas: HTMLDivElement | null = null;
let sessionStartedAt = 0;
let lastFrame: number | null = null;
let pendingAt: number | null = null;
let samples = 0;
let moveEvents = 0;
let maxSamplesPerMove = 0;
let installed = false;

function resetStroke() {
  activeCanvas = null;
  lastFrame = null;
  pendingAt = null;
}

export function recordInkDiagnosticInput(
  canvas: HTMLDivElement | null, type: string, penBox: 'wheel' | 'capsule',
  timestamp: number, eventStartedAt: number, sampleCount: number,
) {
  if (!installed || !canvas || !sampleCount) return;
  if (activeCanvas !== canvas) {
    resetStroke();
    activeCanvas = canvas;
  }
  if (type === 'pen' || type === 'mouse' || type === 'touch') pointerType = type;
  penBoxes.add(penBox);
  if (Number.isFinite(timestamp) && timestamp > 0) {
    eventAges.add(Math.max(0, eventStartedAt - timestamp));
    pendingAt ??= timestamp;
  }
  moveTimes.add(performance.now() - eventStartedAt);
  moveEvents++;
  samples += sampleCount;
  maxSamplesPerMove = Math.max(maxSamplesPerMove, sampleCount);
}

export function recordInkDiagnosticFrame(canvas: HTMLDivElement | null, frame: number, drawStartedAt: number) {
  if (!installed || activeCanvas !== canvas || pendingAt === null) return;
  if (lastFrame !== null && frame > lastFrame) frameGaps.add(frame - lastFrame);
  lastFrame = frame;
  const end = performance.now();
  drawTimes.add(end - drawStartedAt);
  paintAges.add(Math.max(0, end - pendingAt));
  pendingAt = null;
}

const isCount = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

function readSyncEvent(detail: unknown) {
  if (typeof detail !== 'object' || detail === null) return null;
  const { workspaceKey, stage, timestamp, pending, confirmed, documents, pageFrames,
    strokes, sources, availableSources, errorKind } = detail as Record<string, unknown>;
  if (typeof workspaceKey !== 'string' || !/^[a-f0-9]{20}$/.test(workspaceKey)
    || typeof stage !== 'string' || !stages.has(stage)
    || !isCount(timestamp) || !isCount(pending) || !isCount(confirmed) || !isCount(documents)
    || !isCount(pageFrames) || !isCount(strokes) || !isCount(sources) || !isCount(availableSources)) return null;
  const error = typeof errorKind === 'string' && /^(aborted|sync_error|http_[1-5][0-9]{2})$/.test(errorKind)
    ? errorKind : null;
  return { workspaceKey, stage, timestamp, pending, confirmed, documents, pageFrames,
    strokes, sources, availableSources, errorKind: error };
}

function percentiles(sample: RecentSamples<number>) {
  const sorted = sample.snapshot().sort((a, b) => a - b);
  const count = sorted.length;
  if (!count) return { count, median: null, p95: null, max: null };
  const at = (fraction: number) => Math.round(sorted[Math.ceil(count * fraction) - 1] * 100) / 100;
  return { count, median: at(0.5), p95: at(0.95), max: at(1) };
}

function gpuClue() {
  const canvas = document.createElement('canvas');
  const gl = canvas.getContext('webgl2') ?? canvas.getContext('webgl');
  if (!gl) return { webgl: false, renderer: 'unavailable' };
  const info = gl.getExtension('WEBGL_debug_renderer_info');
  const raw = info ? String(gl.getParameter(info.UNMASKED_RENDERER_WEBGL)) : '';
  gl.getExtension('WEBGL_lose_context')?.loseContext();
  const renderer = /swiftshader|llvmpipe|software|basic render driver/i.test(raw) ? 'software'
    : /amd|radeon|ati technologies/i.test(raw) ? 'amd'
      : /intel/i.test(raw) ? 'intel'
        : /nvidia/i.test(raw) ? 'nvidia' : 'unknown';
  return { webgl: true, renderer };
}

function downloadReport() {
  const intervals = percentiles(frameGaps);
  const report = {
    schemaVersion: 1,
    applicationVersion: import.meta.env.VITE_INKOS_DIAGNOSTIC_VERSION || version,
    sessionStartedAt,
    exportedAt: Date.now(),
    environment: {
      runtime: isTauri() ? 'desktop' : 'browser',
      chromium: /(?:Chrome|Chromium)\/([\d.]+)/.exec(navigator.userAgent)?.[1] ?? null,
      screenWidth: screen.width,
      screenHeight: screen.height,
      devicePixelRatio,
      gpu: gpuClue(),
    },
    ink: {
      pointerType,
      penBoxes: [...penBoxes],
      moveEvents,
      samples,
      maxSamplesPerMove,
      frameIntervalMs: intervals,
      medianActivePaintFps: intervals.median ? Math.round(1000 / intervals.median) : null,
      pointerEventAgeMs: percentiles(eventAges),
      pointerHandlerMs: percentiles(moveTimes),
      eventToPaintEndMs: percentiles(paintAges),
      paintMs: percentiles(drawTimes),
    },
    sync: syncEvents.snapshot(),
  };
  const url = URL.createObjectURL(new Blob([JSON.stringify(report, null, 2)], { type: 'application/json' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = `Folven-Canvas-diagnostics-${new Date().toISOString().replaceAll(':', '-')}.json`;
  document.body.append(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function resetInkMetrics() {
  resetStroke();
  for (const series of [frameGaps, eventAges, paintAges, drawTimes, moveTimes]) series.clear();
  pointerType = null;
  penBoxes.clear();
  samples = 0;
  moveEvents = 0;
  maxSamplesPerMove = 0;
}

export function installDesktopDiagnostics() {
  if (installed) return;
  installed = true;
  sessionStartedAt = Date.now();
  window.addEventListener('pointerdown', resetStroke, { capture: true, passive: true });
  window.addEventListener('blur', resetStroke);
  window.addEventListener('inkos:sync-diagnostic', (event) => {
    if (!(event instanceof CustomEvent)) return;
    const data = readSyncEvent(event.detail);
    if (data) syncEvents.add(data);
  });
  window.addEventListener('keydown', (event) => {
    if (!event.ctrlKey || !event.shiftKey || event.altKey || event.metaKey || event.repeat) return;
    if (event.code === 'F7') resetInkMetrics();
    else if (event.code === 'F8') downloadReport();
    else return;
    event.preventDefault();
  }, true);
}
