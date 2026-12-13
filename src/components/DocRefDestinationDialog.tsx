import { CircleAlert } from 'lucide-react';
import { useMemo, useState, type FormEvent } from 'react';
import { useCanvasInteraction } from '../canvas/canvasInteraction';
import { openDockTarget, openTab } from '../store/library';
import { useInkStore } from '../store/useInkStore';
import { DEFAULT_GLOBAL_CANVAS_TITLE, resolveCanvasTargetId, resolveStudyWorkspace } from '../store/workspaceModel';
import type { CanvasTargetId, InkDocument } from '../types/ink';
import { LiquidPillButton } from '../ui/glass/LiquidPillButton';
import { LiquidSelect } from '../ui/glass/LiquidSelect';
import { Dialog } from './Dialog';

type CanvasCommands = Pick<ReturnType<typeof useCanvasInteraction>, 'getCanvasCenter' | 'revealSearchResult'>;

function workspaceCanvases(workspace: InkDocument, documents: readonly InkDocument[]) {
  return resolveStudyWorkspace(workspace, documents).resources.flatMap((resource) => {
    const targetId = resolveCanvasTargetId(resource);
    return targetId ? [{ id: resource.id, label: resource.label, targetId }] : [];
  });
}

export async function insertDocRefOnWorkspaceCanvas(workspaceId: string, docId: string,
  { getCanvasCenter, revealSearchResult }: CanvasCommands, requestedTarget?: CanvasTargetId): Promise<void> {
  const store = useInkStore.getState();
  await store.hydrateWorkspace(workspaceId);
  const { documents, createDocRefCard } = useInkStore.getState();
  const workspace = documents.find(({ id, parentWorkspaceId, trashedAt }) => id === workspaceId && !parentWorkspaceId && trashedAt === null);
  if (!workspace) throw new Error('目标工作区已不可用');
  const canvases = workspaceCanvases(workspace, documents);
  const canvas = requestedTarget ? canvases.find(({ targetId }) => targetId === requestedTarget) :
    canvases.find(({ id }) => id === workspaceId || id === `canvas:${workspaceId}`) ??
    canvases.find(({ label }) => label === DEFAULT_GLOBAL_CANVAS_TITLE) ?? canvases[0];
  if (!canvas || !await openDockTarget(workspaceId, canvas.targetId)) throw new Error('目标画布已不可用');
  if (!createDocRefCard(canvas.targetId, docId, getCanvasCenter(canvas.targetId))) throw new Error('无法插入文档引用卡');
  const card = useInkStore.getState().docRefsByTarget[canvas.targetId]?.at(-1);
  openTab(workspaceId);
  if (card) revealSearchResult(canvas.targetId, { minX: card.x, minY: card.y, maxX: card.x + card.width, maxY: card.y + card.height });
}

export function DocRefDestinationDialog({ source, onClose }: { source: InkDocument; onClose(): void }) {
  const documents = useInkStore((state) => state.documents);
  const recentIds = useInkStore((state) => state.recentIds);
  const canvasCommands = useCanvasInteraction();
  const destinations = useMemo(() => {
    const order = new Map(recentIds.map((id, index) => [id, index]));
    return documents.filter(({ parentWorkspaceId, trashedAt }) => !parentWorkspaceId && trashedAt === null)
      .sort((a, b) => (order.get(a.id) ?? recentIds.length) - (order.get(b.id) ?? recentIds.length))
      .flatMap((workspace) => workspaceCanvases(workspace, documents).map((canvas) =>
        ({ targetId: canvas.targetId, workspaceId: workspace.id, label: `${workspace.title} · ${canvas.label}` })));
  }, [documents, recentIds]);
  const [targetId, setTargetId] = useState<string>(destinations[0]?.targetId ?? '');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');
  const destination = destinations.find((canvas) => canvas.targetId === targetId);

  async function insert(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!destination || submitting) return;
    setSubmitting(true);
    setError('');
    try {
      await insertDocRefOnWorkspaceCanvas(destination.workspaceId, source.id, canvasCommands, destination.targetId);
      onClose();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
      setSubmitting(false);
    }
  }

  return <Dialog title="插入文档引用卡" subtitle={source.title} onClose={onClose} className="ink-compact-dialog">
    <form className="grid gap-3 py-4" onSubmit={(event) => void insert(event)}>
      <div className="apple-inset-card grid gap-2 bg-[var(--lg-well-bg)]! px-4 py-3">
        <span className="apple-row-title">目标画布</span>
        <LiquidSelect autoFocus fullWidth ariaLabel="目标画布" value={targetId} onChange={setTargetId}
          disabled={submitting || !destinations.length} placeholder="暂无可用画布"
          options={destinations.map((canvas) => ({ value: canvas.targetId, label: canvas.label }))} />
      </div>
      {error && <p role="alert" className="m-0 flex items-start gap-2 rounded-xl bg-[color-mix(in_srgb,var(--danger)_12%,transparent)] px-3 py-2.5">
        <CircleAlert size={15} strokeWidth={1.5} className="mt-0.5 shrink-0" aria-hidden="true" />
        {error}
      </p>}
      <div className="flex justify-end gap-2 pt-1">
        <LiquidPillButton variant="subtle" bucket="lg-refract-pill-sm" onClick={onClose}>取消</LiquidPillButton>
        <LiquidPillButton variant="prominent" bucket="lg-refract-pill-sm" type="submit" disabled={!destination || submitting}>插入</LiquidPillButton>
      </div>
    </form>
  </Dialog>;
}
