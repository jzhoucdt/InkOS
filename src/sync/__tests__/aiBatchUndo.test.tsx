// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { CanvasInteractionProvider } from '../../canvas/canvasInteraction';
import { AiBatchUndoBanner } from '../../components/AiBatchUndoBanner';
import { StudyWorkspaceView } from '../../components/StudyWorkspaceView';
import { newDocument } from '../../store/library';
import { useInkStore } from '../../store/useInkStore';
import { revertBatch } from '../aclClient';

const request = vi.fn<typeof fetch>();
const serverUrl = 'https://sync.example.test/ink/';
const token = 'test-token';
const batch = { batchId: 'abc/编辑 #1', documentId: 'workspace', count: 3, timestamp: 100 };
const response = { batchId: batch.batchId, reverted: ['a', 'b'], skipped: [{ entityId: 'c', reason: 'modified' }] };
const workspaceDocIds = new Set([batch.documentId]);

beforeEach(() => {
  vi.stubGlobal('fetch', request);
  const { workspaceSettings } = useInkStore.getInitialState();
  useInkStore.setState({ workspaceSettings: { ...workspaceSettings, serverUrl, authToken: token, syncEnabled: true } });
});

afterEach(() => {
  cleanup();
  useInkStore.setState(useInkStore.getInitialState(), true);
  request.mockReset();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('posts a URL-encoded batch ID with bearer auth and defaults to protecting subsequent edits', async () => {
  request.mockResolvedValueOnce(Response.json(response));
  await expect(revertBatch(serverUrl, token, batch.batchId)).resolves.toEqual(response);
  const [url, init] = request.mock.calls[0];
  expect(url).toBe(`https://sync.example.test/ink/api/sync/batches/${encodeURIComponent(batch.batchId)}/revert`);
  expect(init).toMatchObject({ method: 'POST', body: JSON.stringify({ skipModified: true }) });
  const headers = new Headers(init?.headers);
  expect(headers.get('Authorization')).toBe(`Bearer ${token}`);
  expect(headers.get('Content-Type')).toBe('application/json');

  request.mockResolvedValueOnce(new Response(null, { status: 403 }));
  await expect(revertBatch(serverUrl, token, batch.batchId, false)).rejects.toMatchObject({ status: 403 });
  expect(request.mock.calls[1][1]?.body).toBe(JSON.stringify({ skipModified: false }));
});

it('renders the capsule only for its workspace, prevents duplicate requests and reports skipped edits', async () => {
  const doc = newDocument('board', 'Workspace', batch.documentId);
  const view = <CanvasInteractionProvider onOpenPdf={() => undefined}>
    <StudyWorkspaceView doc={doc} documents={[doc]} allowedResourceIds={new Set()} />
  </CanvasInteractionProvider>;
  useInkStore.getState().recordAiBatch({ ...batch, documentId: 'elsewhere', batchId: 'other' });
  render(view);
  expect(screen.queryByTestId('ai-batch-undo-capsule')).toBeNull();
  act(() => useInkStore.getState().recordAiBatch(batch));
  expect(screen.getByTestId('ai-batch-undo-capsule').textContent).toContain('AI 已完成 3 项编辑');
  let resolve!: (value: Response) => void;
  request.mockReturnValueOnce(new Promise((done) => { resolve = done; }));
  const button = screen.getByTestId<HTMLButtonElement>('ai-batch-undo-button');
  fireEvent.click(button);
  expect(button.disabled).toBe(true);
  fireEvent.click(button);
  expect(request).toHaveBeenCalledTimes(1);
  expect(request.mock.calls[0][1]?.body).toBe(JSON.stringify({ skipModified: true }));
  resolve(Response.json(response));
  await screen.findByText('AI 的 2 项修改已撤销（1 项因你随后编辑而跳过）');
  expect(screen.queryByTestId('ai-batch-undo-button')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '关闭 AI 编辑提示' }));
  expect(useInkStore.getState().recentAiBatch).toBeNull();
});

it.each(['ctrlKey', 'metaKey'])('handles %s+Z inside the capsule and allows retry after a network error', async (modifier) => {
  useInkStore.getState().recordAiBatch(batch);
  render(<AiBatchUndoBanner workspaceDocIds={workspaceDocIds} />);
  const button = screen.getByRole('button', { name: '撤销' });
  const shortcut = { key: 'z', [modifier]: true };
  fireEvent.keyDown(window, shortcut);
  button.focus();
  fireEvent.keyDown(button, { ...shortcut, shiftKey: true });
  expect(request).not.toHaveBeenCalled();
  request.mockRejectedValueOnce(new TypeError('Failed to fetch'));
  fireEvent.keyDown(button, shortcut);
  await screen.findByText('撤销失败，请稍后重试');
  request.mockResolvedValueOnce(Response.json({ ...response, skipped: [] }));
  fireEvent.click(button);
  await screen.findByText('已撤销 AI 的 2 项编辑');
});

it('keeps a newer batch available when an earlier undo finishes', async () => {
  const store = useInkStore.getState();
  store.recordAiBatch(batch);
  request.mockResolvedValueOnce(Response.json(response));
  const pending = store.undoAiBatch();
  const newer = { ...batch, batchId: 'new', count: 1, timestamp: 101 };
  store.recordAiBatch(newer);
  await pending;
  expect(useInkStore.getState().recentAiBatch).toEqual(newer);
});

it('keeps the undo action available while offline without posting a request', async () => {
  vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
  useInkStore.getState().recordAiBatch(batch);
  render(<AiBatchUndoBanner workspaceDocIds={workspaceDocIds} />);
  fireEvent.click(screen.getByRole('button', { name: '撤销' }));
  await screen.findByText('无法连接同步服务器，请联网后重试');
  expect(request).not.toHaveBeenCalled();
  expect(screen.getByTestId<HTMLButtonElement>('ai-batch-undo-button').disabled).toBe(false);
});
