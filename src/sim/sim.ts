import type { Network, NetEdge, LngLat } from '../data/network';
import { buildGraph, freeSpeed, type Graph } from './graph';
import { Demand, type DemandOptions } from './demand';
import { Intersections } from './intersections';
import { idmAccel } from './idm';
import { fits, mobil, neighbors } from './lanes';
import { Metrics } from './metrics';
import { mulberry32 } from './rng';
import type { IdmParams, Vehicle } from './types';

export interface SimOptions extends Partial<DemandOptions> {
  seed?: number;
  dt?: number;
}

export interface SimStats {
  vehicles: number;
  avgSpeedKmh: number;
  avgDelay: number; // seconds per completed trip
  completed: number;
  time: number;
}

const VEH_LEN = 4.5;
const MIN_ENTRY_GAP = 0.5;

export class Sim {
  readonly graph: Graph;
  readonly dt: number;
  readonly seed: number;
  t = 0;
  paused = false;
  speedMultiplier = 1;
  lanes: Vehicle[][][] = []; // [edge][lane] sorted by pos descending
  metrics: Metrics;
  demand: Demand;
  intersections: Intersections;
  spawned = 0;
  private rng: () => number;
  private nextId = 1;
  private pending = 0;
  private carry = 0;
  private opts: SimOptions;

  constructor(private net: Network, opts: SimOptions = {}) {
    this.opts = opts;
    this.dt = opts.dt ?? 0.2;
    this.seed = opts.seed ?? 1;
    this.graph = buildGraph(net);
    this.rng = mulberry32(this.seed);
    this.demand = new Demand(net, this.graph, this.rng, opts);
    this.metrics = new Metrics(this.graph);
    this.intersections = new Intersections(net, this.graph, (e) => this.allOn(e));
    this.initLanes();
  }

  private initLanes(): void {
    this.lanes = this.graph.edges.map((e) => Array.from({ length: e.lanes }, () => [] as Vehicle[]));
  }

  private allOn(e: number): Vehicle[] { return this.lanes[e].flat(); }

  reset(): void {
    this.t = 0; this.nextId = 1; this.pending = 0; this.carry = 0; this.spawned = 0;
    this.rng = mulberry32(this.seed);
    this.demand = new Demand(this.net, this.graph, this.rng, { ...this.opts, level: this.demand.opts.level, aadt: this.demand.opts.aadt, nodeBias: this.demand.opts.nodeBias, baseVehPerHour: this.demand.opts.baseVehPerHour });
    this.metrics.reset();
    this.intersections.reset();
    this.initLanes();
  }

  setLevel(level: number): void { this.demand.setLevel(level); }
  setSpeed(mult: number): void { this.speedMultiplier = Math.max(0, mult); }
  setPaused(p: boolean): void { this.paused = p; }

  *vehicles(): IterableIterator<Vehicle> {
    for (const el of this.lanes) for (const l of el) for (const v of l) yield v;
  }

  vehicleCount(): number {
    let n = 0;
    for (const el of this.lanes) for (const l of el) n += l.length;
    return n;
  }

  /** Advance by wall-clock seconds, scaled by the speed multiplier. Returns steps run. */
  advance(realSeconds: number, maxSteps = 200): number {
    if (this.paused) return 0;
    this.carry += realSeconds * this.speedMultiplier;
    let n = 0;
    while (this.carry >= this.dt - 1e-9 && n < maxSteps) { this.step(); this.carry -= this.dt; n++; }
    if (n === maxSteps) this.carry = 0;
    return n;
  }

  run(steps: number): void { for (let i = 0; i < steps; i++) this.step(); }

  private desired(v: Vehicle, e: NetEdge): number { return freeSpeed(e) * v.v0Factor; }

  /** Gap and speed of whatever constrains vehicle `v` at `pos` in `lane` of edge `ei`. */
  private ahead(v: Vehicle, ei: number, lane: number, pos: number, commit: boolean): { gap: number; speed: number } {
    const e = this.graph.edges[ei];
    const arr = this.lanes[ei][lane];
    const { leader } = neighbors(arr, pos, v);
    if (leader) return { gap: leader.pos - leader.len - pos, speed: leader.speed };
    if (v.ri >= v.route.length - 1) return { gap: Infinity, speed: 0 };
    const dist = e.length - pos;
    if (dist > 250) return { gap: Infinity, speed: 0 };
    if (this.intersections.blocked(v, ei, this.t, this.dt, commit)) return { gap: dist, speed: 0 };
    const ni = v.route[v.ri + 1];
    const nl = Math.min(lane, this.lanes[ni].length - 1);
    const next = this.lanes[ni][nl];
    const last = next[next.length - 1];
    if (last) return { gap: dist + last.pos - last.len, speed: last.speed };
    return { gap: Infinity, speed: 0 };
  }

  private accelIn(v: Vehicle, ei: number, lane: number, pos: number, speed: number, commit = false): number {
    const { gap, speed: ls } = this.ahead(v, ei, lane, pos, commit);
    const p: IdmParams = { ...v.p, v0: this.desired(v, this.graph.edges[ei]) };
    return idmAccel(p, speed, gap, ls);
  }

  private spawn(): void {
    this.pending = Math.min(100, this.pending + this.demand.spawnCount(this.dt));
    let attempts = this.pending;
    while (attempts-- > 0 && this.pending > 0) {
      const route = this.demand.pickTrip();
      if (!route) { this.pending--; continue; }
      const ei = route[0];
      const edge = this.graph.edges[ei];
      // choose lane with most room
      let best = -1, room = -Infinity;
      this.lanes[ei].forEach((arr, li) => {
        const last = arr[arr.length - 1];
        const r = last ? last.pos - last.len : Infinity;
        if (r > room) { room = r; best = li; }
      });
      const last = this.lanes[ei][best][this.lanes[ei][best].length - 1];
      if (last && room < MIN_ENTRY_GAP + 1.5) continue; // no room now, try again later
      const v0Factor = 0.9 + this.rng() * 0.2;
      const v0 = freeSpeed(edge) * v0Factor;
      const ff = route.reduce((s, r) => s + this.graph.edges[r].length / freeSpeed(this.graph.edges[r]), 0);
      const v: Vehicle = {
        id: this.nextId++, route, ri: 0, lane: best, pos: 0,
        speed: Math.min(v0, last ? last.speed : v0) * 0.8, acc: 0, len: VEH_LEN,
        p: { a: 1.2 + this.rng() * 0.6, b: 2, T: 1.0 + this.rng() * 0.6, s0: 2, v0 },
        v0Factor, laneCooldown: 0, cleared: false, wait: 0, born: this.t, freeFlowTime: ff,
      };
      this.lanes[ei][best].push(v);
      this.spawned++;
      this.pending--;
    }
  }

  private laneChanges(): void {
    for (let ei = 0; ei < this.lanes.length; ei++) {
      const el = this.lanes[ei];
      if (el.length < 2) continue;
      for (let li = 0; li < el.length; li++) {
        for (const v of [...el[li]]) {
          v.laneCooldown -= this.dt;
          if (v.laneCooldown > 0 || v.ri >= v.route.length - 1) continue;
          const cur = this.accelIn(v, ei, li, v.pos, v.speed);
          for (const nl of [li - 1, li + 1]) {
            if (nl < 0 || nl >= el.length) continue;
            const { leader, follower } = neighbors(el[nl], v.pos);
            if (!fits(v, v.pos, leader, follower)) continue;
            const aNew = this.accelIn(v, ei, nl, v.pos, v.speed);
            const e = this.graph.edges[ei];
            const fol = (f: Vehicle, ldr: Vehicle | undefined): number => {
              const gap = ldr ? ldr.pos - ldr.len - f.pos : Infinity;
              return idmAccel({ ...f.p, v0: this.desired(f, e) }, f.speed, gap, ldr ? ldr.speed : 0);
            };
            const oldFol = neighbors(el[li], v.pos, v).follower;
            const oldLeader = neighbors(el[li], v.pos, v).leader;
            const ok = mobil({
              aCur: cur, aNew,
              followerNewBefore: follower ? fol(follower, leader) : 0,
              followerNewAfter: follower ? fol(follower, v) : 0,
              followerOldBefore: oldFol ? fol(oldFol, v) : 0,
              followerOldAfter: oldFol ? fol(oldFol, oldLeader) : 0,
            });
            if (ok) {
              el[li].splice(el[li].indexOf(v), 1);
              el[nl].push(v);
              el[nl].sort((a, b) => b.pos - a.pos);
              v.lane = nl;
              v.laneCooldown = 3;
              break;
            }
          }
        }
      }
    }
  }

  step(): void {
    const dt = this.dt;
    this.spawn();
    this.laneChanges();

    for (let ei = 0; ei < this.lanes.length; ei++) {
      for (let li = 0; li < this.lanes[ei].length; li++) {
        for (const v of this.lanes[ei][li]) v.acc = this.accelIn(v, ei, li, v.pos, v.speed, true);
      }
    }

    for (let ei = 0; ei < this.lanes.length; ei++) {
      const len = this.graph.edges[ei].length;
      for (const arr of this.lanes[ei]) {
        for (let i = 0; i < arr.length; i++) {
          const v = arr[i];
          let ns = v.speed + v.acc * dt;
          let np: number;
          if (ns <= 0) { np = v.pos + (v.acc < 0 ? (v.speed * v.speed) / (2 * -v.acc) : 0); ns = 0; }
          else np = v.pos + 0.5 * (v.speed + ns) * dt;
          if (i > 0) {
            const l = arr[i - 1];
            const maxPos = l.pos - l.len - 0.1;
            if (np > maxPos) { np = Math.max(v.pos, maxPos); ns = Math.min(ns, l.speed); }
          }
          v.pos = Math.min(np, len + (v.ri < v.route.length - 1 ? 0 : 5));
          v.speed = ns;
        }
      }
    }

    this.t += dt;
    this.transfers();
    this.metrics.update(this.t, dt, this.lanes);
  }

  private transfers(): void {
    for (let ei = 0; ei < this.lanes.length; ei++) {
      const len = this.graph.edges[ei].length;
      for (let li = 0; li < this.lanes[ei].length; li++) {
        const arr = this.lanes[ei][li];
        const v = arr[0];
        if (!v || v.pos < len) continue;
        if (v.ri >= v.route.length - 1) {
          arr.shift();
          this.metrics.recordExit(ei, this.t);
          this.metrics.recordTrip(v, this.t);
          continue;
        }
        if (this.intersections.blocked(v, ei, this.t, this.dt, false)) { v.pos = len; v.speed = 0; continue; }
        const ni = v.route[v.ri + 1];
        const nl = Math.min(li, this.lanes[ni].length - 1);
        const target = this.lanes[ni][nl];
        const last = target[target.length - 1];
        const room = last ? last.pos - last.len : Infinity;
        if (room < MIN_ENTRY_GAP) { v.pos = len; v.speed = 0; continue; }
        arr.shift();
        this.metrics.recordExit(ei, this.t);
        v.ri++; v.pos = 0; v.lane = nl; v.cleared = false; v.wait = 0;
        target.push(v);
      }
    }
  }

  stats(): SimStats {
    let n = 0, sum = 0;
    for (const v of this.vehicles()) { n++; sum += v.speed; }
    return {
      vehicles: n,
      avgSpeedKmh: n ? (sum / n) * 3.6 : 0,
      avgDelay: this.metrics.completed ? this.metrics.totalDelay / this.metrics.completed : 0,
      completed: this.metrics.completed,
      time: this.t,
    };
  }

  vehicleLngLat(v: Vehicle): LngLat {
    return pointAlong(this.graph.edges[v.route[v.ri]], v.pos);
  }

  edgeCongestion(ei: number) { return this.metrics.level(ei); }
}

/** Point at distance `d` meters along an edge's geometry (linear in lng/lat per segment). */
export function pointAlong(e: NetEdge, d: number): LngLat {
  const g = e.geometry;
  if (g.length === 2) {
    const f = e.length > 0 ? Math.min(1, Math.max(0, d / e.length)) : 0;
    return [g[0][0] + (g[1][0] - g[0][0]) * f, g[0][1] + (g[1][1] - g[0][1]) * f];
  }
  const segs: number[] = [];
  let total = 0;
  for (let i = 0; i + 1 < g.length; i++) {
    const l = Math.hypot(g[i + 1][0] - g[i][0], g[i + 1][1] - g[i][1]);
    segs.push(l); total += l;
  }
  let target = Math.min(1, Math.max(0, d / e.length)) * total;
  for (let i = 0; i < segs.length; i++) {
    if (target <= segs[i] || i === segs.length - 1) {
      const f = segs[i] > 0 ? Math.min(1, target / segs[i]) : 0;
      return [g[i][0] + (g[i + 1][0] - g[i][0]) * f, g[i][1] + (g[i + 1][1] - g[i][1]) * f];
    }
    target -= segs[i];
  }
  return g[g.length - 1];
}
