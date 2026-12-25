import type {
  CanvasImage, CanvasPageFrame, CanvasTargetId, DocRefCard, Folder, InkDocument, MarkdownNote, PdfClipCard, RemoteSessionState,
  SnapshotKind, SnapshotSummary, SpatialLink, Stroke, ToolSet, WorkspaceSnapshotPayload,
} from '../types/ink';
import { randomUuid } from '../utils/randomUuid';
import { sha256Bytes } from '../utils/folderDropImport';
import { stripSyncOperationLegacyPayload } from './legacySyncPayload';
import { decodeStrokeFromWire, encodeStrokeForWire } from './strokeCompactCodec';
import { getAbortReason, REQUEST_TIMEOUT_MS, UPLOAD_TIMEOUT_MESSAGE, withRequestTimeout } from './requestTimeout';
import { emitCloudQuotaNotice, type CloudQuotaDetails } from './cloudQuotaNotice';
import { normalizeSyncUrl } from './syncConfig';
import { assertApiResponseOrigin, isHtmlPayload, parseApiJsonResponse, validateAuthConfigResponse, validateCursorWindowResponse, validateSyncOpsPullResponse, validateSyncOpsPushResponse } from './networkGuard';
export { normalizeSyncUrl } from './syncConfig';

export const SYNC_IDLE_TIMEOUT_MS = 45_000;
/** 快照上传是整包 JSON（大文档可达数十 MB 原始体积），15s 默认超时必然误杀。 */
export const SNAPSHOT_UPLOAD_TIMEOUT_MS = 240_000;
/** 快照请求体超过该长度才值得 gzip；小包压了反而多一次 CPU。 */
export const SNAPSHOT_GZIP_MIN_BYTES = 64 * 1024;
/** 会话状态只是小字段，但也不能被 15s 默认超时卡住整次同步。 */
export const SESSION_STATE_TIMEOUT_MS = 30_000;

export interface ShareAuthHeaders {
  'X-InkOS-Share-Token': string;
  'X-InkOS-Share-Session'?: string;
}

export interface SyncConfig {
  serverUrl: string;
  trustedServerUrl?: string;
  authToken?: string;
  accountId?: string;
  snapshotIntervalMinutes?: number;
  shareHeaders?: ShareAuthHeaders;
  idleTimeoutMs?: number;
}

export type SyncStage = 'idle' | 'flush' | 'lock' | 'push' | 'pull' | 'apply' | 'snapshot' | 'workspace' | 'pending' | 'done' | 'failed' | 'aborted';

export interface SyncProgress {
  stage: SyncStage;
  batchIndex?: number;
  batchCount?: number;
  opsProcessed?: number;
  opsTotal?: number;
  page?: number;
  pageOps?: number;
  cursor?: number;
  reused?: boolean;
}

export class SyncStallError extends Error {
  readonly code = 'sync_stalled';
  constructor(readonly stage: SyncStage, readonly elapsedMs: number, readonly requestId: string) {
    super(`同步请求停滞（${Math.round(elapsedMs / 1000)} 秒无响应）`);
    this.name = 'SyncStallError';
  }
}

export class SyncAbortError extends Error {
  readonly code = 'sync_aborted';
  constructor(readonly stage: SyncStage, readonly requestId?: string) {
    super('同步已取消');
    this.name = 'SyncAbortError';
  }
}

function describeSyncHttpStatus(status: number, code?: string): string {
  if (code === 'QUOTA_EXCEEDED') return '云端存储空间已满，请清理空间或升级后再试';
  if (code === 'FILE_TOO_LARGE') return '单个文件超出云端上传大小限制，建议改为仅本地保存';
  if (status === 401) return '登录状态已失效，请检查账号凭据或重新登录';
  if (status === 402) return '当前账号云同步权益受限，请检查订阅状态后重试';
  if (status === 403) return '没有权限执行此操作，请确认账号或访问权限';
  if (status === 404) return '未找到请求的云端内容或服务接口，请检查服务器设置';
  if (status === 408) return '请求超时，请检查网络连接后重试';
  if (status === 409) return '云端数据存在版本冲突，请稍后重新同步';
  if (status === 413) return '内容超出服务器允许的大小限制';
  if (status === 422) return '提交的数据格式无效，请检查后重试';
  if (status === 426) return '当前应用版本过旧，请更新后再试';
  if (status === 429) return '请求过于频繁，请稍后再试';
  if (status >= 500) return '云端服务暂时不可用，请稍后重试';
  return '同步请求未能完成，请稍后重试';
}

export class SyncHttpError extends Error {
  constructor(readonly status: number, readonly detail?: string, readonly validationIssues?: unknown[],
    readonly conflict?: { code: string; opId?: string; collection?: string }, readonly clientRequestId?: string,
    readonly window?: SyncCursorWindow, readonly code?: string, readonly actionUrl?: string,
    readonly actionLabel?: string, readonly retryAfterMs?: number) {
    super(describeSyncHttpStatus(status, code));
    this.name = 'SyncHttpError';
  }
}

type AuthenticatedSyncErrorListener = (error: SyncHttpError, config: SyncConfig) => void;
const authenticatedSyncErrorListeners = new Set<AuthenticatedSyncErrorListener>();

export function subscribeAuthenticatedSyncError(listener: AuthenticatedSyncErrorListener): () => void {
  authenticatedSyncErrorListeners.add(listener);
  return () => { authenticatedSyncErrorListeners.delete(listener); };
}

export function isMissingSyncEndpoint(error: unknown): boolean {
  return error instanceof SyncHttpError && [404, 405, 501].includes(error.status);
}

export class CloudQuotaError extends SyncHttpError implements CloudQuotaDetails {
  readonly code: CloudQuotaDetails['code'];
  readonly used_bytes?: number;
  readonly quota_bytes?: number;
  readonly incoming_bytes?: number;
  readonly max_file_bytes?: number;
  readonly file_bytes?: number;
  constructor(details: CloudQuotaDetails, retryAfterMs?: number) {
    super(413, details.detail ?? details.code, undefined, undefined, undefined, undefined,
      details.code, details.actionUrl, details.actionLabel, retryAfterMs);
    this.name = 'CloudQuotaError';
    this.code = details.code;
    Object.assign(this, details);
  }
}

export function isCloudQuotaError(error: unknown): error is CloudQuotaError {
  return error instanceof CloudQuotaError;
}

export interface AccountPreferences {
  inkos_startup_behavior?: 'restore_last' | 'always_bookshelf';
  inkos_default_sync_mode?: 'cloud' | 'local';
}

export interface StorageWorkspaceItem {
  workspace_id: string;
  title: string;
  bytes: number;
  blob_count: number;
  trashed_at: number | null;
  expires_at: number | null;
}

export interface StorageSummary {
  quota_bytes: number | null;
  unlimited: boolean;
  used_bytes: number;
  inkos_used_bytes: number;
  dailyos_used_bytes: number;
  trash_bytes: number;
  max_file_bytes: number;
  workspaces: StorageWorkspaceItem[];
}

export interface SharedWorkspaceItem {
  workspace_id: string;
  title: string;
  owner_user_id?: string;
  owner_name?: string;
  owner_avatar_url?: string;
  role?: 'viewer' | 'editor' | 'admin' | 'owner';
  link_access?: 'off' | 'invited_only' | 'auth_view' | 'auth_edit' | 'public_view';
  allow_fork_export?: boolean;
  protect_owner_layer?: boolean;
  updated_at?: number;
  token?: string;
  share_token?: string | null;
}

export interface DetachedPrivateDraft {
  id: string;
  workspace_id: string;
  workspace_title: string;
  detached_reason: string;
  created_at: number;
  expires_at: number;
  layer_count: number;
  stroke_count: number;
}

export interface ForkWorkspaceOptions {
  title?: string;
  share_token?: string;
  share_session?: string;
  password?: string;
}

export interface ForkWorkspaceResult {
  workspace_id: string;
  title: string;
  source_workspace_id: string;
  copied_blob_count: number;
  charged_bytes: number;
}

/** 409 游标间隙：本地游标过期或超前，必须走快照/全量重放，不得静默跳过。 */
export function isCursorGapError(error: unknown): error is SyncHttpError & { window: SyncCursorWindow } {
  return error instanceof SyncHttpError && error.status === 409 &&
    (error.conflict?.code === 'cursor_expired' || error.conflict?.code === 'cursor_ahead');
}

/** 409 opid_payload_mismatch：既有幂等/冲突语义，保持不变。 */
export function isOpIdPayloadMismatch(error: unknown): boolean {
  return error instanceof SyncHttpError && error.status === 409 &&
    error.conflict?.code === 'opid_payload_mismatch';
}

export interface BlobDownloadProgress {
  loaded: number;
  total: number | null;
  percent: number | null;
}

export interface SyncCursorWindow {
  oldestRetainedCursor: number;
  headCursor: number;
}

/** 同步游标间隙类型：本地游标早于已保留区间（过期）或超前于服务端 head（换库/回滚）。 */
export type CursorGapCode = 'cursor_expired' | 'cursor_ahead';

export interface BlobHead {
  exists: boolean;
  contentLength: number | null;
  acceptRanges: boolean;
  etag?: string;
  contentType?: string;
}

export interface BlobUploadRequest {
  sha256: string;
  totalSize: number;
  chunkSize: number;
  contentType?: string;
}

export type BlobDownloadPurpose = 'pdf_range' | 'export' | 'thumbnail';

interface BlobDownloadUrl {
  direct: boolean;
  url: string;
  expires_at: number;
  supports_range: boolean;
  size: number;
}

interface SignedPut {
  url: string;
  required_headers: Record<string, string>;
}

type BlobUploadPlan =
  | { already_exists: true }
  | { already_exists: false; direct: false; mode: 'proxy' }
  | ({ already_exists: false; direct: true; session_id: string } & (
    | ({ mode: 'single'; method: 'PUT' } & SignedPut)
    | { mode: 'multipart'; upload_id: string; part_size: number; parts: (SignedPut & { part_number: number })[] }
  ));

interface BlobCommit {
  size: number;
  session_id: string;
  upload_id?: string;
  parts?: { part_number: number; etag: string }[];
}

export type BlobUploadSession = { status: 'exists'; sha256: string } | {
  status: 'uploading'; uploadId: string; chunkSize: number; uploadedChunks: number[];
};

export interface AuthSession {
  access_token?: string;
  accessToken?: string;
  authToken?: string;
  token?: string;
  account_id?: string;
  accountId?: string;
  username?: string;
  profile?: unknown;
  user?: unknown;
}

export interface PhoneAuthConfig {
  smsEnabled?: boolean;
  fallbackPasswordEnabled?: boolean;
  patEnabled?: boolean;
  captcha?: {
    enabled?: boolean;
    sceneId?: string;
    SceneId?: string;
    prefix?: string;
    region?: string;
    [key: string]: unknown;
  };
}

/** Public capabilities advertised by a standalone InkOS server. */
export interface StandaloneAuthConfig {
  auth_mode: string;
  require_auth: boolean;
  signup_mode: 'open' | 'closed' | string;
  needs_setup: boolean;
  oidc_enabled: boolean;
  server_version: string;
  api_version: string;
  canonical_origin?: string;
}

export interface McpTokenSummary {
  tokenHash: string;
  scope: string;
  workspaceId: string | null;
  issuedAt: number;
  expiresAt: number | null;
  aclCacheTtl: number;
}

export interface McpCreatedToken extends McpTokenSummary {
  token: string;
}

interface PhoneAuthDevice {
  phone: string;
  device_name?: string;
  platform?: string;
  client_id?: string;
}

export type SyncCollection = 'documents' | 'folders' | 'strokes' | 'notes' | 'clips' | 'images' | 'docRefs' | 'pageFrames'
  | 'workspaces' | 'spatialLinks' | 'toolPresets' | 'workspaceSnapshots' | 'settings' | 'preferences' | 'sessionState';

export interface SyncVersion {
  documentId?: string;
  key: string;
  timestamp: number;
  opId: string;
  /** 删除墓碑：true 表示该实体已被删除，旧版本不得复活该实体。 */
  deleted?: boolean;
  deviceId?: string;
}

export interface SyncEntityVersionMeta {
  timestamp: number;
  opId: string;
  documentId?: string;
}

export interface MetadataBootstrapResponse {
  cursor: number;
  folders: Folder[];
  documents: InkDocument[];
  toolPresets: ToolSet[];
  selectionColorsOp?: SyncOperation;
  sessionState: RemoteSessionState | null;
  versions?: Partial<Record<'folders' | 'documents' | 'toolPresets', Record<string, SyncEntityVersionMeta>>>;
}

export interface WorkspaceSyncResponse {
  cursor: number;
  workspaceId: string;
  documentIds: string[];
  strokes: Stroke[];
  notes: MarkdownNote[];
  clips: PdfClipCard[];
  images: CanvasImage[];
  docRefs?: DocRefCard[];
  pageFrames?: CanvasPageFrame[];
  spatialLinks: SpatialLink[];
  versions?: Partial<Record<'strokes' | 'notes' | 'clips' | 'images' | 'docRefs' | 'pageFrames' | 'spatialLinks', Record<string, SyncEntityVersionMeta>>>;
}

type WorkspaceStreamCollection = 'strokes' | 'notes' | 'clips' | 'images' | 'docRefs' | 'pageFrames' | 'spatialLinks';

export type WorkspaceStreamEvent =
  | { type: 'meta'; workspaceId: string; documentIds: string[]; cursor: number; snapshotCursor: number;
    mode: 'snapshot' | 'bundle'; focusTarget?: string; totalItems?: number }
  | { [K in WorkspaceStreamCollection]: { type: 'batch'; priority: 'focus' | 'background'; collection: K;
    items: NonNullable<WorkspaceSyncResponse[K]>; versions?: Record<string, SyncEntityVersionMeta>;
    deletes?: Array<{ entityId: string; documentId: string; timestamp: number; opId: string }> } }[WorkspaceStreamCollection]
  | { type: 'ops'; operations: RemoteOperation[] }
  | { type: 'done'; cursor: number; snapshotCursor: number; deltaIncluded: boolean };

interface WorkspaceStreamOptions {
  focusTarget?: string;
  cold?: boolean;
  batchSize?: number;
  signal?: AbortSignal;
}

/** 快照先行引导：先渲染快照，再从 snapshot.cursor 起增量补齐。 */
export interface WorkspaceSnapshotBootstrap {
  mode: 'snapshot';
  workspaceId: string;
  documentIds: string[];
  cursor: number;
  snapshot: {
    id?: string;
    createdAt?: number;
    /** 快照覆盖到的 oplog 游标；增量 ops 从该游标之后开始。 */
    cursor: number;
    payload: WorkspaceSyncResponse;
  };
}

type WorkspaceSnapshotMeta =
  | { snapshot_available: false; head_cursor: number }
  | {
    snapshot_available: true;
    head_cursor: number;
    snapshot_cursor: number;
    download_url: string;
    checksum_sha256?: string;
  };

async function decodeWorkspaceSnapshot(response: Response, checksum?: string): Promise<WorkspaceSyncResponse> {
  let raw: ArrayBuffer;
  if (typeof DecompressionStream === 'function' && response.body) {
    raw = await new Response(response.body.pipeThrough(new DecompressionStream('gzip'))).arrayBuffer();
  } else {
    const { ungzip } = await import('pako');
    const bytes = ungzip(new Uint8Array(await response.arrayBuffer()));
    raw = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
  }
  // SnapshotStore hashes the original JSON bytes, before gzip compression.
  if (checksum != null && await sha256Bytes(raw) !== checksum.toLowerCase()) throw new Error('工作区快照校验失败');
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw));
}

/** 无快照时降级为既有全量折叠 bundle。 */
export type WorkspaceBootstrapResponse =
  | ({ mode?: 'bundle' } & WorkspaceSyncResponse)
  | WorkspaceSnapshotBootstrap;

function validateWorkspaceResponse(envelope: WorkspaceBootstrapResponse, workspaceId: string) {
  const incomplete = '同步返回的工作区数据不完整';
  function validateHeader(header: WorkspaceBootstrapResponse | WorkspaceSyncResponse) {
    if (!header || !Number.isFinite(header.cursor) || !Array.isArray(header.documentIds)
      || !header.documentIds.every((id) => typeof id === 'string')) throw new Error(incomplete);
    if (header.workspaceId !== workspaceId) throw new Error('同步返回的工作区不匹配');
  }

  validateHeader(envelope);
  let bundle: WorkspaceSyncResponse;
  if (envelope.mode === 'snapshot') {
    if (!Number.isFinite(envelope.snapshot?.cursor)) throw new Error(incomplete);
    bundle = envelope.snapshot.payload;
    validateHeader(bundle);
  } else {
    if (envelope.mode !== undefined && envelope.mode !== 'bundle') throw new Error(incomplete);
    bundle = envelope;
  }
  if (![bundle.strokes, bundle.notes, bundle.clips, bundle.images, bundle.spatialLinks].every(Array.isArray)
    || (bundle.docRefs !== undefined && !Array.isArray(bundle.docRefs))
    || (bundle.pageFrames !== undefined && !Array.isArray(bundle.pageFrames))) throw new Error(incomplete);
  bundle.strokes = bundle.strokes.map((stroke) => decodeStrokeFromWire(stroke as unknown as Record<string, unknown>));
}

function decodeRemoteOperation(operation: RemoteOperation): RemoteOperation {
  if (operation.collection === 'strokes' && operation.action === 'put' && operation.value &&
      typeof operation.value === 'object' && !Array.isArray(operation.value)) {
    return { ...operation, value: decodeStrokeFromWire(operation.value as Record<string, unknown>) };
  }
  return operation;
}

function decodeWorkspaceStreamEvent(event: WorkspaceStreamEvent): WorkspaceStreamEvent {
  if (event.type === 'ops') return { ...event, operations: event.operations.map(decodeRemoteOperation) };
  if (event.type === 'batch' && event.collection === 'strokes') {
    return { ...event, items: event.items.map((stroke) => decodeStrokeFromWire(stroke as unknown as Record<string, unknown>)) };
  }
  return event;
}

export interface SyncOperation {
  opId: string;
  documentId: string;
  collection: SyncCollection;
  entityId: string;
  action: 'put' | 'delete' | 'patch';
  value?: unknown;
  timestamp: number;
  deviceId?: string;
  authorUserId?: string;
  authorName?: string;
  via?: 'gui' | 'mcp' | 'api';
  batchId?: string;
  baseVersion?: number;
  ownerAccountId?: string | null;
  lastConflict?: { code: string; opId?: string; collection?: string; clientRequestId?: string; attempts?: number; at: number };
}

export interface RemoteOperation extends SyncOperation {
  cursor: number;
}

export interface SyncSnapshot<State> {
  id: string;
  createdAt: number;
  state: State;
}

export interface DiskSnapshotMetadata {
  id: string;
  workspaceId: string;
  kind: SnapshotKind;
  label: string;
  createdAt: number;
  summary?: SnapshotSummary;
  byteSize?: number;
  storageBacked?: boolean;
}

export interface DiskSnapshot extends DiskSnapshotMetadata {
  payload: WorkspaceSnapshotPayload;
}

export type DiskSnapshotInput = Pick<DiskSnapshot, 'id' | 'workspaceId' | 'label' | 'createdAt' | 'summary' | 'payload'> & {
  kind: 'manual' | 'safety';
};

function diskSnapshotsPath(workspaceId?: string, snapshotId?: string): string {
  const path = snapshotId === undefined ? '/api/snapshots' : `/api/snapshots/${encodeURIComponent(snapshotId)}`;
  return workspaceId === undefined ? path : `${path}?${new URLSearchParams({ workspaceId })}`;
}

let lastOperationOrder = 0;

export function createSyncOperation(
  collection: SyncCollection,
  documentId: string,
  entityId: string,
  value?: unknown,
  timestamp = Date.now(),
): SyncOperation {
  lastOperationOrder = Math.max(lastOperationOrder + 1, Date.now());
  const opId = `${String(lastOperationOrder).padStart(16, '0')}-${randomUuid()}`;
  const wireValue = collection === 'strokes' && value && typeof value === 'object' && 'points' in value
    ? encodeStrokeForWire(value as Stroke)
    : value;
  return value === undefined
    ? { opId, documentId, collection, entityId, timestamp, action: 'delete' }
    : stripSyncOperationLegacyPayload({ opId, documentId, collection, entityId, timestamp, action: 'put', value: wireValue });
}

export function createSyncPatchOperation(
  collection: SyncCollection, documentId: string, entityId: string, value: unknown, timestamp = Date.now(),
): SyncOperation {
  const operation = createSyncOperation(collection, documentId, entityId, undefined, timestamp);
  return stripSyncOperationLegacyPayload({ ...operation, opId: randomUuid(), action: 'patch', value });
}

/** Coalesces adjacent writes without allowing an OCR patch to erase an unsent stroke put. */
export function coalesceSyncOperation(previous: SyncOperation | undefined, next: SyncOperation): SyncOperation {
  if (!previous || previous.collection !== next.collection || previous.entityId !== next.entityId ||
      previous.documentId !== next.documentId || next.action === 'delete' || previous.action === 'delete') return next;
  if (previous.action === 'put' && next.action === 'patch' && isOperationRecord(previous.value) && isOperationRecord(next.value)) {
    return { ...next, action: 'put', value: { ...previous.value, ...next.value } };
  }
  if (previous.action === 'patch' && next.action === 'patch' && isOperationRecord(previous.value) && isOperationRecord(next.value)) {
    return { ...next, value: { ...previous.value, ...next.value } };
  }
  return next;
}

function isOperationRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function documentIdForTarget(targetId: CanvasTargetId): string {
  const separator = targetId.indexOf(':');
  const prefix = targetId.slice(0, separator);
  if (prefix === 'workspace-canvas') return targetId.split(':')[1];
  return prefix.endsWith('-page')
    ? targetId.slice(separator + 1, targetId.lastIndexOf(':'))
    : targetId.slice(separator + 1);
}

export function isSameTrustedOrigin(targetServerUrl: string, trustedServerUrl?: string): boolean {
  const base = globalThis.location?.origin ?? 'http://localhost';
  const parse = (value: string) => new URL(value, /^[a-z][a-z\d+.-]*:/i.test(value.trim()) ? undefined : base);
  try {
    if (targetServerUrl.includes('\\') || trustedServerUrl?.includes('\\')) return false;
    const target = parse(targetServerUrl);
    const trusted = parse(trustedServerUrl || base);
    return (target.protocol === 'http:' || target.protocol === 'https:') &&
      (trusted.protocol === 'http:' || trusted.protocol === 'https:') &&
      !target.username && !target.password && !trusted.username && !trusted.password &&
      target.origin === trusted.origin;
  } catch {
    return false;
  }
}

function phoneAuthPath(basePath: string, suffix: string): string {
  const path = basePath.trim().replace(/^\/+|\/+$/g, '');
  if (!path || /[\\?#:]/.test(path) || path.split('/').some((part) => /^\.{1,2}$/.test(part))) {
    throw new Error('手机认证服务路径无效');
  }
  return `/${path}/${suffix}`;
}

/**
 * 快照上传体：优先 gzip（CompressionStream），环境不支持时回退明文 JSON。
 * headers 里带 Content-Encoding: gzip，服务端据此解压；未压缩请求服务端仍兼容。
 */
export async function encodeSnapshotBody(
  value: unknown,
): Promise<{ body: BodyInit; headers: Headers; compressed: boolean; bytes: number }> {
  const text = JSON.stringify(value);
  const headers = new Headers({ 'Content-Type': 'application/json' });
  const CompressionStreamCtor = (globalThis as {
    CompressionStream?: new (format: string) => TransformStream<Uint8Array, Uint8Array>;
  }).CompressionStream;
  if (typeof CompressionStreamCtor === 'function' && text.length >= SNAPSHOT_GZIP_MIN_BYTES) {
    try {
      const stream = new Blob([text]).stream().pipeThrough(new CompressionStreamCtor('gzip'));
      const blob = await new Response(stream).blob();
      headers.set('Content-Encoding', 'gzip');
      return { body: blob, headers, compressed: true, bytes: blob.size };
    } catch {
      headers.delete('Content-Encoding');
    }
  }
  return { body: text, headers, compressed: false, bytes: text.length };
}

let authenticatedRequests = new AbortController();
const syncRequestHeaders = new WeakSet<Headers>();
const transientAuthResponses = new WeakSet<Response>();

export function markTransientAuthResponse(response: Response): void {
  transientAuthResponses.add(response);
}

export function isTransientAuthResponse(response: Response): boolean {
  return transientAuthResponses.has(response);
}

export function isObservedSyncRequest(headers?: HeadersInit): boolean {
  return headers instanceof Headers && syncRequestHeaders.has(headers);
}
let activeSyncAccount: (() => { serverUrl: string; authToken: string; accountId?: string }) | undefined;

export function setActiveSyncAccountResolver(resolve: () => { serverUrl: string; authToken: string; accountId?: string }): () => void {
  activeSyncAccount = resolve;
  return () => { if (activeSyncAccount === resolve) activeSyncAccount = undefined; };
}

export function abortAuthenticatedSyncRequests(): void {
  const previous = authenticatedRequests;
  authenticatedRequests = new AbortController();
  previous.abort(new DOMException('账号会话已结束', 'AbortError'));
}

/** Resolve the account configuration again for deferred transfer retries. */
export function resolveFreshSyncConfig(config: SyncConfig): SyncConfig {
  if (!config.authToken?.trim()) return config;
  const active = activeSyncAccount?.();
  if (!active?.serverUrl?.trim()) return config;
  return {
    ...config,
    serverUrl: active.serverUrl,
    authToken: active.authToken?.trim() || undefined,
    accountId: active.accountId ?? config.accountId,
  };
}

export function createSyncClient(config: SyncConfig, { notifyQuota = true, reportAuthErrors = true } = {}) {
  const base = normalizeSyncUrl(config.serverUrl);
  // Normal sync calls already use the configured server. A caller with a separate
  // request target (for example a share URL) supplies the account's trusted server.
  const active = config.authToken?.trim() ? activeSyncAccount?.() : undefined;
  const activeOrigin = active && active.authToken.trim() === config.authToken?.trim()
    ? active.serverUrl.trim() || globalThis.location?.origin || 'http://localhost' : undefined;
  const trusted = isSameTrustedOrigin(base, config.trustedServerUrl ?? config.serverUrl) &&
    (activeOrigin === undefined || isSameTrustedOrigin(base, activeOrigin));
  const token = trusted && !config.shareHeaders ? config.authToken?.trim() : undefined;
  const accountSignal = token ? authenticatedRequests.signal : undefined;
  const requestConfig = { ...config, authToken: token };
  const shareHeaders = config.shareHeaders;
  const sharePath = shareHeaders ? `/api/share/${encodeURIComponent(shareHeaders['X-InkOS-Share-Token'])}/blobs` : null;
  const fallbackBlobs = new Set<string>();
  const idleTimeoutMs = config.idleTimeoutMs ?? SYNC_IDLE_TIMEOUT_MS;

  function reportAuthenticatedError(error: SyncHttpError, sentToken?: string) {
    const reportedConfig = sentToken && sentToken !== requestConfig.authToken
      ? { ...requestConfig, authToken: sentToken } : requestConfig;
    if (reportAuthErrors) for (const listener of authenticatedSyncErrorListeners) listener(error, reportedConfig);
  }

  function sessionSignal(signal?: AbortSignal | null) {
    return accountSignal && signal ? AbortSignal.any([accountSignal, signal]) : accountSignal ?? signal ?? undefined;
  }

  function requestToken() {
    if (!trusted || shareHeaders) return undefined;
    const active = activeSyncAccount?.();
    if (active?.authToken?.trim() && isSameTrustedOrigin(base, active.serverUrl)) return active.authToken.trim();
    return token;
  }

  async function request(path: string, init?: RequestInit, sharedBlob = false): Promise<Response> {
    const signal = sessionSignal(init?.signal);
    signal?.throwIfAborted();
    const headers = new Headers(init?.headers);
    headers.delete('Authorization');
    if (/^(POST|PUT|PATCH|DELETE)$/i.test(init?.method ?? '')) headers.set('X-Requested-With', 'InkOS');
    if (path.startsWith('/api/sync/') && !headers.has('X-Client-Request-Id')) {
      headers.set('X-Client-Request-Id', randomUuid());
    }
    let sentToken: string | undefined;
    if (sharedBlob && shareHeaders) {
      headers.set('X-InkOS-Share-Token', shareHeaders['X-InkOS-Share-Token']);
      const session = shareHeaders['X-InkOS-Share-Session'];
      if (session) headers.set('X-InkOS-Share-Session', session);
    } else {
      sentToken = requestToken();
      if (sentToken) headers.set('Authorization', `Bearer ${sentToken}`);
    }
    syncRequestHeaders.add(headers);
    const response = await fetch(`${base}${path}`, {
      ...init, signal, headers, credentials: trusted && !shareHeaders ? init?.credentials ?? 'omit' : 'omit',
      redirect: 'error', cache: 'no-store',
      ...(sharedBlob ? { referrerPolicy: 'no-referrer' } : {}),
    });
    signal?.throwIfAborted();
    if (!response.ok) {
      const errorText = await response.clone().text().catch(() => '');
      if ([407, 502, 503, 504, 520, 521, 522, 523, 524, 525, 526].includes(response.status) || isHtmlPayload(errorText, response.headers.get('content-type'))) {
        await parseApiJsonResponse(response, `${base}${path}`);
      }
      const body: unknown = await response.clone().json().catch(() => undefined);
      const error = responseError(response.status, body, headers.get('X-Client-Request-Id') ?? undefined, notifyQuota,
        response.headers.get('X-InkOS-Error-Code') ?? undefined, response.headers.get('Retry-After'));
      if (headers.has('Authorization') && !response.redirected && !isTransientAuthResponse(response) && isSameTrustedOrigin(response.url || base, base)) {
        reportAuthenticatedError(error, sentToken);
      }
      throw error;
    }
    return response;
  }

  async function requestBlob(sha256: string, init?: RequestInit): Promise<Response> {
    const hash = encodeURIComponent(sha256);
    const edgePath = `/api/blobs/${hash}`;
    if (!sharePath) return request(edgePath, init);
    let edgeResponse: Response | undefined;
    if (!fallbackBlobs.has(sha256)) {
      try {
        const response = await request(edgePath, init, true);
        const type = response.headers.get('Content-Type')?.split(';', 1)[0].trim().toLowerCase();
        const ranges = response.headers.get('Accept-Ranges')?.trim().toLowerCase() === 'bytes';
        const placeholder = type === 'text/html' || (type === 'application/json' && !ranges && !response.headers.has('ETag'));
        if (placeholder) {
          void response.body?.cancel().catch(() => undefined);
        } else if (init?.method === 'HEAD' ? !ranges : new Headers(init?.headers).has('Range') && response.status !== 206) {
          edgeResponse = response;
        } else {
          return response;
        }
      } catch (error) {
        init?.signal?.throwIfAborted();
        if (error instanceof SyncHttpError && ![401, 403, 404, 405].includes(error.status) && error.status < 500) throw error;
      }
    }
    try {
      const response = await request(`${sharePath}/${hash}`, init, true);
      void edgeResponse?.body?.cancel().catch(() => undefined);
      fallbackBlobs.add(sha256);
      return response;
    } catch (error) {
      init?.signal?.throwIfAborted();
      if (edgeResponse) return edgeResponse;
      throw error;
    }
  }

  function json<Result>(
    path: string, method = 'GET', body?: unknown, signal?: AbortSignal, timeoutMs: number | null = REQUEST_TIMEOUT_MS,
    stage: SyncStage = 'pull',
  ): Promise<Result> {
    if (timeoutMs !== null) return withRequestTimeout(signal, async (requestSignal) => {
      const headers = new Headers(body === undefined ? undefined : { 'Content-Type': 'application/json' });
      if (path.startsWith('/api/sync/')) headers.set('X-Client-Request-Id', randomUuid());
      const response = await request(path, { method, signal: requestSignal, headers,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      return parseApiJsonResponse<Result>(response, `${base}${path}`);
    }, timeoutMs);
    const requestId = randomUuid();
    const startedAt = Date.now();
    const controller = new AbortController();
    if (signal?.aborted) return Promise.reject(new SyncAbortError(stage, requestId));
    const forwardAbort = () => {
      controller.abort(signal?.reason);
      void activeReader?.cancel().catch(() => undefined);
    };
    signal?.addEventListener('abort', forwardAbort, { once: true });
    let timer: ReturnType<typeof setTimeout>;
    let stalled = false;
    let activeReader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    const reset = () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        stalled = true;
        controller.abort(new SyncStallError(stage, Date.now() - startedAt, requestId));
        void activeReader?.cancel().catch(() => undefined);
      }, idleTimeoutMs);
    };
    const fetchJson = async (): Promise<Result> => {
      reset();
      const headers = new Headers(body === undefined ? undefined : { 'Content-Type': 'application/json' });
      if (path.startsWith('/api/sync/')) headers.set('X-Client-Request-Id', requestId);
      const response = await request(path, { method, signal: controller.signal, headers,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      reset();
      assertApiResponseOrigin(response, `${base}${path}`);
      const reader = response.body?.getReader();
      if (!reader) return parseApiJsonResponse<Result>(response, `${base}${path}`);
      activeReader = reader;
      const chunks: Uint8Array[] = [];
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          chunks.push(value);
          reset();
        }
      } finally { activeReader = undefined; reader.releaseLock(); }
      const size = chunks.reduce((total, chunk) => total + chunk.byteLength, 0);
      const bytes = new Uint8Array(size);
      let offset = 0;
      for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
      return parseApiJsonResponse<Result>(new Response(bytes, { status: response.status, headers: response.headers }), `${base}${path}`);
    };
    return fetchJson().catch((error: unknown) => {
      if (stalled) throw controller.signal.reason;
      if (signal?.aborted || controller.signal.aborted) throw new SyncAbortError(stage, requestId);
      throw error;
    }).finally(() => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', forwardAbort);
    });
  }

  async function jsonWithCredentials<Result>(path: string, method: string, body?: unknown, signal?: AbortSignal): Promise<Result> {
    const headers = new Headers(body === undefined ? undefined : { 'Content-Type': 'application/json' });
    const response = await request(path, { method, signal, headers, credentials: 'include',
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return parseApiJsonResponse<Result>(response, `${base}${path}`);
  }

  async function headBlob(sha256: string, signal?: AbortSignal): Promise<BlobHead> {
    const missing = { exists: false, contentLength: null, acceptRanges: false };
    try {
      const { headers } = await withRequestTimeout(signal, (requestSignal) =>
        requestBlob(sha256, { method: 'HEAD', signal: requestSignal }));
      const contentType = headers.get('Content-Type') ?? undefined;
      const etag = headers.get('ETag') ?? undefined;
      const ranges = headers.get('Accept-Ranges');
      if (contentType?.toLowerCase().includes('application/json') && !etag && ranges === null) return missing;
      return { exists: true, contentLength: parseByteLength(headers.get('Content-Length')),
        acceptRanges: ranges?.trim().toLowerCase() === 'bytes', etag, contentType };
    } catch (error) {
      if (isMissingSyncEndpoint(error)) return missing;
      throw error;
    }
  }

  async function getBlobUrl(sha256: string, purpose: BlobDownloadPurpose, signal?: AbortSignal) {
    const path = `/api/blobs/${encodeURIComponent(sha256)}/url?ttl=1800&purpose=${purpose}`;
    try {
      return await withRequestTimeout(signal, async (requestSignal) => {
        const response = await request(path, { method: 'GET', signal: requestSignal }, true);
        const plan: BlobDownloadUrl = await parseApiJsonResponse<BlobDownloadUrl>(response, `${base}${path}`);
        return plan.direct && plan.url && plan.expires_at * 1000 > Date.now() ? plan : null;
      });
    } catch (error) {
      signal?.throwIfAborted();
      if (!shareHeaders && error instanceof SyncHttpError && [401, 403].includes(error.status)) throw error;
      return null;
    }
  }

  async function fetchSigned(url: string, init: RequestInit): Promise<Response> {
    const signal = sessionSignal(init.signal);
    signal?.throwIfAborted();
    const response = await fetch(url, {
      ...init, signal, credentials: 'omit', redirect: 'error', cache: 'no-store', referrerPolicy: 'no-referrer',
    });
    signal?.throwIfAborted();
    if (!response.ok) {
      const errorText = await response.clone().text().catch(() => '');
      if ([407, 502, 503, 504, 520, 521, 522, 523, 524, 525, 526].includes(response.status) || isHtmlPayload(errorText, response.headers.get('content-type'))) await parseApiJsonResponse(response, url);
      const body: unknown = await response.clone().json().catch(() => undefined);
      throw responseError(response.status, body, undefined, notifyQuota, undefined, response.headers.get('Retry-After'));
    }
    return response;
  }

  async function readRange(response: Response, start: number, endInclusive: number) {
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (response.status === 200) {
      return { bytes: bytes.subarray(start, endInclusive + 1), totalLength: bytes.byteLength, status: 200 };
    }
    if (response.status !== 206) throw new SyncHttpError(response.status, '文件下载失败');
    const range = /^bytes (\d+)-(\d+)\/(\d+|\*)$/i.exec(response.headers.get('Content-Range') ?? '');
    const totalLength = parseByteLength(range?.[3] ?? null);
    if (range && (Number(range[1]) !== start || Number(range[2]) !== start + bytes.length - 1 ||
        Number(range[2]) > endInclusive || (totalLength !== null && Number(range[2]) >= totalLength))) {
      throw new Error('文件数据不完整');
    }
    return { bytes, totalLength, status: 206 };
  }

  async function getBlobRange(sha256: string, start: number, endInclusive: number, signal?: AbortSignal,
    priority?: RequestPriority) {
    const response = await requestBlob(sha256, {
      headers: { Range: `bytes=${start}-${endInclusive}` }, signal, priority,
    });
    return readRange(response, start, endInclusive);
  }

  function createBlobRangeReader(sha256: string, purpose: BlobDownloadPurpose = 'pdf_range', expectedLength?: number) {
    let current: BlobDownloadUrl | null | undefined;
    let renewing: Promise<BlobDownloadUrl | null> | undefined;

    function resolveUrl() {
      if (current === null || (current && Date.now() < current.expires_at * 1000 - 300_000)) return current;
      // A page change can abort one reader while another is waiting for the same renewal.
      renewing ??= getBlobUrl(sha256, purpose).then((plan) => {
        current = plan?.supports_range ? plan : null;
        return current;
      }).finally(() => { renewing = undefined; });
      return renewing;
    }

    function checkedBytes(result: Awaited<ReturnType<typeof readRange>>, length: number) {
      if (result.bytes.length !== length || (expectedLength !== undefined &&
          result.totalLength !== null && result.totalLength !== expectedLength)) {
        throw new Error('文件数据不完整');
      }
      return result.bytes;
    }

    return async (begin: number, end: number, signal?: AbortSignal, priority?: RequestPriority) => {
      signal?.throwIfAborted();
      const signed = await resolveUrl();
      signal?.throwIfAborted();
      if (signed && (expectedLength === undefined || signed.size === expectedLength)) {
        try {
          const response = await fetchSigned(signed.url, {
            headers: { Range: `bytes=${begin}-${end - 1}` }, signal, priority,
          });
          if (response.status !== 206) {
            void response.body?.cancel().catch(() => undefined);
            throw new Error('文件下载失败');
          }
          return checkedBytes(await readRange(response, begin, end - 1), end - begin);
        } catch {
          signal?.throwIfAborted();
          if (current === signed) current = undefined;
        }
      }
      return checkedBytes(await getBlobRange(sha256, begin, end - 1, signal, priority), end - begin);
    };
  }

  async function putSignedBlob(plan: SignedPut, body: Blob, contentMd5?: string, signal?: AbortSignal) {
    const headers = new Headers(plan.required_headers);
    // Browsers derive this signed header from the Blob and forbid setting it explicitly.
    headers.delete('Content-Length');
    if (contentMd5 && headers.has('Content-MD5')) headers.set('Content-MD5', contentMd5);
    return fetchSigned(plan.url, { method: 'PUT', headers, body, signal });
  }

  async function putBlobBytes(path: string, blob: Blob, onProgress?: (loaded: number, total: number) => void,
    signal?: AbortSignal): Promise<Response> {
    signal = sessionSignal(signal);
    if (signal?.aborted) throw getAbortReason(signal, '上传已取消');
    const contentType = 'application/octet-stream';
    if (!trusted || shareHeaders || typeof XMLHttpRequest !== 'function' ||
        ('mock' in globalThis.fetch && !('mock' in XMLHttpRequest))) {
      const response = await request(path, { method: 'PUT', headers: { 'Content-Type': contentType }, body: blob, signal })
        .catch((error: unknown) => { throw signal?.aborted ? getAbortReason(signal, '上传已取消') : error; });
      onProgress?.(blob.size, blob.size);
      return response;
    }
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      const abort = () => xhr.abort();
      const cleanup = () => signal?.removeEventListener('abort', abort);
      const fail = (error: unknown) => { cleanup(); reject(error); };
      const requestUrl = `${base}${path}`;
      let retriedUnauthorized = false;
      xhr.open('PUT', requestUrl);
      xhr.setRequestHeader('Content-Type', contentType);
      xhr.setRequestHeader('X-Requested-With', 'InkOS');
      const currentToken = requestToken();
      if (currentToken) xhr.setRequestHeader('Authorization', `Bearer ${currentToken}`);
      xhr.upload.onprogress = ({ loaded }) => onProgress?.(loaded, blob.size);
      xhr.onerror = () => fail(new TypeError('Blob upload network error'));
      xhr.ontimeout = () => fail(new Error(UPLOAD_TIMEOUT_MESSAGE));
      xhr.onabort = () => fail(getAbortReason(signal, '上传已取消'));
      xhr.onload = () => {
        if (xhr.status === 401 && !retriedUnauthorized) {
          retriedUnauthorized = true;
          let originalError: SyncHttpError | undefined;
          try {
            let body: unknown;
            try { body = JSON.parse(xhr.responseText); } catch { /* The response may have no JSON body. */ }
            originalError = responseError(401, body, undefined, notifyQuota,
              xhr.getResponseHeader('X-InkOS-Error-Code') ?? undefined, xhr.getResponseHeader('Retry-After'));
          } catch { /* Preserve the retry error if the synthetic response cannot be parsed. */ }
          cleanup();
          void request(path, { method: 'PUT', headers: { 'Content-Type': contentType }, body: blob, signal })
            .then((response) => { onProgress?.(blob.size, blob.size); resolve(response); }, (error) => {
              if (error instanceof TypeError && originalError) {
                if (xhr.responseURL === requestUrl) reportAuthenticatedError(originalError, currentToken);
                fail(originalError);
              } else fail(error);
            });
          return;
        }
        cleanup();
        try {
          if (xhr.status < 200 || xhr.status >= 300) {
            let body: unknown;
            try { body = JSON.parse(xhr.responseText); } catch { /* The response may have no JSON body. */ }
            const error = responseError(xhr.status, body, undefined, notifyQuota,
              xhr.getResponseHeader('X-InkOS-Error-Code') ?? undefined, xhr.getResponseHeader('Retry-After'));
            if (currentToken && xhr.responseURL === requestUrl) reportAuthenticatedError(error, currentToken);
            throw error;
          }
          onProgress?.(blob.size, blob.size);
          const body = [204, 205].includes(xhr.status) ? null : xhr.responseText;
          resolve(new Response(body, { status: xhr.status }));
        } catch (error) {
          reject(error);
        }
      };
      signal?.addEventListener('abort', abort, { once: true });
      try { xhr.send(blob); } catch (error) { fail(error); }
    });
  }

  function getBlobWithProgress(
    sha256: string, onProgress?: (progress: BlobDownloadProgress) => void,
  ): Promise<Blob> {
    return downloadBlob(sha256, onProgress);
  }

  async function downloadBlob(
    sha256: string, onProgress?: (progress: BlobDownloadProgress) => void,
    { purpose = 'export', ...options }: { signal?: AbortSignal; priority?: RequestPriority; purpose?: BlobDownloadPurpose } = {},
  ): Promise<Blob> {
    const signed = await getBlobUrl(sha256, purpose, options.signal);
    if (signed) {
      try {
        const response = await fetchSigned(signed.url, options);
        const result = await readBlob(response, onProgress);
        if (result.size === signed.size) return result;
      } catch {
        options.signal?.throwIfAborted();
      }
    }
    return readBlob(await requestBlob(sha256, options), onProgress);
  }

  async function readBlob(response: Response, onProgress?: (progress: BlobDownloadProgress) => void) {
    const total = response.headers.get('Content-Encoding') ? null : parseByteLength(response.headers.get('Content-Length'));
    function report(loaded: number, done = false) {
      const percent = total === null ? null : total === 0 ? (done ? 100 : 0) : Math.min(100, loaded / total * 100);
      onProgress?.({ loaded, total, percent });
    }

    report(0);
    const reader = response.body?.getReader?.();
    if (!reader) {
      const blob = await response.blob();
      report(blob.size, true);
      return blob;
    }
    const chunks: Uint8Array<ArrayBuffer>[] = [];
    let loaded = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value as Uint8Array<ArrayBuffer>);
        loaded += value.byteLength;
        report(loaded);
      }
    } finally {
      reader.releaseLock();
    }
    if (loaded === 0) report(0, true);
    return new Blob(chunks, { type: response.headers.get('Content-Type') ?? '' });
  }

  return {
    getPreferences: async (): Promise<AccountPreferences> => {
      try { return await json<AccountPreferences>('/api/preferences'); }
      catch (error) {
        if (!(error instanceof SyncHttpError) || error.status !== 404) throw error;
        const me = await json<{ preferences?: AccountPreferences }>('/api/id/me');
        return me.preferences ?? {};
      }
    },
    patchPreferences: async (patch: AccountPreferences): Promise<unknown> => {
      try { return await json('/api/preferences', 'PATCH', patch); }
      catch (error) {
        if (!(error instanceof SyncHttpError) || error.status !== 404) throw error;
        return json('/api/id/me', 'PATCH', { preferences: patch });
      }
    },
    getStorageSummary: () => json<StorageSummary>('/api/storage/summary'),
    evictWorkspaceFromCloud: (workspaceId: string) => json<{ evicted: boolean; freed_bytes: number; inkos_used_bytes: number }>(
      `/api/workspaces/${encodeURIComponent(workspaceId)}/evict-cloud`, 'POST'),
    purgeTrash: (payload: { workspace_ids?: string[]; all?: boolean }) =>
      json<{ purged_workspace_ids?: string[] }>('/api/trash/purge', 'POST', payload),
    listSharedWithMe: async (): Promise<SharedWorkspaceItem[]> => {
      try {
        const result = await json<SharedWorkspaceItem[] | { workspaces: SharedWorkspaceItem[] }>('/api/workspaces/shared-with-me');
        const workspaces = Array.isArray(result) ? result : result.workspaces ?? [];
        return workspaces.map((item) => ({ ...item, token: item.token ?? item.share_token ?? undefined }));
      } catch (error) {
        if (error instanceof TypeError || error instanceof SyncHttpError && [401, 403, 404].includes(error.status)) return [];
        throw error;
      }
    },
    forkWorkspace: (workspaceId: string, options: ForkWorkspaceOptions = {}) => jsonWithCredentials<ForkWorkspaceResult>(
      `/api/workspaces/${encodeURIComponent(workspaceId)}/fork`, 'POST', options,
    ),
    listDetachedPrivateDrafts: async (signal?: AbortSignal) => {
      const result = await jsonWithCredentials<{ drafts: DetachedPrivateDraft[] }>('/api/private-drafts/detached', 'GET', undefined, signal);
      return result.drafts ?? [];
    },
    exportDetachedPrivateDraft: (draftId: string) => jsonWithCredentials<Record<string, unknown>>(
      `/api/private-drafts/detached/${encodeURIComponent(draftId)}/export`, 'POST', { format: 'json' },
    ),
    loginPassword: (username: string, password: string) =>
      json<AuthSession>('/api/auth/login', 'POST', { username, password }),
    registerPassword: (username: string, password: string) =>
      json<AuthSession>('/api/auth/register', 'POST', { username, password }),
    getAuthConfig: async () => validateAuthConfigResponse(await json<unknown>('/api/auth/config')) as StandaloneAuthConfig,
    changePassword: (currentPassword: string, newPassword: string) =>
      json<{ ok: boolean }>('/api/auth/change-password', 'POST', { currentPassword, newPassword }),
    listMcpTokens: () => json<{ tokens: McpTokenSummary[] }>('/api/mcp/tokens'),
    createMcpToken: (input: { scope: string; workspaceId?: string; expiresAt?: number }) =>
      json<McpCreatedToken>('/api/mcp/tokens', 'POST', input),
    revokeMcpToken: (tokenHash: string) =>
      json<{ revoked: boolean }>(`/api/mcp/tokens/${encodeURIComponent(tokenHash)}`, 'DELETE'),
    getMe: () => json<{ accountId: string; username: string }>('/api/auth/me'),
    logout: () => json<{ ok: boolean }>('/api/auth/logout', 'POST'),
    getPhoneAuthConfig: (basePath: string) => json<PhoneAuthConfig>(phoneAuthPath(basePath, 'config')),
    sendPhoneCode: (basePath: string, payload: { phone: string; captcha_verify_param?: string }) =>
      json<{ ok?: boolean }>(phoneAuthPath(basePath, 'sms/send'), 'POST', payload),
    verifyPhoneCode: (basePath: string, payload: PhoneAuthDevice & { code: string }) =>
      json<AuthSession>(phoneAuthPath(basePath, 'verify-code'), 'POST', payload),
    fallbackPasswordLogin: (basePath: string, payload: PhoneAuthDevice & { password: string }) =>
      json<AuthSession>(phoneAuthPath(basePath, 'fallback-login'), 'POST', payload),
    tokenLogin: (basePath: string, payload: { token: string }) =>
      json<AuthSession>(phoneAuthPath(basePath, 'token-login'), 'POST', payload),
    listDocuments: <D extends { id: string }, F extends { id: string }>() =>
      json<{ documents: D[]; folders: F[] }>('/api/documents'),
    putDocument: <T extends { id: string }>(document: T) =>
      json<{ cursor: number }>(`/api/documents/${encodeURIComponent(document.id)}`, 'PUT', document),
    putFolder: <T extends { id: string }>(folder: T) =>
      json<{ cursor: number }>(`/api/folders/${encodeURIComponent(folder.id)}`, 'PUT', folder),
    checkBlobs: (hashes: string[], signal?: AbortSignal) =>
      json<{ present: string[]; missing: string[] }>('/api/blobs/check', 'POST', { hashes }, signal),
    putBlob: (sha256: string, blob: Blob) =>
      request(`/api/blobs/${encodeURIComponent(sha256)}`, {
        method: 'PUT', headers: { 'Content-Type': 'application/octet-stream' }, body: blob,
      }),
    getBlob: (sha256: string) => downloadBlob(sha256),
    getBlobWithProgress,
    downloadBlob,
    headBlob,
    getBlobUrl,
    getBlobRange,
    createBlobRangeReader,
    presignBlobUpload: (sha256: string, body: {
      size: number; content_type: string; content_md5?: string; multipart_threshold: number;
      supports_unsigned_multipart?: boolean;
    }, signal?: AbortSignal) =>
      json<BlobUploadPlan>(`/api/blobs/${encodeURIComponent(sha256)}/presign-upload`, 'POST', body, signal),
    putSignedBlob,
    commitBlob: (sha256: string, body: BlobCommit, signal?: AbortSignal) =>
      json<{ status: 'ok'; sha256: string; stored: boolean }>(
        `/api/blobs/${encodeURIComponent(sha256)}/commit`, 'POST', body, signal, null),
    initBlobUpload: (body: BlobUploadRequest, signal?: AbortSignal) =>
      json<BlobUploadSession>('/api/blobs/uploads', 'POST', body, signal),
    putBlobChunk: async (uploadId: string, index: number, chunk: Blob,
      onProgress?: (loaded: number, total: number) => void, signal?: AbortSignal) => {
      const path = `/api/blobs/uploads/${encodeURIComponent(uploadId)}/chunks/${index}`;
      const response = await putBlobBytes(path, chunk, onProgress, signal);
      return parseApiJsonResponse<{ uploadId: string; index: number; size: number; uploadedChunks: number[] }>(response, `${base}${path}`);
    },
    completeBlobUpload: (uploadId: string, signal?: AbortSignal) =>
      // Completion can assemble and hash the entire large upload on the server.
      json<{ sha256: string; stored: boolean; size: number }>(`/api/blobs/uploads/${encodeURIComponent(uploadId)}/complete`, 'POST', undefined, signal, null),
    putBlobWithProgress: (sha256: string, blob: Blob, onProgress?: (loaded: number, total: number) => void, signal?: AbortSignal) =>
      putBlobBytes(`/api/blobs/${encodeURIComponent(sha256)}`, blob, onProgress, signal),
    pushKeepalive: (body: string) => request('/api/sync/ops', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body, keepalive: true,
    }),
    pushOperations: (operations: SyncOperation[], sessionState?: RemoteSessionState, signal?: AbortSignal) =>
      json<unknown>('/api/sync/ops', 'POST', { operations, sessionState }, signal, null, 'push').then((value) =>
        validateSyncOpsPushResponse<{ cursors: number[]; sessionState?: RemoteSessionState }>(value)),
    pullOperations: (since: number, signal?: AbortSignal, until?: number, workspaceId?: string) => {
      const params = new URLSearchParams({ since: String(since), limit: '1000' });
      if (until !== undefined) params.set('until', String(until));
      if (workspaceId !== undefined) params.set('workspaceId', workspaceId);
      return json<{ operations: RemoteOperation[]; cursor: number; hasMore: boolean; sessionState?: RemoteSessionState }>(
        `/api/sync/ops?${params}`, 'GET', undefined, signal, null,
      ).then((value) => validateSyncOpsPullResponse<{ operations: RemoteOperation[]; cursor: number; hasMore: boolean; sessionState?: RemoteSessionState }>(value)).then((response) => Array.isArray(response.operations)
        ? { ...response, operations: response.operations.map(decodeRemoteOperation) } : response);
    },
    cursorWindow: (signal?: AbortSignal) =>
      json<unknown>('/api/sync/cursor-window', 'GET', undefined, signal, null).then(validateCursorWindowResponse),
    bootstrapMetadata: (signal?: AbortSignal) =>
      json<MetadataBootstrapResponse>('/api/sync/bootstrap-metadata', 'GET', undefined, signal, null),
    async pullWorkspaceBaseline(workspaceId: string, signal?: AbortSignal): Promise<WorkspaceSnapshotBootstrap | undefined> {
      const path = `/api/sync/workspace/${encodeURIComponent(workspaceId)}`;
      try {
        const meta = await json<WorkspaceSnapshotMeta>(`${path}?mode=meta`, 'GET', undefined, signal);
        if (meta.snapshot_available !== true) return;
        const { snapshot_cursor: cursor, head_cursor: head, download_url: url } = meta;
        if (!Number.isSafeInteger(cursor) || cursor < 0 || !Number.isSafeInteger(head) || head < cursor) return;
        const payload = await withRequestTimeout(signal, async (downloadSignal) => {
          // Only the API's relative download route needs the account token.
          const response = url.startsWith(`${path}/snapshots/`)
            ? await request(url, { signal: downloadSignal })
            : await fetch(url, {
              signal: downloadSignal, credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer',
            });
          if (!response.ok) throw new SyncHttpError(response.status, '工作区快照下载失败');
          return decodeWorkspaceSnapshot(response, meta.checksum_sha256);
        }, idleTimeoutMs);
        signal?.throwIfAborted();
        const envelope: WorkspaceSnapshotBootstrap = {
          mode: 'snapshot', workspaceId, documentIds: payload.documentIds, cursor: head, snapshot: { cursor, payload },
        };
        validateWorkspaceResponse(envelope, workspaceId);
        if (payload.cursor !== cursor || !payload.documentIds.includes(workspaceId)) return;
        return envelope;
      } catch {
        signal?.throwIfAborted();
        // Older servers and unavailable or invalid snapshots use the streaming bootstrap.
        return undefined;
      }
    },
    pullWorkspace: async (workspaceId: string, signal?: AbortSignal, snapshotFirst = false) => {
      const params = snapshotFirst ? '?mode=snapshot' : '';
      const envelope = await json<WorkspaceBootstrapResponse>(
        `/api/sync/workspace/${encodeURIComponent(workspaceId)}${params}`, 'GET', undefined, signal, null,
      );
      validateWorkspaceResponse(envelope, workspaceId);
      return envelope;
    },
    async *streamWorkspace(workspaceId: string, options: WorkspaceStreamOptions = {}): AsyncGenerator<WorkspaceStreamEvent> {
      const { focusTarget, cold = false, batchSize = 400, signal } = options;
      const params = new URLSearchParams();
      if (focusTarget !== undefined) params.set('focusTarget', focusTarget);
      params.set('cold', String(cold));
      params.set('batchSize', String(batchSize));
      const requestId = randomUuid();
      const startedAt = Date.now();
      const controller = new AbortController();
      let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
      const abort = (reason: unknown) => {
        controller.abort(reason);
        void reader?.cancel().catch(() => undefined);
      };
      const forwardAbort = () => abort(signal?.reason);
      signal?.throwIfAborted();
      signal?.addEventListener('abort', forwardAbort, { once: true });
      const read = async <T>(next: () => Promise<T>): Promise<T> => {
        controller.signal.throwIfAborted();
        const timer = setTimeout(() => abort(new SyncStallError('pull', Date.now() - startedAt, requestId)), idleTimeoutMs);
        try {
          const result = await next();
          controller.signal.throwIfAborted();
          return result;
        } catch (error) {
          controller.signal.throwIfAborted();
          throw error;
        } finally { clearTimeout(timer); }
      };
      function* parseLines(lines: string[]): Generator<WorkspaceStreamEvent> {
        for (const line of lines) {
          controller.signal.throwIfAborted();
          if (line.trim()) yield decodeWorkspaceStreamEvent(JSON.parse(line) as WorkspaceStreamEvent);
        }
      }
      try {
        const response = await read(() => request(`/api/sync/workspace/${encodeURIComponent(workspaceId)}/stream?${params}`, {
          method: 'GET', signal: controller.signal,
          headers: { Accept: 'application/x-ndjson', 'X-Client-Request-Id': requestId },
        }));
        reader = response.body?.getReader();
        if (!reader) {
          yield* parseLines((await read(() => response.text())).split('\n'));
          return;
        }
        const streamReader = reader;
        const decoder = new TextDecoder();
        let buffered = '';
        for (;;) {
          const { done, value } = await read(() => streamReader.read());
          if (done) break;
          const lines = (buffered + decoder.decode(value, { stream: true })).split('\n');
          buffered = lines.pop()!;
          yield* parseLines(lines);
        }
        yield* parseLines([buffered + decoder.decode()]);
      } finally {
        signal?.removeEventListener('abort', forwardAbort);
        void reader?.cancel().catch(() => undefined);
        reader?.releaseLock();
      }
    },
    async getSessionState(): Promise<RemoteSessionState | null> {
      try {
        const result = await json<{ sessionState: RemoteSessionState | null }>(
          '/api/sync/session', 'GET', undefined, undefined, SESSION_STATE_TIMEOUT_MS,
        );
        return result.sessionState ?? null;
      } catch (error) {
        if (!isMissingSyncEndpoint(error)) throw error;
        return null;
      }
    },
    async putSessionState(state: RemoteSessionState, onUnsupported?: () => Promise<void>, deadline?: AbortSignal): Promise<void> {
      try {
        await withRequestTimeout(deadline, (signal) => request('/api/sync/session', {
          method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(state), signal,
        }));
      } catch (error) {
        if (!isMissingSyncEndpoint(error)) throw error;
        await onUnsupported?.();
      }
    },
    saveSnapshot: async <State>(documentId: string, snapshot: { id?: string; createdAt?: number; state: State }, signal?: AbortSignal) => {
      const encoded = await encodeSnapshotBody(snapshot);
      return withRequestTimeout(signal, async (requestSignal) => {
        const path = `/api/documents/${encodeURIComponent(documentId)}/snapshots`;
        const response = await request(
          path,
          { method: 'POST', headers: encoded.headers, body: encoded.body, signal: requestSignal },
        );
        return parseApiJsonResponse<SyncSnapshot<State>>(response, `${base}${path}`);
      }, SNAPSHOT_UPLOAD_TIMEOUT_MS);
    },
    listSnapshots: <State>(documentId: string) =>
      json<{ snapshots: Array<SyncSnapshot<State>> }>(`/api/documents/${encodeURIComponent(documentId)}/snapshots`),
    listDiskSnapshots: (workspaceId?: string) => json<{ snapshots: DiskSnapshotMetadata[] }>(diskSnapshotsPath(workspaceId)),
    createDiskSnapshot: (snapshot: DiskSnapshotInput) => json<DiskSnapshotMetadata>('/api/snapshots', 'POST', snapshot),
    getDiskSnapshot: (snapshotId: string, workspaceId?: string) => json<DiskSnapshot>(diskSnapshotsPath(workspaceId, snapshotId)),
    deleteDiskSnapshot: (snapshotId: string, workspaceId?: string) =>
      json<{ deleted: true; id: string }>(diskSnapshotsPath(workspaceId, snapshotId), 'DELETE'),
  };
}

function responseError(status: number, body: unknown, clientRequestId?: string, notifyQuota = true,
  headerCode?: string, retryAfterHeader?: string | null): SyncHttpError {
  const detail = body && typeof body === 'object' && 'detail' in body ? body.detail : undefined;
  const record = body && typeof body === 'object' ? body as Record<string, unknown> : undefined;
  const detailRecord = detail && typeof detail === 'object' ? detail as Record<string, unknown> : undefined;
  const quota = { ...record, ...detailRecord };
  if (status === 413 && (quota.code === 'QUOTA_EXCEEDED' || quota.code === 'FILE_TOO_LARGE')) {
    const error = new CloudQuotaError({ ...quota, detail: typeof detail === 'string' ? detail
      : firstString(detailRecord?.detail, detailRecord?.message, record?.detail, record?.message),
    actionUrl: firstString(detailRecord?.action_url, detailRecord?.actionUrl, record?.action_url, record?.actionUrl),
    actionLabel: firstString(detailRecord?.action_label, detailRecord?.actionLabel, record?.action_label, record?.actionLabel),
    } as unknown as CloudQuotaDetails,
    parseRetryAfter(retryAfterHeader));
    if (notifyQuota) emitCloudQuotaNotice(error);
    return error;
  }
  const rawConflict = record?.conflict ?? detailRecord;
  const conflictRecord = rawConflict && typeof rawConflict === 'object' ? rawConflict as Record<string, unknown> : undefined;
  const conflict = conflictRecord ? { code: String(conflictRecord.conflictType ?? conflictRecord.code ?? record?.code ?? 'conflict'),
    opId: typeof conflictRecord.opId === 'string' ? conflictRecord.opId : undefined,
    collection: typeof conflictRecord.collection === 'string' ? conflictRecord.collection : undefined } : undefined;
  const detailText = firstString(typeof detail === 'string' ? detail : undefined,
    detailRecord?.detail, detailRecord?.message, record?.detail, record?.message,
    typeof detailRecord?.code === 'string' ? detailRecord.code : undefined);
  const code = typeof detailRecord?.code === 'string' ? detailRecord.code
    : typeof record?.code === 'string' ? record.code : headerCode;
  const oldest = Number(record?.oldestRetainedCursor ?? detailRecord?.oldestRetainedCursor);
  const head = Number(record?.headCursor ?? detailRecord?.headCursor);
  const windowSource = record?.oldestRetainedCursor ?? detailRecord?.oldestRetainedCursor;
  const window = Number.isSafeInteger(oldest) && Number.isSafeInteger(head) &&
    windowSource !== undefined ? { oldestRetainedCursor: oldest, headCursor: head } : undefined;
  return new SyncHttpError(status, detailText,
      Array.isArray(detail) ? detail : undefined, conflict,
      typeof record?.clientRequestId === 'string' ? record.clientRequestId : clientRequestId, window, code,
      firstString(detailRecord?.action_url, detailRecord?.actionUrl, record?.action_url, record?.actionUrl),
      firstString(detailRecord?.action_label, detailRecord?.actionLabel, record?.action_label, record?.actionLabel),
      parseRetryAfter(retryAfterHeader));
}

function firstString(...values: unknown[]): string | undefined {
  return values.find((value): value is string => typeof value === 'string' && value.trim().length > 0);
}

export function parseRetryAfter(value: string | null | undefined, now = Date.now()): number | undefined {
  if (!value?.trim()) return undefined;
  if (/^\d+$/.test(value.trim())) return Number(value.trim()) * 1000;
  const timestamp = Date.parse(value);
  return Number.isNaN(timestamp) ? undefined : Math.max(0, timestamp - now);
}

function parseByteLength(value: string | null): number | null {
  const size = value && /^\d+$/.test(value) ? Number(value) : NaN;
  return Number.isSafeInteger(size) ? size : null;
}
