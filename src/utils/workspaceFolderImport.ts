import { addResourceToWorkspace, createWorkspaceGroup, getWorkspaceSourceDigests } from '../store/library';
import { useInkStore } from '../store/useInkStore';
import type { WorkspaceResource } from '../types/ink';
import { createContentDeduplicator, hashImportContent, runImportBatch, type FolderDropExtraction } from './folderDropImport';
import { mediaFileKind } from './mediaFiles';

interface PreparedSource {
  kind: 'pdf' | 'docx';
  title: string;
  blob: Blob;
  sourceType?: 'pdf' | 'pptx' | 'docx';
}

export interface WorkspaceFolderImportProgress {
  completed: number;
  total: number;
}

export interface WorkspaceFolderImportSummary {
  imported: number;
  groupCount: number;
  skippedNonDocuments: number;
  skippedDuplicates: number;
  failures: { fileName: string; message: string }[];
  firstResource?: WorkspaceResource;
}

interface WorkspaceFolderImportOptions {
  prepareSource(file: File): Promise<PreparedSource | undefined>;
  targetGroupId?: string | null;
  groupId?: string | null;
  onProgress?(progress: WorkspaceFolderImportProgress): void;
}

type ImportResult = { resource: WorkspaceResource; groupId: string | null } | { fileName: string; message: string } | undefined;

export async function importWorkspaceFolders(workspaceId: string, extraction: FolderDropExtraction,
  { prepareSource, groupId = null, targetGroupId = groupId, onProgress }: WorkspaceFolderImportOptions): Promise<WorkspaceFolderImportSummary> {
  const items = extraction.items.filter(({ file }) => !/\.inkos$/i.test(file.name));
  const summary: WorkspaceFolderImportSummary = {
    imported: 0,
    groupCount: 0,
    skippedNonDocuments: extraction.skippedNonDocuments + extraction.items.length - items.length,
    skippedDuplicates: 0,
    failures: [],
  };
  if (!items.length) return summary;

  const { documents } = useInkStore.getState();
  const root = documents.find(({ id, trashedAt }) => id === workspaceId && trashedAt === null);
  if (!root) throw new Error('工作区不存在');
  if (targetGroupId !== null && !root.workspace?.groups?.some(({ id }) => id === targetGroupId)) {
    throw new Error('文件夹不存在');
  }

  const total = items.length;
  let completed = 0;
  onProgress?.({ completed, total });
  const importOnce = createContentDeduplicator(getWorkspaceSourceDigests(root, documents));
  const folderGroups = new Map<string, string>();
  const destinations: (string | null)[] = [];
  for (const { groupName, groupPath } of items) {
    let parentId = targetGroupId;
    const path = groupPath ?? (groupName === null ? [] : [groupName]);
    for (const name of path.map((part) => part.trim()).filter(Boolean)) {
      const key = JSON.stringify([parentId, name]);
      let id = folderGroups.get(key);
      if (id === undefined) {
        const group = await createWorkspaceGroup(workspaceId, name, { parentId, reuseExisting: true });
        if (!group) throw new Error('无法创建工作区文件夹');
        id = group.id;
        folderGroups.set(key, id);
      }
      parentId = id;
    }
    destinations.push(parentId);
  }

  const results = await runImportBatch(items, async ({ file }, index): Promise<ImportResult> => {
    try {
      const originalSourceSha256 = await hashImportContent(file);
      const destinationGroup = destinations[index];
      return await importOnce(originalSourceSha256, async () => {
        const kind = mediaFileKind(file);
        const source = kind ? { kind, title: file.name, blob: file } as const : await prepareSource(file);
        if (!source) throw new Error('无法读取此资料');
        const sourceSha256 = source.blob === file ? originalSourceSha256 : await hashImportContent(source.blob);
        const resource = await addResourceToWorkspace(workspaceId, { ...source, groupId: destinationGroup }, {
          sourceSha256, originalSourceSha256,
        });
        return resource && { resource, groupId: destinationGroup };
      });
    } catch (problem) {
      return { fileName: file.name, message: problem instanceof Error ? problem.message : String(problem) };
    } finally {
      onProgress?.({ completed: ++completed, total });
    }
  });

  const usedGroups = new Set<string>();
  for (const result of results) {
    if (!result) summary.skippedDuplicates++;
    else if ('resource' in result) {
      summary.imported++;
      summary.firstResource ??= result.resource;
      if (result.groupId) usedGroups.add(result.groupId);
    } else summary.failures.push(result);
  }
  return { ...summary, groupCount: usedGroups.size };
}
