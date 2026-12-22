import type { PDFDocumentProxy } from 'pdfjs-dist';
import { suiteConfig } from '../config/suiteConfig';
import { getLocalBlob } from '../services/localDataService';
import { openPdfSourceWithWaterfall } from '../services/syncService';
import { getGuestShareAuthHeaders, useCollabStore } from '../store/collabStore';
import { useInkStore } from '../store/useInkStore';
import type { InkPdfRangeTransport } from './inkPdfRangeTransport';
import type { loadPdf } from './pdfLoader';
import { prepareRasterBlob, registerPdfRasterSource } from './pdfRasterBackend';

interface FrameSource {
  docId: string;
  sha256: string;
  workspaceId: string;
  name: string;
}

export interface FrameSourceState {
  pdf?: PDFDocumentProxy;
  error?: string;
}

type Listener = (state: FrameSourceState) => void;

interface OpenSource {
  controller: AbortController;
  state: FrameSourceState;
  listeners: Set<Listener>;
}

const openSources = new Map<string, OpenSource>();

async function openSource(options: FrameSource, signal: AbortSignal, update: Listener) {
  let task: ReturnType<typeof loadPdf> | undefined;
  let range: InkPdfRangeTransport | undefined;
  let releaseRaster: (() => void) | undefined;
  const destroyTask = () => {
    releaseRaster?.();
    releaseRaster = undefined;
    const previous = task;
    task = undefined;
    return previous?.destroy().catch(() => undefined);
  };
  const dispose = () => {
    range?.abort();
    void destroyTask();
  };
  signal.addEventListener('abort', dispose, { once: true });

  async function open(input: Parameters<typeof loadPdf>[0], original?: Blob) {
    const { loadPdf } = await import('./pdfLoader');
    signal.throwIfAborted();
    const blob = input instanceof Uint8Array && prepareRasterBlob(input, original);
    task = loadPdf(input);
    const pdf = await task.promise;
    signal.throwIfAborted();
    if (blob) releaseRaster = registerPdfRasterSource(pdf, blob, options.sha256);
    return pdf;
  }

  try {
    const blob = await getLocalBlob(options.sha256);
    signal.throwIfAborted();
    if (blob) {
      update({ pdf: await open(new Uint8Array(await blob.arrayBuffer()), blob) });
      return;
    }

    const room = useCollabStore.getState();
    const shareHeaders = room.workspaceId === options.workspaceId ? getGuestShareAuthHeaders() : null;
    const settings = useInkStore.getState().workspaceSettings;
    if (!shareHeaders && (!settings.syncEnabled || !settings.serverUrl.trim() || (suiteConfig.cloud?.enabled && !settings.authToken))) {
      update({ error: '找不到 PDF 源文件' });
      return;
    }
    const sync = shareHeaders ? { serverUrl: room.serverUrl, shareHeaders }
      : { serverUrl: settings.serverUrl, authToken: settings.authToken, accountId: settings.accountId };
    signal.throwIfAborted();
    const source = await openPdfSourceWithWaterfall(sync, { ...options, signal });
    if (source.mode === 'bytes') {
      update({ pdf: await open(source.bytes) });
      return;
    }

    range = source.rangeTransport;
    signal.throwIfAborted();
    const failure = range.failure.then((error: unknown) => { throw error; });
    try {
      update({ pdf: await Promise.race([open(range), failure]) });
      await failure;
    } catch {
      signal.throwIfAborted();
      update({});
      range.abort();
      await destroyTask();
      update({ pdf: await open(await source.fallbackDownload(signal)) });
    }
  } catch (error) {
    dispose();
    if (!signal.aborted) update({ error: error instanceof Error && error.name === 'PasswordException'
      ? '这份 PDF 需要密码' : '无法打开 PDF' });
  }
}

/** Share the PDF worker among mounted frames that reference the same source. */
export function subscribePageFrameSource(options: FrameSource, listener: Listener): () => void {
  const key = JSON.stringify([options.workspaceId, options.docId, options.sha256]);
  let source = openSources.get(key);
  if (!source) {
    const entry: OpenSource = { controller: new AbortController(), state: {}, listeners: new Set() };
    source = entry;
    openSources.set(key, entry);
    void openSource(options, entry.controller.signal, (state) => {
      if (entry.controller.signal.aborted) return;
      entry.state = state;
      entry.listeners.forEach((notify) => notify(state));
    });
  }
  source.listeners.add(listener);
  listener(source.state);
  return () => {
    source.listeners.delete(listener);
    if (source.listeners.size) return;
    openSources.delete(key);
    source.controller.abort();
  };
}
