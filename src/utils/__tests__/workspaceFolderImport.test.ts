import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { inkDb } from '../../db/inkDb';
import { listAllTabs } from '../../store/dockLayout';
import { addResourceToWorkspace, createStudyWorkspace, createWorkspaceGroup, deleteWorkspaceGroup, flushLibrary } from '../../store/library';
import { initialLibrary } from '../../store/libraryState';
import { useInkStore } from '../../store/useInkStore';
import { resolveStudyWorkspace } from '../../store/workspaceModel';
import { extractFolderFiles } from '../folderDropImport';
import { importWorkspaceFolders } from '../workspaceFolderImport';

function documentFile(name: string, bytes: string, folder?: string): File {
  const file = new File([bytes], name);
  if (folder) Object.defineProperty(file, 'webkitRelativePath', { value: `${folder}/nested/${name}` });
  return file;
}

describe('workspace folder import', () => {
  beforeEach(async () => {
    useInkStore.setState({ ...initialLibrary, persistenceError: null });
    await inkDb.open();
  });

  afterEach(async () => {
    await flushLibrary();
    await inkDb.delete();
  });

  it('reuses folder groups, skips existing and in-batch content, and attaches without opening document tabs', async () => {
    const root = await createStudyWorkspace('Reading list');
    const looseGroup = await createWorkspaceGroup(root.id, 'Loose');
    const existingGroup = await createWorkspaceGroup(root.id, '精读核心', looseGroup?.id);
    const existingLeaf = await createWorkspaceGroup(root.id, 'nested', existingGroup?.id);
    await addResourceToWorkspace(root.id, { kind: 'pdf', title: 'already here', blob: new Blob(['existing']) });

    const extraction = extractFolderFiles([
      documentFile('renamed.pdf', 'existing', '精读核心'),
      documentFile('first.pdf', 'PDF fixture', ' 精读核心 '),
      documentFile('same.pdf', 'PDF fixture', ' 精读核心 '),
      documentFile('other.pdf', 'another document', '第三批'),
      documentFile('loose.docx', 'loose document'),
      documentFile('unsupported.txt', 'skip', '第三批'),
    ]);
    const prepareSource = vi.fn(async (file: File) => ({
      kind: file.name.endsWith('.docx') ? 'docx' as const : 'pdf' as const, title: file.name, blob: file,
    }));
    const onProgress = vi.fn();
    const summary = await importWorkspaceFolders(root.id, extraction, { prepareSource, targetGroupId: looseGroup?.id, onProgress });
    expect(summary).toMatchObject({ imported: 3, groupCount: 3, skippedDuplicates: 2, skippedNonDocuments: 1, failures: [] });
    expect(prepareSource).toHaveBeenCalledTimes(3);
    expect(onProgress).toHaveBeenLastCalledWith({ completed: 5, total: 5 });

    const documents = await inkDb.documents.toArray();
    const workspace = resolveStudyWorkspace(documents.find(({ id }) => id === root.id)!, documents);
    expect(workspace.groups?.map(({ name }) => name)).toEqual(['Loose', '精读核心', 'nested', '第三批', 'nested']);
    const third = workspace.groups?.find(({ name }) => name === '第三批');
    expect(third?.parentId).toBe(looseGroup?.id);
    expect(workspace.groups?.find(({ name, parentId }) => name === 'nested' && parentId === third?.id)).toBeDefined();
    const pdfResources = workspace.resources.filter(({ kind }) => kind === 'pdf');
    expect(pdfResources.filter(({ groupId }) => groupId === existingLeaf?.id)).toHaveLength(1);
    expect(workspace.resources.find(({ label }) => label === 'loose')?.groupId).toBe(looseGroup?.id);
    expect(documents.filter(({ parentWorkspaceId }) => parentWorkspaceId === root.id)).toHaveLength(4);
    expect(listAllTabs(workspace.dockRoot)).toEqual([expect.objectContaining({ kind: 'canvas' })]);
    expect(await inkDb.blobs.count()).toBe(4);
  });

  it('attaches videos and images to exact leaf folders and loose videos to the selected target', async () => {
    const root = await createStudyWorkspace('Course');
    const target = (await createWorkspaceGroup(root.id, 'Week one'))!;
    const recording = documentFile('lesson.mp4', 'recording bytes', 'Lecture');
    const slide = documentFile('diagram.webp', 'image bytes', 'Lecture');
    const loose = documentFile('loose.mov', 'loose video bytes');
    const prepareSource = vi.fn(async () => undefined);
    await expect(importWorkspaceFolders(root.id, extractFolderFiles([recording, slide, loose]), {
      prepareSource, targetGroupId: target.id,
    })).resolves.toMatchObject({ imported: 3, groupCount: 2, failures: [] });
    expect(prepareSource).not.toHaveBeenCalled();

    const workspace = (await inkDb.documents.get(root.id))?.workspace;
    const lecture = workspace?.groups?.find(({ name }) => name === 'Lecture');
    const leaf = workspace?.groups?.find(({ name }) => name === 'nested');
    expect(lecture?.parentId).toBe(target.id);
    expect(leaf?.parentId).toBe(lecture?.id);
    expect(workspace?.resources).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'video', label: 'lesson.mp4', groupId: leaf?.id, blobId: expect.any(String) }),
      expect.objectContaining({ kind: 'image', label: 'diagram.webp', groupId: leaf?.id, blobId: expect.any(String) }),
      expect.objectContaining({ kind: 'video', label: 'loose.mov', groupId: target.id, blobId: expect.any(String) }),
    ]));
    expect(await inkDb.blobs.count()).toBe(3);
    expect(await inkDb.documents.count()).toBe(1);

    const repeated = extractFolderFiles([documentFile('renamed.mp4', 'recording bytes')]);
    await expect(importWorkspaceFolders(root.id, repeated, { prepareSource })).resolves.toMatchObject({ imported: 0, skippedDuplicates: 1 });
    await expect(importWorkspaceFolders(root.id, repeated, { prepareSource, targetGroupId: 'missing' })).rejects.toThrow('文件夹不存在');
  });

  it('reports a deleted destination while preparing a source without placing it at the root', async () => {
    const root = await createStudyWorkspace('Course');
    const folder = (await createWorkspaceGroup(root.id, 'Target'))!;
    const file = documentFile('paper.pdf', 'document');
    const prepareSource = async () => {
      await deleteWorkspaceGroup(root.id, folder.id);
      return { kind: 'pdf' as const, title: file.name, blob: file };
    };
    await expect(importWorkspaceFolders(root.id, extractFolderFiles([file]), { prepareSource, targetGroupId: folder.id }))
      .resolves.toMatchObject({ imported: 0, failures: [{ fileName: file.name, message: '文件夹不存在' }] });
    expect(await inkDb.documents.count()).toBe(1);
    expect(await inkDb.blobs.count()).toBe(0);
  });

  it('deduplicates against a legacy converted blob and remembers original bytes for later imports', async () => {
    const root = await createStudyWorkspace('Slides');
    const legacy = new Blob(['legacy converted PDF']);
    await addResourceToWorkspace(root.id, { kind: 'pdf', title: 'legacy.pptx', blob: legacy, sourceType: 'pptx' });
    const extraction = extractFolderFiles([
      documentFile('legacy-copy.pptx', 'legacy original bytes', 'Slides'),
      documentFile('new.pptx', 'new original bytes', 'Slides'),
    ]);
    const prepareSource = vi.fn(async (file: File) => ({
      kind: 'pdf' as const, title: file.name, sourceType: 'pptx' as const,
      blob: file.name === 'legacy-copy.pptx' ? new Blob(['legacy converted PDF']) : new Blob(['new converted PDF']),
    }));
    const summary = await importWorkspaceFolders(root.id, extraction, { prepareSource });
    expect(summary).toMatchObject({ imported: 1, skippedDuplicates: 1, failures: [] });
    const repeated = extractFolderFiles([documentFile('renamed.pptx', 'new original bytes', 'Slides')]);
    const repeatSummary = await importWorkspaceFolders(root.id, repeated, { prepareSource });
    expect(repeatSummary).toMatchObject({ imported: 0, skippedDuplicates: 1, failures: [] });
    expect(prepareSource).toHaveBeenCalledTimes(2);
    expect(await inkDb.blobs.count()).toBe(2);
  });
});
