import type { Network, NetEdge, LngLat } from '../data/network';
import { buildGraph, freeSpeed, type Graph } from './graph';
import { Demand, type DemandOptions } from './demand';
import { Intersections, approachBearing } from './intersections';
import { idmAccel } from './idm';
import { fits, mobil, neighbors } from './lanes';
import { Metrics } from './metrics';
import { mulberry32 } from './rng';
import type { IdmParams, Vehicle } from './types';
import type { Severity } from '../data/crashes';
import { SEVERITIES } from '../data/crashes';
import { DEFAULT_SEVERITY_MIX } from './crashrisk';
import type { Environment, Weather } from './environment';
import { DEFAULT_CLEARANCE_S, DEFAULT_MAX_ACTIVE, type CrashLogEntry, type CrashModel, type CrashStats } from './incidents';

export interface SimOptions extends Partial<DemandOptions> {
  seed?: number;
  dt?: number;
  crashes?: CrashModel; // optional crash model; absent means no crashes and an unchanged simulation
  environment?: Environment; // optional time of day and weather; absent (or neutral) leaves results unchanged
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
const REAR_END_RANGE = 12; // m, a follower closer than this behind a crash is involved
const NODE_PARTNER_RANGE = 10; // m from the stop line, lead vehicle of a crossing, unobstructed approach is involved

interface Incident { id: number; until: number; entry: CrashLogEntry; wrecks: { v: Vehicle; edge: number }[] }

const zeroSev = (): Record<Severity, number> => ({ pdo: 0, possible: 0, minor: 0, serious: 0, fatal: 0 });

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
  // Crash state. Uses its own RNG so enabling crashes never changes demand or spawn randomness.
  crashModel?: CrashModel;
  private crashScale = 1;
  private crashRng: () => number;
  private incidents = new Map<number, Incident>();
  private nextIncident = 1;
  private crashCount = 0;
  private expectedCrashes = 0;
  private blockedDelay = 0;
  private crashBySeverity = zeroSev();
  private crashLog: CrashLogEntry[] = [];
  // Time of day and weather. Cached once per step so every drawCrash in a step sees the same conditions.
  environment?: Environment;
  private envMult = { edge: 1, node: 1 };
  private envDrive = { speed: 1, headway: 1 };
  private envVolume = 1;

  constructor(private net: Network, opts: SimOptions = {}) {
    this.opts = opts;
    this.dt = opts.dt ?? 0.2;
    this.seed = opts.seed ?? 1;
    this.graph = buildGraph(net);
    this.rng = mulberry32(this.seed);
    this.crashRng = mulberry32((this.seed ^ 0x9e3779b9) >>> 0);
    this.crashModel = opts.crashes;
    this.environment = opts.environment;
    this.refreshEnvironment();
    this.crashScale = opts.crashes?.frequencyScale ?? 1;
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
    this.crashRng = mulberry32((this.seed ^ 0x9e3779b9) >>> 0);
    this.incidents.clear(); this.nextIncident = 1; this.crashCount = 0; this.expectedCrashes = 0;
    this.blockedDelay = 0; this.crashBySeverity = zeroSev(); this.crashLog = [];
    this.demand = new Demand(this.net, this.graph, this.rng, { ...this.opts, level: this.demand.opts.level });
    this.metrics.reset();
    this.intersections.reset();
    this.initLanes();
    this.refreshEnvironment();
  }

  setLevel(level: number): void { this.demand.setLevel(level); }
  setSpeed(mult: number): void { this.speedMultiplier = Math.max(0, mult); }
  setPaused(p: boolean): void { this.paused = p; }
  /** Scale crash probabilities (0 disables crashes without changing anything else). */
  setCrashFrequency(scale: number): void { this.crashScale = Math.max(0, Number.isFinite(scale) ? scale : 0); }
  get crashFrequency(): number { return this.crashScale; }

  /** Attach or replace the environment (null removes it). */
  setEnvironment(env: Environment | null): void { this.environment = env ?? undefined; this.refreshEnvironment(); }
  /** Set the weather, or 'auto' for random spells. Needs an environment. */
  setWeather(w: Weather | 'auto'): void { if (this.environment) { this.environment.weather = w; this.refreshEnvironment(); } }
  /** Set the clock hour at sim time 0. Needs an environment. */
  setClockStart(hour: number): void { if (this.environment) { this.environment.startHour = hour; this.refreshEnvironment(); } }
  /** Absolute clock in seconds (start hour plus sim time), or sim time without an environment. */
  get clock(): number { return this.environment ? this.environment.clockAt(this.t) : this.t; }

  private refreshEnvironment(): void {
    const env = this.environment;
    if (!env) { this.envMult = { edge: 1, node: 1 }; this.envDrive = { speed: 1, headway: 1 }; this.envVolume = 1; return; }
    const c = env.clockAt(this.t);
    this.envMult = env.multipliers(c); this.envDrive = env.driving(c); this.envVolume = env.volumeScale(c);
  }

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

  private desired(v: Vehicle, e: NetEdge): number { return freeSpeed(e) * v.v0Factor * this.envDrive.speed; }

  /** IDM parameters of a vehicle under the current weather and light. */
  private idmFor(v: Vehicle, e: NetEdge): IdmParams { return { ...v.p, v0: this.desired(v, e), T: v.p.T * this.envDrive.headway }; }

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
    return idmAccel(this.idmFor(v, this.graph.edges[ei]), speed, gap, ls);
  }

  private spawn(): void {
    this.pending = Math.min(100, this.pending + this.demand.spawnCount(this.dt * this.envVolume));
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
      this.drawCrash(v, ei);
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
          if (v.crashed) continue;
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
              return idmAccel(this.idmFor(f, e), f.speed, gap, ldr ? ldr.speed : 0);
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
    if (this.environment) this.refreshEnvironment();
    this.spawn();
    this.laneChanges();

    for (let ei = 0; ei < this.lanes.length; ei++) {
      for (let li = 0; li < this.lanes[ei].length; li++) {
        for (const v of this.lanes[ei][li]) v.acc = v.crashed ? 0 : this.accelIn(v, ei, li, v.pos, v.speed, true);
      }
    }

    for (let ei = 0; ei < this.lanes.length; ei++) {
      const len = this.graph.edges[ei].length;
      for (const arr of this.lanes[ei]) {
        for (let i = 0; i < arr.length; i++) {
          const v = arr[i];
          if (v.crashed) { v.speed = 0; v.acc = 0; continue; }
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

    if (this.crashModel) this.triggerCrashes();
    this.t += dt;
    if (this.incidents.size) this.clearIncidents();
    this.transfers();
    if (this.incidents.size) this.accountBlockedDelay(dt);
    this.metrics.update(this.t, dt, this.lanes);
  }

  /** Decide, once per edge entry, whether this vehicle will crash on the edge or at its end node. */
  private drawCrash(v: Vehicle, ei: number): void {
    const m = this.crashModel;
    v.crashAt = undefined; v.crashKind = undefined;
    if (!m) return;
    const pe = (m.edgeProb[ei] ?? 0) * this.envMult.edge;
    const pn = (v.ri < v.route.length - 1 ? m.nodeProb[ei] ?? 0 : 0) * this.envMult.node; // no node crash on the last edge
    this.expectedCrashes += pe + pn;
    const sc = this.crashScale;
    if (sc <= 0) return;
    if (pe > 0 && this.crashRng() < Math.min(1, pe * sc)) {
      v.crashKind = 'segment';
      v.crashAt = (0.15 + 0.7 * this.crashRng()) * this.graph.edges[ei].length;
    } else if (pn > 0 && this.crashRng() < Math.min(1, pn * sc)) {
      v.crashKind = 'node';
      v.crashAt = this.graph.edges[ei].length;
    }
  }

  private sampleSeverity(): Severity {
    const mix = this.crashModel?.severityMix ?? DEFAULT_SEVERITY_MIX;
    const total = SEVERITIES.reduce((s, k) => s + Math.max(0, mix[k] ?? 0), 0);
    if (total <= 0) return 'pdo';
    let x = this.crashRng() * total;
    for (const k of SEVERITIES) {
      x -= Math.max(0, mix[k] ?? 0);
      if (x < 0) return k;
    }
    return 'pdo';
  }

  /** Turn vehicles that reached their crash position into wrecks. */
  private triggerCrashes(): void {
    const m = this.crashModel!;
    const maxActive = m.maxActive ?? DEFAULT_MAX_ACTIVE;
    for (let ei = 0; ei < this.lanes.length; ei++) {
      for (let li = 0; li < this.lanes[ei].length; li++) {
        const arr = this.lanes[ei][li];
        for (const v of arr) {
          if (v.crashAt === undefined || v.crashed || v.pos < v.crashAt) continue;
          const kind = v.crashKind;
          v.crashAt = undefined; v.crashKind = undefined; // suppressed crashes are dropped
          if (this.incidents.size >= maxActive || arr.some((x) => x.crashed)) continue;
          const severity = this.sampleSeverity();
          const clear = (m.clearanceSeconds ?? DEFAULT_CLEARANCE_S)[severity] ?? DEFAULT_CLEARANCE_S[severity];
          const id = this.nextIncident++;
          const until = this.t + clear;
          const edge = this.graph.edges[ei];
          // The vehicle stops where it is (at most one step past crashAt) so followers cannot overlap.
          const pos = Math.min(v.pos, edge.length + (v.ri < v.route.length - 1 ? 0 : 5));
          v.pos = pos; v.speed = 0; v.acc = 0;
          v.crashed = { until, severity, id };
          const wrecks = [{ v, edge: ei }];
          const idx = arr.indexOf(v);
          const behind = arr[idx + 1];
          if (behind && !behind.crashed && pos - v.len - behind.pos < REAR_END_RANGE) {
            behind.pos = Math.max(behind.pos, pos - v.len - 0.5);
            behind.speed = 0; behind.acc = 0; behind.crashAt = undefined; behind.crashKind = undefined;
            behind.crashed = { until, severity, id };
            wrecks.push({ v: behind, edge: ei });
          } else if (kind === 'node') {
            for (const oi of this.graph.inc.get(edge.to) ?? []) {
              if (oi === ei) continue;
              const olen = this.graph.edges[oi].length;
              // Only a crossing approach (45 to 135 degrees off) whose lead vehicle is not held at a red or stop is involved.
              let turn = Math.abs(approachBearing(this.graph.edges[oi]) - approachBearing(edge)) % 360;
              if (turn > 180) turn = 360 - turn;
              if (turn < 45 || turn > 135) continue;
              const other = this.lanes[oi].map((l) => l[0]).find((x) => x && !x.crashed && olen - x.pos < NODE_PARTNER_RANGE && !this.intersections.blocked(x, oi, this.t, this.dt, false));
              if (!other) continue;
              other.speed = 0; other.acc = 0; other.crashAt = undefined; other.crashKind = undefined;
              other.crashed = { until, severity, id };
              wrecks.push({ v: other, edge: oi });
              break;
            }
          }
          const entry: CrashLogEntry = {
            id, t: this.t, edge: ei, edgeId: edge.id, lngLat: pointAlong(edge, pos), severity,
            vehicles: wrecks.length, clearAt: until, cleared: false,
          };
          this.incidents.set(id, { id, until, entry, wrecks });
          this.crashLog.push(entry);
          this.crashCount++;
          this.crashBySeverity[severity]++;
        }
      }
    }
  }

  /** Remove wrecks whose clearance time has passed so the lane reopens. */
  private clearIncidents(): void {
    for (const [id, inc] of this.incidents) {
      if (inc.until > this.t) continue;
      for (const w of inc.wrecks) {
        const arr = this.lanes[w.edge][w.v.lane];
        const i = arr ? arr.indexOf(w.v) : -1;
        if (i >= 0) arr.splice(i, 1);
        else for (const l of this.lanes[w.edge]) { const j = l.indexOf(w.v); if (j >= 0) { l.splice(j, 1); break; } }
      }
      inc.entry.cleared = true;
      this.incidents.delete(id);
    }
  }

  /**
   * Crash caused delay (approximation): every step, each healthy vehicle that is nearly stopped
   * (< 1 m/s) on an edge holding an active incident, or whose next route edge holds one (one edge
   * of queue spillback), adds dt. Queues further back are not counted, and ordinary red-light
   * waits on those edges are counted too.
   */
  private accountBlockedDelay(dt: number): void {
    const blocked = new Set<number>();
    for (const inc of this.incidents.values()) for (const w of inc.wrecks) blocked.add(w.edge);
    for (let ei = 0; ei < this.lanes.length; ei++) {
      for (const arr of this.lanes[ei]) {
        for (const v of arr) {
          if (v.crashed || v.speed >= 1) continue;
          if (blocked.has(ei) || (v.ri < v.route.length - 1 && blocked.has(v.route[v.ri + 1]))) this.blockedDelay += dt;
        }
      }
    }
  }

  crashStats(): CrashStats {
    return {
      count: this.crashCount,
      expected: this.expectedCrashes,
      activeIncidents: this.incidents.size,
      bySeverity: { ...this.crashBySeverity },
      blockedDelaySeconds: this.blockedDelay,
      blockedDelayMinutes: this.blockedDelay / 60,
      log: this.crashLog,
    };
  }

  private transfers(): void {
    for (let ei = 0; ei < this.lanes.length; ei++) {
      const len = this.graph.edges[ei].length;
      for (let li = 0; li < this.lanes[ei].length; li++) {
        const arr = this.lanes[ei][li];
        const v = arr[0];
        if (!v || v.crashed || v.pos < len) continue;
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
        this.drawCrash(v, ni);
      }
    }
  }

  stats(): SimStats {
    // Wrecks count as vehicles but are left out of the average speed so they do not distort it.
    let n = 0, moving = 0, sum = 0;
    for (const v of this.vehicles()) { n++; if (!v.crashed) { moving++; sum += v.speed; } }
    return {
      vehicles: n,
      avgSpeedKmh: moving ? (sum / moving) * 3.6 : 0,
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
