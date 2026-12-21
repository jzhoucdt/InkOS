import { Hand, Highlighter, MapPin, Maximize, Minus, Pencil, Plus, ScanLine, Undo2 } from 'lucide-react';
import { useEffect, useLayoutEffect, useRef, useState, type PointerEvent } from 'react';
import { normalizeWheelDelta } from '../canvas/wheelRouter';
import { inkDb } from '../db/inkDb';
import { getGuestShareAuthHeaders, useCollabStore } from '../store/collabStore';
import { updateWorkspaceConfig } from '../store/library';
import { captureResourceAnchor, useResourceJump, type ResourcePaneProps } from '../store/resourceAnchors';
import { useInkStore } from '../store/useInkStore';
import { createSyncClient } from '../sync/syncClient';
import { downloadDocumentBlob } from '../sync/workspaceSync';
import type { BBox, ImageAnnotation, WorkspaceResource } from '../types/ink';
import { LiquidSurface } from '../ui/glass';
import { randomUuid } from '../utils/randomUuid';
import './imageWorkspace.css';

type Tool = 'pan' | 'region' | ImageAnnotation['kind'];
type Point = { x: number; y: number };
interface Size { width: number; height: number }
interface View extends Point { scale: number }
interface Gesture {
  id: number;
  tool: Tool;
  start: Point;
  origin: View;
  points: Point[];
}

const tools = [
  ['pan', Hand, '拖动画面'], ['ink', Pencil, '手写标注'], ['highlight', Highlighter, '高亮区域'],
  ['pin', MapPin, '添加图钉'], ['region', ScanLine, '框选并链接到画布'],
] as const;
const fullImage = { minX: 0, minY: 0, maxX: 1, maxY: 1 };

export async function imageBlob(workspaceId: string, resource: WorkspaceResource, signal: AbortSignal) {
  const hash = resource.blobId;
  if (!hash) throw new Error('缺少图片文件');
  const shareHeaders = getGuestShareAuthHeaders();
  if (shareHeaders) {
    return createSyncClient({ serverUrl: useCollabStore.getState().serverUrl, shareHeaders }).downloadBlob(hash, undefined, { signal });
  }
  const local = await inkDb.blobs.get(hash);
  if (local) return local.blob;
  const { syncEnabled, serverUrl, authToken, accountId } = useInkStore.getState().workspaceSettings;
  if (!syncEnabled || !serverUrl.trim()) throw new Error('图片未缓存，请连接同步服务');
  return downloadDocumentBlob({ serverUrl, authToken, accountId }, hash, undefined,
    { signal, documentId: workspaceId, name: resource.label });
}

function bounds(points: Point[]): BBox {
  const a = points[0];
  const b = points.at(-1)!;
  return { minX: Math.min(a.x, b.x), minY: Math.min(a.y, b.y), maxX: Math.max(a.x, b.x), maxY: Math.max(a.y, b.y) };
}

function fit(viewport: Size, image: Size, region: BBox): View {
  const width = Math.max(1, (region.maxX - region.minX) * image.width);
  const height = Math.max(1, (region.maxY - region.minY) * image.height);
  const scale = Math.min(32, viewport.width / width, viewport.height / height) * (region === fullImage ? 0.96 : 0.76);
  return { scale, x: (viewport.width - (region.minX + region.maxX) * image.width * scale) / 2,
    y: (viewport.height - (region.minY + region.maxY) * image.height * scale) / 2 };
}

function boxRect(box: BBox, size: Size) {
  return { x: box.minX * size.width, y: box.minY * size.height,
    width: (box.maxX - box.minX) * size.width, height: (box.maxY - box.minY) * size.height };
}

function mark(kind: Tool, points: Point[], size: Size) {
  if (!points.length) return null;
  const { width, height } = size;
  if (kind === 'pin') return <circle className="image-pin" cx={points[0].x * width} cy={points[0].y * height} r={6} />;
  if (kind === 'ink') return <polyline className="image-ink"
    points={points.map(({ x, y }) => `${x * width},${y * height}`).join(' ')} />;
  return <rect className={kind === 'region' ? 'image-region' : 'image-highlight'} {...boxRect(bounds(points), size)} />;
}

export function ImageWorkspace({ workspaceId, paneId, resource, readOnly, getCanvasCenter }: ResourcePaneProps) {
  const surface = useRef<HTMLDivElement>(null);
  const gesture = useRef<Gesture | null>(null);
  const [tool, setTool] = useState<Tool>('pan');
  const [url, setUrl] = useState('');
  const [retry, setRetry] = useState(0);
  const [error, setError] = useState('');
  const [feedback, setFeedback] = useState('');
  const [size, setSize] = useState<Size>();
  const [viewport, setViewport] = useState<Size>({ width: 0, height: 0 });
  const [view, setView] = useState<View>();
  const [region, setRegion] = useState(fullImage);
  const [pulse, setPulse] = useState<BBox>();
  const [draft, setDraft] = useState<Gesture>();
  const fitted = size && viewport.width && viewport.height ? fit(viewport, size, region) : undefined;
  const current = view ?? fitted;
  const annotations = resource.annotations ?? [];

  useEffect(() => {
    const controller = new AbortController();
    let objectUrl: string | undefined;
    setError('');
    setSize(undefined);
    setUrl('');
    void imageBlob(workspaceId, resource, controller.signal).then((blob) => {
      if (controller.signal.aborted) return;
      const typed = resource.mimeType?.startsWith('image/') ? blob.slice(0, blob.size, resource.mimeType) : blob;
      objectUrl = URL.createObjectURL(typed);
      setUrl(objectUrl);
    }).catch(() => {
      if (!controller.signal.aborted) setError('无法读取图片，请检查同步连接');
    });
    return () => {
      controller.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [workspaceId, resource.blobId, resource.mimeType, retry]);

  useLayoutEffect(() => {
    const node = surface.current!;
    const measure = () => {
      const { width, height } = node.getBoundingClientRect();
      setViewport({ width, height });
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, []);

  useResourceJump(workspaceId, paneId, resource.id, (anchor) => {
    if (anchor.kind !== 'image-region') return;
    const box = { ...anchor.bbox };
    setRegion(box);
    setView(undefined);
    setPulse(box);
  });

  const ready = Boolean(current && size);
  useEffect(() => {
    if (!pulse || !ready) return;
    const timer = window.setTimeout(() => setPulse(undefined), 1800);
    return () => window.clearTimeout(timer);
  }, [pulse, ready]);
  useEffect(() => {
    if (!feedback) return;
    const timer = window.setTimeout(() => setFeedback(''), 3000);
    return () => window.clearTimeout(timer);
  }, [feedback]);

  function zoom(scale: number, x = viewport.width / 2, y = viewport.height / 2) {
    if (!current || gesture.current) return;
    const next = Math.max(Math.min(0.01, fitted?.scale ?? 0.01), Math.min(32, scale));
    setView({ scale: next, x: x - (x - current.x) * next / current.scale, y: y - (y - current.y) * next / current.scale });
  }

  useEffect(() => {
    const node = surface.current!;
    function wheel(event: WheelEvent) {
      event.preventDefault();
      if (!current) return;
      const rect = node.getBoundingClientRect();
      zoom(current.scale * Math.exp(-normalizeWheelDelta(event.deltaY, event.deltaMode) * 0.002),
        event.clientX - rect.left, event.clientY - rect.top);
    }
    node.addEventListener('wheel', wheel, { passive: false });
    return () => node.removeEventListener('wheel', wheel);
  }, [current]);

  function point(event: PointerEvent, origin: View): Point {
    const rect = surface.current!.getBoundingClientRect();
    const unit = (value: number) => Math.min(1, Math.max(0, value));
    return { x: unit((event.clientX - rect.left - origin.x) / (size!.width * origin.scale)),
      y: unit((event.clientY - rect.top - origin.y) / (size!.height * origin.scale)) };
  }

  function start(event: PointerEvent<HTMLDivElement>) {
    if (!current || event.button !== 0 || gesture.current) return;
    const active = readOnly ? 'pan' : tool;
    if (active !== 'pan' && event.target === event.currentTarget) return;
    event.currentTarget.setPointerCapture?.(event.pointerId);
    gesture.current = { id: event.pointerId, tool: active, start: { x: event.clientX, y: event.clientY },
      origin: current, points: [point(event, current)] };
  }

  function move(event: PointerEvent<HTMLDivElement>) {
    const action = gesture.current;
    if (!action || action.id !== event.pointerId) return;
    if (action.tool === 'pan') {
      setView({ ...action.origin, x: action.origin.x + event.clientX - action.start.x,
        y: action.origin.y + event.clientY - action.start.y });
    } else {
      const next = point(event, action.origin);
      if (action.tool === 'ink') action.points.push(next);
      else action.points[action.tool === 'pin' ? 0 : 1] = next;
      setDraft({ ...action });
    }
  }

  function changeAnnotations(change: (items: ImageAnnotation[]) => ImageAnnotation[]) {
    void updateWorkspaceConfig(workspaceId, (config) => ({ ...config, resources: config.resources.map((item) =>
      item.id === resource.id ? { ...item, annotations: change(item.annotations ?? []) } : item) }), { recordHistory: true })
      .catch(() => setFeedback('无法保存标注'));
  }

  function cancel() {
    gesture.current = null;
    setDraft(undefined);
  }

  function finish(event: PointerEvent<HTMLDivElement>) {
    const action = gesture.current;
    if (!action || action.id !== event.pointerId) return;
    move(event);
    cancel();
    const { tool: kind, points } = action;
    if (kind === 'pan' || readOnly) return;
    if (kind === 'highlight' || kind === 'region') {
      const bbox = bounds(points);
      if (bbox.minX === bbox.maxX || bbox.minY === bbox.maxY) return;
      if (kind === 'region') {
        setPulse(bbox);
        void captureResourceAnchor(workspaceId, resource, { kind: 'image-region', bbox }, undefined, getCanvasCenter)
          .then(() => setFeedback('已将选区链接添加到画布'), () => setFeedback('无法添加选区链接'));
        return;
      }
    }
    changeAnnotations((items) => [...items, { id: randomUuid(), kind, points }]);
  }

  const display = current && size ? { width: size.width * current.scale, height: size.height * current.scale } : undefined;
  return <section className="image-workspace" aria-label={resource.label}>
    <div className="image-viewport" data-tool={readOnly ? 'pan' : tool} ref={surface}
      onPointerDown={start} onPointerMove={move} onPointerUp={finish} onPointerCancel={cancel} onLostPointerCapture={cancel}>
      {url && <div className="image-plane" style={{ ...display, visibility: display ? 'visible' : 'hidden',
        transform: current && `translate(${current.x}px, ${current.y}px)` }}>
        <img src={url} alt={resource.label} draggable={false} onError={() => setError('无法解码此图片')}
          onLoad={({ currentTarget }) => setSize({ width: currentTarget.naturalWidth, height: currentTarget.naturalHeight })} />
        {display && <svg width="100%" height="100%" aria-hidden="true">
          {annotations.map(({ id, kind, points }) => <g key={id} data-annotation={kind}>{mark(kind, points, display)}</g>)}
          {draft && mark(draft.tool, draft.points, display)}
          {pulse && <rect className="image-region is-pulsing" {...boxRect(pulse, display)} />}
        </svg>}
      </div>}
    </div>
    {error ? <div className="image-message" role="alert">{error} <button onClick={() => setRetry(retry + 1)}>重试</button></div>
      : !ready && <div className="image-message" role="status">正在载入图片…</div>}
    {feedback && <div className="image-message" role="status">{feedback}</div>}
    <LiquidSurface tier="control" className="image-toolbar" bucket="lg-refract-pill-sm" role="toolbar" aria-label="图片工具">
      {!readOnly && tools.map(([name, Icon, label]) => <button key={name} title={label} aria-label={label}
        aria-pressed={tool === name} onClick={() => setTool(name)}><Icon /></button>)}
      {!readOnly && <button title="撤销标注" aria-label="撤销标注" disabled={!annotations.length}
        onClick={() => changeAnnotations((items) => items.slice(0, -1))}><Undo2 /></button>}
      <button title="缩小" aria-label="缩小" onClick={() => current && zoom(current.scale / 1.25)}><Minus /></button>
      <button title="原始大小 (100%)" aria-label="原始大小 (100%)" onClick={() => zoom(1)}>
        {current ? Math.round(current.scale * 100) + '%' : '100%'}
      </button>
      <button title="放大" aria-label="放大" onClick={() => current && zoom(current.scale * 1.25)}><Plus /></button>
      <button title="适应窗口" aria-label="适应窗口" onClick={() => { setRegion(fullImage); setView(undefined); }}><Maximize /></button>
    </LiquidSurface>
  </section>;
}
