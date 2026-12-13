import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { inkDb } from '../../db/inkDb';
import { listAllTabs } from '../../store/dockLayout';
import { addResourceToWorkspace, createStudyWorkspace, createWorkspaceGroup, flushLibrary } from '../../store/library';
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
    const existingGroup = await createWorkspaceGroup(root.id, '精读核心');
    const looseGroup = await createWorkspaceGroup(root.id, 'Loose');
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
    const summary = await importWorkspaceFolders(root.id, extraction, { prepareSource, groupId: looseGroup?.id, onProgress });
    expect(summary).toMatchObject({ imported: 3, groupCount: 3, skippedDuplicates: 2, skippedNonDocuments: 1, failures: [] });
    expect(prepareSource).toHaveBeenCalledTimes(3);
    expect(onProgress).toHaveBeenLastCalledWith({ completed: 5, total: 5 });

    const documents = await inkDb.documents.toArray();
    const workspace = resolveStudyWorkspace(documents.find(({ id }) => id === root.id)!, documents);
    expect(workspace.groups?.map(({ name }) => name)).toEqual(['精读核心', 'Loose', '第三批']);
    const pdfResources = workspace.resources.filter(({ kind }) => kind === 'pdf');
    expect(pdfResources.filter(({ groupId }) => groupId === existingGroup?.id)).toHaveLength(1);
    expect(workspace.resources.find(({ label }) => label === 'loose')?.groupId).toBe(looseGroup?.id);
    expect(documents.filter(({ parentWorkspaceId }) => parentWorkspaceId === root.id)).toHaveLength(4);
    expect(listAllTabs(workspace.dockRoot)).toEqual([expect.objectContaining({ kind: 'canvas' })]);
    expect(await inkDb.blobs.count()).toBe(4);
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
