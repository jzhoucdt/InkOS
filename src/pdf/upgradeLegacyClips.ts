import type { PDFDocumentProxy } from 'pdfjs-dist';
import { inkDb } from '../db/inkDb';
import { useInkStore } from '../store/useInkStore';
import { type PdfClipCard } from '../types/ink';
import { capturePdfRegionToDataUrl, computeClipCaptureScale } from './pdfClipCapture';
import { extractInlineImageToBlob } from '../sync/clipBlobStorage';
import { getHardwareProfile } from '../runtime/hardwareProfile';

const checkedLegacyClips = new Set<string>();
let upgradeQueue: Promise<unknown> = Promise.resolve();

export function resetCheckedLegacyClipsForTest() {
  checkedLegacyClips.clear();
}

function waitForIdle(signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise((resolve, reject) => {
    const idle = typeof window.requestIdleCallback === 'function' && typeof window.cancelIdleCallback === 'function';
    const done = () => { signal.removeEventListener('abort', cancel); resolve(); };
    const handle = idle ? window.requestIdleCallback(done, { timeout: 1500 }) : window.setTimeout(done, 30);
    function cancel() {
      if (idle) window.cancelIdleCallback(handle);
      else window.clearTimeout(handle);
      reject(signal.reason);
    }
    signal.addEventListener('abort', cancel, { once: true });
  });
}

export function pngDataUrlWidth(dataUrl: string): number {
  const prefix = 'data:image/png;base64,';
  if (!dataUrl.startsWith(prefix)) return 0;
  try {
    // Read only the PNG signature and IHDR, regardless of the size of the image.
    const header = atob(dataUrl.slice(prefix.length, prefix.length + 32));
    if (header.slice(0, 8) !== '\x89PNG\r\n\x1a\n' || header.slice(12, 16) !== 'IHDR' || header.length < 24) return 0;
    const bytes = Uint8Array.from(header, (char) => char.charCodeAt(0));
    return new DataView(bytes.buffer).getUint32(16);
  } catch { return 0; }
}

function naturalWidth(dataUrl: string, signal: AbortSignal): number | Promise<number> {
  if (dataUrl.startsWith('data:image/png;')) return pngDataUrlWidth(dataUrl);
  if (!dataUrl.startsWith('data:image/') || signal.aborted) return 0;
  return new Promise((resolve) => {
    const image = new Image();
    const finish = () => {
      signal.removeEventListener('abort', cancel);
      image.onload = image.onerror = null;
      clearTimeout(timeout);
      resolve(image.naturalWidth);
    };
    const cancel = () => { finish(); image.removeAttribute('src'); };
    const timeout = setTimeout(cancel, 2000);
    signal.addEventListener('abort', cancel, { once: true });
    image.onload = image.onerror = finish;
    image.src = dataUrl;
  });
}

export function matchesClipCapture(current: PdfClipCard, expected: PdfClipCard): boolean {
  const a = current.sourceRect;
  const b = expected.sourceRect;
  return current.targetId === expected.targetId && current.sourceDocId === expected.sourceDocId &&
    current.sourcePage === expected.sourcePage && current.imageDataUrl === expected.imageDataUrl &&
    a.minX === b.minX && a.minY === b.minY && a.maxX === b.maxX && a.maxY === b.maxY;
}

export async function upgradeLegacyClips(pdf: PDFDocumentProxy, docId: string, signal: AbortSignal) {
  try {
    await waitForIdle(signal);
    const persisted = await inkDb.clips.where('sourceDocId').equals(docId).toArray().catch(() => []);
    const candidates = new Map(persisted.map((clip) => [clip.id, clip]));
    for (const clips of Object.values(useInkStore.getState().clipsByTarget)) {
      for (const clip of clips) if (clip.sourceDocId === docId) candidates.set(clip.id, clip);
    }
    for (const clip of candidates.values()) {
      signal.throwIfAborted();
      if (checkedLegacyClips.has(clip.id) || clip.sourcePage <= 0 || clip.sourcePage > pdf.numPages) continue;
      const upgrade = upgradeQueue.then(async () => {
        if (checkedLegacyClips.has(clip.id)) return;
        await waitForIdle(signal);
        const pixels = await naturalWidth(clip.imageDataUrl, signal);
        signal.throwIfAborted();
        const width = Math.max(1, clip.sourceRect.maxX - clip.sourceRect.minX);
        const height = Math.max(1, clip.sourceRect.maxY - clip.sourceRect.minY);
        // Store a retina capture on capable devices, but avoid forcing 2x DPR on constrained 1x displays.
        const minDpr = getHardwareProfile().budgets.pdfClip.minLegacyDpr;
        const dpr = Math.max(minDpr, window.devicePixelRatio || 1);
        const scale = computeClipCaptureScale(width, height, dpr);
        if (pixels > 0 && pixels < width * 2.8 && pixels < 2600 && pixels < width * scale) {
          const page = await pdf.getPage(clip.sourcePage);
          const hiResUrl = await capturePdfRegionToDataUrl(pdf, page, clip.sourceRect, dpr, signal);
          signal.throwIfAborted();
          const state = useInkStore.getState();
          const current = state.clipsByTarget[clip.targetId]?.find(({ id }) => id === clip.id);
          if (current && matchesClipCapture(current, clip)) {
            state.updateClipCard(clip.targetId, clip.id, { imageDataUrl: hiResUrl }, { silentImageUpgrade: true });
          } else if (!current) {
            // A queued deletion must reach IndexedDB before checking an unloaded row.
            await state.flushPersistence();
            signal.throwIfAborted();
            const latest = useInkStore.getState();
            const nowLoaded = latest.clipsByTarget[clip.targetId]?.find(({ id }) => id === clip.id);
            if (nowLoaded && matchesClipCapture(nowLoaded, clip)) {
              latest.updateClipCard(clip.targetId, clip.id, { imageDataUrl: hiResUrl }, { silentImageUpgrade: true });
            } else if (!nowLoaded) {
              const metadata = await extractInlineImageToBlob(hiResUrl);
              await inkDb.clips.where(':id').equals(clip.id).modify((row) => {
                if (!signal.aborted && matchesClipCapture(row, clip)) Object.assign(row, metadata, { imageDataUrl: '' });
              });
            }
          }
        }
        if (!signal.aborted) checkedLegacyClips.add(clip.id);
      });
      upgradeQueue = upgrade.catch(() => undefined);
      await upgradeQueue;
    }
  } catch { /* Upgrades are best-effort and should never affect opening a document. */ }
}
