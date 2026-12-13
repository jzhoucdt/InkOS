import { CloudUpload } from 'lucide-react';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createExitSyncGuard, type ExitPrompt, type ExitSyncGuardDependencies } from '../sync/exitSyncGuard';
import { LiquidPillButton } from '../ui/glass/LiquidPillButton';
import { Dialog } from './Dialog';
import './exitSyncGuardModal.css';

export function ExitSyncGuardModal(props: ExitSyncGuardDependencies) {
  const [prompt, setPrompt] = useState<ExitPrompt | null>(null);
  const guard = useRef<ReturnType<typeof createExitSyncGuard> | null>(null);
  const deps = useRef(props);
  useLayoutEffect(() => { deps.current = props; });

  // Workspace renders can replace callbacks while a desktop close is in progress.
  useEffect(() => {
    const controller = createExitSyncGuard({
      listen: (handler) => deps.current.listen(handler),
      exit: () => deps.current.exit(),
      readState: () => deps.current.readState(),
      flush: () => deps.current.flush(),
      push: () => deps.current.push(),
      persistPending: (dirty) => deps.current.persistPending(dirty),
    }, setPrompt);
    guard.current = controller;
    return () => {
      controller.dispose();
      guard.current = null;
    };
  }, []);

  if (!prompt) return null;
  const { dirty, phase, progress, secondsLeft, error } = prompt;
  const waiting = phase === 'waiting';
  const details = [
    dirty.pendingSyncOps > 0 && `${dirty.pendingSyncOps} 条更改待同步`,
    dirty.hasActiveUploads && '文件上传中',
    dirty.dirtyLocalPersistence && '本地更改待保存',
  ].filter(Boolean).join(' · ');
  const title = waiting ? '同步完成后将自动退出' : phase === 'saving' ? '正在保存到本地' : '退出 InkOS？';
  const cancel = () => guard.current?.cancel();
  return (
    <Dialog headless title={title} className="ink-compact-dialog ink-exit-guard" onClose={cancel}>
      <div className="ink-exit-heading">
        <CloudUpload aria-hidden="true" size={22} strokeWidth={1.75} />
        <strong aria-hidden="true">{title}</strong>
      </div>
      {error ? <p role="alert">{error}</p> : <p role="status">{details || '正在完成同步…'}</p>}
      {waiting && (
        <div className="ink-exit-progress">
          <div role="progressbar" aria-label="同步进度" aria-valuenow={progress} aria-valuemin={0} aria-valuemax={100}>
            <span style={{ transform: `scaleX(${progress / 100})` }} />
          </div>
          <small>最多等待 {secondsLeft} 秒，超时后保存到本地并退出</small>
        </div>
      )}
      <div className="ink-exit-actions">
        <LiquidPillButton size="lg" variant="prominent" disabled={phase !== 'choose'} onClick={() => void guard.current?.wait()}>
          等待同步完成并自动退出（推荐）
        </LiquidPillButton>
        <LiquidPillButton size="lg" disabled={phase === 'saving'} onClick={() => void guard.current?.exitNow()}>
          立即退出（下次打开继续同步）
        </LiquidPillButton>
        <LiquidPillButton variant="ghost" onClick={cancel}>取消</LiquidPillButton>
      </div>
    </Dialog>
  );
}
