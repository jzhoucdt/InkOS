declare global {
  interface Window {
    __INKOS_BOOT_SUCCEEDED__?: () => void;
    __INKOS_SHOW_BOOT_ERROR__?: (error: unknown) => void;
  }
}

export function notifyBootSucceeded(): void {
  if (typeof window !== 'undefined' && typeof window.__INKOS_BOOT_SUCCEEDED__ === 'function') {
    window.__INKOS_BOOT_SUCCEEDED__();
  }
}

export function showBootError(error: unknown): void {
  if (typeof window !== 'undefined' && typeof window.__INKOS_SHOW_BOOT_ERROR__ === 'function') {
    window.__INKOS_SHOW_BOOT_ERROR__(error);
  }
}
