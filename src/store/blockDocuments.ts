import { createEmptyBlockDoc, type BlockDocData } from '../blocknote/blockModel';
import type { WorkspaceResource } from '../types/ink';
import { randomUuid } from '../utils/randomUuid';
import { canEditWorkspaceContent, useCollabStore } from './collabStore';
import { focusOrOpenDockResource, updateWorkspaceConfig } from './library';
import { useInkStore } from './useInkStore';
import { addResourceToConfig, promoteQuickPdf, resolveStudyWorkspace } from './workspaceModel';

export function blockWorkspace(workspaceId: string) {
  const { documents } = useInkStore.getState();
  const root = documents.find((doc) => doc.id === workspaceId && doc.trashedAt === null);
  if (!root) throw new Error('工作区不可用');
  return resolveStudyWorkspace(root, documents);
}

function requireEditor(workspaceId: string) {
  if (!canEditWorkspaceContent() || useCollabStore.getState().mode === 'guest'
    || useInkStore.getState().timeMachinePreview?.workspaceId === workspaceId) {
    throw new Error('当前工作区为只读模式');
  }
}

export async function addBlockDocument(workspaceId: string, title?: string, data = createEmptyBlockDoc()) {
  requireEditor(workspaceId);
  const { resources } = blockWorkspace(workspaceId);
  const names = new Set(resources.map(({ label }) => label));
  let label = title?.trim() || '块文档';
  for (let index = 2; !title?.trim() && names.has(label); index++) label = '块文档 ' + index;
  const resource: WorkspaceResource = { id: randomUuid(), kind: 'blockdoc', label, createdAt: Date.now(), blockDoc: data };
  await updateWorkspaceConfig(workspaceId, (config) =>
    addResourceToConfig(promoteQuickPdf(config, workspaceId), resource), { recordHistory: true });
  return resource;
}

export async function createAndOpenBlockDocument(workspaceId: string, title?: string) {
  const resource = await addBlockDocument(workspaceId, title);
  await focusOrOpenDockResource(workspaceId, resource.id);
}

export async function changeBlockDocument(workspaceId: string, id: string, change: (doc: BlockDocData) => BlockDocData) {
  requireEditor(workspaceId);
  await updateWorkspaceConfig(workspaceId, (config) => {
    const source = config.resources.find((item) => item.id === id && item.kind === 'blockdoc');
    if (!source?.blockDoc) throw new Error('块文档不可用');
    const blockDoc = change(source.blockDoc);
    if (blockDoc === source.blockDoc) return config;
    return { ...config, resources: config.resources.map((item) => item === source ? { ...item, blockDoc } : item) };
  }, { recordHistory: true });
}
