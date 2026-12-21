/**
 * 前端性能基准（Node 侧可采集项 + 浏览器侧待采集项清单）。
 *
 * 说明：
 *  - 本机环境无真机浏览器自动化，frame p50/p95、long task、TTI、浏览器堆峰值
 *    无法在 Node 内测得，脚本将其记为 null 并标注 `simulated: true`，
 *    采集方法见 `scripts/perf/browser/perf-harness.html`。
 *  - Node 侧可测的解析/序列化/索引构建/模拟 DOM 渲染/堆增量，均为
 *    **代理口径（proxy）**：用于跨版本相对对比，不等同真机浏览器数字。
 *
 * CLI:
 *   node scripts/perf/frontend-bench.mjs --sizes 1e4,5e4,1e5 --iterations 5 \
 *     --out bench/results/frontend-baseline.json
 */
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';
import RBush from 'rbush';
import {
  parseArgs, parseSizes, summarize, timeMs, repoMeta, writeJson, formatBytes,
} from './common.mjs';
import { buildBoardFixture, buildMultiPaneFixture, buildPdfPlaceholder } from './generate-fixtures.mjs';

/** 构建空间索引（rbush）代理口径：模拟前端空间索引/检索结构的构建成本。 */
function buildSpatialIndex(strokes) {
  const tree = new RBush();
  tree.load(strokes.map((s) => ({
    minX: s.bbox.minX, minY: s.bbox.minY, maxX: s.bbox.maxX, maxY: s.bbox.maxY, stroke: s,
  })));
  return tree;
}

/**
 * 模拟 DOM 渲染：为每笔笔画创建一个节点（与真实渲染“一笔一节点”的结构口径对齐）。
 * 返回渲染耗时与节点数。
 */
function mockDomRender(strokes) {
  const dom = new JSDOM('<!doctype html><body><div id="canvas"></div></body>');
  const container = dom.window.document.getElementById('canvas');
  const { elapsed } = timeMs(() => {
    const frag = dom.window.document.createDocumentFragment();
    for (const stroke of strokes) {
      const node = dom.window.document.createElement('div');
      node.className = 'ink-stroke';
      node.dataset.strokeId = stroke.id;
      frag.appendChild(node);
    }
    container.appendChild(frag);
  });
  return { elapsedMs: elapsed, nodeCount: container.querySelectorAll('.ink-stroke').length };
}

/** 多栏离屏渲染检查：可见栏渲染节点数；离屏栏渲染节点数应为 0。 */
function multiPaneOffscreenCheck(multiPane) {
  const dom = new JSDOM('<!doctype html><body><div id="workspace"></div></body>');
  const root = dom.window.document.getElementById('workspace');
  const perPane = multiPane.panes.map((pane) => {
    const section = dom.window.document.createElement('section');
    section.dataset.paneId = pane.paneId;
    if (pane.visible) {
      for (const stroke of pane.strokes) {
        const node = dom.window.document.createElement('div');
        node.className = 'ink-stroke';
        node.dataset.strokeId = stroke.id;
        section.appendChild(node);
      }
    }
    root.appendChild(section);
    return {
      paneId: pane.paneId,
      visible: pane.visible,
      renderedNodes: section.querySelectorAll('.ink-stroke').length,
      strokes: pane.strokes.length,
    };
  });
  const offscreen = perPane.filter((p) => !p.visible);
  return {
    perPane,
    offscreenZeroRender: offscreen.every((p) => p.renderedNodes === 0),
    offscreenRenderedNodes: offscreen.reduce((sum, p) => sum + p.renderedNodes, 0),
  };
}

function benchBoard(size, iterations) {
  const fixture = buildBoardFixture(size);
  const serialized = JSON.stringify(fixture.strokes);
  const bytes = Buffer.byteLength(serialized, 'utf8');

  const serializeSamples = [];
  const parseSamples = [];
  for (let i = 0; i < iterations; i += 1) {
    serializeSamples.push(timeMs(() => JSON.stringify(fixture.strokes)).elapsed);
    parseSamples.push(timeMs(() => JSON.parse(serialized)).elapsed);
  }

  const indexBuild = timeMs(() => buildSpatialIndex(fixture.strokes));
  const render = mockDomRender(fixture.strokes);

  const heapBefore = process.memoryUsage().heapUsed;
  // 保留引用，避免 GC 把刚构建的夹具回收掉
  const retained = buildBoardFixture(size);
  const heapAfter = process.memoryUsage().heapUsed;
  void retained;

  return {
    size,
    strokeCount: fixture.strokes.length,
    fixtureBytes: bytes,
    fixtureSize: formatBytes(bytes),
    serialize: summarize(serializeSamples),
    parse: summarize(parseSamples),
    spatialIndexBuildMs: Number(indexBuild.elapsed.toFixed(3)),
    mockDomRenderMs: Number(render.elapsedMs.toFixed(3)),
    mockDomNodeCount: render.nodeCount,
    heapUsedDeltaBytes: heapAfter - heapBefore,
    heapUsedDelta: formatBytes(heapAfter - heapBefore),
    proxy: true,
  };
}

/** 浏览器侧待采集指标（Node 内无法测得，占位为 null）。 */
function browserPendingMetrics() {
  return {
    simulated: true,
    note: '需在真机浏览器中运行 scripts/perf/browser/perf-harness.html 采集；Node 侧代理值见各规模小节。',
    frame: { p50Ms: null, p95Ms: null, source: 'PerformanceObserver: frame' },
    longTasks: { count: null, longestMs: null, source: 'PerformanceObserver: longtask' },
    tti: { ms: null, source: 'First Contentful Paint 后主线程空闲 ≥50ms 的首次时刻（harness 内判定）' },
    browserHeap: { peakUsedBytes: null, source: 'performance.memory.usedJSHeapSize（Chromium）' },
  };
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const sizes = parseSizes(args.sizes);
  const iterations = Number(args.iterations ?? 5);
  const out = args.out ?? 'bench/results/frontend-baseline.json';

  const boardResults = sizes.map((size) => benchBoard(size, iterations));

  const multiPane = buildMultiPaneFixture(Math.max(100, Math.floor(Math.min(...sizes) / 10)));
  const offscreen = multiPaneOffscreenCheck(multiPane);

  const pdf = buildPdfPlaceholder(Number(args.pages ?? 200));

  const report = {
    meta: repoMeta(),
    scope: 'frontend',
    methodology: {
      proxy: 'Node 侧指标为代理口径，用于跨版本相对对比，不等同真机浏览器数字。',
      offscreen: '多栏离屏栏在模拟渲染器中不创建笔画节点；真实实现需在组件层保持同等裁剪。',
    },
    board: boardResults,
    multiPane: {
      paneCount: multiPane.panes.length,
      visiblePaneId: multiPane.visiblePaneId,
      offscreenCheck: offscreen,
    },
    pdfPlaceholder: { pageCount: pdf.pageCount, scenario: pdf.scenario },
    browser: browserPendingMetrics(),
  };

  const resolved = writeJson(out, report);
  console.log(`frontend bench -> ${resolved}`);
  for (const row of boardResults) {
    console.log(`  ${row.size} strokes: parse p95=${row.parse.p95}ms, render=${row.mockDomRenderMs}ms, nodes=${row.mockDomNodeCount}`);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
