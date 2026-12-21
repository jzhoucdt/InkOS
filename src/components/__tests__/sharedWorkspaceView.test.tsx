// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useCollabStore } from '../../store/collabStore';
import { newDocument } from '../../store/library';
import { useTransferStore } from '../../store/transferStore';
import { useInkStore } from '../../store/useInkStore';
import { prepareGuestCollabRoom } from '../../sync/collabBridge';
import { CollabHttpError, fetchShareInfo, unlockShare, type ShareBootstrap, type ShareInfo } from '../../sync/collabClient';
import { fetchShareSkeletonBundle } from '../../sync/shareBundle';
import { createSyncOperation } from '../../sync/syncClient';
import { SharedWorkspaceView } from '../SharedWorkspaceView';

vi.mock('../../sync/collabClient', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../sync/collabClient')>(),
  fetchShareInfo: vi.fn(), unlockShare: vi.fn(),
}));
vi.mock('../../sync/collabBridge', () => ({ prepareGuestCollabRoom: vi.fn() }));
vi.mock('../../sync/shareBundle', () => ({ fetchShareSkeletonBundle: vi.fn() }));
vi.mock('../StudyWorkspaceView', () => ({
  StudyWorkspaceView: ({ readOnly }: { readOnly: boolean }) => <div data-testid="study-workspace" data-readonly={readOnly} />,
}));
vi.mock('../FloatingPenBox', () => ({ FloatingPenBox: () => <div data-testid="pen-box" /> }));
vi.mock('../CloudAuthModal', () => ({
  CloudAuthModal: ({ serverUrl: target, onSuccess, onClose }: { serverUrl: string; onSuccess(): void; onClose(): void }) => <div role="dialog" aria-label="登录服务器账号" data-server={target}>
    <button type="button" onClick={onSuccess}>模拟登录成功</button><button type="button" onClick={onClose}>关闭登录</button>
  </div>,
}));

const token = 'room-token-abcdefghijk';
const serverUrl = 'https://sync.example.test';
const workspace = newDocument('pdf', '微积分笔记', 'doc-shared');
workspace.pageCount = 5;
const otherWorkspace = newDocument('board', '我的私人白板', 'doc-personal');
const participant = { clientId: 'host', nickname: '小周', color: '#3b82f6', role: 'owner' as const };
const roomInfo: ShareInfo = {
  shareId: 'share-123', workspaceId: workspace.id, title: workspace.title,
  permission: 'view', allowMathOcr: false, requiresPassword: false, unlocked: true,
  expiresAt: null, activeCount: 1, participants: [participant],
};
const bootstrap: ShareBootstrap = {
  share: { id: roomInfo.shareId, workspaceId: workspace.id, permission: 'view', allowMathOcr: false,
    hasPassword: false, expiresAt: null, activeCount: 1 },
  cursor: 12, workspace, documents: [workspace], strokes: [], notes: [], clips: [], images: [], spatialLinks: [],
  blobHashes: [], participants: [participant],
};

describe('SharedWorkspaceView', () => {
  let host: HTMLDivElement;
  let root: Root;
  let leave: ReturnType<typeof vi.fn<() => void>>;
  const connect = vi.fn(() => useCollabStore.setState({ connectionStatus: 'connected' }));
  const applyIncremental = vi.fn(async () => undefined);
  const replaceBootstrap = vi.fn(async () => undefined);
  const hydrateTargetChunk = vi.fn(async () => undefined);
  const applyMetaChunk = vi.fn(async () => undefined);

  function serveBootstrap(content: ShareBootstrap) {
    vi.mocked(fetchShareSkeletonBundle).mockImplementation(async (_server, _token, _session, _signal, { onSnapshot }) => {
      await onSnapshot(content);
      return { cursor: content.cursor, source: 'bootstrap', skeleton: false };
    });
  }

  beforeEach(() => {
    vi.resetAllMocks();
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    window.localStorage.clear();
    window.localStorage.setItem('inkos-share-nickname', '小李');
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
    useCollabStore.setState(useCollabStore.getInitialState(), true);
    useTransferStore.getState().resetTransferStore();
    useInkStore.setState({ ...useInkStore.getInitialState(), documents: [otherWorkspace] }, true);
    leave = vi.fn(() => useCollabStore.setState(useCollabStore.getInitialState(), true));
    vi.mocked(fetchShareInfo).mockResolvedValue(roomInfo);
    serveBootstrap(bootstrap);
    connect.mockImplementation(() => useCollabStore.setState({ connectionStatus: 'connected' }));
    vi.mocked(prepareGuestCollabRoom).mockImplementation(async ({ bootstrap: content, token: roomToken, onSnapshotReady }) => {
      useCollabStore.setState({ mode: 'guest', shareToken: roomToken, shareId: content.share.id,
        workspaceId: content.workspace.id, permission: content.share.permission,
        participants: content.participants });
      useInkStore.setState({ documents: content.documents });
      onSnapshotReady?.();
      return { leave, connect, applyIncremental, replaceBootstrap, hydrateTargetChunk, applyMetaChunk };
    });
  });

  afterEach(async () => {
    await act(() => root.unmount());
    host.remove();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  async function render(activeToken = token) {
    await act(() => root.render(<SharedWorkspaceView token={activeToken} serverUrl={serverUrl} />));
  }

  async function enter() {
    await act(() => host.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })));
  }

  async function fill(name: string, value: string) {
    const input = host.querySelector<HTMLInputElement>(`input[name="${name}"]`)!;
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    await act(() => {
      setValue?.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
  }

  it('joins public links without a sign-in prompt, remembers the guest name, and shows read-only content', async () => {
    await render();
    expect(fetchShareInfo).toHaveBeenCalledWith(serverUrl, token, expect.any(AbortSignal), { prepareBundle: true });
    expect(host.textContent).toContain(workspace.title);
    expect(host.textContent).toContain('1 人在线');
    expect(host.querySelector<HTMLInputElement>('input[name="nickname"]')?.value).toBe('小李');
    expect(host.querySelector('input[type="password"]')).toBeNull();
    expect(document.head.querySelector('meta[name="robots"]')?.getAttribute('content')).toBe('noindex, nofollow');
    expect(document.head.querySelector('meta[name="referrer"]')?.getAttribute('content')).toBe('no-referrer');
    await fill('nickname', '访客一号');
    await enter();
    expect(unlockShare).not.toHaveBeenCalled();
    expect(fetchShareSkeletonBundle).toHaveBeenCalledWith(serverUrl, token, undefined, expect.any(AbortSignal), expect.any(Object));
    expect(window.localStorage.getItem('inkos-share-nickname')).toBe('访客一号');
    expect(host.querySelector('[data-testid="study-workspace"]')?.getAttribute('data-readonly')).toBe('true');
    expect(host.querySelector('[data-testid="pen-box"]')).toBeNull();
    expect(host.querySelector('[aria-label="下一页"]')).toBeTruthy();
    expect(host.textContent).not.toContain(otherWorkspace.title);
  });

  it('keeps the shared workspace visible when the snapshot has malformed presence entries', async () => {
    const participants = [participant, 'legacy-client-id', null, { clientId: 'unnamed' }];
    serveBootstrap({ ...bootstrap, participants: participants as ShareBootstrap['participants'] });
    await render();
    await enter();
    expect(host.querySelector('[data-testid="study-workspace"]')).toBeTruthy();
    expect(Array.from(host.querySelectorAll('.collab-initial'), (initial) => initial.textContent)).toEqual(['小', '·']);
  });

  it('unlocks a password room before fetching the bundle and clearly handles a wrong password', async () => {
    vi.mocked(fetchShareInfo).mockResolvedValue({ ...roomInfo, permission: 'edit', requiresPassword: true, unlocked: false });
    vi.mocked(unlockShare).mockRejectedValueOnce(new CollabHttpError(401)).mockResolvedValueOnce({ sessionToken: 'unlocked', expiresAt: 1234 });
    serveBootstrap({ ...bootstrap, share: { ...bootstrap.share, permission: 'edit', hasPassword: true } });
    await render();
    expect(host.querySelector('input[type="password"]')).toBeTruthy();
    await fill('password', 'incorrect');
    await enter();
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('房间密码不正确');
    expect(fetchShareSkeletonBundle).not.toHaveBeenCalled();
    await fill('password', 'correct');
    await enter();
    expect(unlockShare).toHaveBeenLastCalledWith(serverUrl, token, 'correct', expect.any(AbortSignal));
    expect(fetchShareSkeletonBundle).toHaveBeenCalledWith(serverUrl, token, 'unlocked', expect.any(AbortSignal), expect.any(Object));
    expect(prepareGuestCollabRoom).toHaveBeenCalledWith(expect.objectContaining({ sessionToken: 'unlocked' }));
    expect(host.querySelector('[data-testid="pen-box"]')).toBeTruthy();
    expect(Object.values(window.localStorage)).not.toContain('correct');
  });

  it('renders the snapshot while ink is pending and connects from the finished bundle cursor', async () => {
    const operation = { ...createSyncOperation('strokes', workspace.id, 'stroke-13', undefined), cursor: 13 };
    let resumeInk!: () => void;
    const pendingInk = new Promise<void>((resolve) => { resumeInk = resolve; });
    vi.mocked(fetchShareSkeletonBundle).mockImplementation(async (_server, _token, _session, _signal, { onSnapshot, onIncremental }) => {
      await onSnapshot(bootstrap);
      await pendingInk;
      await onIncremental([operation]);
      return { cursor: 14, source: 'bundle', skeleton: false };
    });
    await render();
    await enter();
    expect(host.querySelector('[data-testid="study-workspace"]')).toBeTruthy();
    expect(host.querySelector('[role="status"]')?.textContent).toContain('正在载入共享墨迹');
    expect(applyIncremental).not.toHaveBeenCalled();
    expect(connect).not.toHaveBeenCalled();
    await act(() => resumeInk());
    expect(applyIncremental).toHaveBeenCalledWith([operation]);
    expect(connect).toHaveBeenCalledWith(14, 'bundle');
  });

  it('shows byte progress after stage one has taken more than 400 ms', async () => {
    vi.useFakeTimers();
    let finishStage1!: () => void;
    vi.mocked(fetchShareSkeletonBundle).mockImplementation(async (_server, _token, _session, _signal, { onStage1Progress }) => {
      onStage1Progress?.({ loadedBytes: 25, totalBytes: 100, percent: 25 });
      await new Promise<void>((resolve) => { finishStage1 = resolve; });
      return { cursor: bootstrap.cursor, source: 'bootstrap', skeleton: false };
    });
    await render();
    await enter();
    await act(async () => { await vi.advanceTimersByTimeAsync(401); });
    expect(host.textContent).toContain('正在加载工作区 · 25%');
    finishStage1();
    await act(async () => { await Promise.resolve(); });
  });

  it('shows the invalid-link card for unavailable rooms', async () => {
    vi.mocked(fetchShareInfo).mockRejectedValue(new CollabHttpError(404));
    await render();
    expect(host.querySelector('h1')?.textContent).toBe('分享链接已失效');
    expect(host.querySelector('form')).toBeNull();
  });

  it('opens inline auth on web and reloads the share in place after login', async () => {
    vi.mocked(fetchShareInfo).mockRejectedValueOnce(new CollabHttpError(401, null, 'Authentication required', 'LOGIN_REQUIRED'))
      .mockResolvedValueOnce(roomInfo);
    await render();
    expect(host.querySelector('h1')?.textContent).toBe('需要登录');
    const login = Array.from(host.querySelectorAll('button')).find((button) => button.textContent?.includes('登录以继续'))!;
    await act(() => login.click());
    expect(host.querySelector('[role="dialog"]')?.getAttribute('data-server')).toBe(serverUrl);
    expect(window.location.pathname).not.toBe('/login');
    await act(() => Array.from(host.querySelectorAll('button')).find((button) => button.textContent === '模拟登录成功')!.click());
    expect(fetchShareInfo).toHaveBeenCalledTimes(2);
    expect(host.textContent).toContain(roomInfo.title);
  });

  it('blocks a retry until the Retry-After cooldown ends', async () => {
    vi.useFakeTimers();
    vi.mocked(fetchShareInfo).mockRejectedValueOnce(new CollabHttpError(429, 2)).mockResolvedValueOnce(roomInfo);
    await render();
    const retry = host.querySelector<HTMLButtonElement>('button')!;
    expect(retry.disabled).toBe(true);
    expect(retry.textContent).toContain('2 秒后重试');
    await act(() => vi.advanceTimersByTimeAsync(2000));
    expect(retry.disabled).toBe(false);
    await act(() => retry.click());
    expect(host.querySelector('h1')?.textContent).toBe(workspace.title);
  });

  it.each([['revoked', '房主已停止分享'], ['rotated', '分享链接已更新']])('updates editing permissions live and releases a %s room', async (reason, title) => {
    await render();
    await enter();
    await act(() => useCollabStore.setState({ permission: 'edit' }));
    expect(host.querySelector('[data-testid="study-workspace"]')?.getAttribute('data-readonly')).toBe('false');
    expect(host.querySelector('[data-testid="pen-box"]')).toBeTruthy();
    await act(() => useCollabStore.setState({ permission: 'view' }));
    expect(host.querySelector('[data-testid="pen-box"]')).toBeNull();
    await act(() => useCollabStore.setState({ connectionStatus: 'closed', closedReason: reason }));
    expect(host.querySelector('h1')?.textContent).toBe(title);
    expect(host.querySelector('[data-testid="study-workspace"]')).toBeNull();
    expect(leave).toHaveBeenCalledOnce();
  });

  it('shows and dismisses a rejected-edit notice', async () => {
    await render();
    await enter();
    await act(() => useCollabStore.setState({ operationNotice: '这次编辑未能保存到协作房间。' }));
    expect(host.querySelector('[role="status"]')?.textContent).toContain('这次编辑未能保存到协作房间。');
    await act(() => host.querySelector<HTMLButtonElement>('[aria-label="关闭提示"]')!.click());
    expect(host.querySelector('[role="status"]')).toBeNull();
  });

  it('shows quiet room range labels in the toolbar while active or recent', async () => {
    vi.useFakeTimers();
    await render();
    await enter();
    const toolbar = host.querySelector('header')!;
    const pill = () => toolbar.querySelector('[data-transfer-pill]');
    expect(pill()).toBeNull();
    const transfers = useTransferStore.getState();
    const sha256 = 'a'.repeat(64);
    await act(() => {
      transfers.startTransfer({ id: 'room-transfer', workspaceId: workspace.id, sha256, name: 'Paper.pdf',
        direction: 'download', channel: 'range', loadedBytes: 0, totalBytes: 0 });
    });
    expect(pill()?.textContent).toBe('☁️ 云端按页加载');
    expect(pill()?.getAttribute('data-transfer-state')).toBe('active');
    await act(() => {
      transfers.removeTransfer('room-transfer');
      useCollabStore.getState().setLastBlobSource({ channel: 'range', sha256, name: 'Paper.pdf' });
    });
    expect(pill()?.textContent).toBe('☁️ 云端按页加载');
    expect(pill()?.getAttribute('data-transfer-state')).toBe('recent');
    expect(toolbar.querySelector('[data-transfer-popover]')).toBeNull();
    await act(() => vi.advanceTimersByTimeAsync(5000));
    expect(pill()).toBeNull();
  });

  it('releases the room when the component changes to a different token', async () => {
    await render();
    await enter();
    const nextToken = 'other-room-abcdefghijkl';
    await render(nextToken);
    expect(leave).toHaveBeenCalledOnce();
    expect(fetchShareInfo).toHaveBeenLastCalledWith(serverUrl, nextToken, expect.any(AbortSignal), { prepareBundle: true });
    expect(host.querySelector('form')).toBeTruthy();
  });
});
