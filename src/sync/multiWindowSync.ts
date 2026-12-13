import type { DockTab } from '../store/dockLayout';
import type { CanvasTargetId, SpatialAnchor } from '../types/ink';

export const MULTI_WINDOW_CHANNEL = 'inkos-multiwindow-sync';
export const MULTI_WINDOW_STORAGE_KEY = 'inkos:multiwindow:event';

export interface MainDockGroup {
  id: string;
  label: string;
}

type PopoutTabMessage = { tab: DockTab; winId: string; sourceGroupId?: string | null };

export type MultiWindowMessage = { workspaceId: string } & (
  | { type: 'ink-target-updated'; targetId: CanvasTargetId; docId: string; updatedAt: number }
  | { type: 'pdf-clip-created'; targetId: CanvasTargetId; sourceDocId: string; pageNumber: number; clipId: string }
  | { type: 'spatial-links-updated' }
  | { type: 'spatial-link-navigate'; target: SpatialAnchor; targetWinId?: string }
  | { type: 'pdf-page-sync'; docId: string; pageNumber: number; sourceTabId: string }
  | { type: 'companion-pin-sync'; tabId: string; followMode: NonNullable<DockTab['followMode']>; pinnedPage?: number | null }
  | { type: 'workspace-state-updated' }
  | ({ type: 'tab-popped-out'; sourceGroupId: string } & PopoutTabMessage)
  | ({ type: 'tab-merge-back'; targetGroupId?: string | null } & PopoutTabMessage)
  | ({ type: 'popout-closed' } & PopoutTabMessage)
  | { type: 'recall-popout'; winId: string; targetGroupId?: string | null }
  | { type: 'main-groups-snapshot'; groups: MainDockGroup[]; activeGroupId?: string; targetWinId?: string }
  | { type: 'request-main-groups'; winId: string }
);

interface Envelope {
  senderId: string;
  id: string;
  message: MultiWindowMessage;
}

type Listener = (message: MultiWindowMessage) => void;

type SyncWindow = Pick<Window, 'addEventListener' | 'removeEventListener' | 'localStorage'> & {
  BroadcastChannel?: typeof BroadcastChannel;
};

const messageTypes = new Set<MultiWindowMessage['type']>([
  'ink-target-updated', 'pdf-clip-created', 'spatial-links-updated', 'spatial-link-navigate', 'pdf-page-sync',
  'companion-pin-sync', 'workspace-state-updated', 'tab-popped-out', 'tab-merge-back', 'popout-closed',
  'recall-popout', 'main-groups-snapshot', 'request-main-groups',
]);

function readEnvelope(value: unknown): Envelope | undefined {
  if (typeof value !== 'object' || value === null) return;
  const envelope = value as Partial<Envelope>;
  const message = envelope.message;
  if (typeof envelope.id === 'string' && typeof envelope.senderId === 'string'
    && typeof message?.workspaceId === 'string' && messageTypes.has(message.type)) return envelope as Envelope;
}

export function createMultiWindowSync(host: SyncWindow | undefined = typeof window === 'undefined' ? undefined : window) {
  const senderId = globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const listeners = new Set<Listener>();
  const seen = new Set<string>();
  let sequence = 0;
  let channel: BroadcastChannel | undefined;

  function receive(value: unknown) {
    const envelope = readEnvelope(value);
    if (!envelope || envelope.senderId === senderId || seen.has(envelope.id)) return;
    seen.add(envelope.id);
    if (seen.size > 1024) seen.delete(seen.values().next().value!);
    for (const listener of listeners) listener(envelope.message);
  }

  function onStorage(event: StorageEvent) {
    if (event.key !== MULTI_WINDOW_STORAGE_KEY || !event.newValue) return;
    let value: unknown;
    try { value = JSON.parse(event.newValue); } catch { return; }
    receive(value);
  }

  function openChannel() {
    try {
      return host?.BroadcastChannel ? new host.BroadcastChannel(MULTI_WINDOW_CHANNEL) : undefined;
    } catch {
      return undefined;
    }
  }

  return {
    subscribe(listener: Listener): () => void {
      if (listeners.size === 0) {
        channel = openChannel();
        if (channel) channel.onmessage = (event) => receive(event.data);
        host?.addEventListener('storage', onStorage);
      }
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0) {
          host?.removeEventListener('storage', onStorage);
          channel?.close();
          channel = undefined;
        }
      };
    },
    publish(message: MultiWindowMessage): void {
      if (!host) return;
      const envelope: Envelope = { senderId, id: `${senderId}:${++sequence}`, message };
      const transport = channel ?? openChannel();
      try { transport?.postMessage(envelope); } catch { /* Storage carries the message. */ }
      if (transport !== channel) transport?.close();
      // Always use storage as well for peers with unavailable BroadcastChannel and during page teardown.
      try { host.localStorage.setItem(MULTI_WINDOW_STORAGE_KEY, JSON.stringify(envelope)); } catch { /* Storage can be disabled. */ }
    },
  };
}

export const multiWindowSync = createMultiWindowSync();
