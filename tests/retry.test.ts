import { describe, it, expect } from 'vitest';
import { fetchWithRetry } from '../src/data/http';
import { fetchRoads, OVERPASS_URLS } from '../src/data/overpass';
import { fetchTdotCounts } from '../src/data/tdot';

const bbox = { south: 36.2, west: -86.3, north: 36.202, east: -86.298 };
const slept: number[] = [];
const opts = { sleep: async (ms: number) => { slept.push(ms); } };
const ok = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
const status = (n: number) => new Response('', { status: n });

function seq(steps: Array<Response | Error>) {
  const urls: string[] = [];
  const impl = (async (u: string) => {
    urls.push(u);
    const s = steps[Math.min(urls.length - 1, steps.length - 1)];
    if (s instanceof Error) throw s;
    return s.clone();
  }) as unknown as typeof fetch;
  return { impl, urls };
}

describe('fetchWithRetry', () => {
  it('retries 502 with doubling backoff then succeeds', async () => {
    slept.length = 0;
    const { impl, urls } = seq([status(502), status(503), ok({})]);
    const reasons: string[] = [];
    const r = await fetchWithRetry(['a'], {}, { ...opts, fetchImpl: impl, baseDelayMs: 100, onRetry: (i) => reasons.push(i.reason) });
    expect(r.ok).toBe(true);
    expect(urls).toHaveLength(3);
    expect(slept).toEqual([100, 200]);
    expect(reasons).toEqual(['HTTP 502', 'HTTP 503']);
  });
  it('retries network errors', async () => {
    const { impl, urls } = seq([new TypeError('Load failed'), ok({})]);
    await fetchWithRetry(['a'], {}, { ...opts, fetchImpl: impl });
    expect(urls).toHaveLength(2);
  });
  it('does not retry a 400', async () => {
    const { impl, urls } = seq([status(400)]);
    await expect(fetchWithRetry(['a'], {}, { ...opts, fetchImpl: impl })).rejects.toThrow('HTTP 400');
    expect(urls).toHaveLength(1);
  });
  it('gives up after the attempt limit', async () => {
    const { impl, urls } = seq([status(502)]);
    await expect(fetchWithRetry(['a'], {}, { ...opts, fetchImpl: impl, attempts: 3 })).rejects.toThrow('HTTP 502 after 3 tries');
    expect(urls).toHaveLength(3);
  });
  it('does not retry aborts', async () => {
    const ctl = new AbortController(); ctl.abort();
    const { impl, urls } = seq([new DOMException('x', 'AbortError')]);
    await expect(fetchWithRetry(['a'], { signal: ctl.signal }, { ...opts, fetchImpl: impl })).rejects.toThrow();
    expect(urls).toHaveLength(1);
  });
});

describe('fetchRoads fallback', () => {
  it('falls back across mirrors', async () => {
    const { impl, urls } = seq([status(502), status(504), ok({ elements: [] })]);
    const r = await fetchRoads(bbox, undefined, { ...opts, fetchImpl: impl });
    expect(r.elements).toEqual([]);
    expect(urls).toEqual(OVERPASS_URLS);
  });
  it('shows a friendly message when every mirror fails', async () => {
    const { impl } = seq([status(502)]);
    await expect(fetchRoads(bbox, undefined, { ...opts, fetchImpl: impl })).rejects.toThrow(/busy or unreachable/);
  });
});

describe('fetchTdotCounts retry', () => {
  it('retries a 502 then succeeds', async () => {
    const { impl, urls } = seq([status(502), ok({ features: [] })]);
    expect(await fetchTdotCounts(bbox, impl, undefined, opts)).toEqual([]);
    expect(urls).toHaveLength(2);
  });
});
