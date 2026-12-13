import { afterEach, describe, expect, it, vi } from 'vitest';
import { suiteConfig } from '../../config/suiteConfig';
import { useCollabStore } from '../../store/collabStore';
import type { Stroke } from '../../types/ink';
import { evaluateHandwrittenMath, evaluateMathWithBackend } from '../handwrittenMath';
import { createLocalOcrProvider, getWorkspaceMathEvalEndpoints, getWorkspaceOcrBackend, ocrStrokeWidth,
  renderCluster, resetLocalOcrProviderState } from '../localOcr';

const settings = { serverUrl: '', authToken: '' };

function setLocation(url: string): void {
  vi.stubGlobal('window', { location: new URL(url) });
}

function stubOcrCanvas() {
  const context = {
    fillRect: vi.fn(), setTransform: vi.fn(), translate: vi.fn(), beginPath: vi.fn(),
    arc: vi.fn(), fill: vi.fn(), moveTo: vi.fn(), lineTo: vi.fn(), stroke: vi.fn(), lineWidth: 0,
  };
  let width = 0;
  let height = 0;
  let maxWidth = 0;
  let maxHeight = 0;
  const canvas: { width: number; height: number; maxWidth?: number; maxHeight?: number; getContext: ReturnType<typeof vi.fn>; toDataURL: ReturnType<typeof vi.fn> } = {
    width: 0, height: 0,
    getContext: vi.fn(() => context), toDataURL: vi.fn(() => 'data:image/png;base64,dGVzdA=='),
  };
  Object.defineProperties(canvas, {
    width: { get: () => width, set: (value: number) => { width = value; maxWidth = Math.max(maxWidth, value); } },
    height: { get: () => height, set: (value: number) => { height = value; maxHeight = Math.max(maxHeight, value); } },
    maxWidth: { get: () => maxWidth },
    maxHeight: { get: () => maxHeight },
  });
  vi.stubGlobal('document', { createElement: vi.fn(() => canvas) });
  return { canvas, context };
}

const dot = { x: 20, y: 0, timestamp: 0, pressure: 0.5, tiltX: 0, tiltY: 0 };
const stroke: Stroke = {
  id: 'pen', targetId: 'board:test', layerId: 'main',
  brush: { id: 'gel', name: 'Gel', kind: 'gel', size: 2, color: '#963', opacity: 1, smoothing: 0.5 },
  bbox: { minX: 19, maxX: 21, minY: -1, maxY: 1 },
  points: [dot], createdAt: 0, updatedAt: 0, cluster_id: null, dirty: true,
};

afterEach(() => {
  resetLocalOcrProviderState();
  delete suiteConfig.cloud;
  vi.useRealTimers();
  useCollabStore.setState(useCollabStore.getInitialState(), true);
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('Tauri cloud OCR and math', () => {
  const serverUrl = 'https://sync.example.com';
  const authToken = 'test-token';
  const evaluated = { exact_latex: 'x^{2}', exact_text: 'x^2' };
  const cluster = { clusterId: 'math', strokes: [stroke] };

  function setDesktop(invoke = vi.fn()) {
    setLocation('http://tauri.localhost');
    vi.stubGlobal('isTauri', true);
    Object.assign(window, { __TAURI_INTERNALS__: { invoke } });
    vi.stubEnv('VITE_INKOS_OCR_URL', '');
    return invoke;
  }

  it.each([
    ['throws', () => Promise.reject(new Error('Sidecar missing'))],
    ['unavailable', () => Promise.resolve({ available: false })],
    ['empty', () => Promise.resolve({ available: true, clusterId: 'math', text: ' ' })],
  ] as const)('falls back to authenticated cloud OCR when the native sidecar is %s', async (_label, runSidecar) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + 10 * 60_000);
    const invoke = setDesktop(vi.fn(runSidecar));
    stubOcrCanvas();
    const fetchOcr = vi.fn<typeof fetch>(async () => Response.json({ clusterId: 'math', text: 'x^2', evaluated, evalStatus: 'ok' }));
    vi.stubGlobal('fetch', fetchOcr);
    const options = { backendUrl: serverUrl, authToken, engine: 'pix2text', mode: 'formula', evaluate: true } as const;
    for (let attempt = 0; attempt < 2; attempt++) {
      const provider = createLocalOcrProvider(options);
      await expect(provider.recognize(cluster)).resolves.toMatchObject({ provider: 'web-backend', evaluated, evalStatus: 'ok' });
    }
    expect(invoke).toHaveBeenCalledOnce();
    expect(fetchOcr).toHaveBeenCalledTimes(2);
    for (const [url, request] of fetchOcr.mock.calls) {
      expect(String(url)).toBe(`${serverUrl}/api/ocr`);
      expect(request?.method).toBe('POST');
      expect(new Headers(request?.headers).get('Authorization')).toBe(`Bearer ${authToken}`);
      expect(JSON.parse(String(request?.body))).toMatchObject({ evaluate: true, engine: 'pix2text', mode: 'formula' });
    }
    // Expire this case's cached failure for the next sidecar scenario.
    vi.setSystemTime(Date.now() + 5 * 60_000);
    invoke.mockResolvedValueOnce({ clusterId: 'math', text: 'x^2' });
    await expect(createLocalOcrProvider(options).recognize(cluster)).resolves.toMatchObject({ provider: 'tauri-sidecar' });
  });

  it('uses the sidecar offline and ignores a Tauri-local OCR endpoint', async () => {
    const invoke = setDesktop(vi.fn().mockResolvedValueOnce({ clusterId: 'math', text: 'offline' })
      .mockResolvedValueOnce({ available: false }));
    stubOcrCanvas();
    const fetchOcr = vi.fn();
    vi.stubGlobal('fetch', fetchOcr);
    const provider = createLocalOcrProvider({ engine: 'rapidocr', backendUrl: 'http://webview.tauri.localhost' });
    await expect(provider.recognize(cluster)).resolves.toMatchObject({ provider: 'tauri-sidecar', text: 'offline' });
    await expect(provider.recognize(cluster)).resolves.toMatchObject({ provider: 'heuristic' });
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(fetchOcr).not.toHaveBeenCalled();
  });

  it('evaluates handwriting on the authenticated sync server and heals a broken persisted origin', async () => {
    setDesktop();
    const settings = { serverUrl, authToken, ocrBackendUrl: 'http://tauri.localhost' };
    expect(getWorkspaceMathEvalEndpoints(settings)).toEqual({ endpoints: [`${serverUrl}/api/math/eval`], authToken });
    const broken = { ...settings, serverUrl: 'http://tauri.localhost' };
    expect(getWorkspaceMathEvalEndpoints(broken)).toEqual({ endpoints: ['http://127.0.0.1:8765/api/math/eval'] });
    expect(getWorkspaceOcrBackend(broken)).toEqual({});
    suiteConfig.cloud = { enabled: true, defaultServerUrl: serverUrl, authMode: 'password' };
    expect(getWorkspaceMathEvalEndpoints(broken)).toEqual({ endpoints: [`${serverUrl}/api/math/eval`], authToken });
    expect(getWorkspaceOcrBackend(broken)).toEqual({ backendUrl: `${serverUrl}/api/ocr`, authToken });
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({ ...evaluated, status: 'ok' }));
    await evaluateHandwrittenMath('\\int 2x\\,dx', { ...broken, fetchImpl });
    expect(fetchImpl).toHaveBeenCalledExactlyOnceWith(`${serverUrl}/api/math/eval`, expect.objectContaining({
      method: 'POST', headers: new Headers({ 'Content-Type': 'application/json', Authorization: `Bearer ${authToken}` }),
    }));
  });
});

describe('shared-room formula services', () => {
  const endpoint = 'https://room.example.test';
  const headers = new Headers({ 'Content-Type': 'application/json', 'X-InkOS-Share-Token': 'share-token', 'X-InkOS-Share-Session': 'share-session' });

  function enterRoom(allowMathOcr = true) {
    useCollabStore.setState({ mode: 'guest', serverUrl: endpoint, allowMathOcr,
      shareToken: 'share-token', shareSessionToken: 'share-session', connectionStatus: 'connected' });
  }

  it('authenticates OCR with guest headers and exposes the room rate-limit message', async () => {
    enterRoom();
    stubOcrCanvas();
    const fetchOcr = vi.fn<typeof fetch>(async () => new Response(null, { status: 429, headers: { 'Retry-After': '12' } }));
    vi.stubGlobal('fetch', fetchOcr);
    const backend = getWorkspaceOcrBackend({ serverUrl: 'https://personal.example.test', authToken: 'personal-auth' });
    const provider = createLocalOcrProvider({ ...backend, engine: 'pix2text', mode: 'formula' });
    const cluster = { clusterId: 'formula', strokes: [stroke] };
    await provider.recognize(cluster);
    await provider.recognize(cluster);
    expect(fetchOcr).toHaveBeenCalledExactlyOnceWith(new URL(endpoint + '/api/ocr'), expect.objectContaining({ headers, referrerPolicy: 'no-referrer' }));
    expect(useCollabStore.getState().mathServiceNotice?.message).toContain('每分钟 20 次上限');
  });

  it('uses the share server for math evaluation and reports a disabled room', async () => {
    enterRoom();
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response(null, { status: 403 }));
    await expect(evaluateMathWithBackend('2 + 3', { fetchImpl, authToken: 'personal-auth',
      endpoints: ['https://personal.example.test/api/math/eval'] })).resolves.toBeNull();
    expect(fetchImpl).toHaveBeenCalledExactlyOnceWith(endpoint + '/api/math/eval', expect.objectContaining({ headers, referrerPolicy: 'no-referrer' }));
    expect(useCollabStore.getState().mathServiceNotice?.message).toBe('房主已关闭公式识别与求值。');
  });

  it('does not send guest input to configured owner endpoints after room OCR is disabled', async () => {
    enterRoom(false);
    const owner = { ocrBackendUrl: 'https://personal.example.test', serverUrl: 'https://personal.example.test', authToken: 'personal-auth' };
    expect(getWorkspaceOcrBackend(owner)).toEqual({});
    expect(getWorkspaceMathEvalEndpoints(owner)).toEqual({ endpoints: [] });
    const fetchImpl = vi.fn<typeof fetch>();
    await expect(evaluateMathWithBackend('2+3', { fetchImpl, endpoints: ['https://personal.example.test/api/math/eval'] })).resolves.toBeNull();
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe('local OCR stroke rendering', () => {
  it.each([
    [1.5, 180, 5.76],
    [12, 40, 4],
    [3, 40, 3],
  ])('normalizes a %d px brush on %d px tall ink to %d px', (size, height, expectedWidth) => {
    expect(ocrStrokeWidth(size, height)).toBeCloseTo(expectedWidth);
  });

  it.each([
    [1.5, 180, 5.76],
    [12, 40, 4],
  ])('renders a low-pressure %d px stylus stroke at the normalized width', (size, height, expectedWidth) => {
    const { context } = stubOcrCanvas();
    const path2D = vi.fn(class {});
    vi.stubGlobal('Path2D', path2D);
    const start = { ...dot, pressure: 0.2 };
    const end = { ...start, x: 30, y: height - 2 };
    const ink: Stroke = {
      ...stroke, pointerType: 'pen', brush: { ...stroke.brush, kind: 'fountain', size },
      bbox: { ...stroke.bbox, maxX: 41, maxY: height - 1 },
      points: [start, { ...start, x: 40, y: height / 2 }, end],
    };

    expect(renderCluster([ink])).toBe('dGVzdA==');
    expect(context.lineWidth).toBeCloseTo(expectedWidth);
    expect(context.lineTo).toHaveBeenLastCalledWith(end.x, end.y);
    expect(context.stroke).toHaveBeenCalledOnce();
    expect(path2D).not.toHaveBeenCalled();
  });
});

describe('local OCR endpoint', () => {
  it.each([
    ['http://localhost:5173', false],
    ['http://127.0.0.1:8765', false],
    ['http://inkos.test:5173', true],
  ])('defaults to the same-origin endpoint at %s (DEV=%s)', (url, dev) => {
    vi.stubEnv('DEV', dev);
    vi.stubEnv('VITE_INKOS_OCR_URL', '');
    setLocation(url);
    expect(getWorkspaceOcrBackend(settings)).toEqual({ backendUrl: '/api/ocr' });
    expect(getWorkspaceOcrBackend({ ...settings, serverUrl: 'https://sync.example', authToken: ' test-token ' })).toEqual({
      backendUrl: 'https://sync.example/api/ocr', authToken: 'test-token',
    });
  });

  it('keeps the development default disabled in Node and in a hosted production browser', () => {
    vi.stubEnv('VITE_INKOS_OCR_URL', '');
    vi.stubEnv('DEV', true);
    expect(getWorkspaceOcrBackend(settings)).toEqual({});
    vi.stubEnv('DEV', false);
    setLocation('https://inkos.test');
    expect(getWorkspaceOcrBackend(settings)).toEqual({});
  });

  it('honors configuration precedence and scopes sync credentials to the matching origin', () => {
    vi.stubEnv('VITE_INKOS_OCR_URL', 'https://ocr.example');
    setLocation('http://localhost:5173');
    const authenticated = { serverUrl: ' http://localhost:5173 ', authToken: 'test-token' };
    expect(getWorkspaceOcrBackend(authenticated).backendUrl).toBe('https://ocr.example/api/ocr');
    expect(getWorkspaceOcrBackend(authenticated).authToken).toBeUndefined();
    expect(getWorkspaceOcrBackend({ ...authenticated, ocrBackendUrl: ' /api/ocr ' })).toEqual({
      backendUrl: 'http://localhost:5173/api/ocr', authToken: 'test-token',
    });
    expect(getWorkspaceOcrBackend({ ...authenticated, ocrBackendUrl: 'https://other.example' })).toEqual({
      backendUrl: 'https://other.example/api/ocr', authToken: undefined,
    });
    vi.stubEnv('VITE_INKOS_OCR_URL', 'http://localhost:5173/subpath');
    expect(getWorkspaceOcrBackend(authenticated)).toEqual({
      backendUrl: 'http://localhost:5173/subpath/api/ocr', authToken: 'test-token',
    });
    vi.stubEnv('VITE_INKOS_OCR_URL', '  ');
    expect(getWorkspaceOcrBackend(authenticated)).toEqual({
      backendUrl: 'http://localhost:5173/api/ocr', authToken: 'test-token',
    });
  });

  it.each([undefined, 'formula'] as const)('posts the local PNG with mode %s to the browser origin', async (mode) => {
    setLocation('http://localhost:5173');
    const { canvas, context } = stubOcrCanvas();
    const fetchOcr = vi.fn(async (_url: URL, _init: RequestInit) => Response.json({
      clusterId: 'math', text: '1+1', latex: '1+1',
    }));
    vi.stubGlobal('fetch', fetchOcr);
    const line = {
      ...stroke, id: 'line', points: [dot, { ...dot, x: 48, y: 20 }],
      bbox: { ...stroke.bbox, maxX: 49, maxY: 21 },
    };
    const provider = createLocalOcrProvider({ engine: 'pix2text', backendUrl: '/api/ocr', mode });
    await expect(provider.recognize({ clusterId: 'math', strokes: [stroke, line] })).resolves.toMatchObject({
      provider: 'web-backend', latex: '1+1',
    });
    const [[url, request]] = fetchOcr.mock.calls;
    expect(url.href).toBe('http://localhost:5173/api/ocr');
    expect(JSON.parse(String(request.body))).toEqual({
      clusterId: 'math', engine: 'pix2text', imageBase64: 'dGVzdA==', ...(mode ? { mode } : {}),
    });
    expect((canvas as typeof canvas & { maxHeight: number }).maxHeight).toBeGreaterThanOrEqual(96 + 48);
    expect(canvas.width).toBe(0);
    expect(canvas.height).toBe(0);
    expect(context).toMatchObject({ fillStyle: '#000000', strokeStyle: '#000000', imageSmoothingEnabled: true });
    expect(context.arc).toHaveBeenCalledWith(dot.x, dot.y, 1.25, 0, 2 * Math.PI);
    expect(context.lineTo).toHaveBeenCalledWith(48, 20);
    expect(context.stroke).toHaveBeenCalledOnce();
  });
});

describe('math evaluation endpoints', () => {
  const fallback = 'http://127.0.0.1:8765/api/math/eval';

  it('uses the local web proxy then the direct loopback backend and scopes proxy credentials', () => {
    vi.stubEnv('VITE_INKOS_OCR_URL', '');
    setLocation('http://localhost:5173');
    expect(getWorkspaceMathEvalEndpoints({ serverUrl: 'http://localhost:5173', authToken: 'token' })).toEqual({
      endpoints: ['/api/math/eval', fallback], authToken: 'token',
    });
    expect(getWorkspaceMathEvalEndpoints({ serverUrl: 'https://sync.example', authToken: 'token' })).toEqual({
      endpoints: ['/api/math/eval', fallback], authToken: undefined,
    });
    expect(getWorkspaceMathEvalEndpoints({ ...settings, ocrBackendUrl: 'http://127.0.0.1:8765/api/ocr' }).endpoints)
      .toEqual([fallback]);
    expect(getWorkspaceMathEvalEndpoints({ ...settings, ocrBackendUrl: 'http://localhost:9000' }).endpoints)
      .toEqual(['http://localhost:9000/api/math/eval', fallback]);
  });

  it('uses the configured OCR endpoint before the environment, without cross-origin credentials or retries', () => {
    vi.stubEnv('VITE_INKOS_OCR_URL', ' https://sync.example/ocr/api/ocr/ ');
    setLocation('http://localhost:5173');
    const authenticated = { serverUrl: 'https://sync.example', authToken: 'token' };
    expect(getWorkspaceMathEvalEndpoints(authenticated)).toEqual({
      endpoints: ['https://sync.example/ocr/api/math/eval'], authToken: 'token',
    });
    expect(getWorkspaceMathEvalEndpoints({ ...authenticated, ocrBackendUrl: 'https://separate.example/inkos' })).toEqual({
      endpoints: ['https://separate.example/inkos/api/math/eval'], authToken: undefined,
    });
  });

  it('resolves hosted production browser to online endpoint with sync credentials', () => {
    vi.stubEnv('DEV', false);
    vi.stubEnv('VITE_INKOS_OCR_URL', '');
    setLocation('https://example.com');
    expect(getWorkspaceMathEvalEndpoints({ serverUrl: 'https://example.com', authToken: 'tok' })).toEqual({
      endpoints: ['https://example.com/api/math/eval'], authToken: 'tok',
    });
  });
});

describe('OCR provider with math evaluation', () => {
  it('sends evaluate: true and preserves evalStatus, evalError from the response', async () => {
    setLocation('http://localhost:5173');
    stubOcrCanvas();
    const fetchOcr = vi.fn<typeof fetch>(async () => Response.json({
      clusterId: 'math', text: 'x^2', latex: 'x^2',
      evaluated: true, evalStatus: 'ok', exact_latex: 'x^{2}',
    }));
    vi.stubGlobal('fetch', fetchOcr);
    const provider = createLocalOcrProvider({ engine: 'pix2text', backendUrl: '/api/ocr', mode: 'formula', evaluate: true });
    await expect(provider.recognize({ clusterId: 'math', strokes: [stroke] })).resolves.toMatchObject({
      latex: 'x^2', evaluated: true, evalStatus: 'ok',
    });
    expect(fetchOcr).toHaveBeenCalledOnce();
    const body = JSON.parse(String(fetchOcr.mock.calls[0][1]?.body ?? '{}'));
    expect(body).toMatchObject({ evaluate: true });
  });
});
