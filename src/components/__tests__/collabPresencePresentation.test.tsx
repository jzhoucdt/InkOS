// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { bindCollabRoom, registerLiveViewportCapturer, useCollabStore } from '../../store/collabStore';
import type { CollabEvents, CollabRoomClient } from '../../sync/collabClient';
import { CollabFollowStatus, CollabPresence, CollaboratorAvatar } from '../CollabPresence';

afterEach(() => {
  cleanup();
  useCollabStore.setState(useCollabStore.getInitialState(), true);
});

function createFakeClient() {
  const listeners = new Map<keyof CollabEvents, Set<(event: never) => void>>();
  const sent: Record<string, unknown[]> = {
    follow: [],
    presentation: [],
    viewport: [],
    viewportReq: [],
    spotlight: [],
  };
  const client = {
    on<K extends keyof CollabEvents>(event: K, fn: (payload: CollabEvents[K]) => void) {
      let set = listeners.get(event);
      if (!set) { set = new Set(); listeners.set(event, set); }
      set.add(fn as (event: never) => void);
      return () => { set?.delete(fn as (event: never) => void); };
    },
    emit<K extends keyof CollabEvents>(event: K, payload: CollabEvents[K]) {
      for (const fn of listeners.get(event) ?? []) (fn as (value: CollabEvents[K]) => void)(payload);
    },
    sendFollowState: vi.fn((id: string | null) => { sent.follow.push(id); }),
    sendPresentationState: vi.fn((active: boolean) => { sent.presentation.push(active); }),
    sendViewport: vi.fn((payload: unknown) => { sent.viewport.push(payload); }),
    rememberViewport: vi.fn(),
    refreshViewport: vi.fn(),
    requestViewport: vi.fn((id?: string) => { sent.viewportReq.push(id); }),
    sendSpotlight: vi.fn(() => { sent.spotlight.push(true); }),
    disconnect: vi.fn(),
  };
  return { client, sent };
}

describe('CollaboratorAvatar', () => {
  it('renders real avatar image and gracefully falls back to colored initial on error or missing URL', () => {
    const { container, rerender } = render(
      <CollaboratorAvatar participant={{ clientId: 'u1', nickname: 'Alice', color: '#527d9a', role: 'owner', avatarUrl: 'https://cdn.example.com/a.png' }} />,
    );
    const img = container.querySelector('img');
    expect(img).toBeTruthy();
    expect(img?.getAttribute('src')).toBe('https://cdn.example.com/a.png');
    expect(img?.getAttribute('referrerpolicy')).toBe('no-referrer');

    fireEvent.error(img!);
    expect(container.querySelector('img')).toBeNull();
    expect(container.textContent).toBe('A');

    // Rejects unsafe URLs
    rerender(
      <CollaboratorAvatar participant={{ clientId: 'u2', nickname: 'Bob', color: '#64866e', role: 'guest', avatarUrl: 'javascript:alert(1)' }} />,
    );
    expect(container.querySelector('img')).toBeNull();
    expect(container.textContent).toBe('B');
  });
});

describe('Presentation Mode, Follower Popover & Reconnect Preservation', () => {
  it('toggles presentation mode with live viewport capture and shows guest sync/free-browse controls', () => {
    const { client } = createFakeClient();
    const detachRoom = bindCollabRoom(client as unknown as CollabRoomClient, 'https://sync.example.com', {
      mode: 'owner',
      share: {
        id: 's1', workspaceId: 'ws-1', permission: 'edit', allowMathOcr: false, expiresAt: null,
        hasPassword: false, createdAt: 0, updatedAt: 0, revoked: false, activeCount: 3, participants: [],
      },
    });
    const unregister = registerLiveViewportCapturer(() => ({
      activeTargetId: 'board:ws-1',
      viewport: { x: 10, y: 20, zoom: 1.5, centerX: 200, centerY: 150, visibleWidth: 800, visibleHeight: 600 },
    }));

    client.emit('welcome', {
      type: 'welcome', clientId: 'host', role: 'owner', nickname: 'Host', color: '#527d9a',
      shareId: 's1', workspaceId: 'ws-1', permission: 'edit', allowMathOcr: false, expiresAt: null,
      participants: [
        { clientId: 'host', nickname: 'Host', color: '#527d9a', role: 'owner', avatarUrl: 'https://cdn.example.com/host.png' },
        { clientId: 'g1', nickname: 'Guest1', color: '#64866e', role: 'guest' },
        { clientId: 'g2', nickname: 'Guest2', color: '#b47171', role: 'guest' },
      ],
      followStates: { g1: 'host' },
      presentationMode: false,
      presenterClientId: null,
    });

    const { rerender } = render(<>
      <CollabPresence workspaceId="ws-1" />
      <CollabFollowStatus workspaceId="ws-1" />
    </>);

    // Host starts presentation -> live viewport captured and presentation_state(true) sent
    fireEvent.click(screen.getByTestId('spotlight-button'));
    expect(client.sendViewport).toHaveBeenCalled();
    expect(client.sendPresentationState).toHaveBeenCalledWith(true);
    expect(screen.getByTestId('presenting-host-pill')).toBeTruthy();

    // Follower count popover lists following vs free-browsing peers
    fireEvent.click(screen.getByTestId('follower-count'));
    const popover = screen.getByTestId('follower-status-popover');
    expect(popover.textContent).toContain('正在跟随 (1)');
    expect(popover.textContent).toContain('Guest1');
    expect(popover.textContent).toContain('自由浏览 (1)');
    expect(popover.textContent).toContain('Guest2');

    // Host stops presentation
    fireEvent.click(screen.getByTestId('presentation-stop'));
    expect(client.sendPresentationState).toHaveBeenCalledWith(false);

    // Simulate guest view receiving presentation_state(true) from host
    useCollabStore.setState({ selfClientId: 'g1', followingClientId: null, presentationMode: false, presenterClientId: null });
    client.emit('presentation_state', {
      type: 'presentation_state', active: true, presenterClientId: 'host', presenterName: 'Host', presenterColor: '#527d9a',
    });
    rerender(<CollabFollowStatus workspaceId="ws-1" />);
    expect(screen.getByTestId('presentation-pill').textContent).toContain('房主正在演示 · 视角已同步');

    // Guest detaches to browse freely, then rejoins
    fireEvent.click(screen.getByTestId('presentation-detach'));
    expect(screen.getByTestId('presentation-pill').textContent).toContain('自由浏览中');
    fireEvent.click(screen.getByTestId('presentation-rejoin'));
    expect(screen.getByTestId('presentation-pill').textContent).toContain('视角已同步');

    unregister();
    detachRoom();
  });

  it('preserves follow intent across transient WS reconnects and re-sends follow_state on welcome', () => {
    const { client } = createFakeClient();
    const detachRoom = bindCollabRoom(client as unknown as CollabRoomClient, 'https://sync.example.com', {
      mode: 'guest',
      token: 'tok',
      share: {
        id: 's1', workspaceId: 'ws-1', permission: 'edit', allowMathOcr: false, expiresAt: null,
        hasPassword: false, activeCount: 2,
      },
      participants: [],
    });

    const participants = [
      { clientId: 'host', nickname: 'Host', color: '#527d9a', role: 'owner' as const },
      { clientId: 'guest', nickname: 'Guest', color: '#64866e', role: 'guest' as const },
    ];
    client.emit('welcome', {
      type: 'welcome', clientId: 'guest', role: 'guest', nickname: 'Guest', color: '#64866e',
      shareId: 's1', workspaceId: 'ws-1', permission: 'edit', allowMathOcr: false, expiresAt: null,
      participants,
    });
    useCollabStore.getState().setFollowingClientId('host');
    client.sendFollowState.mockClear();

    // Transient reconnect: connected -> connecting -> welcome
    client.emit('status', { type: 'status', status: 'connecting' });
    expect(useCollabStore.getState().followingClientId).toBe('host');

    client.emit('welcome', {
      type: 'welcome', clientId: 'guest', role: 'guest', nickname: 'Guest', color: '#64866e',
      shareId: 's1', workspaceId: 'ws-1', permission: 'edit', allowMathOcr: false, expiresAt: null,
      participants,
    });
    expect(useCollabStore.getState().followingClientId).toBe('host');
    expect(client.sendFollowState).toHaveBeenCalledWith('host');

    detachRoom();
  });
});
