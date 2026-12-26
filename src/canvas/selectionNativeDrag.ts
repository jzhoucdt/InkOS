import { invoke, isTauri } from '@tauri-apps/api/core';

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
    try {
      const request = {
        ...(options.stagedId ? { stagedId: options.stagedId } : { pngBase64: await blobBase64(blob) }),
        pointerType: options.pointerType,
        originScreenX: options.originScreenX,
        originScreenY: options.originScreenY,
        previewWidth: options.previewWidth,
        previewHeight: options.previewHeight,
        dpr: options.dpr,
      };
      const result = await invoke<NativeDragResponse>('start_native_selection_drag', { request });
      if (result.status === 'dropped' || result.status === 'cancelled' || result.status === 'released') return result.status;
      if (result.status === 'busy') return 'cancelled';
    } catch {
      // Browser clipboard remains available when native drag cannot start.
    }
  }
  await copyPng(blob);
  return 'copied';
}
