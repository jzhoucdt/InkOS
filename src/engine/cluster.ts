import RBush from 'rbush';
import type { BBox, CanvasTargetId, Stroke } from '../types/ink';

interface ClusterItem extends BBox {
  index: number;
  targetId: CanvasTargetId;
}

/**
 * Assigns clusters to connected components on each target, including clean neighbors.
 * Bounding boxes connect when they overlap or fall within the proximity threshold on
 * both axes. Cluster IDs follow input order and dirty flags are retained for downstream work.
 */
export function assignDirtyClusters<T extends Pick<Stroke, 'bbox' | 'targetId' | 'cluster_id'>>(
  strokes: readonly T[],
  proximityThreshold = 32,
): T[] {
  const padding = Number.isFinite(proximityThreshold) ? Math.max(0, proximityThreshold) : 0;
  const items = strokes.map(({ bbox, targetId }, index) => ({ ...bbox, targetId, index }));
  const itemsByTarget = new Map<CanvasTargetId, ClusterItem[]>();
  for (const item of items) {
    const targetItems = itemsByTarget.get(item.targetId);
    if (targetItems) targetItems.push(item);
    else itemsByTarget.set(item.targetId, [item]);
  }
  const trees = new Map(Array.from(itemsByTarget, ([targetId, targetItems]) =>
    [targetId, new RBush<ClusterItem>().load(targetItems)],
  ));
  const assignments: string[] = [];
  let clusterCount = 0;

  for (const root of items) {
    if (assignments[root.index]) continue;

    const clusterId = `C${++clusterCount}`;
    assignments[root.index] = clusterId;
    const pending = [root];
    const tree = trees.get(root.targetId)!;
    tree.remove(root);

    for (let cursor = 0; cursor < pending.length; cursor += 1) {
      const { minX, minY, maxX, maxY } = pending[cursor];
      const neighbors = tree.search({
        minX: minX - padding,
        minY: minY - padding,
        maxX: maxX + padding,
        maxY: maxY + padding,
      });
      for (const neighbor of neighbors) {
        tree.remove(neighbor);
        assignments[neighbor.index] = clusterId;
        pending.push(neighbor);
      }
    }
  }

  return strokes.map((stroke, index) => {
    const clusterId = assignments[index];
    return stroke.cluster_id === clusterId ? stroke : { ...stroke, cluster_id: clusterId };
  });
}
