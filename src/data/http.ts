export interface RetryOptions {
  fetchImpl?: typeof fetch;
  /** Total attempts across all URLs. */
  attempts?: number;
  /** First backoff delay in ms; doubles each retry. */
  baseDelayMs?: number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** Called before each retry with the attempt that is about to start (2-based) and the cause. */
  onRetry?: (info: { attempt: number; attempts: number; reason: string }) => void;
}

export class HttpError extends Error {
  constructor(message: string, public status?: number) { super(message); }
}

export const RETRY_STATUSES = new Set([429, 502, 503, 504]);

export const defaultSleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal?.aborted) { reject(new DOMException('Aborted', 'AbortError')); return; }
    const t = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => { clearTimeout(t); reject(new DOMException('Aborted', 'AbortError')); }, { once: true });
  });

/**
 * Fetch with retry and backoff. Attempt n uses urls[n % urls.length], so with several mirrors a
 * failure moves on to the next one. Retries network errors and HTTP 429/502/503/504. Any other
 * non-OK status throws at once. Aborts are rethrown untouched. After the last attempt throws
 * an HttpError describing the final failure.
 */
export async function fetchWithRetry(urls: string[], init: RequestInit, opts: RetryOptions = {}): Promise<Response> {
  const f = opts.fetchImpl ?? fetch;
  const attempts = opts.attempts ?? 4;
  const base = opts.baseDelayMs ?? 1000;
  const sleep = opts.sleep ?? defaultSleep;
  let last = 'unknown error';
  let lastStatus: number | undefined;
  for (let i = 0; i < attempts; i++) {
    if (i > 0) {
      opts.onRetry?.({ attempt: i + 1, attempts, reason: last });
      await sleep(base * 2 ** (i - 1), init.signal ?? undefined);
    }
    try {
      const res = await f(urls[i % urls.length], init);
      if (res.ok) return res;
      lastStatus = res.status;
      last = `HTTP ${res.status}`;
      if (!RETRY_STATUSES.has(res.status)) throw new HttpError(last, res.status);
    } catch (e) {
      if (e instanceof HttpError) throw e;
      if (init.signal?.aborted || (e as Error)?.name === 'AbortError') throw e;
      lastStatus = undefined;
      last = 'network error: ' + ((e as Error)?.message ?? String(e));
    }
  }
  throw new HttpError(`${last} after ${attempts} tries`, lastStatus);
}
