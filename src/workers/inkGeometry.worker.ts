/// <reference lib="webworker" />

import { performGeometryRequest } from './inkGeometry';
import type { GeometryRequest } from './inkGeometry';

const scope = self as unknown as DedicatedWorkerGlobalScope;

scope.onmessage = ({ data }: MessageEvent<{ id: number; request: GeometryRequest }>) => {
  const { id, request } = data;
  try {
    scope.postMessage({ id, response: performGeometryRequest(request) });
  } catch {
    scope.postMessage({ id, response: { kind: 'error' } });
  }
};
