import { Copy, Minus, Square, X } from 'lucide-react';
import { useCallback, useEffect, useRef, useState, type PointerEvent } from 'react';
import { isTauriDesktopRuntime, isWindowsTauriDesktopRuntime } from '../runtime/windowManager';
import './windowControls.css';

type NativeWindow = ReturnType<typeof import('@tauri-apps/api/window').getCurrentWindow>;

function loadNativeWindow(): Promise<NativeWindow | null> {
  if (!isTauriDesktopRuntime()) return Promise.resolve(null);
  return import('@tauri-apps/api/window').then(({ getCurrentWindow }) => getCurrentWindow());
}

function reportWindowError(error: unknown) {
  console.warn('Window controls:', error);
}

const noDragSelector = 'button, a, input, select, textarea, [role="button"], [data-no-drag], .folven-window-controls';

function isDragTarget(target: EventTarget | null): boolean {
  return !(target instanceof Element) || !target.closest(noDragSelector);
}

export function WindowDragRegion() {
  if (!isTauriDesktopRuntime()) return null;
  if (isWindowsTauriDesktopRuntime()) {
    return <div className="folven-window-drag-region" data-window-drag-mode="native-region" aria-hidden="true" />;
  }
  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.pointerType === 'mouse') return;
    if (!event.isPrimary || event.button !== 0 || !isDragTarget(event.target)) return;
    event.preventDefault();
    void loadNativeWindow().then((win) => win?.startDragging()).catch(reportWindowError);
  };
  return <div className="folven-window-drag-region" data-tauri-drag-region aria-hidden="true"
    onPointerDown={onPointerDown} />;
}

export function WindowControls({ className = '' }: { className?: string }) {
  return isTauriDesktopRuntime() ? <NativeWindowControls className={className} /> : null;
}

function NativeWindowControls({ className }: { className: string }) {
  const windowPromise = useRef<Promise<NativeWindow | null> | null>(null);
  const [maximized, setMaximized] = useState(false);
  const latestRead = useRef(0);
  const getNativeWindow = useCallback(() => {
    if (!isTauriDesktopRuntime()) return Promise.resolve(null);
    if (!windowPromise.current) {
      windowPromise.current = loadNativeWindow();
    }
    return windowPromise.current;
  }, []);
  const refreshMaximized = useCallback(async () => {
    const read = ++latestRead.current;
    const nativeWindow = await getNativeWindow();
    if (!nativeWindow) return;
    const value = await nativeWindow.isMaximized();
    if (read === latestRead.current) setMaximized(value);
  }, [getNativeWindow]);

  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | undefined;
    const refresh = () => {
      if (!disposed) void refreshMaximized().catch(reportWindowError);
    };
    void getNativeWindow().then((nativeWindow) => {
      if (!nativeWindow || disposed) return;
      refresh();
      return nativeWindow.onResized(refresh).then((stop) => {
        if (disposed) stop();
        else {
          unlisten = stop;
          refresh();
        }
      });
    }).catch(reportWindowError);
    return () => {
      disposed = true;
      latestRead.current += 1;
      unlisten?.();
    };
  }, [getNativeWindow, refreshMaximized]);

  const maximizeLabel = maximized ? '还原窗口' : '最大化窗口';
  return <div className={`folven-window-controls ${className}`} role="group" aria-label="窗口控制">
    <button type="button" aria-label="最小化窗口" title="最小化窗口"
      onClick={() => void getNativeWindow().then((win) => win?.minimize()).catch(reportWindowError)}>
      <Minus size={13} strokeWidth={1.5} aria-hidden="true" />
    </button>
    <button type="button" aria-label={maximizeLabel} title={maximizeLabel}
      onClick={() => void getNativeWindow().then((win) => win?.toggleMaximize()).then(refreshMaximized).catch(reportWindowError)}>
      {maximized ? <Copy size={12} strokeWidth={1.5} aria-hidden="true" /> : <Square size={11} strokeWidth={1.5} aria-hidden="true" />}
    </button>
    <button type="button" className="folven-window-close" aria-label="关闭窗口" title="关闭窗口"
      onClick={() => void getNativeWindow().then((win) => win?.close()).catch(reportWindowError)}>
      <X size={14} strokeWidth={1.5} aria-hidden="true" />
    </button>
  </div>;
}
