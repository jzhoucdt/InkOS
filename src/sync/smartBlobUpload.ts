import { md5 } from '@noble/hashes/legacy.js';
import { inkDb } from '../db/inkDb';
import { useTransferStore } from '../store/transferStore';
import { getAbortReason } from './requestTimeout';
import { createSyncClient, isMissingSyncEndpoint, SyncHttpError, type BlobUploadSession, type SyncConfig } from './syncClient';
import { CHUNKED_UPLOAD_THRESHOLD, UPLOAD_CHUNK_SIZE } from './transferConstants';

export interface SmartUploadOptions {
  sha256: string;
  blob: Blob;
  name?: string;
  documentId?: string;
  workspaceId?: string;
  onProgress?: (loaded: number, total: number) => void;
  signal?: AbortSignal;
}

type UploadMetadata = Pick<SmartUploadOptions, 'sha256' | 'name' | 'documentId' | 'workspaceId'>;
type UploadResult = { deduplicated: boolean; chunked: boolean };

const MULTIPART_THRESHOLD = 16 * 1024 * 1024;

async function contentMd5(blob: Blob) {
  const digest = md5(new Uint8Array(await blob.arrayBuffer()));
  return btoa(String.fromCharCode(...digest));
}

async function uploadDirect(client: ReturnType<typeof createSyncClient>, { sha256, blob, signal }: SmartUploadOptions,
  report: (loaded: number) => void): Promise<UploadResult | null> {
  const checksum = blob.size <= MULTIPART_THRESHOLD ? await contentMd5(blob) : undefined;
  const plan = await client.presignBlobUpload(sha256, {
    size: blob.size, content_type: blob.type || 'application/octet-stream',
    content_md5: checksum, multipart_threshold: MULTIPART_THRESHOLD,
  }, signal);
  if (plan.already_exists) return { deduplicated: true, chunked: false };
  if (!plan.direct) return null;

  const commit = { size: blob.size, session_id: plan.session_id };
  if (plan.mode === 'single') {
    await client.putSignedBlob(plan, blob, checksum ?? await contentMd5(blob), signal);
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
    const response = await client.putSignedBlob(part, bytes, await contentMd5(bytes), signal);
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
  return serializeUpload(options.sha256, () => upload(config, options, crypto.randomUUID()));
}

function retryUpload(config: SyncConfig, metadata: UploadMetadata, id: string) {
  return async function retry() {
    await serializeUpload(metadata.sha256, async () => {
      let source;
      try {
        source = await inkDb.blobs.get(metadata.sha256);
        if (!source) throw new Error('本地未找到该文献缓存，请重新导入');
      } catch (error) {
        useTransferStore.getState().failTransfer(id, error instanceof Error ? error.message : String(error), retry);
        throw error;
      }
      return upload(config, { ...metadata, blob: source.blob }, id);
    });
  };
}

async function upload(config: SyncConfig, options: SmartUploadOptions, requestedId: string): Promise<UploadResult> {
  const { sha256, blob, documentId, workspaceId, onProgress, signal } = options;
  const transfers = useTransferStore.getState();
  const shouldChunk = blob.size > CHUNKED_UPLOAD_THRESHOLD;
  const id = transfers.startTransfer({ id: requestedId, sha256, documentId, workspaceId, name: options.name ?? '',
    direction: 'upload', channel: shouldChunk ? 'edge' : 'direct', loadedBytes: 0, totalBytes: blob.size });

  const report = (loadedBytes: number) => {
    transfers.updateTransferProgress(id, { loadedBytes });
    onProgress?.(loadedBytes, blob.size);
  };
  const finish = (deduplicated: boolean, chunked: boolean) => {
    if (deduplicated) report(blob.size);
    transfers.completeTransfer(id);
    return { deduplicated, chunked };
  };

  const run = async () => {
    if (signal?.aborted) throw getAbortReason(signal, '上传已取消');
    const client = createSyncClient(config);
    if ((await client.headBlob(sha256, signal)).exists) return finish(true, false);

    try {
      const direct = await uploadDirect(client, options, report);
      if (direct) return finish(direct.deduplicated, direct.chunked);
    } catch (error) {
      signal?.throwIfAborted();
      if (!isMissingSyncEndpoint(error) && !(error instanceof SyntaxError)) throw error;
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
    const locks = globalThis.navigator?.locks;
    return await (locks ? locks.request(`inkos-blob-upload:${sha256}`, { signal }, run) : run());
  } catch (error) {
    const failure = signal?.aborted ? getAbortReason(signal, '上传已取消') : error;
    transfers.failTransfer(id, failure instanceof Error ? failure.message : String(failure),
      retryUpload(config, { sha256, name: options.name, documentId, workspaceId }, id));
    throw failure;
  }
}
