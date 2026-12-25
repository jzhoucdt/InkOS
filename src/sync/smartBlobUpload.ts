import { md5 } from '@noble/hashes/legacy.js';
import { inkDb } from '../db/inkDb';
import { formatTransferBytes, useTransferStore, type TransferErrorCode } from '../store/transferStore';
import { getAbortReason } from './requestTimeout';
import { createSyncClient, isCloudQuotaError, isMissingSyncEndpoint, resolveFreshSyncConfig, SyncHttpError, type BlobUploadSession, type SyncConfig } from './syncClient';
import { isBlobUploadBlocked, type BlobUploadOwner } from './workspaceBlobReferences';
import { CHUNKED_UPLOAD_THRESHOLD, MAX_CLOUD_BLOB_BYTES, UPLOAD_CHUNK_SIZE } from './transferConstants';

export interface SmartUploadOptions extends BlobUploadOwner {
  sha256: string;
  blob: Blob;
  name?: string;
  onProgress?: (loaded: number, total: number) => void;
  signal?: AbortSignal;
}

type UploadMetadata = BlobUploadOwner & Pick<SmartUploadOptions, 'sha256' | 'name'>;
type UploadResult = { deduplicated: boolean; chunked: boolean; skipped?: boolean };
const skipped: UploadResult = { deduplicated: false, chunked: false, skipped: true };
const terminallyRejected: UploadResult = { deduplicated: false, chunked: false };

interface TerminalUploadFailure { code: TransferErrorCode; message: string }

function terminalUploadFailure(error: unknown): TerminalUploadFailure | undefined {
  if (!(error instanceof SyncHttpError)) return;
  if (error.status === 422) return { code: 'INVALID_BLOB', message: '文件格式或大小校验失败' };
  if (error.status !== 413) return;
  if (isCloudQuotaError(error) && error.code === 'QUOTA_EXCEEDED') {
    return { code: error.code, message: '云空间已满' };
  }
  const limit = isCloudQuotaError(error) ? error.max_file_bytes : undefined;
  return { code: 'FILE_TOO_LARGE', message: `超过单文件 ${formatTransferBytes(limit ?? MAX_CLOUD_BLOB_BYTES)} 上限` };
}

function isDirectNetworkFailure(error: unknown): boolean {
  if (error instanceof TypeError) return true;
  return error instanceof Error && /failed to fetch|network|offline|load failed/i.test(error.message);
}

export function isTerminalBlobUploadError(error: unknown): boolean {
  return terminalUploadFailure(error) !== undefined;
}

function failureKey(config: SyncConfig, owner: UploadMetadata): string | undefined {
  if (typeof indexedDB === 'undefined' || !(owner.workspaceId || owner.documentId)) return;
  return 'blob-upload-failure:' + JSON.stringify([config.serverUrl.replace(/\/+$/, ''), config.accountId ?? '',
    owner.workspaceId ?? '', owner.documentId ?? '', owner.resourceId ?? '', owner.sha256]);
}

const activeAttempts = new Map<AbortController, UploadMetadata>();

export function cancelBlobUploadsForDocuments(ids: ReadonlySet<string>): void {
  const matches = ({ workspaceId, documentId }: BlobUploadOwner) =>
    !!(workspaceId && ids.has(workspaceId) || documentId && ids.has(documentId));
  for (const [controller, owner] of activeAttempts) if (matches(owner)) controller.abort();
  const transfers = useTransferStore.getState();
  for (const item of Object.values(transfers.items)) {
    if (matches(item) && (item.direction === 'upload' || item.status !== 'done')) transfers.removeTransfer(item.id);
  }
}

function scheduleUpload(config: SyncConfig, owner: UploadMetadata, load: () => Blob | Promise<Blob>, id: string,
  options?: SmartUploadOptions, retry = false): Promise<UploadResult> {
  const controller = new AbortController();
  activeAttempts.set(controller, owner);
  const signal = options?.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal;
  return serializeUpload(owner.sha256, async () => {
    if (controller.signal.aborted || await isBlobUploadBlocked(owner) || controller.signal.aborted) return skipped;
    try {
      const blob = await load();
      return await upload(config, { ...owner, blob, signal, onProgress: options?.onProgress }, id, controller.signal, retry);
    } catch (error) {
      if (controller.signal.aborted) return skipped;
      throw error;
    }
  }).finally(() => activeAttempts.delete(controller));
}

const MULTIPART_THRESHOLD = 16 * 1024 * 1024;

async function contentMd5(blob: Blob) {
  const digest = md5(new Uint8Array(await blob.arrayBuffer()));
  return btoa(String.fromCharCode(...digest));
}

function requiresSignedContentMd5(requiredHeaders?: Record<string, string>): boolean {
  return !!requiredHeaders && Object.keys(requiredHeaders).some((key) => key.toLowerCase() === 'content-md5');
}

async function uploadDirect(client: ReturnType<typeof createSyncClient>, { sha256, blob, signal }: SmartUploadOptions,
  report: (loaded: number) => void): Promise<UploadResult | null> {
  const checksum = blob.size <= MULTIPART_THRESHOLD ? await contentMd5(blob) : undefined;
  const plan = await client.presignBlobUpload(sha256, {
    size: blob.size, content_type: blob.type || 'application/octet-stream',
    content_md5: checksum, multipart_threshold: MULTIPART_THRESHOLD, supports_unsigned_multipart: true,
  }, signal);
  if (plan.already_exists) return { deduplicated: true, chunked: false };
  if (!plan.direct) return null;

  const commit = { size: blob.size, session_id: plan.session_id };
  if (plan.mode === 'single') {
    const singleMd5 = requiresSignedContentMd5(plan.required_headers)
      ? (checksum ?? await contentMd5(blob))
      : undefined;
    await client.putSignedBlob(plan, blob, singleMd5, signal);
    report(blob.size);
    await client.commitBlob(sha256, commit, signal);
    return { deduplicated: false, chunked: false };
  }

  if (plan.mode !== 'multipart' || !plan.upload_id || !(plan.part_size > 0) ||
      plan.parts.length !== Math.ceil(blob.size / plan.part_size)) return null;
  const parts = [];
  for (const part of plan.parts) {
    signal?.throwIfAborted();
    if (part.part_number !== parts.length + 1) return null;
    const offset = parts.length * plan.part_size;
    const bytes = blob.slice(offset, offset + plan.part_size);
    const partMd5 = requiresSignedContentMd5(part.required_headers) ? await contentMd5(bytes) : undefined;
    const response = await client.putSignedBlob(part, bytes, partMd5, signal);
    const etag = response.headers.get('ETag');
    if (!etag) return null;
    parts.push({ part_number: part.part_number, etag });
    report(offset + bytes.size);
  }
  await client.commitBlob(sha256, { ...commit, upload_id: plan.upload_id, parts }, signal);
  return { deduplicated: false, chunked: true };
}

const uploads = new Map<string, Promise<UploadResult>>();

function serializeUpload(sha256: string, run: () => Promise<UploadResult>): Promise<UploadResult> {
  const previous = uploads.get(sha256);
  const current = Promise.resolve(previous).catch(() => undefined).then(run).finally(() => {
    if (uploads.get(sha256) === current) uploads.delete(sha256);
  });
  uploads.set(sha256, current);
  return current;
}

export function uploadBlobSmart(config: SyncConfig, options: SmartUploadOptions) {
  return scheduleUpload(config, options, () => options.blob, crypto.randomUUID(), options);
}

function retryUpload(config: SyncConfig, metadata: UploadMetadata, id: string) {
  return async function retry() {
    const freshConfig = resolveFreshSyncConfig(config);
    await scheduleUpload(freshConfig, metadata, async () => {
      try {
        const source = await inkDb.blobs.get(metadata.sha256);
        if (!source) throw new Error('本地未找到该文献缓存，请重新导入');
        return source.blob;
      } catch (error) {
        const transfers = useTransferStore.getState();
        const item = transfers.items[id];
        transfers.failTransfer(id, error instanceof Error ? error.message : String(error), retry, {
          terminal: item?.terminal, errorCode: item?.errorCode, makeLocalOnly: item?.makeLocalOnly,
        });
        throw error;
      }
    }, id, undefined, true);
  };
}

async function upload(config: SyncConfig, options: SmartUploadOptions, requestedId: string,
  cancelled: AbortSignal, retry: boolean): Promise<UploadResult> {
  const { sha256, blob, documentId, workspaceId, resourceId, name, onProgress, signal } = options;
  const owner = { sha256, documentId, workspaceId, resourceId, name };
  const key = failureKey(config, owner);
  const cached = key ? (await inkDb.kv.get(key))?.value as TerminalUploadFailure | undefined : undefined;
  if (cancelled.aborted || await isBlobUploadBlocked(owner) || cancelled.aborted) return skipped;
  const transfers = useTransferStore.getState();
  if (!retry && cached && Object.values(transfers.items).some((item) => item.terminal && item.sha256 === sha256 &&
      item.workspaceId === workspaceId && item.documentId === documentId && item.resourceId === resourceId)) return terminallyRejected;
  const shouldChunk = blob.size > CHUNKED_UPLOAD_THRESHOLD;
  const id = transfers.startTransfer({ id: requestedId, ...owner, name: name ?? '',
    direction: 'upload', channel: shouldChunk ? 'edge' : 'direct', loadedBytes: 0, totalBytes: blob.size });
  const reportTerminal = ({ code, message }: TerminalUploadFailure) => {
    const makeLocalOnly = workspaceId || documentId ? async () => {
      const { keepWorkspaceBlobLocal } = await import('../store/library');
      await keepWorkspaceBlobLocal(owner);
      if (key) await inkDb.kv.delete(key);
      transfers.removeTransfer(id);
    } : undefined;
    transfers.failTransfer(id, message, code === 'QUOTA_EXCEEDED' ? retryUpload(config, owner, id) : undefined,
      { errorCode: code, terminal: true, makeLocalOnly });
  };
  if (!retry && cached) {
    reportTerminal(cached);
    return terminallyRejected;
  }

  const report = (loadedBytes: number) => {
    if (cancelled.aborted) return;
    transfers.updateTransferProgress(id, { loadedBytes });
    onProgress?.(loadedBytes, blob.size);
  };
  const finish = (deduplicated: boolean, chunked: boolean) => {
    if (deduplicated) report(blob.size);
    transfers.completeTransfer(id);
    return { deduplicated, chunked };
  };

  const locks = globalThis.navigator?.locks;
  const run = async () => {
    if (locks && await isBlobUploadBlocked(owner)) {
      transfers.removeTransfer(id);
      return skipped;
    }
    if (signal?.aborted) throw getAbortReason(signal, '上传已取消');
    const client = createSyncClient(config, { notifyQuota: false });
    if ((await client.headBlob(sha256, signal)).exists) return finish(true, false);

    try {
      const direct = await uploadDirect(client, options, report);
      if (direct) return finish(direct.deduplicated, direct.chunked);
    } catch (error) {
      signal?.throwIfAborted();
      // A signed OSS request can fail independently from the sync API. Continue through
      // the server proxy/chunk path for transient browser network failures.
      if (!isMissingSyncEndpoint(error) && !(error instanceof SyntaxError) && !isDirectNetworkFailure(error)) throw error;
    }

    let session: BlobUploadSession | undefined;
    if (shouldChunk) {
      try {
        session = await client.initBlobUpload({ sha256, totalSize: blob.size, chunkSize: UPLOAD_CHUNK_SIZE,
          contentType: blob.type || 'application/octet-stream' }, signal);
      } catch (error) {
        if (!isMissingSyncEndpoint(error)) throw error;
        transfers.updateTransferProgress(id, { loadedBytes: 0, channel: 'direct' });
      }
    }
    if (session?.status === 'exists') return finish(true, false);
    if (session?.status === 'uploading') {
      const { uploadId, chunkSize, uploadedChunks } = session;
      if (!Number.isSafeInteger(chunkSize) || chunkSize <= 0) throw new Error('Invalid upload chunk size');
      const totalChunks = Math.ceil(blob.size / chunkSize);
      const present = new Set(uploadedChunks);
      let completed = 0;
      for (const index of present) {
        if (Number.isInteger(index) && index >= 0 && index < totalChunks) {
          completed += Math.min(chunkSize, blob.size - index * chunkSize);
        }
      }
      if (completed) report(completed);
      try {
        for (let index = 0; index < totalChunks; index++) {
          if (present.has(index)) continue;
          const chunk = blob.slice(index * chunkSize, (index + 1) * chunkSize);
          await client.putBlobChunk(uploadId, index, chunk, (loaded) => report(completed + loaded), signal);
          completed += chunk.size;
        }
        await client.completeBlobUpload(uploadId, signal);
      } catch (error) {
        if (error instanceof SyncHttpError && (error.status === 409 || error.status === 404) &&
            (await client.headBlob(sha256, signal)).exists) return finish(true, false);
        throw error;
      }
      return finish(false, true);
    }

    await client.putBlobWithProgress(sha256, blob, report, signal);
    return finish(false, false);
  };

  try {
    const result = await (locks ? locks.request(`inkos-blob-upload:${sha256}`, { signal }, run) : run());
    if (retry && key) await inkDb.kv.delete(key);
    return result;
  } catch (error) {
    if (cancelled.aborted) return skipped;
    const failure = signal?.aborted ? getAbortReason(signal, '上传已取消') : error;
    const terminal = terminalUploadFailure(failure);
    if (terminal) {
      if (key) await inkDb.kv.put({ key, value: terminal });
      if (!cancelled.aborted) reportTerminal(terminal);
    } else transfers.failTransfer(id, failure instanceof Error ? failure.message : String(failure), retryUpload(config, owner, id));
    throw failure;
  }
}
