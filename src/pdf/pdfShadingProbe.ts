type Result = 'type1' | 'none' | 'unknown';
const probes = new WeakMap<Blob, ReturnType<typeof createProbe>>();

export function mayHaveShading(bytes: Uint8Array): boolean {
  const markers = ['ShadingType', 'ObjStm', 'Encrypt'];
  for (let slash = bytes.indexOf(47); slash !== -1; slash = bytes.indexOf(47, slash + 1)) {
    for (const marker of markers) {
      let offset = slash + 1;
      let index = 0;
      for (; index < marker.length; index++) {
        let code = bytes[offset++];
        if (code === 35) {
          code = Number.parseInt(String.fromCharCode(bytes[offset], bytes[offset + 1]), 16);
          offset += 2;
        }
        if (code !== marker.charCodeAt(index)) break;
      }
      if (index === marker.length) return true;
    }
  }
  return false;
}

function createProbe() {
  const pages = new Map<string, Promise<Result>>();
  const pending = new Map<string, (result: Result) => void>();
  let worker: Worker | undefined;
  let timer: ReturnType<typeof setTimeout>;
  let failed = false;

  function close() {
    clearTimeout(timer);
    worker?.terminate();
    worker = undefined;
    for (const resolve of pending.values()) resolve('unknown');
    pending.clear();
  }

  function fail() {
    failed = true;
    close();
  }

  function onmessage({ data }: MessageEvent<{ key?: string; result: Result }>) {
    if (data.key === undefined) return fail();
    pending.get(data.key)?.(data.result);
    pending.delete(data.key);
    if (!pending.size) {
      clearTimeout(timer);
      timer = setTimeout(close, 60000);
    }
  }

  function scan(blob: Blob, key: string, pageIndex: number): Promise<Result> {
    const cached = pages.get(key);
    if (cached) return cached;
    if (failed) return Promise.resolve('unknown');
    const result = new Promise<Result>((resolve) => {
      if (!pending.size) {
        clearTimeout(timer);
        timer = setTimeout(fail, 5000);
      }
      pending.set(key, resolve);
      try {
        const source = worker ? undefined : blob;
        if (!worker) {
          worker = new Worker(new URL('./pdfShading.worker.ts', import.meta.url), { type: 'module' });
          worker.onerror = worker.onmessageerror = fail;
          worker.onmessage = onmessage;
        }
        worker.postMessage({ blob: source, key, pageIndex });
      } catch {
        fail();
      }
    });
    pages.set(key, result);
    return result;
  }

  return { scan, close };
}

export function probeShading(blob: Blob, fingerprint: string, pageIndex: number): Promise<Result> {
  if (!Number.isSafeInteger(pageIndex) || pageIndex < 0) return Promise.resolve('unknown');
  let probe = probes.get(blob);
  if (!probe) {
    probe = createProbe();
    probes.set(blob, probe);
  }
  return probe.scan(blob, `${fingerprint}:${pageIndex}`, pageIndex);
}

export function releaseShadingProbe(blob: Blob): void {
  probes.get(blob)?.close();
  probes.delete(blob);
}
