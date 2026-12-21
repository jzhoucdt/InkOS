/**
 * 共享工具：参数解析、统计汇总、环境元信息、结果落盘。
 *
 * 本模块仅服务于 v0.2.6-A 性能基准采集，不引用任何 `src/` 产品实现。
 * 所有脚本均可在任意 worktree 下用同一命令复跑：
 *   node scripts/perf/<script>.mjs --sizes 1e4,5e4,1e5 --out bench/results/xxx.json
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

/** 解析 `1e4 / 5e4 / 10000` 形式的尺寸字符串。 */
export function parseSize(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) throw new Error(`非法尺寸: ${value}`);
  return Math.round(n);
}

/** 解析 `--sizes 1e4,5e4,1e5`。 */
export function parseSizes(value) {
  if (!value) return [10_000, 50_000, 100_000];
  return value.split(',').map((part) => parseSize(part.trim()));
}

/**
 * 解析命令行参数。
 * 支持 `--key value`、`--key=value`、布尔开关 `--flag`。
 */
export function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith('--')) continue;
    const eq = token.indexOf('=');
    if (eq >= 0) {
      args[token.slice(2, eq)] = token.slice(eq + 1);
    } else {
      const key = token.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) {
        args[key] = true;
      } else {
        args[key] = next;
        i += 1;
      }
    }
  }
  return args;
}

/** 取样本的 p 分位数（p ∈ (0,1]，线性插值近似）。 */
export function percentile(samples, p) {
  if (samples.length === 0) return null;
  const sorted = [...samples].sort((a, b) => a - b);
  if (sorted.length === 1) return sorted[0];
  const rank = (sorted.length - 1) * p;
  const lo = Math.floor(rank);
  const hi = Math.ceil(rank);
  if (lo === hi) return sorted[lo];
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (rank - lo);
}

/** 一组耗时样本的汇总统计（毫秒）。 */
export function summarize(samples) {
  const values = samples.map((s) => Number(s));
  if (values.length === 0) {
    return { count: 0, mean: null, p50: null, p95: null, max: null, min: null };
  }
  const mean = values.reduce((a, b) => a + b, 0) / values.length;
  return {
    count: values.length,
    mean: Number(mean.toFixed(3)),
    p50: Number(percentile(values, 0.5).toFixed(3)),
    p95: Number(percentile(values, 0.95).toFixed(3)),
    max: Number(Math.max(...values).toFixed(3)),
    min: Number(Math.min(...values).toFixed(3)),
  };
}

/** 高精度计时（毫秒）。 */
export function timeMs(fn) {
  const start = process.hrtime.bigint();
  const result = fn();
  const elapsed = Number(process.hrtime.bigint() - start) / 1e6;
  return { elapsed, result };
}

function git(args) {
  try {
    return execFileSync('git', args, { cwd: REPO_ROOT, encoding: 'utf8' }).trim();
  } catch {
    return null;
  }
}

/** 采集运行环境元信息，写入报告 JSON 便于跨 worktree 对比。 */
export function repoMeta() {
  return {
    timestamp: new Date().toISOString(),
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    cwd: process.cwd(),
    repoRoot: REPO_ROOT,
    commit: git(['rev-parse', 'HEAD']),
    branch: git(['rev-parse', '--abbrev-ref', 'HEAD']),
    tag: git(['describe', '--tags', '--exact-match', 'HEAD']),
    baselineTag: 'v0.2.5',
  };
}

/** 写结果 JSON（自动建目录）。 */
export function writeJson(outPath, report) {
  const resolved = resolve(REPO_ROOT, outPath);
  mkdirSync(dirname(resolved), { recursive: true });
  writeFileSync(resolved, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  return resolved;
}

/** 确定性 id（基准数据不需要真随机，避免每次跑结果不可比）。 */
let counter = 0;
export function makeId(prefix) {
  counter += 1;
  return `${prefix}-${String(counter).padStart(10, '0')}`;
}

/** 字节数格式化（仅用于报告展示）。 */
export function formatBytes(bytes) {
  if (bytes == null) return 'n/a';
  const units = ['B', 'KB', 'MB', 'GB'];
  let v = bytes;
  let u = 0;
  while (v >= 1024 && u < units.length - 1) {
    v /= 1024;
    u += 1;
  }
  return `${v.toFixed(1)} ${units[u]}`;
}
