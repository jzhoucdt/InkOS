/** Typed HTTP helpers for loading bundled local static assets (fonts, PDF resources). */

export async function fetchLocalAssetBlob(url: string, signal?: AbortSignal): Promise<Blob | null> {
  try {
    const response = await fetch(url, signal ? { signal } : undefined);
    if (!response.ok) return null;
    return await response.blob();
  } catch {
    return null;
  }
}

export async function fetchLocalAssetBytes(url: string, resourceName: string, signal?: AbortSignal): Promise<Uint8Array> {
  const response = await fetch(url, signal ? { signal } : undefined);
  if (!response.ok) throw new Error(`Could not load PDF resource: ${resourceName}`);
  return new Uint8Array(await response.arrayBuffer());
}

export async function fetchLocalAssetBuffer(url: string, errorPrefix: string, signal?: AbortSignal): Promise<ArrayBuffer> {
  const response = await fetch(url, signal ? { signal } : undefined);
  if (!response.ok) throw new Error(`${errorPrefix} (${response.status})`);
  return response.arrayBuffer();
}
