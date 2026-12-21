// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  deleteAclEntry, getAccessibleWorkspaceNodes, getAclNode, updateAclInherit, updatePermanentLink, upsertAclEntry,
} from '../../sync/aclClient';
import { CanvasInteractionProvider } from '../../canvas/canvasInteraction';
import { createDockGroup } from '../../store/dockLayout';
import { newDocument } from '../../store/library';
import { useInkStore } from '../../store/useInkStore';
import { dockTabForResource, resolveStudyWorkspace, withDockLayout } from '../../store/workspaceModel';
import { ShareWorkspaceModal } from '../ShareWorkspaceModal';
import { StudyWorkspaceView } from '../StudyWorkspaceView';
import { WorkspaceExplorer } from '../WorkspaceExplorer';

const modalProps = {
  workspaceId: 'space', title: '笔记', config: { serverUrl: '/sync/' }, onClose: vi.fn(),
};

describe('permanent workspace and node sharing', () => {
  const request = vi.fn<typeof fetch>();
  const writeText = vi.fn(async () => {});
  const clipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
  const dialog = HTMLDialogElement.prototype;
  const showModal = Object.getOwnPropertyDescriptor(dialog, 'showModal');
  const close = Object.getOwnPropertyDescriptor(dialog, 'close');

  beforeEach(() => {
    vi.stubGlobal('fetch', request);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    Object.defineProperty(dialog, 'showModal', { configurable: true, value(this: HTMLDialogElement) { this.open = true; } });
    Object.defineProperty(dialog, 'close', { configurable: true, value(this: HTMLDialogElement) { this.open = false; } });
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    request.mockReset();
    writeText.mockClear();
    for (const [target, key, previous] of [
      [navigator, 'clipboard', clipboard], [dialog, 'showModal', showModal], [dialog, 'close', close],
    ] as const) {
      if (previous) Object.defineProperty(target, key, previous);
      else Reflect.deleteProperty(target, key);
    }
  });

  it.each([
    ['viewer', 'view'], ['commenter', 'view'], ['editor', 'edit'], [null, 'off'],
  ] as const)('derives both link fields from permanentLink role %s, overriding stale values', async (role, permission) => {
    const permanentLink = role && { token: 'token', role, expiresAt: null };
    request.mockResolvedValueOnce(Response.json({
      node: { nodeId: 'space', link: { permission: 'edit' } }, linkPermission: 'off', permanentLink,
    }));
    await expect(getAclNode(modalProps.config, 'workspace', 'space')).resolves.toEqual({
      nodeId: 'space', permanentLink, linkPermission: permission, link: { permission },
    });
  });

  it.each([
    ['off', false, 'viewer'], ['view', true, 'viewer'], ['edit', true, 'editor'],
  ] as const)('sends the canonical link payload for %s and accepts the returned state', async (permission, enabled, role) => {
    const permanentLink = enabled ? { token: 'token', role } : null;
    request.mockResolvedValueOnce(Response.json({ permanentLink }));
    await expect(updatePermanentLink(modalProps.config, 'workspace', 'space', { permission })).resolves.toEqual({
      permanentLink, linkPermission: permission, link: { permission },
    });
    expect(request).toHaveBeenCalledWith(`${location.origin}/sync/api/acl/nodes/workspace/space/link`,
      expect.objectContaining({ method: 'PUT', body: JSON.stringify({ enabled, role }) }));
  });

  it('normalizes links after inheritance and member changes and preserves explicit group grants', async () => {
    const target = [modalProps.config, 'workspace', 'space'] as const;
    const group = { principalId: 'team', principalKind: 'group', role: 'editor' } as const;
    request.mockResolvedValueOnce(Response.json({ permanentLink: { token: 'token', role: 'editor' } }))
      .mockResolvedValueOnce(Response.json({ permanentLink: { token: 'token', role: 'commenter' } }))
      .mockResolvedValueOnce(Response.json({ permanentLink: null }));
    await expect(updateAclInherit(...target, { inherit: true })).resolves.toMatchObject({
      linkPermission: 'edit', link: { permission: 'edit' },
    });
    await expect(upsertAclEntry(...target, group)).resolves.toMatchObject({
      linkPermission: 'view', link: { permission: 'view' },
    });
    expect(request).toHaveBeenLastCalledWith(`${location.origin}/sync/api/acl/nodes/workspace/space/entries`,
      expect.objectContaining({ method: 'POST', body: JSON.stringify(group) }));
    await expect(deleteAclEntry(...target, 'team')).resolves.toMatchObject({
      linkPermission: 'off', link: { permission: 'off' },
    });
  });

  it('shows friendly names, hides the owner action and revokes by the original principal ID', async () => {
    const member = 'dailyos:0baf9574-3976-4238-a387-084bf863ef50';
    request.mockResolvedValueOnce(Response.json({
      permanentLink: { token: 'token', role: 'viewer' },
      entries: [
        { principalId: 'dailyos:owner', displayName: '小林', role: 'owner' },
        { principalId: member, role: 'editor' },
      ],
    }));
    render(<ShareWorkspaceModal {...modalProps} resourceKind="workspace" />);
    fireEvent.click(await screen.findByText('链接可查看'));
    fireEvent.click(screen.getByText('高级'));
    const people = screen.getByRole('list');
    expect(people.innerHTML).not.toContain('dailyos:');
    const owner = within(screen.getByText('小林').closest('li')!);
    expect(owner.getByText('所有者')).toBeDefined();
    expect(owner.queryByRole('button')).toBeNull();
    expect(within(people).getByText('用户 0baf9574')).toBeDefined();
    request.mockResolvedValueOnce(Response.json({ permanentLink: null, entries: [] }));
    fireEvent.click(within(people).getByRole('button', { name: '移除 用户 0baf9574' }));
    await screen.findByText('仅自己可见');
    expect(request).toHaveBeenLastCalledWith(`${location.origin}/sync/api/acl/nodes/workspace/space/entries/${encodeURIComponent(member)}`,
      expect.objectContaining({ method: 'DELETE' }));
  });

  it('keeps the same workspace link across all levels and only reveals members under advanced', async () => {
    request.mockResolvedValueOnce(Response.json({ inherit: false, link: { permission: 'view' },
      entries: [{ principalId: 'member', role: 'viewer' }] }));
    render(<ShareWorkspaceModal {...modalProps} resourceKind="workspace" />);
    const pill = await screen.findByText('链接可查看');
    expect(request).toHaveBeenCalledWith(`${location.origin}/sync/api/acl/nodes/workspace/space`,
      expect.objectContaining({ method: 'GET' }));
    expect(screen.queryByText('已单独设置', { exact: false })).toBeNull();
    expect(screen.queryByText('可编辑')).toBeNull();
    fireEvent.click(screen.getByText('复制链接'));
    expect(await screen.findByText('已复制')).toBeDefined();
    expect(writeText).toHaveBeenCalledWith(`${location.origin}/w/space`);
    fireEvent.click(pill);
    const group = within(screen.getByRole('group', { name: '链接权限' }));
    expect(group.getAllByRole('button').map((item) => item.textContent)).toEqual(['关闭', '仅查看', '可编辑']);
    request.mockResolvedValueOnce(new Response(null, { status: 204 }));
    fireEvent.click(group.getByText('可编辑'));
    await screen.findByText('链接可编辑');
    expect(request).toHaveBeenLastCalledWith(`${location.origin}/sync/api/acl/nodes/workspace/space/link`,
      expect.objectContaining({ method: 'PUT', body: JSON.stringify({ enabled: true, role: 'editor' }) }));
    expect(screen.getByDisplayValue(`${location.origin}/w/space`)).toBeDefined();
    expect(screen.queryByText('member')).toBeNull();
    fireEvent.click(screen.getByText('高级'));
    expect(screen.getByText('member')).toBeDefined();
    expect(screen.queryByRole('switch')).toBeNull();
    expect(screen.queryByRole('listbox')).toBeNull();
  });

  it('navigates the glass role picker and dismisses it without closing the dialog or submitting', () => {
    const onClose = vi.fn();
    render(<ShareWorkspaceModal {...modalProps} onClose={onClose} aclNode={{ linkPermission: 'edit' }} />);
    fireEvent.click(screen.getByText('链接可编辑'));
    fireEvent.click(screen.getByText('高级'));
    const trigger = screen.getByRole('combobox', { name: '成员角色' });
    const press = (key: string) => fireEvent.keyDown(trigger, { key });
    expect(trigger.tagName).toBe('BUTTON');
    fireEvent.click(trigger);
    const menu = within(screen.getByRole('listbox', { name: '成员角色' }));
    expect(menu.getAllByRole('option').map((option) => option.textContent))
      .toEqual(['所有者', '管理员', '编辑者', '评论者', '查看者']);
    expect(menu.getByRole('option', { selected: true }).textContent).toBe('查看者');
    press('ArrowUp');
    expect(trigger.getAttribute('aria-activedescendant')).toBe(menu.getByText('评论者').closest('[role=option]')?.id);
    press('Escape');
    expect(screen.queryByRole('listbox')).toBeNull();
    expect(document.activeElement).toBe(trigger);
    expect(trigger.textContent).toBe('查看者');
    expect(onClose).not.toHaveBeenCalled();
    press(' ');
    press('ArrowUp');
    press('Enter');
    expect(trigger.textContent).toBe('评论者');
    press('Enter');
    press('ArrowDown');
    press(' ');
    expect(trigger.textContent).toBe('查看者');
    fireEvent.click(trigger);
    fireEvent.pointerDown(screen.getByLabelText('成员 ID'));
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByRole('listbox')).toBeNull();
    expect(request).not.toHaveBeenCalled();
  });

  it.each([{ inherit: false }, { inherit: true, isOverridden: true }])('restores child inheritance for %o', async (node) => {
    render(<ShareWorkspaceModal {...modalProps} resourceKind="document" resourceId="doc/1" aclNode={node} />);
    expect(document.body.textContent).toContain('已单独设置 · 恢复继承上级');
    fireEvent.click(screen.getByText('复制链接'));
    await screen.findByText('已复制');
    expect(writeText).toHaveBeenCalledWith(`${location.origin}/n/doc%2F1`);
    request.mockResolvedValueOnce(new Response(null, { status: 204 }));
    fireEvent.click(screen.getByText('恢复继承上级'));
    expect(request).toHaveBeenCalledWith(`${location.origin}/sync/api/acl/nodes/document/doc%2F1/inherit`,
      expect.objectContaining({ method: 'PUT', body: JSON.stringify({ inherit: true }) }));
    fireEvent.click(screen.getByText('仅自己可见'));
    fireEvent.click(await screen.findByText('高级'));
    expect((await screen.findByRole<HTMLInputElement>('switch')).checked).toBe(true);
    expect(screen.queryByText('恢复继承上级')).toBeNull();
  });

  it('adds and removes a member and preserves the list if the request fails', async () => {
    render(<ShareWorkspaceModal {...modalProps} resourceKind="canvas" resourceId="sheet" aclNode={{ inherit: true }} />);
    expect(screen.queryByText('恢复继承上级')).toBeNull();
    fireEvent.click(screen.getByText('仅自己可见'));
    fireEvent.click(screen.getByText('高级'));
    fireEvent.change(screen.getByLabelText('成员 ID'), { target: { value: ' person/1 ' } });
    const picker = screen.getByRole<HTMLButtonElement>('combobox', { name: '成员角色' });
    fireEvent.click(picker);
    fireEvent.click(screen.getByRole('option', { name: '评论者' }));
    request.mockResolvedValueOnce(Response.json({ ok: true }));
    fireEvent.click(screen.getByText('添加'));
    expect(picker.disabled).toBe(true);
    await screen.findByText('person/1');
    expect(picker.disabled).toBe(false);
    expect(request).toHaveBeenCalledWith(`${location.origin}/sync/api/acl/nodes/canvas/sheet/entries`,
      expect.objectContaining({ method: 'POST', body: JSON.stringify({ principalId: 'person/1', role: 'commenter', principalKind: 'user' }) }));
    request.mockResolvedValueOnce(new Response(null, { status: 403 }));
    fireEvent.click(screen.getByText('移除'));
    expect((await screen.findByRole('alert')).textContent).toContain('重新登录');
    expect(screen.getByText('person/1')).toBeDefined();
    request.mockResolvedValueOnce(new Response(null, { status: 204 }));
    fireEvent.click(screen.getByText('移除'));
    await screen.findByText('仅自己可见');
    expect(request).toHaveBeenLastCalledWith(`${location.origin}/sync/api/acl/nodes/canvas/sheet/entries/person%2F1`,
      expect.objectContaining({ method: 'DELETE' }));
    expect(screen.queryByText('person/1')).toBeNull();
  });

  it('keeps the previous workspace flow available when the ACL endpoint is missing', async () => {
    request.mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockResolvedValueOnce(Response.json({ share: null, shares: [] }));
    render(<ShareWorkspaceModal {...modalProps} resourceKind="workspace" />);
    expect(await screen.findByText('创建分享')).toBeDefined();
    expect(screen.queryByLabelText('永久链接')).toBeNull();
  });

  it('loads accessible workspace nodes with the configured URL prefix', async () => {
    const result = { workspaceId: 'a/b', allowedResourceIds: [] };
    request.mockResolvedValueOnce(Response.json(result));
    await expect(getAccessibleWorkspaceNodes(modalProps.config, 'a/b')).resolves.toEqual(result);
    expect(request).toHaveBeenCalledWith(`${location.origin}/sync/api/acl/workspaces/a%2Fb/accessible-nodes`,
      expect.objectContaining({ method: 'GET' }));
  });

  it('opens child sharing from an editable explorer and drops the dialog when access changes', async () => {
    const doc = newDocument('board', 'Workspace', 'space');
    const config = resolveStudyWorkspace(doc, [doc]);
    const settings = useInkStore.getState().workspaceSettings;
    useInkStore.setState({ workspaceSettings: { ...settings, syncEnabled: true, serverUrl: '/sync' } });
    try {
      request.mockResolvedValueOnce(Response.json({ nodeId: 'child', inherit: false }));
      const view = (allowedResourceIds?: ReadonlySet<string>) => <WorkspaceExplorer workspaceId={doc.id}
        documents={[doc]} config={config} allowedResourceIds={allowedResourceIds} />;
      const { rerender, unmount } = render(view());
      fireEvent.click(screen.getByLabelText('分享资源'));
      expect(await screen.findByDisplayValue(`${location.origin}/n/child`)).toBeDefined();
      expect(request).toHaveBeenCalledWith(`${location.origin}/sync/api/acl/nodes/canvas/space`,
        expect.objectContaining({ method: 'GET' }));
      rerender(view(new Set()));
      expect(screen.queryByLabelText('永久链接')).toBeNull();
      unmount();
    } finally {
      useInkStore.setState({ workspaceSettings: settings });
    }
  });
});

describe('partial workspace access', () => {
  afterEach(cleanup);

  const root = newDocument('board', 'Studio', 'studio');
  const config = {
    ...resolveStudyWorkspace(root, [root]),
    groups: [{ id: 'g1', name: 'Visible folder', order: 0 }, { id: 'g2', name: 'Hidden folder', order: 1 }],
    resources: [
      { id: 'first', kind: 'pdf' as const, label: 'First file', docId: 'source', groupId: 'g1', createdAt: 1 },
      { id: 'second', kind: 'docx' as const, label: 'Second file', documentId: 'reference', createdAt: 1 },
      { id: 'private', kind: 'pdf' as const, label: 'Hidden title', docId: 'private-doc', groupId: 'g2', createdAt: 1 },
    ],
  };

  it('filters by resource and document ID and removes titles, hidden groups and locks from the DOM', () => {
    const view = (allowedResourceIds: ReadonlySet<string> | null) => <WorkspaceExplorer
      workspaceId={root.id} documents={[root]} config={config} allowedResourceIds={allowedResourceIds} readOnly />;
    const { container, rerender } = render(view(null));
    expect(container.innerHTML).toContain('Hidden title');
    rerender(view(new Set(['first', 'reference'])));
    expect(container.textContent).toContain('Visible folder');
    expect(container.textContent).toContain('First file');
    expect(container.textContent).toContain('Second file');
    expect(container.innerHTML).not.toMatch(/Hidden title|Hidden folder|private-doc|lucide-lock|锁定/);
    expect(container.querySelectorAll('[data-workspace-resource]')).toHaveLength(2);
    rerender(view(new Set(['source'])));
    expect(container.textContent).toContain('First file');
    expect(container.innerHTML).not.toContain('Second file');
    rerender(view(new Set()));
    expect(container.querySelector('[data-workspace-resource], [data-workspace-group]')).toBeNull();
    expect(container.innerHTML).not.toMatch(/First file|Second file|Hidden title|Visible folder|Hidden folder/);
  });

  it('removes previously open private tabs and their titles without mutating the saved layout', () => {
    const group = createDockGroup('main', config.resources.map((resource) => dockTabForResource(resource, config)), 'private');
    const workspace = { ...root, workspace: withDockLayout(config, group) };
    const view = (allowedResourceIds: ReadonlySet<string>) => <CanvasInteractionProvider onOpenPdf={() => undefined}>
      <StudyWorkspaceView doc={workspace} documents={[workspace]} allowedResourceIds={allowedResourceIds} readOnly />
    </CanvasInteractionProvider>;
    const { container, rerender } = render(view(new Set(['private'])));
    expect(container.querySelector('[data-dock-tab-button]')?.textContent).toContain('Hidden title');
    rerender(view(new Set(['first'])));
    expect(container.innerHTML).not.toMatch(/Hidden title|Hidden folder|Second file/);
    expect(container.querySelector('[data-dock-tab-button]')?.textContent).toContain('First file');
    expect(group.tabs).toHaveLength(3);
    expect(group.activeTabId).toBe('private');
  });
});
