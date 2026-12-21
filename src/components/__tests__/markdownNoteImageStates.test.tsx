// @vitest-environment jsdom
import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { CanvasImage, InkSelection, PdfClipCard } from '../../types/ink';
import type { EntityImageState } from '../../sync/clipBlobStorage';

const { useEntityImageStateMock } = vi.hoisted(() => ({ useEntityImageStateMock: vi.fn() }));

vi.mock('../../sync/clipBlobStorage', () => ({ useEntityImageState: useEntityImageStateMock }));

import { MarkdownNoteLayer } from '../MarkdownNoteLayer';

const image: CanvasImage = {
  id: 'image', targetId: 'board:test', x: 0, y: 0, width: 120, height: 80, createdAt: 1, imageDataUrl: '',
};
const clip: PdfClipCard = {
  id: 'clip', targetId: 'board:test', x: 130, y: 0, width: 120, height: 80, createdAt: 1,
  imageDataUrl: '', sourceDocId: 'source', sourcePage: 1, sourceRect: { minX: 0, minY: 0, maxX: 10, maxY: 10 },
};
const objects: InkSelection = { strokes: [], images: [image], notes: [], clips: [clip], pageFrames: [] };
const noop = () => undefined;

function state(status: EntityImageState['status'], retry = vi.fn()): EntityImageState {
  return { url: '', status, retry };
}

function renderLayer() {
  return render(<MarkdownNoteLayer objects={objects} interactive={false} readOnly
    onNoteUpdate={noop} onClipUpdate={noop} />);
}

describe('Markdown note layer image states', () => {
  beforeEach(() => vi.clearAllMocks());

  it('shows frosted loading surfaces for clips and images without rendering broken img elements', () => {
    useEntityImageStateMock.mockImplementation((entity: CanvasImage | PdfClipCard) => state('loading'));
    renderLayer();

    expect(screen.getByText('正在加载图片…')).toBeTruthy();
    expect(screen.getByText('正在加载摘录…')).toBeTruthy();
    expect(document.querySelectorAll('.ink-object img')).toHaveLength(0);
    expect(document.querySelectorAll('.ink-image-state.is-loading')).toHaveLength(2);
  });

  it('keeps retry controls available in read-only mode and calls retry without starting a card gesture', () => {
    const imageRetry = vi.fn();
    const clipRetry = vi.fn();
    useEntityImageStateMock.mockImplementation((entity: CanvasImage | PdfClipCard) =>
      entity.id === 'image' ? state('error', imageRetry) : state('error', clipRetry));
    renderLayer();

    const retryButtons = screen.getAllByRole('button', { name: '加载失败 · 点击重试' });
    expect(retryButtons).toHaveLength(2);
    fireEvent.pointerDown(retryButtons[0]);
    fireEvent.click(retryButtons[0]);
    fireEvent.click(retryButtons[1]);

    expect(imageRetry).toHaveBeenCalledOnce();
    expect(clipRetry).toHaveBeenCalledOnce();
  });
});
