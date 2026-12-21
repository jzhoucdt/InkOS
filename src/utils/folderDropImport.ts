import { mediaFileKind } from './mediaFiles';

export interface FolderImportItem {
  file: File;
  groupName: string | null;
  groupPath: string[];
}

export interface FolderDropExtraction {
  items: FolderImportItem[];
  skippedNonDocuments: number;
  folderNames: string[];
  hasFolders: boolean;
}

export interface CapturedFolderDrop {
  entries: readonly (FileSystemEntry | File)[];
  hasFolders: boolean;
}

const isWorkspaceImport = (file: File) =>
  /\.(pdf|docx|pptx?)$/i.test(file.name) || file.type === 'application/pdf' || Boolean(mediaFileKind(file));

function parseFolderPath(path: string): string[] {
  return path.split('/').slice(0, -1).filter(Boolean);
}

export function parseWebkitRelativePath(path: string): string | null {
  return parseFolderPath(path)[0] ?? null;
}

/** FileSystemEntry and File handles must be taken while the drop event is still active. */
export function captureFolderDrop(dataTransfer: DataTransfer): CapturedFolderDrop {
  const files = Array.from(dataTransfer.files ?? []);
  const items = Array.from(dataTransfer.items ?? []);
  let fileIndex = 0;
  const entries = items.some((item) => typeof item.webkitGetAsEntry === 'function') ? items.flatMap((item) => {
    const entry = item.webkitGetAsEntry?.();
    if (!entry && item.kind !== 'file') return [];
    const file = files[fileIndex++];
    const captured = entry ?? item.getAsFile?.() ?? file;
    return captured ? [captured] : [];
  }) : files;
  const captured = entries.length ? entries : files;
  return {
    entries: captured,
    hasFolders: captured.some((entry) => 'isDirectory' in entry
      ? entry.isDirectory
      : parseWebkitRelativePath(entry.webkitRelativePath ?? '') !== null),
  };
}

function collectFile(result: FolderDropExtraction, folders: Set<string>, file: File, groupPath: string[]): void {
  const groupName = groupPath[0] ?? null;
  if (groupName !== null) folders.add(groupName);
  if (isWorkspaceImport(file) || (groupName === null && /\.inkos$/i.test(file.name))) result.items.push({ file, groupName, groupPath });
  else result.skippedNonDocuments++;
}

export function extractFolderFiles(files: Iterable<File>): FolderDropExtraction {
  const result: FolderDropExtraction = { items: [], skippedNonDocuments: 0, folderNames: [], hasFolders: false };
  const folders = new Set<string>();
  for (const file of files) collectFile(result, folders, file, parseFolderPath(file.webkitRelativePath ?? ''));
  return { ...result, folderNames: [...folders], hasFolders: folders.size > 0 };
}

export async function extractFolderDrop(captured: CapturedFolderDrop): Promise<FolderDropExtraction> {
  const result: FolderDropExtraction = { items: [], skippedNonDocuments: 0, folderNames: [], hasFolders: captured.hasFolders };
  const folders = new Set<string>();

  async function visit(entry: FileSystemEntry, groupPath: string[]): Promise<void> {
    if (entry.isDirectory) {
      const childPath = [...groupPath, entry.name];
      folders.add(childPath[0]);
      const reader = (entry as FileSystemDirectoryEntry).createReader();
      let page: FileSystemEntry[];
      do {
        page = await new Promise((resolve, reject) => reader.readEntries(resolve, reject));
        for (const child of page) await visit(child, childPath);
      } while (page.length);
    } else if (entry.isFile) {
      const file = await new Promise<File>((resolve, reject) => (entry as FileSystemFileEntry).file(resolve, reject));
      collectFile(result, folders, file, groupPath.length ? groupPath : parseFolderPath(file.webkitRelativePath ?? ''));
    }
  }

  for (const entry of captured.entries) {
    if ('isDirectory' in entry) await visit(entry, []);
    else collectFile(result, folders, entry, parseFolderPath(entry.webkitRelativePath ?? ''));
  }
  return { ...result, folderNames: [...folders], hasFolders: captured.hasFolders || folders.size > 0 };
}

export async function runImportBatch<Item, Result>(
  items: readonly Item[],
  work: (item: Item, index: number) => Promise<Result>,
  concurrency = 2,
): Promise<Result[]> {
  if (!Number.isSafeInteger(concurrency) || concurrency < 1) throw new RangeError('Concurrency must be a positive integer');
  const results = new Array<Result>(items.length);
  let nextIndex = 0;
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (nextIndex < items.length) {
      const index = nextIndex++;
      results[index] = await work(items[index], index);
    }
  }));
  return results;
}

/** Reserve a digest before asynchronous import and release the reservation if import fails. */
export function createContentDeduplicator(existingDigests: Iterable<string>) {
  const imported = new Set(existingDigests);
  const importing = new Map<string, Promise<void>>();
  return async function importOnce<Result>(sha256: string, importItem: () => Promise<Result>): Promise<Result | undefined> {
    while (importing.has(sha256)) await importing.get(sha256);
    if (imported.has(sha256)) return undefined;

    let finish!: () => void;
    importing.set(sha256, new Promise((resolve) => { finish = resolve; }));
    try {
      const result = await importItem();
      imported.add(sha256);
      return result;
    } finally {
      importing.delete(sha256);
      finish();
    }
  };
}

const sha256Rounds = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

const rotateRight = (value: number, bits: number) => (value >>> bits) | (value << (32 - bits));

/** SHA-256 as specified in FIPS 180-4 for environments without SubtleCrypto. */
function sha256Fallback(bytes: ArrayBuffer): string {
  const input = new DataView(bytes);
  const finalOffset = bytes.byteLength - (bytes.byteLength % 64);
  const remainder = bytes.byteLength - finalOffset;
  const tail = new DataView(new ArrayBuffer(remainder < 56 ? 64 : 128));
  for (let index = 0; index < remainder; index++) tail.setUint8(index, input.getUint8(finalOffset + index));
  tail.setUint8(remainder, 0x80);
  tail.setUint32(tail.byteLength - 8, Math.floor(bytes.byteLength / 0x20000000));
  tail.setUint32(tail.byteLength - 4, bytes.byteLength * 8);

  const hash = new Uint32Array([0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19]);
  const words = new Uint32Array(64);
  for (let block = 0; block < finalOffset + tail.byteLength; block += 64) {
    const data = block < finalOffset ? input : tail;
    const offset = block < finalOffset ? block : block - finalOffset;
    for (let i = 0; i < 16; i++) words[i] = data.getUint32(offset + i * 4);
    for (let i = 16; i < 64; i++) {
      const a = words[i - 15];
      const b = words[i - 2];
      const sigmaA = rotateRight(a, 7) ^ rotateRight(a, 18) ^ (a >>> 3);
      const sigmaB = rotateRight(b, 17) ^ rotateRight(b, 19) ^ (b >>> 10);
      words[i] = words[i - 16] + sigmaA + words[i - 7] + sigmaB;
    }
    let a = hash[0];
    let b = hash[1];
    let c = hash[2];
    let d = hash[3];
    let e = hash[4];
    let f = hash[5];
    let g = hash[6];
    let h = hash[7];
    for (let round = 0; round < 64; round++) {
      const sigmaE = rotateRight(e, 6) ^ rotateRight(e, 11) ^ rotateRight(e, 25);
      const choice = (e & f) ^ (~e & g);
      const sigmaA = rotateRight(a, 2) ^ rotateRight(a, 13) ^ rotateRight(a, 22);
      const majority = (a & b) ^ (a & c) ^ (b & c);
      const first = h + sigmaE + choice + sha256Rounds[round] + words[round];
      const second = sigmaA + majority;
      h = g;
      g = f;
      f = e;
      e = (d + first) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (first + second) >>> 0;
    }
    hash[0] += a;
    hash[1] += b;
    hash[2] += c;
    hash[3] += d;
    hash[4] += e;
    hash[5] += f;
    hash[6] += g;
    hash[7] += h;
  }
  return Array.from(hash, (word) => word.toString(16).padStart(8, '0')).join('');
}

export async function sha256Bytes(bytes: ArrayBuffer): Promise<string> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) return sha256Fallback(bytes);
  const hash = new Uint8Array(await subtle.digest('SHA-256', bytes));
  return Array.from(hash, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export async function hashImportContent(blob: Blob): Promise<string> {
  // A large recording can exceed the browser's maximum ArrayBuffer size.
  const chunkSize = 4 * 1024 * 1024;
  if (blob.size > chunkSize && typeof blob.arrayBuffer === 'function') {
    const { sha256 } = await import('@noble/hashes/sha2.js');
    const hash = sha256.create();
    for (let offset = 0; offset < blob.size; offset += chunkSize) {
      hash.update(new Uint8Array(await blob.slice(offset, offset + chunkSize).arrayBuffer()));
    }
    return Array.from(hash.digest(), (byte) => byte.toString(16).padStart(2, '0')).join('');
  }
  const bytes = typeof blob.arrayBuffer === 'function' ? await blob.arrayBuffer() : await new Promise<ArrayBuffer>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as ArrayBuffer);
    reader.onerror = () => reject(reader.error);
    reader.readAsArrayBuffer(blob);
  });
  try {
    return await sha256Bytes(bytes);
  } finally {
    // Do not retain full import buffers after their digest is computed.
    new Uint8Array(bytes).fill(0);
  }
}
