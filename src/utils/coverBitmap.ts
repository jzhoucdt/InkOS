export function coverDataBytes(dataUrl: string) {
  const decoded = atob(dataUrl.slice(dataUrl.indexOf(',') + 1));
  const bytes = new Uint8Array(decoded.length);
  for (let index = 0; index < decoded.length; index++) bytes[index] = decoded.charCodeAt(index);
  return bytes;
}

async function coverBlob(dataUrl: string) {
  const header = /^data:(image\/[^;,]+);base64,/i.exec(dataUrl);
  if (!header) throw new Error('Expected a cover image data URL');
  try {
    const response = await fetch(dataUrl);
    if (response.ok) return await response.blob();
  } catch {}
  return new Blob([coverDataBytes(dataUrl)], { type: header[1] });
}

export async function decodeCoverBitmap(source: Blob | string) {
  if (typeof createImageBitmap !== 'function') return;
  try {
    return await createImageBitmap(typeof source === 'string' ? await coverBlob(source) : source);
  } catch {
    return undefined;
  }
}
