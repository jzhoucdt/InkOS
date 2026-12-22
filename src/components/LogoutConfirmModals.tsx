import { CloudUpload, FolderLock, ShieldAlert } from 'lucide-react';
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { LiquidPillButton } from '../ui/glass/LiquidPillButton';
import { Dialog } from './Dialog';
import { WindowControls, WindowDragRegion } from './WindowControls';
import './logoutConfirmModals.css';

const logoutRequestEvent = 'folven-canvas:request-account-logout';

export function requestAccountLogout(): void {
  window.dispatchEvent(new Event(logoutRequestEvent));
}

interface LogoutConfirmModalsProps {
  onRequestOfflineDetach?: () => void;
  countPending: () => Promise<number>;
  flushPending: (onProgress: (remaining: number) => void, signal: AbortSignal) => Promise<void>;
  onLogout: (disposition: 'wipe' | 'keep-locked') => Promise<void>;
}

type LogoutPrompt =
  | { step: 'pending'; count: number; startingCount: number; waiting?: boolean; error?: string }
  | { step: 'cache'; working?: boolean; error?: string };

export function LogoutConfirmModals(props: LogoutConfirmModalsProps) {
  const [prompt, setPrompt] = useState<LogoutPrompt | null>(null);
  const request = useRef<AbortController | null>(null);
  const sync = useRef<AbortController | null>(null);
  const actions = useRef(props);
  const wipeNote = useId();
  const keepNote = useId();
  const cancelCacheId = useId();
  const step = prompt?.step;
  useLayoutEffect(() => { actions.current = props; });
  useEffect(() => {
    if (step === 'cache') document.getElementById(cancelCacheId)?.focus();
  }, [cancelCacheId, step]);

  useEffect(() => {
    async function open() {
      if (actions.current.onRequestOfflineDetach) {
        actions.current.onRequestOfflineDetach();
        return;
      }
      if (request.current) return;
      const controller = new AbortController();
      request.current = controller;
      try {
        const count = await actions.current.countPending();
        if (controller.signal.aborted) return;
        setPrompt(count > 0 ? { step: 'pending', count, startingCount: count } : { step: 'cache' });
      } catch {
        if (!controller.signal.aborted) {
          setPrompt({ step: 'cache', error: '暂时无法检查待同步的更改。保留缓存可在重新登录后继续同步。' });
        }
      }
    }

    window.addEventListener(logoutRequestEvent, open);
    return () => {
      window.removeEventListener(logoutRequestEvent, open);
      request.current?.abort();
      sync.current?.abort();
      request.current = null;
      sync.current = null;
    };
  }, []);

  function stopWaiting() {
    sync.current?.abort();
    sync.current = null;
  }

  function close() {
    stopWaiting();
    request.current?.abort();
    request.current = null;
    setPrompt(null);
  }

  function chooseCache() {
    stopWaiting();
    setPrompt({ step: 'cache' });
  }

  async function waitForSync() {
    if (prompt?.step !== 'pending' || sync.current) return;
    const controller = new AbortController();
    sync.current = controller;
    setPrompt({ ...prompt, waiting: true, startingCount: prompt.count, error: undefined });
    try {
      await actions.current.flushPending((count) => {
        if (!controller.signal.aborted) {
          setPrompt((current) => current?.step === 'pending' ? { ...current, count } : current);
        }
      }, controller.signal);
      if (!controller.signal.aborted) chooseCache();
    } catch {
      if (!controller.signal.aborted) {
        setPrompt((current) => current?.step === 'pending' ? {
          ...current, waiting: false, error: '同步未完成。请重试、跳过同步或取消退出。',
        } : current);
      }
    } finally {
      if (sync.current === controller) sync.current = null;
    }
  }

  async function confirm(disposition: 'wipe' | 'keep-locked') {
    if (prompt?.step !== 'cache' || prompt.working) return;
    const signal = request.current?.signal;
    setPrompt({ step: 'cache', working: true });
    try {
      await actions.current.onLogout(disposition);
      if (!signal?.aborted) close();
    } catch {
      if (!signal?.aborted) {
        setPrompt({ step: 'cache', error: '暂时无法完成退出，请重试。' });
      }
    }
  }

  if (!prompt) return null;
  const dialogClass = 'ink-compact-dialog ink-logout-dialog';

  if (prompt.step === 'pending') {
    const title = '还有未上传的更改';
    const progress = prompt.startingCount > 0
      ? Math.max(0, Math.round(100 * (prompt.startingCount - prompt.count) / prompt.startingCount))
      : 0;
    return <Dialog key="pending" headless title={title} className={dialogClass} onClose={close}>
      <div className="ink-logout-heading" aria-hidden="true">
        <CloudUpload size={23} strokeWidth={1.7} /> <strong>{title}</strong>
      </div>
      <p className="ink-logout-status" role="status">还有 {prompt.count} 项更改或上传待同步</p>
      {prompt.waiting && <progress className="ink-logout-progress" aria-label="同步进度" value={progress} max={100} />}
      {prompt.error && <p className="ink-logout-error" role="alert">{prompt.error}</p>}
      <div className="ink-logout-actions">
        <LiquidPillButton size="lg" variant="prominent" disabled={prompt.waiting} onClick={() => void waitForSync()}>
          等待同步完成
        </LiquidPillButton>
        <LiquidPillButton size="lg" variant="danger" onClick={chooseCache}>跳过同步，继续退出</LiquidPillButton>
        <LiquidPillButton variant="ghost" onClick={close}>取消</LiquidPillButton>
      </div>
    </Dialog>;
  }

  const title = '是否清空本机缓存的数据？';
  return <Dialog key="cache" headless title={title} className={dialogClass} onClose={() => { if (!prompt.working) close(); }}>
    <div className="ink-logout-heading" aria-hidden="true">
      <FolderLock size={23} strokeWidth={1.7} /> <strong>{title}</strong>
    </div>
    {prompt.error && <p className="ink-logout-error" role="alert">{prompt.error}</p>}
    {prompt.working && <p className="ink-logout-status" role="status">正在退出…</p>}
    <div className="ink-logout-actions">
      <div className="ink-logout-option">
        <LiquidPillButton size="lg" variant="prominent" aria-describedby={wipeNote} disabled={prompt.working} onClick={() => void confirm('wipe')}>
          清空本机缓存并退出
        </LiquidPillButton>
        <p id={wipeNote}>公共设备建议清空，彻底移除本机缓存的工作区、PDF 与墨迹。</p>
      </div>
      <div className="ink-logout-option">
        <LiquidPillButton size="lg" aria-describedby={keepNote} disabled={prompt.working} onClick={() => void confirm('keep-locked')}>
          保留本机缓存并退出
        </LiquidPillButton>
        <p id={keepNote}>退出后，未登录状态或其他账号均不可查看。仅再次登录当前账号时复用本地缓存，避免重复下载。</p>
      </div>
      <LiquidPillButton id={cancelCacheId} variant="ghost" disabled={prompt.working} onClick={close}>取消</LiquidPillButton>
    </div>
  </Dialog>;
}

export function SessionRevokedGate({ onLogin, onUseLocal, onQuit }: {
  onLogin: () => void;
  onUseLocal?: () => void;
  onQuit?: () => void;
}) {
  const titleId = useId();
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => { heading.current?.focus(); }, []);

  return <main className="ink-session-revoked-gate" aria-labelledby={titleId}>
    <header className="ink-session-revoked-topbar">
      <WindowDragRegion />
      <WindowControls />
    </header>
    <section className="ink-session-revoked-card lg-modal ink-material-l3">
      <ShieldAlert size={28} strokeWidth={1.6} aria-hidden="true" />
      <h1 ref={heading} id={titleId} tabIndex={-1}>登录已失效</h1>
      <p>请重新登录以访问你的工作区，或先回到仅本机模式。</p>
      <div className="ink-session-revoked-actions">
        <LiquidPillButton size="lg" variant="prominent" onClick={onLogin}>重新登录</LiquidPillButton>
        {onUseLocal && <LiquidPillButton size="lg" onClick={onUseLocal}>返回本机模式</LiquidPillButton>}
        {onQuit && <LiquidPillButton variant="ghost" onClick={onQuit}>退出应用</LiquidPillButton>}
      </div>
    </section>
  </main>;
}
