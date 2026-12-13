let active: { ownerId: symbol; pointerId: number } | null = null;

export function acquireActiveLasso(ownerId: symbol, pointerId: number): boolean {
  if (active) return active.ownerId === ownerId && active.pointerId === pointerId;
  active = { ownerId, pointerId };
  return true;
}

export function releaseActiveLasso(ownerId: symbol): void {
  if (active?.ownerId === ownerId) active = null;
}

export function getActiveLassoOwner(): Readonly<{ ownerId: symbol; pointerId: number }> | null {
  return active;
}

export function isOtherLassoActive(ownerId: symbol): boolean {
  return active !== null && active.ownerId !== ownerId;
}
