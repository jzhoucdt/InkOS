import Dexie, { type Transaction } from 'dexie';
import { inkDb, personalInkDb, type CachedDocument, type CachedFolder } from '../db/inkDb';
import { accountCacheBlocked, accountSessionGeneration, authenticatedAccountId, filterAccountDocuments, filterAccountFolders, hasForeignAccountCache,
  isAccountRecordVisible, prepareAccountCache } from '../db/accountSessionGuard';
import { withIdbQuotaRetry } from '../db/idbQuotaGuard';
import { scheduleLegacyDiskSweep } from '../db/legacyStrokeCleanup';
import { readDocumentContent, readWorkspaceContent, readWorkspaceDocuments, readTargetRows, readTargetStrokes, workspaceContentScope } from '../db/workspaceContent';
import type { InkOSBackup } from '../export/backupFormat';
import { remapWorkspace, type CopyOptions, type WorkspaceTransfer } from './workspaceTransfer';
import { multiWindowSync } from '../sync/multiWindowSync';
import { createSyncOperation, documentIdForTarget } from '../sync/syncClient';
import { allDocumentBlobHashes, documentBlobHashes, hasLocalCoverSources, type BlobUploadOwner } from '../sync/workspaceBlobReferences';
import { cancelBlobUploadsForDocuments } from '../sync/smartBlobUpload';
import { AUTO_CLOUD_MEDIA_MAX_BYTES, MAX_CLOUD_BLOB_BYTES } from '../sync/transferConstants';
import { isVirtualDriveVideo, isWithinExternalDirectory, normalizeExternalRemotePath, resourceMatchesExternalItem } from '../sync/virtualDriveFiles';
import { compactPendingSyncOps, MAX_PENDING_SYNC_OPS, putCoalescedSyncOps } from '../sync/pendingSyncOps';
import { clampMarginPx } from '../pdf/margin';
import { listPdfPages } from '../pdf/pdfPageOrder';
import { generateThumbnailPacks } from '../pdf/thumbnailPackImport';
import { encodeCoverThumbnail } from '../services/coverThumbnailSync';
import { scheduleSessionStatePush } from '../sync/sessionHandoff';
import { hashImportContent, sha256Bytes } from '../utils/folderDropImport';
import { randomUuid } from '../utils/randomUuid';
import type { CanvasTargetId, ExternalFileOrigin, ExternalFolderMount, Folder, InkDocument, InkSelection, PaperConfig,
  ReadingState, RemoteSessionState, StudyWorkspaceConfig, WorkspaceDockSession, WorkspaceResource,
  WorkspaceResourceGroup } from '../types/ink';
import { defaultReadingState, type WorkspaceSession } from './libraryState';
import { readCanvasCamera, saveCanvasCamera } from './canvasCameraStore';
import {
  activateTab, applyLayoutPreset, closeTab as closeDockTreeTab, findGroup, findTabLocation, listAllGroups, openTabInGroup,
  reorderTabInGroup, replaceActiveVideoTab, resizeSplit, sameDockTab, splitGroupDirection, splitGroupWithTab, updateTabInGroup,
  type DockLayoutPreset, type DockSplitNode, type DockTab,
} from './dockLayout';
import type { VirtualVideoTarget, WorkspaceVideoEntry } from '../video/workspaceVideoPlaylist';
import { canEditWorkspaceContent, useCollabStore } from './collabStore';
import { getGuestDockOverride, guestDockStorageKey, setGuestDockOverride } from './guestDockLayout';
import { docRefLinkId, resourceForDocumentReference } from './spatialLinks';
import { recordWorkspaceEditForAutoSnapshot, removeWorkspaceSnapshotIds, scheduleWorkspaceDiskSnapshotSync } from './timeMachine';
import { adaptToolWheelForCanvasOnly, buildToolWheelFromStore, restoreClipTool } from './toolSets';
import { resolveBoardPaper, resolveScratchpadPaper, useInkStore as store } from './useInkStore';
import { addResourceToConfig, addWorkspaceGroupToConfig, collectWorkspaceDocIds, createNamedCanvasResource,
  deleteWorkspaceGroupFromConfig, dockTabForResource, extractShortLabel, getDockResources, isTopLevelWorkspace, legacyCanvasContentCandidates,
  moveWorkspaceGroupInConfig, moveWorkspaceResourceInConfig,
  removeResourceFromConfig, renameResourceInConfig, renameWorkspaceGroupInConfig, reorderResourcesInConfig,
  promoteLegacyDocumentScratchpads, resolveCanvasTargetId, resolveDefaultWorkspaceCanvas, resolveStudyWorkspace, resourceForDockTab, retainMissingWorkspaceGroups,
  isDocumentResource, promoteQuickPdf, quickPdfWorkspace, toggleWorkspaceGroupInConfig, withDockLayout, workspaceTargetFilter,
  type ResolvedStudyWorkspaceConfig, type WorkspaceDropZone } from './workspaceModel';

const sessionKey = 'workspace-session';
let writes: Promise<unknown> = Promise.resolve();
let pendingWrites = 0;
let initialize: Promise<void> | undefined;
const readingPatches = new Map<string, Partial<ReadingState>>();
let readingTimer: ReturnType<typeof setTimeout> | undefined;
const transactionWorkspaces = new WeakMap<Transaction, Set<string>>();
let focusPoppedOutTab: ((workspaceId: string, tab: DockTab) => boolean) | undefined;

export function hasPendingLibraryWrites(): boolean {
  return pendingWrites > 0 || readingPatches.size > 0;
}

function enqueue<T>(work: () => Promise<T>): Promise<T> {
  pendingWrites++;
  const db = inkDb;
  const next = writes.then(() => {
    if (inkDb !== db) throw new DOMException('工作区已切换', 'AbortError');
    return withIdbQuotaRetry(work);
  }).finally(() => { pendingWrites--; });
  writes = next.catch((error: unknown) => {
    store.setState({ persistenceError: error instanceof Error ? error.message : String(error) });
  });
  return next;
}

export function newDocument(kind: InkDocument['kind'], title: string, id: string = randomUuid()): CachedDocument {
  const now = Date.now();
  const settings = store.getState().workspaceSettings;
  const ownerAccountId = inkDb === personalInkDb && settings.defaultSyncMode !== 'local' ? authenticatedAccountId(settings) : undefined;
  return {
    id, kind, title, folderId: null, tags: [], starred: false, pinned: false, trashedAt: null,
    coverDataUrl: null, sourceSha256: null, pageCount: kind === 'board' ? 1 : 0,
    syncState: settings.defaultSyncMode === 'local' ? 'local-only' : 'unsynced', readingState: { ...defaultReadingState },
    ...(ownerAccountId && { ownerAccountId }),
    lastOpenedAt: 0, createdAt: now, updatedAt: now,
  };
}

function publishWorkspaceChange(workspaceId: string): void {
  if (useCollabStore.getState().mode !== 'guest') multiWindowSync.publish({ type: 'workspace-state-updated', workspaceId });
}

function publishDocumentInkSettings(doc: InkDocument, scratchpad: boolean): void {
  const page = doc.readingState.page || 1;
  const pageId = doc.kind === 'pdf' ? listPdfPages(doc.pageCount, doc.virtualPages, doc.hiddenPages)[page - 1]?.id ?? page : page;
  const targetId: CanvasTargetId = scratchpad ? `pdf-scratch-doc:${doc.id}` : doc.kind === 'board'
    ? `board:${doc.id}` : `${doc.kind}-page:${doc.id}:${pageId}`;
  multiWindowSync.publish({ type: 'ink-target-updated', workspaceId: doc.parentWorkspaceId ?? doc.id,
    targetId, docId: doc.id, updatedAt: doc.updatedAt });
}

function announceWorkspaceChange(workspaceId: string, transaction: Transaction | null): void {
  if (transaction?.db !== inkDb) {
    publishWorkspaceChange(workspaceId);
    return;
  }
  while (transaction.parent) transaction = transaction.parent;
  let workspaceIds = transactionWorkspaces.get(transaction);
  if (!workspaceIds) {
    const pending = new Set<string>();
    transactionWorkspaces.set(transaction, pending);
    transaction.on('complete', () => pending.forEach(publishWorkspaceChange));
    workspaceIds = pending;
  }
  workspaceIds.add(workspaceId);
}

async function putDocument(doc: CachedDocument, sync = true): Promise<void> {
  const parentTransaction = Dexie.currentTransaction;
  await inkDb.transaction('rw', [inkDb.documents, inkDb.syncOps], async () => {
    const current = await inkDb.documents.get(doc.id);
    const parent = doc.parentWorkspaceId ? await inkDb.documents.get(doc.parentWorkspaceId) : undefined;
    if (current?.syncState === 'local-only' || parent?.syncState === 'local-only') {
      doc = { ...doc, syncState: 'local-only', pinnedOffline: false, onDemandCachedAt: null };
    }
    if (inkDb === personalInkDb) {
      const settings = store.getState().workspaceSettings;
      const accountOwner = authenticatedAccountId(settings);
      const parentOwner = parent?.ownerAccountId && isAccountRecordVisible(parent, settings) ? accountOwner : parent?.ownerAccountId;
      const ownerAccountId = current?.ownerAccountId || parentOwner ||
        (doc.syncState !== 'local-only' ? doc.ownerAccountId || accountOwner : undefined);
      if (ownerAccountId) doc = { ...doc, ownerAccountId };
    }
    await inkDb.documents.put(doc);
    if (sync) await putCoalescedSyncOps([createSyncOperation('documents', doc.id, doc.id, doc, doc.updatedAt)]);
  });
  announceWorkspaceChange(doc.parentWorkspaceId ?? doc.id, parentTransaction);
}

function mergeReadingState<T extends Partial<ReadingState>>(base: T, patch: Partial<ReadingState>): T {
  const next = { ...base, ...patch };
  if (patch.marginPx !== undefined) next.marginPx = clampMarginPx(patch.marginPx);
  if (patch.pageScratchpadCameras) {
    next.pageScratchpadCameras = { ...base.pageScratchpadCameras, ...patch.pageScratchpadCameras };
  }
  return next;
}

export function sameValue(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (!left || !right || typeof left !== 'object' || typeof right !== 'object') return false;
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
    return left.every((value, index) => sameValue(value, right[index]));
  }
  const leftRecord = left as Record<string, unknown>;
  const rightRecord = right as Record<string, unknown>;
  const leftKeys = Object.keys(leftRecord);
  const rightKeys = Object.keys(rightRecord);
  if (leftKeys.length !== rightKeys.length) return false;
  return leftKeys.every((key) => Object.prototype.hasOwnProperty.call(rightRecord, key)
    && sameValue(leftRecord[key], rightRecord[key]));
}

export function readingPatchChanged(previous: ReadingState, patch: Partial<ReadingState>): boolean {
  const next = mergeReadingState(previous, patch);
  return Object.keys(patch).some((key) => !sameValue(
    previous[key as keyof ReadingState], next[key as keyof ReadingState],
  ));
}

/** Read documents and run the lossless legacy canvas promotion used by normal and guest workspaces. */
export async function loadWorkspaceDocuments(workspaceId?: string): Promise<InkDocument[]> {
  const db = inkDb;
  if (db === personalInkDb && accountCacheBlocked()) return [];
  const collections = [db.strokes, db.notes, db.clips, db.images, db.docRefs, db.pageFrames];
  while (true) {
    const stored = await db.documents.toArray();
    const session = store.getState().workspaceSettings;
    const documents = db === personalInkDb ? filterAccountDocuments(stored, session) : stored;
    const roots = documents.filter((doc) => (!workspaceId || doc.id === workspaceId) && doc.trashedAt === null && isTopLevelWorkspace(doc));
    if (!roots.length) return documents;

    const plans = roots.map((root) => {
      const children = documents.filter((doc) => doc.parentWorkspaceId === root.id);
      const config = root.workspace ?? resolveStudyWorkspace(root, children);
      return { root, children, config, ...legacyCanvasContentCandidates(config, root, children) };
    });
    const candidates = plans.filter(({ legacyTargets }) => legacyTargets.length > 0);
    const contentTargets = new Set<CanvasTargetId>();
    if (candidates.length) {
      await db.transaction('r', [db.spatialLinks, ...collections], async () => {
        const legacyTargets = new Set(candidates.flatMap((plan) => plan.legacyTargets));
        const canvasTargets = new Set(legacyTargets);
        for (const { primaryTarget } of candidates) {
          if (primaryTarget) canvasTargets.add(primaryTarget);
        }
        await Promise.all(candidates.map(async ({ root }) => {
          const links = await db.spatialLinks.where('workspaceId').equals(root.id).toArray();
          for (const { from, to } of links) {
            if (canvasTargets.has(from.targetId)) contentTargets.add(from.targetId);
            if (canvasTargets.has(to.targetId)) contentTargets.add(to.targetId);
          }
        }));
        async function checkContent(target: CanvasTargetId) {
          if (contentTargets.has(target)) return;
          for (const table of collections) {
            if ((await table.where('targetId').equals(target).limit(1).primaryKeys()).length) {
              contentTargets.add(target);
              return;
            }
          }
        }
        await Promise.all([...legacyTargets].map(checkContent));
        const primaryTargets = new Set<CanvasTargetId>();
        for (const { primaryTarget, legacyTargets } of candidates) {
          if (primaryTarget && legacyTargets.some((target) => contentTargets.has(target))) primaryTargets.add(primaryTarget);
        }
        await Promise.all([...primaryTargets].map(checkContent));
      });
    }
    const upgraded = new Map<string, InkDocument>();
    for (const { root, children, config } of plans) {
      const workspace = promoteLegacyDocumentScratchpads(config, root, children, contentTargets);
      if (JSON.stringify(workspace) !== JSON.stringify(config)) {
        upgraded.set(root.id, { ...root, workspace });
      }
    }
    if (!upgraded.size) return documents;

    // A concurrent metadata edit can land between the read and the migration write.
    const migrationDocuments = (rows: InkDocument[]) => rows.filter(({ id, parentWorkspaceId }) =>
      upgraded.has(id) || (parentWorkspaceId && upgraded.has(parentWorkspaceId)));
    const expected = JSON.stringify(migrationDocuments(documents));
    const saved = await db.transaction('rw', db.documents, async () => {
      const current = await db.documents.toArray();
      if (db === personalInkDb && (accountCacheBlocked() ||
          authenticatedAccountId(session) !== authenticatedAccountId(store.getState().workspaceSettings))) return false;
      const visible = db === personalInkDb ? filterAccountDocuments(current, session) : current;
      if (JSON.stringify(migrationDocuments(visible)) !== expected) return false;
      await db.documents.bulkPut([...upgraded.values()]);
      return true;
    });
    if (saved) return documents.map((doc) => upgraded.get(doc.id) ?? doc);
    if (db !== inkDb || (db === personalInkDb && accountCacheBlocked())) return [];
  }
}

async function reloadLibrary(upgradeWheel: boolean, canApply: () => boolean): Promise<boolean> {
  let documents: InkDocument[];
  let folders: Folder[];
  const db = inkDb;
  const session = store.getState().workspaceSettings;
  const generation = accountSessionGeneration();
  const isCurrent = () => db === inkDb && canApply() && (db !== personalInkDb ||
    (!accountCacheBlocked() && generation === accountSessionGeneration() &&
      authenticatedAccountId(session) === authenticatedAccountId(store.getState().workspaceSettings)));
  do {
    await flushLibrary();
    if (!isCurrent()) return false;
    const savedWrites = writes;
    [documents, folders] = await Promise.all([loadWorkspaceDocuments(), db.folders.toArray()]);
    if (db === personalInkDb) folders = filterAccountFolders(folders as CachedFolder[], session);
    if (savedWrites === writes) break;
  } while (isCurrent());
  if (!isCurrent()) return false;
  const previous = store.getState();
  const currentIds = new Set(documents.map(({ id }) => id));
  const unavailableIds = documents.filter((doc) => doc.trashedAt !== null).map(({ id }) => id);
  for (const { id } of previous.documents) if (!currentIds.has(id)) unavailableIds.push(id);
  if (unavailableIds.length) cancelBlobUploadsForDocuments(new Set(unavailableIds));
  store.setState((state) => {
    const active = new Set(documents.filter((doc) => doc.trashedAt === null && isTopLevelWorkspace(doc)).map((doc) => doc.id));
    const openTabIds = state.openTabIds.filter((id) => active.has(id));
    const recentIds = state.recentIds.filter((id) => active.has(id));
    const activeTabId = state.activeTabId && !openTabIds.includes(state.activeTabId) ? openTabIds.at(-1) ?? null : state.activeTabId;
    const previousDocuments = new Map(state.documents.map((doc) => [doc.id, doc]));
    const nextDocuments = documents.map((doc) => {
      const patch = readingPatches.get(doc.id);
      const next = patch ? { ...doc, readingState: mergeReadingState(doc.readingState, patch) } : doc;
      const before = previousDocuments.get(doc.id);
      return before && sameValue(before, next) ? before : next;
    });
    const unchanged = nextDocuments.length === state.documents.length
      && nextDocuments.every((doc, index) => doc === state.documents[index]);
    const sameFolders = sameValue(state.folders, folders);
    if (unchanged && sameFolders && sameValue(openTabIds, state.openTabIds)
      && sameValue(recentIds, state.recentIds) && activeTabId === state.activeTabId) return state;
    return {
      documents: unchanged ? state.documents : nextDocuments,
      folders: sameFolders ? state.folders : folders,
      openTabIds: sameValue(openTabIds, state.openTabIds) ? state.openTabIds : openTabIds,
      recentIds: sameValue(recentIds, state.recentIds) ? state.recentIds : recentIds,
      activeTabId,
    };
  });
  const activeId = store.getState().activeTabId;
  const before = previous.documents.find(({ id }) => id === previous.activeTabId)?.toolWheel;
  const after = documents.find(({ id }) => id === activeId)?.toolWheel;
  if (activeId && (activeId !== previous.activeTabId || !sameValue(before, after))) {
    loadTabWheel(activeId, upgradeWheel);
  }
  return true;
}

export async function refreshLibrary(): Promise<void> {
  await reloadLibrary(true, () => true);
}

export function refreshLibraryFromMultiWindow(canApply: () => boolean): Promise<boolean> {
  return reloadLibrary(false, canApply);
}

export function initializeLibrary(): Promise<void> {
  if (store.getState().libraryReady) return Promise.resolve();
  return initialize ??= (async () => {
    const db = inkDb;
    const generation = accountSessionGeneration();
    await store.getState().hydrateFromDb();
    const accountSession = store.getState().workspaceSettings;
    if (db === personalInkDb) {
      if (accountCacheBlocked()) return;
      await prepareAccountCache(accountSession, db);
    }
    const [documents, folders, sessionRow, pendingSyncCount] = await Promise.all([
      loadWorkspaceDocuments(),
      db.folders.toArray(),
      db.kv.get(sessionKey),
      db.syncOps.count(),
    ]);
    if (db !== inkDb || generation !== accountSessionGeneration() || (db === personalInkDb &&
        (accountCacheBlocked() || authenticatedAccountId(accountSession) !== authenticatedAccountId(store.getState().workspaceSettings)))) return;
    if (pendingSyncCount > MAX_PENDING_SYNC_OPS && !hasForeignAccountCache()) await compactPendingSyncOps();
    const session = sessionRow?.value as WorkspaceSession | undefined;
    const available = new Set(documents.filter((doc) => doc.trashedAt === null && isTopLevelWorkspace(doc)).map((doc) => doc.id));
    const openTabIds = (session?.openTabIds ?? []).filter((id) => available.has(id));
    const activeTabId = session?.activeTabId === null ? null :
      openTabIds.find((id) => id === session?.activeTabId) ?? openTabIds.at(-1) ?? null;
    store.setState({
      documents, folders: db === personalInkDb ? filterAccountFolders(folders, accountSession) : folders, openTabIds, activeTabId,
      recentIds: (session?.recentIds ?? []).filter((id) => available.has(id)), libraryReady: true,
    });
    if (activeTabId) {
      startWorkspaceHydration(activeTabId);
      loadTabWheel(activeTabId);
    }
    if (useCollabStore.getState().mode !== 'guest') scheduleLegacyDiskSweep(inkDb);
  })().finally(() => { initialize = undefined; });
}

function startWorkspaceHydration(id: string): void {
  const { setActiveWorkspaceId, hydrateWorkspace } = store.getState();
  setActiveWorkspaceId(id);
  void hydrateWorkspace(id).catch((error: unknown) => {
    store.setState({ persistenceError: error instanceof Error ? error.message : String(error) });
  });
}

function loadTabWheel(id: string, upgrade = true): void {
  const state = store.getState();
  const doc = state.documents.find((entry) => entry.id === id);
  if (!doc) return;
  const wheel = doc.toolWheel ?? buildToolWheelFromStore(state);
  state.loadWorkspaceToolWheel(wheel);
  store.setState({ lastToolWheelBeforePreset: null });
  if (upgrade && useCollabStore.getState().mode !== 'guest' && doc.toolWheel?.activeWheelSlotIndex === undefined) {
    const upgraded = buildToolWheelFromStore(store.getState());
    // Opening a legacy workspace can precede its first pull. Only explicit wheel edits should sync.
    void updateDocument(id, { toolWheel: upgraded }, false).catch(() => undefined);
  }
}

function newWorkspaceWheel(doc: InkDocument) {
  const state = store.getState();
  const wheel = state.lastActiveToolWheel ?? buildToolWheelFromStore(state);
  return resolveStudyWorkspace(doc, state.documents).resources.some(isDocumentResource)
    ? restoreClipTool(wheel) : adaptToolWheelForCanvasOnly(wheel);
}

function publishLocalSession(): void {
  if (useCollabStore.getState().mode === 'guest') return;
  const state = store.getState();
  const root = state.documents.find(({ id }) => id === state.activeTabId);
  const dockLayouts: Record<string, WorkspaceDockSession> = Object.fromEntries(state.documents.flatMap((workspace) => {
    if (!state.openTabIds.includes(workspace.id) || workspace.trashedAt !== null || !isTopLevelWorkspace(workspace)) return [];
    const { dockRoot, activeGroupId, dockPreset } = resolveStudyWorkspace(workspace, state.documents);
    return [[workspace.id, { dockRoot, activeGroupId, dockPreset }]];
  }));
  const docId = root ? resolveStudyWorkspace(root, state.documents).focusedDocId : null;
  const doc = state.documents.find(({ id }) => id === docId);
  state.markLocalNavigation();
  scheduleSessionStatePush({ view: root ? 'workspace' : 'library', activeWorkspaceId: root?.id ?? null,
    openWorkspaceIds: state.openTabIds, activeDocId: doc?.id ?? null, activePage: doc?.readingState.page ?? null, dockLayouts });
}

function updateSession(patch: Partial<WorkspaceSession>, local = false): void {
  const previous = store.getState().activeTabId;
  store.setState(patch);
  const { openTabIds, activeTabId, recentIds } = store.getState();
  if (activeTabId && activeTabId !== previous) {
    loadTabWheel(activeTabId);
    store.setState({ workspaceSnapshots: [], timeMachinePreview: null, linkingDraft: null });
  }
  void enqueue(() => inkDb.kv.put({ key: sessionKey, value: { openTabIds, activeTabId, recentIds } }));
  if (local) publishLocalSession();
}

export function openTab(id: string): void {
  const { documents, openTabIds, recentIds } = store.getState();
  if (!documents.some((doc) => doc.id === id && doc.trashedAt === null && isTopLevelWorkspace(doc))) return;
  startWorkspaceHydration(id);
  updateSession({
    openTabIds: openTabIds.includes(id) ? openTabIds : [...openTabIds, id],
    activeTabId: id,
    recentIds: [id, ...recentIds.filter((entry) => entry !== id)],
  }, true);
  void updateDocument(id, { lastOpenedAt: Date.now() }, false);
  void import('../sync/onDemandCache').then(async ({ touchWorkspaceOnDemandCache, evictOnDemandCacheLru }) => {
    await touchWorkspaceOnDemandCache(id);
    const settings = store.getState().workspaceSettings;
    await evictOnDemandCacheLru({ maxBytes: settings.onDemandCacheMaxBytes, ttlDays: settings.onDemandCacheTtlDays, activeWorkspaceId: id });
  }).catch(() => undefined);
}

export function showLibrary(): void { updateSession({ activeTabId: null }, true); }

export function closeTab(id: string): void {
  const state = store.getState();
  const oldIndex = state.openTabIds.indexOf(id);
  if (oldIndex < 0) return;
  const openTabIds = state.openTabIds.filter((item) => item !== id);
  const activeTabId = state.activeTabId === id ? openTabIds[Math.min(oldIndex, openTabIds.length - 1)] ?? null : state.activeTabId;
  updateSession({ openTabIds, activeTabId }, true);
}

export function reorderTabs(from: string, to: string): void {
  const openTabIds = [...store.getState().openTabIds];
  const index = openTabIds.indexOf(from);
  const destination = openTabIds.indexOf(to);
  if (index < 0 || destination < 0 || index === destination) return;
  openTabIds.splice(index, 1);
  openTabIds.splice(destination, 0, from);
  updateSession({ openTabIds }, true);
}

export async function applyWorkspaceSession(remote: RemoteSessionState): Promise<void> {
  const { documents, recentIds } = store.getState();
  const available = new Set(documents.filter((doc) => doc.trashedAt === null && isTopLevelWorkspace(doc)).map(({ id }) => id));
  const root = remote.view === 'workspace' && available.has(remote.activeWorkspaceId ?? '')
    ? documents.find(({ id }) => id === remote.activeWorkspaceId) : undefined;
  if (remote.view === 'workspace' && !root) return;
  const openTabIds = [...new Set(remote.openWorkspaceIds.filter((id) => available.has(id)))];
  const activeDoc = root && documents.find((doc) => doc.id === remote.activeDocId && doc.trashedAt === null && doc.kind !== 'board'
    && (doc.id === root.id || doc.parentWorkspaceId === root.id));
  if (root && !openTabIds.includes(root.id)) openTabIds.push(root.id);
  for (const workspace of documents) {
    if (!openTabIds.includes(workspace.id)) continue;
    const layout = remote.dockLayouts?.[workspace.id];
    if (!layout) continue;
    const config = resolveStudyWorkspace(workspace, documents);
    const next = resolveStudyWorkspace({ ...workspace, workspace: { ...config, ...layout, dockPreset: layout.dockPreset } }, documents);
    if (JSON.stringify(next) !== JSON.stringify(config)) {
      void updateDocument(workspace.id, { workspace: next }, false).catch(() => undefined);
    }
  }
  if (root && activeDoc) {
    if (!remote.dockLayouts?.[root.id] && activeDoc.kind !== 'board') {
      const config = resolveStudyWorkspace(root, documents);
      const tab = tabForDockTarget(config, `${activeDoc.kind}-page:${activeDoc.id}:1`);
      if (tab) {
        const group = findOpenDockGroup(config, tab) ?? findGroup(config.dockRoot, config.activeGroupId)!;
        const workspace = withDockLayout(config, openTabInGroup(config.dockRoot, group.id, matchingDockTab(group.tabs, tab) ?? tab), group.id, config.dockPreset);
        void updateDocument(root.id, { workspace }, false).catch(() => undefined);
      }
    }
    if (remote.activePage != null && Number.isSafeInteger(remote.activePage) && remote.activePage > 0) {
      const count = activeDoc.kind === 'pdf' ? listPdfPages(activeDoc.pageCount, activeDoc.virtualPages, activeDoc.hiddenPages).length : activeDoc.pageCount;
      const page = count > 0 ? Math.min(remote.activePage, count) : remote.activePage;
      patchReadingState(activeDoc.id, { page }, false);
    }
    const state = store.getState();
    const document = state.documents.find(({ id }) => id === activeDoc.id)!;
    const count = document.kind === 'pdf' ? listPdfPages(document.pageCount, document.virtualPages, document.hiddenPages).length : document.pageCount;
    state.setActivePdf(document.title, document.id, count);
    state.setPdfCurrentPage(document.readingState.page);
    state.requestPdfJump(document.readingState.page, undefined, document.id);
  }
  updateSession({ openTabIds, activeTabId: root?.id ?? null,
    recentIds: root ? [root.id, ...recentIds.filter((id) => id !== root.id)] : recentIds });
  await flushLibrary();
}

export function removeRecent(id?: string): void {
  const { recentIds, documents } = store.getState();
  const keep = id ? recentIds.filter((entry) => entry !== id) :
    recentIds.filter((entry) => documents.some((doc) => doc.id === entry && doc.pinned));
  updateSession({ recentIds: keep });
}

export function documentOrder(a: InkDocument, b: InkDocument): number {
  return Number(b.pinned) - Number(a.pinned) || b.lastOpenedAt - a.lastOpenedAt || b.updatedAt - a.updatedAt || a.title.localeCompare(b.title);
}

export function updateReadingState(id: string, patch: Partial<ReadingState>): void {
  // Legacy board controls must not publish a stale copy of the workspace for a viewport change.
  if (patch.cameraX !== undefined || patch.cameraY !== undefined || patch.zoom !== undefined) {
    const owner = store.getState().documents.find((doc) => doc.id === id);
    const boardCamera = owner?.workspace || patch.cameraX !== undefined || patch.cameraY !== undefined;
    if (owner?.kind === 'board' && boardCamera && useCollabStore.getState().mode !== 'guest') {
      const target = `board:${id}` as const;
      const camera = readCanvasCamera(target, owner);
      const { cameraX = camera.x, cameraY = camera.y, zoom = camera.zoom, ...rest } = patch;
      saveCanvasCamera(target, { x: cameraX, y: cameraY, zoom });
      if (!Object.keys(rest).length) return;
      patch = rest;
    }
  }
  patchReadingState(id, patch, true);
}

function patchReadingState(id: string, patch: Partial<ReadingState>, local: boolean): void {
  const previous = store.getState().documents.find((doc) => doc.id === id);
  if (!previous || !readingPatchChanged(previous.readingState, patch)) return;
  readingPatches.set(id, mergeReadingState(readingPatches.get(id) ?? {}, patch));
  store.setState(({ documents }) => ({ documents: documents.map((doc) => doc.id === id
    ? { ...doc, readingState: mergeReadingState(doc.readingState, patch) } : doc) }));
  clearTimeout(readingTimer);
  readingTimer = setTimeout(() => { void flushReadingState(); }, 180);
  const activeTabId = store.getState().activeTabId;
  if (local && patch.page !== undefined && patch.page !== previous.readingState.page &&
    activeTabId && (id === activeTabId || previous.parentWorkspaceId === activeTabId)) publishLocalSession();
}

function flushReadingState(): Promise<unknown> {
  clearTimeout(readingTimer);
  if (!readingPatches.size) return writes;
  return enqueue(async () => {
    const patches = [...readingPatches];
    if (!patches.length) return;
    const guest = useCollabStore.getState().mode === 'guest';
    await inkDb.transaction('rw', [inkDb.documents, inkDb.syncOps], async () => {
      for (const [id, patch] of patches) {
        const current = await inkDb.documents.get(id);
        if (!current) continue;
        const readingState = mergeReadingState(current.readingState, patch);
        // A legacy PDF can own the resource tree. Its viewport travels via the session.
        const rootViewport = current.workspace && !current.parentWorkspaceId && !('marginPx' in patch);
        if (guest || rootViewport) {
          await inkDb.documents.update(id, { readingState });
          continue;
        }
        const updatedAt = Math.max(Date.now(), current.updatedAt + 1);
        await inkDb.documents.update(id, { readingState, updatedAt });
        await putCoalescedSyncOps([createSyncOperation('documents', id, id, { ...current, readingState, updatedAt }, updatedAt)]);
      }
    });
    for (const [id, patch] of patches) {
      if (readingPatches.get(id) === patch) readingPatches.delete(id);
    }
  }).catch(() => undefined);
}

export async function flushLibrary(): Promise<void> {
  await flushReadingState();
  await writes;
}

function saveDocumentCover(id: string, coverDataUrl: string | null, sync: boolean): Promise<void> {
  return enqueue(async () => {
    const db = inkDb;
    const guest = useCollabStore.getState().mode === 'guest';
    const thumbnail = sync && coverDataUrl && !guest ? await encodeCoverThumbnail(coverDataUrl) : undefined;
    if (inkDb !== db) return;
    const tables = sync ? [db.documents, db.blobs, db.syncOps] : [db.documents];
    const saved = await db.transaction('rw', tables, async () => {
      const current = await db.documents.get(id);
      if (!current || current.trashedAt != null) return;
      // Local captures can replace the preview while its cloud thumbnail stays the same.
      const coverBlobSha256 = sync && !guest ? thumbnail?.sha256 ?? null : current.coverBlobSha256;
      const sameHash = (coverBlobSha256 ?? null) === (current.coverBlobSha256 ?? null);
      if (thumbnail && !(await db.blobs.get(thumbnail.sha256))) await db.blobs.add(thumbnail);
      if (sameHash && current.coverDataUrl === coverDataUrl) return;
      const fields = { coverDataUrl, ...(sync && !guest && { coverBlobSha256 }) };
      if (!sync || sameHash || guest || hasLocalCoverSources(current) ||
          current.syncState === 'local-only' || !canEditWorkspaceContent()) {
        await db.documents.update(id, fields);
        return fields;
      }
      const updatedAt = Math.max(Date.now(), current.updatedAt + 1);
      await putDocument({ ...current, ...fields, updatedAt });
      return { ...fields, updatedAt };
    });
    if (saved && inkDb === db) store.setState(({ documents }) => ({ documents: documents.map((doc) => doc.id === id
      ? { ...doc, ...saved, updatedAt: 'updatedAt' in saved ? Math.max(doc.updatedAt, saved.updatedAt) : doc.updatedAt } : doc) }));
  });
}

export function updateDocument(id: string, patch: Partial<Omit<InkDocument, 'id' | 'readingState'>>, sync = true,
  stage?: { current: InkDocument; update: (next: InkDocument) => void }): Promise<void> {
  if (sync && !canEditWorkspaceContent()) return Promise.resolve();
  if (!stage && patch.coverDataUrl !== undefined && Object.keys(patch).length === 1) {
    return saveDocumentCover(id, patch.coverDataUrl, sync);
  }
  const initial = stage?.current ?? store.getState().documents.find((doc) => doc.id === id);
  if (!initial || Object.entries(patch).every(([key, value]) => Object.is(value, initial[key as keyof InkDocument]))) return Promise.resolve();
  const updatedAt = Math.max(Date.now(), initial.updatedAt + 1);
  const fields = sync ? { ...patch, updatedAt, syncState: initial.syncState === 'local-only' ? 'local-only' as const : 'unsynced' as const, syncError: undefined } : patch;
  const next = { ...initial, ...fields };
  if (stage) stage.update(next);
  else store.setState(({ documents }) => ({ documents: documents.map((doc) => doc.id === id ? next : doc) }));
  if (patch.trashedAt != null) {
    cancelBlobUploadsForDocuments(new Set(isTopLevelWorkspace(initial)
      ? collectWorkspaceDocIds(id, store.getState().documents) : [id]));
    closeTab(id);
    removeRecent(id);
  }
  return enqueue(async () => {
    const current = await inkDb.documents.get(id);
    if (!current) return;
    const next = retainMissingWorkspaceGroups({ ...current, ...fields,
      ...(sync && { updatedAt: Math.max(updatedAt, current.updatedAt + 1) }) }, current);
    await putDocument(next, sync);
    if (sync && ('layers' in patch || 'layerMode' in patch || 'activeLayerId' in patch || 'paper' in patch
      || 'paperOverride' in patch || 'scratchpadPaperOverride' in patch)) {
      publishDocumentInkSettings(next, 'scratchpadPaperOverride' in patch);
    }
  });
}

type PaperTarget = 'board' | 'scratchpad';

export function updateCanvasSettings(workspaceId: string, resourceId: string,
  patch: { paperOverride?: Partial<PaperConfig>; artboard?: WorkspaceResource['artboard'] }): Promise<void> {
  if (!canEditWorkspaceContent()) return Promise.resolve();
  const state = store.getState();
  const root = state.documents.find(({ id }) => id === workspaceId);
  return updateWorkspaceConfig(workspaceId, (config) => {
    const resource = config.resources.find(({ id, kind }) => id === resourceId && kind === 'canvas');
    if (!resource) return config;
    const updated = { ...resource };
    if ('paperOverride' in patch) {
      const legacy = resource.targetId === `board:${workspaceId}` ? root : undefined;
      const previous = resource.paperOverride ?? resolveBoardPaper(state, legacy);
      updated.paperOverride = patch.paperOverride ? { ...previous, ...patch.paperOverride } : undefined;
    }
    if ('artboard' in patch) updated.artboard = patch.artboard;
    return { ...config, resources: config.resources.map((item) => item === resource ? updated : item) };
  });
}

export function updateDocumentPaper(id: string, target: PaperTarget, patch?: Partial<PaperConfig>): Promise<void> {
  const state = store.getState();
  const doc = state.documents.find((item) => item.id === id);
  if (!doc) return Promise.resolve();
  const resolvePaper = target === 'board' ? resolveBoardPaper : resolveScratchpadPaper;
  const paper = patch && { ...resolvePaper(state, doc), ...patch };
  return updateDocument(id, target === 'board' ? { paper: undefined, paperOverride: paper } : { scratchpadPaperOverride: paper });
}

export function promoteDocumentPaper(id: string, target: PaperTarget): Promise<void> {
  const state = store.getState();
  const doc = state.documents.find((item) => item.id === id);
  if (!doc) return Promise.resolve();
  const resolvePaper = target === 'board' ? resolveBoardPaper : resolveScratchpadPaper;
  state.setBoardPaper(resolvePaper(state, doc));
  return updateDocumentPaper(id, target);
}

export interface CreateStudyWorkspaceOptions {
  description?: string;
  paperOverride?: PaperConfig;
  open?: boolean;
}

export async function createStudyWorkspace(
  title = '未命名工作区',
  folderId: string | null = null,
  options?: CreateStudyWorkspaceOptions,
): Promise<InkDocument> {
  const description = options?.description?.trim();
  const paperOverride = options?.paperOverride;
  const root = {
    ...newDocument('board', title.trim() || '未命名工作区'), folderId, pageCount: 0,
    ...(description && { description }),
    ...(paperOverride && { paperOverride }),
  };
  const workspace = resolveStudyWorkspace(root, []);
  if (paperOverride) {
    const primary = resolveDefaultWorkspaceCanvas(workspace.resources, root.id);
    workspace.resources = workspace.resources.map((resource) => resource === primary ? { ...resource, paperOverride } : resource);
  }
  const doc = { ...root, workspace, toolWheel: newWorkspaceWheel(root) };
  await enqueue(() => putDocument(doc));
  store.setState(({ documents }) => ({ documents: [...documents, doc] }));
  if (options?.open !== false) openTab(doc.id);
  return doc;
}

export function addBoard(folderId: string | null = null): Promise<InkDocument> {
  return createStudyWorkspace('未命名工作区', folderId);
}

export interface WorkspaceStructureSnapshot {
  mode?: StudyWorkspaceConfig['mode'];
  resources: WorkspaceResource[];
  groups: WorkspaceResourceGroup[];
  removedLegacyTargets?: CanvasTargetId[];
  rootSource?: Pick<InkDocument, 'kind' | 'sourceSha256' | 'pageCount' | 'virtualPages' | 'hiddenPages'>;
  detachedSourceSha256?: string;
  dock?: Pick<StudyWorkspaceConfig, 'dockRoot' | 'activeGroupId' | 'focusedDocId'>;
}

export interface WorkspaceChildTrashEdit {
  docId: string;
  before: number | null;
  after: number | null;
}

function workspaceStructureSnapshot(config: StudyWorkspaceConfig): WorkspaceStructureSnapshot {
  return { mode: config.mode, resources: structuredClone(config.resources), groups: structuredClone(config.groups ?? []),
    removedLegacyTargets: config.removedLegacyTargets };
}

export function updateWorkspaceConfig(workspaceId: string,
  update: Partial<StudyWorkspaceConfig> | ((config: ResolvedStudyWorkspaceConfig) => StudyWorkspaceConfig),
  { recordHistory = false, sessionLayout = false } = {}): Promise<void> {
  if (recordHistory && !canEditWorkspaceContent()) return Promise.resolve();
  const { documents } = store.getState();
  const doc = documents.find((entry) => entry.id === workspaceId && isTopLevelWorkspace(entry) && entry.trashedAt === null);
  if (!doc) return Promise.resolve();
  const current = resolveStudyWorkspace(doc, documents);
  const config = typeof update === 'function' ? update(current) : { ...current, ...update };
  if (config === current) return Promise.resolve();
  const workspace = resolveStudyWorkspace({ ...doc, workspace: config }, documents);
  if (JSON.stringify(workspace) === JSON.stringify(current)) return Promise.resolve();
  const layoutOnly = sessionLayout && current.mode === workspace.mode
    && sameValue(current.resources, workspace.resources) && sameValue(current.groups, workspace.groups);
  const saved = updateDocument(workspaceId, { workspace }, !layoutOnly && useCollabStore.getState().mode !== 'guest');
  if (recordHistory) {
    const before = workspaceStructureSnapshot(current);
    const after = workspaceStructureSnapshot(workspace);
    if (!sameValue(before, after)) store.getState().recordWorkspaceStructureEdit(workspaceId, before, after);
  }
  if (!layoutOnly) recordWorkspaceEditForAutoSnapshot(workspaceId);
  return saved;
}

type WorkspaceChildTrash = Pick<WorkspaceChildTrashEdit, 'docId'> & { trashedAt: number | null };

function mergeWorkspaceStructure(root: InkDocument, documents: readonly InkDocument[], snapshot: WorkspaceStructureSnapshot,
  childTrash?: WorkspaceChildTrash): ResolvedStudyWorkspaceConfig {
  const current = resolveStudyWorkspace(root, documents);
  const config = { ...current, ...snapshot.dock, mode: snapshot.mode ?? current.mode, resources: structuredClone(snapshot.resources),
    groups: structuredClone(snapshot.groups ?? []), removedLegacyTargets: snapshot.removedLegacyTargets };
  if (snapshot.rootSource) {
    config.legacyRootSourceDetached = snapshot.rootSource.kind === 'board';
    config.detachedSourceSha256 = snapshot.detachedSourceSha256;
  }
  const nextDocuments = childTrash ? documents.map((doc) => doc.id === childTrash.docId ? { ...doc, trashedAt: childTrash.trashedAt } : doc) : documents;
  const workspace = resolveStudyWorkspace({ ...root, ...snapshot.rootSource, workspace: config }, nextDocuments);
  let dockRoot = workspace.dockRoot;
  for (const group of listAllGroups(dockRoot)) {
    for (const tab of group.tabs) {
      if (!resourceForDockTab(tab, workspace)) dockRoot = closeDockTreeTab(dockRoot, group.id, tab.id);
    }
  }
  return dockRoot === workspace.dockRoot ? workspace : withDockLayout(workspace, dockRoot, workspace.activeGroupId, workspace.dockPreset);
}

export function applyWorkspaceStructureSnapshot(workspaceId: string, snapshot: WorkspaceStructureSnapshot,
  childTrash?: WorkspaceChildTrash): Promise<void> {
  if (!canEditWorkspaceContent()) return Promise.resolve();
  const { documents } = store.getState();
  const root = documents.find((doc) => doc.id === workspaceId && isTopLevelWorkspace(doc) && doc.trashedAt === null);
  if (!root) return Promise.resolve();

  const workspace = mergeWorkspaceStructure(root, documents, snapshot, childTrash);
  if (!childTrash) {
    const saved = updateDocument(workspaceId, { ...snapshot.rootSource, workspace }, useCollabStore.getState().mode !== 'guest');
    recordWorkspaceEditForAutoSnapshot(workspaceId);
    return saved;
  }

  const child = documents.find(({ id, parentWorkspaceId }) => id === childTrash.docId && parentWorkspaceId === workspaceId);
  if (!child) return Promise.resolve();
  const updatedAt = Math.max(Date.now(), root.updatedAt + 1, child.updatedAt + 1);
  const fields = { updatedAt, syncState: root.syncState === 'local-only' ? 'local-only' as const : 'unsynced' as const, syncError: undefined };
  store.setState((state) => ({ documents: state.documents.map((doc) => doc.id === workspaceId ? { ...doc, ...fields, workspace }
    : doc.id === child.id ? { ...doc, ...fields, trashedAt: childTrash.trashedAt } : doc) }));
  if (childTrash.trashedAt !== null) cancelBlobUploadsForDocuments(new Set([child.id]));
  const saved = enqueue(() => inkDb.transaction('rw', [inkDb.documents, inkDb.syncOps], async () => {
    const [current, currentChild] = await inkDb.documents.bulkGet([workspaceId, child.id]);
    if (!current || !currentChild || current.trashedAt !== null || currentChild.parentWorkspaceId !== workspaceId) return;
    const children = await inkDb.documents.where('parentWorkspaceId').equals(workspaceId).toArray();
    const workspace = mergeWorkspaceStructure(current, children, snapshot, childTrash);
    const persisted = { ...fields, updatedAt: Math.max(updatedAt, current.updatedAt + 1, currentChild.updatedAt + 1) };
    await putDocument({ ...currentChild, ...persisted, trashedAt: childTrash.trashedAt });
    await putDocument({ ...current, ...persisted, workspace });
  }));
  recordWorkspaceEditForAutoSnapshot(workspaceId);
  return saved;
}

function saveDockLayout(workspaceId: string,
  update: (config: ResolvedStudyWorkspaceConfig) => StudyWorkspaceConfig): Promise<void> {
  const room = useCollabStore.getState();
  if (room.mode === 'guest' && room.workspaceId === workspaceId) {
    const { documents } = store.getState();
    const workspace = documents.find(({ id }) => id === workspaceId);
    if (!workspace) return Promise.resolve();
    const ownerConfig = resolveStudyWorkspace(workspace, documents);
    const key = guestDockStorageKey(workspaceId, room.shareToken);
    const override = getGuestDockOverride(key);
    const current = override ? { ...ownerConfig, ...override } : ownerConfig;
    const next = update(current);
    if (next !== current) {
      setGuestDockOverride(key, {
        dockRoot: next.dockRoot ?? current.dockRoot,
        dockPreset: next.dockPreset,
        activeGroupId: next.activeGroupId ?? current.activeGroupId,
      });
    }
    return Promise.resolve();
  }
  const before = store.getState().documents.find(({ id }) => id === workspaceId)?.workspace;
  const saved = updateWorkspaceConfig(workspaceId, update, { sessionLayout: true });
  const state = store.getState();
  if (state.openTabIds.includes(workspaceId) && state.documents.find(({ id }) => id === workspaceId)?.workspace !== before) {
    publishLocalSession();
  }
  return saved;
}

export function convertQuickPdf(workspaceId: string): Promise<void> {
  return updateWorkspaceConfig(workspaceId, (config) => promoteQuickPdf(config, workspaceId));
}

export function setWorkspaceDockPreset(workspaceId: string, preset: DockLayoutPreset): Promise<void> {
  return saveDockLayout(workspaceId, (previous) => {
    const config = preset === 'single' ? previous : promoteQuickPdf(previous, workspaceId);
    const tabId = findGroup(config.dockRoot, config.activeGroupId)?.activeTabId;
    const root = applyLayoutPreset(config.dockRoot, preset);
    const group = tabId && findTabLocation(root, tabId)?.group;
    return withDockLayout(config, group && tabId ? activateTab(root, group.id, tabId) : root, group ? group.id : config.activeGroupId, preset);
  });
}

export function focusDockGroup(workspaceId: string, groupId: string): Promise<void> {
  return saveDockLayout(workspaceId, (config) => groupId === config.activeGroupId || !findGroup(config.dockRoot, groupId)
    ? config : withDockLayout(config, config.dockRoot, groupId, config.dockPreset));
}

export function activateDockTab(workspaceId: string, groupId: string, tabId: string): Promise<void> {
  return saveDockLayout(workspaceId, (config) => {
    if (!findGroup(config.dockRoot, groupId)?.tabs.some(({ id }) => id === tabId)) return config;
    return withDockLayout(config, activateTab(config.dockRoot, groupId, tabId), groupId, config.dockPreset);
  });
}

export function closeDockTab(workspaceId: string, groupId: string, tabId: string): Promise<void> {
  return saveDockLayout(workspaceId, (config) => {
    const root = closeDockTreeTab(config.dockRoot, groupId, tabId);
    if (root === config.dockRoot) return config;
    const preset = findGroup(root, groupId) ? config.dockPreset : undefined;
    return withDockLayout(config, root, config.activeGroupId, preset);
  });
}

export function restorePoppedOutTab(workspaceId: string, tab: DockTab,
  targetGroupId?: string | null, sourceGroupId?: string | null): Promise<void> {
  return saveDockLayout(workspaceId, (config) => {
    const { dockRoot, activeGroupId } = config;
    const groups = listAllGroups(dockRoot);
    const existing = findTabLocation(dockRoot, tab.id);
    const group = groups.find(({ id }) => id === targetGroupId) ?? existing?.group
      ?? groups.find(({ id }) => id === sourceGroupId) ?? groups.find(({ id }) => id === activeGroupId) ?? groups[0];
    const sameGroup = group.tabs.find((candidate) => sameDockTab(candidate, tab));
    const duplicateGroup = sameGroup ? group : existing?.group
      ?? groups.find(({ tabs }) => tabs.some((candidate) => sameDockTab(candidate, tab)));
    const duplicate = sameGroup ?? existing?.tab ?? duplicateGroup?.tabs.find((candidate) => sameDockTab(candidate, tab));
    let root = duplicate && duplicateGroup && duplicateGroup !== group
      ? splitGroupWithTab(dockRoot, group.id, 'center', duplicate, duplicateGroup.id)
      : openTabInGroup(dockRoot, group.id, duplicate ?? tab);
    if (duplicate?.kind === 'companion-notes') {
      root = updateTabInGroup(root, group.id, duplicate.id, () => ({ ...tab, id: duplicate.id }));
    }
    return withDockLayout(config, root, group.id, duplicateGroup && !findGroup(root, duplicateGroup.id) ? undefined : config.dockPreset);
  });
}

export function setDockPopoutFocus(handler?: (workspaceId: string, tab: DockTab) => boolean): void {
  focusPoppedOutTab = handler;
}

function matchingDockTab(tabs: readonly DockTab[], tab: DockTab): DockTab | undefined {
  return tabs.find((candidate) => candidate.kind === tab.kind && candidate.docId === tab.docId
    && candidate.canvasId === tab.canvasId && candidate.resourceId === tab.resourceId);
}

function findOpenDockGroup(config: ResolvedStudyWorkspaceConfig, tab: DockTab, preferredGroupId?: string) {
  const groups = listAllGroups(config.dockRoot);
  const matches = groups.filter(({ tabs }) => matchingDockTab(tabs, tab));
  return matches.find(({ id }) => id === preferredGroupId) ?? matches.find(({ id }) => id === config.activeGroupId) ?? matches[0];
}

function tabForWorkspaceResource(config: ResolvedStudyWorkspaceConfig, resourceId: string): DockTab | undefined {
  const resource = getDockResources(config).find(({ id }) => id === resourceId) ?? config.resources.find(({ id }) => id === resourceId);
  return resource ? dockTabForResource(resource, config) ?? undefined : undefined;
}

function openDockResourceConfig(config: ResolvedStudyWorkspaceConfig, groupId: string, resourceId: string,
  focusExisting = false): StudyWorkspaceConfig {
  const tab = tabForWorkspaceResource(config, resourceId);
  if (!tab) return config;
  const group = (focusExisting ? findOpenDockGroup(config, tab, groupId) : undefined) ?? findGroup(config.dockRoot, groupId);
  if (!group) return config;
  return withDockLayout(config, openTabInGroup(config.dockRoot, group.id, matchingDockTab(group.tabs, tab) ?? tab), group.id, config.dockPreset);
}

export function openDockResource(workspaceId: string, groupId: string, resourceId: string): Promise<void> {
  return saveDockLayout(workspaceId, (config) => {
    const tab = tabForWorkspaceResource(config, resourceId);
    return tab && !focusPoppedOutTab?.(workspaceId, tab) ? openDockResourceConfig(config, groupId, resourceId) : config;
  });
}

export function focusOrOpenDockResource(workspaceId: string, resourceId: string): Promise<void> {
  return saveDockLayout(workspaceId, (config) => {
    const tab = tabForWorkspaceResource(config, resourceId);
    return tab && !focusPoppedOutTab?.(workspaceId, tab) ? openDockResourceConfig(config, config.activeGroupId, resourceId, true) : config;
  });
}

function materializeVirtualVideo(config: ResolvedStudyWorkspaceConfig, target: VirtualVideoTarget) {
  const mount = config.groups?.find(({ id }) => id === target.groupId)?.externalMount;
  const { item } = target;
  if (!mount || mount.provider !== target.mount.provider || (mount.connectionId ?? '') !== (target.mount.connectionId ?? '')
    || !isWithinExternalDirectory(item.path, mount.remotePath) || !isVirtualDriveVideo(item)) return;
  const existing = config.resources.find((resource) => resource.kind === 'video' && resourceMatchesExternalItem(resource, mount, item));
  if (existing) return existing;
  if (useCollabStore.getState().mode === 'guest' || !canEditWorkspaceContent()) return;
  const remote = { path: normalizeExternalRemotePath(item.path), size: item.size, label: mount.label };
  const externalSource = mount.provider === 'baidu' ? { provider: 'baidu' as const, fsId: item.id, ...remote }
    : { provider: 'webdav' as const, connectionId: mount.connectionId, ...remote };
  return { id: randomUuid(), kind: 'video' as const, label: item.name, createdAt: Date.now(), groupId: target.groupId, externalSource };
}

export function openVirtualDriveVideo(workspaceId: string, target: VirtualVideoTarget): Promise<void> {
  return saveDockLayout(workspaceId, (current) => {
    const resource = materializeVirtualVideo(current, target);
    if (!resource) return current;
    const workspace = promoteQuickPdf(current, workspaceId);
    const config = { ...workspace, resources: addResourceToConfig(workspace, resource).resources };
    const tab = dockTabForResource(resource, config);
    return focusPoppedOutTab?.(workspaceId, tab) ? current : openDockResourceConfig(config, config.activeGroupId, resource.id, true);
  });
}

export function switchWorkspaceVideo(workspaceId: string, groupId: string, source: Pick<DockTab, 'id' | 'resourceId'>,
  target: WorkspaceVideoEntry, onSwitch: (tab: DockTab) => void,
): Promise<void> {
  let destination: DockTab | undefined;
  const saved = saveDockLayout(workspaceId, (current) => {
    const resource = 'resource' in target ? current.resources.find(({ id, kind }) => id === target.resource.id && kind === 'video')
      : materializeVirtualVideo(current, target.virtual);
    if (!resource) return current;
    const root = replaceActiveVideoTab(current.dockRoot, groupId, source, dockTabForResource(resource, current));
    if (root === current.dockRoot) return current;
    const group = findGroup(root, groupId);
    destination = group?.tabs.find(({ id }) => id === group.activeTabId);
    const config = addResourceToConfig(current, resource);
    return withDockLayout(config, root, current.activeGroupId, current.dockPreset);
  });
  if (destination) onSwitch(destination);
  return saved;
}

function dropIntoDock(config: ResolvedStudyWorkspaceConfig, groupId: string, zone: WorkspaceDropZone,
  tab: DockTab, sourceGroupId?: string, insertIndex?: number): StudyWorkspaceConfig {
  const target = findGroup(config.dockRoot, groupId);
  if (!target) return config;
  const existing = matchingDockTab(target.tabs, tab);
  let root = splitGroupWithTab(config.dockRoot, groupId, zone, zone === 'center' && !sourceGroupId && existing ? existing : tab, sourceGroupId);
  let activeGroupId = groupId;
  if (zone !== 'center' && root !== config.dockRoot) {
    const oldGroups = new Set(listAllGroups(config.dockRoot).map(({ id }) => id));
    activeGroupId = listAllGroups(root).find(({ id }) => !oldGroups.has(id))?.id ?? groupId;
  }
  if (zone === 'center' && insertIndex !== undefined) {
    const group = findGroup(root, groupId);
    const moved = group && (group.tabs.find(({ id }) => id === group.activeTabId) ?? matchingDockTab(group.tabs, tab));
    if (group && moved) {
      const fromIndex = group.tabs.indexOf(moved);
      const oldIndex = existing ? target.tabs.indexOf(existing) : -1;
      const toIndex = Math.min(group.tabs.length - 1, insertIndex - Number(oldIndex >= 0 && oldIndex < insertIndex));
      root = reorderTabInGroup(root, groupId, fromIndex, toIndex);
    }
  }
  const sameGroups = zone === 'center' && (!sourceGroupId || !!findGroup(root, sourceGroupId));
  return withDockLayout(config, root, activeGroupId, sameGroups || root === config.dockRoot ? config.dockPreset : undefined);
}

export function dropDockTab(workspaceId: string, groupId: string, zone: WorkspaceDropZone,
  tabId: string, sourceGroupId?: string, insertIndex?: number): Promise<void> {
  return saveDockLayout(workspaceId, (config) => {
    const source = sourceGroupId ? findGroup(config.dockRoot, sourceGroupId) : listAllGroups(config.dockRoot).find(({ tabs }) =>
      tabs.some(({ id }) => id === tabId));
    const tab = source?.tabs.find(({ id }) => id === tabId);
    return tab ? dropIntoDock(config, groupId, zone, tab, source?.id, insertIndex) : config;
  });
}

export function dropDockResource(workspaceId: string, groupId: string, zone: WorkspaceDropZone,
  resourceId: string, insertIndex?: number): Promise<void> {
  return saveDockLayout(workspaceId, (config) => {
    const tab = tabForWorkspaceResource(config, resourceId);
    return tab ? dropIntoDock(config, groupId, zone, tab, undefined, insertIndex) : config;
  });
}

export function splitDockGroup(workspaceId: string, groupId: string, direction: DockSplitNode['direction']): Promise<void> {
  return saveDockLayout(workspaceId, (config) => {
    const root = splitGroupDirection(config.dockRoot, groupId, direction);
    if (root === config.dockRoot) return config;
    const groups = new Set(listAllGroups(config.dockRoot).map(({ id }) => id));
    return withDockLayout(config, root, listAllGroups(root).find(({ id }) => !groups.has(id))?.id ?? groupId);
  });
}

export function resizeDockSplit(workspaceId: string, splitId: string, dividerIndex: number, nextSizes: readonly number[]): Promise<void> {
  return saveDockLayout(workspaceId, (config) => {
    const root = resizeSplit(config.dockRoot, splitId, dividerIndex, nextSizes);
    return root === config.dockRoot ? config : withDockLayout(config, root, config.activeGroupId, config.dockPreset);
  });
}

function updateDockCompanion(workspaceId: string, groupId: string, tabId: string,
  update: (tab: DockTab) => DockTab): Promise<void> {
  return saveDockLayout(workspaceId, (config) => {
    const root = updateTabInGroup(config.dockRoot, groupId, tabId, (tab) => tab.kind === 'companion-notes' ? update(tab) : tab);
    return root === config.dockRoot ? config : withDockLayout(config, root, groupId, config.dockPreset);
  });
}

export function setDockCompanionPin(workspaceId: string, groupId: string, tabId: string, pinnedPage: number | null): Promise<void> {
  const followMode = pinnedPage === null ? 'follow' : 'pinned';
  let changed = false;
  return updateDockCompanion(workspaceId, groupId, tabId, (tab) => {
    const pdf = store.getState().documents.find(({ id }) => id === tab.docId);
    const pageIndex = pdf && pinnedPage !== null ? listPdfPages(pdf.pageCount, pdf.virtualPages, pdf.hiddenPages).findIndex(({ id }) => id === pinnedPage) : -1;
    const pinnedPageNumber = pageIndex >= 0 ? pageIndex + 1 : undefined;
    if (tab.scope === 'page' && (tab.followMode ?? 'follow') === followMode
      && tab.pinnedPage === (pinnedPage ?? undefined) && tab.pinnedPageNumber === pinnedPageNumber) return tab;
    changed = true;
    return { ...tab, scope: 'page', followMode, pinnedPage: pinnedPage ?? undefined, pinnedPageNumber };
  }).then(() => {
    if (changed && useCollabStore.getState().mode !== 'guest' && canEditWorkspaceContent()) {
      multiWindowSync.publish({ type: 'companion-pin-sync', workspaceId, tabId, followMode, pinnedPage });
    }
  });
}

function tabForDockTarget(config: ResolvedStudyWorkspaceConfig, targetId: CanvasTargetId): DockTab | undefined {
  const owner = documentIdForTarget(targetId);
  if (targetId.startsWith('doc:')) {
    const resource = resourceForDocumentReference(owner, config.resources);
    return resource ? dockTabForResource(resource, config) ?? undefined : undefined;
  }
  const canvas = config.resources.find((resource) => resource.kind === 'canvas' && resolveCanvasTargetId(resource) === targetId);
  if (canvas) return dockTabForResource(canvas, config);
  if (targetId.startsWith('pdf-scratch-page:')) {
    if (!config.resources.some((resource) => (resource.kind === 'pdf' || resource.kind === 'docx') && (resource.docId ?? resource.id) === owner)) return;
    const resource = getDockResources(config).find(({ kind }) => kind === 'companion');
    const tab = resource && dockTabForResource(resource, config, owner);
    if (!tab) return;
    const pageId = Number(targetId.slice(targetId.lastIndexOf(':') + 1));
    if (Number.isSafeInteger(pageId) && pageId > 0) return { ...tab, scope: 'page', followMode: 'pinned', pinnedPage: pageId };
    return;
  }
  const resource = config.resources.find((entry) => (targetId.startsWith('pdf-page:') && entry.kind === 'pdf' && (entry.docId ?? entry.id) === owner)
    || (targetId.startsWith('docx-page:') && entry.kind === 'docx' && (entry.docId ?? entry.id) === owner));
  return resource ? dockTabForResource(resource, config) ?? undefined : undefined;
}

export async function openDockTarget(workspaceId: string, targetId: CanvasTargetId, preferredGroupId?: string,
  options?: { transient?: boolean; isCurrent?: () => boolean; resourceId?: string }): Promise<string | undefined> {
  if (targetId.startsWith('pdf-scratch-doc:')) {
    const { documents } = store.getState();
    const workspace = documents.find(({ id }) => id === workspaceId);
    if (workspace && !tabForDockTarget(resolveStudyWorkspace(workspace, documents), targetId)) {
      await enqueue(async () => {
        const loaded = (await loadWorkspaceDocuments(workspaceId)).find(({ id }) => id === workspaceId);
        if (options?.isCurrent && !options.isCurrent()) return;
        if (!loaded?.workspace) return;
        if (!tabForDockTarget(resolveStudyWorkspace(loaded, documents), targetId)) return;
        store.setState((state) => ({ documents: state.documents.map((doc) => doc.id === workspaceId
          ? { ...doc, workspace: loaded.workspace } : doc) }));
      });
    }
  }
  let openedGroupId: string | undefined;
  const open = (config: ResolvedStudyWorkspaceConfig): StudyWorkspaceConfig => {
    const tab = options?.resourceId ? tabForWorkspaceResource(config, options.resourceId) : tabForDockTarget(config, targetId);
    if (!tab) return config;
    const group = findOpenDockGroup(config, tab, preferredGroupId)
      ?? findGroup(config.dockRoot, preferredGroupId ?? config.activeGroupId)
      ?? findGroup(config.dockRoot, config.activeGroupId);
    if (!group) return config;
    openedGroupId = group.id;
    const existing = matchingDockTab(group.tabs, tab);
    let root = openTabInGroup(config.dockRoot, group.id, existing ?? tab);
    if (existing?.kind === 'companion-notes' && (existing.followMode !== tab.followMode || existing.pinnedPage !== tab.pinnedPage)) {
      root = updateTabInGroup(root, group.id, existing.id, () =>
        ({ ...existing, scope: 'page', followMode: tab.followMode, pinnedPage: tab.pinnedPage, pinnedPageNumber: undefined }));
    }
    return withDockLayout(config, root, group.id, config.dockPreset);
  };
  if (options?.transient) {
    if (options.isCurrent && !options.isCurrent()) return;
    if (useCollabStore.getState().mode === 'guest' && useCollabStore.getState().workspaceId === workspaceId) {
      await saveDockLayout(workspaceId, open);
      return openedGroupId;
    }
    const { documents } = store.getState();
    const workspace = documents.find(({ id }) => id === workspaceId);
    if (!workspace) return;
    const current = resolveStudyWorkspace(workspace, documents);
    const next = open(current);
    if (next.dockRoot !== current.dockRoot || next.activeGroupId !== current.activeGroupId) {
      store.setState({ documents: documents.map((doc) => doc === workspace ? { ...doc, workspace: next } : doc) });
    }
  } else {
    await saveDockLayout(workspaceId, open);
  }
  return openedGroupId;
}

export function openResourceInDropZone(workspaceId: string, resourceId: string, targetPaneId: string, zone: WorkspaceDropZone): Promise<void> {
  return dropDockResource(workspaceId, targetPaneId, zone, resourceId);
}

export function openWorkspaceResourceInNextPane(workspaceId: string, resourceId: string): Promise<void> {
  return saveDockLayout(workspaceId, (config) => {
    const groups = listAllGroups(config.dockRoot);
    if (groups.length === 1) {
      const tab = tabForWorkspaceResource(config, resourceId);
      return tab ? dropIntoDock(config, config.activeGroupId, 'right', tab) : config;
    }
    const index = groups.findIndex(({ id }) => id === config.activeGroupId);
    return openDockResourceConfig(config, groups[(index + 1) % groups.length].id, resourceId);
  });
}

interface WorkspaceSourceImport {
  kind: 'pdf' | 'docx' | 'image' | 'video';
  title: string;
  blob: Blob;
  sourceType?: 'pdf' | 'pptx' | 'docx';
  originalSourceSha256?: string;
  groupId?: string | null;
  externalOrigin?: ExternalFileOrigin;
}

interface WorkspaceSourceDigests {
  sourceSha256: string;
  originalSourceSha256: string;
}

export function getWorkspaceSourceDigests(root: InkDocument, documents: readonly InkDocument[]): Set<string> {
  const digests = new Set<string>();
  const docIds = new Set([root.id]);
  const trashedIds = new Set(documents.filter(({ trashedAt }) => trashedAt !== null).map(({ id }) => id));
  for (const resource of root.workspace?.resources ?? []) {
    if (resource.externalSource) continue;
    if (resource.blobId) digests.add(resource.blobId.toLowerCase());
    if (resource.kind !== 'pdf' && resource.kind !== 'docx') continue;
    const docId = resource.docId ?? resource.id;
    if (trashedIds.has(docId)) continue;
    docIds.add(docId);
    if (resource.originalSourceSha256) digests.add(resource.originalSourceSha256.toLowerCase());
  }
  for (const doc of documents) {
    if ((docIds.has(doc.id) || doc.parentWorkspaceId === root.id) && doc.trashedAt === null && doc.sourceSha256) {
      digests.add(doc.sourceSha256.toLowerCase());
    }
  }
  return digests;
}

function queueImportedThumbnails(doc: InkDocument, source: Blob) {
  const pdfSha256 = doc.sourceSha256;
  if (doc.kind !== 'pdf' || !pdfSha256 || doc.thumbnailPacks?.pdfSha256 === pdfSha256) return;
  void generateThumbnailPacks(source).then(async (packs) => {
    if (!packs.length) return;
    const thumbnailPacks = { pdfSha256, batches: packs.map(({ sha256 }) => sha256) };
    await enqueue(async () => {
      const saved = await inkDb.transaction('rw', [inkDb.documents, inkDb.blobs, inkDb.syncOps], async () => {
        const current = await inkDb.documents.get(doc.id);
        if (!current || current.sourceSha256 !== pdfSha256 || current.trashedAt !== null) return;
        await inkDb.blobs.bulkPut(packs);
        const next = { ...current, thumbnailPacks, updatedAt: Math.max(Date.now(), current.updatedAt + 1), syncState: current.syncState === 'local-only' ? 'local-only' as const : 'unsynced' as const };
        await putDocument(next);
        return next;
      });
      if (saved) store.setState(({ documents }) => ({ documents: documents.map((item) =>
        item.id === doc.id && item.sourceSha256 === pdfSha256
          ? { ...item, thumbnailPacks, updatedAt: Math.max(item.updatedAt, saved.updatedAt), syncState: saved.syncState }
          : item) }));
    });
  }).catch(() => undefined); // The visible-page renderer remains available if generation fails.
}

export function addResourceToWorkspace(workspaceId: string, input: WorkspaceResource | WorkspaceSourceImport): Promise<WorkspaceResource>;
export function addResourceToWorkspace(workspaceId: string, input: WorkspaceSourceImport,
  dedupe: WorkspaceSourceDigests): Promise<WorkspaceResource | undefined>;
export async function addResourceToWorkspace(workspaceId: string, input: WorkspaceResource | WorkspaceSourceImport,
  dedupe?: WorkspaceSourceDigests): Promise<WorkspaceResource | undefined> {
  const generation = accountSessionGeneration();
  const { documents } = store.getState();
  if (!documents.some((doc) => doc.id === workspaceId && isTopLevelWorkspace(doc) && doc.trashedAt === null)) {
    throw new Error('工作区不存在');
  }
  if (!('blob' in input)) {
    if (input.kind === 'pdf' || input.kind === 'docx') {
      const doc = documents.find(({ id }) => id === (input.docId ?? input.id));
      if (!doc || doc.trashedAt !== null || doc.kind !== input.kind || (doc.id !== workspaceId && doc.parentWorkspaceId !== workspaceId)) {
        throw new Error('资料不属于此工作区');
      }
    }
    await updateWorkspaceConfig(workspaceId, (config) => addResourceToConfig(promoteQuickPdf(config, workspaceId), input));
    return input;
  }

  const sourceSha256 = dedupe?.sourceSha256 ?? await hashImportContent(input.blob);
  if (inkDb === personalInkDb && (accountCacheBlocked() || generation !== accountSessionGeneration())) {
    throw new DOMException('账号会话已切换', 'AbortError');
  }
  const originalSourceSha256 = dedupe?.originalSourceSha256 ?? input.originalSourceSha256;
  const sourceBytes = input.blob.size;
  const sourceLocalOnly = sourceBytes > MAX_CLOUD_BLOB_BYTES || input.kind === 'video' && sourceBytes >= AUTO_CLOUD_MEDIA_MAX_BYTES;
  const cloudPolicy = { sourceBytes, sourceLocalOnly: sourceLocalOnly || undefined };
  let child: InkDocument | undefined;
  let resource: WorkspaceResource;
  if (input.kind === 'image' || input.kind === 'video') {
    resource = { id: randomUuid(), kind: input.kind, blobId: sourceSha256, mimeType: input.blob.type,
      label: input.title, createdAt: Date.now(), ...cloudPolicy, ...(input.externalOrigin && { externalOrigin: input.externalOrigin }) };
  } else {
    child = { ...newDocument(input.kind, input.title), parentWorkspaceId: workspaceId, sourceSha256,
      sourceLocalOnly: cloudPolicy.sourceLocalOnly, ...(input.externalOrigin && { externalOrigin: input.externalOrigin }) };
    resource = { id: child.id, kind: input.kind, docId: child.id, label: extractShortLabel(child.title) || child.title,
      sourceType: input.sourceType ?? input.kind, createdAt: child.createdAt, ...cloudPolicy,
      ...(input.externalOrigin && { externalOrigin: input.externalOrigin }),
      ...(originalSourceSha256 && originalSourceSha256 !== sourceSha256 ? { originalSourceSha256 } : {}) };
  }
  const added = await enqueue(async () => {
    const root = await inkDb.transaction('rw', [inkDb.documents, inkDb.blobs, inkDb.syncOps], async () => {
      const current = await inkDb.documents.get(workspaceId);
      if (!current || current.trashedAt !== null) throw new Error('工作区不存在');
      const currentDocuments = await inkDb.documents.toArray();
      if (dedupe) {
        const digests = getWorkspaceSourceDigests(current, currentDocuments);
        if (digests.has(sourceSha256) || digests.has(dedupe.originalSourceSha256)) return undefined;
      }
      const previous = resolveStudyWorkspace(current, currentDocuments);
      if (input.groupId != null && !previous.groups?.some(({ id }) => id === input.groupId)) {
        throw new Error('文件夹不存在');
      }
      const config = addResourceToConfig(promoteQuickPdf(previous, workspaceId), resource);
      const workspace = input.groupId ? moveWorkspaceResourceInConfig(config, resource.id, input.groupId) : config;
      const firstDocument = child && !previous.resources.some(isDocumentResource);
      const toolWheel = firstDocument && current.toolWheel ? restoreClipTool(current.toolWheel) : current.toolWheel;
      const next = { ...current, workspace, toolWheel, updatedAt: Math.max(Date.now(), current.updatedAt + 1), syncState: current.syncState === 'local-only' ? 'local-only' as const : 'unsynced' as const };
      if (child) child.syncState = current.syncState === 'local-only' ? 'local-only' : 'unsynced';
      if (!(await inkDb.blobs.where('sha256').equals(sourceSha256).count())) {
        await inkDb.blobs.put({ sha256: sourceSha256, blob: input.blob });
      }
      if (child) await putDocument(child);
      await putDocument(next);
      return next;
    });
    if (!root) return false;
    store.setState((state) => ({ documents: [...state.documents.map((doc) => doc.id === root.id
      ? { ...doc, workspace: root.workspace, toolWheel: root.toolWheel, updatedAt: root.updatedAt, syncState: root.syncState } : doc), ...(child ? [child] : [])] }));
    if (child && store.getState().activeTabId === workspaceId && root.toolWheel
      && root.workspace.resources.filter(isDocumentResource).length === 1) {
      loadTabWheel(workspaceId, false);
    }
    return true;
  });
  if (!added) return undefined;
  if (child) queueImportedThumbnails(child, input.blob);
  recordWorkspaceEditForAutoSnapshot(workspaceId);
  return store.getState().documents.find(({ id }) => id === workspaceId)?.workspace?.resources.find(({ id }) => id === resource.id) ?? resource;
}

export async function setWorkspaceResourceLocalSource(workspaceId: string, resourceId: string, localOnly: boolean): Promise<void> {
  if (!canEditWorkspaceContent()) return;
  const sourceLocalOnly = localOnly || undefined;
  const setPolicy = (resources: WorkspaceResource[]) => resources.map((resource) => resource.id === resourceId
    ? { ...resource, sourceLocalOnly } : resource);
  await enqueue(async () => {
    const updated = await inkDb.transaction('rw', [inkDb.documents, inkDb.blobs, inkDb.syncOps], async () => {
      const root = await inkDb.documents.get(workspaceId);
      if (!root?.workspace || root.trashedAt !== null) return;
      const resource = root.workspace.resources.find(({ id }) => id === resourceId);
      if (!resource || resource.externalSource || !!resource.sourceLocalOnly === localOnly) return;
      const child = resource.docId ? await inkDb.documents.get(resource.docId) : undefined;
      if (!localOnly) {
        const hash = resource.blobId ?? child?.sourceSha256;
        const bytes = resource.sourceBytes ?? (hash ? (await inkDb.blobs.get(hash))?.blob.size : undefined);
        if (bytes !== undefined && bytes > MAX_CLOUD_BLOB_BYTES) throw new Error('超过单文件 500 MB 云端上限，已仅保留在本机');
      }
      const fields = { updatedAt: Math.max(Date.now(), root.updatedAt + 1, (child?.updatedAt ?? 0) + 1),
        syncState: root.syncState === 'local-only' ? 'local-only' as const : 'unsynced' as const, syncError: undefined };
      const childFields = child && { ...fields, sourceLocalOnly };
      if (child && child.id !== root.id) await putDocument({ ...child, ...childFields });
      await putDocument({ ...root, ...fields, ...(child?.id === root.id ? childFields : undefined),
        workspace: { ...root.workspace, resources: setPolicy(root.workspace.resources) } });
      return { fields, childId: child?.id, childFields };
    });
    if (!updated) return;
    store.setState((state) => ({ documents: state.documents.map((doc) => doc.id === workspaceId && doc.workspace
      ? { ...doc, ...updated.fields, ...(updated.childId === workspaceId ? updated.childFields : undefined),
        workspace: { ...doc.workspace, resources: setPolicy(doc.workspace.resources) } }
      : doc.id === updated.childId ? { ...doc, ...updated.childFields } : doc) }));
    recordWorkspaceEditForAutoSnapshot(workspaceId);
  });
}

export async function keepWorkspaceBlobLocal({ workspaceId, documentId, resourceId, sha256 }: BlobUploadOwner & { sha256: string }): Promise<void> {
  const doc = documentId ? await inkDb.documents.get(documentId) : undefined;
  const rootId = workspaceId ?? doc?.parentWorkspaceId ?? documentId;
  const root = rootId ? await inkDb.documents.get(rootId) : undefined;
  const resource = root?.workspace?.resources.find((entry) => resourceId ? entry.id === resourceId
    : entry.blobId === sha256 || !!documentId && entry.docId === documentId);
  if (root && resource) await setWorkspaceResourceLocalSource(root.id, resource.id, true);
  else if (doc && documentBlobHashes(doc).includes(sha256)) {
    if (!store.getState().documents.some(({ id }) => id === doc.id)) await refreshLibrary();
    await updateDocument(doc.id, { sourceLocalOnly: true });
  }
}

export async function addNamedCanvasToWorkspace(workspaceId: string, label: string): Promise<WorkspaceResource> {
  const { documents } = store.getState();
  if (!documents.some((doc) => doc.id === workspaceId && isTopLevelWorkspace(doc) && doc.trashedAt === null)) {
    throw new Error('工作区不存在');
  }
  const resource = createNamedCanvasResource(workspaceId, label);
  await updateWorkspaceConfig(workspaceId, (config) => addResourceToConfig(config, resource), { recordHistory: true });
  return resource;
}

export function renameWorkspaceResource(workspaceId: string, resourceId: string, label: string): Promise<void> {
  return updateWorkspaceConfig(workspaceId, (config) => renameResourceInConfig(config, resourceId, label), { recordHistory: true });
}

export function reorderWorkspaceResources(workspaceId: string, orderedResourceIds: readonly string[]): Promise<void> {
  return updateWorkspaceConfig(workspaceId, (config) => reorderResourcesInConfig(config, orderedResourceIds), { recordHistory: true });
}

export async function createWorkspaceGroup(workspaceId: string, name: string,
  parentOrOptions: string | null | { parentId?: string | null; reuseExisting?: boolean } = null): Promise<WorkspaceResourceGroup | undefined> {
  const trimmed = name.trim();
  if (!trimmed) return undefined;
  const { parentId = null, reuseExisting = false } = typeof parentOrOptions === 'string' || parentOrOptions === null
    ? { parentId: parentOrOptions } : parentOrOptions;
  let result: WorkspaceResourceGroup | undefined;
  await updateWorkspaceConfig(workspaceId, (config) => {
    if (parentId !== null && !config.groups?.some(({ id }) => id === parentId)) return config;
    if (reuseExisting) {
      result = config.groups?.find((group) => (group.parentId ?? null) === parentId && group.name.trim() === trimmed);
      if (result) return config;
    }
    const order = Math.max(-1, ...(config.groups ?? []).map((group) => group.order)) + 1;
    result = { id: randomUuid(), name: trimmed, order, ...(parentId === null ? {} : { parentId }) };
    return addWorkspaceGroupToConfig(config, result);
  }, { recordHistory: true });
  return result;
}

function normalizedExternalPath(path: string): string {
  const normalized = `/${path.split('/').filter(Boolean).join('/')}`;
  return normalized === '/' ? normalized : normalized.replace(/\/$/, '');
}

export async function mountExternalWorkspaceFolder(workspaceId: string, mount: ExternalFolderMount,
  name: string, parentId: string | null = null): Promise<WorkspaceResourceGroup | undefined> {
  const trimmed = name.trim();
  if (!trimmed) return undefined;
  let result: WorkspaceResourceGroup | undefined;
  await updateWorkspaceConfig(workspaceId, (config) => {
    const existing = config.groups?.find((group) => group.externalMount?.provider === mount.provider
      && (group.externalMount.connectionId ?? '') === (mount.connectionId ?? '')
      && normalizedExternalPath(group.externalMount.remotePath) === normalizedExternalPath(mount.remotePath));
    if (existing) {
      result = existing;
      return config;
    }
    if (parentId !== null && !config.groups?.some(({ id }) => id === parentId)) return config;
    const group: WorkspaceResourceGroup = {
      id: randomUuid(), name: trimmed, collapsed: true, order: Math.max(-1, ...(config.groups ?? []).map(({ order }) => order)) + 1,
      ...(parentId === null ? {} : { parentId }), externalMount: { ...mount, remotePath: normalizedExternalPath(mount.remotePath),
        label: mount.label ?? trimmed, mountedAt: mount.mountedAt ?? Date.now() },
    };
    result = group;
    return addWorkspaceGroupToConfig(config, group);
  }, { recordHistory: true });
  return result;
}

export function unmountExternalWorkspaceFolder(workspaceId: string, groupId: string): Promise<void> {
  return updateWorkspaceConfig(workspaceId, (config) => {
    let changed = false;
    const groups = (config.groups ?? []).map((group) => {
      if (group.id !== groupId || !group.externalMount) return group;
      changed = true;
      const { externalMount: _externalMount, ...ordinaryGroup } = group;
      return ordinaryGroup;
    });
    return changed ? { ...config, groups } : config;
  }, { recordHistory: true });
}

export function renameWorkspaceGroup(workspaceId: string, groupId: string, name: string): Promise<void> {
  return updateWorkspaceConfig(workspaceId, (config) => renameWorkspaceGroupInConfig(config, groupId, name), { recordHistory: true });
}

export function toggleWorkspaceGroupCollapsed(workspaceId: string, groupId: string): Promise<void> {
  return updateWorkspaceConfig(workspaceId, (config) => toggleWorkspaceGroupInConfig(config, groupId));
}

export function deleteWorkspaceGroup(workspaceId: string, groupId: string): Promise<void> {
  return updateWorkspaceConfig(workspaceId, (config) => deleteWorkspaceGroupFromConfig(config, groupId), { recordHistory: true });
}

export function moveWorkspaceGroupToParent(workspaceId: string, groupId: string, parentId: string | null): Promise<void> {
  return updateWorkspaceConfig(workspaceId, (config) => moveWorkspaceGroupInConfig(config, groupId, parentId), { recordHistory: true });
}

export function moveWorkspaceResourceToGroup(workspaceId: string, resourceId: string, groupId: string | null,
  beforeResourceId?: string): Promise<void> {
  return updateWorkspaceConfig(workspaceId, (config) => moveWorkspaceResourceInConfig(config, resourceId, groupId, beforeResourceId), { recordHistory: true });
}

export async function removeWorkspaceResource(workspaceId: string, resourceId: string): Promise<void> {
  if (!canEditWorkspaceContent()) return;
  const { documents } = store.getState();
  const root = documents.find(({ id }) => id === workspaceId);
  if (!root || root.trashedAt !== null || !isTopLevelWorkspace(root)) return;
  const config = resolveStudyWorkspace(root, documents);
  const workspace = removeResourceFromConfig(config, resourceId);
  if (workspace === config) return;
  if (workspace.mode === 'quick-pdf') workspace.mode = 'workspace';
  const resource = config.resources.find(({ id }) => id === resourceId);
  const resourceDocId = resource?.kind === 'pdf' || resource?.kind === 'docx' ? resource.docId ?? resource.id : resource?.docId;
  const child = documents.find((entry) => entry.parentWorkspaceId === workspaceId &&
    (entry.id === resourceDocId || resolveCanvasTargetId(resource) === `board:${entry.id}`));
  const childTrash = child && { docId: child.id, before: child.trashedAt, after: Date.now() };
  const before = workspaceStructureSnapshot(config);
  const after = workspaceStructureSnapshot(workspace);
  before.dock = { dockRoot: config.dockRoot, activeGroupId: config.activeGroupId, focusedDocId: config.focusedDocId };
  after.dock = { dockRoot: workspace.dockRoot, activeGroupId: workspace.activeGroupId, focusedDocId: workspace.focusedDocId };
  if (resourceDocId === root.id && root.kind !== 'board') {
    const { kind, sourceSha256, pageCount, virtualPages, hiddenPages } = root;
    before.rootSource = { kind, sourceSha256, pageCount, virtualPages, hiddenPages };
    after.rootSource = { kind: 'board', sourceSha256: null, pageCount: 0, virtualPages: undefined, hiddenPages: undefined };
    after.detachedSourceSha256 = sourceSha256 ?? undefined;
  }
  const saved = applyWorkspaceStructureSnapshot(workspaceId, after, childTrash && { docId: childTrash.docId, trashedAt: childTrash.after });
  store.getState().recordWorkspaceStructureEdit(workspaceId, before, after, childTrash);
  await saved;
}

export async function hashSource(bytes: ArrayBuffer): Promise<string> {
  return sha256Bytes(bytes);
}

export async function addSource(kind: 'pdf' | 'docx', title: string, source: Blob, legacyId?: string,
  sourceType: 'pdf' | 'docx' | 'pptx' = kind, originalSourceSha256?: string,
  options: { mode?: StudyWorkspaceConfig['mode']; folderId?: string } = {}): Promise<InkDocument> {
  const generation = accountSessionGeneration();
  await flushLibrary();
  const hash = await hashImportContent(source);
  if (inkDb === personalInkDb && (accountCacheBlocked() || generation !== accountSessionGeneration())) {
    throw new DOMException('账号会话已切换', 'AbortError');
  }
  const created = await enqueue(() => inkDb.transaction('rw', [inkDb.documents, inkDb.blobs, inkDb.syncOps], async () => {
    if (!(await inkDb.blobs.get(hash))) await inkDb.blobs.put({ sha256: hash, blob: source });
    // The sample document has a stable public ID referenced by bundled clips.
    if (legacyId) {
      const existing = await inkDb.documents.get(legacyId);
      if (existing && inkDb === personalInkDb && !isAccountRecordVisible(existing, store.getState().workspaceSettings)) {
        throw new Error('工作区不存在');
      }
      const root = existing ?? { ...newDocument(kind, title, legacyId), sourceSha256: hash };
      const doc = { ...root, trashedAt: null, workspace: root.workspace ?? resolveStudyWorkspace(root, []) };
      if (!existing || existing.trashedAt !== null) await putDocument(doc);
      return [doc];
    }
    const root = { ...newDocument('board', title), folderId: options.folderId ?? null, pageCount: 0 };
    const child = { ...newDocument(kind, title), parentWorkspaceId: root.id, sourceSha256: hash };
    const config = resolveStudyWorkspace(root, [child]);
    const resource = config.resources.find((entry) => entry.docId === child.id)!;
    resource.sourceType = sourceType;
    if (originalSourceSha256 && originalSourceSha256 !== hash) resource.originalSourceSha256 = originalSourceSha256;
    const workspace = options.mode === 'quick-pdf' && sourceType === 'pdf' && kind === 'pdf'
      ? quickPdfWorkspace(resource, config)
      : { ...openDockResourceConfig(config, config.activeGroupId, resource.id), mode: 'workspace' as const };
    const doc = { ...root, workspace, toolWheel: newWorkspaceWheel({ ...root, workspace }) };
    await putDocument(doc);
    await putDocument(child);
    return [doc, child];
  }));
  const [root] = created;
  store.setState(({ documents }) => ({ documents: [...documents.filter((entry) => entry.id !== root.id), ...created] }));
  const imported = created.at(-1);
  if (imported?.sourceSha256 === hash) queueImportedThumbnails(imported, source);
  openTab(root.id);
  return root;
}

async function assertDocumentReadable(id?: string) {
  const db = inkDb;
  if (db !== personalInkDb) return;
  if (accountCacheBlocked()) throw new Error('工作区不存在');
  const document = id ? await db.documents.get(id) : undefined;
  const parent = document?.parentWorkspaceId ? await db.documents.get(document.parentWorkspaceId) : undefined;
  const session = store.getState().workspaceSettings;
  if (db !== inkDb || accountCacheBlocked() || [document, parent].some((row) => row && !isAccountRecordVisible(row, session))) {
    throw new Error('工作区不存在');
  }
}

export async function documentContent(id: string): Promise<InkSelection> {
  await store.getState().flushPersistence();
  await assertDocumentReadable(id);
  const { workspaceSettings, documents } = store.getState();
  const { syncEnabled, serverUrl, authToken, accountId } = workspaceSettings;
  if (syncEnabled && serverUrl.trim()) {
    const doc = documents.find((entry) => entry.id === id) ?? await inkDb.documents.get(id);
    const { ensureWorkspaceSynced } = await import('../sync/workspaceSync');
    await ensureWorkspaceSynced({ serverUrl, authToken, accountId }, doc?.parentWorkspaceId ?? id);
  }
  const { strokes, notes, clips, images, docRefs, pageFrames } = await readDocumentContent(id);
  return { strokes, notes, clips, images, docRefs, pageFrames };
}
export async function documentSourceForExport(doc: InkDocument, onPdfDownload?: (active: boolean) => void) {
  await assertDocumentReadable(doc.id);
  const hash = doc.sourceSha256;
  if (!hash) return;
  const db = inkDb;
  const local = await db.blobs.get(hash);
  const pdf = doc.kind === 'pdf';
  if (local) {
    if (pdf && /^[a-f0-9]{64}$/.test(hash)) {
      if (await sha256Bytes(await local.blob.arrayBuffer()) !== hash) {
        throw new Error('PDF 文件校验失败，请重新下载');
      }
    }
    return local.blob;
  }
  const { syncEnabled, serverUrl, authToken, accountId } = store.getState().workspaceSettings;
  if (syncEnabled && serverUrl.trim()) {
    const { downloadDocumentBlob } = await import('../sync/workspaceSync');
    if (pdf) onPdfDownload?.(true);
    try {
      return await downloadDocumentBlob({ serverUrl, authToken, accountId }, hash, undefined,
        { documentId: doc.id, name: doc.title, pdf });
    } finally {
      if (pdf) onPdfDownload?.(false);
    }
  }
  if (pdf) {
    const { assemblePdf, cachedPdfLength } = await import('../sync/pdfChunkCache');
    const length = await cachedPdfLength(db, hash);
    if (!length) return;
    const blob = await assemblePdf(db, hash, length, async () => { throw new Error('请联网下载完整的 PDF'); });
    await assertDocumentReadable(doc.id);
    await withIdbQuotaRetry(() => db.blobs.put({ sha256: hash, blob }));
    return blob;
  }
}

/** Read persisted state in one transaction, even if the workspace was never opened locally. */
export async function workspaceTransfer(workspaceId: string, onPdfDownload?: (active: boolean) => void):
  Promise<WorkspaceTransfer & { sources: Map<string, Blob> }> {
  await store.getState().flushPersistence();
  await flushLibrary();
  await assertDocumentReadable(workspaceId);
  const { syncEnabled, serverUrl, authToken, accountId } = store.getState().workspaceSettings;
  const sync = syncEnabled && serverUrl.trim() ? { serverUrl, authToken, accountId } : null;
  if (sync) {
    const { ensureWorkspaceSynced } = await import('../sync/workspaceSync');
    await ensureWorkspaceSynced(sync, workspaceId);
  }
  const tables = [inkDb.documents, inkDb.strokes, inkDb.notes, inkDb.clips, inkDb.images, inkDb.docRefs, inkDb.pageFrames, inkDb.spatialLinks];
  const transfer = await inkDb.transaction('r', tables, async () => {
    const documents = await readWorkspaceDocuments(workspaceId, inkDb);
    const root = documents.find(({ id }) => id === workspaceId);
    if (!root) throw new Error('工作区不存在');
    const config = resolveStudyWorkspace(root, documents);
    const document = { ...root, workspace: config };
    const childDocs = documents.filter((doc) => doc.parentWorkspaceId === workspaceId && doc.trashedAt === null);
    const { strokes, images, notes, clips, docRefs, pageFrames, spatialLinks } = await readWorkspaceContent(workspaceId, inkDb, [document, ...childDocs]);
    const visible = workspaceTargetFilter(config);
    const content = {
      strokes: strokes.filter(visible), images: images.filter(visible), notes: notes.filter(visible),
      clips: clips.filter(visible), docRefs: docRefs.filter(visible), pageFrames: pageFrames.filter(visible),
    };
    return { document, childDocs, content, spatialLinks: spatialLinks.filter(({ from, to }) => visible(from) && visible(to)) };
  });
  const sources = new Map<string, Blob>();
  for (const doc of [transfer.document, ...transfer.childDocs]) {
    const hash = doc.sourceSha256;
    if (!hash || sources.has(hash)) continue;
    const blob = await documentSourceForExport(doc, onPdfDownload);
    if (!blob) throw new Error(`《${doc.title}》缺少原始文档文件`);
    sources.set(hash, blob);
  }
  for (const { kind, blobId, label, externalSource } of transfer.document.workspace?.resources ?? []) {
    if (externalSource || (kind !== 'video' && kind !== 'image') || !blobId || sources.has(blobId)) continue;
    let blob = (await inkDb.blobs.get(blobId))?.blob;
    if (!blob && sync) {
      const { downloadDocumentBlob } = await import('../sync/workspaceSync');
      blob = await downloadDocumentBlob(sync, blobId, undefined, { documentId: workspaceId, name: label });
    }
    if (!blob) throw new Error(`《${label}》缺少原始文件`);
    sources.set(blobId, blob);
  }
  return { ...transfer, sources };
}

export async function duplicateWorkspace(source: InkDocument, options: CopyOptions = {}): Promise<InkDocument> {
  const workspace = await workspaceTransfer(source.id);
  return saveWorkspaceCopy(workspace, options, workspace.sources);
}

export type BackupSyncIntent = 'cloud' | 'local';
type WorkspaceCopyOptions = CopyOptions & { syncIntent?: BackupSyncIntent };

export async function restoreWorkspacePackage(backup: InkOSBackup, { syncIntent }: { syncIntent?: BackupSyncIntent } = {}): Promise<InkDocument> {
  const account = inkDb === personalInkDb && authenticatedAccountId(store.getState().workspaceSettings);
  const options = { syncIntent: syncIntent ?? (account ? 'cloud' : undefined) } satisfies WorkspaceCopyOptions;
  if (!backup.childDocs) {
    const { document, layers, paper, frames, clusters, content, sourceBytes } = backup;
    return copyDocument({ ...document, layers: document.layers ?? layers, frames, clusters,
      paper: document.paper ?? (document.paperOverride ? undefined : paper) }, content, {
      ...options,
      sourceBlob: sourceBytes ? new Blob([Uint8Array.from(sourceBytes)]) : undefined,
    });
  }
  const sources = new Map<string, Blob>();
  for (const [hash, bytes] of backup.sources ?? []) sources.set(hash, new Blob([bytes]));
  return saveWorkspaceCopy({ document: backup.document, content: backup.content, childDocs: backup.childDocs,
    spatialLinks: backup.spatialLinks ?? [] }, options, sources);
}

/** Compatibility path for 1.0 archives, which contain only the root document. */
export async function copyDocument(source: InkDocument, content: InkSelection, options: WorkspaceCopyOptions & { sourceBlob?: Blob } = {}) {
  const assertCurrent = workspaceCopyGuard();
  const doc = { ...source };
  if (doc.workspace) {
    let workspace = doc.workspace;
    for (const resource of workspace.resources) {
      const owner = resource.docId ?? (resource.targetId && documentIdForTarget(resource.targetId));
      if (owner && owner !== source.id) workspace = removeResourceFromConfig(workspace, resource.id);
    }
    doc.workspace = workspace;
  }
  const sources = new Map<string, Blob>();
  if (options.sourceBlob) {
    doc.sourceSha256 = await hashImportContent(options.sourceBlob);
    sources.set(doc.sourceSha256, options.sourceBlob);
  }
  return saveWorkspaceCopy({ document: doc, childDocs: [], content, spatialLinks: [] }, options, sources, assertCurrent);
}

function workspaceCopyGuard() {
  const db = inkDb;
  const generation = accountSessionGeneration();
  const account = authenticatedAccountId(store.getState().workspaceSettings);
  return () => {
    if (db !== inkDb || (db === personalInkDb && (accountCacheBlocked() || generation !== accountSessionGeneration() ||
        account !== authenticatedAccountId(store.getState().workspaceSettings)))) {
      throw new DOMException('账号会话已切换', 'AbortError');
    }
  };
}

async function saveWorkspaceCopy(
  source: WorkspaceTransfer, options: WorkspaceCopyOptions, sources: ReadonlyMap<string, Blob>, assertCurrent = workspaceCopyGuard(),
) {
  assertCurrent();
  const { document, childDocs, content, spatialLinks } = remapWorkspace(source, options);
  const settings = store.getState().workspaceSettings;
  const account = inkDb === personalInkDb ? authenticatedAccountId(settings) : undefined;
  const local = options.syncIntent === 'local' ||
    (settings.defaultSyncMode === 'local' && !(options.syncIntent === 'cloud' && account));
  const ownerAccountId = local ? undefined : account;
  const documents = [document, ...childDocs].map((doc) => ({
    ...doc, syncState: local ? 'local-only' as const : doc.syncState, ownerAccountId,
  }));
  const [copy] = documents;
  const tables = [inkDb.documents, inkDb.blobs, inkDb.strokes, inkDb.notes, inkDb.clips, inkDb.images, inkDb.docRefs,
    inkDb.pageFrames, inkDb.spatialLinks, inkDb.syncOps];
  await enqueue(() => inkDb.transaction('rw', tables, async () => {
    assertCurrent();
    const hashes = new Set(documents.map((doc) => doc.sourceSha256).filter((hash): hash is string => !!hash));
    for (const { blobId, externalSource } of document.workspace?.resources ?? []) {
      if (blobId && !externalSource) hashes.add(blobId);
    }
    for (const hash of hashes) {
      if (await inkDb.blobs.get(hash)) continue;
      const blob = sources.get(hash);
      if (!blob) throw new Error('备份缺少源文件');
      await inkDb.blobs.put({ sha256: hash, blob });
    }
    await inkDb.documents.bulkAdd(documents);
    announceWorkspaceChange(document.id, Dexie.currentTransaction);
    const operations = documents.map((doc) => createSyncOperation('documents', doc.id, doc.id, doc, doc.updatedAt));
    for (const key of ['strokes', 'notes', 'images', 'clips', 'docRefs', 'pageFrames'] as const) {
      for (const item of content[key] ?? []) operations.push(createSyncOperation(key, documentIdForTarget(item.targetId), item.id, item));
    }
    for (const link of spatialLinks) operations.push(createSyncOperation('spatialLinks', document.id, link.id, link));
    await Promise.all([
      inkDb.strokes.bulkAdd(content.strokes), inkDb.notes.bulkAdd(content.notes), inkDb.images.bulkAdd(content.images),
      inkDb.clips.bulkAdd(content.clips), inkDb.docRefs.bulkAdd(content.docRefs ?? []), inkDb.spatialLinks.bulkAdd(spatialLinks),
      inkDb.pageFrames.bulkAdd(content.pageFrames), putCoalescedSyncOps(operations.map((operation) => ({ ...operation, ownerAccountId }))),
    ]);
    assertCurrent();
  }));
  assertCurrent();
  store.setState((state) => ({ documents: [...state.documents, ...documents] }));
  await store.getState().refreshContent();
  return copy;
}

export function cancelTrashWorkspaceTransfers(ids: string[]): void {
  const { documents } = store.getState();
  cancelBlobUploadsForDocuments(new Set(ids.flatMap((id) => collectWorkspaceDocIds(id, documents))));
}

export async function deleteForever(ids: string[], remotePurged = false): Promise<void> {
  cancelTrashWorkspaceTransfers(ids);
  await store.getState().flushPersistence();
  await flushLibrary();
  const documentsBeforeDelete = store.getState().documents;
  const tables = [inkDb.documents, inkDb.blobs, inkDb.blob_chunks, inkDb.strokes, inkDb.notes, inkDb.clips, inkDb.images, inkDb.docRefs, inkDb.pageFrames, inkDb.syncOps,
    inkDb.ftsEntries, inkDb.kv, inkDb.spatialLinks, inkDb.workspaceSnapshots];
  const deletedWorkspaces: string[] = [];
  await enqueue(() => inkDb.transaction('rw', tables, async () => {
    const docs = await inkDb.documents.toArray();
    const requested = new Set(ids);
    const visible = inkDb === personalInkDb ? filterAccountDocuments(docs, store.getState().workspaceSettings) : docs;
    const selected = visible.filter((doc) => requested.has(doc.id) && doc.trashedAt !== null);
    const docIds = new Set(selected.flatMap((doc) => isTopLevelWorkspace(doc) ? collectWorkspaceDocIds(doc.id, visible) : [doc.id]));
    cancelBlobUploadsForDocuments(docIds);
    const localOnlyIds = new Set(selected.filter((doc) => doc.syncState === 'local-only')
      .flatMap((doc) => isTopLevelWorkspace(doc) ? collectWorkspaceDocIds(doc.id, docs) : [doc.id]));
    const owners = new Map(visible.map(({ id, ownerAccountId }) => [id, ownerAccountId]));
    const enqueueDeletes = (documentId: string, operations: ReturnType<typeof createSyncOperation>[]) =>
      remotePurged || localOnlyIds.has(documentId) ? Promise.resolve() : putCoalescedSyncOps(operations.map((operation) => ({
        ...operation, ownerAccountId: owners.get(documentId),
      })));
    if (docIds.size) await inkDb.syncOps.where('documentId').anyOf([...docIds]).delete();
    for (const root of selected.filter(isTopLevelWorkspace)) {
      const [links, snapshots] = await Promise.all([
        inkDb.spatialLinks.where('workspaceId').equals(root.id).toArray(),
        inkDb.workspaceSnapshots.where('workspaceId').equals(root.id).primaryKeys(),
      ]);
      await inkDb.spatialLinks.bulkDelete(links.map(({ id }) => id));
      await removeWorkspaceSnapshotIds(snapshots as string[]);
      deletedWorkspaces.push(root.id);
      await enqueueDeletes(root.id, links.map(({ id }) => createSyncOperation('spatialLinks', root.id, id)));
    }
    for (const doc of docs.filter(({ id }) => docIds.has(id))) {
      const scope = workspaceContentScope(doc.id, []);
      const [strokes, notes, clips, images, docRefs, pageFrames] = await Promise.all([
        readTargetStrokes(inkDb, scope), readTargetRows(inkDb.notes, scope),
        readTargetRows(inkDb.clips, scope), readTargetRows(inkDb.images, scope), readTargetRows(inkDb.docRefs, scope),
        readTargetRows(inkDb.pageFrames, scope),
      ]);
      const content = { strokes, notes, clips, images, docRefs, pageFrames };
      for (const collection of ['strokes', 'notes', 'clips', 'images', 'docRefs', 'pageFrames'] as const) {
        const entities = content[collection];
        await inkDb[collection].bulkDelete(entities.map(({ id }) => id));
        await enqueueDeletes(doc.id, entities.map(({ id }) => createSyncOperation(collection, doc.id, id)));
      }
      const docRefLinks = (await inkDb.spatialLinks.bulkGet(docRefs.map(({ id }) => docRefLinkId(id))))
        .filter((link) => link !== undefined);
      await inkDb.spatialLinks.bulkDelete(docRefLinks.map(({ id }) => id));
      await enqueueDeletes(doc.id, docRefLinks.map((link) => createSyncOperation('spatialLinks', link.workspaceId, link.id)));
      await inkDb.documents.delete(doc.id);
      await inkDb.ftsEntries.where('docId').equals(doc.id).delete();
      await inkDb.kv.delete(`pdf-fts:${doc.id}`);
      await enqueueDeletes(doc.id, [createSyncOperation('documents', doc.id, doc.id)]);
      const hashes = allDocumentBlobHashes(doc);
      await inkDb.kv.delete('pdf-chunk-cache-bytes');
      for (const hash of hashes) {
        if (hash && !docs.some((other) => !docIds.has(other.id) && allDocumentBlobHashes(other).includes(hash))) {
          await inkDb.blobs.delete(hash);
          await inkDb.blob_chunks.where('[sha256+chunkIndex]').between([hash, 0], [hash, Infinity]).delete();
        }
      }
    }
  }));
  await Promise.all(deletedWorkspaces.map((workspaceId) => store.getState().evictWorkspaceFromMemory(workspaceId, {
    deleted: true, documents: documentsBeforeDelete,
  })));
  for (const workspaceId of deletedWorkspaces) scheduleWorkspaceDiskSnapshotSync(workspaceId);
  await Promise.all([refreshLibrary(), store.getState().refreshContent()]);
  const state = store.getState();
  const exists = (id: string) => state.documents.some((doc) => doc.id === id);
  store.setState({ workspaceSnapshots: state.workspaceSnapshots.filter(({ workspaceId }) => exists(workspaceId)),
    timeMachinePreview: state.timeMachinePreview && exists(state.timeMachinePreview.workspaceId) ? state.timeMachinePreview : null });
}

export function saveFolder(name: string, parentId: string | null, id?: string): Promise<void> {
  return enqueue(() => inkDb.transaction('rw', [inkDb.folders, inkDb.syncOps], async () => {
    const previous = id ? await inkDb.folders.get(id) : undefined;
    const settings = store.getState().workspaceSettings;
    const parent = parentId ? await inkDb.folders.get(parentId) : undefined;
    if (inkDb === personalInkDb && [previous, parent].some((row) => row && !isAccountRecordVisible(row, settings))) {
      throw new Error('文件夹不存在');
    }
    const now = Date.now();
    const accountOwner = inkDb === personalInkDb ? authenticatedAccountId(settings) : undefined;
    const ownerAccountId = previous?.ownerAccountId ||
      (parent?.ownerAccountId || settings.defaultSyncMode !== 'local' ? accountOwner || parent?.ownerAccountId : undefined);
    const folder: CachedFolder = { id: previous?.id ?? crypto.randomUUID(), name, parentId,
      createdAt: previous?.createdAt ?? now, updatedAt: now, ...(ownerAccountId && { ownerAccountId }) };
    await inkDb.folders.put(folder);
    await putCoalescedSyncOps([createSyncOperation('folders', folder.id, folder.id, folder, now)]);
  })).then(refreshLibrary);
}

export function deleteFolder(id: string): Promise<void> {
  return enqueue(() => inkDb.transaction('rw', [inkDb.folders, inkDb.documents, inkDb.syncOps], async () => {
    const folder = await inkDb.folders.get(id);
    if (!folder || (inkDb === personalInkDb && !isAccountRecordVisible(folder, store.getState().workspaceSettings))) return;
    const now = Date.now();
    for (const child of await inkDb.folders.where('parentId').equals(id).toArray()) {
      if (inkDb === personalInkDb && !isAccountRecordVisible(child, store.getState().workspaceSettings)) continue;
      const moved = { ...child, parentId: folder.parentId, updatedAt: now };
      await inkDb.folders.put(moved);
      await putCoalescedSyncOps([createSyncOperation('folders', child.id, child.id, moved, now)]);
    }
    for (const doc of await inkDb.documents.where('folderId').equals(id).toArray()) {
      if (inkDb === personalInkDb && !isAccountRecordVisible(doc, store.getState().workspaceSettings)) continue;
      await putDocument({ ...doc, folderId: folder.parentId, updatedAt: now, syncState: doc.syncState === 'local-only' ? 'local-only' : 'unsynced' });
    }
    await inkDb.folders.delete(id);
    const deletion = { ...createSyncOperation('folders', id, id), ownerAccountId: folder.ownerAccountId };
    await putCoalescedSyncOps([deletion]);
  })).then(refreshLibrary);
}
