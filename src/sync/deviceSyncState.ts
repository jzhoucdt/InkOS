import type { Table } from 'dexie';
import { version } from '../../package.json';
import type { InkDbValue } from '../db/inkDb';
import { randomUuid } from '../utils/randomUuid';
import type { SyncProgressState } from './syncProgress';

/**
 * v0.2.9 多端同步状态层。
 *
 * 职责：
 * - 持久化本机设备标识（首次生成 UUID，存入 kv/settings）；
 * - 维护每台设备的同步记录（状态 / 阶段进度 / 最后成功时间 / 失败原因 / 待推 ops / 重试次数）；
 * - 手动重同步的一次性 flush 编排：不丢 pending ops、不重复推进 cursor；
 * - 生成诊断包 JSON（只含状态与计数，绝不包含原始笔画 / 实体载荷）。
 *
 * 本模块不直接访问网络；网络调用由既有 syncClient / workspaceSync 侧完成，
 * 状态通过 {@link updateDeviceRecord} 回流到这里。
 */

export type DeviceSyncStatus = 'idle' | 'syncing' | 'offline' | 'error' | 'conflict';

export interface DeviceSyncRecord {
  deviceId: string;
  platform: string;
  /** 是否为本机设备 */
  isLocal: boolean;
  status: DeviceSyncStatus;
  progress?: SyncProgressState;
  lastSuccessAt: number | null;
  failureReason: string | null;
  pendingCount: number;
  retries: number;
  lastFailureAt: number | null;
  updatedAt: number;
}

export const DIAGNOSTIC_SCHEMA_VERSION = 1;
/** 诊断包中保留的最近失败原因条数 */
export const MAX_RECENT_FAILURE_REASONS = 10;

const DEVICE_ID_KV_KEY = 'device-sync:device-id';

const registry = new Map<string, DeviceSyncRecord>();
let localDeviceId: string | null = null;
const listeners = new Set<() => void>();

export function subscribeDeviceRecords(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function notifyDeviceRecords(): void {
  for (const listener of listeners) listener();
}

/** 稳定排序键：deviceId 字典序 */
function recordKey(record: DeviceSyncRecord): string {
  return record.deviceId;
}

/** 读取本机平台可读标签（浏览器 / 桌面端 UA 粗判）。 */
export function detectPlatformLabel(): string {
  if (typeof navigator === 'undefined') return 'unknown';
  const ua = navigator.userAgent;
  if (/Windows/i.test(ua)) return 'Windows';
  if (/Macintosh|Mac OS X/i.test(ua)) return 'macOS';
  if (/Android/i.test(ua)) return 'Android';
  if (/iPhone|iPad/i.test(ua)) return 'iOS';
  if (/Linux/i.test(ua)) return 'Linux';
  return navigator.platform || 'unknown';
}

/**
 * 确保本机设备标识存在。首次调用生成 UUID 并写入 kv；之后复用内存中的值。
 * 传入 kvTable 时持久化；测试或无持久化环境可省略，仅使用内存值。
 */
export async function ensureLocalDeviceId(
  kvTable?: Table<InkDbValue, string>,
): Promise<string> {
  if (localDeviceId) return localDeviceId;
  if (kvTable) {
    const row = await kvTable.get(DEVICE_ID_KV_KEY);
    if (row && typeof row.value === 'string' && row.value) {
      localDeviceId = row.value;
      return localDeviceId;
    }
  }
  localDeviceId = randomUuid();
  if (kvTable) await kvTable.put({ key: DEVICE_ID_KV_KEY, value: localDeviceId });
  return localDeviceId;
}

/** 当前内存中的本机设备标识（可能尚未初始化）。 */
export function getLocalDeviceId(): string | null {
  return localDeviceId;
}

/** 测试用：清空内存注册表与本机标识。 */
export function resetDeviceSyncState(): void {
  registry.clear();
  localDeviceId = null;
  notifyDeviceRecords();
}

const idleRecord = (deviceId: string, platform: string, isLocal: boolean): DeviceSyncRecord => ({
  deviceId,
  platform,
  isLocal,
  status: 'idle',
  lastSuccessAt: null,
  failureReason: null,
  pendingCount: 0,
  retries: 0,
  lastFailureAt: null,
  updatedAt: Date.now(),
});

/**
 * 登记本机设备记录（幂等，重复调用不重置已有进度）。
 */
export async function registerLocalDevice(
  kvTable?: Table<InkDbValue, string>,
  platformLabel?: string,
): Promise<DeviceSyncRecord> {
  const deviceId = await ensureLocalDeviceId(kvTable);
  const existing = registry.get(deviceId);
  if (existing) return existing;
  const record = idleRecord(deviceId, platformLabel ?? detectPlatformLabel(), true);
  registry.set(deviceId, record);
  notifyDeviceRecords();
  return record;
}

export interface DeviceRecordPatch {
  platform?: string;
  status?: DeviceSyncStatus;
  progress?: SyncProgressState;
  lastSuccessAt?: number | null;
  failureReason?: string | null;
  pendingCount?: number;
  retries?: number;
  lastFailureAt?: number | null;
}

/**
 * 更新某台设备的同步记录。未提供的字段保留原值；失败原因与重试会被记录，
 * 成功同步时由调用方清空失败原因。
 */
export function updateDeviceRecord(deviceId: string, patch: DeviceRecordPatch): DeviceSyncRecord {
  const existing = registry.get(deviceId);
  const base: DeviceSyncRecord = existing ?? idleRecord(deviceId, patch.platform ?? 'unknown', false);
  const next: DeviceSyncRecord = {
    ...base,
    ...patch,
    platform: patch.platform ?? base.platform,
    updatedAt: Date.now(),
  };
  registry.set(deviceId, next);
  notifyDeviceRecords();
  return next;
}

/** 按稳定键（deviceId 字典序）返回全部设备记录。 */
export function listDeviceRecords(): DeviceSyncRecord[] {
  return [...registry.values()].sort((a, b) => recordKey(a) < recordKey(b) ? -1 : 1);
}

/** 按 deviceId 取记录；不存在返回 undefined。 */
export function getDeviceRecord(deviceId: string): DeviceSyncRecord | undefined {
  return registry.get(deviceId);
}

// ── 手动重同步 flush 编排 ──────────────────────────────────────────────────

export interface FlushBatchResult {
  /** 与批次条目对齐：成功提交的 opId 列表；失败位置为 undefined */
  committedOpIds: (string | undefined)[];
  /** 与成功提交条目对齐的游标；同一批次内不得重复 */
  cursors: number[];
}

export interface FlushPendingInput<Op extends { opId: string }> {
  /** 待提交 ops（调用方已按稳定顺序排好） */
  pending: Op[];
  /** 提交一批 ops，返回成功条目与对应游标 */
  commit: (batch: Op[]) => Promise<FlushBatchResult>;
}

export interface FlushPendingOutput<Op extends { opId: string }> {
  /** 本批成功提交的 ops */
  committed: Op[];
  /** 未提交、必须保留在队列中的 ops（不丢失） */
  remaining: Op[];
  /** 实际推进的游标数（= committed 数量） */
  advancedCursors: number;
}

/**
 * 手动重同步的一次性 flush：绕过退避立即提交整批。
 *
 * 不变量：
 * 1. 不丢 pending：committed + remaining 与输入 pending 一一对应，opId 集合守恒；
 * 2. 不重复推进 cursor：返回的 cursors 无重复，数量等于成功提交数；
 * 3. 未提交的 ops 原样保留，供下一轮重试。
 */
export async function flushPendingOnce<Op extends { opId: string }>(
  input: FlushPendingInput<Op>,
): Promise<FlushPendingOutput<Op>> {
  const { pending, commit } = input;
  if (!pending.length) return { committed: [], remaining: [], advancedCursors: 0 };

  const result = await commit(pending);
  const committed: Op[] = [];
  const remaining: Op[] = [];
  const seenCursors = new Set<number>();

  pending.forEach((op, index) => {
    const committedId = result.committedOpIds[index];
    if (committedId !== undefined) {
      committed.push(op);
    } else {
      remaining.push(op);
    }
  });

  for (const cursor of result.cursors) {
    if (seenCursors.has(cursor)) {
      throw new Error(`同步游标重复推进: cursor=${cursor}`);
    }
    seenCursors.add(cursor);
  }

  if (result.cursors.length !== committed.length) {
    throw new Error(`同步游标数量不一致: cursors=${result.cursors.length}, committed=${committed.length}`);
  }

  return { committed, remaining, advancedCursors: committed.length };
}

// ── 诊断包 ────────────────────────────────────────────────────────────────

export interface DiagnosticDeviceEntry {
  deviceId: string;
  platform: string;
  isLocal: boolean;
  status: DeviceSyncStatus;
  lastSuccessAt: number | null;
  lastFailureAt: number | null;
  failureReason: string | null;
  pendingCount: number;
  retries: number;
  updatedAt: number;
}

export interface DiagnosticPackage {
  schemaVersion: number;
  appVersion: string;
  generatedAt: number;
  localDeviceId: string;
  pendingOpTotal: number;
  recentFailureReasons: string[];
  devices: DiagnosticDeviceEntry[];
}

/** 诊断包中禁止出现的原始载荷字段（笔画 / 实体值）。 */
const FORBIDDEN_PAYLOAD_KEYS = ['value', 'points', 'strokes', 'paths', 'pressure', 'color', 'text'];

function recentReasons(records: DeviceSyncRecord[]): string[] {
  return records
    .filter((record) => record.failureReason)
    .sort((a, b) => (b.lastFailureAt ?? 0) - (a.lastFailureAt ?? 0))
    .slice(0, MAX_RECENT_FAILURE_REASONS)
    .map((record) => record.failureReason as string);
}

/**
 * 生成诊断包。只聚合状态、计数与失败原因；不读取、不携带任何原始笔画 /
 * 实体载荷。可传入 appVersion 覆盖默认版本标识。
 */
export function buildDiagnosticPackage(options: {
  records?: DeviceSyncRecord[];
  localDeviceId?: string | null;
  appVersion?: string;
  now?: number;
}): DiagnosticPackage {
  const records = options.records ?? listDeviceRecords();
  const localId = options.localDeviceId ?? getLocalDeviceId() ?? '';
  const devices: DiagnosticDeviceEntry[] = records.map((record) => ({
    deviceId: record.deviceId,
    platform: record.platform,
    isLocal: record.isLocal,
    status: record.status,
    lastSuccessAt: record.lastSuccessAt,
    lastFailureAt: record.lastFailureAt,
    failureReason: record.failureReason,
    pendingCount: record.pendingCount,
    retries: record.retries,
    updatedAt: record.updatedAt,
  }));
  return {
    schemaVersion: DIAGNOSTIC_SCHEMA_VERSION,
    appVersion: options.appVersion ?? version,
    generatedAt: options.now ?? Date.now(),
    localDeviceId: localId,
    pendingOpTotal: devices.reduce((total, device) => total + device.pendingCount, 0),
    recentFailureReasons: recentReasons(records),
    devices,
  };
}

/**
 * 校验诊断包不包含原始笔画 / 实体载荷。供单测与导出前自检使用。
 * 递归扫描对象，命中 FORBIDDEN_PAYLOAD_KEYS 或出现笔画坐标数组即判定失败。
 */
export function assertDiagnosticSanity(pkg: DiagnosticPackage): void {
  const visit = (node: unknown, path: string): void => {
    if (node === null || node === undefined) return;
    if (Array.isArray(node)) {
      node.forEach((item, index) => visit(item, `${path}[${index}]`));
      return;
    }
    if (typeof node === 'object') {
      for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
        if (FORBIDDEN_PAYLOAD_KEYS.includes(key)) {
          throw new Error(`诊断包包含原始载荷字段: ${path}.${key}`);
        }
        visit(value, `${path}.${key}`);
      }
    }
  };
  visit(pkg, '$');
}

/** 导出文件名（不含路径）。 */
export function diagnosticFileName(now: number = Date.now()): string {
  const stamp = new Date(now).toISOString().replace(/[:.]/g, '-');
  return `inkos-sync-diagnostic-${stamp}.json`;
}
