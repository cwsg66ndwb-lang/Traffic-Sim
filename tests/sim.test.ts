import { describe, it, expect } from 'vitest';
import { buildNetwork } from '../src/data/network';
import type { OverpassResponse } from '../src/data/overpass';
import { idmAccel, defaultIdm } from '../src/sim/idm';
import { mobil } from '../src/sim/lanes';
import { signalColor, DEFAULT_TIMING } from '../src/sim/intersections';
import { buildGraph } from '../src/sim/graph';
import { shortestPath } from '../src/sim/routing';
import { congestionLevel } from '../src/sim/metrics';
import { Sim } from '../src/sim/sim';
import { Demand } from '../src/sim/demand';
import { mulberry32 } from '../src/sim/rng';

function grid(n: number, tagsAt: (i: number, j: number) => Record<string, string> | undefined, wayTags: Record<string, string> = { highway: 'secondary' }): OverpassResponse {
  const els: any[] = [];
  const id = (i: number, j: number) => 1 + i * n + j;
  for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) els.push({ type: 'node', id: id(i, j), lat: 40 + i * 0.001, lon: -75 + j * 0.001, tags: tagsAt(i, j) });
  let w = 1000;
  for (let i = 0; i < n; i++) els.push({ type: 'way', id: w++, nodes: Array.from({ length: n }, (_, j) => id(i, j)), tags: wayTags });
  for (let j = 0; j < n; j++) els.push({ type: 'way', id: w++, nodes: Array.from({ length: n }, (_, i) => id(i, j)), tags: wayTags });
  return { elements: els } as OverpassResponse;
}

describe('IDM', () => {
  it('stops behind a stationary leader without overlap', () => {
    const p = defaultIdm(20);
    let pos = 0, speed = 20;
    const leaderPos = 150, len = 4.5, dt = 0.1;
    let minGap = Infinity;
    for (let i = 0; i < 1500; i++) {
      const a = idmAccel(p, speed, leaderPos - len - pos, 0);
      speed = Math.max(0, speed + a * dt);
      pos += speed * dt;
      minGap = Math.min(minGap, leaderPos - len - pos);
    }
    expect(minGap).toBeGreaterThan(0);
    expect(speed).toBeLessThan(0.05);
    expect(leaderPos - len - pos).toBeGreaterThan(1);
  });
  it('accelerates on a free road and brakes when the gap is small', () => {
    const p = defaultIdm(15);
    expect(idmAccel(p, 0, Infinity, 0)).toBeCloseTo(p.a);
    expect(idmAccel(p, 15, Infinity, 0)).toBeCloseTo(0);
    expect(idmAccel(p, 15, 5, 0)).toBeLessThan(-3);
  });
});

describe('MOBIL', () => {
  const base = { aCur: 0, aNew: 0, followerNewBefore: 0, followerNewAfter: 0, followerOldBefore: 0, followerOldAfter: 0 };
  it('changes lanes for a clear gain', () => expect(mobil({ ...base, aCur: -1, aNew: 1 })).toBe(true));
  it('refuses when the new follower would brake hard', () => expect(mobil({ ...base, aCur: -1, aNew: 1, followerNewAfter: -6 })).toBe(false));
  it('refuses a marginal gain', () => expect(mobil({ ...base, aCur: 0, aNew: 0.1 })).toBe(false));
});

describe('signals', () => {
  const t = DEFAULT_TIMING;
  const phase = t.green + t.yellow + t.allRed;
  it('cycles green, yellow, red for group 0 then group 1', () => {
    expect(signalColor(0, 0)).toBe('green');
    expect(signalColor(0, t.green + 1)).toBe('yellow');
    expect(signalColor(0, t.green + t.yellow + 0.5)).toBe('red');
    expect(signalColor(1, 1)).toBe('red');
    expect(signalColor(1, phase + 1)).toBe('green');
    expect(signalColor(0, 2 * phase + 1)).toBe('green');
  });
  it('never shows green to both groups', () => {
    for (let x = 0; x < 200; x += 0.5) {
      expect(signalColor(0, x) === 'green' && signalColor(1, x) === 'green').toBe(false);
    }
  });
});

describe('routing', () => {
  it('finds the shortest path by travel time', () => {
    const net = buildNetwork(grid(3, () => undefined));
    const g = buildGraph(net);
    const path = shortestPath(g, 1, 9)!;
    expect(path).toHaveLength(4);
    expect(g.edges[path[0]].from).toBe(1);
    expect(g.edges[path[3]].to).toBe(9);
  });
  it('prefers a faster longer road', () => {
    const data: OverpassResponse = { elements: [
      { type: 'node', id: 1, lat: 40, lon: -75 }, { type: 'node', id: 2, lat: 40, lon: -74.99 },
      { type: 'node', id: 3, lat: 40.002, lon: -74.995 },
      { type: 'way', id: 1, nodes: [1, 2], tags: { highway: 'living_street' } },
      { type: 'way', id: 2, nodes: [1, 3, 2], tags: { highway: 'primary' } },
    ] } as any;
    const g = buildGraph(buildNetwork(data));
    const path = shortestPath(g, 1, 2)!;
    expect(path.map((i) => g.edges[i].wayId)).toEqual([2, 2]);
  });
  it('returns null when unreachable', () => {
    const net = buildNetwork(grid(2, () => undefined, { highway: 'secondary', oneway: 'yes' }));
    const g = buildGraph(net);
    expect(shortestPath(g, 4, 1)).toBeNull();
  });
});

describe('congestion thresholds', () => {
  it('maps ratio to color', () => {
    expect(congestionLevel(0.9)).toBe('green');
    expect(congestionLevel(0.71)).toBe('green');
    expect(congestionLevel(0.7)).toBe('yellow');
    expect(congestionLevel(0.4)).toBe('yellow');
    expect(congestionLevel(0.39)).toBe('red');
    expect(congestionLevel(0)).toBe('red');
  });
});

describe('demand', () => {
  it('scales spawn count with the traffic level', () => {
    const net = buildNetwork(grid(3, () => undefined));
    const g = buildGraph(net);
    const count = (level: number) => {
      const d = new Demand(net, g, mulberry32(1), { level });
      let n = 0;
      for (let i = 0; i < 3000; i++) n += d.spawnCount(0.2);
      return n;
    };
    expect(count(2)).toBeGreaterThan(count(1) * 1.9);
    expect(count(0)).toBe(0);
  });
  it('uses AADT counts as origin weights', () => {
    const net = buildNetwork(grid(3, () => undefined));
    const g = buildGraph(net);
    const aadt: Record<string, number> = {};
    for (const e of g.edges) aadt[e.id] = e.from === 1 ? 50000 : 10;
    const d = new Demand(net, g, mulberry32(3), { aadt, edgeBoost: 1 });
    const route = d.pickTrip();
    expect(route).not.toBeNull();
  });
});

function checkNoOverlap(sim: Sim): number {
  let bad = 0;
  for (const el of sim.lanes) for (const lane of el) {
    for (let i = 1; i < lane.length; i++) {
      if (lane[i - 1].pos - lane[i - 1].len - lane[i].pos < -0.001) bad++;
    }
  }
  return bad;
}

describe('headless simulation', () => {
  const makeNet = () => buildNetwork(grid(4, (i, j) => (i > 0 && i < 3 && j > 0 && j < 3 ? { highway: 'traffic_signals' } : undefined), { highway: 'secondary', lanes: '4' }));

  it('runs a grid with no collisions and completes trips', () => {
    const sim = new Sim(makeNet(), { seed: 7, level: 1 });
    let collisions = 0;
    for (let i = 0; i < 3000; i++) { sim.step(); collisions += checkNoOverlap(sim); }
    expect(collisions).toBe(0);
    expect(sim.spawned).toBeGreaterThan(20);
    expect(sim.stats().completed).toBeGreaterThan(10);
    for (const v of sim.vehicles()) expect(v.speed).toBeGreaterThanOrEqual(0);
  });

  it('is deterministic for a seed and resets cleanly', () => {
    const a = new Sim(makeNet(), { seed: 5 });
    const b = new Sim(makeNet(), { seed: 5 });
    a.run(1000); b.run(1000);
    expect(a.stats()).toEqual(b.stats());
    a.reset(); a.run(1000);
    expect(a.stats()).toEqual(b.stats());
  });

  it('pause stops advancing and speed multiplier scales steps', () => {
    const sim = new Sim(makeNet(), { seed: 1 });
    sim.setPaused(true);
    expect(sim.advance(1)).toBe(0);
    sim.setPaused(false);
    sim.setSpeed(4);
    expect(sim.advance(1)).toBe(20);
  });

  it('holds vehicles at a red signal', () => {
    const net = buildNetwork(grid(3, (i, j) => (i === 1 && j === 1 ? { highway: 'traffic_signals' } : undefined)));
    const sim = new Sim(net, { seed: 2, level: 1.5 });
    let maxStopped = 0;
    for (let i = 0; i < 2000; i++) {
      sim.step();
      let stopped = 0;
      for (const v of sim.vehicles()) if (v.speed < 0.1) stopped++;
      maxStopped = Math.max(maxStopped, stopped);
      expect(checkNoOverlap(sim)).toBe(0);
    }
    expect(maxStopped).toBeGreaterThan(0);
    expect(sim.stats().completed).toBeGreaterThan(0);
  });

  it('reports flow and congestion per edge', () => {
    const sim = new Sim(makeNet(), { seed: 3, level: 2 });
    sim.run(2000);
    const flows = sim.graph.edges.map((_, i) => sim.metrics.flow(i));
    expect(Math.max(...flows)).toBeGreaterThan(0);
    expect(sim.metrics.ratio.every((r) => r >= 0 && r <= 1)).toBe(true);
  });
});
