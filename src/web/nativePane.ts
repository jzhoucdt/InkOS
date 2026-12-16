import type { RuntimeAdapter, WebPaneAction, WebPaneAnchor, WebPaneBounds, WebPaneNavigation } from '../runtime/adapter';
import { randomUuid } from '../utils/randomUuid';

const hidden = { x: 0, y: 0, width: 0, height: 0 };

function paneBounds(host: HTMLElement): WebPaneBounds {
  const rect = host.getBoundingClientRect();
  const x = Math.max(0, Math.ceil(rect.left));
  const y = Math.max(0, Math.ceil(rect.top));
  const width = Math.min(window.innerWidth, Math.floor(rect.right)) - x;
  const height = Math.min(window.innerHeight, Math.floor(rect.bottom)) - y;
  return width > 0 && height > 0 ? { x, y, width, height } : hidden;
}

export function mountNativePane(bridge: NonNullable<RuntimeAdapter['webPane']>, host: HTMLElement,
  url: string, onError: () => void, onNavigation: (state: WebPaneNavigation) => void) {
  // Each mount owns a different child. A late StrictMode teardown can never
  // close the replacement child, even when an open command is still pending.
  const id = randomUuid();
  let closed = false;
  let frozen = false;
  let bounds = hidden;
  let frame = 0;
  let moving = false;
  let opened = false;
  let cancelPendingOpen: (() => void) | undefined;
  const ready = new Promise<void>((resolve, reject) => {
    cancelPendingOpen = resolve;
    function open() {
      bounds = paneBounds(host);
      if (bounds === hidden) {
        frame = requestAnimationFrame(open);
        return;
      }
      cancelPendingOpen = undefined;
      bridge.open(id, url, bounds, (state) => {
        if (!closed) onNavigation(state);
      }).then(() => {
        opened = true;
        resolve();
      }, reject);
    }
    open();
  });

  // Dock splits can translate a pane without resizing it. Coalesce in-flight
  // moves and measure the latest position after the native call completes.
  function followDock() {
    if (closed) return;
    frame = requestAnimationFrame(followDock);
    if (moving) return;
    const next = frozen ? hidden : paneBounds(host);
    if (bounds.x === next.x && bounds.y === next.y && bounds.width === next.width && bounds.height === next.height) return;
    bounds = next;
    moving = true;
    void bridge.setBounds(id, bounds).catch(() => {
      if (!closed) onError();
    }).finally(() => { moving = false; });
  }
  void ready.then(followDock, () => { if (!closed) onError(); });

  async function run<T>(work: () => Promise<T>): Promise<T> {
    await ready;
    if (closed) throw new Error('Web pane closed');
    return work();
  }

  return {
    navigate: (address: string) => run(() => bridge.navigate(id, address)),
    control: (action: WebPaneAction) => run(() => bridge.control(id, action)),
    openExternal: () => run(() => bridge.openExternal(id)),
    seek: (anchor: WebPaneAnchor) => run(() => bridge.seekAnchor(id, anchor)),
    getAnchor: () => run(() => bridge.getAnchor(id)),
    capture: () => run(() => bridge.captureRegion(id)),
    freeze(value: boolean) { frozen = value; },
    dispose() {
      closed = true;
      cancelAnimationFrame(frame);
      cancelPendingOpen?.();
      void ready.then(() => opened ? bridge.close(id) : undefined).catch(() => undefined);
    },
  };
}
