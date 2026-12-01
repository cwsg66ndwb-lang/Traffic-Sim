import { describe, it, expect } from 'vitest';
import fixture from './fixtures/lebanon-crashes.json';
import {
  buildCrashesUrl, CRASHES_URL, fetchTdotCrashes, featuresToCrashes, mapSeverity, observationYears, parseCrashesFile,
  type CrashRecord,
} from '../src/data/crashes';

const bbox = { south: 36.2, west: -86.3, north: 36.21, east: -86.29 };
const fast = { baseDelayMs: 0, sleep: async () => {} };

const feat = (props: Record<string, unknown>, c: [number, number] = [-86.29, 36.2]) => ({
  type: 'Feature', properties: props, geometry: { type: 'Point', coordinates: c },
});

function seqFetch(steps: Array<{ status: number; body?: unknown }>) {
  const urls: string[] = [];
  const impl = (async (u: string) => {
    urls.push(String(u));
    const s = steps[Math.min(urls.length - 1, steps.length - 1)];
    return { ok: s.status === 200, status: s.status, json: async () => s.body } as Response;
  }) as unknown as typeof fetch;
  return { impl, urls };
}

describe('mapSeverity', () => {
  it('maps TDOT strings and words', () => {
    expect(mapSeverity('Prop Damage (over)')).toBe('pdo');
    expect(mapSeverity('Prop Damage (under)')).toBe('pdo');
    expect(mapSeverity('Possible Injury')).toBe('possible');
    expect(mapSeverity('Suspected Minor Injury')).toBe('minor');
    expect(mapSeverity('Suspected Serious Injury')).toBe('serious');
    expect(mapSeverity('Fatal')).toBe('fatal');
    expect(mapSeverity('weird')).toBe('pdo');
    expect(mapSeverity(undefined)).toBe('pdo');
  });
});

describe('buildCrashesUrl', () => {
  it('targets the crash service with the expected query', () => {
    const u = new URL(buildCrashesUrl(bbox, 2000));
    expect(u.origin + u.pathname).toBe(CRASHES_URL);
    expect(u.searchParams.get('resultOffset')).toBe('2000');
    expect(u.searchParams.get('resultRecordCount')).toBe('2000');
    expect(u.searchParams.get('orderByFields')).toBe('OBJECTID');
    expect(u.searchParams.get('outFields')).toBe('DATEOFCRAS,TIMEOFCRAS,TYPEOFCRAS,TOTALVEHIC,MANNEROFCO,RELATIONTO,LIGHTCONDI,WEATHERCON');
    expect(u.searchParams.get('f')).toBe('geojson');
  });
});

describe('featuresToCrashes', () => {
  it('converts the real fixture', () => {
    const recs = featuresToCrashes((fixture as any).features);
    expect(recs.length).toBe((fixture as any).features.length);
    expect(recs.length).toBeGreaterThan(100);
    expect(recs.some((r) => r.severity === 'fatal')).toBe(true);
    expect(recs.some((r) => r.junction)).toBe(true);
    expect(recs.some((r) => !r.junction)).toBe(true);
    for (const r of recs) {
      expect(r.lng).toBeLessThan(-86);
      expect(r.vehicles).toBeGreaterThanOrEqual(1);
      expect(r.date).toBeGreaterThan(1.6e12);
    }
    expect(recs.some((r) => r.light === 'day')).toBe(true);
    expect(recs.some((r) => r.light === 'dark')).toBe(true);
    expect(recs.some((r) => r.weather === 'clear')).toBe(true);
    expect(recs.some((r) => r.weather === 'rain')).toBe(true);
    expect(recs.some((r) => r.weather === undefined)).toBe(true); // '--' in the data
  });
  it('reads light and weather from properties, case insensitive, unknowns undefined', () => {
    const [a, b, c] = featuresToCrashes([
      feat({ LIGHTCONDI: 'Dark-Lighted', WEATHERCON: 'Rain' }),
      feat({ lightcondi: 'Dusk', weathercon: '11' }),
      feat({ LIGHTCONDI: '--', WEATHERCON: 'OTHER' }),
    ]);
    expect([a.light, a.weather]).toEqual(['dark', 'rain']);
    expect([b.light, b.weather]).toEqual(['dawn_dusk', undefined]);
    expect([c.light, c.weather]).toEqual([undefined, undefined]);
  });
  it('sets junction, time and vehicles from properties', () => {
    const [a, b, c, d] = featuresToCrashes([
      feat({ RELATIONTO: 'INTERSECTION', TIMEOFCRAS: 843, TOTALVEHIC: 3, DATEOFCRAS: 1688342400000 }),
      feat({ RELATIONTO: 'NON_JUNCTION', TIMEOFCRAS: 0 }),
      feat({ RELATIONTO: '--' }),
      feat({ RELATIONTO: 'INTERSECTION RELATED', TIMEOFCRAS: 2359 }),
    ]);
    expect(a.junction).toBe(true);
    expect(a.time).toBe(8 * 60 + 43);
    expect(a.vehicles).toBe(3);
    expect(b.junction).toBe(false);
    expect(b.time).toBeUndefined();
    expect(b.vehicles).toBe(2);
    expect(c.junction).toBe(false);
    expect(d.junction).toBe(true);
    expect(d.time).toBe(23 * 60 + 59);
  });
  it('skips features without a point', () => {
    expect(featuresToCrashes([{ properties: {} }, { geometry: { type: 'LineString', coordinates: [] } }, feat({}, [500, 0])])).toEqual([]);
  });
});

describe('fetchTdotCrashes', () => {
  it('pages until exceededTransferLimit is false and retries a 502', async () => {
    const page1 = { features: [feat({ TYPEOFCRAS: 'Fatal' })], exceededTransferLimit: true };
    const page2 = { features: [feat({ TYPEOFCRAS: 'Possible Injury' })], properties: { exceededTransferLimit: false } };
    const { impl, urls } = seqFetch([{ status: 502 }, { status: 200, body: page1 }, { status: 200, body: page2 }]);
    const retries: string[] = [];
    const recs = await fetchTdotCrashes(bbox, impl, undefined, { ...fast, onRetry: (i) => retries.push(i.reason) });
    expect(urls).toHaveLength(3);
    expect(retries).toEqual(['HTTP 502']);
    expect(new URL(urls[2]).searchParams.get('resultOffset')).toBe('2000');
    expect(recs.map((r) => r.severity)).toEqual(['fatal', 'possible']);
  });
  it('reports truncation when the last allowed page still has more', async () => {
    let calls = 0;
    const impl = (async () => {
      calls++;
      return new Response(JSON.stringify({ features: [feat({})], exceededTransferLimit: true }), { status: 200 });
    }) as unknown as typeof fetch;
    const seen: number[] = [];
    const recs = await fetchTdotCrashes(bbox, impl, undefined, { ...fast, onTruncated: (n) => seen.push(n) });
    expect(calls).toBe(30);
    expect(seen).toEqual([30]);
    expect(recs).toHaveLength(30);
  });
  it('does not report truncation when the final page is complete', async () => {
    const impl = (async () => new Response(JSON.stringify({ features: [feat({})] }), { status: 200 })) as unknown as typeof fetch;
    const seen: number[] = [];
    await fetchTdotCrashes(bbox, impl, undefined, { ...fast, onTruncated: (n) => seen.push(n) });
    expect(seen).toEqual([]);
  });
  it('honours exceededTransferLimit inside properties', async () => {
    const { impl, urls } = seqFetch([
      { status: 200, body: { features: [feat({})], properties: { exceededTransferLimit: true } } },
      { status: 200, body: { features: [feat({})] } },
    ]);
    expect(await fetchTdotCrashes(bbox, impl)).toHaveLength(2);
    expect(urls).toHaveLength(2);
  });
  it('reports HTTP 400, ArcGIS errors and odd bodies', async () => {
    await expect(fetchTdotCrashes(bbox, seqFetch([{ status: 400 }]).impl, undefined, fast)).rejects.toThrow('TDOT crash service error 400');
    await expect(fetchTdotCrashes(bbox, seqFetch([{ status: 200, body: { error: { message: 'Invalid query', details: ['bad'] } } }]).impl)).rejects.toThrow('TDOT crash service error: Invalid query (bad)');
    await expect(fetchTdotCrashes(bbox, seqFetch([{ status: 200, body: { nope: 1 } }]).impl)).rejects.toThrow('Unexpected TDOT crash service response');
  });
  it('caps paging at 30 pages', async () => {
    const { impl, urls } = seqFetch([{ status: 200, body: { features: [feat({})], exceededTransferLimit: true } }]);
    await fetchTdotCrashes(bbox, impl);
    expect(urls).toHaveLength(30);
  });
});

describe('parseCrashesFile light and weather', () => {
  it('reads light and weather from CSV and GeoJSON, any column case', () => {
    const csv = parseCrashesFile('lat,lon,Light,Weather\n36.2,-86.3,Daylight,Snow\n36.21,-86.3,--,--\n');
    expect([csv[0].light, csv[0].weather]).toEqual(['day', 'snow']);
    expect([csv[1].light, csv[1].weather]).toEqual([undefined, undefined]);
    const gj = parseCrashesFile(JSON.stringify({ type: 'FeatureCollection', features: [feat({ Light: 'Dark-Not Lighted', Weather: 'Fog' })] }));
    expect([gj[0].light, gj[0].weather]).toEqual(['dark', 'fog']);
  });
});

describe('parseCrashesFile', () => {
  it('reads CSV and skips bad rows', () => {
    const recs = parseCrashesFile(
      'lat,lon,date,time,severity,vehicles,junction\n' +
      '36.2,-86.3,2022-05-01,08:30,fatal,1,true\n' +
      'x,-86.3,,,,,\n' +
      '36.21,-86.29,,1745,Possible Injury,,no\n' +
      '95,-86.3,,,,,\n',
    );
    expect(recs).toHaveLength(2);
    expect(recs[0]).toMatchObject({ severity: 'fatal', vehicles: 1, junction: true, time: 510 });
    expect(recs[0].date).toBe(Date.parse('2022-05-01'));
    expect(recs[1]).toMatchObject({ severity: 'possible', vehicles: 2, junction: false, time: 17 * 60 + 45 });
  });
  it('accepts lng as the longitude header and defaults severity', () => {
    const recs = parseCrashesFile('Lat,Lng\n36.2,-86.3\n');
    expect(recs).toEqual([{ lat: 36.2, lng: -86.3, severity: 'pdo', vehicles: 2, junction: false, date: undefined, time: undefined }]);
  });
  it('reads GeoJSON with case-insensitive properties', () => {
    const text = JSON.stringify({ type: 'FeatureCollection', features: [
      feat({ Severity: 'serious', Date: '2023-01-02T00:00:00Z', Time: '0715', Vehicles: 3, Junction: true }),
      feat({ TYPEOFCRAS: 'Fatal', DATEOFCRAS: 1688342400000, TOTALVEHIC: 1 }),
      { type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: [[0, 0], [1, 1]] } },
    ] });
    const recs = parseCrashesFile(text);
    expect(recs).toHaveLength(2);
    expect(recs[0]).toMatchObject({ severity: 'serious', time: 435, vehicles: 3, junction: true, date: Date.parse('2023-01-02T00:00:00Z') });
    expect(recs[1]).toMatchObject({ severity: 'fatal', date: 1688342400000, vehicles: 1 });
  });
  it('throws readable errors', () => {
    expect(() => parseCrashesFile('  ')).toThrow('empty');
    expect(() => parseCrashesFile('{oops')).toThrow('not valid GeoJSON');
    expect(() => parseCrashesFile('{"a":1}')).toThrow('FeatureCollection');
    expect(() => parseCrashesFile('a,b\n1,2')).toThrow('lat and lon');
    expect(() => parseCrashesFile('lat,lon\nx,y')).toThrow('No usable crashes');
    expect(() => parseCrashesFile('{"type":"FeatureCollection","features":[]}')).toThrow('No usable crashes');
  });
});

describe('observationYears', () => {
  const r = (date?: number): CrashRecord => ({ lng: 0, lat: 0, severity: 'pdo', vehicles: 2, junction: false, date });
  it('is the dated span, at least 1, default 1', () => {
    expect(observationYears([])).toBe(1);
    expect(observationYears([r(), r()])).toBe(1);
    expect(observationYears([r(Date.parse('2021-01-01')), r(Date.parse('2021-06-01'))])).toBe(1);
    const y = observationYears([r(Date.parse('2021-01-01')), r(Date.parse('2025-01-01')), r()]);
    expect(y).toBeGreaterThan(3.9);
    expect(y).toBeLessThan(4.1);
  });
});
