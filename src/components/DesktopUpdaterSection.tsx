import { useId, useState } from 'react';
import { normalizeUpdateEndpoint } from '../runtime/appUpdater';
import { useDesktopUpdater, type DesktopUpdaterController } from '../runtime/useDesktopUpdater';
import { LiquidPillButton } from '../ui/glass/LiquidPillButton';
import { LiquidSwitch } from '../ui/glass/LiquidSwitch';
import { UpdateInstallControls } from './VersionUpdateBanner';
import './settingsModal.css';

function UpdaterPanel({ updater }: { updater: DesktopUpdaterController }) {
  const titleId = useId();
  const autoCheckId = useId();
  const endpointId = useId();
  const [endpointDraft, setEndpointDraft] = useState<string | null>(null);
  const { available, currentVersion, check, prefs, savePrefs, status, update, message, installing } = updater;
  const endpoint = endpointDraft ?? prefs.customEndpoint;
  const normalizedEndpoint = normalizeUpdateEndpoint(endpoint);
  const invalidEndpoint = available && endpoint.trim() !== '' && !normalizedEndpoint;
  const busy = status === 'checking' || installing;
  const feedback = {
    idle: '',
    checking: '正在检查…',
    available: update ? `发现新版本 v${update.version}` : '',
    'up-to-date': `当前已是最新版本 v${currentVersion}`,
    unconfigured: '当前构建未配置更新源',
    error: message ?? '检查更新失败，请重试。',
  }[status];

  function changeEndpoint(value: string) {
    setEndpointDraft(value);
    const normalized = normalizeUpdateEndpoint(value);
    if (normalized || !value.trim()) savePrefs({ ...prefs, customEndpoint: normalized ?? '' });
  }

  return <section className="ink-desktop-updater apple-inset-card" aria-labelledby={titleId}>
    <div className="ink-update-heading apple-row">
      <h3 id={titleId} className="apple-row-title">桌面端更新</h3>
      <span className="ink-update-version font-mono-tabular">v{currentVersion}</span>
      {!available && <span className="ink-update-desktop-badge">桌面端专属</span>}
    </div>
    <div className="ink-update-check apple-row">
      <LiquidPillButton variant="subtle" size="sm" disabled={!available || busy || invalidEndpoint}
        onClick={() => void check(normalizedEndpoint ?? undefined)}>检查更新</LiquidPillButton>
      {feedback && <p className={status === 'error' ? 'ink-update-error' : 'apple-row-desc'}
        role={status === 'error' ? 'alert' : 'status'}>{feedback}</p>}
    </div>
    {update && status === 'available' && !invalidEndpoint && <div className="ink-update-inline-install apple-row">
      <UpdateInstallControls updater={updater} />
    </div>}
    <div className="apple-row">
      <label className="apple-row-title" htmlFor={autoCheckId}>启动时自动检查更新</label>
      <LiquidSwitch id={autoCheckId} checked={prefs.autoCheck} disabled={!available}
        onChange={(autoCheck) => savePrefs({ ...prefs, autoCheck })} />
    </div>
    <div className="ink-update-endpoint apple-row">
      <label className="apple-row-title" htmlFor={endpointId}>自定义签名更新源 URL（可选覆盖）</label>
      <input id={endpointId} className="ink-glass-input" type="url" value={endpoint} placeholder="https://example.com/releases/latest.json"
        autoCapitalize="none" spellCheck={false} disabled={!available || busy} aria-invalid={invalidEndpoint}
        aria-describedby={invalidEndpoint ? `${endpointId}-error` : undefined}
        onChange={(event) => changeEndpoint(event.currentTarget.value)}
        onBlur={() => { if (!invalidEndpoint) setEndpointDraft(null); }} />
      {invalidEndpoint && <p id={`${endpointId}-error`} className="ink-update-error" role="alert">请输入有效的 HTTPS 更新源 URL。</p>}
    </div>
  </section>;
}

function StandaloneUpdaterPanel() {
  const updater = useDesktopUpdater();
  return <UpdaterPanel updater={updater} />;
}

export function DesktopUpdaterSection({ updater }: { updater?: DesktopUpdaterController }) {
  return updater ? <UpdaterPanel updater={updater} /> : <StandaloneUpdaterPanel />;
}
