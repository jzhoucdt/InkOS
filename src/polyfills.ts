/* Zero-dependency polyfills for older Android System WebView (Chrome 83+) and legacy browsers. */

type Replacer = string | ((substring: string, ...args: any[]) => string);

function define(target: object, name: string, value: unknown): void {
  Object.defineProperty(target, name, { value, writable: true, configurable: true, enumerable: false });
}

function toIndex(length: number, index: unknown): number {
  const n = Math.trunc(Number(index)) || 0;
  return n < 0 ? length + n : n;
}

function abortWithReason(controller: AbortController, reason?: unknown): void {
  controller.abort(reason);
  const sig = controller.signal as { reason?: unknown };
  if (sig.reason === undefined && reason !== undefined) {
    try {
      Object.defineProperty(sig, 'reason', { value: reason, configurable: true });
    } catch {
      // Ignore if signal.reason is non-configurable.
    }
  }
}

export function hasOwnPolyfill(target: unknown, key: PropertyKey): boolean {
  if (target === null || target === undefined) throw new TypeError('Cannot convert undefined or null to object');
  return Object.prototype.hasOwnProperty.call(Object(target), key);
}

export function arrayAtPolyfill(this: ArrayLike<unknown>, index: number): unknown {
  const k = toIndex(this.length, index);
  return k < 0 || k >= this.length ? undefined : this[k];
}

export function stringAtPolyfill(this: string, index: number): string | undefined {
  const s = String(this);
  const k = toIndex(s.length, index);
  return k < 0 || k >= s.length ? undefined : s.charAt(k);
}

export function randomUUIDPolyfill(): string {
  const bytes = new Uint8Array(16);
  globalThis.crypto.getRandomValues(bytes);
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex: string[] = [];
  for (let i = 0; i < 16; i++) hex.push((bytes[i]! + 0x100).toString(16).slice(1));
  return [hex.slice(0, 4), hex.slice(4, 6), hex.slice(6, 8), hex.slice(8, 10), hex.slice(10, 16)]
    .map((part) => part.join(''))
    .join('-');
}

function cloneValue(value: unknown, seen: Map<unknown, unknown>): unknown {
  if (value === null || typeof value !== 'object') {
    if (typeof value === 'function' || typeof value === 'symbol') {
      throw new DOMException('Value could not be cloned.', 'DataCloneError');
    }
    return value;
  }
  if (seen.has(value)) return seen.get(value);
  if (value instanceof Date) return new Date(value.getTime());
  if (value instanceof RegExp) return new RegExp(value.source, value.flags);
  if (value instanceof ArrayBuffer) {
    const copy = value.slice(0);
    seen.set(value, copy);
    return copy;
  }
  if (ArrayBuffer.isView(value)) {
    const view = value as any;
    const buffer = cloneValue(view.buffer, seen) as ArrayBuffer;
    const copy = value instanceof DataView
      ? new DataView(buffer, view.byteOffset, view.byteLength)
      : new view.constructor(buffer, view.byteOffset, view.length);
    seen.set(value, copy);
    return copy;
  }
  if (value instanceof Map) {
    const copy = new Map<unknown, unknown>();
    seen.set(value, copy);
    value.forEach((v, k) => copy.set(cloneValue(k, seen), cloneValue(v, seen)));
    return copy;
  }
  if (value instanceof Set) {
    const copy = new Set<unknown>();
    seen.set(value, copy);
    value.forEach((v) => copy.add(cloneValue(v, seen)));
    return copy;
  }
  if (Array.isArray(value)) {
    const copy: unknown[] = new Array(value.length);
    seen.set(value, copy);
    for (const key of Object.keys(value)) copy[key as any] = cloneValue((value as any)[key], seen);
    return copy;
  }
  const copy: Record<string, unknown> = {};
  seen.set(value, copy);
  for (const key of Object.keys(value)) copy[key] = cloneValue((value as any)[key], seen);
  return copy;
}

export function structuredClonePolyfill<T>(value: T): T {
  return cloneValue(value, new Map()) as T;
}

export function replaceAllPolyfill(this: string, searchValue: string | RegExp, replaceValue: Replacer): string {
  if (this === null || this === undefined) throw new TypeError('String.prototype.replaceAll called on null or undefined');
  const str = String(this);
  if (searchValue instanceof RegExp) {
    if (!searchValue.global) throw new TypeError('replaceAll must be called with a global RegExp');
    return str.replace(searchValue, replaceValue as any);
  }
  const escaped = String(searchValue).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return str.replace(new RegExp(escaped, 'g'), replaceValue as any);
}

/** AbortSignal.prototype.throwIfAborted arrived in Chrome 100. */
export function throwIfAbortedPolyfill(this: AbortSignal): void {
  if (this.aborted) throw (this as { reason?: unknown }).reason ?? new DOMException('This operation was aborted', 'AbortError');
}

/** AbortSignal.any() arrived in Chrome 116. */
export function abortSignalAnyPolyfill(signals: Iterable<AbortSignal>): AbortSignal {
  const list = Array.from(signals);
  const controller = new AbortController();
  for (const signal of list) {
    if (signal.aborted) {
      abortWithReason(controller, (signal as { reason?: unknown }).reason);
      return controller.signal;
    }
  }
  const cleanups: Array<() => void> = [];
  const cleanup = () => {
    while (cleanups.length > 0) cleanups.pop()!();
  };
  for (const signal of list) {
    const onAbort = () => {
      cleanup();
      abortWithReason(controller, (signal as { reason?: unknown }).reason);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    cleanups.push(() => signal.removeEventListener('abort', onAbort));
  }
  return controller.signal;
}

/** AbortSignal.timeout() arrived in Chrome 103. */
export function abortSignalTimeoutPolyfill(milliseconds: number): AbortSignal {
  const ms = Number(milliseconds);
  if (!Number.isFinite(ms) || ms < 0) {
    throw new TypeError('Timeout must be a non-negative finite number');
  }
  const controller = new AbortController();
  globalThis.setTimeout(() => {
    abortWithReason(controller, new DOMException('The operation timed out.', 'TimeoutError'));
  }, ms);
  return controller.signal;
}

/** URL.canParse() arrived in Chrome 120. */
export function urlCanParsePolyfill(url: string | URL, base?: string | URL): boolean {
  try {
    if (base === undefined) new URL(String(url));
    else new URL(String(url), base);
    return true;
  } catch {
    return false;
  }
}

/** Element.prototype.replaceChildren() arrived in Chrome 86. */
export function replaceChildrenPolyfill(this: ParentNode, ...nodes: Array<Node | string>): void {
  while (this.firstChild) this.removeChild(this.firstChild);
  if (nodes.length > 0) this.append(...nodes);
}

/** The static Response.json() arrived in Chrome 105. */
export function responseJsonPolyfill(data: unknown, init: ResponseInit = {}): Response {
  const body = JSON.stringify(data);
  if (body === undefined) throw new TypeError('The data is not JSON serializable');
  const headers = new Headers(init.headers);
  if (!headers.has('content-type')) headers.set('content-type', 'application/json');
  return new Response(body, { ...init, headers });
}

export function applyPolyfills(): void {
  const g = globalThis as any;
  if (typeof (Object as any).hasOwn !== 'function') define(Object, 'hasOwn', hasOwnPolyfill);
  if (typeof (Array.prototype as any).at !== 'function') define(Array.prototype, 'at', arrayAtPolyfill);
  if (typeof (String.prototype as any).at !== 'function') define(String.prototype, 'at', stringAtPolyfill);
  if (g.crypto && typeof g.crypto.getRandomValues === 'function' && typeof g.crypto.randomUUID !== 'function') {
    define(g.crypto, 'randomUUID', randomUUIDPolyfill);
  }
  if (typeof g.structuredClone !== 'function') define(g, 'structuredClone', structuredClonePolyfill);
  if (typeof (String.prototype as any).replaceAll !== 'function') define(String.prototype, 'replaceAll', replaceAllPolyfill);
  if (typeof g.AbortSignal === 'function') {
    if (typeof g.AbortSignal.prototype?.throwIfAborted !== 'function') {
      define(g.AbortSignal.prototype, 'throwIfAborted', throwIfAbortedPolyfill);
    }
    if (typeof g.AbortSignal.any !== 'function') define(g.AbortSignal, 'any', abortSignalAnyPolyfill);
    if (typeof g.AbortSignal.timeout !== 'function') define(g.AbortSignal, 'timeout', abortSignalTimeoutPolyfill);
  }
  if (typeof g.URL === 'function' && typeof g.URL.canParse !== 'function') define(g.URL, 'canParse', urlCanParsePolyfill);
  if (typeof g.Element === 'function' && typeof g.Element.prototype?.replaceChildren !== 'function') {
    define(g.Element.prototype, 'replaceChildren', replaceChildrenPolyfill);
  }
  if (typeof g.DocumentFragment === 'function' && typeof g.DocumentFragment.prototype?.replaceChildren !== 'function') {
    define(g.DocumentFragment.prototype, 'replaceChildren', replaceChildrenPolyfill);
  }
  if (typeof g.Response === 'function' && typeof g.Response.json !== 'function') define(g.Response, 'json', responseJsonPolyfill);
}

applyPolyfills();
