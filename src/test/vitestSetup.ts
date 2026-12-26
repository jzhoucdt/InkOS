// Keep baseline tests (both jsdom and Node) defaulting to Simplified Chinese unless a test
// explicitly overrides navigator.language or calls useI18nStore.getState().setLanguage(...).
if (typeof navigator !== 'undefined') {
  Object.defineProperty(navigator, 'language', {
    value: 'zh-CN',
    configurable: true,
    writable: true,
  });
}
