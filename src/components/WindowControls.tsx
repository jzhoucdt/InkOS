import { getCurrentWindow } from '@tauri-apps/api/window';
import { Copy, Minus, Square, X } from 'lucide-react';
import { useCallback, useEffect, useRef, useState, type PointerEvent } from 'react';
import { isTauriDesktopRuntime, isWindowsTauriDesktopRuntime } from '../runtime/windowManager';
import './windowControls.css';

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
    void getCurrentWindow().startDragging().catch(reportWindowError);
  };
  return <div className="folven-window-drag-region" data-tauri-drag-region aria-hidden="true"
    onPointerDown={onPointerDown} />;
}

export function WindowControls({ className = '' }: { className?: string }) {
  return isTauriDesktopRuntime() ? <NativeWindowControls className={className} /> : null;
}

function NativeWindowControls({ className }: { className: string }) {
  const [nativeWindow] = useState(getCurrentWindow);
  const [maximized, setMaximized] = useState(false);
  const latestRead = useRef(0);
  const refreshMaximized = useCallback(async () => {
    const read = ++latestRead.current;
    const value = await nativeWindow.isMaximized();
    if (read === latestRead.current) setMaximized(value);
  }, [nativeWindow]);

  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | undefined;
    const refresh = () => {
      if (!disposed) void refreshMaximized().catch(reportWindowError);
    };
    void nativeWindow.onResized(refresh).then((stop) => {
      if (disposed) stop();
      else {
        unlisten = stop;
        refresh();
      }
    }).catch(reportWindowError);
    refresh();
    return () => {
      disposed = true;
      latestRead.current += 1;
      unlisten?.();
    };
  }, [nativeWindow, refreshMaximized]);

  const maximizeLabel = maximized ? '还原窗口' : '最大化窗口';
  return <div className={`folven-window-controls ${className}`} role="group" aria-label="窗口控制">
    <button type="button" aria-label="最小化窗口" title="最小化窗口"
      onClick={() => void nativeWindow.minimize().catch(reportWindowError)}>
      <Minus size={13} strokeWidth={1.5} aria-hidden="true" />
    </button>
    <button type="button" aria-label={maximizeLabel} title={maximizeLabel}
      onClick={() => void nativeWindow.toggleMaximize().then(refreshMaximized).catch(reportWindowError)}>
      {maximized ? <Copy size={12} strokeWidth={1.5} aria-hidden="true" /> : <Square size={11} strokeWidth={1.5} aria-hidden="true" />}
    </button>
    <button type="button" className="folven-window-close" aria-label="关闭窗口" title="关闭窗口"
      onClick={() => void nativeWindow.close().catch(reportWindowError)}>
      <X size={14} strokeWidth={1.5} aria-hidden="true" />
    </button>
  </div>;
}
