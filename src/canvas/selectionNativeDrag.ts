import { invoke, isTauri } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';

const listeners = new Set<(active: boolean) => void>();
let active = false;
let generation = 0;
let settleTimer: ReturnType<typeof setTimeout> | null = null;
let nativeSubscriptionStarted = false;

function publish(next: boolean) {
  if (active === next) return;
  active = next;
  listeners.forEach((listener) => listener(active));
}

function beginNativeSelectionDrag() {
  generation += 1;
  if (settleTimer) clearTimeout(settleTimer);
  settleTimer = null;
  publish(true);
}

function endNativeSelectionDrag() {
  const settledGeneration = ++generation;
  if (settleTimer) clearTimeout(settleTimer);
  settleTimer = setTimeout(() => {
    if (generation === settledGeneration) publish(false);
    settleTimer = null;
  }, 300);
}

export function isNativeSelectionDragActive(): boolean {
  return active;
}

export function subscribeNativeSelectionDrag(listener: (active: boolean) => void): () => void {
  listeners.add(listener);
  listener(active);
  if (!nativeSubscriptionStarted && isTauri()) {
    nativeSubscriptionStarted = true;
    try {
      void listen<boolean>('inkos://native-selection-drag-state', (event) => {
        if (event.payload) beginNativeSelectionDrag();
        else endNativeSelectionDrag();
      }).catch(() => {
        nativeSubscriptionStarted = false;
      });
    } catch {
      nativeSubscriptionStarted = false;
    }
  }
  return () => listeners.delete(listener);
}

export function resetNativeSelectionDragStateForTests() {
  if (settleTimer) clearTimeout(settleTimer);
  settleTimer = null;
  generation += 1;
  active = false;
  listeners.forEach((listener) => listener(false));
}

export interface StagedSelectionDrag {
  stagedId: string;
  path: string;
}

export interface StartSelectionNativeDragOptions {
  blob: Blob;
  stagedId?: string;
  pointerType?: 'mouse' | 'pen' | 'touch';
  originScreenX?: number;
  originScreenY?: number;
  originClientX?: number;
  originClientY?: number;
  previewWidth?: number;
  previewHeight?: number;
  dpr?: number;
}

interface NativeDragResponse {
  status: 'dropped' | 'cancelled' | 'released' | 'busy' | 'unsupported';
  path?: string;
  dropEffect?: number;
}

async function blobBase64(blob: Blob): Promise<string> {
  const buffer = typeof blob.arrayBuffer === 'function'
    ? await blob.arrayBuffer()
    : await new Promise<ArrayBuffer>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => reader.result instanceof ArrayBuffer ? resolve(reader.result) : reject(new Error('Unable to read PNG blob'));
      reader.onerror = () => reject(reader.error ?? new Error('Unable to read PNG blob'));
      reader.readAsArrayBuffer(blob);
    });
  const bytes = new Uint8Array(buffer);
  const parts: string[] = [];
  const chunkSize = 0x7ffe;
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    parts.push(btoa(String.fromCharCode(...bytes.subarray(offset, Math.min(offset + chunkSize, bytes.length)))));
  }
  return parts.join('');
}

async function copyPng(blob: Blob): Promise<void> {
  if (navigator.clipboard?.write && typeof ClipboardItem !== 'undefined') {
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
    return;
  }
  throw new Error('Image clipboard is unavailable');
}

export async function stageSelectionNativeDrag(blob: Blob): Promise<StagedSelectionDrag | null> {
  if (!isTauri()) return null;
  try {
    return await invoke<StagedSelectionDrag>('stage_native_selection_drag', { pngBase64: await blobBase64(blob) });
  } catch {
    return null;
  }
}

/** Starts an OS file drag when available and falls back to copying the PNG. */
export async function startSelectionNativeDrag(input: Blob | StartSelectionNativeDragOptions): Promise<'dropped' | 'cancelled' | 'released' | 'copied'> {
  const options = input instanceof Blob ? { blob: input } : input;
  const { blob } = options;
  if (isTauri()) {
    beginNativeSelectionDrag();
    try {
      const request = {
        ...(options.stagedId ? { stagedId: options.stagedId } : { pngBase64: await blobBase64(blob) }),
        pointerType: options.pointerType,
        originScreenX: options.originScreenX,
        originScreenY: options.originScreenY,
        originClientX: options.originClientX,
        originClientY: options.originClientY,
        previewWidth: options.previewWidth,
        previewHeight: options.previewHeight,
        dpr: options.dpr,
      };
      const result = await invoke<NativeDragResponse>('start_native_selection_drag', { request });
      if (result.status === 'dropped' || result.status === 'cancelled' || result.status === 'released') return result.status;
      if (result.status === 'busy') return 'cancelled';
    } catch {
      // Browser clipboard remains available when native drag cannot start.
    } finally {
      endNativeSelectionDrag();
    }
  }
  await copyPng(blob);
  return 'copied';
}
