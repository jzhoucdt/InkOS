import { useSyncExternalStore, type AnimationEvent, type CSSProperties, type TransitionEvent } from 'react';
import {
  clearWorkspaceExpandTransition, computeFlipTransform, getWorkspaceExpandTransition, prefersReducedMotion,
  subscribeWorkspaceExpandTransition, WORKSPACE_EXPAND_DURATION_MS,
} from './workspaceTransitionMotion';
import './workspaceTransition.css';

export function WorkspaceExpandOverlay() {
  const transition = useSyncExternalStore(subscribeWorkspaceExpandTransition, getWorkspaceExpandTransition, () => null);
  if (!transition || typeof window === 'undefined' || prefersReducedMotion()) return null;

  const { id, rect, borderRadius, coverDataUrl, sourceKind, title } = transition;
  const viewport = { left: 0, top: 0, width: window.innerWidth, height: window.innerHeight };
  const flip = computeFlipTransform(rect, viewport);
  if (!flip) return null;

  const finish = (event: AnimationEvent<HTMLDivElement> | TransitionEvent<HTMLDivElement>) => {
    if (event.target === event.currentTarget) clearWorkspaceExpandTransition(id);
  };
  return (
    <div key={id} className="ink-workspace-expand-overlay" data-source-kind={sourceKind} aria-hidden="true"
      style={{ pointerEvents: 'none' }} onAnimationEnd={finish} onTransitionEnd={finish}>
      <div className="ink-workspace-expand-surface" style={{
        left: 0, top: 0, width: '100vw', height: '100vh',
        '--workspace-expand-transform': flip.transform,
        '--workspace-expand-radius': `${Math.max(0, Number.isFinite(borderRadius) ? borderRadius! : 20)}px`,
        '--workspace-expand-duration': `${WORKSPACE_EXPAND_DURATION_MS}ms`,
      } as CSSProperties} onAnimationEnd={finish} onTransitionEnd={finish}>
        {coverDataUrl && <img className="ink-workspace-expand-cover" src={coverDataUrl} alt="" />}
        {title && <span className="ink-workspace-expand-title">{title}</span>}
      </div>
    </div>
  );
}
