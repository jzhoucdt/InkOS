export interface PageRenderWindow {
  first: number;
  last: number;
}

export function pageRenderWindow(firstVisible: number, lastVisible: number, pageCount: number, prefetchPages = 1): PageRenderWindow {
  if (pageCount <= 0) return { first: 0, last: -1 };
  return {
    first: Math.max(0, Math.floor(firstVisible) - prefetchPages),
    last: Math.min(pageCount - 1, Math.floor(lastVisible) + prefetchPages),
  };
}
