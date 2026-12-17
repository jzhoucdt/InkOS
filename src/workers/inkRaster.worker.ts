/// <reference lib="webworker" />

import { InkRasterCache, rasterizeInkTile } from './inkRaster';
import type { InkRasterMessage, InkRasterResponse } from './inkRaster';

const scope = self as unknown as DedicatedWorkerGlobalScope;
const cache = new InkRasterCache();

scope.onmessage = ({ data }: MessageEvent<InkRasterMessage>) => {
  if ('kind' in data && data.kind === 'delete') {
    cache.remove(data.strokeIds);
    return;
  }
  const id = data.id;
  let bitmap: ImageBitmap | undefined;
  try {
    if ('request' in data) {
      const legacyBitmap = rasterizeInkTile(data.request);
      scope.postMessage({ id, kind: 'bitmap', bitmap: legacyBitmap } satisfies InkRasterResponse, [legacyBitmap]);
      return;
    }
    const result = cache.render(data);
    if (result.kind !== 'bitmap') {
      scope.postMessage(result);
      return;
    }
    bitmap = result.bitmap;
    scope.postMessage(result, [bitmap]);
  } catch {
    bitmap?.close();
    scope.postMessage({ id, kind: 'error' } satisfies InkRasterResponse);
  }
};
