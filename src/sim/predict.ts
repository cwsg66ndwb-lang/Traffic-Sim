import type { Network } from '../data/network';
import { buildGraph, travelTime } from './graph';
import { Demand, DEFAULT_DEMAND, type DemandOptions } from './demand';
import { mulberry32 } from './rng';

/** Assumed capacity per lane, veh/h. Stop and signal controlled approaches get the lower figure. */
export const CAP_PER_LANE = 900;
export const CAP_PER_LANE_CONTROLLED = 600;
const BPR_ALPHA = 0.15, BPR_BETA = 4;

export interface PredictOptions {
  pairs?: number; // origin destination pairs drawn (default 400)
  iterations?: number; // method of successive averages iterations (default 8)
  seed?: number; // sampler seed (default 1)
  topRoutes?: number; // diverted routes to report (default 5)
  maxGap?: number; // relative gap above which the assignment is treated as not converged (default 0.5)
  demand?: Partial<DemandOptions>; // same options the sim spawns with (aadt, nodeBias, baseVehPerHour, level)
}

/** Lighter settings for the live preview in the app. Defaults (400 pairs, 8 iterations) are for tests and offline use. */
export const LIVE_PREDICT = { pairs: 250, iterations: 5 } as const;

export interface DivertedRoute {
  from: number; to: number;
  volume: number; // veh/h that switched
  before: string[]; // edge ids of the main route before
  after: string[]; // edge ids of the main route after
  timeSavedSec: number; // free-flow time difference (before minus after)
}

export interface FlowPrediction {
  method: 'msa' | 'free-flow';
  gap: number; // relative gap of the final assignment, larger means less converged
  odPairs: number; // pairs reachable in at least one network
  demandVehPerHour: number; // total demand assigned
  flowBefore: Record<string, number>; // veh/h by edge id
  flowAfter: Record<string, number>;
  delta: Record<string, number>; // after minus before, veh/h, edges with a change
  newEdges: string[]; // edge ids only in the after network
  removedEdges: string[];
  vehOnNew: number; // veh/h that use at least one new edge
  shareOnNew: number; // share of total trips, 0..1
  vehHoursSavedPerHour: number; // vehicle hours per hour, positive means less delay
  avgTripSecBefore: number;
  avgTripSecAfter: number;
  avgTripChangeSec: number; // after minus before over pairs reachable in both, negative is faster
  routesChanged: number; // OD pairs whose main route differs
  newlyReachable: number;
  newlyUnreachable: number;
  diverted: DivertedRoute[];
  busiest: { edgeId: string; flowBefore: number; flowAfter: number; vcBefore: number; vcAfter: number } | null;
}

interface Fast {
  nodeIdx: Map<number, number>;
  ids: string[];
  from: Int32Array; to: Int32Array;
  t0: Float64Array; cap: Float64Array;
  adjStart: Int32Array; adj: Int32Array;
}

function buildFast(net: Network): Fast {
  const g = buildGraph(net);
  const nodeIdx = new Map<number, number>();
  for (const e of g.edges) {
    if (!nodeIdx.has(e.from)) nodeIdx.set(e.from, nodeIdx.size);
    if (!nodeIdx.has(e.to)) nodeIdx.set(e.to, nodeIdx.size);
  }
  const n = nodeIdx.size, m = g.edges.length;
  const from = new Int32Array(m), to = new Int32Array(m), t0 = new Float64Array(m), cap = new Float64Array(m);
  const ids: string[] = new Array(m);
  const deg = new Int32Array(n + 1);
  g.edges.forEach((e, i) => {
    from[i] = nodeIdx.get(e.from)!; to[i] = nodeIdx.get(e.to)!;
    t0[i] = travelTime(e);
    const c = net.nodes.get(e.to)?.control;
    cap[i] = e.lanes * (c === 'stop' || c === 'signal' ? CAP_PER_LANE_CONTROLLED : CAP_PER_LANE);
    ids[i] = e.id;
    deg[from[i] + 1]++;
  });
  for (let i = 0; i < n; i++) deg[i + 1] += deg[i];
  const fill = deg.slice(0, n);
  const adj = new Int32Array(m);
  for (let i = 0; i < m; i++) adj[fill[from[i]]++] = i;
  return { nodeIdx, ids, from, to, t0, cap, adjStart: deg, adj };
}

/** Reusable Dijkstra scratch space (lazy deletion binary heap on typed arrays). */
class Search {
  dist: Float64Array; prev: Int32Array; stamp: Int32Array; mark: Int32Array;
  hk: Float64Array; hv: Int32Array; hn = 0; cur = 0;
  constructor(f: Fast) {
    const n = f.nodeIdx.size, cap = f.from.length + n + 8;
    this.dist = new Float64Array(n); this.prev = new Int32Array(n); this.stamp = new Int32Array(n); this.mark = new Int32Array(n);
    this.hk = new Float64Array(cap); this.hv = new Int32Array(cap);
  }
  private push(k: number, v: number): void {
    let i = this.hn++;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (this.hk[p] <= k) break;
      this.hk[i] = this.hk[p]; this.hv[i] = this.hv[p]; i = p;
    }
    this.hk[i] = k; this.hv[i] = v;
  }
  private pop(): void {
    const k = this.hk[--this.hn], v = this.hv[this.hn];
    let i = 0;
    for (;;) {
      let c = 2 * i + 1;
      if (c >= this.hn) break;
      if (c + 1 < this.hn && this.hk[c + 1] < this.hk[c]) c++;
      if (this.hk[c] >= k) break;
      this.hk[i] = this.hk[c]; this.hv[i] = this.hv[c]; i = c;
    }
    this.hk[i] = k; this.hv[i] = v;
  }
  /** Search from src until every node in targets is settled. Edge weights come from w. */
  run(f: Fast, w: Float64Array, src: number, targets: number[]): void {
    const s = ++this.cur;
    let left = 0;
    for (const t of targets) if (this.mark[t] !== -s) { this.mark[t] = -s; left++; }
    this.hn = 0;
    this.stamp[src] = s; this.dist[src] = 0; this.prev[src] = -1;
    this.push(0, src);
    while (this.hn) {
      const d = this.hk[0], u = this.hv[0];
      this.pop();
      if (d > this.dist[u]) continue;
      if (this.mark[u] === -s) { this.mark[u] = 0; if (--left === 0) break; }
      for (let a = f.adjStart[u]; a < f.adjStart[u + 1]; a++) {
        const e = f.adj[a], v = f.to[e], nd = d + w[e];
        if (this.stamp[v] !== s || nd < this.dist[v]) { this.stamp[v] = s; this.dist[v] = nd; this.prev[v] = e; this.push(nd, v); }
      }
    }
  }
  path(f: Fast, src: number, dst: number): number[] | null {
    if (this.stamp[dst] !== this.cur) return null;
    const p: number[] = [];
    for (let n = dst; n !== src;) { const e = this.prev[n]; p.push(e); n = f.from[e]; }
    return p.reverse();
  }
}

interface PathW { path: number[]; w: number }

/** Shortest paths for all pairs under edge weights w. Returns null for unreachable or inactive pairs. */
function allOrNothing(f: Fast, s: Search, w: Float64Array, pairs: [number, number][], active: boolean[]): (number[] | null)[] {
  const byOrigin = new Map<number, number[]>();
  pairs.forEach(([o, d], i) => {
    if (!active[i] || o < 0 || d < 0) return;
    if (!byOrigin.has(o)) byOrigin.set(o, []);
    byOrigin.get(o)!.push(i);
  });
  const out: (number[] | null)[] = pairs.map(() => null);
  for (const [o, list] of byOrigin) {
    s.run(f, w, o, list.map((i) => pairs[i][1]));
    for (const i of list) out[i] = s.path(f, o, pairs[i][1]);
  }
  return out;
}

const key = (p: (number | string)[]) => p.join(',');

/** Drop consecutive repeats (a road cut into two halves maps to the same parent twice). */
const collapse = (ids: string[]) => ids.filter((id, i) => i === 0 || id !== ids[i - 1]);

/**
 * Map edges of the after network that were cut from a before edge (same way, same direction, both
 * ends on the before edge's line) to the id of that before edge. Handles repeated cuts of one road.
 */
function splitParents(before: Network, after: Network, idsB: Set<string>): Map<string, string> {
  const out = new Map<string, string>();
  const byWay = new Map<number, typeof before.edges>();
  for (const e of before.edges) { const l = byWay.get(e.wayId); if (l) l.push(e); else byWay.set(e.wayId, [e]); }
  const M = 111320;
  for (const e of after.edges) {
    if (idsB.has(e.id)) continue;
    const cands = byWay.get(e.wayId);
    const a = after.nodes.get(e.from), b = after.nodes.get(e.to);
    if (!cands || !a || !b) continue;
    for (const c of cands) {
      const p = before.nodes.get(c.from), q = before.nodes.get(c.to);
      if (!p || !q) continue;
      const k = Math.cos((p.lat * Math.PI) / 180);
      const vx = (q.lng - p.lng) * k * M, vy = (q.lat - p.lat) * M, vv = vx * vx + vy * vy;
      if (vv <= 0) continue;
      const onLine = (n: { lng: number; lat: number }) => {
        const x = (n.lng - p.lng) * k * M, y = (n.lat - p.lat) * M;
        const t = (x * vx + y * vy) / vv;
        return t >= -1e-6 && t <= 1 + 1e-6 && Math.hypot(x - t * vx, y - t * vy) < 0.5 ? t : null;
      };
      const ta = onLine(a), tb = onLine(b);
      if (ta !== null && tb !== null && tb > ta) { out.set(e.id, c.id); break; }
    }
  }
  return out;
}

interface Assignment {
  paths: Map<string, PathW>[]; // per pair, path weights summing to 1 for assigned pairs
  flow: Float64Array; // veh/h per edge
  time: Float64Array; // BPR time per edge at the final flow
  gap: number;
  method: 'msa' | 'free-flow';
}

function edgeFlow(f: Fast, paths: Map<string, PathW>[], perOd: number): Float64Array {
  const x = new Float64Array(f.from.length);
  for (const m of paths) for (const pw of m.values()) for (const e of pw.path) x[e] += pw.w * perOd;
  return x;
}

function bpr(f: Fast, x: Float64Array): Float64Array {
  const t = new Float64Array(x.length);
  for (let i = 0; i < t.length; i++) t[i] = f.t0[i] * (1 + BPR_ALPHA * Math.pow(x[i] / f.cap[i], BPR_BETA));
  return t;
}

function assign(f: Fast, pairs: [number, number][], active: boolean[], perOd: number, iterations: number, congested: boolean, first: (number[] | null)[], s: Search): Assignment {
  const paths: Map<string, PathW>[] = pairs.map(() => new Map());
  const add = (i: number, p: number[], w: number) => {
    const k = key(p), cur = paths[i].get(k);
    if (cur) cur.w += w; else paths[i].set(k, { path: p, w });
  };
  first.forEach((p, i) => { if (p) add(i, p, 1); });
  let x = edgeFlow(f, paths, perOd), time = congested ? bpr(f, x) : f.t0;
  if (!congested) return { paths, flow: x, time, gap: 0, method: 'free-flow' };
  for (let k = 2; k <= iterations; k++) {
    const aon = allOrNothing(f, s, time, pairs, active);
    const lam = 1 / k;
    aon.forEach((p, i) => {
      if (!p) return;
      for (const pw of paths[i].values()) pw.w *= 1 - lam;
      add(i, p, lam);
    });
    x = edgeFlow(f, paths, perOd);
    time = bpr(f, x);
  }
  // Relative gap: how much cheaper all-or-nothing routes are than the current mix, at the final times.
  const aon = allOrNothing(f, s, time, pairs, active);
  let cur = 0, best = 0;
  aon.forEach((p, i) => {
    if (!p) return;
    best += p.reduce((a, e) => a + time[e], 0);
    for (const pw of paths[i].values()) cur += pw.w * pw.path.reduce((a, e) => a + time[e], 0);
  });
  const gap = cur > 0 ? Math.max(0, (cur - best) / cur) : 0;
  return { paths, flow: x, time, gap, method: 'msa' };
}

function dominant(m: Map<string, PathW>): number[] | null {
  let best: PathW | null = null;
  for (const pw of m.values()) if (!best || pw.w > best.w) best = pw;
  return best ? best.path : null;
}

const pathCost = (p: number[], t: Float64Array) => p.reduce((a, e) => a + t[e], 0);

/**
 * Predict how traffic reroutes when the network changes from netBefore to netAfter.
 * Pure and deterministic. Uses a congestion-aware assignment (method of successive averages with
 * a BPR delay function) on the same seeded set of origin destination pairs for both networks.
 */
export function predictFlow(netBefore: Network, netAfter: Network, opts: PredictOptions = {}): FlowPrediction {
  const nPairs = opts.pairs ?? 400, iterations = Math.max(1, opts.iterations ?? 8);
  const topN = opts.topRoutes ?? 5, maxGap = opts.maxGap ?? 0.5;
  const dopts = { ...DEFAULT_DEMAND, ...opts.demand };
  const rate = dopts.baseVehPerHour * dopts.level;

  // Pairs come from the BEFORE network demand model (what the sim spawns) and are matched by node id.
  // Like the sim, which only spawns trips it can route, candidates reachable in neither network are
  // skipped. Candidates are screened in chunks until nPairs usable pairs are found or the supply of
  // candidates (10x nPairs) runs out.
  const demand = new Demand(netBefore, buildGraph(netBefore), () => 0, opts.demand);
  const candidates = demand.samplePairs(nPairs * 10, mulberry32(opts.seed ?? 1));
  const fb = buildFast(netBefore), fa = buildFast(netAfter);
  const sb = new Search(fb), sa = new Search(fa);
  const nodePairs: [number, number][] = [], pb: [number, number][] = [], pa: [number, number][] = [];
  const firstB: (number[] | null)[] = [], firstA: (number[] | null)[] = [];
  for (let at = 0; at < candidates.length && nodePairs.length < nPairs; at += nPairs) {
    const chunk = candidates.slice(at, at + nPairs);
    const cb = chunk.map(([o, d]) => [fb.nodeIdx.get(o) ?? -1, fb.nodeIdx.get(d) ?? -1] as [number, number]);
    const ca = chunk.map(([o, d]) => [fa.nodeIdx.get(o) ?? -1, fa.nodeIdx.get(d) ?? -1] as [number, number]);
    const on = chunk.map(() => true);
    const rb = allOrNothing(fb, sb, fb.t0, cb, on), ra = allOrNothing(fa, sa, fa.t0, ca, on);
    for (let i = 0; i < chunk.length && nodePairs.length < nPairs; i++) {
      if (!rb[i] && !ra[i]) continue;
      nodePairs.push(chunk[i]); pb.push(cb[i]); pa.push(ca[i]); firstB.push(rb[i]); firstA.push(ra[i]);
    }
  }
  const active = nodePairs.map(() => true);
  const nActive = nodePairs.length;
  const perOd = nActive ? rate / nActive : 0;
  const gate = (first: (number[] | null)[]) => first;

  let ab = assign(fb, pb, active, perOd, iterations, true, gate(firstB), sb);
  let aa = assign(fa, pa, active, perOd, iterations, true, gate(firstA), sa);
  if (!(ab.gap <= maxGap) || !(aa.gap <= maxGap)) {
    ab = assign(fb, pb, active, perOd, iterations, false, gate(firstB), sb);
    aa = assign(fa, pa, active, perOd, iterations, false, gate(firstA), sa);
  }

  const toRecord = (f: Fast, x: Float64Array) => {
    const r: Record<string, number> = {};
    for (let i = 0; i < x.length; i++) if (x[i] > 0) r[f.ids[i]] = x[i];
    return r;
  };
  const flowBefore = toRecord(fb, ab.flow), flowAfter = toRecord(fa, aa.flow);
  const idsB = new Set(fb.ids), idsA = new Set(fa.ids);
  // A new road that joins the middle of an existing road splits it, and the editor gives the halves new ids.
  // Match each such half back to the before edge it was cut from so it is not reported as a new road.
  const parentOf = splitParents(netBefore, netAfter, idsB);
  const parents = new Set(parentOf.values());
  const newEdges = fa.ids.filter((id) => !idsB.has(id) && !parentOf.has(id));
  const removedEdges = fb.ids.filter((id) => !idsA.has(id) && !parents.has(id));
  const newSet = new Set(newEdges);
  const canon = (id: string) => parentOf.get(id) ?? id;
  // Flow of a split parent in the after network: length weighted mean over its halves.
  const afterOfParent = new Map<string, { w: number; len: number }>();
  const lenA = new Map(netAfter.edges.map((e) => [e.id, e.length]));
  fa.ids.forEach((id, i) => {
    const par = parentOf.get(id);
    if (!par) return;
    const l = lenA.get(id) ?? 0, cur = afterOfParent.get(par) ?? { w: 0, len: 0 };
    cur.w += aa.flow[i] * l; cur.len += l; afterOfParent.set(par, cur);
  });
  const flowAfterOf = (id: string): number => {
    const c = afterOfParent.get(id);
    return c ? (c.len > 0 ? c.w / c.len : 0) : flowAfter[id] ?? 0;
  };
  const delta: Record<string, number> = {};
  for (const id of new Set([...Object.keys(flowBefore), ...Object.keys(flowAfter)])) {
    if (parents.has(id)) continue;
    // Halves are compared with the flow of the road they were cut from.
    const d = (flowAfter[id] ?? 0) - (flowBefore[parentOf.get(id) ?? id] ?? 0);
    if (Math.abs(d) > 1e-6) delta[id] = d;
  }

  let vehOnNew = 0, routesChanged = 0, newlyReachable = 0, newlyUnreachable = 0;
  let tb = 0, ta = 0, both = 0;
  const groups = new Map<string, DivertedRoute>();
  for (let i = 0; i < nodePairs.length; i++) {
    if (!active[i]) continue;
    const mb = ab.paths[i], ma = aa.paths[i];
    if (!mb.size && ma.size) newlyReachable++;
    if (mb.size && !ma.size) newlyUnreachable++;
    for (const pw of ma.values()) if (pw.path.some((e) => newSet.has(fa.ids[e]))) vehOnNew += pw.w * perOd;
    if (!mb.size || !ma.size) continue;
    both++;
    for (const pw of mb.values()) tb += pw.w * pathCost(pw.path, ab.time);
    for (const pw of ma.values()) ta += pw.w * pathCost(pw.path, aa.time);
    const db = dominant(mb)!, da = dominant(ma)!;
    const idb = db.map((e) => fb.ids[e]), ida = da.map((e) => fa.ids[e]);
    if (key(idb) !== key(collapse(ida.map(canon)))) {
      routesChanged++;
      const k = key(idb) + '|' + key(ida);
      const g = groups.get(k);
      if (g) g.volume += perOd;
      else groups.set(k, { from: nodePairs[i][0], to: nodePairs[i][1], volume: perOd, before: idb, after: ida, timeSavedSec: pathCost(db, fb.t0) - pathCost(da, fa.t0) });
    }
  }
  const diverted = [...groups.values()].sort((a, b) => b.volume - a.volume || b.timeSavedSec - a.timeSavedSec).slice(0, topN);

  const totalSec = (f: Fast, a: Assignment) => { let s = 0; for (let i = 0; i < a.flow.length; i++) s += a.flow[i] * a.time[i]; return s; };
  const vehHoursSaved = (totalSec(fb, ab) - totalSec(fa, aa)) / 3600;

  // Busiest corridor: the edge with the highest volume to capacity ratio before the edit.
  let busiest: FlowPrediction['busiest'] = null, bestVc = 0;
  for (let i = 0; i < ab.flow.length; i++) {
    const vc = ab.flow[i] / fb.cap[i];
    if (vc > bestVc) {
      bestVc = vc;
      const id = fb.ids[i], j = fa.ids.indexOf(id);
      const fl = flowAfterOf(id);
      busiest = { edgeId: id, flowBefore: ab.flow[i], flowAfter: fl, vcBefore: vc, vcAfter: j >= 0 ? aa.flow[j] / fa.cap[j] : fl / fb.cap[i] };
    }
  }

  return {
    method: ab.method === 'msa' && aa.method === 'msa' ? 'msa' : 'free-flow',
    gap: Math.max(ab.gap, aa.gap),
    odPairs: nActive, demandVehPerHour: nActive ? rate : 0,
    flowBefore, flowAfter, delta, newEdges, removedEdges,
    vehOnNew, shareOnNew: rate > 0 && nActive ? vehOnNew / rate : 0,
    vehHoursSavedPerHour: vehHoursSaved,
    avgTripSecBefore: both ? tb / both : 0, avgTripSecAfter: both ? ta / both : 0, avgTripChangeSec: both ? (ta - tb) / both : 0,
    routesChanged, newlyReachable, newlyUnreachable, diverted, busiest,
  };
}
