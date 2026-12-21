import { useLayoutEffect } from 'react';
import { ACCENT_PROPERTIES, accentTokens, effectiveAccent } from '../config/suiteConfig';
import { useInkStore } from './useInkStore';

export function useAppTheme(followSystemTheme = false): void {
  const theme = useInkStore((state) => state.themeSettings);

  useLayoutEffect(() => {
    const root = document.documentElement;
    const systemTheme = followSystemTheme ? window.matchMedia?.('(prefers-color-scheme: dark)') : undefined;
    const applyMode = () => {
      const mode = systemTheme ? (systemTheme.matches ? 'dark' : 'light') : theme.mode;
      root.classList.toggle('dark', mode === 'dark');
      root.dataset.theme = mode;
      const tokens = accentTokens(mode, theme.accentColor);
      for (const property of ACCENT_PROPERTIES) {
        if (tokens) root.style.setProperty(property, tokens[property]);
        else root.style.removeProperty(property);
      }
      const accent = effectiveAccent(mode, theme.accentColor);
      const channels = /^#([0-9a-f]{6})$/i.exec(accent)?.[1];
      if (channels) {
        const rgb = [0, 2, 4].map((offset) => Number.parseInt(channels.slice(offset, offset + 2), 16)).join(', ');
        root.style.setProperty('--accent-rgb', rgb);
      } else {
        root.style.removeProperty('--accent-rgb');
      }
    };
    applyMode();
    systemTheme?.addEventListener('change', applyMode);

    // UI Scale: normalize to 100 | 110 | 120, then convert to decimal factor
    const uiScalePct = typeof theme.uiScale === 'number' && [100, 110, 120].includes(theme.uiScale)
      ? theme.uiScale
      : 110;
    const scale = uiScalePct / 100;
    root.style.setProperty('--ink-ui-scale', String(scale));
    root.style.setProperty('--ui-scale', String(scale));
    root.dataset.uiScale = String(uiScalePct);

    // Legacy names set by earlier builds.
    root.style.removeProperty('--accent-strong');
    root.style.removeProperty('--accent-muted');
    return () => systemTheme?.removeEventListener('change', applyMode);
  }, [theme, followSystemTheme]);
}
