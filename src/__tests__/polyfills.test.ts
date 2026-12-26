// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { applyPolyfills } from '../polyfills';

type Saved = { target: object; key: string; descriptor?: PropertyDescriptor };
const saved: Saved[] = [];

function hide(target: object, key: string): void {
  saved.push({ target, key, descriptor: Object.getOwnPropertyDescriptor(target, key) });
  Object.defineProperty(target, key, { value: undefined, writable: true, configurable: true });
}

afterEach(() => {
  vi.useRealTimers();
  while (saved.length > 0) {
    const { target, key, descriptor } = saved.pop()!;
    if (descriptor) Object.defineProperty(target, key, descriptor);
    else Reflect.deleteProperty(target, key);
  }
});

const g = globalThis as any;
const at = (value: any, ...args: any[]) => value.at(...args);
const replaceAll = (value: string, ...args: any[]) => (value as any).replaceAll(...args);

describe('polyfills', () => {
  it('is idempotent and does not overwrite existing native implementations', () => {
    const nativeHasOwn = Object.hasOwn;
    const nativeArrayAt = Array.prototype.at;
    const nativeStringAt = String.prototype.at;
    const nativeStructuredClone = globalThis.structuredClone;
    const nativeUrlCanParse = URL.canParse;
    const nativeReplaceChildren = Element.prototype.replaceChildren;
    applyPolyfills();
    expect(Object.hasOwn).toBe(nativeHasOwn);
    expect(Array.prototype.at).toBe(nativeArrayAt);
    expect(String.prototype.at).toBe(nativeStringAt);
    expect(globalThis.structuredClone).toBe(nativeStructuredClone);
    expect(URL.canParse).toBe(nativeUrlCanParse);
    expect(Element.prototype.replaceChildren).toBe(nativeReplaceChildren);
  });

  it('installs Object.hasOwn when missing', () => {
    hide(Object, 'hasOwn');
    applyPolyfills();
    const hasOwn = (Object as any).hasOwn;
    expect(typeof hasOwn).toBe('function');
    expect(hasOwn({ a: 1 }, 'a')).toBe(true);
    expect(hasOwn({ a: 1 }, 'b')).toBe(false);
    expect(hasOwn(Object.create({ inherited: 1 }), 'inherited')).toBe(false);
    expect(() => hasOwn(null, 'a')).toThrow(TypeError);
  });

  it('installs Array.prototype.at when missing', () => {
    hide(Array.prototype, 'at');
    applyPolyfills();
    expect(at([1, 2, 3], 0)).toBe(1);
    expect(at([1, 2, 3], -1)).toBe(3);
    expect(at([1, 2, 3], 5)).toBeUndefined();
    expect(at([1, 2, 3], -5)).toBeUndefined();
  });

  it('installs String.prototype.at when missing', () => {
    hide(String.prototype, 'at');
    applyPolyfills();
    expect(at('abc', 0)).toBe('a');
    expect(at('abc', -1)).toBe('c');
    expect(at('abc', 3)).toBeUndefined();
    expect(at('abc', -4)).toBeUndefined();
  });

  it('installs crypto.randomUUID when missing', () => {
    hide(g.crypto, 'randomUUID');
    applyPolyfills();
    const first = g.crypto.randomUUID();
    const second = g.crypto.randomUUID();
    expect(first).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(second).not.toBe(first);
  });

  it('does not throw when globalThis.crypto is unavailable', () => {
    hide(globalThis, 'crypto');
    expect(() => applyPolyfills()).not.toThrow();
  });

  it('installs structuredClone when missing', () => {
    hide(globalThis, 'structuredClone');
    applyPolyfills();
    const clone = g.structuredClone;
    expect(typeof clone).toBe('function');

    expect(clone(1)).toBe(1);
    expect(clone('s')).toBe('s');
    expect(clone(null)).toBeNull();
    expect(clone(undefined)).toBeUndefined();

    const date = new Date(1700000000000);
    const dateCopy = clone(date);
    expect(dateCopy).not.toBe(date);
    expect(dateCopy.getTime()).toBe(date.getTime());

    const regex = /a+b/gi;
    const regexCopy = clone(regex);
    expect(regexCopy).not.toBe(regex);
    expect(regexCopy.source).toBe('a+b');
    expect(regexCopy.flags).toBe('gi');

    const array = [1, { x: 2 }];
    const arrayCopy = clone(array);
    expect(arrayCopy).toEqual(array);
    expect(arrayCopy[1]).not.toBe(array[1]);

    const map = new Map<string, any>([['k', { v: 1 }]]);
    const mapCopy = clone(map);
    expect(mapCopy).not.toBe(map);
    expect(mapCopy.get('k')).toEqual({ v: 1 });
    expect(mapCopy.get('k')).not.toBe(map.get('k'));

    const set = new Set([1, 2, 3]);
    const setCopy = clone(set);
    expect(setCopy).not.toBe(set);
    expect([...setCopy]).toEqual([1, 2, 3]);

    const buffer = new Uint8Array([1, 2, 3]).buffer;
    const bufferCopy = clone(buffer);
    expect(bufferCopy).not.toBe(buffer);
    expect(Array.from(new Uint8Array(bufferCopy))).toEqual([1, 2, 3]);

    const typed = new Uint8Array([4, 5, 6]);
    const typedCopy = clone(typed);
    expect(typedCopy).not.toBe(typed);
    expect(Array.from(typedCopy)).toEqual([4, 5, 6]);

    const dataView = new DataView(new Uint8Array([7, 8, 9, 10]).buffer, 1, 2);
    const dataViewCopy = clone(dataView);
    expect(dataViewCopy).not.toBe(dataView);
    expect(dataViewCopy.byteLength).toBe(2);
    expect(dataViewCopy.getUint8(0)).toBe(8);
    expect(dataViewCopy.getUint8(1)).toBe(9);

    const plain = { a: { b: [1, 2] } };
    const plainCopy = clone(plain);
    expect(plainCopy).toEqual(plain);
    expect(plainCopy.a).not.toBe(plain.a);

    const circular: any = { name: 'loop' };
    circular.self = circular;
    const circularCopy = clone(circular);
    expect(circularCopy).not.toBe(circular);
    expect(circularCopy.name).toBe('loop');
    expect(circularCopy.self).toBe(circularCopy);

    expect(() => clone({ fn: () => 1 })).toThrow();
  });

  it('installs AbortSignal.prototype.throwIfAborted when missing', () => {
    hide(AbortSignal.prototype, 'throwIfAborted');
    applyPolyfills();
    const live = new AbortController();
    expect(() => (live.signal as any).throwIfAborted()).not.toThrow();
    const reason = new Error('stop');
    live.abort(reason);
    expect(() => (live.signal as any).throwIfAborted()).toThrow(reason);
  });

  it('installs AbortSignal.any when missing', () => {
    hide(AbortSignal, 'any');
    applyPolyfills();

    const empty = AbortSignal.any([]);
    expect(empty.aborted).toBe(false);

    const preAborted = new AbortController();
    const preReason = new Error('already aborted');
    preAborted.abort(preReason);
    const immediate = AbortSignal.any([new AbortController().signal, preAborted.signal]);
    expect(immediate.aborted).toBe(true);
    expect(immediate.reason).toBe(preReason);

    const first = new AbortController();
    const second = new AbortController();
    const removeSpy = vi.spyOn(second.signal, 'removeEventListener');
    const combined = AbortSignal.any([first.signal, second.signal]);
    expect(combined.aborted).toBe(false);

    const abortReason = new Error('first aborted');
    first.abort(abortReason);
    expect(combined.aborted).toBe(true);
    expect(combined.reason).toBe(abortReason);
    expect(removeSpy).toHaveBeenCalled();
  });

  it('installs AbortSignal.timeout when missing', () => {
    vi.useFakeTimers();
    hide(AbortSignal, 'timeout');
    applyPolyfills();

    expect(() => AbortSignal.timeout(-1)).toThrow(TypeError);
    expect(() => AbortSignal.timeout(Number.NaN)).toThrow(TypeError);
    expect(() => AbortSignal.timeout(Number.POSITIVE_INFINITY)).toThrow(TypeError);

    const signal = AbortSignal.timeout(500);
    expect(signal.aborted).toBe(false);
    vi.advanceTimersByTime(499);
    expect(signal.aborted).toBe(false);
    vi.advanceTimersByTime(1);
    expect(signal.aborted).toBe(true);
    expect(signal.reason).toBeInstanceOf(DOMException);
    expect((signal.reason as DOMException).name).toBe('TimeoutError');
  });

  it('installs URL.canParse when missing', () => {
    hide(URL, 'canParse');
    applyPolyfills();
    expect(URL.canParse('https://example.com/path?q=1')).toBe(true);
    expect(URL.canParse('/relative/path', 'https://example.com')).toBe(true);
    expect(URL.canParse('not a valid url')).toBe(false);
    expect(URL.canParse('/relative/without/base')).toBe(false);
    expect(URL.canParse(new URL('https://example.com'))).toBe(true);
  });

  it('installs Element.prototype.replaceChildren when missing', () => {
    hide(Element.prototype, 'replaceChildren');
    applyPolyfills();

    const container = document.createElement('div');
    const first = document.createElement('span');
    first.textContent = 'first';
    const second = document.createElement('p');
    second.textContent = 'second';
    container.append(first, second);

    container.replaceChildren();
    expect(container.childNodes.length).toBe(0);

    const third = document.createElement('em');
    third.textContent = 'third';
    container.replaceChildren('hello ', third);
    expect(container.textContent).toBe('hello third');
    expect(container.childNodes.length).toBe(2);

    // Re-appending an existing child node should succeed cleanly.
    container.replaceChildren(third);
    expect(container.childNodes.length).toBe(1);
    expect(container.firstChild).toBe(third);
  });

  it('installs String.prototype.replaceAll when missing', () => {
    hide(String.prototype, 'replaceAll');
    applyPolyfills();
    expect(replaceAll('a.b.a', 'a', 'x')).toBe('x.b.x');
    expect(replaceAll('a.b.c', '.', '-')).toBe('a-b-c');
    expect(replaceAll('a1b22c', /[0-9]+/g, '#')).toBe('a#b#c');
    expect(replaceAll('abc', 'b', (match: string) => match.toUpperCase())).toBe('aBc');
    expect(() => replaceAll('abc', /b/, 'x')).toThrow(TypeError);
  });

  it('installs Response.json when missing', async () => {
    hide(Response, 'json');
    applyPolyfills();
    const response = (Response as any).json({ ok: true }, { status: 201 });
    expect(response.status).toBe(201);
    expect(response.headers.get('content-type')).toBe('application/json');
    expect(await response.json()).toEqual({ ok: true });
  });
});
