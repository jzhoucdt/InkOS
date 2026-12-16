// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BlockQuoteCard } from '../../canvas/BlockQuoteCard';
import { BlockDocWorkspace, type BlockDocWorkspaceProps } from '../BlockDocWorkspace';
import {
  createBlock, createCanvasEmbedBlock, createEmptyBlockDoc, createMediaRefBlock, createQuoteCard,
  deleteBlock, formatTimestamp, insertBlockAfter, moveBlock, removeQuoteCard, upsertQuoteCard,
  type BlockDocData, type CanvasEmbed, type MediaRef,
} from '../blockModel';

afterEach(cleanup);

const bounds = { x: -17.5, y: 300.25, width: 320, height: 140 };
const embed: CanvasEmbed = { resourceId: 'canvas-id', title: '几何推导', bounds, snapshot: 'data:image/png;base64,AA==' };
const video: MediaRef = { resourceId: 'video-id', title: '微积分', kind: 'video', timestampSec: 128.5, snapshot: embed.snapshot };

function Editor({ initial = createEmptyBlockDoc(), ...props }:
  Partial<BlockDocWorkspaceProps> & { initial?: BlockDocData }) {
  const [data, setData] = useState(initial);
  return <BlockDocWorkspace title="课堂笔记" data={data} onChange={setData} {...props} />;
}

it('restores scroll per resource before explicit block focus and leaves subsequent scrolling alone', () => {
  const initial = createEmptyBlockDoc();
  const { container, rerender } = render(<Editor initial={initial} viewportKey='first' />);
  const pane = container.querySelector<HTMLElement>('.block-workspace')!;
  pane.scrollTop = 480;
  rerender(<Editor initial={initial} viewportKey='second' />);
  expect(pane.scrollTop).toBe(0);
  pane.scrollTop = 120;
  rerender(<Editor initial={initial} viewportKey='first' />);
  expect(pane.scrollTop).toBe(480);
  const row = pane.querySelector<HTMLElement>('[data-block-id]')!;
  row.scrollIntoView = vi.fn(() => { pane.scrollTop = 760; });
  const focusBlockId = initial.blocks[0].id;
  rerender(<Editor initial={initial} viewportKey='second' focusBlockId={focusBlockId} focusToken={1} />);
  expect(pane.scrollTop).toBe(760);
  pane.scrollTop = 90;
  rerender(<Editor initial={initial} viewportKey='second' focusBlockId={focusBlockId} focusToken={1} />);
  expect(pane.scrollTop).toBe(90);
});

function openMenu() {
  fireEvent.keyDown(screen.getByRole('textbox', { name: '正文' }), { key: '/' });
  return screen.getByRole('combobox', { name: '搜索块类型' });
}

function command(query: string) {
  const menu = openMenu();
  fireEvent.change(menu, { target: { value: query } });
  fireEvent.keyDown(menu, { key: 'Enter' });
}

describe('slash editing', () => {
  it.each([
    ['Heading 1', 'heading1'], ['Heading 2', 'heading2'], ['三级标题', 'heading3'], ['paragraph', 'paragraph'],
    ['bullet list', 'bulletList'], ['ordered list', 'orderedList'], ['todo', 'todo'], ['code', 'code'],
    ['KaTeX', 'math'], ['table', 'table'], ['collapse', 'toggle'], ['quote', 'callout'],
    ['media', 'mediaRef'], ['画布', 'canvasEmbed'],
  ])('filters and inserts %s without an extra blank row', (query, expected) => {
    const { container } = render(<Editor />);
    command(query);
    expect(container.querySelectorAll('[data-block-id]')).toHaveLength(1);
    expect(container.querySelector('.block-body')?.getAttribute('data-type')).toBe(expected);
    expect(screen.queryByRole('listbox')).toBeNull();
  });

  it('wraps keyboard selection, closes with Escape and inserts from the + button', () => {
    render(<Editor />);
    const menu = openMenu();
    fireEvent.keyDown(menu, { key: 'ArrowUp' });
    expect(screen.getByRole('option', { selected: true }).textContent).toBe('嵌入画布');
    fireEvent.keyDown(menu, { key: 'ArrowDown' });
    expect(screen.getByRole('option', { selected: true }).textContent).toBe('一级标题');
    fireEvent.keyDown(menu, { key: 'Escape' });
    expect(document.activeElement).toBe(screen.getByRole('textbox'));
    fireEvent.change(screen.getByRole('textbox'), { target: { value: '保留正文' } });
    fireEvent.click(screen.getByRole('button', { name: '插入块' }));
    fireEvent.click(screen.getByRole('option', { name: '二级标题' }));
    expect(screen.getByDisplayValue('保留正文')).toBeTruthy();
    expect(document.activeElement).toBe(screen.getByRole('textbox', { name: '二级标题' }));
  });

  it('splits and continues numbered lists, then exits on an empty item', () => {
    render(<Editor />);
    command('ordered');
    const first = screen.getByRole('textbox') as HTMLTextAreaElement;
    fireEvent.change(first, { target: { value: 'one' } });
    first.setSelectionRange(3, 3);
    fireEvent.keyDown(first, { key: 'Enter' });
    expect(screen.getByText('2.')).toBeTruthy();
    fireEvent.keyDown(screen.getAllByRole('textbox')[1], { key: 'Enter' });
    expect(screen.getByRole('textbox', { name: '正文' })).toBeTruthy();
  });

  it('edits todos, collapsed detail and growing tables without losing cells', () => {
    const blocks = [createBlock('todo'), createBlock('toggle'), createBlock('table')];
    render(<Editor initial={{ blocks, quoteCards: [] }} />);
    fireEvent.click(screen.getByRole('checkbox'));
    expect(screen.getByRole('checkbox', { checked: true })).toBeTruthy();
    fireEvent.change(screen.getByLabelText('折叠内容'), { target: { value: '证明' } });
    const toggle = screen.getByRole('button', { name: '展开或折叠' });
    fireEvent.click(toggle);
    expect(screen.queryByDisplayValue('证明')).toBeNull();
    fireEvent.click(toggle);
    expect(screen.getByDisplayValue('证明')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('第 2 行第 1 列'), { target: { value: 'A2' } });
    fireEvent.click(screen.getByRole('button', { name: '+ 行' }));
    fireEvent.click(screen.getByRole('button', { name: '+ 列' }));
    expect(screen.getAllByRole('cell')).toHaveLength(9);
    expect(screen.getByDisplayValue('A2')).toBeTruthy();
  });
});

describe('references', () => {
  it('keeps a frame, exact timestamp, stable PDF page and image region on jump', () => {
    const pdf: MediaRef = { resourceId: 'p', title: '讲义', kind: 'pdf', pageNumber: 5, pageId: 23, bounds };
    const image: MediaRef = { resourceId: 'i', title: '黑板', kind: 'image', bounds, snapshot: embed.snapshot };
    const onJumpToMedia = vi.fn();
    render(<Editor initial={{ blocks: [video, pdf, image].map(createMediaRefBlock), quoteCards: [] }}
      readOnly onJumpToMedia={onJumpToMedia} />);
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.getByText('▶ 02:08')).toBeTruthy();
    expect(screen.getByText('第 5 页')).toBeTruthy();
    expect(formatTimestamp(6001)).toBe('▶ 100:01');
    expect(formatTimestamp(-1)).toBe('▶ 00:00');
    expect(screen.getByRole('button', { name: /微积分/ }).querySelector('img')?.src).toBe(video.snapshot);
    for (const ref of [video, pdf, image]) {
      fireEvent.click(screen.getByRole('button', { name: new RegExp(ref.title) }));
      expect(onJumpToMedia).toHaveBeenLastCalledWith(ref);
    }
  });

  it('merges asynchronous media capture into the latest edits and preserves fractional seek time', async () => {
    let finish!: (ref: MediaRef) => void;
    const capture = vi.fn(() => new Promise<MediaRef>((resolve) => { finish = resolve; }));
    render(<Editor captureMedia={capture} mediaSources={[{ id: video.resourceId, label: video.title, kind: video.kind }]} />);
    command('media');
    fireEvent.change(screen.getByRole('spinbutton'), { target: { value: '128.5' } });
    fireEvent.click(screen.getByRole('button', { name: '插入引用' }));
    expect(capture).toHaveBeenCalledWith(video.resourceId, video.timestampSec);
    fireEvent.click(screen.getByRole('button', { name: '添加段落' }));
    fireEvent.change(screen.getByRole('textbox'), { target: { value: '新段落' } });
    await act(async () => finish(video));
    expect(screen.getByText('▶ 02:08')).toBeTruthy();
    expect(screen.getByDisplayValue('新段落')).toBeTruthy();
  });

  it('inserts a selected canvas region, prefers its live preview and jumps to unrounded bounds', () => {
    const onJumpToCanvas = vi.fn();
    const { rerender } = render(<Editor captureCanvas={() => embed} onJumpToCanvas={onJumpToCanvas} />);
    command('canvas');
    expect(screen.getByRole('img').getAttribute('src')).toBe(embed.snapshot);
    rerender(<Editor renderCanvasPreview={(source) => <canvas aria-label={source.title} />} onJumpToCanvas={onJumpToCanvas} />);
    expect(screen.getByLabelText(embed.title).nodeName).toBe('CANVAS');
    expect(screen.queryByRole('img')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '跳转到画布' }));
    expect(onJumpToCanvas).toHaveBeenCalledExactlyOnceWith(embed);
  });
});

describe('live quote registry', () => {
  it.each(['paragraph', 'math', 'code'] as const)('renders edits on the linked %s card and supports both jump directions', (type) => {
    const block = createBlock(type, 'a');
    const card = createQuoteCard(block.id, embed.resourceId, bounds);
    const onJump = vi.fn();
    const onJumpToCard = vi.fn();
    function LinkedEditor() {
      const [data, setData] = useState<BlockDocData>({ blocks: [block], quoteCards: [] });
      return <>
        <BlockDocWorkspace data={data} title="课堂笔记" onChange={setData} onJumpToCard={onJumpToCard}
          onSendToCanvas={() => setData(upsertQuoteCard(data, card))} />
        {data.quoteCards.map((entry) => <BlockQuoteCard key={entry.id} card={entry} title="课堂笔记"
          zoom={2} block={data.blocks.find(({ id }) => id === entry.blockId)!} onJump={onJump} />)}
      </>;
    }
    const { container } = render(<LinkedEditor />);
    fireEvent.click(screen.getByRole('button', { name: '发送到画布为实时卡片' }));
    const overlay = container.querySelector<HTMLElement>('.block-quote-card')!;
    const text = type === 'math' ? '\\frac{3}{4}' : 'const x = 3';
    fireEvent.change(screen.getByRole('textbox'), { target: { value: text } });
    if (type === 'math') {
      expect(overlay.querySelector('.katex mfrac')?.textContent).toBe('34');
      fireEvent.change(screen.getByRole('textbox'), { target: { value: '\\frac{' } });
      expect(overlay.querySelector('.katex-error')).toBeTruthy();
    } else {
      expect(overlay.querySelector('.block-body')?.textContent).toBe(text);
      if (type === 'code') {
        expect(overlay.querySelector('.token-keyword')?.textContent).toBe('const');
        fireEvent.change(screen.getByLabelText('代码语言'), { target: { value: 'text' } });
        expect(overlay.querySelector('.token-keyword')).toBeNull();
      }
    }
    fireEvent.click(within(overlay).getByRole('button', { name: '跳转到源块' }));
    expect(onJump).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole('button', { name: '画布卡片' }));
    expect(onJumpToCard).toHaveBeenCalledExactlyOnceWith(card);
  });

  it('moves a card in world coordinates, committing only on pointer up', () => {
    const block = createBlock();
    const card = createQuoteCard(block.id, embed.resourceId, bounds);
    const onMove = vi.fn();
    const { container } = render(<BlockQuoteCard title="示例" block={block} card={card} zoom={2} onMove={onMove} onJump={vi.fn()} />);
    const handle = container.querySelector('header')!;
    handle.setPointerCapture = vi.fn();
    const pointer = (type: string, x: number) => fireEvent(handle, new MouseEvent(type, { bubbles: true, clientX: x }));
    pointer('pointerdown', 50);
    pointer('pointermove', 70);
    expect(onMove).not.toHaveBeenCalled();
    pointer('pointerup', 90);
    expect(onMove).toHaveBeenCalledExactlyOnceWith({ ...bounds, x: bounds.x + 20 });
  });

  it('round-trips placements and removes all references on block deletion', () => {
    const initial = createEmptyBlockDoc();
    const id = initial.blocks[0].id;
    const first = createQuoteCard(id, 'a', bounds);
    const second = createQuoteCard(id, 'b', bounds);
    const linked = upsertQuoteCard(upsertQuoteCard(initial, first), second);
    const moved = upsertQuoteCard(linked, { ...first, bounds: { ...bounds, y: 0 } });
    expect(moved.quoteCards).toHaveLength(2);
    expect(removeQuoteCard(moved, first.id).quoteCards).toEqual([second]);
    const reverse = createCanvasEmbedBlock(embed);
    const reordered = moveBlock(insertBlockAfter(moved, id, reverse), reverse.id, 0);
    expect(JSON.parse(JSON.stringify(reordered)).blocks[0].canvasEmbed).toEqual(embed);
    expect(deleteBlock(reordered, id)).toEqual({ blocks: [reverse], quoteCards: [] });
    expect(deleteBlock(initial, id).blocks[0].type).toBe('paragraph');
    expect(initial.quoteCards).toEqual([]);
  });
});
