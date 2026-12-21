import type { CanvasTargetId } from '../types/ink';

export function documentIdForTarget(targetId: CanvasTargetId): string {
  const separator = targetId.indexOf(':');
  const prefix = targetId.slice(0, separator);
  if (prefix === 'workspace-canvas') return targetId.split(':')[1];
  return prefix.endsWith('-page')
    ? targetId.slice(separator + 1, targetId.lastIndexOf(':'))
    : targetId.slice(separator + 1);
}
