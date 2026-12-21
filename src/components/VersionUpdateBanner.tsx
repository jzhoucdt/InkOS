import { useId } from 'react';
import type { DesktopUpdaterController } from '../runtime/useDesktopUpdater';
import { LiquidPillButton } from '../ui/glass/LiquidPillButton';
import './versionUpdateBanner.css';

const phaseLabels = {
  downloading: '正在下载更新…',
  installing: '正在安装更新…',
  restarting: '正在重启 素幅…',
};

export function UpdateInstallControls({ updater }: { updater: DesktopUpdaterController }) {
  const { install, restartToApply, readyToRestart, compatibilityChecking, selfHostedBlocked, check, installError, installerStarted, installing, progress } = updater;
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
    {selfHostedBlocked && <div className="ink-update-compat-notice" role="alert">
      <strong>此桌面版本需要自托管服务器 ≥ v{selfHostedBlocked.requiredServerVersion}</strong>
      <span>{selfHostedBlocked.remoteServerVersion ? `检测到当前服务器 v${selfHostedBlocked.remoteServerVersion}，` : '无法确认当前服务器版本，'}已暂停自动重启和更新安装，以确保同步继续正常工作。</span>
      <span>请先升级自托管服务器，然后重新检测并更新。</span>
      <LiquidPillButton variant="subtle" size="sm" bucket="lg-refract-pill-sm" onClick={() => void check()}>重新检测服务器</LiquidPillButton>
    </div>}
    {compatibilityChecking && <p className="ink-update-feedback" role="status">正在确认自托管服务器版本…</p>}
    {!selfHostedBlocked && !compatibilityChecking && readyToRestart && !installing && !installerStarted && <LiquidPillButton variant="subtle" size="sm" bucket="lg-refract-pill-sm"
      className="ink-update-ready" onClick={() => void restartToApply()}>新版本已就绪 · 重启更新</LiquidPillButton>}
    {!selfHostedBlocked && !compatibilityChecking && !readyToRestart && !installing && !installerStarted && <LiquidPillButton variant="prominent" size="sm" bucket="lg-refract-pill-sm"
      className="ink-update-primary" onClick={() => void install()}>
      {installError ? '重试更新' : '立即更新并重启'}
    </LiquidPillButton>}
  </>;
}

export function VersionUpdateBanner({ updater, onDismiss }: { updater: DesktopUpdaterController; onDismiss(): void }) {
  const titleId = useId();
  const { available, currentVersion, update, installing, selfHostedBlocked } = updater;
  if (!available || !update) return null;

  return <aside className="ink-version-update-banner lg-modal has-refract-backdrop" aria-labelledby={titleId}>
    <span className="lg-refract-backdrop" data-refract-bucket="card" aria-hidden="true" />
    <div className="ink-update-heading">
      <h2 id={titleId} role="status">发现 素幅 新版本</h2>
      <span className="ink-update-version font-mono-tabular">v{currentVersion} → v{update.version}</span>
    </div>
    {update.notes && <p className="ink-update-notes">{update.notes}</p>}
    <UpdateInstallControls updater={updater} />
    {!installing && !selfHostedBlocked && <LiquidPillButton variant="subtle" size="sm" bucket="lg-refract-pill-sm"
      className="ink-update-dismiss" onClick={onDismiss}>稍后提醒</LiquidPillButton>}
  </aside>;
}
