import { useEffect } from 'react';

export const DEFAULT_APP_TITLE = '素幅 · Folven Canvas';

export function formatDocumentTitle(title: string | null | undefined, appName = DEFAULT_APP_TITLE): string {
  const trimmed = title?.trim();
  return trimmed ? `${trimmed} · ${appName}` : appName;
}

export function useDocumentTitle(title: string | null | undefined, appName = DEFAULT_APP_TITLE): void {
  useEffect(() => {
    if (typeof document === 'undefined') return;
    document.title = formatDocumentTitle(title, appName);
  }, [title, appName]);
}
