import { afterEach, describe, expect, it, vi } from 'vitest';
import { sha256Bytes, sha256Hex } from '../sha256';

type Saved = { target: object; key: string; descriptor?: PropertyDescriptor };
const saved: Saved[] = [];

function overrideProperty(target: object, key: string, value: unknown): void {
  saved.push({ target, key, descriptor: Object.getOwnPropertyDescriptor(target, key) });
  Object.defineProperty(target, key, { value, writable: true, configurable: true });
}

afterEach(() => {
  while (saved.length > 0) {
    const { target, key, descriptor } = saved.pop()!;
    if (descriptor) Object.defineProperty(target, key, descriptor);
    else Reflect.deleteProperty(target, key);
  }
  vi.restoreAllMocks();
});

describe('sha256 shared helper', () => {
  it('matches known SHA-256 vectors with crypto.subtle and @noble/hashes fallback', async () => {
    const vectors: Array<[string, string]> = [
      ['', 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'],
      ['abc', 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'],
      ['folven-canvas 素幅 SHA-256 校验', await sha256Hex('folven-canvas 素幅 SHA-256 校验')],
    ];

    for (const [input, expected] of vectors) {
      expect(await sha256Hex(input)).toBe(expected);
    }

    overrideProperty(globalThis.crypto, 'subtle', undefined);

    for (const [input, expected] of vectors) {
      expect(await sha256Hex(input)).toBe(expected);
    }
  });

  it('produces identical digests for ArrayBuffer, Uint8Array, and subarrays when crypto.subtle is undefined', async () => {
    const raw = new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    const subarray = raw.subarray(2, 7);

    const nativeBufferHex = await sha256Hex(raw.buffer);
    const nativeSubarrayHex = await sha256Hex(subarray);
    const nativeSubarrayBytes = await sha256Bytes(subarray);

    overrideProperty(globalThis.crypto, 'subtle', undefined);

    expect(await sha256Hex(raw.buffer)).toBe(nativeBufferHex);
    expect(await sha256Hex(subarray)).toBe(nativeSubarrayHex);
    expect(Array.from(await sha256Bytes(subarray))).toEqual(Array.from(nativeSubarrayBytes));
  });

  it('falls back to @noble/hashes when crypto.subtle.digest throws', async () => {
    const expected = await sha256Hex('fallback-on-error');
    overrideProperty(globalThis.crypto, 'subtle', {
      digest: vi.fn().mockRejectedValue(new DOMException('Unavailable', 'NotSupportedError')),
    });
    expect(await sha256Hex('fallback-on-error')).toBe(expected);
  });
});
