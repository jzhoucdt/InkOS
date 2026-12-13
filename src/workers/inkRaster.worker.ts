/// <reference lib="webworker" />

import { rasterizeInkTile } from './inkRaster';
import type { InkRasterMessage, InkRasterResponse } from './inkRaster';

const scope = self as unknown as DedicatedWorkerGlobalScope;

scope.onmessage = ({ data: { id, request } }: MessageEvent<InkRasterMessage>) => {
  let bitmap: ImageBitmap | undefined;
  try {
    bitmap = rasterizeInkTile(request);
    scope.postMessage({ id, kind: 'bitmap', bitmap } satisfies InkRasterResponse, [bitmap]);
  } catch {
    bitmap?.close();
    scope.postMessage({ id, kind: 'error' } satisfies InkRasterResponse);
  }
};
