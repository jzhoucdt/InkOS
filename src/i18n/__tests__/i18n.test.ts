// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { enUS } from '../en-US';
import {
  applyLaunchLanguageHint,
  getLocale,
  initializeI18n,
  languageStorageKey,
  resolveLocale,
  t,
  useI18nStore,
} from '../index';
import { startLanguageSync, type LanguagePreferenceClient } from '../languageSync';
import { zhCN, type MessageKey } from '../zh-CN';

function resetI18nState(systemLanguage = 'zh-CN') {
  localStorage.clear();
  Object.defineProperty(window.navigator, 'language', {
    value: systemLanguage,
    configurable: true,
  });
  useI18nStore.setState({
    preference: 'system',
    locale: resolveLocale('system', systemLanguage),
    updatedAt: null,
    scope: null,
    editCount: 0,
  });
  document.documentElement.lang = '';
}

beforeEach(() => {
  resetI18nState('zh-CN');
  window.history.replaceState({}, '', '/');
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  resetI18nState('zh-CN');
  window.history.replaceState({}, '', '/');
});

describe('i18n locale resolution and dictionaries', () => {
  it('resolves explicit preferences and system browser languages', () => {
    expect(resolveLocale('zh-CN', 'en-US')).toBe('zh-CN');
    expect(resolveLocale('en-US', 'zh-CN')).toBe('en-US');
    expect(resolveLocale('system', 'zh-CN')).toBe('zh-CN');
    expect(resolveLocale('system', 'zh-Hant-TW')).toBe('zh-CN');
    expect(resolveLocale('system', 'en-US')).toBe('en-US');
    expect(resolveLocale('system', 'en-GB')).toBe('en-US');
    expect(resolveLocale('system', 'fr-FR')).toBe('en-US');
  });

  it('keeps zh-CN and en-US message keys and interpolation placeholders in parity', () => {
    const zhKeys = Object.keys(zhCN).sort();
    const enKeys = Object.keys(enUS).sort();
    expect(enKeys).toEqual(zhKeys);

    const placeholders = (text: string) =>
      [...text.matchAll(/\{(\w+)\}/g)].map((match) => match[1]).sort();

    for (const key of zhKeys as MessageKey[]) {
      expect(enUS[key].trim().length, `empty en-US value for ${key}`).toBeGreaterThan(0);
      expect(zhCN[key].trim().length, `empty zh-CN value for ${key}`).toBeGreaterThan(0);
      expect(placeholders(enUS[key]), `placeholder mismatch for ${key}`).toEqual(placeholders(zhCN[key]));
    }
  });

  it('updates document.documentElement.lang and document.title on startup, language change, and browser languagechange', () => {
    const dispose = initializeI18n();
    try {
      expect(document.documentElement.lang).toBe('zh-CN');
      expect(document.title).toBe(zhCN['app.title']);

      useI18nStore.getState().setLanguage('en-US');
      expect(document.documentElement.lang).toBe('en');
      expect(document.title).toBe(enUS['app.title']);
      expect(localStorage.getItem(languageStorageKey)).toBe('en-US');
      expect(t('settings.title')).toBe('Settings');

      useI18nStore.getState().setLanguage('system');
      expect(document.documentElement.lang).toBe('zh-CN');

      Object.defineProperty(window.navigator, 'language', { value: 'en-US', configurable: true });
      window.dispatchEvent(new Event('languagechange'));
      expect(getLocale()).toBe('en-US');
      expect(document.documentElement.lang).toBe('en');
    } finally {
      dispose();
    }
  });

  it('honors incoming ?lang= and ?locale= handoff parameters and cleans the URL', () => {
    window.history.replaceState({}, '', '/library?lang=en-US&tab=recent');
    const applied = applyLaunchLanguageHint();
    expect(applied).toBe('en-US');
    expect(useI18nStore.getState().preference).toBe('en-US');
    expect(window.location.search).toBe('?tab=recent');

    window.history.replaceState({}, '', '/?locale=zh');
    const dispose = initializeI18n();
    try {
      expect(useI18nStore.getState().preference).toBe('zh-CN');
      expect(document.documentElement.lang).toBe('zh-CN');
      expect(window.location.search).toBe('');
    } finally {
      dispose();
    }
  });
});

describe('startLanguageSync timestamp conflict resolution', () => {
  it('accepts a newer cloud language preference on startup', async () => {
    const client: LanguagePreferenceClient = {
      getPreferences: vi.fn().mockResolvedValue({
        language: 'en-US',
        language_updated_at: '2026-06-01T12:00:00.000Z',
      }),
      patchPreferences: vi.fn().mockResolvedValue({}),
    };

    const stop = startLanguageSync(client, 'acct-1');
    try {
      await vi.waitFor(() => {
        expect(useI18nStore.getState().preference).toBe('en-US');
      });
      expect(client.patchPreferences).not.toHaveBeenCalled();
    } finally {
      stop();
    }
  });

  it('pushes a newer local language preference instead of reverting to stale cloud data', async () => {
    const localTime = Date.parse('2026-06-02T12:00:00.000Z');
    vi.spyOn(Date, 'now').mockReturnValue(localTime);
    useI18nStore.getState().setLanguage('en-US');

    const client: LanguagePreferenceClient = {
      getPreferences: vi.fn().mockResolvedValue({
        language: 'zh-CN',
        language_updated_at: '2026-06-01T12:00:00.000Z',
      }),
      patchPreferences: vi.fn().mockResolvedValue({
        language: 'en-US',
        language_updated_at: new Date(localTime).toISOString(),
      }),
    };

    const stop = startLanguageSync(client, 'acct-2');
    try {
      await vi.waitFor(() => {
        expect(client.patchPreferences).toHaveBeenCalledWith({
          language: 'en-US',
          language_updated_at: new Date(localTime).toISOString(),
        });
      });
      expect(useI18nStore.getState().preference).toBe('en-US');
    } finally {
      stop();
    }
  });

  it('debounces local language edits and syncs them to cloud preferences', async () => {
    vi.useFakeTimers();
    const client: LanguagePreferenceClient = {
      getPreferences: vi.fn().mockResolvedValue({
        language: 'zh-CN',
        language_updated_at: '2026-06-01T00:00:00.000Z',
      }),
      patchPreferences: vi.fn().mockResolvedValue({}),
    };

    const stop = startLanguageSync(client, 'acct-3');
    try {
      await vi.advanceTimersByTimeAsync(10);
      expect(useI18nStore.getState().preference).toBe('zh-CN');

      vi.setSystemTime(Date.parse('2026-06-03T00:00:00.000Z'));
      useI18nStore.getState().setLanguage('en-US');
      expect(client.patchPreferences).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(450);
      expect(client.patchPreferences).toHaveBeenCalledWith({
        language: 'en-US',
        language_updated_at: '2026-06-03T00:00:00.000Z',
      });
    } finally {
      stop();
    }
  });
});
