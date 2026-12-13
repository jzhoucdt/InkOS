/**
 * 合成数据生成器（v0.2.6-A 基准夹具）。
 *
 * 覆盖三类场景：
 *   1. 单板（board）：N 笔笔画集中在一个目标上；
 *   2. 多栏工作区（multi-pane）：多个栏目标题，仅当前可见栏参与渲染；
 *   3. 200 页 PDF 占位：结构描述符，不生成真实 PDF 字节（避免大文件入库）。
 *
 * CLI:
 *   node scripts/perf/generate-fixtures.mjs --sizes 1e4,5e4,1e5 --pages 200 \
 *     --out-dir bench/fixtures
 *
 * 也被 frontend-bench / sync-bench 以模块方式直接调用其构造函数。
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs, parseSizes, formatBytes, makeId } from './common.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

/** 确定性伪随机（mulberry32），保证同一规模两次生成结果一致。 */
function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a += 0x6d2b79f5;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const BRUSHES = ['gel', 'fountain', 'pencil', 'highlighter', 'engineering'];
const LAYERS = ['layer-base', 'layer-ink', 'layer-notes'];

function makeBrush(kind, rand) {
  return {
    id: makeId('brush'),
    name: kind,
    kind,
    color: `#${Math.floor(rand() * 0xffffff).toString(16).padStart(6, '0')}`,
    size: 1 + rand() * 3,
    opacity: 0.4 + rand() * 0.6,
    smoothing: 0.3,
  };
}

/**
 * 构造单笔笔画。
 * @param {number} index 笔画序号（确定性）
 * @param {string} targetId 目标 id
 * @param {number} pointCount 每笔采样点数
 * @param {() => number} rand 随机源
 */
export function makeStroke(index, targetId, pointCount, rand) {
  const kind = BRUSHES[Math.floor(rand() * BRUSHES.length)];
  const x0 = rand() * 1800;
  const y0 = rand() * 1200;
  const points = [];
  for (let p = 0; p < pointCount; p += 1) {
    points.push({
      x: x0 + rand() * 60 - 30,
      y: y0 + rand() * 60 - 30,
      pressure: 0.3 + rand() * 0.7,
      tiltX: 0,
      tiltY: 0,
      timestamp: Date.now() - index * 10,
    });
  }
  const xs = points.map((pt) => pt.x);
  const ys = points.map((pt) => pt.y);
  const stroke = {
    id: makeId('stroke'),
    targetId,
    layerId: LAYERS[index % LAYERS.length],
    brush: makeBrush(kind, rand),
    pointerType: 'pen',
    points,
    bbox: {
      minX: Math.min(...xs),
      minY: Math.min(...ys),
      maxX: Math.max(...xs),
      maxY: Math.max(...ys),
    },
    cluster_id: null,
    dirty: false,
    createdAt: Date.now() - index * 10,
    updatedAt: Date.now() - index * 10,
  };
  return stroke;
}

/**
 * 单板夹具：N 笔笔画集中在 `board:<boardId>` 目标上。
 * @param {number} size 笔画总数
 * @param {object} [opts]
 * @param {number} [opts.pointCount=8]
 */
export function buildBoardFixture(size, opts = {}) {
  const pointCount = opts.pointCount ?? 8;
  const rand = mulberry32(size);
  const boardId = makeId('board');
  const targetId = `board:${boardId}`;
  const strokes = [];
  for (let i = 0; i < size; i += 1) {
    strokes.push(makeStroke(i, targetId, pointCount, rand));
  }
  return {
    scenario: 'single-board',
    size,
    boardId,
    targetId,
    strokes,
  };
}

/**
 * 多栏工作区夹具。`visiblePaneId` 指向当前可见栏；其余栏为离屏栏，
 * 基准检查其笔画渲染节点数应为 0（结构口径，见报告说明）。
 * @param {number} strokeCountPerPane 每栏笔画数
 * @param {object} [opts]
 * @param {number} [opts.panes=3]
 * @param {number} [opts.pointCount=8]
 */
export function buildMultiPaneFixture(strokeCountPerPane, opts = {}) {
  const paneCount = opts.panes ?? 3;
  const pointCount = opts.pointCount ?? 8;
  const rand = mulberry32(strokeCountPerPane * 31 + paneCount);
  const workspaceId = makeId('workspace');
  const panes = [];
  for (let p = 0; p < paneCount; p += 1) {
    const paneId = `pane-${p + 1}`;
    const targetId = `workspace-canvas:${workspaceId}:${paneId}`;
    const strokes = [];
    for (let i = 0; i < strokeCountPerPane; i += 1) {
      strokes.push(makeStroke(i, targetId, pointCount, rand));
    }
    panes.push({ paneId, targetId, visible: p === 0, strokes });
  }
  return {
    scenario: 'multi-pane',
    workspaceId,
    layout: paneCount === 2 ? 'split-2' : 'split-3-col',
    visiblePaneId: panes[0].paneId,
    panes,
  };
}

/**
 * 200 页 PDF 占位结构描述符。不生成真实 PDF 字节，仅记录页码与占位类型，
 * 避免大文件入库；真机渲染基准可在浏览器 harness 中替换为真实 PDF。
 * @param {number} pageCount 页数（默认 200）
 */
export function buildPdfPlaceholder(pageCount = 200) {
  const pages = [];
  for (let page = 1; page <= pageCount; page += 1) {
    pages.push({ page, placeholder: 'blank', size: 'A4' });
  }
  return {
    scenario: 'pdf-placeholder',
    pageCount,
    pages,
    note: '占位结构，非真实 PDF 字节；真机基准需替换为含文本/图形的 PDF。',
  };
}

/** 统计夹具体积（JSON 序列化字节数）。 */
export function fixtureSize(fixture) {
  return Buffer.byteLength(JSON.stringify(fixture), 'utf8');
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const sizes = parseSizes(args.sizes);
  const pages = Number(args.pages ?? 200);
  const panes = Number(args.panes ?? 3);
  const outDir = resolve(REPO_ROOT, args['out-dir'] ?? 'bench/fixtures');
  mkdirSync(outDir, { recursive: true });

  const manifest = { generatedAt: new Date().toISOString(), sizes, pages, panes, fixtures: [] };

  for (const size of sizes) {
    const board = buildBoardFixture(size);
    const bytes = fixtureSize(board);
    writeFileSync(resolve(outDir, `board-${size}.json`), JSON.stringify(board), 'utf8');
    manifest.fixtures.push({ name: `board-${size}.json`, scenario: 'single-board', strokes: size, bytes });
  }

  const multiPane = buildMultiPaneFixture(Math.max(100, Math.floor(Math.min(...sizes) / 10)), { panes });
  writeFileSync(resolve(outDir, 'workspace-multipane.json'), JSON.stringify(multiPane), 'utf8');
  manifest.fixtures.push({
    name: 'workspace-multipane.json',
    scenario: 'multi-pane',
    panes: multiPane.panes.length,
    bytes: fixtureSize(multiPane),
  });

  const pdf = buildPdfPlaceholder(pages);
  writeFileSync(resolve(outDir, 'pdf-placeholder.json'), JSON.stringify(pdf), 'utf8');
  manifest.fixtures.push({ name: 'pdf-placeholder.json', scenario: 'pdf-placeholder', pages, bytes: fixtureSize(pdf) });

  writeFileSync(resolve(outDir, 'fixture-manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');

  for (const fx of manifest.fixtures) {
    console.log(`${fx.name}: ${formatBytes(fx.bytes)}`);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
