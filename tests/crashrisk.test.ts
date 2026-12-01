import { describe, it, expect } from 'vitest';
import roads from './fixtures/lebanon-roads.json';
import crashFixture from './fixtures/lebanon-crashes.json';
import { buildNetwork, type NetEdge, type NetNode, type Network, type Control } from '../src/data/network';
import type { OverpassResponse } from '../src/data/overpass';
import { featuresToCrashes, type CrashRecord } from '../src/data/crashes';
import { fillEstimates } from '../src/sim/counts';
import {
  adjustRatesForEdits, CMFS, cmfForNodeChange, cmfForSpeedChange, computeRates, describeCmfs, emptyMatch, exposureMvm,
  expectedCrashesPerYear, matchCrashes, PRIOR_EDGE_RATE, PRIOR_NODE_RATE, severityDistribution, DEFAULT_SEVERITY_MIX,
  type CrashMatch,
} from '../src/sim/crashrisk';

const M_LAT = 1 / 110540; // degrees per meter north
// Two nodes 200 m apart on the equator-ish: use lat 0 so lng scale is 1/111320 per meter.
const M_LNG = 1 / 111320;

function node(id: number, xMeters: number, control: Control = 'none', roundabout = false): NetNode {
  return { id, lng: xMeters * M_LNG, lat: 0, control, roundabout };
}
function edge(wayId: number, from: number, to: number, nodes: Map<number, NetNode>, highway = 'primary', speedLimit = 50): NetEdge {
  const a = nodes.get(from)!, b = nodes.get(to)!;
  return { id: `${wayId}:${from}>${to}`, from, to, wayId, highway, length: Math.abs(b.lng - a.lng) / M_LNG, lanes: 1, speedLimit, geometry: [[a.lng, a.lat], [b.lng, b.lat]] };
}
function twoWay(control: Control = 'none'): Network {
  const nodes = new Map<number, NetNode>([[1, node(1, 0)], [2, node(2, 200, control)]]);
  return { nodes, edges: [edge(10, 1, 2, nodes), edge(10, 2, 1, nodes)] };
}
const crash = (xMeters: number, yMeters: number, junction = false, severity: CrashRecord['severity'] = 'pdo'): CrashRecord => ({
  lng: xMeters * M_LNG, lat: yMeters * M_LAT, severity, vehicles: 2, junction,
});

describe('matchCrashes', () => {
  it('assigns non-junction crashes to the nearest edge and splits twins', () => {
    const net = twoWay();
    const m = matchCrashes(net, [crash(100, 5), crash(90, -5)]);
    expect(m.matched).toBe(2);
    expect(m.unmatched).toBe(0);
    expect(m.edgeCount['10:1>2']).toBe(1);
    expect(m.edgeCount['10:2>1']).toBe(1);
    expect(m.nodeCount.size).toBe(0);
  });
  it('gives one-way edges the whole crash', () => {
    const nodes = new Map<number, NetNode>([[1, node(1, 0)], [2, node(2, 200)]]);
    const net: Network = { nodes, edges: [edge(10, 1, 2, nodes)] };
    expect(matchCrashes(net, [crash(100, 3)]).edgeCount['10:1>2']).toBe(1);
  });
  it('assigns junction crashes to the nearest node within 40 m, else to the edge', () => {
    const net = twoWay('signal');
    const m = matchCrashes(net, [crash(190, 10, true), crash(100, 5, true)], {});
    expect(m.nodeCount.get(2)).toBe(1);
    expect(m.edgeCount['10:1>2']).toBe(0.5);
    expect(m.matched).toBe(2);
  });
  it('leaves far crashes unmatched and counts severities of matched ones', () => {
    const net = twoWay();
    const m = matchCrashes(net, [crash(100, 200), crash(100, 10, false, 'fatal'), crash(50, -2, false, 'minor')]);
    expect(m.unmatched).toBe(1);
    expect(m.total).toBe(3);
    expect(m.severityMix).toEqual({ pdo: 0, possible: 0, minor: 1, serious: 0, fatal: 1 });
  });
  it('is fast for thousands of crashes on the Lebanon fixture', () => {
    const net = buildNetwork(roads as unknown as OverpassResponse);
    const base = featuresToCrashes((crashFixture as any).features);
    const many: CrashRecord[] = [];
    for (let i = 0; i < 5000; i++) {
      const b = base[i % base.length];
      many.push({ ...b, lng: b.lng + ((i * 7) % 11) * 1e-5, lat: b.lat + ((i * 3) % 13) * 1e-5 });
    }
    const t0 = performance.now();
    const m = matchCrashes(net, many);
    const aadt = fillEstimates(net, {}).aadt;
    const rates = computeRates(net, m, aadt, 4);
    expect(performance.now() - t0).toBeLessThan(2000);
    expect(m.matched + m.unmatched).toBe(5000);
    for (const e of net.edges) {
      expect(Number.isFinite(rates.edgeRate[e.id])).toBe(true);
      expect(rates.edgeRate[e.id]).toBeGreaterThanOrEqual(0);
    }
    for (const n of net.nodes.values()) {
      const r = rates.nodeRate.get(n.id)!;
      expect(Number.isFinite(r)).toBe(true);
      expect(r).toBeGreaterThanOrEqual(0);
    }
  });
  it('matches some of the real fixture to the real network', () => {
    const net = buildNetwork(roads as unknown as OverpassResponse);
    const m = matchCrashes(net, featuresToCrashes((crashFixture as any).features));
    expect(m.matched).toBeGreaterThan(0);
  });
});

describe('computeRates', () => {
  const aadt = { '10:1>2': 5000, '10:2>1': 5000 };
  it('uses the prior tables when no crash data is loaded', () => {
    const net = twoWay('signal');
    const r = computeRates(net, emptyMatch(), aadt, 4);
    // E = 5000*365*4/1e6 = 7.3 MVM, prior weight 0.5: rate equals the prior since n = 0 and prior is constant
    expect(r.edgeRate['10:1>2']).toBeCloseTo((0.5 * PRIOR_EDGE_RATE.primary) / (7.3 + 0.5), 10);
    expect(r.priors.edge.primary).toBe(PRIOR_EDGE_RATE.primary);
    expect(r.priors.node.signal).toBe(PRIOR_NODE_RATE.signal);
    expect(r.nodeRate.get(2)).toBeGreaterThan(0);
  });
  it('shrinks a location with zero crashes towards the prior and trusts large exposure with many crashes', () => {
    const nodes = new Map<number, NetNode>([[1, node(1, 0)], [2, node(2, 200)], [3, node(3, 400)]]);
    const net: Network = { nodes, edges: [edge(10, 1, 2, nodes), edge(11, 2, 3, nodes)] };
    const big = { '10:1>2': 40000, '11:2>3': 10 };
    const match = emptyMatch();
    match.total = 500; match.matched = 500;
    match.edgeCount['10:1>2'] = 400;
    const r = computeRates(net, match, big, 4);
    const E = exposureMvm(40000, 4);
    expect(r.edgeRate['10:1>2']).toBeCloseTo(400 / E, 1);
    // zero crashes, tiny exposure: close to the pooled prior (same class), here primary pooled = 400 / (E + e2)
    const pooled = r.priors.edge.primary;
    expect(Math.abs(r.edgeRate['11:2>3'] - pooled)).toBeLessThan(0.05 * pooled);
  });
  it('falls back to the table when the class has no observed crashes', () => {
    const net = twoWay();
    const match = emptyMatch();
    match.total = 10;
    const r = computeRates(net, match, aadt, 4);
    expect(r.priors.edge.primary).toBe(PRIOR_EDGE_RATE.primary);
  });
});

describe('exposureMvm', () => {
  it('is aadt * 365 * years / 1e6', () => expect(exposureMvm(1000, 2)).toBeCloseTo(0.73, 10));
});

describe('CMFs', () => {
  it('has the documented node values', () => {
    expect(cmfForNodeChange('signal', 'roundabout')).toBe(0.52);
    expect(cmfForNodeChange('stop', 'roundabout')).toBe(0.53);
    expect(cmfForNodeChange('yield', 'roundabout')).toBe(0.53);
    expect(cmfForNodeChange('none', 'roundabout')).toBe(0.53);
    expect(cmfForNodeChange('none', 'signal')).toBe(1);
    expect(cmfForNodeChange('roundabout', 'signal')).toBe(1);
    expect(cmfForNodeChange('roundabout', 'roundabout')).toBe(1);
  });
  it('squares the speed ratio and clamps', () => {
    expect(cmfForSpeedChange(50, 40)).toBeCloseTo(0.64, 10);
    expect(cmfForSpeedChange(50, 25)).toBe(0.25);
    expect(cmfForSpeedChange(20, 100)).toBe(4);
    expect(cmfForSpeedChange(50, 50)).toBe(1);
    expect(cmfForSpeedChange(0, 50)).toBe(1);
  });
  it('exposes source and approx flags', () => {
    expect(describeCmfs().length).toBe(CMFS.length);
    for (const c of describeCmfs()) {
      expect(c.approx).toBe(true);
      expect(c.source.length).toBeGreaterThan(0);
    }
  });
});

describe('adjustRatesForEdits', () => {
  it('applies the roundabout CMF to the node and the speed CMF to the edge', () => {
    const base = twoWay('signal');
    const rates = computeRates(base, emptyMatch(), { '10:1>2': 5000, '10:2>1': 5000 }, 4);
    const edited: Network = {
      nodes: new Map([...base.nodes].map(([k, v]) => [k, { ...v }])),
      edges: base.edges.map((e) => ({ ...e })),
    };
    edited.nodes.get(2)!.roundabout = true;
    edited.edges[0].speedLimit = 25;
    const adj = adjustRatesForEdits(base, edited, rates);
    expect(adj.nodeRate.get(2)).toBeCloseTo(rates.nodeRate.get(2)! * 0.52, 12);
    expect(adj.nodeRate.get(1)).toBe(rates.nodeRate.get(1));
    expect(adj.edgeRate['10:1>2']).toBeCloseTo(rates.edgeRate['10:1>2'] * 0.25, 12);
    expect(adj.edgeRate['10:2>1']).toBe(rates.edgeRate['10:2>1']);
  });
  it('gives new edges and nodes the class and control priors', () => {
    const base = twoWay();
    const rates = computeRates(base, emptyMatch(), { '10:1>2': 5000, '10:2>1': 5000 }, 4);
    const nodes = new Map(base.nodes);
    nodes.set(-1, node(-1, 400, 'signal'));
    const edited: Network = { nodes, edges: [...base.edges, edge(-1, 2, -1, nodes, 'residential')] };
    const adj = adjustRatesForEdits(base, edited, rates);
    expect(adj.nodeRate.get(-1)).toBe(PRIOR_NODE_RATE.signal);
    expect(adj.edgeRate['-1:2>-1']).toBe(PRIOR_EDGE_RATE.residential);
  });
});

describe('expectedCrashesPerYear', () => {
  it('matches a hand computed sum on a 2-edge network', () => {
    const net = twoWay('signal');
    const aadt = { '10:1>2': 4000, '10:2>1': 2000 };
    const rates = {
      edgeRate: { '10:1>2': 1.5, '10:2>1': 0.5 },
      nodeRate: new Map([[1, 0.2], [2, 0.4]]),
      priors: { edge: {}, node: { ...PRIOR_NODE_RATE } },
    };
    // edges: 1.5*4000*365/1e6 + 0.5*2000*365/1e6 ; node 1 receives 2000, node 2 receives 4000
    const expected = (1.5 * 4000 + 0.5 * 2000 + 0.2 * 2000 + 0.4 * 4000) * 365 / 1e6;
    expect(expectedCrashesPerYear(net, rates, aadt)).toBeCloseTo(expected, 10);
  });
});

describe('severityDistribution', () => {
  it('uses the default mix with fewer than 20 matched crashes', () => {
    const m: CrashMatch = { ...emptyMatch(), matched: 19 };
    expect(severityDistribution(m)).toEqual(DEFAULT_SEVERITY_MIX);
  });
  it('normalizes the observed mix otherwise', () => {
    const m: CrashMatch = { ...emptyMatch(), matched: 40, severityMix: { pdo: 30, possible: 5, minor: 3, serious: 1, fatal: 1 } };
    const d = severityDistribution(m);
    expect(d.pdo).toBeCloseTo(0.75, 10);
    expect(Object.values(d).reduce((a, b) => a + b, 0)).toBeCloseTo(1, 10);
  });
});
