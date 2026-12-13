import { addResourceToWorkspace, createWorkspaceGroup, getWorkspaceSourceDigests } from '../store/library';
import { useInkStore } from '../store/useInkStore';
import type { WorkspaceResource } from '../types/ink';
import { createContentDeduplicator, hashImportContent, runImportBatch, type FolderDropExtraction } from './folderDropImport';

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
  groupId?: string | null;
  onProgress?(progress: WorkspaceFolderImportProgress): void;
}

type ImportResult = { resource: WorkspaceResource; groupId: string | null } | { fileName: string; message: string } | undefined;

export async function importWorkspaceFolders(workspaceId: string, extraction: FolderDropExtraction,
  { prepareSource, groupId = null, onProgress }: WorkspaceFolderImportOptions): Promise<WorkspaceFolderImportSummary> {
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

  const total = items.length;
  let completed = 0;
  onProgress?.({ completed, total });
  const importOnce = createContentDeduplicator(getWorkspaceSourceDigests(root, documents));
  const folderGroups = new Map<string, string>();
  for (const { groupName } of items) {
    const name = groupName?.trim();
    if (!name || folderGroups.has(name)) continue;
    const group = await createWorkspaceGroup(workspaceId, name, { reuseExisting: true });
    if (!group) throw new Error('无法创建工作区分组');
    folderGroups.set(name, group.id);
  }

  const results = await runImportBatch(items, async ({ file, groupName }): Promise<ImportResult> => {
    try {
      const originalSourceSha256 = await hashImportContent(file);
      const destinationGroup = groupName ? folderGroups.get(groupName.trim()) ?? null : groupId;
      return await importOnce(originalSourceSha256, async () => {
        const source = await prepareSource(file);
        if (!source) throw new Error('无法读取此文献');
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
