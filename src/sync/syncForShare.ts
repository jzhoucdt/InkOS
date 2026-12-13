import { REQUEST_TIMEOUT_MESSAGE } from './requestTimeout';

export const SYNC_FOR_SHARE_TIMEOUT_MS = 4000;

export async function waitForShareSync(sync: (deadline: AbortSignal) => Promise<void>): Promise<{ timedOut: boolean }> {
  const deadline = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<{ timedOut: boolean }>((resolve) => {
      timer = setTimeout(() => {
        resolve({ timedOut: true });
        deadline.abort(new Error(REQUEST_TIMEOUT_MESSAGE));
      }, SYNC_FOR_SHARE_TIMEOUT_MS);
    });
    return await Promise.race([sync(deadline.signal).then(() => ({ timedOut: false })), timeout]);
  } finally {
    clearTimeout(timer);
  }
}
