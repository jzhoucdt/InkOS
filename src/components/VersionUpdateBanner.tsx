import { useId } from 'react';
import type { DesktopUpdaterController } from '../runtime/useDesktopUpdater';
import { LiquidPillButton } from '../ui/glass/LiquidPillButton';
import './versionUpdateBanner.css';

const phaseLabels = {
  downloading: '正在下载更新…',
  installing: '正在安装更新…',
  restarting: '正在重启 InkOS…',
};

export function UpdateInstallControls({ updater }: { updater: DesktopUpdaterController }) {
  const { install, installError, installerStarted, installing, progress } = updater;
  const percent = Math.min(100, Math.max(0, Math.round(progress?.percent ?? 0)));

  return <>
    {installing && <div className="ink-update-progress">
      <div className="ink-update-progress-caption">
        <span role="status">{progress ? phaseLabels[progress.phase] : '正在准备更新…'}</span>
        <span className="font-mono-tabular" aria-hidden="true">{percent}%</span>
      </div>
      <progress aria-label="更新进度" max={100} value={percent} />
    </div>}
    {installError && <p className="ink-update-error" role="alert">{installError}</p>}
    {installerStarted && <p className="ink-update-feedback" role="status">安装程序已启动</p>}
    {!installing && !installerStarted && <LiquidPillButton variant="prominent" size="sm" bucket="lg-refract-pill-sm"
      className="ink-update-primary" onClick={() => void install()}>
      {installError ? '重试更新' : '立即更新并重启'}
    </LiquidPillButton>}
  </>;
}

export function VersionUpdateBanner({ updater, onDismiss }: { updater: DesktopUpdaterController; onDismiss(): void }) {
  const titleId = useId();
  const { available, currentVersion, update, installing } = updater;
  if (!available || !update) return null;

  return <aside className="ink-version-update-banner lg-modal" aria-labelledby={titleId}>
    <span className="lg-refract-backdrop" data-refract-bucket="card" aria-hidden="true" />
    <div className="ink-update-heading">
      <h2 id={titleId} role="status">发现 InkOS 新版本</h2>
      <span className="ink-update-version font-mono-tabular">v{currentVersion} → v{update.version}</span>
    </div>
    {update.notes && <p className="ink-update-notes">{update.notes}</p>}
    <UpdateInstallControls updater={updater} />
    {!installing && <LiquidPillButton variant="subtle" size="sm" bucket="lg-refract-pill-sm"
      className="ink-update-dismiss" onClick={onDismiss}>稍后提醒</LiquidPillButton>}
  </aside>;
}
