import JSZip from 'jszip';
import { validateSelection } from '../canvas/clipboard';
import { MAX_PDF_MARGIN_PX } from '../pdf/margin';
import { normalizeLayers } from '../store/layers';
import { normalizePageFrame } from '../store/pageFrames';
import { isDockNode } from '../store/dockLayout';
import type { WorkspaceTransfer } from '../store/workspaceTransfer';
import { documentIdForTarget } from '../sync/syncClient';
import type { InkDocument, InkSelection, LayerMeta, PaperConfig, SpatialAnchor, SpatialLink } from '../types/ink';
import { sha256Bytes } from '../utils/folderDropImport';

export interface InkOSBackup {
  document: InkDocument;
  content: InkSelection;
  layers: LayerMeta[];
  sourceBytes?: Uint8Array;
  paper?: PaperConfig;
  frames?: unknown[];
  clusters?: unknown[];
  childDocs?: InkDocument[];
  spatialLinks?: SpatialLink[];
  sources?: Map<string, Uint8Array<ArrayBuffer>>;
}

type BackupLayer = Omit<LayerMeta, 'opacity'> & { opacity?: number };
const autoLayerKeys = new Set<unknown>(normalizeLayers().map(({ autoKey }) => autoKey));

export function belongsToDocument(targetId: string, document: Pick<InkDocument, 'id' | 'kind'>): boolean {
  if (targetId === `pdf-scratch-doc:${document.id}`) return true;
  const canvasPrefix = `workspace-canvas:${document.id}:`;
  if (targetId.startsWith(canvasPrefix) && targetId.length > canvasPrefix.length) return true;
  if (document.kind === 'board') return targetId === `board:${document.id}`;
  const prefix = targetId.startsWith('pdf-scratch-page:') ? `pdf-scratch-page:${document.id}:` : `${document.kind}-page:${document.id}:`;
  return targetId.startsWith(prefix) && /^[1-9]\d*$/.test(targetId.slice(prefix.length));
}

export async function makeInkOSPackage(backup: Omit<InkOSBackup, 'layers'> & { layers: readonly BackupLayer[] }): Promise<Uint8Array<ArrayBuffer>> {
  if (backup.childDocs) {
    return makeWorkspacePackage({ ...backup, childDocs: backup.childDocs, spatialLinks: backup.spatialLinks ?? [] }, backup.sources ?? new Map());
  }
  const { document, content, layers, sourceBytes, paper = document.paperOverride ?? document.paper } = backup;
  const frames = backup.frames ?? document.frames ?? (document.artboard && document.artboard.preset !== 'infinite' ? [document.artboard] : []);
  const grouped = new Map<string, { id: string; targetId: string; strokeIds: string[] }>();
  for (const stroke of content.strokes) {
    if (stroke.cluster_id === null) continue;
    const key = `${stroke.targetId}:${stroke.cluster_id}`;
    const cluster = grouped.get(key);
    if (cluster) cluster.strokeIds.push(stroke.id);
    else grouped.set(key, { id: stroke.cluster_id, targetId: stroke.targetId, strokeIds: [stroke.id] });
  }
  const clusters = backup.clusters ?? document.clusters ?? [...grouped.values()];
  if (document.kind !== 'board' && (!sourceBytes || !document.sourceSha256)) throw new Error('缺少原始文档文件');
  const zip = new JSZip();
  zip.file('manifest.json', JSON.stringify({ schemaVersion: '1.0', document, layers, paper, frames, clusters,
    sourceSha256: document.sourceSha256, ...content, pageFrames: (content.pageFrames ?? []).map(normalizePageFrame) }));
  if (sourceBytes && document.sourceSha256) zip.file(`source/${document.sourceSha256}.${document.kind}`, sourceBytes);
  return zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' }) as Promise<Uint8Array<ArrayBuffer>>;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const isHash = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);

function isValidHex(raw: unknown): boolean {
  if (typeof raw !== 'string') return false;
  const value = raw.trim().replace(/^#/, '');
  return /^[0-9a-f]{3}$/i.test(value) || /^[0-9a-f]{6}$/i.test(value);
}

function isPaper(value: unknown): value is PaperConfig {
  return isRecord(value) && ['blank', 'ruled', 'dot-ruled', 'dot', 'grid', 'engineering', 'isometric', 'cornell'].includes(String(value.pattern))
    && ['auto', 'kokuyo', 'cream', 'white', 'mist', 'sage', 'ice', 'blush', 'kraft', 'dark', 'chalkboard', 'blueprint', 'sepia', 'soft-gray'].includes(String(value.tone))
    && typeof value.spacing === 'number' && Number.isFinite(value.spacing) && value.spacing > 0
    && typeof value.opacity === 'number' && value.opacity >= 0 && value.opacity <= 1
    && (value.customBgColor === undefined || isValidHex(value.customBgColor))
    && (value.customLineColor === undefined || isValidHex(value.customLineColor));
}

function isDocument(value: unknown): value is InkDocument {
  if (!isRecord(value) || typeof value.id !== 'string' || !value.id || typeof value.title !== 'string'
    || !['board', 'pdf', 'docx'].includes(String(value.kind)) || !isRecord(value.readingState)
    || !(value.folderId === null || typeof value.folderId === 'string') || !Array.isArray(value.tags) || !value.tags.every((tag) => typeof tag === 'string')
    || typeof value.starred !== 'boolean' || typeof value.pinned !== 'boolean' || !(value.trashedAt === null || Number.isFinite(value.trashedAt))
    || !(value.coverDataUrl === null || (typeof value.coverDataUrl === 'string' && /^data:image\/(?:png|webp|jpeg);base64,/i.test(value.coverDataUrl)))
    || (value.coverBlobSha256 != null && !isHash(value.coverBlobSha256))
    || !['local-only', 'synced', 'cloud-only', 'pinned-offline', 'syncing', 'unsynced', 'error'].includes(String(value.syncState))
    || (value.sourceSha256 !== null && !isHash(value.sourceSha256))
    || (value.kind !== 'board' && !isHash(value.sourceSha256))
    || !Number.isSafeInteger(value.pageCount) || (value.pageCount as number) < 0 || (value.pageCount as number) > 100_000 || !Number.isFinite(value.createdAt)
    || !Number.isFinite(value.updatedAt) || !Number.isFinite(value.lastOpenedAt)) return false;
  const { readingState, paper, paperOverride, scratchpadPaperOverride, layerMode, activeLayerId, artboard, virtualPages, hiddenPages } = value;
  const { marginPx } = readingState;
  if (![readingState.page, readingState.scrollY, readingState.zoom, readingState.cameraX, readingState.cameraY, readingState.scratchpadSplitRatio].every(Number.isFinite)
    || !Number.isSafeInteger(readingState.page) || Number(readingState.page) < 1 || Number(readingState.scrollY) < 0
    || Number(readingState.zoom) < .1 || Number(readingState.zoom) > 5
    || Number(readingState.scratchpadSplitRatio) <= 0 || Number(readingState.scratchpadSplitRatio) >= 1
    || typeof readingState.scratchpadOpen !== 'boolean'
    || (marginPx !== undefined && (typeof marginPx !== 'number' || !Number.isFinite(marginPx) || marginPx < 0 || marginPx > MAX_PDF_MARGIN_PX))
    || [paper, paperOverride, scratchpadPaperOverride].some((config) => config !== undefined && !isPaper(config))
    || (layerMode !== undefined && layerMode !== 'auto' && layerMode !== 'manual')
    || (activeLayerId !== undefined && (typeof activeLayerId !== 'string' || !activeLayerId))) return false;
  if (artboard !== undefined && (!isRecord(artboard) || !['infinite', 'a4-portrait', 'a4-landscape', 'a3-portrait', '16:9', '4:3', 'custom'].includes(String(artboard.preset))
    || ![artboard.width, artboard.height].every(Number.isFinite) || (artboard.x !== undefined && !Number.isFinite(artboard.x))
    || (artboard.y !== undefined && !Number.isFinite(artboard.y)))) return false;
  if (value.layers !== undefined && !isLayers(value.layers)) return false;
  if (hiddenPages !== undefined && (!Array.isArray(hiddenPages) || !hiddenPages.every((id, index) =>
    Number.isSafeInteger(id) && id >= 1 && id <= Number(value.pageCount) && (index === 0 || id > hiddenPages[index - 1])))) return false;
  return virtualPages === undefined || (Array.isArray(virtualPages) && virtualPages.every((page) => isRecord(page)
    && Number.isSafeInteger(page.id) && Number.isSafeInteger(page.afterPage)
    && ['blank', 'ruled', 'dot-ruled', 'dot', 'grid', 'engineering', 'isometric', 'cornell'].includes(String(page.paper))
    && (page.paperConfig === undefined || isPaper(page.paperConfig))));
}

function isLayers(value: unknown): value is BackupLayer[] {
  return Array.isArray(value) && value.every((layer) => isRecord(layer) && typeof layer.id === 'string' && layer.id.length > 0
    && typeof layer.name === 'string' && typeof layer.visible === 'boolean' && typeof layer.locked === 'boolean'
    && (layer.isAiLayer === undefined || typeof layer.isAiLayer === 'boolean')
    && (layer.system === undefined || typeof layer.system === 'boolean')
    && (layer.autoKey === undefined || autoLayerKeys.has(layer.autoKey))
    && (layer.opacity === undefined || (typeof layer.opacity === 'number' && Number.isFinite(layer.opacity))));
}

function isAnchor(value: unknown): value is SpatialAnchor {
  if (!isRecord(value) || typeof value.docId !== 'string' || !value.docId || typeof value.targetId !== 'string'
    || !['pdf-region', 'canvas-selection', 'clip', 'note', 'document', 'image-region', 'video-timestamp', 'web-anchor']
      .includes(String(value.kind))) return false;
  const { bbox, elementIds } = value;
  return isRecord(bbox) && [bbox.minX, bbox.minY, bbox.maxX, bbox.maxY].every(Number.isFinite)
    && (elementIds === undefined || (Array.isArray(elementIds) && elementIds.every((id) => typeof id === 'string')));
}

function isLink(value: unknown): value is SpatialLink {
  return isRecord(value) && typeof value.id === 'string' && !!value.id && Number.isFinite(value.createdAt)
    && (value.kind === 'link' || value.kind === 'clip') && isAnchor(value.from) && isAnchor(value.to);
}

function isExternalDriveSource(value: unknown): boolean {
  return isRecord(value) && (value.provider === 'baidu' || value.provider === 'webdav')
    && typeof value.path === 'string' && value.path.length > 0
    && [value.fsId, value.connectionId, value.label].every((field) => field === undefined || typeof field === 'string')
    && (value.size === undefined || (typeof value.size === 'number' && Number.isFinite(value.size) && value.size >= 0));
}

function validateWorkspace({ document, childDocs, content, spatialLinks }: WorkspaceTransfer) {
  const documents = new Map([document, ...childDocs].map((doc) => [doc.id, doc]));
  const config = document.workspace;
  if (document.parentWorkspaceId || documents.size !== childDocs.length + 1
    || childDocs.some((doc) => doc.parentWorkspaceId !== document.id || doc.trashedAt !== null || doc.workspace)
    || !config || !Array.isArray(config.resources) || !Array.isArray(config.panes)
    || (config.dockRoot !== undefined && !isDockNode(config.dockRoot))
    || config.resources.some((resource) => {
      if (!isRecord(resource) || typeof resource.id !== 'string' || typeof resource.label !== 'string') return true;
      if (resource.externalSource !== undefined) return resource.kind !== 'video' || !isExternalDriveSource(resource.externalSource);
      if (resource.kind === 'pdf' || resource.kind === 'docx') return documents.get(resource.docId ?? resource.id)?.kind !== resource.kind;
      if (resource.kind === 'blockdoc') {
        return !Array.isArray(resource.blockDoc?.blocks) || !Array.isArray(resource.blockDoc.quoteCards);
      }
      if (resource.kind === 'companion') return false;
      if (resource.kind === 'web') return typeof resource.url !== 'string' || !/^https?:\/\//i.test(resource.url);
      if (resource.kind === 'image' || resource.kind === 'video') return !isHash(resource.blobId);
      if (resource.kind !== 'canvas' || !(resource.targetId || resource.legacyTargetId)) return true;
      return [resource.targetId, resource.legacyTargetId].some((id) => id !== undefined &&
        (typeof id !== 'string' || !documents.has(documentIdForTarget(id))));
    })) throw new Error('工作区资料或布局不完整');
  const ids = new Set<string>();
  for (const collection of [content.strokes, content.notes, content.images, content.clips, content.docRefs ?? [], content.pageFrames]) {
    for (const { id, targetId } of collection) {
      const owner = documents.get(documentIdForTarget(targetId));
      if (!owner || !belongsToDocument(targetId, owner) || ids.has(id)) throw new Error('备份包含无效的画布数据');
      ids.add(id);
    }
  }
  if (new Set(spatialLinks.map(({ id }) => id)).size !== spatialLinks.length
    || spatialLinks.some((link) => link.workspaceId !== document.id)) throw new Error('备份包含无效的空间链接');
}

function sourcePaths({ document, childDocs }: WorkspaceTransfer) {
  const paths = new Map<string, string>();
  for (const doc of [document, ...childDocs]) {
    if (doc.kind === 'board') continue;
    const hash = doc.sourceSha256;
    if (!isHash(hash)) throw new Error(`《${doc.title}》缺少原始文档文件`);
    if (!paths.has(hash)) paths.set(hash, `sources/${hash}.${doc.kind}`);
  }
  for (const { kind, blobId, externalSource } of document.workspace?.resources ?? []) {
    if (!externalSource && (kind === 'image' || kind === 'video') && blobId && !paths.has(blobId)) {
      paths.set(blobId, `sources/${blobId}.${kind}`);
    }
  }
  return paths;
}

export async function makeWorkspacePackage(workspace: WorkspaceTransfer, sources: ReadonlyMap<string, Uint8Array<ArrayBuffer>>) {
  validateWorkspace(workspace);
  const { document: rootDoc, childDocs, content, spatialLinks } = workspace;
  const zip = new JSZip();
  zip.file('manifest.json', JSON.stringify({ schemaVersion: '2.0', rootDoc, childDocs, spatialLinks,
    ...content, pageFrames: content.pageFrames.map(normalizePageFrame) }));
  for (const [hash, path] of sourcePaths(workspace)) {
    const bytes = sources.get(hash);
    if (!bytes) throw new Error('备份缺少原始文档文件');
    zip.file(path, bytes);
  }
  return zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' }) as Promise<Uint8Array<ArrayBuffer>>;
}

type RestoredBackup = InkOSBackup & { frames: unknown[]; clusters: unknown[] };

async function readWorkspacePackage(zip: JSZip, manifest: Record<string, unknown>): Promise<RestoredBackup> {
  const { rootDoc: document, childDocs, spatialLinks } = manifest;
  const content = validateSelection(manifest);
  if (!isDocument(document) || !Array.isArray(childDocs) || !childDocs.every(isDocument)
    || !Array.isArray(spatialLinks) || !spatialLinks.every(isLink) || !content) throw new Error('无效的 .inkos 2.0 备份');
  const workspace = { document, childDocs, content, spatialLinks };
  validateWorkspace(workspace);
  const sources = new Map<string, Uint8Array<ArrayBuffer>>();
  for (const [hash, path] of sourcePaths(workspace)) {
    const file = zip.file(path);
    if (!file) throw new Error('备份缺少原始文档文件');
    const bytes = await file.async('uint8array') as Uint8Array<ArrayBuffer>;
    if (await sha256Bytes(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)) !== hash) {
      throw new Error('备份中的原始文档校验失败');
    }
    sources.set(hash, bytes);
  }
  return { ...workspace, sources, layers: normalizeLayers(document.layers), paper: document.paper,
    frames: document.frames ?? [], clusters: document.clusters ?? [] };
}

export async function readInkOSPackage(input: Blob | ArrayBuffer | Uint8Array): Promise<RestoredBackup> {
  const zip = await JSZip.loadAsync(input instanceof Blob ? await input.arrayBuffer() : input);
  const entry = zip.file('manifest.json');
  if (!entry) throw new Error('备份缺少 manifest.json');
  const manifest: unknown = JSON.parse(await entry.async('string'));
  if (isRecord(manifest) && manifest.schemaVersion === '2.0') return readWorkspacePackage(zip, manifest);
  if (!isRecord(manifest) || manifest.schemaVersion !== '1.0' || !isDocument(manifest.document)
    || !isLayers(manifest.layers) || (manifest.paper !== undefined && !isPaper(manifest.paper))
    || !Array.isArray(manifest.frames) || !Array.isArray(manifest.clusters) || manifest.sourceSha256 !== manifest.document.sourceSha256) {
    throw new Error('无效的 .inkos 1.0 备份');
  }
  const { document, layers, paper, frames, clusters } = manifest;
  const content = validateSelection(manifest);
  if (!content || [...content.strokes, ...content.images, ...content.clips, ...content.notes, ...(content.docRefs ?? []), ...content.pageFrames]
    .some(({ targetId }) => !belongsToDocument(targetId, document))) {
    throw new Error('备份包含无效的画布数据');
  }
  let sourceBytes: Uint8Array<ArrayBuffer> | undefined;
  if (document.kind !== 'board') {
    const source = zip.file(`source/${document.sourceSha256}.${document.kind}`);
    if (!source) throw new Error('备份缺少原始文档文件');
    sourceBytes = await source.async('uint8array') as Uint8Array<ArrayBuffer>;
    const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', sourceBytes));
    if (Array.from(hash, (byte) => byte.toString(16).padStart(2, '0')).join('') !== document.sourceSha256) {
      throw new Error('备份中的原始文档校验失败');
    }
  }
  return {
    document: document.layers ? { ...document, layers: normalizeLayers(document.layers) } : document,
    content, layers: normalizeLayers(layers), sourceBytes, paper, frames, clusters,
  };
}
