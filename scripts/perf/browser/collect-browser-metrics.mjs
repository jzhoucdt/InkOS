/**
 * 真机浏览器帧指标采集器（headless Chrome + CDP，仅用 Node 内置能力，无新增依赖）。
 *
 * 背景：`perf-harness.html` 在 Node 侧无法测得 frame / longtask / TTI / 浏览器堆；
 * 本采集器通过 Chrome DevTools Protocol 驱动本机 headless Chrome 打开 harness，
 * 免点击自动跑批，取回 `window.__perfResults` 并汇总落盘。
 *
 * 采集口径（与 harness 内判定一致）：
 *  - frame p50/p95：PerformanceObserver(type=`frame`) 的帧耗时（ms）；
 *  - long task：PerformanceObserver(type=`longtask`) 的次数与最长时长（ms）；
 *  - TTI：harness 内从启动到两帧 rAF + 300ms 主线程静置的首时刻（粗略首帧可用时间）；
 *  - heap 峰值：`performance.memory.usedJSHeapSize` 采样最大值（Chromium 专属）。
 *
 * 说明：headless 与有头 Chrome 的合成/光栅管线存在差异；数字用于版本间相对对比，
 * 不等同真机有头浏览器绝对性能。拿不到的指标标 `collected: false` + 原因，不编数字。
 *
 * CLI:
 *   node scripts/perf/browser/collect-browser-metrics.mjs \
 *     --sizes 1e4,5e4,1e5 --iterations 3 \
 *     --out bench/results/frontend-browser.json
 *
 * 可选：--chrome <chrome.exe 路径>、--timeout-ms 60000
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  parseArgs, parseSizes, repoMeta, writeJson,
} from '../common.mjs';

const REPO_ROOT = resolve(join(dirname(fileURLToPath(import.meta.url)), '../../..'));
const HARNESS = resolve(REPO_ROOT, 'scripts/perf/browser/perf-harness.html');

const COMMON_CHROME = [
  process.env.CHROME_PATH,
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  `${process.env.LOCALAPPDATA}\\Google\\Chrome\\Application\\chrome.exe`,
].filter(Boolean);

function locateChrome() {
  for (const candidate of COMMON_CHROME) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** 启动一个 headless Chrome 实例，返回 { proc, port, version }。 */
function launchChrome(chromePath, profileDir) {
  const args = [
    '--headless=new',
    '--remote-debugging-port=0',
    `--user-data-dir=${profileDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-gpu',
    '--enable-precise-memory-info',
    '--window-size=1800,1200',
    '--hide-scrollbars',
    'about:blank',
  ];
  const proc = spawn(chromePath, args, { stdio: 'ignore', detached: false });
  return proc;
}

async function readDebugPort(profileDir, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const file = join(profileDir, 'DevToolsActivePort');
    if (existsSync(file)) {
      const line = readFileSync(file, 'utf8').split('\n')[0].trim();
      if (line) return Number(line);
    }
    await sleep(100);
  }
  throw new Error('等待 Chrome DevToolsActivePort 超时（headless Chrome 未就绪）');
}

/** 一个最小 CDP 会话：命令-响应配对。 */
class CdpSession {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.id = 0;
    this.pending = new Map();
    this.ready = new Promise((resolve, reject) => {
      this.ws.onopen = () => resolve();
      this.ws.onerror = (err) => reject(err);
    });
    this.ws.onmessage = (event) => {
      const msg = JSON.parse(event.data);
      if (msg.id && this.pending.has(msg.id)) {
        this.pending.get(msg.id)(msg);
        this.pending.delete(msg.id);
      }
    };
  }

  async call(method, params = {}) {
    await this.ready;
    const myId = (this.id += 1);
    return new Promise((resolve, reject) => {
      this.pending.set(myId, (msg) => (msg.error ? reject(new Error(`${method}: ${JSON.stringify(msg.error)}`)) : resolve(msg.result)));
      this.ws.send(JSON.stringify({ id: myId, method, params }));
    });
  }

  close() {
    try { this.ws.close(); } catch { /* 忽略 */ }
  }
}

/** 跑一次 harness，取回 __perfResults；失败时抛出带上下文的错误。 */
async function runOnce(chromePath, size, timeoutMs) {
  const profileDir = mkdtempSync(join(tmpdir(), 'inkos-perf-chrome-'));
  let proc;
  try {
    proc = launchChrome(chromePath, profileDir);
    const port = await readDebugPort(profileDir, timeoutMs);
    const versionRes = await fetch(`http://127.0.0.1:${port}/json/version`);
    const version = (await versionRes.json()).Browser ?? null;
    const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
    const page = list.find((t) => t.type === 'page');
    if (!page) throw new Error('CDP 未找到 page target');

    const session = new CdpSession(page.webSocketDebuggerUrl);
    await session.call('Page.enable');
    await session.call('Runtime.enable');

    const harnessUrl = `${pathToFileURL(HARNESS).href}?autostart=1&size=${size}`;
    await session.call('Page.navigate', { url: harnessUrl });

    const deadline = Date.now() + timeoutMs;
    let evaluated = null;
    let pageError = null;
    while (Date.now() < deadline) {
      const res = await session.call('Runtime.evaluate', {
        expression: 'JSON.stringify({r: window.__perfResults, e: window.__perfError})',
        returnByValue: true,
      });
      const value = res.result?.value;
      if (typeof value === 'string') {
        const parsed = JSON.parse(value);
        if (parsed.r) { evaluated = parsed.r; break; }
        if (parsed.e) { pageError = parsed.e; break; }
      }
      await sleep(100);
    }
    session.close();
    if (pageError) throw new Error(`harness 页内异常: ${pageError}`);
    if (!evaluated) throw new Error('超时未取到 __perfResults（harness 未完成采集）');
    return { result: evaluated, chromeVersion: version };
  } finally {
    if (proc) { try { proc.kill(); } catch { /* 忽略 */ } }
    // Windows 下 Crashpad 小文件在进程退出后短暂占用，清理失败不阻断采集结果。
    try {
      rmSync(profileDir, { recursive: true, force: true });
    } catch {
      await sleep(500);
      try { rmSync(profileDir, { recursive: true, force: true }); } catch { /* 临时目录残留可接受 */ }
    }
  }
}

/** 跨多次运行汇总：保留每次原始值，给均值/中位/最小/最大。 */
function aggregateRuns(runs, pick) {
  const values = runs.map(pick).filter((v) => v != null && Number.isFinite(Number(v)));
  if (values.length === 0) {
    return { collected: false, reason: '本次运行所有样本该字段均为 null（见各 run）' };
  }
  const sorted = [...values].sort((a, b) => a - b);
  const mean = values.reduce((a, b) => a + b, 0) / values.length;
  const median = sorted[Math.floor(sorted.length / 2)];
  return {
    collected: true,
    runs: values.map((v) => Number(v.toFixed(3))),
    mean: Number(mean.toFixed(3)),
    median: Number(median.toFixed(3)),
    min: Number(Math.min(...values).toFixed(3)),
    max: Number(Math.max(...values).toFixed(3)),
  };
}

function summarizeSize(size, runs) {
  return {
    size,
    runs,
    frame: {
      p50Ms: aggregateRuns(runs, (r) => r.frame?.p50Ms),
      p95Ms: aggregateRuns(runs, (r) => r.frame?.p95Ms),
      samplesPerRun: runs.map((r) => r.frame?.samples ?? null),
    },
    longTasks: {
      count: aggregateRuns(runs, (r) => r.longTasks?.count),
      longestMs: aggregateRuns(runs, (r) => r.longTasks?.longestMs),
    },
    tti: { ms: aggregateRuns(runs, (r) => r.tti?.ms) },
    browserHeap: {
      peakUsedBytes: aggregateRuns(runs, (r) => r.browserHeap?.peakUsedBytes),
    },
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const sizes = parseSizes(args.sizes);
  const iterations = Number(args.iterations ?? 3);
  const out = args.out ?? 'bench/results/frontend-browser.json';
  const timeoutMs = Number(args['timeout-ms'] ?? 60_000);
  const chromePath = args.chrome ?? locateChrome();

  if (!chromePath) {
    const note = '未找到本机 Chrome：设置 --chrome <chrome.exe 路径> 后复跑；无法在 Node 内采集真机浏览器指标。';
    const report = { meta: repoMeta(), scope: 'browser', available: false, note };
    writeJson(out, report);
    console.log(note);
    return;
  }

  const bySize = {};
  for (const size of sizes) {
    const runs = [];
    for (let i = 0; i < iterations; i += 1) {
      process.stdout.write(`  size=${size} run=${i + 1}/${iterations} ... `);
      try {
        const { result, chromeVersion } = await runOnce(chromePath, size, timeoutMs);
        runs.push(result);
        console.log(`p50=${result.frame?.p50Ms}ms p95=${result.frame?.p95Ms}ms longTasks=${result.longTasks?.count} tti=${result.tti?.ms}ms`);
        if (!bySize.chromeVersion) bySize.chromeVersion = chromeVersion;
      } catch (error) {
        console.log(`失败: ${error.message}`);
        runs.push({ error: String(error) });
      }
    }
    bySize[size] = summarizeSize(size, runs);
  }

  const report = {
    meta: repoMeta(),
    scope: 'browser',
    available: true,
    chrome: { path: chromePath, version: bySize.chromeVersion ?? null },
    methodology: {
      driver: 'headless Chrome via CDP；Node 内置 WebSocket，无新增依赖。',
      proxy: 'headless 与有头 Chrome 管线存在差异；数字用于版本间相对对比，不等同真机绝对性能。',
      tti: 'harness 内从启动到两帧 rAF + 300ms 主线程静置的首时刻，为粗略首帧可用时间。',
    },
    sizes: sizes.map((size) => bySize[size]),
  };

  const resolved = writeJson(out, report);
  console.log(`browser metrics -> ${resolved}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
