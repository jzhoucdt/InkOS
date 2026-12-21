import { afterEach, describe, expect, it, vi } from 'vitest';
import { sha256Bytes, sha256Text } from '../sha256';

const ABC_HEX = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad';
const EMPTY_HEX = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
const UTF8_HEX = 'f47aa11b7ae60165e8981d7223aa4355d0c35ed30a90e28cdf14533eb74e642b';

describe('sha256', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('hashes text with sha256Text across WebCrypto and fallback paths', async () => {
    expect(await sha256Text('')).toBe(EMPTY_HEX);
    expect(await sha256Text('abc')).toBe(ABC_HEX);
    expect(await sha256Text('你好, world!')).toBe(UTF8_HEX);

    vi.stubGlobal('crypto', {});
    expect(await sha256Text('')).toBe(EMPTY_HEX);
    expect(await sha256Text('abc')).toBe(ABC_HEX);
    expect(await sha256Text('你好, world!')).toBe(UTF8_HEX);
  });

  it('hashes Uint8Array subarrays with non-zero byteOffset without leaking surrounding bytes', async () => {
    // Buffer contains "XXabcYY"; subarray isolates only "abc".
    const backing = new TextEncoder().encode('XXabcYY');
    const slice = backing.subarray(2, 5);
    const emptySlice = backing.subarray(4, 4);
    expect(slice.byteOffset).toBe(2);
    expect(slice.byteLength).toBe(3);

    expect(await sha256Bytes(slice)).toBe(ABC_HEX);
    expect(await sha256Bytes(emptySlice)).toBe(EMPTY_HEX);

    vi.stubGlobal('crypto', {});
    expect(await sha256Bytes(slice)).toBe(ABC_HEX);
    expect(await sha256Bytes(emptySlice)).toBe(EMPTY_HEX);
  });

  it('passes an exact ArrayBuffer slice to crypto.subtle.digest for Uint8Array subarrays', async () => {
    const backing = new TextEncoder().encode('prefix-abc-suffix');
    const slice = backing.subarray(7, 10);
    const digest = vi.fn(async (_algorithm: string, input: ArrayBuffer) => {
      expect(input).toBeInstanceOf(ArrayBuffer);
      expect([...new Uint8Array(input)]).toEqual([97, 98, 99]);
      return Uint8Array.from(ABC_HEX.match(/../g) ?? [], (byte) => parseInt(byte, 16)).buffer;
    });
    vi.stubGlobal('crypto', { subtle: { digest } });

    expect(await sha256Bytes(slice)).toBe(ABC_HEX);
    expect(digest).toHaveBeenCalledOnce();
  });

  it('falls back to @noble/hashes when crypto.subtle.digest rejects or throws', async () => {
    const rejectingDigest = vi.fn(async () => {
      throw new DOMException('SubtleCrypto unavailable', 'OperationError');
    });
    vi.stubGlobal('crypto', { subtle: { digest: rejectingDigest } });

    expect(await sha256Bytes(new TextEncoder().encode('abc'))).toBe(ABC_HEX);
    expect(await sha256Text('abc')).toBe(ABC_HEX);
    expect(rejectingDigest).toHaveBeenCalledTimes(2);

    const throwingDigest = vi.fn(() => {
      throw new Error('sync digest failure');
    });
    vi.stubGlobal('crypto', { subtle: { digest: throwingDigest } });

    expect(await sha256Bytes(new TextEncoder().encode('abc').buffer)).toBe(ABC_HEX);
    expect(throwingDigest).toHaveBeenCalledOnce();
  });
});
