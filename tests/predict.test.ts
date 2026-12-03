import { describe, it, expect } from 'vitest';
import roads from './fixtures/lebanon-roads.json';
import { buildNetwork, haversine, type NetEdge, type Network, type LngLat } from '../src/data/network';
import type { OverpassResponse } from '../src/data/overpass';
import { applyOp, cloneNetwork } from '../src/edit/editor';
import { DEFAULT_TIMING } from '../src/sim/intersections';
import { predictFlow, LIVE_PREDICT } from '../src/sim/predict';
import { buildGraph } from '../src/sim/graph';
import { shortestPath } from '../src/sim/routing';
import { Sim } from '../src/sim/sim';
import { buildFlowGeoJSON } from '../src/map/flowpreview';
import { flowCardLines, verifyLine, FLOW_ASSUMPTIONS } from '../src/ui/flowpanel';

const state = () => ({ timing: { ...DEFAULT_TIMING } });
function edit(net: Network, op: Parameters<typeof applyOp>[1]): Network {
  const n = cloneNetwork(net);
  applyOp(n, op, { nextNode: -1, nextWay: -1 }, state());
  return n;
}
const addRoad = (points: LngLat[], lanes = 2, speed = 50) => ({ type: 'addRoad' as const, points, lanes, speed, oneway: false, highway: 'secondary' });

/** Build a network from node coordinates and undirected links (both directions). */
function build(coords: Record<number, LngLat>, links: [number, number, number?, number?][]): Network {
  const nodes = new Map(Object.entries(coords).map(([k, p]) => [Number(k), { id: Number(k), lng: p[0], lat: p[1], control: 'none' as const, roundabout: false }]));
  const edges: NetEdge[] = [];
  links.forEach(([a, b, lanes = 2, speed = 50], i) => {
    for (const [f, t] of [[a, b], [b, a]]) {
      edges.push({ id: `${i + 1}:${f}>${t}`, from: f, to: t, wayId: i + 1, highway: 'secondary', length: haversine(coords[f], coords[t]), lanes, speedLimit: speed, geometry: [coords[f], coords[t]] });
    }
  });
  return { nodes, edges };
}

// A U shaped road: 1 and 6 are 1.1 km apart but the only route between them is the 5.5 km arc 1-2-3-4-5-6.
const U: Record<number, LngLat> = { 1: [-86.3, 36.2], 2: [-86.3, 36.21], 3: [-86.3, 36.22], 4: [-86.29, 36.22], 5: [-86.29, 36.21], 6: [-86.29, 36.2] };
const arc: [number, number][] = [[1, 2], [2, 3], [3, 4], [4, 5], [5, 6]];
const uNet = () => build(U, arc);

describe('predictFlow', () => {
  it('a direct road across the U attracts the trips that used the arc', () => {
    const before = uNet();
    const after = edit(before, addRoad([U[1], U[6]]));
    const p = predictFlow(before, after, { pairs: 300 });
    expect(p.newEdges.length).toBe(2);
    expect(p.shareOnNew).toBeGreaterThan(0.05);
    expect(p.vehOnNew).toBeGreaterThan(0);
    expect(p.avgTripChangeSec).toBeLessThan(0);
    expect(p.vehHoursSavedPerHour).toBeGreaterThan(0);
    expect(p.routesChanged).toBeGreaterThan(0);
    expect(p.diverted.length).toBeGreaterThan(0);
    // Flow on the middle of the arc falls.
    expect(p.delta['3:3>4']).toBeLessThan(0);
    const top = p.diverted[0];
    expect(top.after.some((id) => p.newEdges.includes(id))).toBe(true);
    expect(top.timeSavedSec).toBeGreaterThan(0);
  });

  it('a dead end edit changes nothing', () => {
    const before = uNet();
    const after = edit(before, addRoad([U[3], [-86.3, 36.2205]]));
    const p = predictFlow(before, after, { pairs: 200 });
    expect(p.newEdges.length).toBe(2);
    expect(p.shareOnNew).toBe(0);
    expect(p.routesChanged).toBe(0);
    for (const d of Object.values(p.delta)) expect(Math.abs(d)).toBeLessThan(1e-6);
    expect(Math.abs(p.avgTripChangeSec)).toBeLessThan(1e-6);
  });

  it('heavy demand splits between a narrow new road and the old route', () => {
    const before = build(U, arc.map(([a, b]) => [a, b, 3, 50] as [number, number, number, number]));
    const heavy = { baseVehPerHour: 9000, level: 1 };
    const narrow = predictFlow(before, edit(before, addRoad([U[1], U[6]], 1)), { pairs: 300, demand: heavy });
    const wide = predictFlow(before, edit(before, addRoad([U[1], U[6]], 6)), { pairs: 300, demand: heavy });
    expect(narrow.method).toBe('msa');
    const onNew = (p: typeof narrow) => p.newEdges.reduce((s, id) => s + (p.flowAfter[id] ?? 0), 0);
    expect(onNew(narrow)).toBeGreaterThan(0);
    expect(onNew(narrow)).toBeLessThan(onNew(wide));
    // The old route still carries trips that would use the shortcut with unlimited capacity.
    expect(narrow.flowAfter['3:3>4'] ?? 0).toBeGreaterThan(wide.flowAfter['3:3>4'] ?? 0);
    expect(narrow.vehOnNew).toBeLessThan(wide.vehOnNew);
  });

  it('is deterministic and uses the same pairs for both networks', () => {
    const before = uNet();
    const after = edit(before, addRoad([U[1], U[6]]));
    const a = predictFlow(before, after, { seed: 7 });
    const b = predictFlow(before, after, { seed: 7 });
    expect(JSON.stringify(b)).toBe(JSON.stringify(a));
    const same = predictFlow(before, before, { seed: 7 });
    expect(same.routesChanged).toBe(0);
    expect(same.shareOnNew).toBe(0);
    expect(same.flowBefore).toEqual(same.flowAfter);
    expect(predictFlow(before, after, { seed: 8 }).odPairs).toBeGreaterThan(0);
  });

  it('conserves flow: one pair leaves its origin and arrives at its destination', () => {
    const before = uNet();
    const after = edit(before, addRoad([U[1], U[6]], 1));
    const p = predictFlow(before, after, { pairs: 1, demand: { baseVehPerHour: 2000, level: 1 } });
    expect(p.odPairs).toBe(1);
    for (const flow of [p.flowBefore, p.flowAfter]) {
      const bal = new Map<number, number>();
      const net = flow === p.flowBefore ? before : after;
      for (const e of net.edges) {
        const f = flow[e.id] ?? 0;
        bal.set(e.from, (bal.get(e.from) ?? 0) + f);
        bal.set(e.to, (bal.get(e.to) ?? 0) - f);
      }
      const v = [...bal.values()];
      expect(Math.max(...v)).toBeCloseTo(2000, 3);
      expect(Math.min(...v)).toBeCloseTo(-2000, 3);
      expect(v.filter((x) => Math.abs(x) > 1e-6).length).toBe(2);
    }
  });

  it('counts newly reachable pairs when a road joins two separate parts', () => {
    const coords: Record<number, LngLat> = { 1: [-86.3, 36.2], 2: [-86.3, 36.205], 3: [-86.28, 36.2], 4: [-86.28, 36.205] };
    const before = build(coords, [[1, 2], [3, 4]]);
    const after = edit(before, addRoad([coords[2], coords[4]]));
    const p = predictFlow(before, after, { pairs: 200 });
    expect(p.newlyReachable).toBeGreaterThan(0);
    expect(p.newlyUnreachable).toBe(0);
    expect(p.shareOnNew).toBeGreaterThan(0.2);
    expect(p.flowAfter['2:2>4']).toBeUndefined();
  });

  it('reports lost connections when a road is removed', () => {
    const before = uNet();
    const after = edit(before, { type: 'deleteRoad', wayId: 3 });
    const p = predictFlow(before, after, { pairs: 200 });
    expect(p.newlyUnreachable).toBeGreaterThan(0);
    expect(p.removedEdges.length).toBe(2);
  });
});

describe('predictFlow on the Lebanon fixture', () => {
  const net = buildNetwork(roads as unknown as OverpassResponse);

  /** Real node pairs 100 to 700 m apart that the road network does not connect (the fixture is fragmented). */
  function gapPairs(max: number): [number, number][] {
    const g = buildGraph(net);
    const ids = [...net.nodes.keys()].filter((id) => g.out.has(id) && g.inc.has(id));
    const found: [number, number][] = [];
    for (let i = 0; i < ids.length && found.length < max; i++) {
      for (let j = i + 1; j < ids.length && found.length < max; j++) {
        const a = net.nodes.get(ids[i])!, b = net.nodes.get(ids[j])!;
        const d = haversine([a.lng, a.lat], [b.lng, b.lat]);
        if (d < 100 || d > 700) continue;
        if (!shortestPath(g, ids[i], ids[j]) && !shortestPath(g, ids[j], ids[i])) found.push([ids[i], ids[j]]);
      }
    }
    return found;
  }

  it('a new link across a gap gets traffic and runs fast enough for a live preview', () => {
    // Try links across gaps in the road network and keep the link the demand model sends the most trips over.
    let best: { after: Network; p: ReturnType<typeof predictFlow>; ms: number } | null = null;
    for (const [a, b] of gapPairs(60)) {
      const pa = net.nodes.get(a)!, pb = net.nodes.get(b)!;
      const after = edit(net, addRoad([[pa.lng, pa.lat], [pb.lng, pb.lat]], 2, 50));
      const t0 = performance.now();
      const p = predictFlow(net, after);
      const ms = performance.now() - t0;
      if (!best || p.shareOnNew > best.p.shareOnNew) best = { after, p, ms };
    }
    expect(best).not.toBeNull();
    const { after, p, ms } = best!;
    console.log(`predictFlow on Lebanon fixture: ${ms.toFixed(0)} ms, ${net.edges.length} edges, ${p.odPairs} pairs, method ${p.method}, gap ${p.gap.toFixed(3)}, share on new ${(p.shareOnNew * 100).toFixed(1)}%`);
    expect(p.newEdges.length).toBeGreaterThan(0);
    expect(p.shareOnNew).toBeGreaterThan(0);
    expect(p.newlyReachable).toBeGreaterThan(0);
    expect(ms).toBeLessThan(2000);

    // The simulation agrees in direction: vehicles use the new road once it exists.
    const flowOn = (n: Network, ids: string[]) => {
      const sim = new Sim(n, { seed: 1 });
      const idx = ids.map((id) => sim.graph.edgeIndex.get(id)).filter((i): i is number => i !== undefined);
      let total = 0;
      for (let k = 0; k < 40; k++) { sim.run(Math.round(60 / sim.dt)); total += idx.reduce((s, i) => s + sim.metrics.flow(i), 0); }
      return total;
    };
    expect(flowOn(after, p.newEdges)).toBeGreaterThan(0);
  }, 60000);
});

describe('predictFlow run time', () => {
  it('stays interactive on a 30 by 30 grid (about 3,500 edges)', () => {
    const n = 30, coords: Record<number, LngLat> = {}, links: [number, number][] = [];
    const id = (i: number, j: number) => 1 + i * n + j;
    for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) {
      coords[id(i, j)] = [-86.3 + j * 0.0015, 36.2 + i * 0.0012];
      if (j + 1 < n) links.push([id(i, j), id(i, j + 1)]);
      if (i + 1 < n) links.push([id(i, j), id(i + 1, j)]);
    }
    const before = build(coords, links);
    const after = edit(before, addRoad([coords[id(2, 2)], coords[id(25, 26)]], 2, 80));
    const t0 = performance.now();
    const p = predictFlow(before, after);
    const ms = performance.now() - t0;
    console.log(`predictFlow on ${n}x${n} grid: ${ms.toFixed(0)} ms, ${before.edges.length} edges, ${p.odPairs} pairs, share on new ${(p.shareOnNew * 100).toFixed(1)}%`);
    expect(p.odPairs).toBe(400);
    expect(ms).toBeLessThan(5000);
    // The app uses the lighter live settings.
    const t1 = performance.now();
    const live = predictFlow(before, after, LIVE_PREDICT);
    console.log(`predictFlow live settings on the grid: ${(performance.now() - t1).toFixed(0)} ms, ${live.odPairs} pairs, share on new ${(live.shareOnNew * 100).toFixed(1)}%`);
    expect(live.shareOnNew).toBeGreaterThan(0);
  });
});

describe('flow preview builders', () => {
  const before = uNet();
  const after = edit(before, addRoad([U[1], U[6]]));
  const p = predictFlow(before, after, { pairs: 300 });

  it('builds delta, new road and route features', () => {
    const g = buildFlowGeoJSON(before, after, p);
    const signs = new Set(g.deltas.features.map((f) => f.properties.sign));
    expect(signs.has('more')).toBe(true);
    expect(signs.has('less')).toBe(true);
    expect(g.newRoads.features.length).toBe(2);
    for (const f of g.deltas.features) expect(f.properties.abs).toBeGreaterThan(0);
    const kinds = g.routes.features.map((f) => f.properties.kind);
    expect(kinds).toContain('before'); expect(kinds).toContain('after');
    expect(kinds.filter((k) => k === 'end').length).toBe(p.diverted.length);
    const afterLine = g.routes.features.find((f) => f.properties.kind === 'after')!;
    expect(afterLine.geometry.coordinates.length).toBeGreaterThan(1);
  });

  it('an edit with no effect gives empty layers, and a clear is just empty collections', () => {
    const same = predictFlow(before, before);
    const g = buildFlowGeoJSON(before, before, same);
    expect(g.deltas.features).toEqual([]);
    expect(g.routes.features).toEqual([]);
    expect(g.newRoads.features).toEqual([]);
  });

  it('draws removed roads from the before network', () => {
    const cut = edit(before, { type: 'deleteRoad', wayId: 3 });
    const g = buildFlowGeoJSON(before, cut, predictFlow(before, cut));
    expect(g.deltas.features.some((f) => String(f.properties.id).startsWith('3:') && f.properties.sign === 'less')).toBe(true);
  });

  it('says a pure removal removes road and how much traffic it carried', () => {
    const cut = edit(before, { type: 'deleteRoad', wayId: 3 });
    const pr = predictFlow(before, cut);
    const peak = Math.max(...pr.removedEdges.map((id) => pr.flowBefore[id] ?? 0));
    expect(peak).toBeGreaterThan(0);
    const first = flowCardLines(pr)[0];
    expect(first).toMatch(/^This edit removes road\./);
    expect(first).toContain(`up to ${Math.round(peak).toLocaleString('en-US')} veh/h`);
    const unused = { ...pr, flowBefore: {} };
    expect(flowCardLines(unused)[0]).toBe('This edit removes road. No sampled trips used it, so no traffic has to reroute.');
  });

  it('writes the result card and the assumptions with no em dashes', () => {
    const lines = flowCardLines(p);
    expect(lines[0]).toMatch(/^About \d[\d,]* veh\/h \(\d+% of trips\) would use the new road\./);
    expect(lines.join(' ')).toMatch(/routes diverted/);
    expect(flowCardLines(null)[0]).toMatch(/Make an edit/);
    expect(verifyLine({ avgSpeedKmh: 1.2, totalDelay: -120, completed: 3 }, p)).toMatch(/simulation shows less delay/);
    for (const t of [...lines, ...FLOW_ASSUMPTIONS]) expect(t).not.toContain('\u2014');
    expect(FLOW_ASSUMPTIONS.join(' ')).toMatch(/ASSUMED/);
  });
});

describe('predictFlow when a new road joins mid-way along an existing road', () => {
  it('does not report the split halves as new roads', () => {
    const before = uNet();
    // From the midpoint of edge 2-3 to the midpoint of edge 4-5, both ends snap onto existing roads and split them.
    const mid = (a: LngLat, b: LngLat): LngLat => [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
    const after = edit(before, addRoad([mid(U[2], U[3]), mid(U[4], U[5])]));
    expect(after.edges.some((e) => e.wayId === 2 && e.id !== '2:2>3' && e.id !== '2:3>2')).toBe(true); // really split
    const p = predictFlow(before, after, { pairs: 200 });
    // Only the new road (two directions) is new, and nothing of the old roads is removed.
    expect(p.newEdges.length).toBe(2);
    expect(p.newEdges.every((id) => id.startsWith('-1:'))).toBe(true);
    expect(p.removedEdges).toEqual([]);
    // No paired artefacts: split halves carry the parent's flow change, not the full flow.
    for (const id of Object.keys(p.delta)) {
      if (id.startsWith('2:') || id.startsWith('4:')) expect(Math.abs(p.delta[id])).toBeLessThan(p.demandVehPerHour);
    }
    expect(p.delta['2:2>3']).toBeUndefined();
    expect(p.vehOnNew).toBeLessThanOrEqual(p.demandVehPerHour);
    // Trips that merely pass along a split road are not diverted routes.
    const noEdit = predictFlow(before, edit(before, addRoad([mid(U[2], U[3]), [-86.2995, 36.225]])), { pairs: 200 });
    expect(noEdit.routesChanged).toBe(0);
    expect(noEdit.vehOnNew).toBe(0);
  });
});

describe('predictFlow split twice and one-way cases', () => {
  const mid = (a: LngLat, b: LngLat, f = 0.5): LngLat => [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f];

  it('a road cut twice by two new roads keeps every piece matched to its parent', () => {
    const before = uNet();
    let after = edit(before, addRoad([mid(U[2], U[3], 0.3), mid(U[4], U[5], 0.5)]));
    const second = cloneNetwork(after); // fresh ids so the two new roads do not collide
    applyOp(second, addRoad([mid(U[2], U[3], 0.7), mid(U[1], U[2], 0.5)]), { nextNode: -10, nextWay: -10 }, state());
    after = second;
    expect(after.edges.filter((e) => e.wayId === 2).length).toBeGreaterThan(4); // way 2 cut into three pieces per direction
    const p = predictFlow(before, after, { pairs: 200 });
    expect(p.newEdges.length).toBe(4);
    expect(p.newEdges.every((id) => /^-\d+:/.test(id))).toBe(true);
    expect(p.removedEdges).toEqual([]);
    expect(p.vehOnNew).toBeLessThanOrEqual(p.demandVehPerHour);
  });

  it('a one-way road is matched only in its own direction', () => {
    const before = uNet();
    const oneWay = cloneNetwork(before);
    oneWay.edges = oneWay.edges.filter((e) => !(e.wayId === 3 && e.from === 4)); // 3 to 4 only
    const after = edit(oneWay, addRoad([mid(U[3], U[4]), [-86.2995, 36.225]]));
    const p = predictFlow(oneWay, after, { pairs: 200 });
    expect(p.removedEdges).toEqual([]);
    expect(p.newEdges.every((id) => id.startsWith('-1:'))).toBe(true);
    expect(p.newEdges.length).toBe(2);
    expect(Object.keys(p.delta).some((id) => id.includes('3:4>3'))).toBe(false);
  });
});
