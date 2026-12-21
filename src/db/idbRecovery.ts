import { create } from 'zustand';

export type IndexedDbErrorKind = 'version' | 'quota' | 'invalid-state' | 'blocked' | 'unknown';

export interface IndexedDbFailure {
  kind: IndexedDbErrorKind;
  name: string;
  message: string;
  rawError: unknown;
}

interface ErrorLike {
  name?: unknown;
  message?: unknown;
  code?: unknown;
  inner?: unknown;
  cause?: unknown;
  failures?: unknown;
}

function collectErrorChain(error: unknown): ErrorLike[] {
  const chain: ErrorLike[] = [];
  const pending: unknown[] = [error];
  const seen = new Set<object>();
  while (pending.length) {
    const item = pending.shift();
    if (!item || typeof item !== 'object' || seen.has(item)) continue;
    seen.add(item);
    const candidate = item as ErrorLike;
    chain.push(candidate);
    if (candidate.inner) pending.push(candidate.inner);
    if (candidate.cause) pending.push(candidate.cause);
    if (Array.isArray(candidate.failures)) pending.push(...candidate.failures);
  }
  return chain;
}

function firstString(values: unknown[], fallback: string): string {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return fallback;
}

export function classifyIndexedDbError(error: unknown): IndexedDbFailure {
  const chain = collectErrorChain(error);
  const names = chain
    .map((item) => (typeof item.name === 'string' ? item.name : ''))
    .filter(Boolean);
  const messages = chain
    .map((item) => (typeof item.message === 'string' ? item.message : ''))
    .filter(Boolean);
  const combinedMessage = messages.join(' | ');
  const fallbackMessage = typeof error === 'string' && error.trim()
    ? error.trim()
    : firstString(messages, 'Unknown IndexedDB error');
  const primaryName = firstString(names, error instanceof Error ? error.name : 'IndexedDBError');

  const hasName = (target: string) => names.some((name) => name === target);

  if (hasName('VersionError') || /requested version.*less than the existing version/i.test(combinedMessage)) {
    return {
      kind: 'version',
      name: hasName('VersionError') ? 'VersionError' : primaryName,
      message: fallbackMessage,
      rawError: error,
    };
  }

  if (
    hasName('QuotaExceededError') ||
    chain.some((item) => item.code === 22) ||
    /quota|storage.*full|disk.*full/i.test(combinedMessage)
  ) {
    return {
      kind: 'quota',
      name: hasName('QuotaExceededError') ? 'QuotaExceededError' : primaryName,
      message: fallbackMessage,
      rawError: error,
    };
  }

  if (
    hasName('BlockedError') ||
    /database.*blocked|upgrade.*blocked/i.test(combinedMessage)
  ) {
    return {
      kind: 'blocked',
      name: hasName('BlockedError') ? 'BlockedError' : primaryName,
      message: fallbackMessage,
      rawError: error,
    };
  }

  if (
    hasName('InvalidStateError') ||
    hasName('SecurityError') ||
    hasName('InvalidAccessError') ||
    hasName('MissingAPIError') ||
    /indexeddb.*not available|mutation operation was attempted|securityerror|private/i.test(combinedMessage)
  ) {
    return {
      kind: 'invalid-state',
      name: names.find((name) => name === 'InvalidStateError' || name === 'SecurityError' || name === 'InvalidAccessError' || name === 'MissingAPIError') ?? primaryName,
      message: fallbackMessage,
      rawError: error,
    };
  }

  return {
    kind: 'unknown',
    name: primaryName,
    message: fallbackMessage,
    rawError: error,
  };
}

interface IdbRecoveryState {
  failure: IndexedDbFailure | null;
  ephemeralMode: boolean;
  retrying: boolean;
  resetting: boolean;
  recordFailure(error: unknown): IndexedDbFailure;
  clearFailure(): void;
  setRetrying(retrying: boolean): void;
  setResetting(resetting: boolean): void;
  enterEphemeralMode(): void;
  exitEphemeralMode(): void;
  resetState(): void;
}

export const useIdbRecoveryStore = create<IdbRecoveryState>((set) => ({
  failure: null,
  ephemeralMode: false,
  retrying: false,
  resetting: false,
  recordFailure(error: unknown) {
    const failure = classifyIndexedDbError(error);
    set({ failure, retrying: false, resetting: false });
    return failure;
  },
  clearFailure() {
    set({ failure: null });
  },
  setRetrying(retrying: boolean) {
    set({ retrying });
  },
  setResetting(resetting: boolean) {
    set({ resetting });
  },
  enterEphemeralMode() {
    set({ ephemeralMode: true, failure: null, retrying: false, resetting: false });
  },
  exitEphemeralMode() {
    set({ ephemeralMode: false });
  },
  resetState() {
    set({ failure: null, ephemeralMode: false, retrying: false, resetting: false });
  },
}));

export function isEphemeralStorageMode(): boolean {
  return useIdbRecoveryStore.getState().ephemeralMode;
}
