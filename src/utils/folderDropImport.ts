import { mediaFileKind } from './mediaFiles';
import { bytesToHex, sha256Bytes } from './sha256';

export { sha256Bytes };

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

export async function hashImportContent(blob: Blob): Promise<string> {
  // A large recording can exceed the browser's maximum ArrayBuffer size.
  const chunkSize = 4 * 1024 * 1024;
  if (blob.size > chunkSize && typeof blob.arrayBuffer === 'function') {
    const { sha256 } = await import('@noble/hashes/sha2.js');
    const hash = sha256.create();
    for (let offset = 0; offset < blob.size; offset += chunkSize) {
      hash.update(new Uint8Array(await blob.slice(offset, offset + chunkSize).arrayBuffer()));
    }
    return bytesToHex(hash.digest());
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
