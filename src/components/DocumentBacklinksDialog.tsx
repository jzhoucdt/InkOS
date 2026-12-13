import { ArrowUpRight, CircleAlert } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useCanvasSurfaceCommands } from '../canvas/canvasInteraction';
import { openDockTarget, openTab } from '../store/library';
import { readDocRefBacklinks } from '../store/spatialLinkNavigation';
import { formatSpatialAnchorLabel, resolveSpatialLinkJump, type TargetSpatialLink } from '../store/spatialLinks';
import { useInkStore } from '../store/useInkStore';
import { resolveStudyWorkspace } from '../store/workspaceModel';
import type { InkDocument } from '../types/ink';
import { Dialog } from './Dialog';

export function DocumentBacklinksDialog({ document, onClose }: { document: InkDocument; onClose(): void }) {
  const documents = useInkStore((state) => state.documents);
  const { revealSearchResult } = useCanvasSurfaceCommands();
  const [backlinks, setBacklinks] = useState<TargetSpatialLink[] | null>(null);
  const [opening, setOpening] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    setBacklinks(null);
    setError(null);
    void readDocRefBacklinks(document.id).then((links) => {
      if (active) setBacklinks(links);
    }, () => {
      if (active) setError('无法读取引用');
    });
    return () => { active = false; };
  }, [document.id]);

  async function jump({ link, remoteAnchor }: TargetSpatialLink) {
    const workspace = documents.find((doc) => doc.id === link.workspaceId && doc.trashedAt === null);
    if (!workspace) { setError('引用所在的工作区不可用'); return; }
    setOpening(link.id);
    setError(null);
    try {
      const { targetId, bbox, docId } = remoteAnchor;
      const groupId = await openDockTarget(workspace.id, targetId);
      if (!groupId) throw new Error('引用位置不可用');
      const { pageNumber } = resolveSpatialLinkJump(resolveStudyWorkspace(workspace, documents), remoteAnchor, undefined, documents);
      openTab(workspace.id);
      if (pageNumber !== undefined && (targetId.startsWith('pdf-page:') || targetId.startsWith('docx-page:'))) {
        useInkStore.getState().requestPdfJump(pageNumber, bbox, docId);
      } else {
        revealSearchResult(targetId, bbox);
      }
      onClose();
    } catch {
      setError('无法打开引用位置');
    } finally {
      setOpening(null);
    }
  }

  return <Dialog title="文档引用" subtitle={document.title} onClose={onClose} className="ink-backlinks-dialog">
    <div className="grid gap-3 py-4">
      {error && <p role="alert" className="m-0 flex items-start gap-2 rounded-xl bg-[color-mix(in_srgb,var(--danger)_12%,transparent)] px-3 py-2.5">
        <CircleAlert size={15} strokeWidth={1.5} className="mt-0.5 shrink-0" aria-hidden="true" />
        {error}
      </p>}
      {!backlinks && !error && <p role="status" className="apple-inset-card m-0 bg-[var(--lg-well-bg)]! px-4 py-3 text-[var(--ink-text-secondary)]">
        正在读取引用…
      </p>}
      {backlinks?.length === 0 && <p className="apple-inset-card m-0 bg-[var(--lg-well-bg)]! px-4 py-3 text-[var(--ink-text-secondary)]">
        暂无画布引用此文档
      </p>}
      {!!backlinks?.length && <ul className="apple-inset-card m-0 list-none bg-[var(--lg-well-bg)]! p-0">
        {backlinks.map((entry) => {
          const { link, remoteAnchor } = entry;
          const workspace = documents.find((doc) => doc.id === link.workspaceId);
          const resources = workspace ? resolveStudyWorkspace(workspace, documents).resources : [];
          const label = formatSpatialAnchorLabel(remoteAnchor, resources, documents);
          return <li key={`${link.id}:${entry.side}`} className="apple-row p-1!">
            <button type="button" disabled={opening !== null} onClick={() => void jump(entry)}
              className="flex w-full items-center justify-between gap-3 rounded-[10px] px-3 py-2 text-left transition-colors enabled:hover:bg-[var(--lg-well-hover)] disabled:opacity-60">
              <span className="min-w-0">
                <span className="apple-row-title block truncate">{link.label || label}</span>
                <span className="apple-row-desc block truncate">{workspace?.title ?? '工作区不可用'}</span>
              </span>
              <ArrowUpRight size={14} strokeWidth={1.5} className="shrink-0 text-[var(--ink-text-secondary)]" aria-hidden="true" />
            </button>
          </li>;
        })}
      </ul>}
    </div>
  </Dialog>;
}
