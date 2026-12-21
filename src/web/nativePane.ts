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
  let measurePending = false;
  let opened = false;
  let cancelPendingOpen: (() => void) | undefined;
  let tryOpen: (() => void) | undefined;
  const ready = new Promise<void>((resolve, reject) => {
    cancelPendingOpen = resolve;
    tryOpen = () => {
      if (closed || frozen) return;
      const next = paneBounds(host);
      if (next === hidden) return;
      tryOpen = undefined;
      cancelPendingOpen = undefined;
      bounds = next;
      bridge.open(id, url, bounds, (state) => {
        if (!closed) onNavigation(state);
      }).then(() => {
        opened = true;
        resolve();
      }, reject);
    };
    tryOpen();
  });

  function followDock() {
    if (closed) return;
    if (!opened) {
      tryOpen?.();
      return;
    }
    const next = frozen ? hidden : paneBounds(host);
    if (bounds.x === next.x && bounds.y === next.y && bounds.width === next.width && bounds.height === next.height) return;
    bounds = next;
    moving = true;
    void bridge.setBounds(id, bounds).catch(() => {
      if (!closed) onError();
    }).finally(() => {
      moving = false;
      if (measurePending) {
        measurePending = false;
        scheduleMeasure();
      }
    });
  }

  function scheduleMeasure() {
    if (closed || frame) return;
    if (moving) {
      measurePending = true;
      return;
    }
    frame = requestAnimationFrame(() => {
      frame = 0;
      followDock();
    });
  }

  const resizeObserver = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(scheduleMeasure);
  resizeObserver?.observe(host);
  function onScroll(event: Event) {
    if (!(event.target instanceof Node) || event.target.contains(host)) scheduleMeasure();
  }
  window.addEventListener('resize', scheduleMeasure);
  window.addEventListener('scroll', onScroll, true);
  const layoutObserver = typeof MutationObserver === 'undefined' ? undefined : new MutationObserver(scheduleMeasure);
  for (let node: HTMLElement | null = host; node && node !== document.body; node = node.parentElement) {
    layoutObserver?.observe(node, { childList: true, attributeFilter: ['class', 'style', 'hidden'] });
  }
  const overlaySelector = 'dialog[open], [aria-modal="true"], .study-resource-popover, .study-dock-tab-menu';
  function syncOverlayState() {
    if (typeof document === 'undefined' || !document.body) return;
    document.body.classList.toggle('has-native-pane-overlay', Boolean(document.querySelector(overlaySelector)));
  }
  syncOverlayState();
  const bodyOverlayObserver = typeof MutationObserver === 'undefined' || typeof document === 'undefined' || !document.body
    ? undefined
    : new MutationObserver(() => {
      syncOverlayState();
      scheduleMeasure();
    });
  bodyOverlayObserver?.observe(document.body, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ['open', 'aria-modal', 'class'],
  });
  void ready.then(scheduleMeasure, () => { if (!closed) onError(); });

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
    freeze(value: boolean) {
      frozen = value;
      scheduleMeasure();
    },
    dispose() {
      if (closed) return;
      closed = true;
      cancelAnimationFrame(frame);
      resizeObserver?.disconnect();
      layoutObserver?.disconnect();
      bodyOverlayObserver?.disconnect();
      if (typeof document !== 'undefined' && document.body && !document.querySelector('.web-pane-host[data-native]')) {
        document.body.classList.remove('has-native-pane-overlay');
      }
      window.removeEventListener('resize', scheduleMeasure);
      window.removeEventListener('scroll', onScroll, true);
      cancelPendingOpen?.();
      void ready.then(() => opened ? bridge.close(id) : undefined).catch(() => undefined);
    },
  };
}
