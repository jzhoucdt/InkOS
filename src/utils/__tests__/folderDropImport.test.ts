// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { captureFolderDrop, createContentDeduplicator, extractFolderDrop, extractFolderFiles, hashImportContent,
  parseWebkitRelativePath, runImportBatch, sha256Bytes } from '../folderDropImport';

function relativeFile(name: string, path: string): File {
  const file = new File(['文献'], name);
  Object.defineProperty(file, 'webkitRelativePath', { value: path });
  return file;
}

function fileEntry(file: File): FileSystemFileEntry {
  return {
    isDirectory: false, isFile: true, name: file.name, fullPath: file.name,
    file: (complete: FileCallback) => complete(file),
  } as FileSystemFileEntry;
}

function directoryEntry(name: string, ...pages: FileSystemEntry[][]) {
  let index = 0;
  const readEntries = vi.fn((resolve: FileSystemEntriesCallback) => resolve(pages[index++] ?? []));
  const entry = {
    isDirectory: true, isFile: false, name, fullPath: name, createReader: () => ({ readEntries }),
  } as unknown as FileSystemDirectoryEntry;
  return { entry, readEntries };
}

function transferItem(entry: FileSystemEntry | null) {
  return { kind: 'file', webkitGetAsEntry: vi.fn(() => entry), getAsFile: vi.fn(() => null) };
}

describe('folder drop import', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('captures all items synchronously and reads every page of a directory and its nested directories', async () => {
    const firstPage = Array.from({ length: 100 }, (_, index) => fileEntry(new File([], `paper-${index}.PDF`)));
    const images = directoryEntry('图像', [fileEntry(new File([], 'diagram.AVIF'))]);
    const notes = directoryEntry('补录', [fileEntry(new File([], 'notes.PpTx')), fileEntry(new File([], 'older.ppt')),
      fileEntry(new File([], 'lecture.mp4')), images.entry, fileEntry(new File([], 'ignore.txt'))]);
    const first = directoryEntry('精读核心', firstPage, [notes.entry, fileEntry(new File([], 'paper-100.pdf'))]);
    const second = directoryEntry('第二批_精读', [fileEntry(new File([], 'draft.DOCX')), fileEntry(new File([], 'notes.txt'))]);
    const loose = fileEntry(new File([], 'loose.pdf'));
    const items = [first.entry, second.entry, loose, null].map(transferItem);
    items[3].kind = 'string';
    const transfer = { items: [...items], files: [] };
    const captured = captureFolderDrop(transfer as unknown as DataTransfer);
    for (const item of items) expect(item.webkitGetAsEntry).toHaveBeenCalledOnce();
    expect(first.readEntries).not.toHaveBeenCalled();
    transfer.items.length = 0;

    const extracted = await extractFolderDrop(captured);
    expect(extracted).toMatchObject({ hasFolders: true, folderNames: ['精读核心', '第二批_精读'], skippedNonDocuments: 2 });
    expect(extracted.items).toHaveLength(107);
    expect(extracted.items.filter(({ groupName }) => groupName === '精读核心')).toHaveLength(105);
    expect(extracted.items.map(({ file, groupName, groupPath }) => [file.name, groupName, groupPath])).toEqual(expect.arrayContaining([
      ['notes.PpTx', '精读核心', ['精读核心', '补录']], ['older.ppt', '精读核心', ['精读核心', '补录']],
      ['lecture.mp4', '精读核心', ['精读核心', '补录']], ['diagram.AVIF', '精读核心', ['精读核心', '补录', '图像']],
      ['paper-100.pdf', '精读核心', ['精读核心']], ['draft.DOCX', '第二批_精读', ['第二批_精读']], ['loose.pdf', null, []],
    ]));
    expect(first.readEntries).toHaveBeenCalledTimes(3);
    expect(notes.readEntries).toHaveBeenCalledTimes(2);
    expect(images.readEntries).toHaveBeenCalledTimes(2);
    expect(second.readEntries).toHaveBeenCalledTimes(2);
  });

  it('parses directory-picker paths and preserves loose legacy formats from a FileList fallback', async () => {
    expect(parseWebkitRelativePath('第六批_精读补录/sub/paper.pdf')).toBe('第六批_精读补录');
    expect(parseWebkitRelativePath('paper.pdf')).toBeNull();
    expect(parseWebkitRelativePath('')).toBeNull();

    const files = [
      relativeFile('paper.pdf', '第六批_精读补录/sub/paper.pdf'),
      relativeFile('slides.PPTX', '第三批/slides.PPTX'),
      relativeFile('nope.txt', '第三批/nope.txt'),
      relativeFile('ignored.inkos', '空分组/ignored.inkos'),
      relativeFile('ignored.csv', '空分组/ignored.csv'),
      new File([], 'loose.INKOS'),
      new File([], 'loose.PPT'),
      relativeFile('lesson.mp4', '第三批/视频/lesson.mp4'),
      relativeFile('image.png', '第三批/图片/例题/image.png'),
      new File([], 'loose.AVI'),
    ];
    const expected = {
      items: [
        { file: files[0], groupName: '第六批_精读补录', groupPath: ['第六批_精读补录', 'sub'] },
        { file: files[1], groupName: '第三批', groupPath: ['第三批'] },
        { file: files[5], groupName: null, groupPath: [] }, { file: files[6], groupName: null, groupPath: [] },
        { file: files[7], groupName: '第三批', groupPath: ['第三批', '视频'] },
        { file: files[8], groupName: '第三批', groupPath: ['第三批', '图片', '例题'] },
        { file: files[9], groupName: null, groupPath: [] },
      ],
      folderNames: ['第六批_精读补录', '第三批', '空分组'], hasFolders: true, skippedNonDocuments: 3,
    };
    expect(extractFolderFiles(files)).toEqual(expected);
    expect(await extractFolderDrop(captureFolderDrop({ files } as unknown as DataTransfer))).toEqual(expected);
    expect(await extractFolderDrop(captureFolderDrop({
      files, items: [{ kind: 'file', getAsFile: () => files[0] }],
    } as unknown as DataTransfer))).toEqual(expected);
  });

  it('recognizes media extensions even when Windows supplies no MIME type', async () => {
    const extensions = ['mp4', 'webm', 'mov', 'm4v', 'mkv', 'avi', 'ogg', 'ogv', 'png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp', 'svg', 'avif'];
    const files = extensions.map((extension) => relativeFile(`media.${extension}`, `Course/Examples/media.${extension}`));
    const picked = extractFolderFiles(files);
    const dropped = await extractFolderDrop(captureFolderDrop({ files } as unknown as DataTransfer));
    expect(picked).toEqual(dropped);
    expect(picked.items.map(({ file }) => file.name)).toEqual(files.map(({ name }) => name));
    expect(picked.items.every(({ groupPath }) => groupPath.join('/') === 'Course/Examples')).toBe(true);
    expect(picked.skippedNonDocuments).toBe(0);
  });

  it('hashes file bytes via WebCrypto and produces the same SHA-256 without SubtleCrypto', async () => {
    const file = new File(['abc'], 'paper.pdf');
    const expected = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad';
    const digest = vi.fn(async (_algorithm: string, bytes: ArrayBuffer) => {
      expect([...new Uint8Array(bytes)]).toEqual([97, 98, 99]);
      return Uint8Array.from(expected.match(/../g) ?? [], (byte) => parseInt(byte, 16)).buffer;
    });
    vi.stubGlobal('crypto', { subtle: { digest } });
    expect(await hashImportContent(file)).toBe(expected);
    expect(digest).toHaveBeenCalledWith('SHA-256', expect.any(ArrayBuffer));

    vi.stubGlobal('crypto', {});
    expect(await hashImportContent(file)).toBe(expected);
    const digestFixtures = [
      [0, 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'],
      [55, '463eb28e72f82e0a96c0a4cc53690c571281131f672aa229e0d45ae59b598b59'],
      [56, 'da2ae4d6b36748f2a318f23e7ab1dfdf45acdc9d049bd80e59de82a60895f562'],
      [64, 'fdeab9acf3710362bd2658cdc9a29e8f9c757fcf9811603a8c447cd1d9151108'],
      [256, '40aff2e9d2d8922e47afd4648e6967497158785fbd1da870e7110266bf944880'],
    ] as const;
    for (const [length, expectedHash] of digestFixtures) {
      const bytes = Uint8Array.from({ length }, (_, index) => index);
      expect(await sha256Bytes(bytes.buffer)).toBe(expectedHash);
    }
  });

  it('deduplicates identical bytes with different filenames against existing and in-flight imports', async () => {
    const [known, unseen, duplicate] = await Promise.all([
      new File(['known'], 'exists.pdf'),
      new File(['new bytes'], 'paper.pdf'),
      new File(['new bytes'], 'renamed.docx'),
    ].map(hashImportContent));
    expect(unseen).toBe(duplicate);

    const importOnce = createContentDeduplicator([known]);
    const work = vi.fn(async () => 'attached');
    expect(await Promise.all([known, unseen, duplicate].map((hash) => importOnce(hash, work))))
      .toEqual([undefined, 'attached', undefined]);
    expect(work).toHaveBeenCalledOnce();
  });

  it('releases a failed digest so a duplicate can retry it', async () => {
    const importOnce = createContentDeduplicator([]);
    const first = importOnce('same digest', async () => { throw new Error('Unreadable'); });
    const second = importOnce('same digest', async () => 'imported');
    await expect(first).rejects.toThrow('Unreadable');
    await expect(second).resolves.toBe('imported');
  });

  it('processes at most two files at a time and returns results in input order', async () => {
    const release: (() => void)[] = [];
    const work = vi.fn((item: number) => new Promise<number>((resolve) => {
      release.push(() => resolve(item * 2));
    }));
    const batch = runImportBatch([1, 2, 3, 4], work);
    expect(work.mock.calls.map(([item]) => item)).toEqual([1, 2]);

    release[1]();
    await Promise.resolve();
    expect(work.mock.calls.map(([item]) => item)).toEqual([1, 2, 3]);
    release[0]();
    await Promise.resolve();
    expect(work.mock.calls.map(([item]) => item)).toEqual([1, 2, 3, 4]);
    release[3]();
    release[2]();
    await expect(batch).resolves.toEqual([2, 4, 6, 8]);
  });
});
