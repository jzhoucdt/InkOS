import { memo, useEffect, useMemo, type CSSProperties } from 'react';
import { useCollabStore, type RemoteLiveStroke } from '../store/collabStore';
import { useInkStore } from '../store/useInkStore';
import { documentIdForTarget } from '../sync/syncClient';
import type { CanvasTargetId } from '../types/ink';
import { CollaboratorAvatar } from '../components/CollabPresence';
import { screen, type Camera, type Point } from './geometry';
import './collabOverlay.css';

const EMPTY_STROKES: never[] = [];
type LayerProps = { targetId: CanvasTargetId; camera: Camera };

function pointsAttribute(points: readonly Point[]): string {
  return points.map(({ x, y }) => `${x},${y}`).join(' ');
}

const StrokeBlock = memo(function StrokeBlock({ points }: { points: readonly Point[] }) {
  return <polyline points={pointsAttribute(points)} />;
});

const CompletedBlocks = memo(function CompletedBlocks({ blocks }: { blocks: RemoteLiveStroke['blocks'] }) {
  return blocks.map((block, index) => <StrokeBlock key={index} points={block} />);
});

const LiveStroke = memo(function LiveStroke({ stroke }: { stroke: RemoteLiveStroke }) {
  const { strokeId, blocks, tail, strokeColor, size, opacity, phase } = stroke;
  const [first] = tail;
  return <g data-live-stroke={strokeId} opacity={opacity}>
    <g className="collab-stroke" data-cancelled={phase === 'cancel' || undefined}>
      {!blocks.length && tail.length === 1
        ? <circle cx={first.x} cy={first.y} r={size * (first.p ?? 0.5) / 2} fill={strokeColor} />
        : <g stroke={strokeColor} strokeWidth={size}>
          <CompletedBlocks blocks={blocks} />
          <StrokeBlock points={tail} />
        </g>}
    </g>
  </g>;
});

const StrokeLayer = memo(function StrokeLayer({ targetId, committedStrokeIds }: {
  targetId: CanvasTargetId; committedStrokeIds: ReadonlySet<string>;
}) {
  const visibleStrokes = useCollabStore((state) => state.remoteLiveStrokesByTarget[targetId]);
  return visibleStrokes && Object.entries(visibleStrokes).map(([key, stroke]) => (
    committedStrokeIds.has(stroke.strokeId) ? null : <LiveStroke key={key} stroke={stroke} />
  ));
});

const LaserLayer = memo(function LaserLayer({ targetId }: { targetId: CanvasTargetId }) {
  const visibleLasers = useCollabStore((state) => state.remoteLasersByTarget[targetId]);
  return visibleLasers && Object.entries(visibleLasers).map(([key, { trailId, points, strokeColor, size }]) => {
    const point = points.at(-1);
    if (!point) return null;
    const coordinates = pointsAttribute(points);
    return <g key={key} className="collab-laser" data-laser-trail={trailId}
      style={{ '--collab-color': strokeColor } as CSSProperties}>
      <polyline points={coordinates} stroke={strokeColor} strokeWidth={size} />
      <polyline points={coordinates} stroke="white" strokeWidth={size / 3} />
      <circle cx={point.x} cy={point.y} r={size / 2} fill={strokeColor} />
      <circle cx={point.x} cy={point.y} r={size / 5} fill="white" />
    </g>;
  });
});

const CursorLayer = memo(function CursorLayer({ targetId, camera }: LayerProps) {
  const visibleCursors = useCollabStore((state) => state.remoteCursorsByTarget[targetId]);
  const participants = useCollabStore((state) => state.participants);
  return visibleCursors && Object.values(visibleCursors).map((cursor) => {
      const point = screen(cursor, camera);
      return <div key={cursor.clientId} className="collab-cursor" data-active={cursor.active || undefined}
        style={{ transform: `translate(${point.x}px, ${point.y}px)`, '--collab-color': cursor.color } as CSSProperties}>
        <svg viewBox="0 0 16 18" width="16" height="18">
          <path d="M1 1 L14 8 L8 10 L6 16 Z" fill="var(--collab-color)" stroke="var(--ink-surface)" strokeWidth="1" />
        </svg>
        {(() => { const participant = participants.find((peer) => peer.clientId === cursor.clientId); return participant
          ? <CollaboratorAvatar participant={participant} size={16} /> : null; })()}
        <span className="collab-cursor-name lg-control" data-glass-tone="dark">{cursor.nickname}</span>
      </div>;
  });
});

export const CollabOverlay = memo(function CollabOverlay({ targetId, camera }: LayerProps) {
  const visible = useCollabStore((state) => Boolean(state.remoteCursorsByTarget[targetId] ||
    state.remoteLiveStrokesByTarget[targetId] || state.remoteLasersByTarget[targetId]));
  const strokes = useInkStore((state) => state.strokesByTarget[targetId] ?? EMPTY_STROKES);
  const committedStrokeIds = useMemo(() => new Set(strokes.map(({ id }) => id)), [strokes]);
  useEffect(() => {
    useCollabStore.getState().setCommittedStrokes(targetId, documentIdForTarget(targetId), committedStrokeIds);
  }, [targetId, committedStrokeIds]);
  useEffect(() => () => useCollabStore.getState().clearCommittedStrokes(targetId), [targetId]);
  if (!visible) return null;

  return <div className="collab-overlay" aria-hidden="true">
    <svg className="collab-ink" width="100%" height="100%">
      <g transform={`translate(${camera.x} ${camera.y}) scale(${camera.zoom})`}>
        <StrokeLayer targetId={targetId} committedStrokeIds={committedStrokeIds} />
        <LaserLayer targetId={targetId} />
      </g>
    </svg>
    <CursorLayer targetId={targetId} camera={camera} />
  </div>;
});
