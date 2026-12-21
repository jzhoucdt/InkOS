import { inkDb } from '../db/inkDb';
import { readWorkspaceDocuments, workspaceContentScope } from '../db/workspaceContent';
import { SyncHttpError } from './syncClient';

export const workspaceDiagnosticsEnabled = import.meta.env.VITE_INKOS_DIAGNOSTICS === '1';

type DiagnosticStage = 'flush' | 'workspace' | 'ready' | 'push' | 'source' | 'failed' | 'pending' | 'done';

/** Emit counts only. A confirmation refers to one acknowledged push batch. */
export function emitWorkspaceDiagnostic(workspaceId: string | null, stage: DiagnosticStage, confirmed = 0, error?: unknown) {
  if (!workspaceDiagnosticsEnabled || !workspaceId || typeof window === 'undefined') return;
  const timestamp = Date.now();
  const db = inkDb;
  async function collect(id: string) {
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode('workspace:' + id));
    const workspaceKey = Array.from(new Uint8Array(digest, 0, 10), (n) => n.toString(16).padStart(2, '0')).join('');
    const documents = await readWorkspaceDocuments(id, db);
    const scope = workspaceContentScope(id, documents);
    const hashes = [...new Set(documents.flatMap((doc) => doc.sourceSha256 ? [doc.sourceSha256] : []))];
    const exact = [...scope.exactTargets].filter((target) => !scope.prefixes.some((prefix) => target.startsWith(prefix)));
    const count = async (table: typeof db.pageFrames | typeof db.strokes) => {
      const rows = await Promise.all([
        table.where('targetId').anyOf(exact).count(),
        ...scope.prefixes.map((prefix) => table.where('targetId').startsWith(prefix).count()),
      ]);
      return rows.reduce((sum, n) => sum + n, 0);
    };
    const [pending, pageFrames, strokes, availableSources] = await Promise.all([
      db.syncOps.where('documentId').anyOf([...scope.docIds]).count(),
      count(db.pageFrames), count(db.strokes), db.blobs.where('sha256').anyOf(hashes).count(),
    ]);
    if (db !== inkDb) return;
    const errorKind = error instanceof SyncHttpError ? `http_${error.status}`
      : error instanceof Error && error.name === 'AbortError' ? 'aborted' : stage === 'failed' ? 'sync_error' : '';
    window.dispatchEvent(new CustomEvent('folven-canvas:sync-diagnostic', { detail: {
      workspaceKey, stage, timestamp, pending, confirmed, documents: documents.length,
      pageFrames, strokes, sources: hashes.length, availableSources, errorKind,
    } }));
  }
  void collect(workspaceId).catch(() => undefined);
}
