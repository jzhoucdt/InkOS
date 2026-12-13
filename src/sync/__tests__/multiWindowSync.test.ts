// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { inkDb } from '../../db/inkDb';
import {
  buildPopoutUrl, createPopoutWindowId, focusPopoutWindow, forgetPopoutWindow,
  openPopoutWindow, parsePopoutParams, sanitizePopoutWindowId,
} from '../../runtime/windowManager';
import { createDockGroup, findTabLocation, listAllTabs, type DockTab } from '../../store/dockLayout';
import { flushLibrary, newDocument, restorePoppedOutTab } from '../../store/library';
import { initialLibrary } from '../../store/libraryState';
import { useInkStore } from '../../store/useInkStore';
import { resolveStudyWorkspace, withDockLayout } from '../../store/workspaceModel';
import type { Stroke } from '../../types/ink';
import { createMultiWindowSync, MULTI_WINDOW_CHANNEL, MULTI_WINDOW_STORAGE_KEY, type MultiWindowMessage } from '../multiWindowSync';

const workspaceId = 'workspace / 中文';
const tab: DockTab = { id: 'tab & %', kind: 'companion-notes', docId: 'source', followMode: 'pinned', pinnedPage: 8 };
const groupId = 'original';
const winId = 'popout-abc';
const params = { workspaceId, tabId: tab.id, winId, tab, sourceGroupId: groupId, workspaceTitle: 'InkOS 资料' };

describe('popout window URLs', () => {
  afterEach(() => {
    forgetPopoutWindow(winId);
    vi.restoreAllMocks();
  });

  test('round-trips the workspace, tab descriptor, and original group', () => {
    const url = buildPopoutUrl(params);
    expect(url).toMatch(/^\?popout=1&workspaceId=/);
    expect(parsePopoutParams(url)).toEqual(params);
    expect(parsePopoutParams('?popout=1&workspaceId=workspace&tabId=tab')).toBeNull();
    expect(parsePopoutParams('?workspaceId=workspace&tabId=tab&winId=popout-tab')).toBeNull();
    expect(parsePopoutParams('?popout=1&workspaceId=workspace&tabId=tab&winId=popout-tab&tab=bad')).toEqual({
      workspaceId: 'workspace', tabId: 'tab', winId: 'popout-tab',
    });
  });

  test('produces unique, strict Tauri labels within the full length limit', () => {
    const tabId = `中文:/:long_tab&${'x'.repeat(100)}`;
    const label = sanitizePopoutWindowId(tabId);
    expect(label).toMatch(/^popout-[A-Za-z0-9_-]{1,53}$/);
    expect(label).toHaveLength(60);
    expect(sanitizePopoutWindowId(label)).toBe(label);
    expect(sanitizePopoutWindowId(':/')).toBe('popout-tab');
    expect(parsePopoutParams(buildPopoutUrl({ ...params, winId: tabId }))?.winId).toBe(label);
    const generated = createPopoutWindowId(tabId);
    expect(generated).toMatch(/^popout-[A-Za-z0-9_-]{1,53}$/);
    expect(createPopoutWindowId(tabId)).not.toBe(generated);
  });

  test('opens synchronously from a user gesture and reuses the named window', async () => {
    const popup = { closed: false, focus: vi.fn() };
    const open = vi.spyOn(window, 'open').mockReturnValue(popup as unknown as Window);
    const pending = openPopoutWindow(params, 'Source');
    expect(open).toHaveBeenCalledWith(buildPopoutUrl(params), winId, 'popup=yes,width=1160,height=820,resizable=yes,scrollbars=yes');
    await expect(pending).resolves.toBe(true);
    await expect(openPopoutWindow(params, 'Source')).resolves.toBe(true);
    await expect(focusPopoutWindow(winId)).resolves.toBe(true);
    expect(open).toHaveBeenCalledTimes(1);
    expect(popup.focus).toHaveBeenCalledTimes(3);
    popup.closed = true;
    await expect(focusPopoutWindow(winId)).resolves.toBe(false);
  });

  test('reports popup blocking to the dock', async () => {
    vi.spyOn(window, 'open').mockReturnValue(null);
    await expect(openPopoutWindow(params, 'Source')).resolves.toBe(false);
    await expect(focusPopoutWindow(winId)).resolves.toBe(false);
  });
});

function createWindows() {
  const channels = new Set<MockChannel>();
  const storagePeers = new Set<EventTarget>();
  const storageWrites: string[] = [];

  class MockChannel {
    onmessage: ((event: MessageEvent) => void) | null = null;

    constructor(readonly name: string) { channels.add(this); }

    postMessage(data: unknown) {
      for (const peer of channels) {
        if (peer.name === this.name) peer.onmessage?.(new MessageEvent('message', { data }));
      }
    }

    close() { channels.delete(this); }
  }

  function createWindow(mode: 'both' | 'storage' | 'broadcast' | 'broken-channel' = 'both') {
    const events = new EventTarget();
    storagePeers.add(events);
    const BroadcastChannel = mode === 'storage' ? undefined : mode === 'broken-channel'
      ? class { constructor() { throw new Error('unavailable'); } } : MockChannel;
    const host = {
      addEventListener: events.addEventListener.bind(events),
      removeEventListener: events.removeEventListener.bind(events),
      BroadcastChannel,
      localStorage: {
        setItem(key: string, newValue: string) {
          if (mode === 'broadcast') throw new Error('unavailable');
          storageWrites.push(key);
          for (const peer of storagePeers) {
            if (peer !== events) peer.dispatchEvent(new StorageEvent('storage', { key, newValue }));
          }
        },
      },
    };
    return {
      events,
      sync: createMultiWindowSync(host as unknown as Parameters<typeof createMultiWindowSync>[0]),
    };
  }

  return { createWindow, channels, storageWrites };
}

const navigationTarget = { kind: 'pdf-region', docId: 'source', targetId: 'pdf-page:source:3',
  pageNumber: 3, bbox: { minX: 1, minY: 2, maxX: 8, maxY: 9 } } as const;
const messageBodies = [
  { type: 'ink-target-updated', targetId: 'board:workspace', docId: 'workspace', updatedAt: 123 },
  { type: 'pdf-clip-created', targetId: 'pdf-scratch-page:source:3', sourceDocId: 'source', pageNumber: 3, clipId: 'clip' },
  { type: 'spatial-links-updated' },
  { type: 'spatial-link-navigate', target: navigationTarget, targetWinId: winId },
  { type: 'pdf-page-sync', docId: 'source', pageNumber: 3, sourceTabId: 'pdf-tab' },
  { type: 'companion-pin-sync', tabId: tab.id, followMode: 'pinned', pinnedPage: 3 },
  { type: 'workspace-state-updated' },
  { type: 'tab-popped-out', tab, winId, sourceGroupId: groupId },
  { type: 'request-main-groups', winId },
  { type: 'main-groups-snapshot', activeGroupId: groupId, groups: [{ id: groupId, label: 'Group 1' }], targetWinId: winId },
  { type: 'recall-popout', winId, targetGroupId: 'requested' },
  { type: 'tab-merge-back', tab, winId, sourceGroupId: groupId, targetGroupId: 'requested' },
  { type: 'popout-closed', tab, winId, sourceGroupId: groupId },
] as const;

describe('multi-window message transport', () => {
  test.each(['both', 'storage', 'broadcast', 'broken-channel'] as const)('delivers every event once through %s', (mode) => {
    const { createWindow, channels, storageWrites } = createWindows();
    const main = createWindow(mode);
    const popout = createWindow(mode);
    const receive = vi.fn();
    const selfEcho = vi.fn();
    const stopEcho = popout.sync.subscribe(selfEcho);
    const stop = main.sync.subscribe(receive);

    for (const message of messageBodies) {
      const envelope = { workspaceId, ...message } as MultiWindowMessage;
      popout.sync.publish(envelope);
    }

    expect(receive.mock.calls.map(([message]) => message)).toEqual(messageBodies.map((message) => ({ workspaceId, ...message })));
    expect(selfEcho).not.toHaveBeenCalled();
    if (mode === 'both' || mode === 'broadcast') {
      expect([...channels].map(({ name }) => name)).toEqual([MULTI_WINDOW_CHANNEL, MULTI_WINDOW_CHANNEL]);
    }
    if (mode !== 'broadcast') expect(storageWrites).toEqual(messageBodies.map(() => MULTI_WINDOW_STORAGE_KEY));

    stop();
    stopEcho();
    expect(channels.size).toBe(0);
    popout.sync.publish({ type: 'workspace-state-updated', workspaceId });
    expect(receive).toHaveBeenCalledTimes(messageBodies.length);
  });

  test('delivers a synchronous close return to a peer that only supports storage', () => {
    const { createWindow } = createWindows();
    const main = createWindow('storage');
    const popout = createWindow();
    const receive = vi.fn();
    const stop = main.sync.subscribe(receive);
    const closed = { workspaceId, type: 'popout-closed', tab, sourceGroupId: groupId, winId } as const;
    popout.sync.publish(closed);
    expect(receive).toHaveBeenCalledExactlyOnceWith(closed);
    stop();
  });

  test('ignores unrelated and malformed storage events', () => {
    const { createWindow } = createWindows();
    const main = createWindow('storage');
    const receive = vi.fn();
    const stop = main.sync.subscribe(receive);
    main.events.dispatchEvent(new StorageEvent('storage', { key: 'other', newValue: '{}' }));
    main.events.dispatchEvent(new StorageEvent('storage', { key: MULTI_WINDOW_STORAGE_KEY, newValue: 'invalid JSON' }));
    main.events.dispatchEvent(new StorageEvent('storage', { key: MULTI_WINDOW_STORAGE_KEY, newValue: '{}' }));
    expect(receive).not.toHaveBeenCalled();
    stop();
  });
});

describe('popout tab restoration', () => {
  afterEach(async () => {
    await flushLibrary();
    await inkDb.delete();
    useInkStore.setState(initialLibrary);
  });

  test.each([
    ['requested group', 'right', 'left', 'right'],
    ['original group', 'missing', 'left', 'left'],
    ['active group after the original collapsed', undefined, 'collapsed', 'right'],
  ] as const)('merges into the %s and processes a duplicate return without changing ink', async (_label, requested, original, destination) => {
    const root = newDocument('board', 'Workspace', 'merge-workspace');
    const source = { ...newDocument('pdf', 'Handout', 'source'), parentWorkspaceId: root.id, pageCount: 10 };
    const base = resolveStudyWorkspace(root, [root, source]);
    root.workspace = withDockLayout(base, { id: 'split', type: 'split', direction: 'horizontal', sizes: [50, 50], children: [
      createDockGroup('left', [{ id: 'canvas', kind: 'canvas', canvasId: root.id }]),
      createDockGroup('right', [{ id: 'pdf', kind: 'pdf', docId: source.id }]),
    ] }, 'right');
    const stroke: Stroke = {
      id: 'retained-stroke', targetId: 'pdf-scratch-page:source:8', points: [], bbox: navigationTarget.bbox,
      layerId: 'ink', cluster_id: null, dirty: false, createdAt: 1, updatedAt: 1,
      brush: { id: 'gel', name: 'Gel', kind: 'gel', color: '#202124', size: 1, opacity: 1, smoothing: 0 },
    };
    await inkDb.open();
    await inkDb.documents.bulkPut([root, source]);
    await inkDb.strokes.put(stroke);
    useInkStore.setState({ documents: [root, source] });

    const { createWindow } = createWindows();
    const popout = createWindow();
    const main = createWindow();
    const restores: Promise<void>[] = [];
    const stop = main.sync.subscribe((message) => {
      if (message.type === 'tab-merge-back' || message.type === 'popout-closed') {
        const target = message.type === 'tab-merge-back' ? message.targetGroupId : undefined;
        restores.push(restorePoppedOutTab(message.workspaceId, message.tab, target, message.sourceGroupId));
      }
    });

    try {
      const returned = { workspaceId: root.id, tab, winId, sourceGroupId: original };
      popout.sync.publish({ type: 'tab-merge-back', ...returned, targetGroupId: requested });
      popout.sync.publish({ type: 'popout-closed', ...returned });
      await Promise.all(restores);
      expect(restores).toHaveLength(2);
      const persisted = (await inkDb.documents.get(root.id))!;
      const { dockRoot, activeGroupId } = resolveStudyWorkspace(persisted, [persisted, source]);
      expect(findTabLocation(dockRoot, tab.id)).toMatchObject({ group: { id: destination }, tab });
      expect(activeGroupId).toBe(destination);
      expect(listAllTabs(dockRoot).filter(({ id }) => id === tab.id)).toHaveLength(1);
      expect(await inkDb.strokes.toArray()).toEqual([stroke]);
    } finally {
      stop();
    }
  });
});
