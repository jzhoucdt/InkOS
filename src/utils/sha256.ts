function toUint8Array(input: string | ArrayBuffer | ArrayBufferView): Uint8Array<ArrayBuffer> {
  if (typeof input === 'string') {
    return new TextEncoder().encode(input) as Uint8Array<ArrayBuffer>;
  }
  if (input instanceof ArrayBuffer) {
    return new Uint8Array(input);
  }
  return new Uint8Array(input.buffer as ArrayBuffer, input.byteOffset, input.byteLength);
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** Computes a SHA-256 digest using Web Crypto when available, falling back to @noble/hashes on plain HTTP origins. */
export async function sha256Bytes(input: string | ArrayBuffer | ArrayBufferView): Promise<Uint8Array> {
  const bytes = toUint8Array(input);
  const subtle = globalThis.crypto?.subtle;
  if (subtle && typeof subtle.digest === 'function') {
    try {
      return new Uint8Array(await subtle.digest('SHA-256', bytes));
    } catch {
      // Fall back to pure JS SHA-256 when Web Crypto is restricted or unavailable.
    }
  }
  const { sha256 } = await import('@noble/hashes/sha2.js');
  return sha256(bytes);
}

/** Computes a lowercase hexadecimal SHA-256 digest with automatic @noble/hashes fallback. */
export async function sha256Hex(input: string | ArrayBuffer | ArrayBufferView): Promise<string> {
  return bytesToHex(await sha256Bytes(input));
}
