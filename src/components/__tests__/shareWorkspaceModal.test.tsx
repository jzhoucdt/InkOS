// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runtimeAdapter } from '../../runtime/adapter';
import { useCollabStore } from '../../store/collabStore';
import { newDocument } from '../../store/library';
import { captureWorkspaceSnapshot } from '../../store/timeMachine';
import { useInkStore } from '../../store/useInkStore';
import {
  CollabHttpError, createWorkspaceShare, getWorkspaceShare, revokeWorkspaceShare,
  rotateWorkspaceShare, updateWorkspaceShare, type ShareSummary,
} from '../../sync/collabClient';
import { cacheShareToken, invalidateShareToken } from '../../sync/collabShareLink';
import { SyncHttpError } from '../../sync/syncClient';
import { waitForShareSync } from '../../sync/syncForShare';
import { resolveStudyWorkspace } from '../../store/workspaceModel';
import { ShareWorkspaceModal, type SyncBeforeShare } from '../ShareWorkspaceModal';
import { TopBar } from '../TopBar';

vi.mock('../../store/timeMachine', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../store/timeMachine')>(), captureWorkspaceSnapshot: vi.fn(),
}));
vi.mock('../../sync/collabClient', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../sync/collabClient')>(),
  createWorkspaceShare: vi.fn(), getWorkspaceShare: vi.fn(), revokeWorkspaceShare: vi.fn(),
  rotateWorkspaceShare: vi.fn(), updateWorkspaceShare: vi.fn(),
}));

const modalConfig = { serverUrl: 'https://sync.example.test', authToken: 'test-session' };
const workspaceId = 'test-workspace';
const shareId = 'test-share';
const token = 'initial-public-test-token';
const nextToken = 'rotated-public-test-token';
const noop = () => undefined;
const onSync = vi.fn<SyncBeforeShare>();
const writeText = vi.fn<(text: string) => Promise<void>>();
const getWorkspaceShareMock = vi.mocked(getWorkspaceShare);
const participant = { clientId: 'guest-test', nickname: '晓晓', color: '#bf634c', role: 'guest' } as const;

function summary(overrides: Partial<ShareSummary> = {}): ShareSummary {
  return {
    id: shareId, workspaceId, permission: 'view', allowMathOcr: false, hasPassword: false, expiresAt: null,
    createdAt: 100, updatedAt: 100, revoked: false, activeCount: 0, participants: [], ...overrides,
  };
}

describe('ShareWorkspaceModal', () => {
  let mount: HTMLDivElement;
  let root: Root;
  let addedDialogMethods: string[];
  let previousClipboard: PropertyDescriptor | undefined;

  beforeEach(() => {
    vi.resetAllMocks();
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    useCollabStore.setState(useCollabStore.getInitialState(), true);
    useInkStore.setState(useInkStore.getInitialState(), true);
    sessionStorage.clear();
    addedDialogMethods = [];
    const dialogPrototype = HTMLDialogElement.prototype;
    for (const [method, open] of [['showModal', true], ['close', false]] as const) {
      if (method in dialogPrototype) continue;
      Object.defineProperty(dialogPrototype, method, { configurable: true, value(this: HTMLDialogElement) { this.open = open; } });
      addedDialogMethods.push(method);
    }
    previousClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    getWorkspaceShareMock.mockResolvedValue({ share: null, shares: [] });
    onSync.mockResolvedValue(undefined);
    writeText.mockResolvedValue(undefined);
    mount = document.body.appendChild(document.createElement('div'));
    root = createRoot(mount);
  });

  afterEach(async () => {
    await act(() => root.unmount());
    Object.assign(runtimeAdapter, { platform: 'web' });
    mount.remove();
    if (previousClipboard) Object.defineProperty(navigator, 'clipboard', previousClipboard);
    else Reflect.deleteProperty(navigator, 'clipboard');
    for (const method of addedDialogMethods) Reflect.deleteProperty(HTMLDialogElement.prototype, method);
    vi.unstubAllGlobals();
  });

  async function renderModal(config = modalConfig) {
    await act(async () => root.render(<ShareWorkspaceModal workspaceId={workspaceId} title="学习笔记"
      config={config} onClose={noop} onSync={onSync} />));
  }

  function button(label: string): HTMLButtonElement {
    const found = Array.from(mount.querySelectorAll('button')).find((item) => item.textContent?.trim() === label);
    if (!found) throw new Error(`未找到按钮 ${label}`);
    return found;
  }

  async function click(label: string) {
    await act(async () => button(label).click());
  }

  function activeShare(overrides?: Partial<ShareSummary>) {
    const share = summary(overrides);
    useCollabStore.getState().setActiveShare(workspaceId, share);
    return share;
  }

  function customExpiryInput() {
    return mount.querySelector<HTMLInputElement>('input[name="custom-expiry"]')!;
  }

  async function enterDuration(duration: string) {
    const input = customExpiryInput();
    await act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, duration);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
  }

  it.each([false, true])('shows the external video privacy notice with an active share %s', async (sharing) => {
    if (sharing) activeShare();
    const workspace = newDocument('board', '学习笔记', workspaceId);
    workspace.workspace = resolveStudyWorkspace(workspace, [workspace]);
    useInkStore.setState({ documents: [workspace] });
    await renderModal();
    expect(mount.querySelector('.share-external-drive-notice')).toBeNull();

    await act(() => useInkStore.setState({ documents: [{ ...workspace, workspace: { ...workspace.workspace!, resources: [{
      id: 'mounted-lecture', kind: 'video', label: '课程.mp4', createdAt: 1,
      externalSource: { provider: 'baidu', fsId: '23', path: '/课程.mp4' },
    }] } }] }));
    expect(mount.querySelector('.share-external-drive-notice')?.textContent).toBe(
      '百度网盘 / 外部云盘视频受权限与体积限制暂不随分享同步（笔记与截帧引用正常共享）；如需共享该视频，请转存至您的 素幅 个人云盘',
    );
  });

  it('offers five expiry choices, defaults to seven days, and restores the issued link in the same session', async () => {
    const share = summary();
    vi.mocked(createWorkspaceShare).mockResolvedValue({ share, token, sharePath: `/s/${token}` });
    await renderModal();

    expect(getWorkspaceShareMock).toHaveBeenCalledWith(modalConfig, workspaceId, expect.any(AbortSignal));
    expect(button('👀 仅查看').getAttribute('aria-pressed')).toBe('true');
    expect(Array.from(mount.querySelectorAll('[aria-label="有效期预设"] button'), (item) => item.textContent)).toEqual([
      '24 小时', '7 天', '30 天', '永久', '自定义',
    ]);
    expect(mount.textContent).not.toContain('美赛档');
    expect(button('7 天').getAttribute('aria-pressed')).toBe('true');
    await click('创建分享');
    expect(onSync).toHaveBeenCalledExactlyOnceWith(workspaceId);
    expect(captureWorkspaceSnapshot).not.toHaveBeenCalled();
    expect(createWorkspaceShare).toHaveBeenCalledWith(modalConfig, { workspaceId, permission: 'view', allowMathOcr: false, expiresInHours: 168 });

    await click('复制链接');
    const link = `${location.origin}/s/${token}`;
    expect(writeText).toHaveBeenCalledWith(link);
    expect(button('已复制')).toBeDefined();
    await act(async () => root.render(null));
    await renderModal();
    expect(mount.querySelector<HTMLInputElement>('input[aria-label="公开链接"]')?.value).toBe(link);
  });

  it.each(['missing', 'denied'])('focuses and selects the complete link when clipboard access is %s', async (access) => {
    activeShare();
    cacheShareToken(shareId, token);
    if (access === 'missing') Reflect.deleteProperty(navigator, 'clipboard');
    else writeText.mockRejectedValueOnce(new DOMException('Denied', 'NotAllowedError'));
    await renderModal();
    await click('复制链接');

    const input = mount.querySelector<HTMLInputElement>('input[aria-label="公开链接"]')!;
    expect(document.activeElement).toBe(input);
    expect(input.value).toBe(`${location.origin}/s/${token}`);
    expect(input.selectionStart).toBe(0);
    expect(input.selectionEnd).toBe(input.value.length);
    expect(mount.textContent).toContain('已选中链接，请使用系统复制快捷键。');
    expect(mount.textContent).not.toContain('已复制链接');
  });

  it('ignores a delayed clipboard failure after a new link has been copied', async () => {
    activeShare();
    cacheShareToken(shareId, token);
    let deny!: () => void;
    writeText.mockImplementationOnce(() => new Promise<void>((_, reject) => {
      deny = () => reject(new Error('Denied'));
    }));
    await renderModal();
    await click('复制链接');
    await act(() => cacheShareToken(shareId, nextToken));
    await click('复制链接');
    await act(async () => deny());
    expect(writeText).toHaveBeenLastCalledWith(`${location.origin}/s/${nextToken}`);
    expect(mount.textContent).toContain('已复制链接');
    expect(mount.textContent).not.toContain('已选中链接');
  });

  it('uses the desktop sync server origin for new, cached and rotated public links', async () => {
    Object.assign(runtimeAdapter, { platform: 'tauri' });
    const origin = 'https://sync.example.test:8443';
    const config = { ...modalConfig, serverUrl: `${origin}/sync/` };
    const share = summary();
    vi.mocked(createWorkspaceShare).mockResolvedValue({ share, token, sharePath: `/s/${token}` });
    vi.mocked(rotateWorkspaceShare).mockResolvedValue({ share, token: nextToken, sharePath: `/s/${nextToken}` });
    await renderModal(config);
    await click('创建分享');
    expect(createWorkspaceShare).toHaveBeenCalledWith(config, expect.objectContaining({ workspaceId }));
    await click('复制链接');
    expect(writeText).toHaveBeenLastCalledWith(`${origin}/s/${token}`);

    await act(async () => root.render(null));
    await renderModal(config);
    expect(mount.querySelector<HTMLInputElement>('input[aria-label="公开链接"]')?.value).toBe(`${origin}/s/${token}`);
    await click('重置链接');
    await click('确认重置');
    expect(rotateWorkspaceShare).toHaveBeenCalledWith(config, shareId);
    await click('复制链接');
    expect(writeText).toHaveBeenLastCalledWith(`${origin}/s/${nextToken}`);
  });

  it.each(['/', 'http://tauri.localhost/sync', 'tauri://localhost', 'ftp://sync.example.test'])(
    'does not offer a desktop link for an invalid sync server %s', async (serverUrl) => {
      Object.assign(runtimeAdapter, { platform: 'tauri' });
      activeShare();
      cacheShareToken(shareId, token);
      await renderModal({ ...modalConfig, serverUrl });
      expect(mount.querySelector('input[aria-label="公开链接"]')).toBeNull();
      expect(mount.textContent).toContain('启用云同步并连接服务器');
    },
  );

  it('validates a custom duration in hours, previews its expiry, and submits the chosen hours', async () => {
    const share = summary({ expiresAt: 100 + 12 * 3600, expiresInHours: 12 });
    vi.mocked(createWorkspaceShare).mockResolvedValue({ share, token, sharePath: `/s/${token}` });
    await renderModal();
    await click('自定义');
    await click('小时');

    for (const invalid of ['', '0', '8761']) {
      await enterDuration(invalid);
      expect(customExpiryInput().getAttribute('aria-invalid')).toBe('true');
      expect(button('创建分享').disabled).toBe(true);
      expect(mount.textContent).toContain('请输入 1 小时至 365 天的有效期。');
    }

    await enterDuration('12');
    expect(customExpiryInput().getAttribute('aria-invalid')).toBe('false');
    expect(mount.textContent).toContain('预计到期：');
    await click('创建分享');
    expect(createWorkspaceShare).toHaveBeenCalledWith(modalConfig, expect.objectContaining({ expiresInHours: 12 }));
  });

  it('converts custom days to hours and accepts the 365-day boundary in a patch', async () => {
    const share = activeShare();
    vi.mocked(updateWorkspaceShare).mockResolvedValue({ share });
    await renderModal();
    await click('自定义');
    await click('天');
    await enterDuration('366');
    expect(button('保存设置').disabled).toBe(true);
    await enterDuration('365');
    expect(button('保存设置').disabled).toBe(false);
    await click('保存设置');
    expect(updateWorkspaceShare).toHaveBeenCalledWith(modalConfig, shareId, { expiresInHours: 8760 });
  });

  it.each([
    { expiresInHours: 96, expiresAt: 200000, duration: '4', unit: '天' },
    { expiresInHours: 12, expiresAt: 100000, duration: '12', unit: '小时' },
    { expiresAt: 100 + 96 * 3600, duration: '4', unit: '天' },
    { expiresAt: 101 + 12 * 3600, duration: '12', unit: '小时' },
    { expiresAt: 101 + 9600 * 3600, duration: '365', unit: '天' },
  ])('rehydrates a saved custom expiry as $duration $unit', async ({ expiresInHours, expiresAt, duration, unit }) => {
    activeShare({ expiresInHours, expiresAt, updatedAt: 101 });
    await renderModal();
    expect(button('自定义').getAttribute('aria-pressed')).toBe('true');
    expect(customExpiryInput().value).toBe(duration);
    expect(button(unit).getAttribute('aria-pressed')).toBe('true');
    expect(mount.textContent).toContain(`预计到期：${new Date(expiresAt * 1000).toLocaleString('zh-CN')}`);
    expect(button('保存设置').disabled).toBe(true);
  });

  it('starts creating the share when the pending push is aborted at four seconds and keeps the notice with the issued link', async () => {
    const push = vi.fn((signal: AbortSignal) => new Promise<void>((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    }));
    onSync.mockImplementation(() => waitForShareSync(push));
    const shareClient = await vi.importActual<typeof import('../../sync/collabClient')>('../../sync/collabClient');
    vi.mocked(createWorkspaceShare).mockImplementation(shareClient.createWorkspaceShare);
    let respond!: (response: Response) => void;
    const fetchMock = vi.fn(() => new Promise<Response>((resolve) => { respond = resolve; }));
    vi.stubGlobal('fetch', fetchMock);
    await renderModal();
    vi.useFakeTimers();
    try {
      await click('创建分享');
      await act(() => vi.advanceTimersByTimeAsync(3999));
      expect(push).toHaveBeenCalledOnce();
      const [[deadline]] = push.mock.calls;
      expect(deadline.aborted).toBe(false);
      expect(fetchMock).not.toHaveBeenCalled();
      expect(button('正在保存…')).toBeDefined();
      await act(() => vi.advanceTimersByTimeAsync(1));
      expect(deadline.aborted).toBe(true);
      expect(fetchMock).toHaveBeenCalledExactlyOnceWith(`${modalConfig.serverUrl}/api/shares`, expect.objectContaining({ method: 'POST' }));
      expect(mount.textContent).toContain('后台仍在同步，已优先生成分享链接');

      await act(() => respond(Response.json({ share: summary(), token, sharePath: `/s/${token}` })));
      expect(mount.querySelector<HTMLInputElement>('input[aria-label="公开链接"]')?.value).toContain(token);
      expect(mount.textContent).toContain('后台仍在同步，已优先生成分享链接');
      expect(mount.textContent).not.toContain('正在保存…');
    } finally {
      vi.useRealTimers();
    }
  });

  it('clears the sync timeout notice on share failure and allows a successful retry', async () => {
    onSync.mockResolvedValueOnce({ timedOut: true });
    vi.mocked(createWorkspaceShare)
      .mockRejectedValueOnce(new CollabHttpError(503))
      .mockResolvedValueOnce({ share: summary(), token, sharePath: `/s/${token}` });
    await renderModal();
    await click('创建分享');
    expect(mount.querySelector('[role="alert"]')?.textContent).toContain('分享服务暂不可用');
    expect(mount.textContent).not.toContain('后台仍在同步');
    expect(mount.querySelector('input[aria-label="公开链接"]')).toBeNull();
    expect(button('创建分享').disabled).toBe(false);
    await click('创建分享');
    expect(mount.querySelector('[role="alert"]')).toBeNull();
    expect(mount.querySelector<HTMLInputElement>('input[aria-label="公开链接"]')?.value).toBe(`${location.origin}/s/${token}`);
    expect(mount.textContent).not.toContain('后台仍在同步');
  });

  it.each([401, 403])('surfaces a push authentication error (%i) before trying to create a share', async (status) => {
    onSync.mockImplementation(() => waitForShareSync(() => Promise.reject(new SyncHttpError(status))));
    await renderModal();
    await click('创建分享');
    expect(mount.querySelector('[role="alert"]')?.textContent).toContain('请重新登录云同步账号');
    expect(createWorkspaceShare).not.toHaveBeenCalled();
  });

  it('syncs, captures a named safety snapshot, and only then creates an edit share', async () => {
    vi.mocked(createWorkspaceShare).mockResolvedValue({ share: summary({ permission: 'edit' }), token, sharePath: `/s/${token}` });
    await renderModal();
    await click('✏️ 多人实时协作编辑');
    await click('创建分享');

    expect(captureWorkspaceSnapshot).toHaveBeenCalledWith(workspaceId, 'safety', '开启协作分享前自动保底');
    expect(onSync.mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(captureWorkspaceSnapshot).mock.invocationCallOrder[0]);
    expect(vi.mocked(captureWorkspaceSnapshot).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(createWorkspaceShare).mock.invocationCallOrder[0]);
    expect(mount.textContent).toContain('已自动在时光机保存「开启协作分享前自动保底」快照');
  });

  it('keeps editing disabled when synchronization or the safety backup fails', async () => {
    activeShare();
    onSync.mockRejectedValueOnce(new Error('同步失败'));
    vi.mocked(captureWorkspaceSnapshot).mockRejectedValueOnce(new Error('无法保存快照'));
    await renderModal();
    await click('✏️ 多人实时协作编辑');

    await click('保存设置');
    expect(mount.querySelector('[role="alert"]')?.textContent).toBe('同步失败');
    expect(captureWorkspaceSnapshot).not.toHaveBeenCalled();
    expect(updateWorkspaceShare).not.toHaveBeenCalled();

    await click('保存设置');
    expect(mount.querySelector('[role="alert"]')?.textContent).toBe('无法保存快照');
    expect(updateWorkspaceShare).not.toHaveBeenCalled();
  });

  it('upgrades a view share with a safety snapshot and submits only changed settings', async () => {
    const share = activeShare({ hasPassword: true, expiresAt: 1796600000 });
    const updated = { ...share, permission: 'edit' as const, allowMathOcr: true, hasPassword: false, expiresAt: null };
    vi.mocked(updateWorkspaceShare).mockResolvedValue({ share: updated });
    await renderModal();
    expect(mount.textContent).toContain('已锁定');
    expect(button('保存设置').disabled).toBe(true);
    await click('✏️ 多人实时协作编辑');
    await act(() => mount.querySelector<HTMLInputElement>('input[role="switch"]')?.click());
    await click('清除密码');
    expect(mount.querySelector<HTMLInputElement>('input[name="room-password"]')?.disabled).toBe(true);
    await click('永久');
    await click('保存设置');

    expect(captureWorkspaceSnapshot).toHaveBeenCalledOnce();
    expect(updateWorkspaceShare).toHaveBeenCalledWith(modalConfig, shareId, {
      permission: 'edit', allowMathOcr: true, clearPassword: true, clearExpiry: true,
    });
    expect(useCollabStore.getState().activeShareByWorkspace[workspaceId]).toEqual(updated);
    expect(button('保存设置').disabled).toBe(true);
  });

  it('replaces a room password without rescheduling the expiry', async () => {
    const share = activeShare({ hasPassword: true, expiresAt: 1796600000 });
    vi.mocked(updateWorkspaceShare).mockResolvedValue({ share });
    await renderModal();
    const password = mount.querySelector<HTMLInputElement>('input[name="room-password"]')!;
    await act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(password, 'test password');
      password.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await click('保存设置');
    expect(updateWorkspaceShare).toHaveBeenCalledWith(modalConfig, shareId, { password: 'test password' });
    expect(password.value).toBe('');
    expect(onSync).not.toHaveBeenCalled();
  });

  it('removes a remotely invalidated link from the open dialog and keeps a newer issued link', async () => {
    activeShare();
    cacheShareToken(shareId, token);
    await renderModal();
    const currentLink = () => mount.querySelector<HTMLInputElement>('input[aria-label="公开链接"]')?.value;
    expect(currentLink()).toContain(token);
    await act(() => invalidateShareToken(shareId, token));
    expect(currentLink()).toBeUndefined();
    expect(mount.textContent).toContain('加密哈希');

    const storage = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('Storage disabled'); });
    try {
      await act(() => cacheShareToken(shareId, nextToken));
      await act(() => invalidateShareToken(shareId, token));
      expect(currentLink()).toContain(nextToken);
    } finally {
      storage.mockRestore();
      await act(() => cacheShareToken(shareId, null));
    }
  });

  it('can retry a failed lookup and confirms rotation or revocation inline', async () => {
    const share = summary({ activeCount: 1, participants: [participant] });
    getWorkspaceShareMock.mockRejectedValueOnce(new CollabHttpError(429, 30)).mockResolvedValueOnce({ share, shares: [share] });
    vi.mocked(rotateWorkspaceShare).mockResolvedValue({ share, token: nextToken, sharePath: `/s/${nextToken}` });
    vi.mocked(revokeWorkspaceShare).mockResolvedValue({ ok: true, id: shareId });
    await renderModal();
    expect(mount.querySelector('[role="alert"]')?.textContent).toContain('30 秒');
    await click('重试');
    expect(mount.textContent).toContain('加密哈希');
    expect(mount.textContent).toContain('晓晓');
    expect(mount.textContent).toContain('协作者');

    await click('重置链接');
    expect(rotateWorkspaceShare).not.toHaveBeenCalled();
    await click('取消');
    expect(rotateWorkspaceShare).not.toHaveBeenCalled();
    await click('重置链接');
    await click('确认重置');
    expect(rotateWorkspaceShare).toHaveBeenCalledWith(modalConfig, shareId);
    expect(mount.querySelector<HTMLInputElement>('input[aria-label="公开链接"]')?.value).toContain(nextToken);

    await click('停止分享');
    expect(revokeWorkspaceShare).not.toHaveBeenCalled();
    await click('确认停止');
    expect(revokeWorkspaceShare).toHaveBeenCalledWith(modalConfig, shareId);
    expect(useCollabStore.getState().activeShareByWorkspace[workspaceId]).toBeNull();
    expect(sessionStorage.getItem(`inkos:share-token:${shareId}`)).toBeNull();
  });

  it('opens sharing from the toolbar overflow and toggles teammate follow', async () => {
    activeShare({ activeCount: 1, participants: [participant] });
    useCollabStore.setState({ mode: 'owner', workspaceId, participants: [participant] });
    const doc = newDocument('board', '学习笔记', workspaceId);
    await act(async () => root.render(<TopBar document={doc} zoom={1} historyTarget={`board:${workspaceId}`}
      onZoomChange={noop} onFit={noop} onOpen={noop} onSettings={noop} onCloudAuth={noop} onAbout={noop}
      onExport={noop} onCommand={noop} onScratchpad={noop} />));

    const buttonByLabel = (label: string) => mount.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;
    expect(buttonByLabel('分享 · 1').querySelector('.collab-live-dot')).not.toBeNull();
    expect(buttonByLabel('跟随 晓晓 · 协作者').title).toBe('点击跟随 晓晓');
    expect(buttonByLabel('召唤大家跟我看').dataset.testid).toBe('spotlight-button');
    await act(() => buttonByLabel('跟随 晓晓 · 协作者').click());
    expect(useCollabStore.getState().followingClientId).toBe(participant.clientId);
    expect(mount.textContent).toContain('正在跟随 晓晓');
    expect(buttonByLabel('跟随 晓晓 · 协作者').title).toBe('正在跟随 晓晓 · 点击退出');
    await act(() => buttonByLabel('设置').click());
    expect(useCollabStore.getState()).toMatchObject({ followingClientId: participant.clientId, followPaused: false });
    await act(() => buttonByLabel('放大').click());
    const control = (id: string) => mount.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`)!;
    expect(control('follow-pill').textContent).toContain('已暂停跟随 晓晓');
    await act(() => control('follow-resume').click());
    expect(useCollabStore.getState()).toMatchObject({ followingClientId: participant.clientId, followPaused: false });
    await act(() => buttonByLabel('退出跟随').click());
    expect(useCollabStore.getState().followingClientId).toBeNull();
    await act(() => useCollabStore.setState({
      spotlight: { type: 'spotlight', clientId: participant.clientId, color: participant.color, userName: participant.nickname, timestamp: 1 },
      followers: [participant.clientId],
    }));
    expect(control('follower-count').textContent).toBe('有 1 人正在跟随你');
    expect(control('spotlight-toast').textContent).toContain('晓晓 正在演示');
    await act(() => control('spotlight-follow').click());
    expect(control('spotlight-toast')).toBeNull();
    expect(control('follower-count')).toBeNull();
    expect(useCollabStore.getState().followingClientId).toBe(participant.clientId);
    await act(() => control('follow-exit').click());
    await act(() => buttonByLabel('更多操作').click());
    const shareMenuItem = Array.from(mount.querySelectorAll<HTMLButtonElement>('button[data-menu-item]'))
      .find((item) => item.textContent?.trim() === '分享 · 1')!;
    await act(() => shareMenuItem.click());
    expect(mount.querySelector('dialog[open]')?.textContent).toContain('分享工作区');
  });
});
