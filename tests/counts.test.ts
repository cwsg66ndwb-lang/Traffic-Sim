import { describe, it, expect } from 'vitest';
import lines from './fixtures/lebanon-traffic-lines.json';
import roads from './fixtures/lebanon-roads.json';
import { buildNetwork } from '../src/data/network';
import type { OverpassResponse } from '../src/data/overpass';
import { buildTrafficLinesUrl, fetchTdotCounts, parseCountsFile, featuresToSegments, type CountSegment } from '../src/data/tdot';
import { matchCounts, fillEstimates, defaultAadt } from '../src/sim/counts';
import { buildGraph } from '../src/sim/graph';
import { Demand } from '../src/sim/demand';
import { mulberry32 } from '../src/sim/rng';

const fast = { baseDelayMs: 0, sleep: async () => {} };
const bbox = { south: 36.2, west: -86.3, north: 36.21, east: -86.29 };

function stubFetch(pages: unknown[], status = 200): { impl: typeof fetch; urls: string[] } {
  const urls: string[] = [];
  let i = 0;
  const impl = (async (url: string) => {
    urls.push(String(url));
    const body = pages[Math.min(i++, pages.length - 1)];
    return { ok: status === 200, status, json: async () => body } as Response;
  }) as unknown as typeof fetch;
  return { impl, urls };
}

const feat = (aadt: number, coords: number[][], extra: Record<string, unknown> = {}) => ({
  type: 'Feature', properties: { AADT: aadt, AADTYEAR: '2025', ...extra }, geometry: { type: 'LineString', coordinates: coords },
});

describe('TDOT loader', () => {
  it('builds the Traffic_Lines query URL', () => {
    const u = new URL(buildTrafficLinesUrl(bbox, 2000));
    expect(u.pathname).toContain('/Traffic_Lines/FeatureServer/0/query');
    expect(u.searchParams.get('f')).toBe('geojson');
    expect(u.searchParams.get('outSR')).toBe('4326');
    expect(u.searchParams.get('inSR')).toBe('4326');
    expect(u.searchParams.get('resultOffset')).toBe('2000');
    expect(u.searchParams.get('resultRecordCount')).toBe('2000');
    expect(u.searchParams.get('outFields')).toContain('AADT_CODE');
    const [w, s, e, n] = u.searchParams.get('geometry')!.split(',').map(Number);
    expect(w).toBeLessThan(bbox.west); expect(s).toBeLessThan(bbox.south);
    expect(e).toBeGreaterThan(bbox.east); expect(n).toBeGreaterThan(bbox.north);
  });
  it('pages until exceededTransferLimit is false and handles MultiLineString', async () => {
    const multi = { type: 'Feature', properties: { AADT: 900 }, geometry: { type: 'MultiLineString', coordinates: [[[-86.3, 36.2], [-86.299, 36.2]], [[-86.298, 36.2], [-86.297, 36.2]]] } };
    const { impl, urls } = stubFetch([
      { features: [feat(1000, [[-86.3, 36.2], [-86.29, 36.2]])], exceededTransferLimit: true },
      { features: [multi], exceededTransferLimit: false },
    ]);
    const segs = await fetchTdotCounts(bbox, impl);
    expect(urls).toHaveLength(2);
    expect(new URL(urls[1]).searchParams.get('resultOffset')).toBe('2000');
    expect(segs.map((s) => s.aadt)).toEqual([1000, 900, 900]);
  });
  it('reports HTTP and ArcGIS error bodies', async () => {
    await expect(fetchTdotCounts(bbox, stubFetch([{}], 503).impl, undefined, fast)).rejects.toThrow('error 503');
    await expect(fetchTdotCounts(bbox, stubFetch([{ error: { code: 400, message: 'Invalid query', details: ['bad'] } }]).impl)).rejects.toThrow('Invalid query');
    await expect(fetchTdotCounts(bbox, stubFetch([{ nope: 1 }]).impl)).rejects.toThrow('Unexpected');
  });
  it('caps paging when the service always claims more', async () => {
    const { impl, urls } = stubFetch([{ features: [feat(5, [[-86.3, 36.2], [-86.29, 36.2]])], exceededTransferLimit: true }]);
    await fetchTdotCounts(bbox, impl);
    expect(urls.length).toBeLessThanOrEqual(10);
  });
  it('marks measured segments from AADT_CODE or TN_TIMES_ID', () => {
    const s = featuresToSegments([
      feat(100, [[0, 0], [0, 0.001]], { AADT_CODE: 1, TN_TIMES_ID: '95000032' }),
      feat(50, [[0, 0], [0, 0.001]], { AADT_CODE: 0, TN_TIMES_ID: null }),
    ]);
    expect(s.map((x) => x.counted)).toEqual([true, false]);
  });
});

describe('parseCountsFile', () => {
  it('reads GeoJSON with case-insensitive aadt and skips invalid ones', () => {
    const text = JSON.stringify({ type: 'FeatureCollection', features: [
      feat(1200, [[-86.3, 36.2], [-86.29, 36.2]]),
      { type: 'Feature', properties: { adt: '3,400' }, geometry: { type: 'LineString', coordinates: [[-86.3, 36.21], [-86.29, 36.21]] } },
      feat(0, [[-86.3, 36.22], [-86.29, 36.22]]),
      { type: 'Feature', properties: { aadt: 5 }, geometry: { type: 'LineString', coordinates: [[1, 2]] } },
    ] });
    const s = parseCountsFile(text);
    expect(s.map((x) => x.aadt)).toEqual([1200, 3400]);
  });
  it('reads CSV point counts with lon or lng', () => {
    const s = parseCountsFile('lat,lng,AADT,year\n36.2,-86.3,15000,2024\n36.21,-86.29,abc,2024\n36.22,-86.28,-5,2024\n95,-86.2,10,2024\n');
    expect(s).toHaveLength(1);
    expect(s[0]).toMatchObject({ aadt: 15000, year: '2024', coords: [[-86.3, 36.2]], counted: true });
    expect(parseCountsFile('Lat,Lon,Aadt\n36.2,-86.3,100')).toHaveLength(1);
  });
  it('rejects bad input', () => {
    expect(() => parseCountsFile('')).toThrow('empty');
    expect(() => parseCountsFile('{oops')).toThrow('not valid GeoJSON');
    expect(() => parseCountsFile('{"type":"Foo"}')).toThrow('FeatureCollection');
    expect(() => parseCountsFile('a,b\n1,2')).toThrow('header');
    expect(() => parseCountsFile('lat,lon,aadt\n36,-86,0')).toThrow('No usable');
    expect(() => parseCountsFile('{"type":"FeatureCollection","features":[]}')).toThrow('No usable');
  });
});

// Local helpers: roads at latitude 36.2 laid out west to east, one degree of lng is about 89.7 km.
const M = 1 / 110540; // degrees of latitude per meter
function wayNet(ways: { id: number; lat: number; tags: Record<string, string>; x0?: number; x1?: number }[]) {
  const els: any[] = [];
  let n = 1;
  for (const w of ways) {
    const a = n++, b = n++;
    els.push({ type: 'node', id: a, lat: w.lat, lon: -86.3 + (w.x0 ?? 0) });
    els.push({ type: 'node', id: b, lat: w.lat, lon: -86.3 + (w.x1 ?? 0.002) });
    els.push({ type: 'way', id: w.id, nodes: [a, b], tags: w.tags });
  }
  return buildNetwork({ elements: els } as OverpassResponse);
}
const seg = (aadt: number, lat: number, counted = true, x0 = 0, x1 = 0.002): CountSegment =>
  ({ aadt, counted, coords: [[-86.3 + x0, lat], [-86.3 + x1, lat]] });

describe('matchCounts', () => {
  const base = 36.2;
  it('matches the nearby parallel segment and splits two-way AADT', () => {
    const net = wayNet([{ id: 1, lat: base, tags: { highway: 'primary' } }]);
    const r = matchCounts(net, [seg(8000, base + 8 * M)]);
    expect(r.total).toBe(2);
    expect(r.matched).toBe(2);
    expect(Object.values(r.aadt)).toEqual([4000, 4000]);
  });
  it('reports DOT estimates in aadt but not in counted', () => {
    const net = wayNet([{ id: 1, lat: base, tags: { highway: 'primary' } }]);
    const est = matchCounts(net, [seg(8000, base, false)]);
    expect(est.matched).toBe(2);
    expect(Object.keys(est.counted)).toEqual([]);
    const meas = matchCounts(net, [seg(8000, base, true)]);
    expect(Object.values(meas.counted)).toEqual([4000, 4000]);
  });
  it('gives one-way edges the full AADT', () => {
    const net = wayNet([{ id: 1, lat: base, tags: { highway: 'primary', oneway: 'yes' } }]);
    expect(matchCounts(net, [seg(8000, base)]).aadt['1:1>2']).toBe(8000);
  });
  it('rejects perpendicular and distant segments', () => {
    const net = wayNet([{ id: 1, lat: base, tags: { highway: 'primary' } }]);
    const cross: CountSegment = { aadt: 9000, counted: true, coords: [[-86.299, base - 50 * M], [-86.299, base + 50 * M]] };
    expect(matchCounts(net, [cross]).matched).toBe(0);
    expect(matchCounts(net, [seg(9000, base + 60 * M)]).matched).toBe(0);
    expect(matchCounts(net, [seg(9000, base + 60 * M)], { maxDist: 80 }).matched).toBe(2);
  });
  it('prefers measured segments on near ties', () => {
    const net = wayNet([{ id: 1, lat: base, tags: { highway: 'primary', oneway: 'yes' } }]);
    const r = matchCounts(net, [seg(100, base + 2 * M, false), seg(7000, base + 4 * M, true)]);
    expect(r.aadt['1:1>2']).toBe(7000);
    const far = matchCounts(net, [seg(100, base + 1 * M, false), seg(7000, base + 15 * M, true)]);
    expect(far.aadt['1:1>2']).toBe(100);
  });
  it('assigns point counts to the nearest edge only', () => {
    const net = wayNet([{ id: 1, lat: base, tags: { highway: 'primary' } }, { id: 2, lat: base + 200 * M, tags: { highway: 'primary' } }]);
    const r = matchCounts(net, [{ aadt: 6000, counted: true, coords: [[-86.299, base + 5 * M]] }]);
    expect(Object.keys(r.aadt).sort()).toEqual(['1:1>2', '1:2>1']);
    expect(r.aadt['1:1>2']).toBe(3000);
  });
  it('matches a majority of primary/secondary/tertiary edges on the Lebanon fixture', () => {
    const net = buildNetwork(roads as OverpassResponse);
    const segs = featuresToSegments((lines as any).features);
    expect(segs.length).toBeGreaterThan(30);
    const r = matchCounts(net, segs);
    const major = net.edges.filter((e) => ['primary', 'secondary', 'tertiary'].includes(e.highway));
    expect(major.length).toBeGreaterThan(20);
    const hit = major.filter((e) => r.aadt[e.id] !== undefined).length;
    expect(hit / major.length).toBeGreaterThan(0.5);
    expect(r.matched).toBeLessThanOrEqual(r.total);
    expect(r.total).toBe(net.edges.length);
  });
});

describe('fillEstimates', () => {
  it('uses class medians, then defaults, and counts measured edges', () => {
    const net = wayNet([
      { id: 1, lat: 36.2, tags: { highway: 'primary' } },
      { id: 2, lat: 36.201, tags: { highway: 'primary' } },
      { id: 3, lat: 36.202, tags: { highway: 'primary' } },
      { id: 4, lat: 36.203, tags: { highway: 'residential' } },
      { id: 5, lat: 36.204, tags: { highway: 'tertiary', oneway: 'yes' } },
      { id: 6, lat: 36.205, tags: { highway: 'primary_link', oneway: 'yes' } },
    ]);
    const f = fillEstimates(net, { '1:1>2': 3000, '2:3>4': 5000, '2:4>3': 5000 });
    expect(f.measured).toBe(3);
    expect(f.estimated).toBe(net.edges.length - 3);
    expect(f.aadt['3:5>6']).toBe(5000); // median of 3000, 5000, 5000
    expect(f.aadt['4:7>8']).toBe(defaultAadt('residential') / 2);
    expect(f.aadt['5:9>10']).toBe(2500); // one-way keeps the full default
    expect(f.aadt['6:11>12']).toBe(Math.round(0.3 * 12000));
    expect(Object.keys(f.aadt)).toHaveLength(net.edges.length);
  });
});

describe('Demand with counts', () => {
  it('weights origins by matched AADT', () => {
    // A star: hub 1, a primary spur to node 2 and a residential spur to node 3, both two-way.
    const els: any[] = [
      { type: 'node', id: 1, lat: 36.2, lon: -86.3 },
      { type: 'node', id: 2, lat: 36.2, lon: -86.299 },
      { type: 'node', id: 3, lat: 36.2, lon: -86.301 },
      { type: 'way', id: 10, nodes: [1, 2], tags: { highway: 'primary' } },
      { type: 'way', id: 11, nodes: [1, 3], tags: { highway: 'residential' } },
    ];
    const net = buildNetwork({ elements: els } as OverpassResponse);
    const g = buildGraph(net);
    const m = matchCounts(net, [
      { aadt: 20000, counted: true, coords: [[-86.3, 36.2], [-86.299, 36.2]] },
      { aadt: 400, counted: true, coords: [[-86.3, 36.2], [-86.301, 36.2]] },
    ]);
    const filled = fillEstimates(net, m.aadt);
    const d = new Demand(net, g, mulberry32(5), { aadt: filled.aadt, edgeBoost: 1 });
    const hits = new Map<number, number>();
    for (let i = 0; i < 400; i++) {
      const r = d.pickTrip();
      if (!r) continue;
      const o = g.edges[r[0]].from;
      hits.set(o, (hits.get(o) ?? 0) + 1);
    }
    expect(hits.get(2) ?? 0).toBeGreaterThan((hits.get(3) ?? 0) * 3);
  });
  it('falls back to the default table for edges missing from a partial map', () => {
    const els: any[] = [
      { type: 'node', id: 1, lat: 36.2, lon: -86.3 }, { type: 'node', id: 2, lat: 36.2, lon: -86.299 },
      { type: 'way', id: 10, nodes: [1, 2], tags: { highway: 'primary' } },
    ];
    const net = buildNetwork({ elements: els } as OverpassResponse);
    const d = new Demand(net, buildGraph(net), mulberry32(1), { aadt: {}, edgeBoost: 1 });
    expect(d.pickTrip()).not.toBeNull();
  });
});
