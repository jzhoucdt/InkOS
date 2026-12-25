import { invoke, isTauri } from '@tauri-apps/api/core';

interface NativeDragResponse {
  status: 'dropped' | 'cancelled' | 'unsupported';
  path?: string;
}

async function blobBase64(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const parts: string[] = [];
  // Keep every non-final chunk divisible by three so base64 padding appears only once.
  const chunkSize = 0x7ffe;
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    const chunk = bytes.subarray(offset, Math.min(offset + chunkSize, bytes.length));
    parts.push(btoa(String.fromCharCode(...chunk)));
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

/** Starts an OS file drag when available and falls back to copying the PNG. */
export async function startSelectionNativeDrag(blob: Blob): Promise<'dropped' | 'cancelled' | 'copied'> {
  if (isTauri()) {
    try {
      const pngBase64 = await blobBase64(blob);
      const result = await invoke<NativeDragResponse>('start_native_selection_drag', { pngBase64 });
      if (result.status === 'dropped' || result.status === 'cancelled') return result.status;
    } catch {
      // Browser clipboard remains available when native drag cannot start.
    }
  }
  await copyPng(blob);
  return 'copied';
}
