// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { CanvasInteractionProvider } from '../../canvas/canvasInteraction';
import { inkDb } from '../../db/inkDb';
import { newDocument } from '../../store/library';
import { useInkStore } from '../../store/useInkStore';
import { CloudStorageManager, getLocalStorageSummary } from '../CloudStorageManager';
import { LibraryView } from '../LibraryView';
import { SettingsModal } from '../SettingsModal';

const request = vi.fn<typeof fetch>();
const noop = () => undefined;

beforeEach(async () => {
  useInkStore.setState(useInkStore.getInitialState(), true);
  await inkDb.documents.clear();
  await inkDb.blobs.clear();
  await inkDb.kv.delete('onDemandCacheRegistry');
  request.mockReset();
  vi.stubGlobal('fetch', request);
  Object.defineProperty(HTMLDialogElement.prototype, 'showModal', { configurable: true, value: function (this: HTMLDialogElement) { this.open = true; } });
  Object.defineProperty(HTMLDialogElement.prototype, 'close', { configurable: true, value: function (this: HTMLDialogElement) { this.open = false; } });
});

afterEach(async () => {
  cleanup();
  await useInkStore.getState().flushPersistence();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function library(filter: { kind: 'all' | 'trash' | 'shared' } = { kind: 'all' }, onOpenSharedWorkspace = vi.fn(), onJoinCollab = vi.fn()) {
  return render(<CanvasInteractionProvider onOpenPdf={noop}>
    <LibraryView filter={filter} onFilter={noop} onOpen={noop} onExport={noop} onSync={noop} onCloudAuth={noop}
      onJoinCollab={onJoinCollab} onOpenSharedWorkspace={onOpenSharedWorkspace} />
  </CanvasInteractionProvider>);
}

it('shows the four storage badges in grid and list views and exposes matching right-click actions', async () => {
  const states = ['local-only', 'synced', 'cloud-only', 'pinned-offline'] as const;
  useInkStore.setState({ documents: states.map((syncState) => ({ ...newDocument('board', syncState, syncState), syncState })) });
  const view = library();
  for (const label of ['仅存本地', '已同步', '仅留云端', '固定离线']) expect(screen.getByText(label)).toBeTruthy();
  fireEvent.contextMenu(screen.getByRole('button', { name: '打开 synced' }), { clientX: 30, clientY: 40 });
  for (const name of ['仅存本地', '上传至云端', '释放本机空间（仅留云端）', '下载到本地离线保存（固定本机）']) {
    expect(screen.getByRole('menuitem', { name })).toBeTruthy();
  }
  fireEvent.keyDown(document, { key: 'Escape' });
  fireEvent.click(screen.getByRole('radio', { name: '列表视图' }));
  expect(view.container.querySelectorAll('.is-list > .lib-cloud-state-badge')).toHaveLength(4);
  fireEvent.click(screen.getByRole('button', { name: '文档操作 synced' }));
  expect(screen.getByRole('menuitem', { name: '释放本机空间（仅留云端）' })).toBeTruthy();
});

it('shows an urgent countdown on trashed cards', () => {
  useInkStore.setState({ documents: [{ ...newDocument('board', 'Trash', 'trash'), trashedAt: Date.now() - 28 * 86_400_000 }] });
  const view = library({ kind: 'trash' });
  expect(screen.getByText('2 天后自动永久清理')).toBeTruthy();
  expect(view.container.querySelector('.is-trash-countdown.is-urgent')).toBeTruthy();
});

it('loads shared workspaces and opens their collaboration targets', async () => {
  const onOpenSharedWorkspace = vi.fn();
  useInkStore.setState({ workspaceSettings: { ...useInkStore.getState().workspaceSettings,
    syncEnabled: true, serverUrl: 'https://sync.example.test', authToken: 'token' } });
  request.mockResolvedValue(Response.json([{ workspace_id: 'shared-id', title: 'Joint notes', owner_name: 'Alex', role: 'editor', token: 'share-token' }]));
  library({ kind: 'shared' }, onOpenSharedWorkspace);
  fireEvent.click(await screen.findByRole('button', { name: '打开共享工作区 Joint notes' }));
  expect(screen.getByText('可编辑')).toBeTruthy();
  expect(onOpenSharedWorkspace).toHaveBeenCalledWith('shared-id', 'https://sync.example.test', 'share-token');
  expect(request.mock.calls[0][0]).toBe('https://sync.example.test/api/workspaces/shared-with-me');
});

it('opens the paste-link dialog from both the bookshelf header and the shared empty state', () => {
  const join = vi.fn();
  library({ kind: 'shared' }, vi.fn(), join);
  const triggers = screen.getAllByRole('button', { name: '加入协作 / 打开链接' });
  expect(triggers).toHaveLength(2);
  for (const trigger of triggers) fireEvent.click(trigger);
  expect(join).toHaveBeenCalledTimes(2);
});

it('opens directly into cloud settings and persists both preferences locally and to the account', async () => {
  useInkStore.setState({ workspaceSettings: { ...useInkStore.getState().workspaceSettings,
    syncEnabled: true, serverUrl: 'https://sync.example.test', authToken: 'token' } });
  request.mockImplementation(async (url) => String(url).endsWith('/api/storage/summary') ? Response.json({
    quota_bytes: 50 * 1024 ** 3, unlimited: false, used_bytes: 0, inkos_used_bytes: 0, dailyos_used_bytes: 0,
    trash_bytes: 0, max_file_bytes: 500 * 1024 ** 2, workspaces: [],
  }) : Response.json({}));
  render(<SettingsModal initialTab="cloud" onClose={noop} />);
  const syncTab = screen.getByRole('tab', { name: '同步与账号' });
  expect(syncTab.getAttribute('aria-selected')).toBe('true');
  fireEvent.click(screen.getByRole('tab', { name: '存储与备份' }));
  fireEvent.click(screen.getByRole('radio', { name: '默认仅保存在本机，按需手动上云' }));
  fireEvent.click(screen.getByRole('radio', { name: '始终打开书架' }));
  expect(useInkStore.getState().workspaceSettings.defaultSyncMode).toBe('local');
  expect(useInkStore.getState().workspaceSettings.startupBehavior).toBe('always_bookshelf');
  await waitFor(() => expect(request.mock.calls.filter(([, init]) => init?.method === 'PATCH')).toHaveLength(2));
  expect(request.mock.calls.filter(([, init]) => init?.method === 'PATCH').map(([, init]) => JSON.parse(String(init?.body))))
    .toEqual([{ inkos_default_sync_mode: 'local' }, { inkos_startup_behavior: 'always_bookshelf' }]);
});

it.each([false, true])('shows an optional sync server address only when the build lock is %s', (locked) => {
  vi.stubEnv('VITE_LOCK_SERVER_URL', String(locked));
  useInkStore.setState({ workspaceSettings: { ...useInkStore.getState().workspaceSettings, syncEnabled: true, serverUrl: 'https://sync.example.test' } });
  request.mockImplementation(async () => Response.json({}));
  render(<SettingsModal initialTab="cloud" onClose={noop} />);
  const serverAddress = screen.queryByLabelText('服务器地址') as HTMLInputElement | null;
  if (locked) expect(serverAddress).toBeNull();
  else expect(serverAddress?.required).toBe(false);
});

it('computes a deduplicated local workspace inventory including child document sources', async () => {
  const workspace = { ...newDocument('board', 'Root', 'root'), sourceSha256: 'same' };
  const child = { ...newDocument('pdf', 'Child', 'child'), parentWorkspaceId: workspace.id, sourceSha256: 'same' };
  await inkDb.documents.bulkPut([workspace, child]);
  // jsdom Blob loses its size through Node structuredClone, so keep this inventory fixture serializable.
  await inkDb.blobs.put({ sha256: 'same', blob: { size: 5, type: 'application/pdf' } as Blob });
  expect(await getLocalStorageSummary()).toMatchObject({ used_bytes: 5, workspaces: [{ workspace_id: 'root', bytes: 5, blob_count: 1 }] });
  render(<CloudStorageManager />);
  expect(await screen.findByText('本地 / 离线视图')).toBeTruthy();
  expect(await screen.findByText('Root')).toBeTruthy();
});

it.each([[79, 'normal'], [80, 'warning'], [95, 'critical']] as const)('renders the combined product quota at %s%% with %s styling', async (used, level) => {
  useInkStore.setState({ workspaceSettings: { ...useInkStore.getState().workspaceSettings,
    syncEnabled: true, serverUrl: 'https://sync.example.test' } });
  request.mockResolvedValue(Response.json({ quota_bytes: 100, unlimited: false, used_bytes: used, inkos_used_bytes: 70,
    dailyos_used_bytes: used - 70, trash_bytes: 3, max_file_bytes: 500 * 1024 ** 2, workspaces: [] }));
  const view = render(<CloudStorageManager />);
  await screen.findByText('云端空间');
  expect(view.container.querySelector(`[data-level="${level}"]`)).toBeTruthy();
  expect(view.container.querySelector<HTMLElement>('.cloud-storage-dailyos')?.style.width).toBe(`${used - 70}%`);
  expect(screen.getByRole('combobox', { name: '按需缓存容量上限' })).toBeTruthy();
  expect(screen.getByRole('combobox', { name: '按需缓存保留天数' })).toBeTruthy();
  await act(async () => undefined);
});
