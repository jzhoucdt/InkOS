import { create } from 'zustand';
import { enUS } from './en-US';
import { isLanguagePreference, normalizeLanguageHint, type LanguagePreference, type ResolvedLocale } from './types';
import { zhCN, type MessageKey } from './zh-CN';

export { isLanguagePreference, normalizeLanguageHint } from './types';
export type { LanguagePreference, ResolvedLocale } from './types';
export type { MessageKey } from './zh-CN';

export const languageStorageKey = 'folven-canvas.language';
const localRevisionKey = `${languageStorageKey}:local`;
const accountRevisionKey = (scope: string) => `${languageStorageKey}:account:${scope}`;

type MessageParams = Readonly<Record<string, string | number>>;

export interface LanguageRevision {
  preference: LanguagePreference;
  updatedAt: number | null;
}

interface LanguageStore extends LanguageRevision {
  locale: ResolvedLocale;
  scope: string | null;
  editCount: number;
  setLanguage: (preference: LanguagePreference) => void;
  selectScope: (scope: string | null) => void;
  acceptCloudLanguage: (scope: string, revision: LanguageRevision) => void;
}

export function resolveLocale(preference: LanguagePreference, systemLanguage = globalThis.navigator?.language): ResolvedLocale {
  if (preference !== 'system') return preference;
  return systemLanguage?.toLowerCase().startsWith('zh') ? 'zh-CN' : 'en-US';
}

function readPreference(): LanguagePreference {
  try {
    const value = globalThis.localStorage?.getItem(languageStorageKey);
    if (isLanguagePreference(value)) return value;
  } catch { /* Use the browser language when storage is unavailable. */ }
  return 'system';
}

function readRevision(key: string): LanguageRevision | undefined {
  try {
    const value = globalThis.localStorage?.getItem(key);
    if (!value) return undefined;
    const { preference, updatedAt } = JSON.parse(value) as LanguageRevision;
    if (isLanguagePreference(preference)) return { preference, updatedAt: Number.isFinite(updatedAt) ? updatedAt : null };
  } catch { /* Ignore invalid or unavailable cached revisions. */ }
  return undefined;
}

function saveRevision(scope: string | null, revision: LanguageRevision): void {
  try {
    globalThis.localStorage?.setItem(scope === null ? localRevisionKey : accountRevisionKey(scope), JSON.stringify(revision));
    globalThis.localStorage?.setItem(languageStorageKey, revision.preference);
  } catch { /* The selection still works in memory. */ }
}

const messages = { 'zh-CN': zhCN, 'en-US': enUS };

function translate(locale: ResolvedLocale, key: MessageKey, params?: MessageParams): string {
  const message = messages[locale][key];
  return params ? message.replace(/\{(\w+)\}/g, (placeholder, name: string) => String(params[name] ?? placeholder)) : message;
}

const translators = {
  'zh-CN': (key: MessageKey, params?: MessageParams) => translate('zh-CN', key, params),
  'en-US': (key: MessageKey, params?: MessageParams) => translate('en-US', key, params),
};

export const useI18nStore = create<LanguageStore>()((set, get) => {
  const preference = readPreference();
  const local = readRevision(localRevisionKey);

  function apply(revision: LanguageRevision, scope: string | null, editCount = get().editCount) {
    saveRevision(scope, revision);
    set({ ...revision, scope, locale: resolveLocale(revision.preference), editCount });
  }

  return {
    preference,
    locale: resolveLocale(preference),
    updatedAt: local?.preference === preference ? local.updatedAt : null,
    scope: null,
    editCount: 0,
    setLanguage: (next) => {
      const current = get();
      if (current.preference === next && current.updatedAt !== null) return;
      const updatedAt = Math.max(Date.now(), (current.updatedAt ?? 0) + 1);
      apply({ preference: next, updatedAt }, current.scope, current.editCount + 1);
    },
    selectScope: (scope) => {
      const current = get();
      if (scope === current.scope) return;
      if (scope === null) {
        apply({ preference: current.preference, updatedAt: null }, null);
        return;
      }
      const saved = readRevision(accountRevisionKey(scope));
      const revision = current.scope === null && current.updatedAt !== null && current.updatedAt > (saved?.updatedAt ?? 0)
        ? { preference: current.preference, updatedAt: current.updatedAt }
        : saved ?? { preference: current.preference, updatedAt: null };
      apply(revision, scope);
      try { globalThis.localStorage?.removeItem(localRevisionKey); } catch { /* Storage is optional. */ }
    },
    acceptCloudLanguage: (scope, revision) => {
      const current = get();
      if (current.scope !== scope || (current.updatedAt !== null && (revision.updatedAt === null || revision.updatedAt < current.updatedAt))) return;
      if (current.updatedAt === revision.updatedAt && current.preference === revision.preference) return;
      apply(revision, scope);
    },
  };
});

let i18nInitialized = false;

function effectiveLocale(preference: LanguagePreference, locale: ResolvedLocale): ResolvedLocale {
  if (preference === 'system' && !i18nInitialized) {
    const docLang = globalThis.document?.documentElement?.lang?.trim();
    if (docLang) return resolveLocale('system', docLang);
  }
  return locale;
}

export function getLocale(): ResolvedLocale {
  const { preference, locale } = useI18nStore.getState();
  return effectiveLocale(preference, locale);
}

export const getIntlLocale = getLocale;

export function t(key: MessageKey, params?: MessageParams): string {
  return translate(getLocale(), key, params);
}

export function useI18n() {
  const preference = useI18nStore((state) => state.preference);
  const storeLocale = useI18nStore((state) => state.locale);
  const setLanguage = useI18nStore((state) => state.setLanguage);
  const locale = effectiveLocale(preference, storeLocale);
  return { preference, locale, isZh: locale === 'zh-CN', isEn: locale === 'en-US', setLanguage, t: translators[locale], intlLocale: locale };
}

/**
 * Honors an incoming language handoff query parameter (`?lang=...` or `?locale=...`)
 * from suite switcher links (e.g. Folven Day -> Folven Canvas).
 */
export function applyLaunchLanguageHint(search = globalThis.location?.search ?? ''): LanguagePreference | undefined {
  if (!search) return undefined;
  let params: URLSearchParams;
  try {
    params = new URLSearchParams(search);
  } catch {
    return undefined;
  }
  const raw = params.get('lang') ?? params.get('locale');
  const hint = normalizeLanguageHint(raw);
  if (!hint) return undefined;
  useI18nStore.getState().setLanguage(hint);
  if (typeof window !== 'undefined' && window.location?.search === search && typeof window.history?.replaceState === 'function') {
    try {
      const url = new URL(window.location.href);
      url.searchParams.delete('lang');
      url.searchParams.delete('locale');
      window.history.replaceState(window.history.state, '', `${url.pathname}${url.search}${url.hash}`);
    } catch { /* Ignore non-modifiable history origins. */ }
  }
  return hint;
}

export function initializeI18n(title: MessageKey = 'app.title'): () => void {
  i18nInitialized = true;
  applyLaunchLanguageHint();

  const syncDocument = () => {
    const locale = useI18nStore.getState().locale;
    if (typeof document !== 'undefined') {
      document.documentElement.lang = locale === 'zh-CN' ? 'zh-CN' : 'en';
      document.title = translate(locale, title);
      const description = document.querySelector<HTMLMetaElement>('meta[name="description"]');
      if (description) description.content = translate(locale, 'app.description');
    }
  };
  const updateSystemLanguage = () => {
    const state = useI18nStore.getState();
    const locale = resolveLocale(state.preference);
    if (locale !== state.locale) useI18nStore.setState({ locale });
  };
  const updateFromStorage = (event: StorageEvent) => {
    const { scope, preference } = useI18nStore.getState();
    if (scope !== null) {
      if (event.key !== accountRevisionKey(scope)) return;
      const revision = readRevision(event.key);
      if (revision) useI18nStore.getState().acceptCloudLanguage(scope, revision);
    } else if (event.key === languageStorageKey || event.key === localRevisionKey || event.key === null) {
      const next = readPreference();
      const local = readRevision(localRevisionKey);
      const updatedAt = local?.preference === next ? local.updatedAt : null;
      if (next !== preference || updatedAt !== useI18nStore.getState().updatedAt) {
        useI18nStore.setState({ preference: next, locale: resolveLocale(next), updatedAt });
      }
    }
  };
  updateSystemLanguage();
  syncDocument();
  const unsubscribe = useI18nStore.subscribe((state, previous) => {
    if (state.locale !== previous.locale) syncDocument();
  });
  window.addEventListener('languagechange', updateSystemLanguage);
  window.addEventListener('storage', updateFromStorage);
  return () => {
    i18nInitialized = false;
    unsubscribe();
    window.removeEventListener('languagechange', updateSystemLanguage);
    window.removeEventListener('storage', updateFromStorage);
  };
}
