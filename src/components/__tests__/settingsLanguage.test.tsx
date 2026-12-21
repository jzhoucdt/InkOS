// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { initializeI18n, resolveLocale, useI18nStore } from '../../i18n';
import { SettingsModal } from '../SettingsModal';

let disposeI18n: (() => void) | undefined;

beforeEach(() => {
  HTMLDialogElement.prototype.showModal ??= function showModal() { this.setAttribute('open', ''); };
  HTMLDialogElement.prototype.close ??= function close() { this.removeAttribute('open'); };
  localStorage.clear();
  Object.defineProperty(window.navigator, 'language', { value: 'zh-CN', configurable: true });
  useI18nStore.setState({
    preference: 'system',
    locale: resolveLocale('system', 'zh-CN'),
    updatedAt: null,
    scope: null,
    editCount: 0,
  });
  disposeI18n = initializeI18n();
});

afterEach(() => {
  cleanup();
  disposeI18n?.();
  disposeI18n = undefined;
  localStorage.clear();
  useI18nStore.setState({
    preference: 'system',
    locale: resolveLocale('system', 'zh-CN'),
    updatedAt: null,
    scope: null,
    editCount: 0,
  });
  document.documentElement.lang = '';
});

describe('SettingsModal Language & Region selector', () => {
  it('renders Language & Region card in Appearance tab and updates UI language and document.lang immediately', () => {
    render(<SettingsModal onClose={() => undefined} />);

    expect(screen.getByText('语言与地区')).toBeTruthy();
    expect(screen.getByText('通过织野账号 · Folven ID 在行板与素幅间同步')).toBeTruthy();
    expect(document.documentElement.lang).toBe('zh-CN');

    fireEvent.click(screen.getByRole('radio', { name: 'English' }));

    expect(useI18nStore.getState().preference).toBe('en-US');
    expect(document.documentElement.lang).toBe('en');
    expect(screen.getByText('Language & Region')).toBeTruthy();
    expect(screen.getByText('Synced with Folven ID across Folven Day and Canvas')).toBeTruthy();
    expect(screen.getByRole('tab', { name: /Appearance/i })).toBeTruthy();
    expect(screen.getByRole('tab', { name: /Stylus & Input/i })).toBeTruthy();

    fireEvent.click(screen.getByRole('radio', { name: '简体中文' }));

    expect(useI18nStore.getState().preference).toBe('zh-CN');
    expect(document.documentElement.lang).toBe('zh-CN');
    expect(screen.getByText('语言与地区')).toBeTruthy();

    fireEvent.click(screen.getByRole('radio', { name: '跟随系统' }));
    expect(useI18nStore.getState().preference).toBe('system');
  });
});
