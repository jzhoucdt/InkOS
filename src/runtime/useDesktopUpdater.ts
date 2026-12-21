import { useCallback, useEffect, useRef, useState } from 'react';
import {
  APP_VERSION, applyDownloadedDesktopUpdate, checkDesktopUpdate, compareSemver, dismissUpdate, downloadDesktopUpdate, evaluateSelfHostedCompatibility, fetchRemoteServerVersion, installDesktopUpdate,
  isDesktopUpdaterAvailable, isUpdateDismissed, loadUpdaterPrefs, saveUpdaterPrefs,
  type DesktopUpdateInfo, type UpdateInstallProgress, type UpdaterPrefs,
} from './appUpdater';

type CheckState = {
  status: 'idle' | 'checking' | 'unconfigured' | 'up-to-date' | 'available' | 'error';
  update: DesktopUpdateInfo | null;
  message: string | null;
};

const idleCheck: CheckState = { status: 'idle', update: null, message: null };
const initialProgress: UpdateInstallProgress = { phase: 'downloading', downloaded: 0, total: null, percent: 0 };

export interface DesktopUpdaterController extends CheckState {
  available: boolean;
  prefs: UpdaterPrefs;
  currentVersion: string;
  installing: boolean;
  installerStarted: boolean;
  progress: UpdateInstallProgress | null;
  installError: string | null;
  showBanner: boolean;
  selfHostedBlocked: { requiredServerVersion: string; remoteServerVersion: string | null; reason: 'server-too-old' | 'server-version-unknown' } | null;
  readyToRestart: boolean;
  compatibilityChecking: boolean;
  savePrefs(prefs: UpdaterPrefs): void;
  check(customEndpoint?: string): Promise<void>;
  install(): Promise<void>;
  restartToApply(): Promise<void>;
  dismissBanner(): void;
}

function errorMessage(error: unknown, fallback: string) {
  if (typeof error === 'string' && error.trim()) return error;
  if (error instanceof Error && error.message) return error.message;
  return fallback;
}

export function useDesktopUpdater({ startup = false, syncMode = 'local', serverUrl = '' }: { startup?: boolean; syncMode?: 'local' | 'cloud' | 'self-hosted'; serverUrl?: string } = {}): DesktopUpdaterController {
  const available = isDesktopUpdaterAvailable();
  const [prefs, setPrefs] = useState<UpdaterPrefs>(() => available ? loadUpdaterPrefs() : { autoCheck: true, customEndpoint: '' });
  const prefsRef = useRef(prefs);
  const [currentVersion, setCurrentVersion] = useState(APP_VERSION);
  const [result, setResult] = useState(idleCheck);
  const [showBanner, setShowBanner] = useState(false);
  const [installing, setInstalling] = useState(false);
  const [installerStarted, setInstallerStarted] = useState(false);
  const [progress, setProgress] = useState<UpdateInstallProgress | null>(null);
  const [installError, setInstallError] = useState<string | null>(null);
  const [selfHostedBlocked, setSelfHostedBlocked] = useState<DesktopUpdaterController['selfHostedBlocked']>(null);
  const [readyToRestart, setReadyToRestart] = useState(false);
  const [compatibilityChecking, setCompatibilityChecking] = useState(false);
  const readyToRestartRef = useRef(false);
  const downloadActive = useRef(false);
  const installActive = useRef(false);
  const checkRevision = useRef(0);
  const stageRevision = useRef(0);
  const manualCheckStarted = useRef(false);
  const checkedUpdate = useRef<{ update: DesktopUpdateInfo; endpoint?: string } | null>(null);

  const stageUpdate = useCallback(async (update: DesktopUpdateInfo, endpoint?: string) => {
    if (downloadActive.current || readyToRestartRef.current) return;
    const revision = stageRevision.current;
    if (syncMode === 'self-hosted' && update.minServerVersion) {
      setCompatibilityChecking(true);
      const remote = await fetchRemoteServerVersion(serverUrl);
      if (revision !== stageRevision.current) return;
      setCompatibilityChecking(false);
      const compatibility = evaluateSelfHostedCompatibility({ syncMode, minServerVersion: update.minServerVersion, remoteServerVersion: remote.serverVersion });
      if (compatibility.blocked) {
        setSelfHostedBlocked({ requiredServerVersion: compatibility.requiredServerVersion!, remoteServerVersion: compatibility.remoteServerVersion, reason: compatibility.reason! });
        readyToRestartRef.current = false;
        setReadyToRestart(false);
        return;
      }
    }
    setSelfHostedBlocked(null);
    downloadActive.current = true;
    try {
      const staged = await downloadDesktopUpdate(update, { customEndpoint: endpoint });
      if (revision === stageRevision.current && staged.status === 'ready' && staged.version === update.version) {
        readyToRestartRef.current = true;
        setReadyToRestart(true);
      }
    } catch {
      // Background pre-download failures remain quiet. The manual update action can retry.
    } finally {
      downloadActive.current = false;
    }
  }, [serverUrl, syncMode]);

  const savePrefs = useCallback((next: UpdaterPrefs) => {
    if (!available || installActive.current) return;
    const endpointChanged = prefsRef.current.customEndpoint !== next.customEndpoint;
    saveUpdaterPrefs(next);
    prefsRef.current = next;
    setPrefs(next);
    if (endpointChanged) {
      stageRevision.current += 1;
      checkRevision.current += 1;
      checkedUpdate.current = null;
      setResult(idleCheck);
      setShowBanner(false);
      setProgress(null);
      setInstallError(null);
      setInstallerStarted(false);
      readyToRestartRef.current = false;
      setReadyToRestart(false);
      setCompatibilityChecking(false);
    }
  }, [available]);

  const runCheck = useCallback(async (endpoint: string | undefined, automatic: boolean) => {
    if (!available || installActive.current) return;
    const revision = ++checkRevision.current;
    stageRevision.current += 1;
    checkedUpdate.current = null;
    setSelfHostedBlocked(null);
    setResult({ ...idleCheck, status: 'checking' });
    setShowBanner(false);
    setInstallError(null);
    setProgress(null);
    setInstallerStarted(false);
    readyToRestartRef.current = false;
    setReadyToRestart(false);
    setCompatibilityChecking(false);
    try {
      const check = await checkDesktopUpdate(endpoint);
      if (revision !== checkRevision.current) return;
      const version = check.currentVersion || APP_VERSION;
      setCurrentVersion(version);
      const update = check.status === 'available' && check.update && compareSemver(version, check.update.version) < 0
        ? check.update : null;
      if (update) {
        checkedUpdate.current = { update, endpoint };
        setResult({ status: 'available', update, message: check.message ?? null });
        setShowBanner(automatic && !isUpdateDismissed(update.version));
        void stageUpdate(update, endpoint);
      } else {
        setResult({ ...idleCheck, status: check.status === 'unconfigured' ? check.status : 'up-to-date', message: check.message ?? null });
      }
    } catch (error) {
      if (revision !== checkRevision.current) return;
      setResult(automatic ? idleCheck : { ...idleCheck, status: 'error', message: errorMessage(error, '无法检查更新') });
    }
  }, [available, stageUpdate]);

  useEffect(() => {
    if (!startup || !available) return;
    const timer = setTimeout(() => {
      const { autoCheck, customEndpoint } = prefsRef.current;
      if (autoCheck && !manualCheckStarted.current) void runCheck(customEndpoint || undefined, true);
    }, 3000);
    return () => clearTimeout(timer);
  }, [available, runCheck, startup]);

  const check = useCallback((customEndpoint?: string) => {
    manualCheckStarted.current = true;
    return runCheck(customEndpoint ?? (prefsRef.current.customEndpoint || undefined), false);
  }, [runCheck]);

  const install = useCallback(async () => {
    const pending = checkedUpdate.current;
    if (!available || !pending || selfHostedBlocked || compatibilityChecking || installActive.current) return;
    installActive.current = true;
    setInstalling(true);
    setShowBanner(true);
    setInstallError(null);
    setProgress(initialProgress);
    let restarting = false;
    try {
      const outcome = readyToRestart ? await applyDownloadedDesktopUpdate(pending.update, {
        customEndpoint: pending.endpoint,
        onProgress: setProgress,
      }) : await installDesktopUpdate(pending.update, {
        customEndpoint: pending.endpoint,
        onProgress: setProgress,
      });
      checkedUpdate.current = null;
      if (outcome === 'up-to-date') {
        setResult({ ...idleCheck, status: 'up-to-date' });
        setShowBanner(false);
        setProgress(null);
      } else if (outcome === 'installer-started') {
        setInstallerStarted(true);
      } else {
        restarting = true;
        setProgress((last) => ({ ...(last ?? initialProgress), phase: 'restarting', percent: 100 }));
      }
    } catch (error) {
      setInstallError(errorMessage(error, '无法安装更新'));
    } finally {
      if (!restarting) {
        installActive.current = false;
        setInstalling(false);
      }
    }
  }, [available, compatibilityChecking, readyToRestart, selfHostedBlocked]);

  const restartToApply = useCallback(() => install(), [install]);

  const dismissBanner = useCallback(() => {
    const { update } = result;
    if (update) dismissUpdate(update.version);
    setShowBanner(false);
  }, [result]);

  return {
    ...result, available, prefs, currentVersion, installing, installerStarted, progress, installError, showBanner, savePrefs,
    check, install, restartToApply, dismissBanner, selfHostedBlocked, readyToRestart, compatibilityChecking,
  };
}
