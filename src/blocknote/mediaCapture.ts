import { imageBlob } from '../image/ImageWorkspace';
import { listPdfPages, VIRTUAL_PDF_PAGE_SIZE } from '../pdf/pdfPageOrder';
import { getGuestShareAuthHeaders, useCollabStore } from '../store/collabStore';
import { renderSpatialAnchorPreview } from '../store/spatialLinkPreview';
import { useInkStore } from '../store/useInkStore';
import type { InkDocument, PdfClipCard, SpatialAnchor, WorkspaceResource } from '../types/ink';
import { createExternalVideoRangeSource, createVideoRangeSource } from '../video/videoRangeSource';
import { playbackConfig } from '../video/VideoWorkspace';
import type { MediaRef } from './blockModel';
import { toBBox, toBounds } from './canvasPreview';

function snapshot(source: HTMLVideoElement | HTMLImageElement) {
  const [width, height] = source instanceof HTMLVideoElement
    ? [source.videoWidth, source.videoHeight] : [source.naturalWidth, source.naturalHeight];
  if (!width || !height) return;
  const scale = Math.min(1, 800 / Math.max(width, height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(width * scale));
  canvas.height = Math.max(1, Math.round(height * scale));
  const context = canvas.getContext('2d');
  if (!context) return;
  try {
    context.drawImage(source, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL('image/webp', 0.84);
  } catch {
    // Some remote players allow seeking but deny pixel access.
    return;
  }
}

function waitForFrame(video: HTMLVideoElement, event: 'loadeddata' | 'seeked') {
  return new Promise<void>((resolve, reject) => {
    const cleanup = () => {
      window.clearTimeout(timer);
      video.removeEventListener(event, ready);
      video.removeEventListener('error', fail);
    };
    const ready = () => { cleanup(); resolve(); };
    const fail = () => { cleanup(); reject(new Error('无法读取视频帧')); };
    const timer = window.setTimeout(fail, 12000);
    video.addEventListener(event, ready);
    video.addEventListener('error', fail);
  });
}

async function videoReference(resource: WorkspaceResource, position?: number): Promise<MediaRef> {
  const player = Array.from(document.querySelectorAll<HTMLVideoElement>('[data-video-resource] video:not([aria-hidden="true"])'))
    .find((video) => video.closest<HTMLElement>('[data-video-resource]')?.dataset.videoResource === resource.id);
  const timestampSec = position ?? player?.currentTime ?? 0;
  const ref: MediaRef = { kind: 'video', title: resource.label, resourceId: resource.id, timestampSec };
  const externalSource = resource.externalSource;
  if (externalSource && (useCollabStore.getState().mode === 'guest' || getGuestShareAuthHeaders())) return ref;
  if (player && timestampSec === player.currentTime) return { ...ref, snapshot: snapshot(player) };
  // Use a separate decoder so a requested timestamp never moves the playing video.
  const video = document.createElement('video');
  video.crossOrigin = 'anonymous';
  video.muted = true;
  video.playsInline = true;
  let url = '';
  const setUrl = (next: string) => { url = next; };
  const source = externalSource
    ? createExternalVideoRangeSource(externalSource, setUrl)
    : createVideoRangeSource(resource.blobId ?? '', playbackConfig(), setUrl, resource.mimeType);
  try {
    await source.ready;
    const ready = waitForFrame(video, 'loadeddata');
    video.src = url;
    if (externalSource) {
      // Use the time reference if the server doesn't permit CORS frame access.
      if (!await ready.then(() => true, () => false)) return ref;
    } else await ready;
    if (timestampSec > video.duration) throw new Error('时间超出视频长度');
    if (timestampSec > 0) {
      const seek = waitForFrame(video, 'seeked');
      video.currentTime = timestampSec;
      await seek;
    }
    return { ...ref, snapshot: snapshot(video) };
  } finally {
    video.removeAttribute('src');
    video.load();
    source.dispose();
  }
}

export function mediaAnchor(workspaceId: string, resource: WorkspaceResource, ref: MediaRef): SpatialAnchor {
  const bbox = toBBox(ref.bounds ?? { x: 0, y: 0, width: 1, height: 1 });
  if (ref.kind === 'pdf') {
    const docId = resource.docId ?? resource.id;
    return { kind: 'pdf-region', docId, targetId: `pdf-page:${docId}:${ref.pageId ?? ref.pageNumber ?? 1}`,
      pageNumber: ref.pageNumber, bbox };
  }
  return { docId: workspaceId, targetId: `doc:${workspaceId}`, resourceId: ref.resourceId, bbox,
    kind: ref.kind === 'video' ? 'video-timestamp' : 'image-region', timestampSec: ref.timestampSec };
}

export async function captureMedia(workspaceId: string, resource: WorkspaceResource, position?: number, clip?: PdfClipCard): Promise<MediaRef> {
  if (position !== undefined && (!Number.isFinite(position) || position < 0)) throw new Error('位置无效');
  if (resource.kind === 'video') return videoReference(resource, position);
  const base = { title: resource.label, resourceId: resource.id };
  if (resource.kind === 'image') {
    const blob = await imageBlob(workspaceId, resource, new AbortController().signal);
    const image = new Image();
    image.src = URL.createObjectURL(blob);
    try {
      await image.decode();
      return { ...base, kind: 'image', snapshot: snapshot(image), bounds: { x: 0, y: 0, width: 1, height: 1 } };
    } finally {
      URL.revokeObjectURL(image.src);
    }
  }
  const { documents } = useInkStore.getState();
  const doc = documents.find((entry) => entry.id === (resource.docId ?? resource.id));
  if (!doc || doc.kind !== 'pdf') throw new Error('找不到来源文档');
  const pages = listPdfPages(doc.pageCount, doc.virtualPages, doc.hiddenPages);
  const pageNumber = clip ? pages.findIndex((page) => page.id === clip.sourcePage) + 1 : position ?? doc.readingState.page ?? 1;
  const pageId = pages[pageNumber - 1]?.id;
  if (!pageId) throw new Error('找不到指定页码');
  const ref: MediaRef = { ...base, kind: 'pdf', pageId, pageNumber, bounds: clip && toBounds(clip.sourceRect) };
  if (clip?.imageDataUrl) return { ...ref, snapshot: clip.imageDataUrl };
  const anchor = mediaAnchor(workspaceId, resource, ref);
  if (!ref.bounds) anchor.bbox = fullPageBounds(doc, pageId);
  const preview = await renderSpatialAnchorPreview(anchor, { documents, padding: 0 });
  return { ...ref, snapshot: preview?.dataUrl };
}

function fullPageBounds(doc: InkDocument, pageId: number) {
  // The preview renderer intersects this region with the PDF page's own viewport.
  const size = doc.virtualPages?.some((page) => page.id === pageId) ? VIRTUAL_PDF_PAGE_SIZE : { width: 1e6, height: 1e6 };
  return { minX: 0, minY: 0, maxX: size.width, maxY: size.height };
}
