import type { Collection } from 'dexie';
import { inkDb, type InkOSDB } from './inkDb';
import { hasLegacyTranscriptionStrokeIds, stripLegacyTranscriptionStrokeIds } from '../engine/transcriptionFingerprint';
import { hasLegacyStrokeIdsInSyncOp, stripSyncOperationLegacyPayload } from '../sync/legacySyncPayload';

const BATCH_SIZE = 32;
const SWEEP_PAGE_SIZE = 32;
const INITIAL_DRAIN_DELAY_MS = 3_000;
const INITIAL_SWEEP_DELAY_MS = 5_000;
const BATCH_YIELD_MS = 25;
const CLEANUP_MARKER = 'maintenance:legacy-stroke-ids-cleaned:v1';

interface CleanupState {
  queuedStrokeIds: Set<string>;
  inFlightStrokeIds: Set<string>;
  queuedOpIds: Set<string>;
  inFlightOpIds: Set<string>;
  drainTimer?: ReturnType<typeof setTimeout>;
  sweepTimer?: ReturnType<typeof setTimeout>;
  sweeping: boolean;
  drainStarted: boolean;
}

const states = new WeakMap<InkOSDB, CleanupState>();

function stateFor(db: InkOSDB): CleanupState {
  let state = states.get(db);
  if (!state) {
    state = {
      queuedStrokeIds: new Set(), inFlightStrokeIds: new Set(),
      queuedOpIds: new Set(), inFlightOpIds: new Set(),
      sweeping: false, drainStarted: false,
    };
    states.set(db, state);
  }
  return state;
}

function deferIdle(callback: () => void, delayMs = BATCH_YIELD_MS): ReturnType<typeof setTimeout> {
  return setTimeout(() => {
    const idle = (globalThis as typeof globalThis & { requestIdleCallback?: (cb: () => void, options?: { timeout: number }) => number }).requestIdleCallback;
    if (idle) {
      idle(callback, { timeout: 250 });
      return;
    }
    callback();
  }, delayMs);
}

function idlePause(): Promise<void> {
  return new Promise((resolve) => { deferIdle(resolve, BATCH_YIELD_MS); });
}

function scheduleDrain(db: InkOSDB): void {
  const state = stateFor(db);
  if (state.drainTimer !== undefined) return;
  const delay = state.drainStarted ? BATCH_YIELD_MS : INITIAL_DRAIN_DELAY_MS;
  state.drainTimer = deferIdle(() => {
    state.drainTimer = undefined;
    state.drainStarted = true;
    void drain(db, state);
  }, delay);
}

function takeBatch(queue: Set<string>, inFlight: Set<string>): string[] {
  const batch: string[] = [];
  for (const id of queue) {
    queue.delete(id);
    inFlight.add(id);
    batch.push(id);
    if (batch.length >= BATCH_SIZE) break;
  }
  return batch;
}

async function cleanStrokeBatch(db: InkOSDB, ids: string[]): Promise<void> {
  if (!ids.length) return;
  await db.transaction('rw', db.strokes, async () => {
    const rows = await db.strokes.bulkGet(ids);
    const cleaned = rows.flatMap((row) => row && hasLegacyTranscriptionStrokeIds(row)
      ? [stripLegacyTranscriptionStrokeIds(row)] : []);
    if (cleaned.length) await db.strokes.bulkPut(cleaned);
  });
}

async function cleanSyncOpBatch(db: InkOSDB, ids: string[]): Promise<void> {
  if (!ids.length) return;
  await db.transaction('rw', db.syncOps, async () => {
    const rows = await db.syncOps.bulkGet(ids);
    const cleaned = rows.flatMap((row) => row && hasLegacyStrokeIdsInSyncOp(row)
      ? [stripSyncOperationLegacyPayload(row)] : []);
    if (cleaned.length) await db.syncOps.bulkPut(cleaned);
  });
}

async function drain(db: InkOSDB, state: CleanupState): Promise<void> {
  if (!db.isOpen()) return;
  const strokeIds = takeBatch(state.queuedStrokeIds, state.inFlightStrokeIds);
  const opIds = takeBatch(state.queuedOpIds, state.inFlightOpIds);
  try {
    await cleanStrokeBatch(db, strokeIds);
    await cleanSyncOpBatch(db, opIds);
  } catch {
    // A database switch or close cancels this best-effort maintenance pass.
  } finally {
    for (const id of strokeIds) state.inFlightStrokeIds.delete(id);
    for (const id of opIds) state.inFlightOpIds.delete(id);
  }
  if (state.queuedStrokeIds.size || state.queuedOpIds.size) scheduleDrain(db);
}

export function enqueueLegacyStrokeIdsForCleanup(db: InkOSDB = inkDb, ids: readonly string[]): void {
  const state = stateFor(db);
  for (const id of ids) if (typeof id === 'string' && !state.inFlightStrokeIds.has(id)) state.queuedStrokeIds.add(id);
  if (state.queuedStrokeIds.size) scheduleDrain(db);
}

export function enqueueLegacySyncOpIdsForCleanup(db: InkOSDB = inkDb, opIds: readonly string[]): void {
  const state = stateFor(db);
  for (const id of opIds) if (typeof id === 'string' && !state.inFlightOpIds.has(id)) state.queuedOpIds.add(id);
  if (state.queuedOpIds.size) scheduleDrain(db);
}

async function sweepStrokes(db: InkOSDB): Promise<void> {
  let lastKey: string | undefined;
  for (;;) {
    if (!db.isOpen()) return;
    const ids: string[] = [];
    let read = 0;
    const page: Collection<any, string> = lastKey === undefined
      ? db.strokes.orderBy(':id').limit(SWEEP_PAGE_SIZE)
      : db.strokes.where(':id').above(lastKey).limit(SWEEP_PAGE_SIZE);
    await page.each((row) => {
      read++;
      lastKey = row.id;
      if (hasLegacyTranscriptionStrokeIds(row)) ids.push(row.id);
    });
    if (read === 0) break;
    await cleanStrokeBatch(db, ids);
    if (read < SWEEP_PAGE_SIZE) break;
    await idlePause();
  }
}

async function sweepSyncOps(db: InkOSDB): Promise<void> {
  let lastKey: string | undefined;
  for (;;) {
    if (!db.isOpen()) return;
    const ids: string[] = [];
    let read = 0;
    const page: Collection<any, string> = lastKey === undefined
      ? db.syncOps.orderBy(':id').limit(SWEEP_PAGE_SIZE)
      : db.syncOps.where(':id').above(lastKey).limit(SWEEP_PAGE_SIZE);
    await page.each((row) => {
      read++;
      lastKey = row.opId;
      if (hasLegacyStrokeIdsInSyncOp(row)) ids.push(row.opId);
    });
    if (read === 0) break;
    await cleanSyncOpBatch(db, ids);
    if (read < SWEEP_PAGE_SIZE) break;
    await idlePause();
  }
}

export async function runLegacyDiskCleanupNow(db: InkOSDB = inkDb): Promise<void> {
  const state = stateFor(db);
  while (db.isOpen() && (state.queuedStrokeIds.size || state.queuedOpIds.size)) {
    await drain(db, state);
  }
  if (!db.isOpen()) return;
  await sweepStrokes(db);
  await sweepSyncOps(db);
  if (db.isOpen()) await db.kv.put({ key: CLEANUP_MARKER, value: true });
}

export function scheduleLegacyDiskSweep(db: InkOSDB = inkDb): void {
  const state = stateFor(db);
  if (state.sweepTimer !== undefined || state.sweeping) return;
  state.sweepTimer = setTimeout(() => {
    state.sweepTimer = undefined;
    void (async () => {
      if (!db.isOpen() || state.sweeping) return;
      const marker = await db.kv.get(CLEANUP_MARKER).catch(() => undefined);
      if (marker?.value === true) return;
      state.sweeping = true;
      try {
        await sweepStrokes(db);
        await sweepSyncOps(db);
        if (db.isOpen()) await db.kv.put({ key: CLEANUP_MARKER, value: true });
      } catch {
        // Maintenance retries on the next explicit boot or enqueue.
      } finally {
        state.sweeping = false;
      }
    })();
  }, INITIAL_SWEEP_DELAY_MS);
}

