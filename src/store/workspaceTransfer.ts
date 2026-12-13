import { hashStrokeIds, sanitizeInkTranscription } from '../engine/transcriptionFingerprint';
import { documentIdForTarget } from '../sync/syncClient';
import type { CanvasTargetId, InkDocument, InkSelection, SpatialAnchor, SpatialLink, StudyWorkspaceConfig } from '../types/ink';
import { randomUuid } from '../utils/randomUuid';
import type { DockNode } from './dockLayout';
import { normalizePageFrame } from './pageFrames';
import { clipLinkId, createDocRefSpatialLink, docRefLinkId } from './spatialLinks';
import { promoteLegacyDocumentScratchpads, resolveStudyWorkspace } from './workspaceModel';

/** Source blobs are shared by hash. All other identifiers are local to the copy. */
export interface WorkspaceTransfer {
  document: InkDocument;
  childDocs: InkDocument[];
  content: InkSelection;
  spatialLinks: SpatialLink[];
}

export interface CopyOptions {
  title?: string;
  folderId?: string | null;
}

export function remapWorkspace(source: WorkspaceTransfer, options: CopyOptions = {}): WorkspaceTransfer {
  const { document, childDocs, content } = source;
  const now = Date.now();
  const documents = [document, ...childDocs];
  const docIds = new Map(documents.map(({ id }) => [id, randomUuid()]));
  const rootId = docIds.get(document.id)!;
  const docId = (id: string) => docIds.get(id) ?? id;
  const resourceIds = new Map(docIds);
  for (const { id } of documents) {
    for (const prefix of ['canvas:', 'companion:', 'legacy-canvas:']) {
      resourceIds.set(prefix + id, prefix + docId(id));
    }
  }
  const resourceId = (id: string) => resourceIds.get(id) ?? id;
  function targetId(target: CanvasTargetId): CanvasTargetId {
    const owner = documentIdForTarget(target);
    if (!docIds.has(owner)) return target;
    const prefix = target.slice(0, target.indexOf(':') + 1);
    const suffix = target.slice(prefix.length + owner.length);
    if (prefix === 'workspace-canvas:') return `workspace-canvas:${docId(owner)}:${resourceId(suffix.slice(1))}`;
    return `${prefix}${docId(owner)}${suffix}` as CanvasTargetId;
  }

  function remapDock(node: DockNode): DockNode {
    if (node.type === 'split') return { ...node, children: node.children.map(remapDock) };
    return {
      ...node,
      activeTabId: node.activeTabId && resourceId(node.activeTabId),
      tabs: node.tabs.map((tab) => ({
        ...tab, id: resourceId(tab.id), resourceId: tab.resourceId && resourceId(tab.resourceId), docId: tab.docId && docId(tab.docId), canvasId: tab.canvasId && resourceId(tab.canvasId),
      })),
    };
  }

  function remapConfig(config: StudyWorkspaceConfig): StudyWorkspaceConfig {
    return {
      ...config,
      removedLegacyTargets: config.removedLegacyTargets?.map(targetId),
      detachedSourceSha256: undefined,
      focusedDocId: config.focusedDocId && docId(config.focusedDocId),
      resources: config.resources.map((item) => ({
        ...item, id: resourceId(item.id),
        blockDoc: item.blockDoc && {
          ...item.blockDoc,
          blocks: item.blockDoc.blocks.map((block) => ({
            ...block,
            mediaRef: block.mediaRef && { ...block.mediaRef, resourceId: resourceId(block.mediaRef.resourceId) },
            canvasEmbed: block.canvasEmbed && { ...block.canvasEmbed,
              targetId: block.canvasEmbed.targetId && targetId(block.canvasEmbed.targetId),
              resourceId: resourceId(block.canvasEmbed.resourceId) },
          })),
          quoteCards: item.blockDoc.quoteCards.map((card) => ({
            ...card, targetId: card.targetId && targetId(card.targetId), canvasResourceId: resourceId(card.canvasResourceId),
          })),
        },
        docId: item.docId && docId(item.docId),
        targetId: item.targetId && targetId(item.targetId), legacyTargetId: item.legacyTargetId && targetId(item.legacyTargetId),
      })),
      panes: config.panes.map((pane) => ({
        ...pane, resourceId: resourceId(pane.resourceId),
        activeCanvasResourceId: pane.activeCanvasResourceId && resourceId(pane.activeCanvasResourceId),
        companionDocId: pane.companionDocId && docId(pane.companionDocId),
        pinnedPage: pane.pinnedPage && { ...pane.pinnedPage, docId: docId(pane.pinnedPage.docId) },
      })),
      dockRoot: config.dockRoot && remapDock(config.dockRoot),
    };
  }

  const elementIds = new Map<string, string>();
  const targets = new Set<CanvasTargetId>();
  function copy<T extends { id: string; targetId: CanvasTargetId }>(items: T[]): T[] {
    return items.map((item) => {
      const id = randomUuid();
      const target = targetId(item.targetId);
      if (target === item.targetId) throw new Error('备份包含工作区外的画布数据');
      elementIds.set(item.id, id);
      targets.add(target);
      return { ...item, id, targetId: target };
    });
  }
  const strokes = copy(content.strokes);
  const notes = copy(content.notes);
  const images = copy(content.images);
  const clips = copy(content.clips).map((clip) => ({ ...clip, sourceDocId: docId(clip.sourceDocId) }));
  const docRefs = copy(content.docRefs ?? []).map((card) => ({ ...card, docId: docId(card.docId) }));
  const pageFrames = copy(content.pageFrames).map((frame) => normalizePageFrame({ ...frame, docId: docId(frame.docId) }));
  const elementId = (id: string) => elementIds.get(id) ?? id;
  const clusterIds = new Map<string, string>();
  for (const stroke of strokes) {
    const id = stroke.cluster_id;
    if (id && !clusterIds.has(id) && (id.startsWith('ocr:') || id === stroke.transcription?.clusterId)) {
      clusterIds.set(id, `ocr:${stroke.id}`);
    }
  }
  const clusterMembers = new Map<string, string[]>();
  for (const stroke of strokes) {
    if (!stroke.cluster_id) continue;
    stroke.cluster_id = clusterIds.get(stroke.cluster_id) ?? stroke.cluster_id;
    const members = clusterMembers.get(stroke.cluster_id) ?? [];
    members.push(stroke.id);
    clusterMembers.set(stroke.cluster_id, members);
  }
  for (const stroke of strokes) {
    if (!stroke.transcription) continue;
    const transcription = sanitizeInkTranscription(stroke.transcription);
    const clusterId = stroke.cluster_id;
    const ids = clusterId && clusterMembers.get(clusterId);
    stroke.transcription = clusterId && ids
      ? { ...transcription, clusterId, strokeCount: ids.length, strokeHash: hashStrokeIds(ids) } : transcription;
  }
  function remapCluster(cluster: unknown) {
    if (!cluster || typeof cluster !== 'object') return cluster;
    const entry = cluster as { id?: string; targetId?: CanvasTargetId; strokeIds?: unknown[] };
    return {
      ...entry,
      ...(entry.id && { id: clusterIds.get(entry.id) ?? entry.id }),
      targetId: entry.targetId && targetId(entry.targetId),
      strokeIds: entry.strokeIds?.map((id) => typeof id === 'string' ? elementId(id) : id),
    };
  }
  function copyDoc(doc: InkDocument): InkDocument {
    const root = doc.id === document.id;
    return {
      ...structuredClone(doc), id: docId(doc.id), parentWorkspaceId: root ? undefined : rootId,
      title: root ? options.title ?? doc.title : doc.title, folderId: root ? options.folderId ?? null : null,
      createdAt: now, updatedAt: now, lastOpenedAt: 0, pinned: false, trashedAt: null, syncState: 'unsynced', syncError: undefined,
      clusters: doc.clusters?.map(remapCluster),
    };
  }
  const root = copyDoc(document);
  const children = childDocs.map(copyDoc);
  const config = remapConfig(resolveStudyWorkspace(structuredClone(document), documents));
  root.workspace = promoteLegacyDocumentScratchpads(config, root, children, targets);

  function remapAnchor(anchor: SpatialAnchor): SpatialAnchor {
    if (!docIds.has(anchor.docId)) return anchor;
    return { ...anchor, docId: docId(anchor.docId), targetId: targetId(anchor.targetId), elementIds: anchor.elementIds?.map(elementId) };
  }
  const linkIds = new Map<string, string>();
  for (const { id } of content.clips) linkIds.set(clipLinkId(id), clipLinkId(elementId(id)));
  for (const { id } of content.docRefs ?? []) linkIds.set(docRefLinkId(id), docRefLinkId(elementId(id)));
  const spatialLinks = source.spatialLinks.map((link) => ({
    ...link, id: linkIds.get(link.id) ?? randomUuid(), workspaceId: rootId, from: remapAnchor(link.from), to: remapAnchor(link.to),
  }));
  const existingLinks = new Set(spatialLinks.map(({ id }) => id));
  for (const card of docRefs) {
    if (!existingLinks.has(docRefLinkId(card.id))) spatialLinks.push(createDocRefSpatialLink(rootId, card));
  }
  return { document: root, childDocs: children, content: { strokes, images, notes, clips, docRefs, pageFrames }, spatialLinks };
}
