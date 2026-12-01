import { describe, it, expect } from 'vitest';
import { buildNetwork, type Network } from '../src/data/network';
import type { OverpassResponse } from '../src/data/overpass';
import { calibrate, fitStats, observedHourly, BUSY_HOUR, AVERAGE_HOUR, SCALE_CLAMP, BASE_TOTAL_CLAMP, BIAS_TOTAL_CLAMP } from '../src/sim/calibrate';
import { Sim } from '../src/sim/sim';
import { Demand } from '../src/sim/demand';
import { buildGraph } from '../src/sim/graph';
import { mulberry32 } from '../src/sim/rng';
import roads from './fixtures/lebanon-roads.json';
import lines from './fixtures/lebanon-traffic-lines.json';
import { featuresToSegments } from '../src/data/tdot';
import { matchCounts } from '../src/sim/counts';
import { runScenario } from '../src/edit/scenario';

function grid(n: number): OverpassResponse {
  const els: any[] = [];
  const id = (i: number, j: number) => 1 + i * n + j;
  for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) els.push({ type: 'node', id: id(i, j), lat: 40 + i * 0.001, lon: -75 + j * 0.001 });
  let w = 1000;
  for (let i = 0; i < n; i++) els.push({ type: 'way', id: w++, nodes: Array.from({ length: n }, (_, j) => id(i, j)), tags: { highway: 'secondary' } });
  for (let j = 0; j < n; j++) els.push({ type: 'way', id: w++, nodes: Array.from({ length: n }, (_, i) => id(i, j)), tags: { highway: 'secondary' } });
  return { elements: els } as OverpassResponse;
}

const net: Network = buildNetwork(grid(4));
// Hand-set per-direction AADT on a few edges: a busy middle row and a quiet column.
const measured: Record<string, number> = {};
net.edges.forEach((e, i) => { if (i % 5 === 0) measured[e.id] = i % 10 === 0 ? 9000 : 2500; });
const fast = { rounds: 2, warmup: 120, window: 300 } as const;

describe('fitStats', () => {
  it('is neutral with no pairs and perfect with equal pairs', () => {
    expect(fitStats([]).n).toBe(0);
    expect(fitStats([]).ratio).toBe(1);
    const f = fitStats([{ sim: 100, obs: 100 }, { sim: 300, obs: 300 }]);
    expect(f.mape).toBe(0); expect(f.within25).toBe(1); expect(f.r2).toBeCloseTo(1); expect(f.ratio).toBe(1);
  });
  it('computes mape, share within 25 percent and ratio', () => {
    const f = fitStats([{ sim: 150, obs: 100 }, { sim: 110, obs: 100 }]);
    expect(f.mape).toBeCloseTo(0.3);
    expect(f.within25).toBe(0.5);
    expect(f.ratio).toBeCloseTo(1.3);
  });
  it('converts AADT to hourly with a factor', () => {
    expect(observedHourly({ a: 24000 }, AVERAGE_HOUR).a).toBeCloseTo(1000);
    expect(observedHourly({ a: 10000 }).a).toBeCloseTo(10000 * BUSY_HOUR);
  });
  it('pins the busy-hour factor at 9 percent of AADT', () => {
    expect(BUSY_HOUR).toBe(0.09);
    expect(observedHourly({ a: 10000 }).a).toBeCloseTo(900);
  });
});

describe('calibrate', () => {
  it('is neutral without measured edges', () => {
    const r = calibrate(net, {}, { baseVehPerHour: 777 });
    expect(r.baseVehPerHour).toBe(777);
    expect(r.nodeBias.size).toBe(0);
    expect(r.before.n).toBe(0); expect(r.after.n).toBe(0);
  });

  it('improves the fit and is deterministic', () => {
    const a = calibrate(net, measured, fast);
    const b = calibrate(net, measured, fast);
    expect(a.after.mape).toBeLessThanOrEqual(a.before.mape);
    expect(Math.abs(Math.log(a.after.ratio))).toBeLessThanOrEqual(Math.abs(Math.log(a.before.ratio)) + 1e-9);
    expect(a.after.n).toBe(Object.keys(measured).length);
    expect(b.baseVehPerHour).toBe(a.baseVehPerHour);
    expect([...b.nodeBias]).toEqual([...a.nodeBias]);
    expect(b.after).toEqual(a.after);
  }, 60000);

  it('uses the 9 percent busy hour by default', () => {
    const a = calibrate(net, measured, fast);
    const b = calibrate(net, measured, { ...fast, hourFactor: 0.09 });
    const c = calibrate(net, measured, { ...fast, hourFactor: 0.2 });
    expect(b.after).toEqual(a.after);
    expect(c.before.ratio).not.toBeCloseTo(a.before.ratio, 3);
  }, 60000);

  it('respects clamps', () => {
    const huge: Record<string, number> = {};
    for (const e of net.edges) huge[e.id] = 5e6;
    const r = calibrate(net, huge, { ...fast, baseVehPerHour: 1000 });
    // two rounds of at most SCALE_CLAMP[1] each, and never beyond the overall bound
    expect(r.baseVehPerHour).toBeLessThanOrEqual(1000 * Math.min(SCALE_CLAMP[1] ** 2, BASE_TOTAL_CLAMP[1]) + 1e-6);
    expect(r.baseVehPerHour).toBeGreaterThan(1000);
    for (const v of r.nodeBias.values()) {
      expect(v).toBeLessThanOrEqual(BIAS_TOTAL_CLAMP[1]);
      expect(v).toBeGreaterThanOrEqual(BIAS_TOTAL_CLAMP[0]);
    }
  }, 60000);
});

describe('calibrated demand options persist', () => {
  const bias = new Map<number, number>([[1, 3]]);
  const aadt: Record<string, number> = {};
  for (const e of net.edges) aadt[e.id] = 1000;

  it('Demand.weight applies nodeBias', () => {
    const g = buildGraph(net);
    const plain = new Demand(net, g, mulberry32(1), { aadt });
    const biased = new Demand(net, g, mulberry32(1), { aadt, nodeBias: new Map([[6, 0]]) });
    // zero bias removes a node from the samplers
    expect((biased as any).origins.nodes).not.toContain(6);
    expect((plain as any).origins.nodes).toContain(6);
  });

  it('Sim.reset keeps aadt, baseVehPerHour and nodeBias', () => {
    const sim = new Sim(net, { aadt, baseVehPerHour: 555, nodeBias: bias });
    sim.run(20);
    sim.reset();
    expect(sim.demand.opts.aadt).toBe(aadt);
    expect(sim.demand.opts.baseVehPerHour).toBe(555);
    expect(sim.demand.opts.nodeBias).toBe(bias);
  });

  it('runScenario uses the calibrated demand', () => {
    const lo = runScenario(net, { seconds: 120, baseVehPerHour: 100 });
    const hi = runScenario(net, { seconds: 120, baseVehPerHour: 3000, aadt, nodeBias: bias });
    expect(hi.completed).toBeGreaterThan(lo.completed);
  });
});

/**
 * The Lebanon roads fixture is synthetic (FEAT-001: Overpass was down) and its ways do not share
 * nodes, so snap nodes within 5 m together and keep the largest connected component.
 */
function lebanonNetwork(): Network {
  const els = (roads as any).elements as any[];
  const nodes = els.filter((e) => e.type === 'node');
  const k = Math.cos((36.2 * Math.PI) / 180);
  const canon = new Map<number, number>();
  for (let i = 0; i < nodes.length; i++) {
    if (canon.has(nodes[i].id)) continue;
    canon.set(nodes[i].id, nodes[i].id);
    for (let j = i + 1; j < nodes.length; j++) {
      if (canon.has(nodes[j].id)) continue;
      const dx = (nodes[i].lon - nodes[j].lon) * 111320 * k, dy = (nodes[i].lat - nodes[j].lat) * 110540;
      if (Math.hypot(dx, dy) < 5) canon.set(nodes[j].id, nodes[i].id);
    }
  }
  const ways = els.filter((e) => e.type === 'way')
    .map((w) => ({ ...w, nodes: w.nodes.map((n: number) => canon.get(n)!).filter((n: number, i: number, a: number[]) => i === 0 || a[i - 1] !== n) }))
    .filter((w) => w.nodes.length > 1);
  const adj = new Map<number, number[]>();
  const link = (a: number, b: number) => { if (!adj.has(a)) adj.set(a, []); adj.get(a)!.push(b); };
  for (const w of ways) for (let i = 0; i + 1 < w.nodes.length; i++) { link(w.nodes[i], w.nodes[i + 1]); link(w.nodes[i + 1], w.nodes[i]); }
  let best = new Set<number>();
  const seen = new Set<number>();
  for (const s of adj.keys()) {
    if (seen.has(s)) continue;
    const comp = new Set([s]); const st = [s]; seen.add(s);
    while (st.length) for (const y of adj.get(st.pop()!)!) if (!seen.has(y)) { seen.add(y); comp.add(y); st.push(y); }
    if (comp.size > best.size) best = comp;
  }
  const keep = ways.filter((w) => best.has(w.nodes[0]));
  return buildNetwork({ elements: [...nodes.filter((n) => best.has(n.id) && canon.get(n.id) === n.id), ...keep] } as OverpassResponse);
}

describe('Lebanon fixture', () => {
  it('calibration reduces volume error without worsening MAPE', () => {
    const lnet = lebanonNetwork();
    const m = matchCounts(lnet, featuresToSegments((lines as any).features));
    const r = calibrate(lnet, m.aadt);
    expect(r.before.n).toBeGreaterThan(10);
    expect(r.after.mape).toBeLessThanOrEqual(r.before.mape);
    expect(Math.abs(Math.log(r.after.ratio))).toBeLessThan(Math.abs(Math.log(r.before.ratio)));
  }, 120000);
});
