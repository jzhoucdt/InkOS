import { Check, Sparkles, X } from 'lucide-react';
import { useEffect } from 'react';
import { useInkStore } from '../store/useInkStore';
import { LiquidPillButton, LiquidSurface } from '../ui/glass';

export function AiBatchUndoBanner({ workspaceDocIds }: { workspaceDocIds: ReadonlySet<string> }) {
  const batch = useInkStore(({ recentAiBatch }) =>
    recentAiBatch && workspaceDocIds.has(recentAiBatch.documentId) ? recentAiBatch : null);
  const dismiss = useInkStore((state) => state.dismissAiBatch);
  const undo = useInkStore((state) => state.undoAiBatch);
  const result = batch?.undo;

  useEffect(() => {
    if (result?.status !== 'success') return;
    const timer = window.setTimeout(() => {
      if (useInkStore.getState().recentAiBatch?.undo === result) dismiss();
    }, 5000);
    return () => window.clearTimeout(timer);
  }, [result, dismiss]);

  if (!batch || batch.count <= 0) return null;
  const pending = result?.status === 'pending';
  const done = result?.status === 'success';
  const Icon = done ? Check : Sparkles;
  return (
    <LiquidSurface tier="control" bucket="lg-refract-pill-sm" className="study-stage-pill ai-batch-undo"
      data-testid="ai-batch-undo-capsule" role="group" aria-label="AI 编辑"
      onKeyDown={(event) => {
        if (event.key === 'Tab') event.stopPropagation();
        if (done || event.altKey || event.shiftKey || event.nativeEvent.isComposing ||
          !(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== 'z') return;
        event.preventDefault();
        event.stopPropagation();
        if (!event.repeat) void undo();
      }}>
      <Icon size={15} strokeWidth={1.8} aria-hidden="true" />
      <span role="status" aria-atomic="true">
        {result && !pending ? result.message : `AI 已完成 ${batch.count} 项编辑`}
      </span>
      {!done && <LiquidPillButton size="sm" variant="prominent" data-testid="ai-batch-undo-button"
        aria-keyshortcuts="Control+z Meta+z" title="撤销 AI 编辑 (Ctrl+Z / ⌘Z)"
        disabled={pending} onClick={() => void undo()}>
        {pending ? '撤销中…' : '撤销'}
      </LiquidPillButton>}
      <LiquidPillButton size="sm" iconOnly variant="ghost" aria-label="关闭 AI 编辑提示" onClick={dismiss}>
        <X size={14} aria-hidden="true" />
      </LiquidPillButton>
    </LiquidSurface>
  );
}
