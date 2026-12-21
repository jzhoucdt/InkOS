// Keep jsdom baseline tests defaulting to Simplified Chinese unless a test explicitly overrides
// navigator.language or calls useI18nStore.getState().setLanguage(...).
if (typeof navigator !== 'undefined' && typeof window !== 'undefined') {
  Object.defineProperty(navigator, 'language', {
    value: 'zh-CN',
    configurable: true,
    writable: true,
  });
}
