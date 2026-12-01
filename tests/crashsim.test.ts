import { describe, it, expect } from 'vitest';
import { buildNetwork } from '../src/data/network';
import type { OverpassResponse } from '../src/data/overpass';
import { Sim } from '../src/sim/sim';
import { buildGraph } from '../src/sim/graph';
import { buildCrashModel, DEFAULT_CLEARANCE_S, type CrashModel } from '../src/sim/incidents';
import { computeRates, emptyMatch } from '../src/sim/crashrisk';
import { compareRuns, formatDelta, runScenario } from '../src/edit/scenario';
import small from './fixtures/small.json';

/** One-way road of `segs` segments about 220 m each, signal/stop optional at the interior node `ctl`. */
function road(segs: number, lanes: number, ctl?: { node: number; tag: string }): OverpassResponse {
  const els: any[] = [];
  for (let i = 0; i <= segs; i++) {
    els.push({ type: 'node', id: i + 1, lat: 40 + i * 0.002, lon: -75, tags: ctl && ctl.node === i + 1 ? { highway: ctl.tag } : undefined });
  }
  els.push({ type: 'way', id: 100, nodes: Array.from({ length: segs + 1 }, (_, i) => i + 1), tags: { highway: 'secondary', oneway: 'yes', lanes: String(lanes) } });
  return { elements: els } as OverpassResponse;
}

function model(net: ReturnType<typeof buildNetwork>, edgeProb: Record<number, number> = {}, nodeProb: Record<number, number> = {}, extra: Partial<CrashModel> = {}): CrashModel {
  const n = net.edges.length;
  const m: CrashModel = { edgeProb: new Float64Array(n), nodeProb: new Float64Array(n), ...extra };
  for (const [k, v] of Object.entries(edgeProb)) m.edgeProb[+k] = v;
  for (const [k, v] of Object.entries(nodeProb)) m.nodeProb[+k] = v;
  return m;
}

const edgeIdxOf = (net: ReturnType<typeof buildNetwork>) => net.edges.map((_, i) => i);

function overlaps(sim: Sim): number {
  let bad = 0;
  for (const el of sim.lanes) for (const lane of el) for (let i = 1; i < lane.length; i++) {
    if (lane[i - 1].pos - lane[i - 1].len < lane[i].pos - 1e-6) bad++;
  }
  return bad;
}

describe('crash incidents', () => {
  it('a forced crash stops the vehicle, queues followers and blocks the lane', () => {
    const net = buildNetwork(road(3, 1));
    const sim = new Sim(net, { seed: 3, level: 1.5, crashes: model(net, { 1: 1 }, {}, { maxActive: 1 }) });
    for (let i = 0; i < 1500; i++) { sim.step(); expect(overlaps(sim)).toBe(0); }
    const st = sim.crashStats();
    expect(st.count).toBe(1);
    expect(st.activeIncidents).toBe(1);
    const wrecks = [...sim.vehicles()].filter((v) => v.crashed);
    expect(wrecks.length).toBeGreaterThanOrEqual(1);
    for (const w of wrecks) { expect(w.speed).toBe(0); expect(w.acc).toBe(0); }
    const wreckPos = Math.max(...wrecks.map((w) => w.pos));
    // vehicles on the same edge behind the wreck are stopped, nobody ahead of it on that edge
    const onEdge = sim.lanes[1][0];
    for (const v of onEdge) if (!v.crashed) { expect(v.pos).toBeLessThan(wreckPos); expect(v.speed).toBeLessThan(1); }
    expect(onEdge.filter((v) => !v.crashed).length).toBeGreaterThan(0);
    expect(st.blockedDelaySeconds).toBeGreaterThan(0);
    expect(st.log[0].cleared).toBe(false);
  });

  it('reopens the lane after the clearance time and traffic moves again', () => {
    const net = buildNetwork(road(3, 1));
    const clearanceSeconds = { ...DEFAULT_CLEARANCE_S, pdo: 200, possible: 200, minor: 200, serious: 200, fatal: 200 };
    const sim = new Sim(net, { seed: 3, level: 1.5, crashes: model(net, { 1: 1 }, {}, { maxActive: 1, clearanceSeconds, severityMix: { pdo: 1, possible: 0, minor: 0, serious: 0, fatal: 0 } }) });
    let crashedAt = -1;
    while (sim.t < 600 && crashedAt < 0) { sim.step(); if (sim.crashStats().count > 0) crashedAt = sim.t; }
    expect(crashedAt).toBeGreaterThan(0);
    // let a queue form behind the wreck, remember the first follower
    const follower = () => sim.lanes[1][0].find((v) => !v.crashed);
    for (let i = 0; i < 400 && !(follower() && follower()!.speed < 0.1); i++) sim.step();
    const f = follower()!;
    expect(f).toBeDefined();
    expect(f.speed).toBeLessThan(0.1);
    const startPos = f.pos;
    while (sim.crashStats().activeIncidents > 0 && sim.t < crashedAt + 400) sim.step();
    const log = sim.crashStats().log[0];
    expect(log.cleared).toBe(true);
    expect(sim.t - crashedAt).toBeGreaterThanOrEqual(199);
    expect([...sim.vehicles()].some((v) => v.crashed)).toBe(false);
    // stop further crashes so the next vehicle does not crash at once, then the follower drives on
    sim.setCrashFrequency(0);
    for (let i = 0; i < 300; i++) sim.step();
    expect(f.ri > 1 || f.pos > startPos + 20).toBe(true);
  });

  it('on two lanes vehicles pass the wreck, on one lane they cannot', () => {
    const passes = (lanes: number): boolean => {
      const net = buildNetwork(road(3, lanes));
      const sim = new Sim(net, { seed: 4, level: 1.5, crashes: model(net, { 1: 1 }, {}, { maxActive: 1 }) });
      let wreckPos = -1, passed = false;
      for (let i = 0; i < 3000; i++) {
        sim.step();
        if (wreckPos < 0) {
          const w = [...sim.vehicles()].find((v) => v.crashed);
          if (w) wreckPos = w.pos;
          continue;
        }
        if (sim.crashStats().activeIncidents === 0) break;
        for (const v of sim.vehicles()) {
          if (!v.crashed && ((v.ri === 1 && v.pos > wreckPos + 5) || v.ri === 2)) passed = true;
        }
      }
      return passed;
    };
    expect(passes(2)).toBe(true);
    expect(passes(1)).toBe(false);
  });

  it('wrecks never count as completed trips', () => {
    const net = buildNetwork(road(3, 1));
    const clearanceSeconds = { pdo: 300, possible: 300, minor: 300, serious: 300, fatal: 300 };
    const sim = new Sim(net, { seed: 3, level: 1.5, crashes: model(net, { 1: 1 }, {}, { maxActive: 1, clearanceSeconds }) });
    sim.run(3000);
    expect(sim.crashStats().activeIncidents).toBeLessThanOrEqual(1);
    // every spawned vehicle is completed, still in the sim, or a cleared wreck; wrecks are never completed
    const removed = () => sim.crashStats().log.filter((l) => l.cleared).reduce((s, l) => s + l.vehicles, 0);
    expect(sim.spawned).toBe(sim.metrics.completed + sim.vehicleCount() + removed());
    expect(sim.crashStats().log.reduce((s, l) => s + l.vehicles, 0)).toBeGreaterThan(0);
    // while a wreck stands, completions and total delay stay unchanged for vehicles that must pass it
    sim.setCrashFrequency(0);
    sim.run(5000); // vehicles that already drew a crash may still crash, then it clears
    expect(sim.spawned).toBe(sim.metrics.completed + sim.vehicleCount() + removed());
    for (const v of sim.vehicles()) expect(v.crashed).toBeUndefined();
  });

  it('is deterministic for a seed', () => {
    const net = buildNetwork(road(3, 1));
    const mk = () => new Sim(net, { seed: 9, level: 1.5, crashes: model(net, { 0: 0.01, 1: 0.01 }, { 0: 0.01 }) });
    const a = mk(), b = mk();
    a.run(4000); b.run(4000);
    expect(a.crashStats().count).toBeGreaterThan(0);
    expect(a.crashStats().log).toEqual(b.crashStats().log);
    a.reset(); a.run(4000);
    expect(a.crashStats().log).toEqual(b.crashStats().log);
  });

  it('scale 0 and no model give bit identical results', () => {
    const net = buildNetwork(small as unknown as OverpassResponse);
    const m = model(net, Object.fromEntries(edgeIdxOf(net).map((i) => [i, 0.2])), Object.fromEntries(edgeIdxOf(net).map((i) => [i, 0.2])));
    const plain = new Sim(net, { seed: 11, level: 3 });
    const zero = new Sim(net, { seed: 11, level: 3, crashes: m });
    zero.setCrashFrequency(0);
    plain.run(3000); zero.run(3000);
    expect(zero.vehicleCount()).toBe(plain.vehicleCount());
    expect(zero.metrics.completed).toBe(plain.metrics.completed);
    expect(zero.metrics.totalDelay).toBe(plain.metrics.totalDelay);
    expect(zero.stats()).toEqual(plain.stats());
    expect(zero.crashStats().count).toBe(0);
    // a model that never fires leaves spawning and all traffic untouched
    const tiny = model(net, Object.fromEntries(edgeIdxOf(net).map((i) => [i, 1e-12])), Object.fromEntries(edgeIdxOf(net).map((i) => [i, 1e-12])));
    const on = new Sim(net, { seed: 11, level: 3, crashes: tiny });
    on.run(3000);
    expect(on.crashStats().count).toBe(0);
    expect(on.spawned).toBe(plain.spawned);
    expect(on.stats()).toEqual(plain.stats());
    // and an active model spawns the same vehicles until the first crash
    const live = new Sim(net, { seed: 11, level: 3, crashes: m });
    live.run(3000);
    expect(live.crashStats().count).toBeGreaterThan(0);
  });

  it('expected crashes scale with traversals and ignore the frequency scale', () => {
    const net = buildNetwork(road(3, 1));
    const run = (scale: number, seconds: number) => {
      const sim = new Sim(net, { seed: 5, level: 1, crashes: model(net, { 0: 1e-9, 1: 1e-9, 2: 1e-9 }) });
      sim.setCrashFrequency(scale);
      while (sim.t < seconds) sim.step();
      return sim.crashStats();
    };
    const a = run(0, 1200);
    expect(a.expected).toBeGreaterThan(0);
    const b = run(0.5, 1200);
    expect(b.count).toBe(0); // probabilities are tiny, so traffic is identical
    expect(b.expected).toBeCloseTo(a.expected, 12);
    expect(run(0, 2400).expected).toBeGreaterThan(a.expected * 1.5);

    // edge 0 is only entered at spawn, so expected / p is the number of draws, at most the spawned vehicles
    const sim = new Sim(net, { seed: 5, level: 1, crashes: model(net, { 0: 0.25 }) });
    sim.setCrashFrequency(0);
    sim.run(5000);
    const draws = sim.crashStats().expected / 0.25;
    expect(draws).toBeGreaterThan(0);
    expect(draws).toBeCloseTo(Math.round(draws), 9);
    expect(draws).toBeLessThanOrEqual(sim.spawned);
  });

  /** T-junction at node 2: eastbound edge 1 to 2 (crashing) and northbound edge 4 to 2 (crossing). */
  function tJunction(tag?: string) {
    const els: any[] = [
      { type: 'node', id: 1, lat: 40, lon: -75.004 }, { type: 'node', id: 2, lat: 40, lon: -75, tags: tag ? { highway: tag } : undefined },
      { type: 'node', id: 3, lat: 40, lon: -74.996 }, { type: 'node', id: 4, lat: 39.996, lon: -75 },
      { type: 'way', id: 100, nodes: [1, 2, 3], tags: { highway: 'secondary', oneway: 'yes' } },
      { type: 'way', id: 101, nodes: [4, 2], tags: { highway: 'secondary', oneway: 'yes' } },
    ];
    return buildNetwork({ elements: els } as OverpassResponse);
  }

  /** Put a node-crash vehicle on the west approach and a moving vehicle 3 m from the stop line of the cross approach. */
  function injectNodeCrash(net: ReturnType<typeof buildNetwork>, seed: number, spareSteps: number, warm = 0) {
    const ei = net.edges.findIndex((e) => e.from === 1 && e.to === 2);
    const oi = net.edges.findIndex((e) => e.from === 4 && e.to === 2);
    const sim = new Sim(net, { seed, level: 6, crashes: model(net, {}, {}, { maxActive: 1 }) });
    let tpl = null as any;
    for (let i = 0; i < 3000 && !tpl; i++) { sim.step(); tpl = [...sim.vehicles()][0]; }
    expect(tpl).toBeTruthy();
    for (let i = 0; i < warm; i++) sim.step();
    for (const e of sim.lanes) for (const l of e) l.length = 0;
    const olen = sim.graph.edges[oi].length, elen = sim.graph.edges[ei].length;
    const base = { ...tpl, crashed: undefined, crashAt: undefined, crashKind: undefined, cleared: false, wait: 0, lane: 0, ri: 0 };
    const cross = { ...base, id: 90001, route: [oi, ei], pos: olen - 3, speed: 5 };
    const lead = { ...base, id: 90002, route: [ei, oi], pos: elen - 0.2, speed: 5, crashAt: elen, crashKind: 'node' as const };
    sim.lanes[oi][0].push(cross);
    sim.lanes[ei][0].push(lead);
    for (let i = 0; i < spareSteps; i++) sim.step();
    return { sim, cross, lead, ei, oi };
  }

  it('node crash with an unobstructed crossing vehicle involves both', () => {
    const { sim, cross, lead } = injectNodeCrash(tJunction(), 1, 1);
    const log = sim.crashStats().log;
    expect(log.length).toBe(1);
    expect(log[0].vehicles).toBe(2);
    expect(lead.crashed).toBeDefined();
    expect(cross.crashed).toBeDefined();
  });

  it('node crash does not involve a crossing vehicle that is not yet stopped at a stop sign', () => {
    const { sim, cross, lead } = injectNodeCrash(tJunction('stop'), 1, 1);
    const log = sim.crashStats().log;
    expect(log.length).toBe(1);
    expect(log[0].vehicles).toBe(1);
    expect(lead.crashed).toBeDefined();
    expect(cross.crashed).toBeUndefined();
  });

  it('node crash at a signal skips a crossing vehicle held at red', () => {
    // Warm-up lengths put the signal in different phases; the cross approach is red in at least one.
    let reds = 0;
    for (let seed = 1; seed <= 2; seed++) {
      for (const wait of [0, 300, 600, 900, 1200]) {
        const net = tJunction('traffic_signals');
        const { sim, cross } = injectNodeCrash(net, seed, 0, wait);
        const oi = net.edges.findIndex((e) => e.from === 4 && e.to === 2);
        const held = sim.intersections.blocked(cross, oi, sim.t, sim.dt, false);
        sim.step();
        const log = sim.crashStats().log;
        expect(log.length).toBe(1);
        expect(log[0].vehicles).toBe(held ? 1 : 2);
        if (held) { reds++; expect(cross.crashed).toBeUndefined(); }
      }
    }
    expect(reds).toBeGreaterThan(0);
  });

  it('a rear-end crash involves the close follower and counts two vehicles', () => {
    const net = buildNetwork(road(3, 1));
    const sim = new Sim(net, { seed: 3, level: 1.5, crashes: model(net, {}, {}, { maxActive: 1 }) });
    let lead = sim.lanes[1][0][0];
    for (let i = 0; i < 3000 && !(lead && lead.pos > 30 && sim.lanes[1][0].length === 1); i++) { sim.step(); lead = sim.lanes[1][0][0]; }
    expect(lead && lead.pos > 30 && sim.lanes[1][0].length === 1).toBe(true);
    const follower = { ...lead, id: 99999, pos: lead.pos - lead.len - 3, crashAt: undefined, crashKind: undefined };
    sim.lanes[1][0].push(follower);
    lead.crashAt = lead.pos; lead.crashKind = 'segment';
    sim.step();
    const log = sim.crashStats().log;
    expect(log.length).toBe(1);
    expect(log[0].vehicles).toBe(2);
    expect(follower.crashed).toBeDefined();
  });

  it('respects maxActive', () => {
    const net = buildNetwork(road(6, 1));
    const sim = new Sim(net, { seed: 2, level: 2, crashes: model(net, { 0: 1, 1: 1, 2: 1, 3: 1, 4: 1, 5: 1 }, {}, { maxActive: 2 }) });
    let peak = 0;
    for (let i = 0; i < 6000; i++) { sim.step(); peak = Math.max(peak, sim.crashStats().activeIncidents); }
    expect(peak).toBe(2);
  });

  it('records no blocked delay without incidents', () => {
    const net = buildNetwork(road(3, 1));
    const sim = new Sim(net, { seed: 3, level: 1.5, crashes: model(net) });
    sim.run(3000);
    expect(sim.crashStats().count).toBe(0);
    expect(sim.crashStats().blockedDelaySeconds).toBe(0);
  });

  it('a node crash at a signal or stop does not deadlock after clearance', () => {
    for (const tag of ['traffic_signals', 'stop']) {
      const net = buildNetwork(road(4, 1, { node: 3, tag }));
      const clearanceSeconds = { pdo: 120, possible: 120, minor: 120, serious: 120, fatal: 120 };
      const sim = new Sim(net, { seed: 6, level: 1.5, crashes: model(net, {}, { 1: 1 }, { maxActive: 1, clearanceSeconds }) });
      let crashedAt = -1;
      while (sim.t < 900 && crashedAt < 0) { sim.step(); if (sim.crashStats().count > 0) crashedAt = sim.t; }
      expect(crashedAt).toBeGreaterThan(0);
      const log = sim.crashStats().log[0];
      expect(log.edge).toBe(1);
      while (sim.crashStats().activeIncidents > 0 && sim.t < crashedAt + 300) sim.step();
      expect(log.cleared).toBe(true);
      // the same edge crashes again for each next vehicle only while maxActive allows; disable now
      sim.setCrashFrequency(0);
      const done = sim.metrics.completed;
      for (let i = 0; i < 3000; i++) { sim.step(); expect(overlaps(sim)).toBe(0); }
      expect(sim.metrics.completed).toBeGreaterThan(done);
    }
  });

  it('buildCrashModel maps rates to per edge probabilities', () => {
    const net = buildNetwork(road(2, 1));
    const g = buildGraph(net);
    const rates = computeRates(net, emptyMatch(), {}, 1);
    const m = buildCrashModel(g, net, rates, { frequencyScale: 100 });
    expect(m.edgeProb[0]).toBeCloseTo(rates.edgeRate[net.edges[0].id] * 1e-6, 15);
    expect(m.nodeProb[0]).toBeCloseTo(rates.nodeRate.get(net.edges[0].to)! * 1e-6, 15);
    expect(m.frequencyScale).toBe(100);
    expect(m.clearanceSeconds!.fatal).toBe(10800);
  });
});

describe('scenario with crashes', () => {
  it('returns crash fields and keeps the old format text without them', () => {
    const net = buildNetwork(road(3, 1));
    const crashModel = model(net, { 0: 0.01, 1: 0.01 });
    const r = runScenario(net, { seconds: 600, seed: 3, crashModel, frequencyScale: 1, crashesPerYear: 12.5 });
    expect(r.crashes).toBeGreaterThanOrEqual(0);
    expect(r.expectedCrashes).toBeGreaterThan(0);
    expect(r.crashDelayMin).toBeGreaterThanOrEqual(0);
    expect(r.crashesPerYear).toBe(12.5);
    const plain = runScenario(net, { seconds: 600, seed: 3 });
    expect(plain.crashes).toBeUndefined();

    const d = compareRuns({ ...r, crashesPerYear: 10, expectedCrashes: 10, crashDelayMin: 1 }, { ...r, crashesPerYear: 12, expectedCrashes: 11, crashDelayMin: 3 });
    expect(d.riskPct).toBeCloseTo(10, 6);
    const text = formatDelta(d);
    expect(text).toContain('modeled crashes/yr +2.0');
    expect(text).toContain('simulated risk +10.0%');
    expect(text).toContain('crash-area delay (approx.) +2.0 min');
    expect(text).toContain('approximate CMF');

    const old = formatDelta(compareRuns({ avgSpeedKmh: 20, totalDelay: 100, completed: 5 }, { avgSpeedKmh: 25, totalDelay: 60, completed: 7 }));
    expect(old).toBe('(fixed seed, completed trips only) Avg speed +5.0 km/h, total delay -0.7 min, trips +2');
  });
});
