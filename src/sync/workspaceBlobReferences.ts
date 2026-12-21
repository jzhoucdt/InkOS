import { registerAccountSessionGuardDeps } from '../db/accountSessionGuard';
import { registerIdbQuotaGuardDeps } from '../db/idbQuotaGuard';
import { inkDb, type CachedDocument, type InkOSDB } from '../db/inkDb';
import type { InkDocument } from '../types/ink';
import { getSyncStoreAdapter } from './syncStoreAdapter';

export interface BlobUploadOwner {
  workspaceId?: string;
  documentId?: string;
  resourceId?: string;
}

export interface ImageBlobReference {
  imageSha256?: string;
  imageBlobHash?: string;
}

/** Collect content-addressed clip and canvas image references for the upload pipeline. */
export function entityImageBlobHashes(entities: readonly ImageBlobReference[]): string[] {
  return [...new Set(entities.map((entity) => entity.imageSha256 || entity.imageBlobHash)
    .filter((hash): hash is string => typeof hash === 'string' && /^[a-f0-9]{64}$/.test(hash)))];
}

export function isCoverBlobHash(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
}

export function hasLocalCoverSources(doc: Partial<InkDocument>): boolean {
  return !!doc.sourceLocalOnly || !!doc.workspace?.resources?.some((resource) => resource.sourceLocalOnly);
}

export function retainLocalCover(incoming: Partial<InkDocument>, current?: InkDocument) {
  const remote = incoming.coverBlobSha256;
  // Legacy clients omit the hash. An explicit null clears a previously synced cover.
  const hash = current && hasLocalCoverSources(current) ? current.coverBlobSha256
    : remote === null || isCoverBlobHash(remote) ? remote : current?.coverBlobSha256;
  return { coverBlobSha256: hash, coverDataUrl: hash === current?.coverBlobSha256 ? current?.coverDataUrl ?? null : null };
}

export function cleanDocumentForSync(document: InkDocument): InkDocument {
  const { ownerAccountId: _owner, ...cloudDocument } = document as CachedDocument;
  return { ...cloudDocument, syncState: 'synced', pinnedOffline: undefined, onDemandCachedAt: undefined,
    syncError: undefined, coverDataUrl: null };
}

export function cloudDocumentSources<T extends Partial<InkDocument>>(document: T): T {
  const workspace = document.workspace;
  const resources = workspace?.resources
    ?.filter((resource) => resource.externalSource || !resource.sourceLocalOnly)
    .map((resource) => resource.externalSource
      ? { ...resource, blobId: undefined, originalSourceSha256: undefined, sourceLocalOnly: undefined }
      : resource);
  return { ...document, sourceLocalOnly: undefined,
    ...(hasLocalCoverSources(document) && { coverBlobSha256: null }),
    ...(document.sourceLocalOnly && { sourceSha256: null, thumbnailPacks: undefined }),
    ...(workspace && resources && { workspace: { ...workspace, resources,
      ...(document.sourceLocalOnly && { detachedSourceSha256: undefined }) } }),
  };
}

export function retainLocalDocumentSources(document: InkDocument, current?: InkDocument): InkDocument {
  if (!current) return document;
  const localResources = current.workspace?.resources.filter((resource) => resource.sourceLocalOnly && !resource.externalSource) ?? [];
  const localIds = new Set(localResources.map(({ id }) => id));
  const workspace = document.workspace ?? current.workspace;
  return { ...document,
    ...(current.sourceLocalOnly && { sourceLocalOnly: true, sourceSha256: current.sourceSha256, thumbnailPacks: current.thumbnailPacks }),
    ...((localResources.length || current.sourceLocalOnly && current.workspace?.detachedSourceSha256) && workspace && {
      workspace: { ...workspace, resources: [...workspace.resources.filter(({ id }) => !localIds.has(id)), ...localResources],
        ...(current.sourceLocalOnly && { detachedSourceSha256: current.workspace?.detachedSourceSha256 }) },
    }),
  };
}

async function readUploadDocuments({ workspaceId, documentId }: BlobUploadOwner) {
  const documents = getSyncStoreAdapter().getDocuments();
  const memory = (id?: string) => id ? documents.find((doc) => doc.id === id) : undefined;
  const read = async (id?: string) => id && typeof indexedDB !== 'undefined' ? inkDb.documents.get(id) : undefined;
  const local = memory(documentId);
  const stored = await read(documentId);
  const rootId = workspaceId ?? local?.parentWorkspaceId ?? stored?.parentWorkspaceId ?? documentId;
  return { local, stored, memoryRoot: memory(rootId), storedRoot: rootId === documentId ? stored : await read(rootId) };
}

export async function isTrashedDocument(documentId: string): Promise<boolean> {
  const { local, stored, memoryRoot, storedRoot } = await readUploadDocuments({ documentId });
  return [local, stored, memoryRoot, storedRoot].some((doc) => doc?.trashedAt != null);
}

export function trashedDocumentIds(documents: readonly InkDocument[]): Set<string> {
  const trashed = new Set(documents.filter((doc) => doc.trashedAt !== null).map(({ id }) => id));
  for (const doc of documents) if (doc.parentWorkspaceId && trashed.has(doc.parentWorkspaceId)) trashed.add(doc.id);
  return trashed;
}

export async function isBlobUploadBlocked(owner: BlobUploadOwner): Promise<boolean> {
  const { local, stored, memoryRoot, storedRoot } = await readUploadDocuments(owner);
  if ([local, stored, memoryRoot, storedRoot].some((doc) => doc?.trashedAt != null || doc?.syncState === 'local-only')) return true;
  if (owner.resourceId) {
    const getResource = (doc?: InkDocument) => doc?.workspace?.resources.find(({ id }) => id === owner.resourceId);
    const current = getResource(memoryRoot);
    const persisted = getResource(storedRoot);
    if (current?.externalSource || persisted?.externalSource || current?.sourceLocalOnly || persisted?.sourceLocalOnly) return true;
    if ((memoryRoot || storedRoot) && !current && !persisted) return true;
  }
  return !!(local?.sourceLocalOnly || stored?.sourceLocalOnly);
}

export function documentBlobHashes(document: InkDocument): string[] {
  const hashes = [document.sourceSha256, document.workspace?.detachedSourceSha256,
    document.thumbnailPacks?.pdfSha256, ...(document.thumbnailPacks?.batches ?? []),
    ...(document.workspace?.resources.flatMap((resource) => resource.externalSource ? []
      : [resource.blobId, resource.originalSourceSha256]) ?? [])];
  return [...new Set(hashes.filter((hash): hash is string => !!hash))];
}

export function allDocumentBlobHashes(document: InkDocument): string[] {
  const hashes = documentBlobHashes(document);
  if (isCoverBlobHash(document.coverBlobSha256) && !hashes.includes(document.coverBlobSha256)) hashes.push(document.coverBlobSha256);
  return hashes;
}

export function localDocumentBlobHashes(document: InkDocument): string[] {
  const resources = document.workspace?.resources.filter((resource) => resource.sourceLocalOnly);
  return documentBlobHashes({ ...document, ...(document.sourceLocalOnly ? {} : { sourceSha256: null, thumbnailPacks: undefined }),
    workspace: document.workspace && { ...document.workspace, resources: resources ?? [],
      detachedSourceSha256: document.sourceLocalOnly ? document.workspace.detachedSourceSha256 : undefined },
  });
}

export function localOnlyDocumentIds(documents: readonly InkDocument[]): Set<string> {
  const ids = new Set(documents.filter((doc) => doc.syncState === 'local-only').map((doc) => doc.id));
  for (const doc of documents) {
    if (doc.parentWorkspaceId && ids.has(doc.parentWorkspaceId)) ids.add(doc.id);
    if (ids.has(doc.id)) for (const resource of doc.workspace?.resources ?? []) if (resource.docId) ids.add(resource.docId);
  }
  return ids;
}

export async function isLocalOnlyDocument(documentId?: string): Promise<boolean> {
  if (!documentId) return false;
  if (localOnlyDocumentIds(getSyncStoreAdapter().getDocuments()).has(documentId)) return true;
  if (typeof indexedDB === 'undefined') return false;
  const doc = await inkDb.documents.get(documentId);
  if (!doc) return false;
  return doc.syncState === 'local-only' || !!doc.parentWorkspaceId &&
    (await inkDb.documents.get(doc.parentWorkspaceId))?.syncState === 'local-only';
}

export async function blockedSyncDocumentIds(documentIds: readonly string[], db: InkOSDB = inkDb): Promise<Set<string>> {
  const blocked = localOnlyDocumentIds(getSyncStoreAdapter().getDocuments());
  const documents = (await db.documents.bulkGet([...new Set(documentIds)])).filter((doc) => doc !== undefined);
  const parents = (await db.documents.bulkGet([...new Set(documents.map((doc) => doc.parentWorkspaceId)
    .filter((id): id is string => !!id))])).filter((doc) => doc !== undefined);
  for (const id of localOnlyDocumentIds([...parents, ...documents])) blocked.add(id);
  return blocked;
}

registerAccountSessionGuardDeps({ allDocumentBlobHashes });
registerIdbQuotaGuardDeps({ documentBlobHashes, localDocumentBlobHashes });
