import { assignDirtyClusters } from '../engine/cluster';
import type { Stroke } from '../types/ink';
import { prepareStrokeGeometry } from './inkGeometry';
import type { GeometryRequest, GeometryResponse, PreparedStrokeGeometry, PrepareStrokeOptions } from './inkGeometry';

export { prepareStrokeGeometry } from './inkGeometry';
export type { PreparedStrokeGeometry } from './inkGeometry';

type ResolveRequest = (response?: GeometryResponse) => void;
const pending = new Map<number, ResolveRequest>();
let worker: Worker | null | undefined;
let nextId = 0;

function disableWorker(): void {
  worker?.terminate();
  worker = null;
  for (const resolve of pending.values()) resolve();
  pending.clear();
}

function getWorker(): Worker | null {
  if (worker !== undefined) return worker;
  if (typeof Worker === 'undefined') return null;
  try {
    worker = new Worker(new URL('./inkGeometry.worker.ts', import.meta.url), { type: 'module' });
    worker.onmessage = ({ data }: MessageEvent<{ id: number; response: GeometryResponse }>) => {
      const resolve = pending.get(data.id);
      pending.delete(data.id);
      resolve?.(data.response);
    };
    worker.onerror = (event) => {
      event.preventDefault();
      disableWorker();
    };
    worker.onmessageerror = disableWorker;
  } catch {
    disableWorker();
    return null;
  }
  return worker;
}

async function postRequest(request: GeometryRequest): Promise<GeometryResponse | undefined> {
  const background = getWorker();
  if (!background) return undefined;
  return new Promise((resolve) => {
    const id = nextId++;
    pending.set(id, resolve);
    try {
      background.postMessage({ id, request });
    } catch {
      pending.delete(id);
      resolve(undefined);
    }
  });
}

export async function prepareStrokeGeometryBatch(strokes: readonly Stroke[], zoom: number, options?: PrepareStrokeOptions): Promise<PreparedStrokeGeometry[]> {
  if (!strokes.length) return [];
  const response = await postRequest({ kind: 'prepare', strokes, zoom, options });
  return response?.kind === 'prepare' ? response.geometry : strokes.map((stroke) => prepareStrokeGeometry(stroke, zoom, options));
}

export async function assignDirtyClustersInWorker(strokes: readonly Stroke[], proximityThreshold?: number): Promise<Stroke[]> {
  if (!strokes.length) return [];
  const geometry = strokes.map(({ bbox, targetId, cluster_id }) => ({ bbox, targetId, cluster_id }));
  const response = await postRequest({ kind: 'cluster', strokes: geometry, proximityThreshold });
  if (response?.kind !== 'cluster') return assignDirtyClusters(strokes, proximityThreshold);
  return strokes.map((stroke, index) => {
    const cluster_id = response.clusterIds[index];
    return stroke.cluster_id === cluster_id ? stroke : { ...stroke, cluster_id };
  });
}
