/**
 * 同步性能基准：RTT 与单批 ops 吞吐。
 *
 * 传输层：
 *  - `--transport mock`（默认）：内存模拟传输层，复刻 push/pull 语义；
 *    测得的是本地序列化 + 模拟往返成本，不含真实网络。
 *  - `--transport http --base-url http://127.0.0.1:8000`：对本地服务端
 *    走真实 HTTP（fetch）；连不上时记为 unavailable，不伪造数字。
 *
 * CLI:
 *   node scripts/perf/sync-bench.mjs --sizes 1e4,5e4,1e5 --transport mock \
 *     --out bench/results/sync-baseline.json
 */
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs, parseSizes, summarize, timeMs, repoMeta, writeJson, makeId } from './common.mjs';

/** 内存模拟传输层：与服务端 push/pull 语义对齐。 */
class MockTransport {
  constructor() {
    this.ops = [];
    this.cursor = 0;
  }

  push(operations) {
    const cursors = [];
    for (const op of operations) {
      this.cursor += 1;
      this.ops.push({ ...op, cursor: this.cursor });
      cursors.push(this.cursor);
    }
    return cursors;
  }

  pull(since) {
    return this.ops.filter((op) => op.cursor > since);
  }
}

/** 构造一笔同步 op（结构对齐 server `Operation` 模型）。 */
function makeOp(index, collection = 'strokes') {
  const entityId = makeId('entity');
  return {
    opId: makeId('op'),
    documentId: 'board-bench',
    collection,
    entityId,
    action: 'put',
    value: {
      id: entityId,
      targetId: 'board:board-bench',
      layerId: 'layer-base',
      points: [{ x: 1, y: 2, pressure: 0.8, timestamp: Date.now() }],
      bbox: { minX: 1, minY: 2, maxX: 2, maxY: 3 },
    },
    timestamp: Date.now() - index,
  };
}

function buildBatch(count) {
  return Array.from({ length: count }, (_, i) => makeOp(i));
}

/** HTTP 传输层（仅在 --transport http 时使用）。 */
class HttpTransport {
  constructor(baseUrl) {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.token = null;
  }

  async health() {
    const res = await fetch(`${this.baseUrl}/health`);
    if (!res.ok) throw new Error(`health ${res.status}`);
    return res.json();
  }

  async push(operations) {
    const res = await fetch(`${this.baseUrl}/api/sync/ops`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ operations }),
    });
    if (!res.ok) throw new Error(`push ${res.status}`);
    return res.json();
  }

  async pull(since) {
    const res = await fetch(`${this.baseUrl}/api/sync/ops?since=${since}&limit=1000`);
    if (!res.ok) throw new Error(`pull ${res.status}`);
    return res.json();
  }
}

async function mockRttBench(transport, iterations) {
  const samples = [];
  for (let i = 0; i < iterations; i += 1) {
    const op = makeOp(i);
    const { elapsed } = timeMs(() => {
      transport.push([op]);
      transport.pull(op.timestamp ? 0 : 0);
    });
    samples.push(elapsed);
  }
  return summarize(samples);
}

async function httpRttBench(http, iterations) {
  const samples = [];
  for (let i = 0; i < iterations; i += 1) {
    const op = makeOp(i);
    const start = process.hrtime.bigint();
    await http.push([op]);
    await http.pull(0);
    samples.push(Number(process.hrtime.bigint() - start) / 1e6);
  }
  return summarize(samples);
}

async function batchThroughput(transport, batchSizes, iterations) {
  const results = [];
  for (const batchSize of batchSizes) {
    const pushMs = [];
    let serializedBytes = 0;
    for (let i = 0; i < iterations; i += 1) {
      const batch = buildBatch(batchSize);
      serializedBytes = Buffer.byteLength(JSON.stringify(batch), 'utf8');
      const { elapsed } = timeMs(() => transport.push(batch));
      pushMs.push(elapsed);
    }
    const summary = summarize(pushMs);
    results.push({
      batchSize,
      pushMs: summary,
      opsPerSecond: summary.mean != null ? Number((batchSize / (summary.mean / 1000)).toFixed(1)) : null,
      serializedBytes,
    });
  }
  return results;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const sizes = parseSizes(args.sizes);
  const iterations = Number(args.iterations ?? 10);
  const transportName = args.transport ?? 'mock';
  const out = args.out ?? 'bench/results/sync-baseline.json';

  const batchSizes = sizes.length > 0 ? sizes : [50, 200, 500];

  let report;
  if (transportName === 'http') {
    const baseUrl = args['base-url'];
    if (!baseUrl) throw new Error('--transport http 需要 --base-url');
    const http = new HttpTransport(baseUrl);
    try {
      await http.health();
      const rtt = await httpRttBench(http, iterations);
      const throughput = await batchThroughput(http, batchSizes, iterations);
      report = {
        meta: repoMeta(),
        scope: 'sync',
        transport: 'http',
        baseUrl,
        rtt,
        throughput,
        simulated: false,
      };
    } catch (error) {
      report = {
        meta: repoMeta(),
        scope: 'sync',
        transport: 'http',
        baseUrl,
        available: false,
        error: String(error),
        rtt: null,
        throughput: null,
        note: '本地服务不可达，未测得数字；启动服务后用同一命令复跑。',
      };
    }
  } else {
    const transport = new MockTransport();
    const rtt = await mockRttBench(transport, iterations);
    const throughput = await batchThroughput(transport, batchSizes, iterations);
    report = {
      meta: repoMeta(),
      scope: 'sync',
      transport: 'mock',
      rtt,
      throughput,
      simulated: true,
      note: '内存模拟传输层：不含真实网络往返；数字仅用于本地序列化/吞吐的相对对比。',
    };
  }

  const resolved = writeJson(out, report);
  console.log(`sync bench -> ${resolved}`);
  if (report.throughput) {
    for (const row of report.throughput) {
      console.log(`  batch=${row.batchSize}: push p95=${row.pushMs.p95}ms, ${row.opsPerSecond} ops/s`);
    }
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
