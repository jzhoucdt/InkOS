import { useCallback, useEffect, useRef, useState } from 'react';
import {
  APP_VERSION, checkDesktopUpdate, compareSemver, dismissUpdate, installDesktopUpdate,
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
  savePrefs(prefs: UpdaterPrefs): void;
  check(customEndpoint?: string): Promise<void>;
  install(): Promise<void>;
  dismissBanner(): void;
}

function errorMessage(error: unknown, fallback: string) {
  if (typeof error === 'string' && error.trim()) return error;
  if (error instanceof Error && error.message) return error.message;
  return fallback;
}

export function useDesktopUpdater({ startup = false } = {}): DesktopUpdaterController {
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
  const installActive = useRef(false);
  const checkRevision = useRef(0);
  const manualCheckStarted = useRef(false);
  const checkedUpdate = useRef<{ update: DesktopUpdateInfo; endpoint?: string } | null>(null);

  const savePrefs = useCallback((next: UpdaterPrefs) => {
    if (!available || installActive.current) return;
    const endpointChanged = prefsRef.current.customEndpoint !== next.customEndpoint;
    saveUpdaterPrefs(next);
    prefsRef.current = next;
    setPrefs(next);
    if (endpointChanged) {
      checkRevision.current += 1;
      checkedUpdate.current = null;
      setResult(idleCheck);
      setShowBanner(false);
      setProgress(null);
      setInstallError(null);
      setInstallerStarted(false);
    }
  }, [available]);

  const runCheck = useCallback(async (endpoint: string | undefined, automatic: boolean) => {
    if (!available || installActive.current) return;
    const revision = ++checkRevision.current;
    checkedUpdate.current = null;
    setResult({ ...idleCheck, status: 'checking' });
    setShowBanner(false);
    setInstallError(null);
    setProgress(null);
    setInstallerStarted(false);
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
      } else {
        setResult({ ...idleCheck, status: check.status === 'unconfigured' ? check.status : 'up-to-date', message: check.message ?? null });
      }
    } catch (error) {
      if (revision !== checkRevision.current) return;
      setResult(automatic ? idleCheck : { ...idleCheck, status: 'error', message: errorMessage(error, '无法检查更新') });
    }
  }, [available]);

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
    if (!available || !pending || installActive.current) return;
    installActive.current = true;
    setInstalling(true);
    setShowBanner(true);
    setInstallError(null);
    setProgress(initialProgress);
    let restarting = false;
    try {
      const outcome = await installDesktopUpdate(pending.update, {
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
  }, [available]);

  const dismissBanner = useCallback(() => {
    const { update } = result;
    if (update) dismissUpdate(update.version);
    setShowBanner(false);
  }, [result]);

  return {
    ...result, available, prefs, currentVersion, installing, installerStarted, progress, installError, showBanner, savePrefs,
    check, install, dismissBanner,
  };
}
