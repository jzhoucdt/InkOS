// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CanvasInteractionProvider } from '../../canvas/canvasInteraction';
import { inkDb } from '../../db/inkDb';
import { parseInkOsLink } from '../../runtime/deepLink';
import { newDocument } from '../../store/library';
import { useCloudQuotaNotice } from '../../sync/cloudQuotaNotice';
import { type WorkspaceSharePolicy } from '../../sync/aclClient';
import { useInkStore } from '../../store/useInkStore';
import { CloudAuthModal } from '../CloudAuthModal';
import { ForkWorkspaceButton, SharedWorkspaceView } from '../SharedWorkspaceView';
import { LayerPanel } from '../LayerPanel';
import { LibraryView } from '../LibraryView';
import { ShareWorkspaceModal } from '../ShareWorkspaceModal';

const lifeosApi = vi.hoisted(() => ({
  fetchLifeosIdConfig: vi.fn(),
  validateInviteCode: vi.fn(),
  sendLifeosSmsCode: vi.fn(),
  registerLifeosId: vi.fn(),
  loginLifeosId: vi.fn(),
  fetchLifeosMe: vi.fn(),
}));

const oidcApi = vi.hoisted(() => ({ fetchOidcConfig: vi.fn() }));

vi.mock('../../sync/ssoClient', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../sync/ssoClient')>(),
  ...lifeosApi,
}));

vi.mock('../../auth/oidcClient', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../auth/oidcClient')>(),
  ...oidcApi,
}));

const config = { serverUrl: 'https://sync.example.test', authToken: 'session-token' };
const workspaceId = 'workspace-5c';
const noop = () => undefined;
const request = vi.fn<typeof fetch>();
let policy: WorkspaceSharePolicy;

function makePolicy(overrides: Partial<WorkspaceSharePolicy> = {}): WorkspaceSharePolicy {
  return {
    workspace_id: workspaceId,
    link_access: 'public_view',
    allow_fork_export: false,
    protect_owner_layer: false,
    has_password: false,
    expires_at: null,
    share_token: 'share-token',
    share_url: '/s/share-token',
    share_id: 'share-id',
    members: [{ user_id: 'member-1', display_name: 'Alex Chen', masked_contact: 'a***@example.test', role: 'editor' }],
    ...overrides,
  };
}

function setJsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

function dialogPolyfill() {
  if (!HTMLDialogElement.prototype.showModal) {
    Object.defineProperty(HTMLDialogElement.prototype, 'showModal', { configurable: true, value(this: HTMLDialogElement) { this.open = true; } });
  }
  if (!HTMLDialogElement.prototype.close) {
    Object.defineProperty(HTMLDialogElement.prototype, 'close', { configurable: true, value(this: HTMLDialogElement) { this.open = false; } });
  }
}

beforeEach(async () => {
  cleanup();
  useInkStore.setState(useInkStore.getInitialState(), true);
  await inkDb.open();
  await inkDb.documents.clear();
  await inkDb.blobs.clear();
  dialogPolyfill();
  vi.stubGlobal('fetch', request);
  request.mockReset();
  policy = makePolicy();
  request.mockImplementation(async (input, init) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    if (url.endsWith('/api/workspaces/workspace-5c/share-policy') && method === 'GET') return setJsonResponse(policy);
    if (url.endsWith('/api/workspaces/workspace-5c/share-policy') && method === 'PUT') {
      policy = { ...policy, ...JSON.parse(String(init?.body)) };
      return setJsonResponse(policy);
    }
    if (url.endsWith('/api/workspaces/workspace-5c/members/invite') && method === 'POST') {
      const body = JSON.parse(String(init?.body));
      const member = { user_id: 'member-2', display_name: 'Jamie Lee', masked_contact: '138****5678', role: body.role };
      policy = { ...policy, members: [...policy.members, member] };
      return setJsonResponse({ member });
    }
    if (url.includes('/api/workspaces/workspace-5c/members/member-1?') && method === 'DELETE') {
      policy = { ...policy, members: policy.members.filter(({ user_id }) => user_id !== 'member-1') };
      return setJsonResponse({ removed: true, user_id: 'member-1' });
    }
    if (url.endsWith('/api/workspaces/shared-with-me')) return setJsonResponse({ workspaces: [] });
    if (url.endsWith('/api/private-drafts/detached')) return setJsonResponse({ drafts: [] });
    return setJsonResponse({});
  });
  lifeosApi.fetchLifeosIdConfig.mockResolvedValue({
    brand_name: 'Ink Identity', signup_mode: 'invite', terms_version: 'terms-v3', privacy_version: 'privacy-v4',
    captcha_enabled: false, reset_password_url: 'https://id.example.test/reset-password', account_url: 'https://id.example.test/account',
  });
  lifeosApi.validateInviteCode.mockResolvedValue({ valid: true });
  lifeosApi.sendLifeosSmsCode.mockResolvedValue({ ok: true });
  oidcApi.fetchOidcConfig.mockResolvedValue({ enabled: false });
});

afterEach(async () => {
  cleanup();
  await useInkStore.getState().flushPersistence();
  await inkDb.delete();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function shareModal() {
  return render(<ShareWorkspaceModal workspaceId={workspaceId} resourceKind="workspace" unified title="Research notes"
    config={config} onClose={noop} />);
}

describe('Phase 5C collaboration and Cloud ID UI', () => {
  it('shows all five unified link modes and saves the edit-mode fork default and governance switches', async () => {
    shareModal();
    await screen.findByRole('button', { name: '免登录游客可查看' });
    const accessGroup = within(screen.getByRole('group', { name: '链接权限' }));
    for (const label of ['关闭', '仅受邀成员', '登录可查看', '登录可编辑', '免登录游客可查看']) {
      expect(accessGroup.getByRole('button', { name: label })).toBeTruthy();
    }
    fireEvent.click(accessGroup.getByRole('button', { name: '登录可编辑' }));
    expect((screen.getByRole('switch', { name: '允许另存副本、复制与导出' }) as HTMLInputElement).checked).toBe(true);
    fireEvent.click(screen.getByRole('switch', { name: '保护原稿层' }));
    fireEvent.click(screen.getByRole('button', { name: '保存分享设置' }));
    await waitFor(() => expect(request).toHaveBeenCalledWith(
      `${config.serverUrl}/api/workspaces/${workspaceId}/share-policy`, expect.objectContaining({ method: 'PUT' }),
    ));
    const saveCall = request.mock.calls.find(([url, init]) => String(url).endsWith('/share-policy') && init?.method === 'PUT');
    expect(JSON.parse(String(saveCall?.[1]?.body))).toMatchObject({
      link_access: 'auth_edit', allow_fork_export: true, protect_owner_layer: true,
    });
  });

  it('invites an exact contact and confirms member removal with either stroke disposition', async () => {
    shareModal();
    await screen.findByText('Alex Chen');
    fireEvent.change(screen.getByRole('textbox', { name: '协作者完整手机号或邮箱' }), { target: { value: '13800138000' } });
    fireEvent.click(screen.getByRole('button', { name: '邀请' }));
    await screen.findByText('Jamie Lee');
    const inviteCall = request.mock.calls.find(([url, init]) => String(url).endsWith('/members/invite') && init?.method === 'POST');
    expect(JSON.parse(String(inviteCall?.[1]?.body))).toEqual({ contact: '13800138000', role: 'viewer' });

    fireEvent.click(screen.getByRole('button', { name: '移除 Alex Chen' }));
    expect(screen.getByText(/保留 7 天/)).toBeTruthy();
    fireEvent.click(screen.getByRole('radio', { name: /同时清除其公共笔迹/ }));
    fireEvent.click(screen.getByRole('button', { name: '确认移除' }));
    await waitFor(() => expect(request.mock.calls.some(([url, init]) => String(url).includes('/members/member-1?stroke_policy=remove') && init?.method === 'DELETE')).toBe(true));
    await waitFor(() => expect(screen.queryByText('Alex Chen')).toBeNull());
  });

  it('shows save-copy when allowed, opens the fork, and emits structured quota feedback on HTTP 413', async () => {
    useInkStore.setState({ workspaceSettings: { ...useInkStore.getState().workspaceSettings, ...config } });
    const notify = vi.fn();
    const onOpenWorkspace = vi.fn();
    request.mockResolvedValueOnce(setJsonResponse({ workspace_id: 'forked-workspace', title: 'Forked notes', source_workspace_id: workspaceId,
      copied_blob_count: 0, charged_bytes: 0 }, 201));
    const view = render(<ForkWorkspaceButton workspaceId={workspaceId} title="Research notes" serverUrl={config.serverUrl}
      shareToken="share-token" allowForkExport notify={notify} onOpenWorkspace={onOpenWorkspace} />);
    fireEvent.click(screen.getByRole('button', { name: '另存到我的书架' }));
    await waitFor(() => expect(onOpenWorkspace).toHaveBeenCalledWith('forked-workspace'));
    const forkHeaders = new Headers(request.mock.calls[0][1]?.headers);
    expect(forkHeaders.get('Authorization')).toBe(`Bearer ${config.authToken}`);
    expect(forkHeaders.get('X-Requested-With')).toBe('InkOS');
    expect(notify).toHaveBeenCalledWith('已另存到书架：Forked notes');
    view.unmount();

    request.mockResolvedValueOnce(setJsonResponse({ code: 'QUOTA_EXCEEDED', used_bytes: 500, quota_bytes: 600, incoming_bytes: 200 }, 413));
    render(<ForkWorkspaceButton workspaceId={workspaceId} title="Research notes" serverUrl={config.serverUrl}
      shareToken="share-token" allowForkExport notify={notify} />);
    fireEvent.click(screen.getByRole('button', { name: '另存到我的书架' }));
    await waitFor(() => expect(useCloudQuotaNotice.getState().notice?.error).toMatchObject({
      code: 'QUOTA_EXCEEDED', used_bytes: 500, quota_bytes: 600, incoming_bytes: 200,
    }));
    expect(notify).toHaveBeenCalledWith('云存储空间不足，工作区未另存。');
    cleanup();
    render(<ForkWorkspaceButton workspaceId={workspaceId} title="Research notes" serverUrl={config.serverUrl}
      shareToken="share-token" allowForkExport={false} notify={notify} />);
    expect(screen.queryByRole('button', { name: '另存到我的书架' })).toBeNull();
    expect(screen.getByText('房主已关闭另存与导出')).toBeTruthy();
  });

  it('rejects a fork on the external server specified by a desktop share link', () => {
    useInkStore.setState({ workspaceSettings: { ...useInkStore.getState().workspaceSettings, ...config } });
    const target = parseInkOsLink('inkos://open?url=https%3A%2F%2Fother.example.test%2Fs%2Fdemo');
    if (target?.kind !== 'share' || !target.serverUrl) throw new Error('Expected an external share link');
    const notify = vi.fn();

    render(<ForkWorkspaceButton workspaceId={workspaceId} title="External workspace" serverUrl={target.serverUrl}
      shareToken={target.token} allowForkExport notify={notify} />);
    fireEvent.click(screen.getByRole('button', { name: '另存到我的书架' }));

    expect(notify).toHaveBeenCalledWith('该分享链接来自其他服务器，出于安全原因无法携带当前账号凭据另存');
    expect(request).not.toHaveBeenCalled();
  });

  it('shows protected/shared/private layer badges and toggles private creation and author highlighting', () => {
    const doc = newDocument('board', 'Layer room', 'layer-room');
    const layers = [
      { id: 'owner-layer', name: 'Owner source', visible: true, locked: false, opacity: 1, visibility: 'shared' as const, ownerUserId: 'owner-1' },
      { id: 'member-layer', name: 'Member marks', visible: true, locked: false, opacity: 1, visibility: 'shared' as const, ownerUserId: 'member-1' },
      { id: 'private-layer', name: 'Private draft', visible: true, locked: false, opacity: 1, visibility: 'private' as const, ownerUserId: 'member-1' },
    ];
    useInkStore.setState({
      workspaceSettings: { ...useInkStore.getState().workspaceSettings, accountId: 'member-1' },
      documents: [{ ...doc, layers, layerMode: 'manual', activeLayerId: 'member-layer' }],
      isSharedWorkspace: true, protectOwnerLayer: true, workspaceOwnerUserId: 'owner-1',
      strokesByTarget: { [`board:${doc.id}`]: [{ id: 'stroke-1', targetId: `board:${doc.id}`, layerId: 'member-layer', points: [],
        brush: { kind: 'gel', color: '#222222', size: 3, opacity: 1 }, authorUserId: 'member-1', authorName: 'Alex' }] as never },
    });
    render(<LayerPanel ownerDocId={doc.id} resourceKind="canvas" targetId={`board:${doc.id}`} />);
    expect(screen.getByText('原稿层（受保护）')).toBeTruthy();
    expect(screen.getByText('公共协作层')).toBeTruthy();
    expect(screen.getByText('私有草稿（仅自己可见）')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '新建私有草稿层' }));
    const created = useInkStore.getState().documents.find(({ id }) => id === doc.id)?.layers?.find((layer) => layer.id.startsWith('private:'));
    expect(created).toMatchObject({ visibility: 'private', ownerUserId: 'member-1' });
    fireEvent.click(screen.getByTitle('高亮 Alex'));
    expect(useInkStore.getState().highlightedAuthorId).toBe('member-1');
  });

  it('uses dynamic Cloud ID branding, exposes three login modes and validates invites before SMS', async () => {
    render(<CloudAuthModal onClose={noop} onSuccess={noop} />);
    await screen.findByRole('heading', { name: '织野账号 · Folven ID' });
    for (const mode of ['手机短信', '手机密码', '邮箱密码']) expect(screen.getByRole('radio', { name: mode })).toBeTruthy();
    fireEvent.click(screen.getByRole('radio', { name: '手机密码' }));
    expect(screen.getByRole('link', { name: '忘记密码？' }).getAttribute('href')).toBe('https://id.example.test/reset-password');
    expect(screen.getByRole('link', { name: /管理织野账号/ }).getAttribute('href')).toBe('https://id.example.test/account');

    fireEvent.click(screen.getByRole('radio', { name: '注册' }));
    fireEvent.change(screen.getByLabelText('邀请码'), { target: { value: 'BETA-1234' } });
    fireEvent.change(screen.getAllByLabelText('手机号')[0], { target: { value: '13800138000' } });
    lifeosApi.validateInviteCode.mockResolvedValueOnce({ valid: false, message: '邀请码已失效' });
    fireEvent.click(screen.getByRole('button', { name: '获取验证码' }));
    await screen.findByText('邀请码已失效');
    expect(lifeosApi.sendLifeosSmsCode).not.toHaveBeenCalled();

    lifeosApi.validateInviteCode.mockResolvedValueOnce({ valid: true });
    fireEvent.click(screen.getByRole('button', { name: '获取验证码' }));
    await waitFor(() => expect(lifeosApi.sendLifeosSmsCode).toHaveBeenCalledWith(window.location.origin, {
      phone: '+8613800138000', purpose: 'register', invite_code: 'BETA-1234',
    }, expect.any(AbortSignal)));
    fireEvent.change(screen.getByLabelText('短信验证码'), { target: { value: '123456' } });
    fireEvent.change(screen.getByLabelText('密码'), { target: { value: 'password-1' } });
    fireEvent.change(screen.getByLabelText('确认密码'), { target: { value: 'password-1' } });
    expect((screen.getByRole('button', { name: '注册账号' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole('checkbox'));
    expect((screen.getByRole('button', { name: '注册账号' }) as HTMLButtonElement).disabled).toBe(false);
  });

  it('loads shared-with-me cards and detached private draft exports', async () => {
    useInkStore.setState({ workspaceSettings: { ...useInkStore.getState().workspaceSettings,
      syncEnabled: true, serverUrl: config.serverUrl, authToken: config.authToken, accountId: 'viewer-1' } });
    request.mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.endsWith('/api/workspaces/shared-with-me')) return setJsonResponse({ workspaces: [{
        workspace_id: 'shared-1', title: 'Shared canvas', owner_user_id: 'owner-1', owner_name: 'Riley', role: 'editor',
        allow_fork_export: false, protect_owner_layer: true, updated_at: Date.now(), share_token: 'share-1',
      }] });
      if (url.endsWith('/api/private-drafts/detached')) return setJsonResponse({ drafts: [{ id: 'draft-1', workspace_id: 'shared-1', workspace_title: 'Shared canvas',
        detached_reason: 'member_removed', created_at: 1, expires_at: Math.floor(Date.now() / 1000) + 6 * 86_400, layer_count: 1, stroke_count: 4 }] });
      if (url.endsWith('/api/private-drafts/detached/draft-1/export') && init?.method === 'POST') return setJsonResponse({ id: 'draft-1', layers: [], strokes: [] });
      return setJsonResponse({});
    });
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:draft');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    const onOpenShared = vi.fn();
    render(<CanvasInteractionProvider onOpenPdf={noop}>
      <LibraryView filter={{ kind: 'shared' }} onFilter={noop} onOpen={noop} onExport={noop} onSync={noop} onCloudAuth={noop}
        onOpenSharedWorkspace={onOpenShared} />
    </CanvasInteractionProvider>);
    fireEvent.click(await screen.findByRole('button', { name: '打开共享工作区 Shared canvas' }));
    expect(onOpenShared).toHaveBeenCalledWith('shared-1', config.serverUrl, 'share-1');
    expect(screen.getByText('房主已关闭另存与导出')).toBeTruthy();
    expect(screen.getByText('原稿已保护')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /导出私有草稿/ }));
    await waitFor(() => expect(request.mock.calls.some(([url, init]) => String(url).endsWith('/api/private-drafts/detached/draft-1/export') && init?.method === 'POST')).toBe(true));
    expect(screen.getByText(/剩余 6 天过期/)).toBeTruthy();
  });

  it('shows a neutral login prompt instead of wrong-password error on 401 authentication required', async () => {
    request.mockResolvedValueOnce(new Response(JSON.stringify({ detail: 'Authentication required' }), {
      status: 401,
      headers: { 'Content-Type': 'application/json', 'X-InkOS-Error-Code': 'LOGIN_REQUIRED' },
    }));
    render(<SharedWorkspaceView token="auth-required-token" serverUrl={config.serverUrl} />);
    await screen.findByRole('heading', { name: '需要登录' });
    expect(screen.getByRole('button', { name: '登录以继续' })).toBeTruthy();
    expect(screen.queryByText(/房间密码不正确/)).toBeNull();
  });

  it('opens inline authentication against the exact external share server', async () => {
    useInkStore.setState({ workspaceSettings: { ...useInkStore.getState().workspaceSettings, ...config } });
    request.mockResolvedValueOnce(setJsonResponse({ code: 'LOGIN_REQUIRED' }, 401));
    render(<SharedWorkspaceView token="external-link" serverUrl="https://other.example.test" />);

    fireEvent.click(await screen.findByRole('button', { name: '登录以继续' }));
    await screen.findByRole('heading', { name: '织野账号 · Folven ID' });
    expect(request.mock.calls.some(([url]) => String(url).startsWith('https://other.example.test/api/'))).toBe(true);
    expect(window.location.pathname).not.toBe('/login');
  });

  it('masks internal dailyos UUIDs in ShareWorkspaceModal collaborator list and shows owner badge', async () => {
    const ownerUuid = 'dailyos:0baf9574-1111-2222-3333-444455556666';
    const editorUuid = 'dailyos:99998888-aaaa-bbbb-cccc-dddddddddddd';
    request.mockResolvedValueOnce(setJsonResponse({
      workspace_id: workspaceId,
      share_id: 'share-1',
      share_token: 'tok-1',
      share_url: '/s/tok-1',
      link_access: 'auth_view',
      allow_fork_export: false,
      protect_owner_layer: false,
      has_password: false,
      expires_at: null,
      members: [
        { user_id: ownerUuid, role: 'owner', display_name: 'Zhou Jie', masked_contact: null },
        { user_id: editorUuid, role: 'editor', display_name: 'Bob', masked_contact: null },
      ],
    } satisfies WorkspaceSharePolicy));
    shareModal();
    await screen.findByText('Zhou Jie');
    expect(screen.queryByText(/dailyos:/i)).toBeNull();
    expect(screen.getAllByText('所有者').length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText('Bob')).toBeTruthy();
  });
});
