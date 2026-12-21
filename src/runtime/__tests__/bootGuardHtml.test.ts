// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import indexHtml from '../../../index.html?raw';

function extractInlineBootScript(html: string): string {
  const matches = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)];
  expect(matches.length).toBeGreaterThanOrEqual(1);
  return matches[0][1];
}

describe('index.html pre-boot error guard and noscript fallback', () => {
  afterEach(() => {
    document.body.innerHTML = '';
    delete window.__INKOS_BOOT_SUCCEEDED__;
    delete window.__INKOS_SHOW_BOOT_ERROR__;
  });

  it('includes a bilingual <noscript> fallback with inline styles', () => {
    expect(indexHtml).toMatch(/<noscript>[\s\S]*JavaScript[\s\S]*<\/noscript>/);
    expect(indexHtml).toContain('需要启用 JavaScript 才能运行素幅');
    expect(indexHtml).toContain('JavaScript is required to run Folven Canvas');
  });

  it('uses strict ES5 syntax in the inline pre-boot script', () => {
    const script = extractInlineBootScript(indexHtml);
    expect(script).not.toMatch(/\b(const|let)\b/);
    expect(script).not.toContain('=>');
    expect(script).not.toContain('?.');
    expect(script).not.toContain('`');
    expect(script).toContain('window.__INKOS_SHOW_BOOT_ERROR__');
    expect(script).toContain('window.__INKOS_BOOT_SUCCEEDED__');
  });

  it('renders a pre-boot error card on fatal startup error and removes it once boot succeeds', () => {
    document.body.innerHTML = '<div id="root"></div>';
    const script = extractInlineBootScript(indexHtml);
    // Execute the ES5 IIFE in jsdom
    new Function(script)();

    expect(typeof window.__INKOS_SHOW_BOOT_ERROR__).toBe('function');
    expect(typeof window.__INKOS_BOOT_SUCCEEDED__).toBe('function');

    window.__INKOS_SHOW_BOOT_ERROR__?.(new Error('SyntaxError: unexpected token'));
    const root = document.getElementById('root')!;
    const card = root.querySelector('[data-boot-error="1"]');
    expect(card).toBeTruthy();
    expect(card?.textContent).toContain('素幅无法启动');
    expect(card?.textContent).toContain('Folven Canvas could not start');
    expect(card?.textContent).toContain('SyntaxError: unexpected token');

    window.__INKOS_BOOT_SUCCEEDED__?.();
    expect(root.querySelector('[data-boot-error="1"]')).toBeNull();

    // Once booted, subsequent calls do not overwrite the mounted app.
    window.__INKOS_SHOW_BOOT_ERROR__?.(new Error('Late error'));
    expect(root.querySelector('[data-boot-error="1"]')).toBeNull();
  });
});
