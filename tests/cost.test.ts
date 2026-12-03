import { describe, it, expect } from 'vitest';
import corridorJson from './fixtures/corridor.json';
import { buildCorridorQuery, parseCorridor, fetchCorridor, corridorPolylines, type Corridor, type CorridorResponse } from '../src/data/corridor';
import { OVERPASS_URLS } from '../src/data/overpass';
import { DEFAULT_UNITS, UNIT_INFO, UNIT_KEYS, estimateScenario, loadUnits, saveUnits, UNITS_STORAGE_KEY, type Units } from '../src/cost/estimate';
import { Editor } from '../src/edit/editor';
import type { LngLat, Network } from '../src/data/network';
import { haversine } from '../src/data/network';

const MILE = 1609.344;
const corridor = parseCorridor(corridorJson as unknown as CorridorResponse);

/** Two intersections 1 km apart on an existing east-west residential road at lat 40, far from the fixture. */
function baseNet(): Network {
  const mk = (id: number, lng: number, lat: number) => ({ id, lng, lat, control: 'none' as const, roundabout: false });
  const nodes = new Map([[1, mk(1, -75.0, 40.01)], [2, mk(2, -74.99, 40.01)], [3, mk(3, -74.99, 40.02)]]);
  const edge = (from: number, to: number, wayId: number) => {
    const a = nodes.get(from)!, b = nodes.get(to)!;
    const g: LngLat[] = [[a.lng, a.lat], [b.lng, b.lat]];
    return { id: `${wayId}:${from}>${to}`, from, to, wayId, highway: 'residential', length: haversine(g[0], g[1]), lanes: 1, speedLimit: 30, geometry: g };
  };
  return { nodes, edges: [edge(1, 2, 100), edge(2, 1, 100), edge(2, 3, 101), edge(3, 2, 101)] };
}
const addRoad = (points: LngLat[], lanes = 1, highway = 'residential') => ({ type: 'addRoad' as const, points, lanes, speed: 30, oneway: false, highway });
const est = (ed: Editor, s: Corridor | null = null, u: Units = DEFAULT_UNITS) => estimateScenario(ed.baseNet, ed.net, s, u, { log: ed.log });
const item = (e: ReturnType<typeof est>, key: string) => e.items.find((i) => i.key === key);

// A road through the fixture corridor, west of the base network: lat 39.9996 to 40.0040 along lon -75.0005.
const FIX_ROAD = [[-75.0005, 39.9996], [-75.0005, 40.004]] as LngLat[];

describe('corridor query and parsing', () => {
  it('builds around filters for every feature type', () => {
    const q = buildCorridorQuery([[[-75, 40], [-74.99, 40.01]]], 40);
    for (const f of ['way["building"]', 'waterway', 'river|stream|canal|drain|ditch', '"natural"="water"', '"landuse"="reservoir"', 'rail|light_rail|narrow_gauge|tram']) expect(q).toContain(f);
    expect(q).toContain('(around:40,40.000000,-75.000000,40.010000,-74.990000)');
    expect(q).toContain('out geom tags;');
  });
  it('uses one around per polyline', () => {
    const q = buildCorridorQuery([[[-75, 40], [-74.99, 40]], [[-74, 41], [-74, 41.01]]], 30);
    expect(q.match(/around:30,40\.0/g)).toHaveLength(5);
    expect(q.match(/around:30,41\.0/g)).toHaveLength(5);
  });
  it('skips tunnels, culverts, disused rail and ways without geometry', () => {
    expect(corridor.buildings.map((b) => b.id)).toEqual([9001, 9002]);
    expect(corridor.rails.map((r) => r.id)).toEqual([9301]);
    expect(corridor.waterLines.map((w) => w.id)).toEqual([9101, 9102, 9202]);
    expect(corridor.waterAreas.map((w) => w.id)).toEqual([9201]);
  });
  it('lists addRoad polylines only', () => {
    const ed = new Editor(baseNet());
    ed.apply(addRoad(FIX_ROAD));
    expect(corridorPolylines(ed.log)).toEqual([FIX_ROAD]);
  });
});

describe('structure geometry', () => {
  const ed = new Editor(baseNet());
  ed.apply(addRoad(FIX_ROAD));
  const e = est(ed, corridor);
  it('counts the building on the corridor once and not the far one', () => {
    expect(item(e, 'building')!.qty).toBe(1);
  });
  it('a stream is a culvert, a river is a bridge with deck area from width and span', () => {
    expect(item(e, 'culvert')!.qty).toBe(1); // stream 9101 only; 9202 is inside the lake; 9103 not parsed
    const lakeLen = haversine([-75.0005, 40.0015], [-75.0005, 40.0025]);
    const deck = 3.6 * 2 + 3; // two lanes (one each way)
    expect(Math.abs(item(e, 'bridge')!.qty - deck * (40 + lakeLen))).toBeLessThan(deck * 2.5); // lake length is sampled every 2 m
    expect(item(e, 'bridge')!.cost).toBeCloseTo(item(e, 'bridge')!.qty * DEFAULT_UNITS.bridgeM2, 3);
  });
  it('a lake crossing is a bridge of the crossed length, min 20 m', () => {
    const small: Corridor = { buildings: [], waterLines: [], rails: [], waterAreas: [{ id: 1, poly: [[-75.0006, 40.0020], [-75.0004, 40.0020], [-75.0004, 40.00205], [-75.0006, 40.00205]] }] };
    const e2 = est(ed, small);
    expect(item(e2, 'bridge')!.qty).toBeCloseTo(20 * (3.6 * 2 + 3), 3);
  });
  it('a rail line is an at-grade crossing and the tunnel one is ignored', () => {
    expect(item(e, 'rail')!.qty).toBe(1);
  });
  it('does not double count a stream inside a lake', () => {
    const only: Corridor = { ...corridor, buildings: [], rails: [], waterLines: corridor.waterLines.filter((w) => w.id === 9202) };
    const e2 = est(ed, only);
    expect(item(e2, 'culvert')).toBeUndefined();
  });
});

describe('estimateScenario', () => {
  const road = [[-75.002, 40.03], [-75.002, 40.04]] as LngLat[];
  it('empty scenario is zero', () => {
    const ed = new Editor(baseNet());
    const e = est(ed, null);
    expect(e.items).toEqual([]);
    expect(e.total).toBe(0);
    expect(e.warnings).toEqual([]);
  });
  it('lane-mile cost is lanes x length x rate, two-way counts both directions', () => {
    const ed = new Editor(baseNet());
    ed.apply(addRoad(road, 1, 'residential'));
    const e = est(ed, null);
    const len = haversine(road[0], road[1]);
    const it1 = item(e, 'road:residential')!;
    expect(it1.qty).toBeCloseTo((2 * len) / MILE, 6);
    expect(it1.cost).toBeCloseTo((2 * len / MILE) * DEFAULT_UNITS.laneMileResidential, 0);
  });
  it('uses the class rate', () => {
    const ed = new Editor(baseNet());
    ed.apply(addRoad(road, 2, 'primary'));
    const it1 = item(est(ed), 'road:primary')!;
    expect(it1.unitCost).toBe(DEFAULT_UNITS.laneMilePrimary);
    expect(it1.qty).toBeCloseTo((4 * haversine(road[0], road[1])) / MILE, 6);
  });
  it('total = subtotal x (1+design) x (1+contingency), with range', () => {
    const ed = new Editor(baseNet());
    ed.apply(addRoad(road));
    const e = est(ed);
    expect(e.total).toBeCloseTo(e.subtotal * 1.2 * 1.3, 4);
    expect(e.subtotal + e.designCost + e.contingencyCost).toBeCloseTo(e.total, 4);
    expect(e.low).toBeCloseTo(e.total * 0.7, 4);
    expect(e.high).toBeCloseTo(e.total * 1.5, 4);
  });
  it('counts a tie-in only where the new road meets an existing road', () => {
    const ed = new Editor(baseNet());
    ed.apply(addRoad(road));
    expect(item(est(ed), 'tiein')).toBeUndefined();
    const ed2 = new Editor(baseNet());
    ed2.apply(addRoad([[-74.99, 40.02], [-74.98, 40.03]])); // starts on existing node 3
    expect(item(est(ed2), 'tiein')!.qty).toBe(1);
  });
  it('counts a signal only when the control changed', () => {
    const ed = new Editor(baseNet());
    ed.apply({ type: 'setControl', nodeId: 2, control: 'signal' });
    expect(item(est(ed), 'signal')!.qty).toBe(1);
    ed.apply({ type: 'setControl', nodeId: 2, control: 'signal' });
    expect(item(est(ed), 'signal')!.qty).toBe(1);
    const b = baseNet(); b.nodes.get(2)!.control = 'signal';
    const ed2 = new Editor(b);
    ed2.apply({ type: 'setControl', nodeId: 2, control: 'signal' });
    expect(item(est(ed2), 'signal')).toBeUndefined();
  });
  it('right-of-way is reduced where the new road overlays an existing road', () => {
    const far = new Editor(baseNet());
    far.apply(addRoad([[-74.9975, 40.0], [-74.9975, 40.005]]));
    const farRow = item(est(far), 'row')!;
    expect(farRow.qty).toBeCloseTo(haversine([-74.9975, 40.0], [-74.9975, 40.005]) * (2 * 3.65 + 6), 0);
    // a road laid along the existing east-west road, offset 4 m, not touching its nodes
    const near = new Editor(baseNet());
    near.apply(addRoad([[-74.9975, 40.01004], [-74.9965, 40.01004]]));
    const e = est(near);
    const len = haversine([-74.9975, 40.01004], [-74.9965, 40.01004]);
    expect(item(e, 'row')?.qty ?? 0).toBeLessThan(len * 13.3 * 0.05);
  });
  it('removed section gives removal cost and maintenance saved', () => {
    const ed = new Editor(baseNet());
    ed.apply({ type: 'deleteSection', edgeIds: ['101:2>3', '101:3>2'] });
    const e = est(ed);
    const len = ed.baseNet.edges[2].length;
    const lm = (2 * len) / MILE;
    expect(e.removedLaneMiles).toBeCloseTo(lm, 6);
    expect(item(e, 'removal')!.cost).toBeCloseTo(lm * DEFAULT_UNITS.pavementRemovalLaneMile, 0);
    expect(item(e, 'removal')!.label).toMatch(/^Removed road/);
    expect(e.maintenanceSaved).toBeCloseTo(lm * DEFAULT_UNITS.maintenanceLaneMileYear, 3);
    expect(e.maintenanceDelta).toBeLessThan(0);
  });
  it('removing an added road does not credit a removal', () => {
    const ed = new Editor(baseNet());
    ed.apply(addRoad(road));
    ed.apply({ type: 'deleteRoad', wayId: -1 });
    const e = est(ed);
    expect(e.removedLaneMiles).toBe(0);
    expect(e.total).toBe(0);
  });
  it('editing a unit cost changes the total proportionally', () => {
    const ed = new Editor(baseNet());
    ed.apply(addRoad(road));
    const a = est(ed);
    const row = item(a, 'row')!.cost;
    const b = est(ed, null, { ...DEFAULT_UNITS, laneMileResidential: DEFAULT_UNITS.laneMileResidential * 2 });
    expect(b.subtotal - a.subtotal).toBeCloseTo(item(a, 'road:residential')!.cost, 3);
    expect(row).toBeGreaterThan(0);
    const c = est(ed, null, { ...DEFAULT_UNITS, laneMileResidential: 0, rowM2: 0 });
    expect(c.total).toBe(0);
  });
  it('structures null flags unchecked with a warning; checked clears it', () => {
    const ed = new Editor(baseNet());
    ed.apply(addRoad(road));
    const a = est(ed, null);
    expect(a.structuresChecked).toBe(false);
    expect(a.warnings.join(' ')).toMatch(/not checked/);
    const b = est(ed, { buildings: [], waterLines: [], waterAreas: [], rails: [] });
    expect(b.structuresChecked).toBe(true);
    expect(b.warnings.join(' ')).not.toMatch(/not checked/);
  });
  it('warns about unconnected crossings of existing roads without costing them', () => {
    const ed = new Editor(baseNet());
    ed.apply(addRoad([[-74.995, 40.009], [-74.995, 40.011]]));
    const e = est(ed);
    expect(e.warnings.join(' ')).toMatch(/crosses 1 existing road/);
    expect(item(e, 'tiein')).toBeUndefined();
  });
  it('lists the assumptions and labels every default a placeholder', () => {
    const e = est(new Editor(baseNet()));
    expect(e.assumptions.join(' ')).toMatch(/placeholder/i);
    expect(UNIT_KEYS.sort()).toEqual(Object.keys(UNIT_INFO).sort());
    for (const k of UNIT_KEYS) expect(UNIT_INFO[k].note).toMatch(/^Placeholder assumption/);
  });
});

describe('unit persistence', () => {
  const mem = () => { const m = new Map<string, string>(); return { m, getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => { m.set(k, v); }, removeItem: (k: string) => { m.delete(k); } }; };
  it('round trips changed units and resets', () => {
    const s = mem();
    expect(loadUnits(s)).toEqual(DEFAULT_UNITS);
    saveUnits(s, { ...DEFAULT_UNITS, signal: 123 });
    expect(JSON.parse(s.m.get(UNITS_STORAGE_KEY)!)).toEqual({ signal: 123 });
    expect(loadUnits(s).signal).toBe(123);
    saveUnits(s, DEFAULT_UNITS);
    expect(s.m.has(UNITS_STORAGE_KEY)).toBe(false);
  });
  it('ignores junk', () => {
    const s = mem();
    s.m.set(UNITS_STORAGE_KEY, JSON.stringify({ signal: -5, tieIn: 'x', bogus: 1, stopControl: 9 }));
    const u = loadUnits(s);
    expect(u.signal).toBe(DEFAULT_UNITS.signal);
    expect(u.tieIn).toBe(DEFAULT_UNITS.tieIn);
    expect(u.stopControl).toBe(9);
    s.m.set(UNITS_STORAGE_KEY, '{bad');
    expect(loadUnits(s)).toEqual(DEFAULT_UNITS);
  });
});

describe('fetchCorridor', () => {
  const opts = { sleep: async () => {} };
  const line: LngLat[] = [[-75, 40], [-75, 40.001]];
  it('falls back across mirrors, parses, and posts the query', async () => {
    const urls: string[] = []; let body = '';
    const impl = (async (u: string, init: RequestInit) => {
      urls.push(u); body = String(init.body);
      return urls.length < 3 ? new Response('', { status: 502 }) : new Response(JSON.stringify(corridorJson), { status: 200 });
    }) as unknown as typeof fetch;
    const c = await fetchCorridor([line], undefined, { ...opts, fetchImpl: impl });
    expect(urls).toEqual(OVERPASS_URLS);
    expect(decodeURIComponent(body)).toContain('out geom tags;');
    expect(c.buildings).toHaveLength(2);
  });
  it('gives a friendly error when every mirror fails', async () => {
    const impl = (async () => new Response('', { status: 502 })) as unknown as typeof fetch;
    await expect(fetchCorridor([line], undefined, { ...opts, fetchImpl: impl })).rejects.toThrow(/busy or unreachable/);
  });
  it('refuses corridors over 15 km without fetching', async () => {
    let called = 0;
    const impl = (async () => { called++; return new Response('{}'); }) as unknown as typeof fetch;
    await expect(fetchCorridor([[[-75, 40], [-75, 40.2]]], undefined, { ...opts, fetchImpl: impl })).rejects.toThrow(/15 km/);
    expect(called).toBe(0);
  });
});
