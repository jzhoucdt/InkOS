import { createSyncOperation } from '../../sync/syncClient';
import { canEditWorkspaceContent } from '../collabStore';
import type { SpatialAnchorTransform } from '../spatialLinks';
import type {
  BBox,
  CanvasImage,
  CanvasTargetId,
  LinkingDraft,
  MarkdownNote,
  NavHistoryEntry,
  SpatialAnchor,
  SpatialLink,
} from '../../types/ink';
import {
  sameValue,
  type InkGetState,
  type InkSetState,
  type InkStore,
  type InkStoreRuntime,
  type SpatialLinkEdit,
  type TargetEdit,
} from './types';

export function createSpatialLinksSlice(set: InkSetState, get: InkGetState, runtime: InkStoreRuntime) {
  function queueSpatialLink(link: SpatialLink, remove = false): void {
    runtime.streamLocalEdits.get(link.workspaceId)?.add(`spatialLinks:${link.id}`);
    runtime.pendingLinkWorkspaces.add(link.workspaceId);
    runtime.pendingEntities.spatialLinks.set(link.id, remove ? null : link);
    runtime.pendingOps.set(`spatialLinks:${link.id}`, createSyncOperation('spatialLinks', link.workspaceId, link.id, remove ? undefined : link));
  }

  function saveSpatialLink(link: SpatialLink, remove = false, recordHistory = true): void {
    if (!canEditWorkspaceContent()) return;
    const links = get().spatialLinks;
    const index = links.findIndex(({ id }) => id === link.id);
    const previous = links[index];
    if (remove ? !previous : sameValue(previous, link)) return;
    const edit: SpatialLinkEdit = {
      collection: 'spatialLinks',
      removed: previous ? [{ entity: previous, index }] : [],
      inserted: remove ? [] : [{ entity: link, index: index < 0 ? links.length : index }],
    };
    if (recordHistory) runtime.commitWorkspace(link.workspaceId, [edit]);
    else {
      set(runtime.applyBatch(undefined, [edit]));
      runtime.recordEdits(undefined, [edit]);
      runtime.schedulePersistence();
    }
  }

  function editAnchor(linkId: string, side: 'from' | 'to', update: (anchor: SpatialAnchor) => SpatialAnchor): void {
    const link = get().spatialLinks.find(({ id }) => id === linkId);
    if (!link) return;
    const anchor = update(link[side]);
    saveSpatialLink({ ...link, [side]: anchor });
  }

  function anchorEdits(targetId: CanvasTargetId, transforms: SpatialAnchorTransform[]): SpatialLinkEdit {
    const byLink = new Map<string, SpatialAnchorTransform[]>();
    for (const transform of transforms) {
      const entries = byLink.get(transform.linkId) ?? [];
      entries.push(transform);
      byLink.set(transform.linkId, entries);
    }
    const edit: SpatialLinkEdit = { collection: 'spatialLinks', removed: [], inserted: [] };
    get().spatialLinks.forEach((entity, index) => {
      const entries = byLink.get(entity.id)?.filter(({ side }) => entity[side].targetId === targetId);
      if (!entries?.length) return;
      const next = { ...entity };
      for (const { side, bbox, badgeOffset } of entries) {
        next[side] = { ...next[side], bbox: { ...bbox }, badgeOffset: badgeOffset ? { ...badgeOffset } : next[side].badgeOffset };
      }
      edit.removed.push({ entity, index });
      edit.inserted.push({ entity: next, index });
    });
    return edit;
  }

  runtime.queueSpatialLink = queueSpatialLink;
  runtime.saveSpatialLink = saveSpatialLink;
  runtime.anchorEdits = anchorEdits;

  return {
    spatialLinks: [] as SpatialLink[],
    linkingDraft: null as LinkingDraft | null,
    reboxingLink: null as InkStore['reboxingLink'],
    pdfLinkMode: 'clip' as 'clip' | 'link',
    navHistory: [] as NavHistoryEntry[],

    addResourceCard: (card: CanvasImage | MarkdownNote, link: SpatialLink) => {
      if (!canEditWorkspaceContent()) return false;
      const { targetId } = card;
      const note = 'content' in card;
      const entity = runtime.routeEntityInsertion(card, note ? 'tool:text' : 'tool:images');
      if (!entity || !runtime.layerWritable(targetId, entity)) return false;
      const collection = note ? 'notesByTarget' : 'imagesByTarget';
      const index = get()[collection][targetId]?.length ?? 0;
      runtime.commit(targetId, { collection, removed: [], inserted: [{ entity, index }] } as TargetEdit,
        { collection: 'spatialLinks', removed: [], inserted: [{ entity: link, index: get().spatialLinks.length }] });
      return true;
    },
    addSpatialLink: (link: SpatialLink, options?: { recordHistory?: boolean }) => {
      if (!get().spatialLinks.some(({ id }) => id === link.id)) saveSpatialLink(structuredClone(link), false, options?.recordHistory);
    },
    updateSpatialLink: (id: string, patch: Partial<Omit<SpatialLink, 'id' | 'workspaceId'>>) => {
      const link = get().spatialLinks.find((entry) => entry.id === id);
      if (link && (Object.keys(patch) as (keyof typeof patch)[]).some((key) => !sameValue(link[key], patch[key]))) {
        saveSpatialLink({ ...link, ...structuredClone(patch) });
      }
    },
    deleteSpatialLink: (id: string) => {
      const link = get().spatialLinks.find((entry) => entry.id === id);
      if (link) saveSpatialLink(link, true);
      if (get().reboxingLink?.linkId === id) set({ reboxingLink: null });
    },
    updateSpatialAnchorOffset: (linkId: string, side: 'from' | 'to', badgeOffset?: SpatialAnchor['badgeOffset']) => {
      if (badgeOffset && (!Number.isFinite(badgeOffset.dx) || !Number.isFinite(badgeOffset.dy))) return;
      editAnchor(linkId, side, (anchor) => sameValue(anchor.badgeOffset, badgeOffset) ? anchor
        : { ...anchor, badgeOffset: badgeOffset && { ...badgeOffset } });
    },
    renameSpatialLink: (linkId: string, label: string) => get().updateSpatialLink(linkId, { label: label.trim() || undefined }),
    updateSpatialAnchorRegion: (linkId: string, side: 'from' | 'to', bbox: BBox, elementIds?: string[]) => {
      const { minX, minY, maxX, maxY } = bbox;
      if (![minX, minY, maxX, maxY].every(Number.isFinite) || minX >= maxX || minY >= maxY) return;
      editAnchor(linkId, side, (anchor) => sameValue(anchor.bbox, bbox) && sameValue(anchor.elementIds, elementIds) ? anchor
        : { ...anchor, bbox: { ...bbox }, elementIds: elementIds?.slice() });
    },
    transformSpatialAnchorsForTarget: (targetId: CanvasTargetId, transforms: SpatialAnchorTransform[]) => runtime.commit(targetId, anchorEdits(targetId, transforms)),
    startSpatialLinkRebox: (reboxingLink: NonNullable<InkStore['reboxingLink']>) => {
      const link = get().spatialLinks.find(({ id }) => id === reboxingLink.linkId);
      if (link?.[reboxingLink.side].targetId === reboxingLink.targetId) set({ reboxingLink, linkingDraft: null });
    },
    cancelSpatialLinkRebox: () => set({ reboxingLink: null }),
    commitSpatialLinkRebox: (targetId: CanvasTargetId, bbox: BBox) => {
      const { reboxingLink } = get();
      if (!reboxingLink || reboxingLink.targetId !== targetId) return false;
      get().updateSpatialAnchorRegion(reboxingLink.linkId, reboxingLink.side, bbox);
      set({ reboxingLink: null });
      return true;
    },
    setPdfLinkMode: (pdfLinkMode: 'clip' | 'link') => set({ pdfLinkMode }),
    startLinkingDraft: (linkingDraft: LinkingDraft) => set({ linkingDraft: structuredClone(linkingDraft), reboxingLink: null }),
    cancelLinkingDraft: () => set({ linkingDraft: null }),
    completeLinkingDraft: (target: SpatialAnchor, label?: string) => {
      if (!canEditWorkspaceContent()) return null;
      const { linkingDraft } = get();
      if (!linkingDraft) return null;
      const link: SpatialLink = {
        id: crypto.randomUUID(), workspaceId: linkingDraft.workspaceId, from: linkingDraft.source, to: target,
        label: label ?? linkingDraft.suggestedLabel, kind: 'link', createdAt: Date.now(),
      };
      get().addSpatialLink(link);
      set({ linkingDraft: null });
      return link;
    },
    pushNavHistory: (entry: NavHistoryEntry) => set(({ navHistory }) => ({ navHistory: [...navHistory, structuredClone(entry)] })),
    popNavHistory: () => {
      const { navHistory } = get();
      if (navHistory.length) set({ navHistory: navHistory.slice(0, -1) });
      return navHistory.at(-1);
    },
    clearNavHistory: () => set({ navHistory: [] }),
  };
}
