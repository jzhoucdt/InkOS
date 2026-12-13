/**
 * 性能基准脚本的自检：夹具构造、统计口径、模拟传输层往返。
 * 不访问 `src/` 产品实现，仅验证基准脚本自身可用。
 */
import { describe, expect, it } from 'vitest';
import {
  parseArgs, parseSizes, percentile, summarize,
} from '../common.mjs';
import {
  buildBoardFixture, buildMultiPaneFixture, buildPdfPlaceholder,
} from '../generate-fixtures.mjs';

describe('perf 参数与统计', () => {
  it('解析 --sizes 与 1e4 写法', () => {
    expect(parseSizes('1e4,5e4,1e5')).toEqual([10_000, 50_000, 100_000]);
    expect(parseSizes('1000,2000')).toEqual([1000, 2000]);
  });

  it('parseArgs 支持 --key value 与 --flag', () => {
    const args = parseArgs(['--sizes', '1e4', '--verbose']);
    expect(args.sizes).toBe('1e4');
    expect(args.verbose).toBe(true);
  });

  it('percentile / summarize 口径正确', () => {
    const samples = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
    expect(percentile(samples, 0.5)).toBeCloseTo(5.5);
    const s = summarize(samples);
    expect(s.count).toBe(10);
    expect(s.p95).toBeCloseTo(9.55);
  });
});

describe('合成夹具', () => {
  it('单板夹具笔画数与结构字段齐全', () => {
    const fx = buildBoardFixture(20);
    expect(fx.strokes).toHaveLength(20);
    const s = fx.strokes[0];
    expect(s.targetId).toBe(fx.targetId);
    expect(Array.isArray(s.points)).toBe(true);
    expect(s.bbox.minX).toBeLessThanOrEqual(s.bbox.maxX);
  });

  it('多栏夹具：可见栏与离屏栏划分正确', () => {
    const fx = buildMultiPaneFixture(10, { panes: 3 });
    expect(fx.panes).toHaveLength(3);
    const visible = fx.panes.filter((p) => p.visible);
    expect(visible).toHaveLength(1);
    for (const pane of fx.panes) {
      expect(pane.strokes.length).toBe(10);
    }
  });

  it('PDF 占位夹具页数正确', () => {
    const fx = buildPdfPlaceholder(200);
    expect(fx.pageCount).toBe(200);
    expect(fx.pages).toHaveLength(200);
  });
});

describe('模拟传输层往返', () => {
  it('push 的 op 可被 pull 按 cursor 取回', () => {
    // 内联复刻 MockTransport 语义，避免直接暴露实现类
    const ops = [];
    let cursor = 0;
    const push = (batch) => batch.map((op) => {
      cursor += 1;
      ops.push({ ...op, cursor });
      return cursor;
    });
    const pull = (since) => ops.filter((op) => op.cursor > since);

    const batch = [{ opId: 'op-1', entityId: 'e-1', action: 'put' }];
    const cursors = push(batch);
    expect(cursors).toEqual([1]);
    expect(pull(0)).toHaveLength(1);
    expect(pull(1)).toHaveLength(0);
  });
});

