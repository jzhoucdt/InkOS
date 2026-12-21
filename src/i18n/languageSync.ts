import type { AccountPreferences } from '../sync/syncClient';
import { useI18nStore, type LanguageRevision } from './index';
import { isLanguagePreference } from './types';

const editDebounceMs = 400;
const pollMs = 30_000;

export interface LanguagePreferenceClient {
  getPreferences: () => Promise<AccountPreferences>;
  patchPreferences: (patch: AccountPreferences) => Promise<unknown>;
}

function parseCloudRevision(response: unknown): LanguageRevision | undefined {
  if (!response || typeof response !== 'object') return undefined;
  const record = response as Record<string, unknown>;
  const prefs = (record.prefs_json && typeof record.prefs_json === 'object' ? record.prefs_json
    : record.preferences && typeof record.preferences === 'object' ? record.preferences
      : record) as Record<string, unknown>;
  const language = prefs.language ?? record.language;
  if (!isLanguagePreference(language)) return undefined;
  const rawUpdatedAt = prefs.language_updated_at ?? prefs.languageUpdatedAt ?? record.language_updated_at ?? record.languageUpdatedAt;
  const parsed = typeof rawUpdatedAt === 'number' ? rawUpdatedAt
    : typeof rawUpdatedAt === 'string' ? Date.parse(rawUpdatedAt) : NaN;
  return { preference: language, updatedAt: Number.isFinite(parsed) ? parsed : null };
}

export function startLanguageSync(client: LanguagePreferenceClient, scope: string): () => void {
  const store = useI18nStore;
  let stopped = false;
  let debounce: ReturnType<typeof setTimeout> | undefined;
  let running = false;
  let runAgain = false;

  store.getState().selectScope(scope);

  async function synchronize(): Promise<void> {
    if (stopped || debounce !== undefined || navigator.onLine === false || store.getState().scope !== scope) return;
    if (running) {
      runAgain = true;
      return;
    }

    running = true;
    try {
      const cloud = parseCloudRevision(await client.getPreferences());
      if (stopped || store.getState().scope !== scope) return;
      const { preference, updatedAt } = store.getState();
      if (cloud && (updatedAt === null || (cloud.updatedAt !== null && cloud.updatedAt >= updatedAt))) {
        store.getState().acceptCloudLanguage(scope, cloud);
        return;
      }
      if (debounce !== undefined || updatedAt === null) return;

      const response = await client.patchPreferences({
        language: preference,
        language_updated_at: new Date(updatedAt).toISOString(),
      });
      const saved = parseCloudRevision(response);
      if (saved && !stopped) store.getState().acceptCloudLanguage(scope, saved);
    } catch {
      // Persisted local preference retries on the next poll, edit, focus, or reconnect.
    } finally {
      running = false;
      if (runAgain && !stopped) {
        runAgain = false;
        void synchronize();
      }
    }
  }

  const unsubscribe = store.subscribe((state, previous) => {
    if (state.scope !== scope || state.editCount === previous.editCount) return;
    clearTimeout(debounce);
    debounce = setTimeout(() => {
      debounce = undefined;
      void synchronize();
    }, editDebounceMs);
  });
  const poll = setInterval(() => { void synchronize(); }, pollMs);
  const onWake = () => { void synchronize(); };
  window.addEventListener('focus', onWake);
  window.addEventListener('online', onWake);
  void synchronize();

  return () => {
    stopped = true;
    unsubscribe();
    clearTimeout(debounce);
    clearInterval(poll);
    window.removeEventListener('focus', onWake);
    window.removeEventListener('online', onWake);
  };
}
