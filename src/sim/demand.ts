import type { Network } from '../data/network';
import type { Graph } from './graph';
import { shortestPath } from './routing';
import { defaultAadt } from './counts';

export interface DemandOptions {
  baseVehPerHour: number; // vehicles per hour at traffic level 1
  level: number; // traffic level multiplier
  edgeMargin: number; // fraction of the network bbox treated as area edge
  edgeBoost: number; // weight multiplier for area-edge nodes
  aadt?: Record<string, number>; // optional per-edge AADT (DOT counts) keyed by edge id
  nodeBias?: Map<number, number>; // optional per-node demand multiplier from calibration (default 1)
}
export const DEFAULT_DEMAND: DemandOptions = { baseVehPerHour: 1200, level: 1, edgeMargin: 0.08, edgeBoost: 6 };

const CLASS_WEIGHT: Record<string, number> = {
  motorway: 8, trunk: 6, primary: 5, secondary: 4, tertiary: 3, unclassified: 2, residential: 1, living_street: 0.5,
  motorway_link: 3, trunk_link: 3, primary_link: 3, secondary_link: 2, tertiary_link: 2,
};

export const classWeight = (hw: string): number => CLASS_WEIGHT[hw] ?? 1;

interface Sampler { nodes: number[]; cum: number[] }

function sample(s: Sampler, r: number): number {
  const x = r * s.cum[s.cum.length - 1];
  let lo = 0, hi = s.cum.length - 1;
  while (lo < hi) { const m = (lo + hi) >> 1; if (s.cum[m] > x) hi = m; else lo = m + 1; }
  return s.nodes[lo];
}

export class Demand {
  opts: DemandOptions;
  private origins: Sampler = { nodes: [], cum: [] };
  private dests: Sampler = { nodes: [], cum: [] };
  private acc = 0;

  constructor(private net: Network, private g: Graph, private rng: () => number, opts: Partial<DemandOptions> = {}) {
    this.opts = { ...DEFAULT_DEMAND, ...opts };
    this.rebuild();
  }

  setLevel(level: number): void { this.opts.level = Math.max(0, level); }
  setAadt(aadt: Record<string, number> | undefined): void { this.opts.aadt = aadt; this.rebuild(); }
  get rate(): number { return this.opts.baseVehPerHour * this.opts.level; }

  /** Nodes within the margin of the network bounding box. */
  edgeNodes(): Set<number> {
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    for (const n of this.net.nodes.values()) {
      minX = Math.min(minX, n.lng); maxX = Math.max(maxX, n.lng);
      minY = Math.min(minY, n.lat); maxY = Math.max(maxY, n.lat);
    }
    const mx = (maxX - minX) * this.opts.edgeMargin, my = (maxY - minY) * this.opts.edgeMargin;
    const set = new Set<number>();
    for (const n of this.net.nodes.values()) {
      if (n.lng <= minX + mx || n.lng >= maxX - mx || n.lat <= minY + my || n.lat >= maxY - my) set.add(n.id);
    }
    return set;
  }

  private weight(node: number, edgeIdx: number[], border: Set<number>): number {
    let w = 0;
    for (const ei of edgeIdx) {
      const e = this.g.edges[ei];
      const map = this.opts.aadt;
      // With counts, edges missing from the map fall back to the default AADT table (halved per
      // direction) so measured and unmeasured roads share one scale.
      const a = map ? (map[e.id] ?? defaultAadt(e.highway) / 2) : undefined;
      w = Math.max(w, a !== undefined ? a / 200 : classWeight(e.highway));
    }
    w *= this.opts.nodeBias?.get(node) ?? 1;
    return border.has(node) ? w * this.opts.edgeBoost : w;
  }

  private rebuild(): void {
    const border = this.edgeNodes();
    const mk = (m: Map<number, number[]>): Sampler => {
      const s: Sampler = { nodes: [], cum: [] };
      let sum = 0;
      for (const [n, list] of m) {
        const w = this.weight(n, list, border);
        if (w <= 0) continue;
        sum += w; s.nodes.push(n); s.cum.push(sum);
      }
      return s;
    };
    this.origins = mk(this.g.out);
    this.dests = mk(this.g.inc);
  }

  /** Number of vehicles to try spawning this step (Poisson-like accumulation). */
  spawnCount(dt: number): number {
    this.acc += (this.rate * dt) / 3600;
    const n = Math.floor(this.acc);
    this.acc -= n;
    return n;
  }

  /**
   * Draw n origin/destination node pairs from the same weighted samplers the sim spawns from
   * (AADT weighting, node bias, border boost). Uses the caller's rng, so spawning is unaffected.
   */
  samplePairs(n: number, rng: () => number): [number, number][] {
    const pairs: [number, number][] = [];
    if (!this.origins.nodes.length || !this.dests.nodes.length) return pairs;
    for (let tries = 0; pairs.length < n && tries < n * 20; tries++) {
      const o = sample(this.origins, rng());
      const d = sample(this.dests, rng());
      if (o !== d) pairs.push([o, d]);
    }
    return pairs;
  }

  /** Pick an origin/destination pair and route it. */
  pickTrip(): number[] | null {
    if (!this.origins.nodes.length || !this.dests.nodes.length) return null;
    for (let k = 0; k < 6; k++) {
      const o = sample(this.origins, this.rng());
      const d = sample(this.dests, this.rng());
      if (o === d) continue;
      const route = shortestPath(this.g, o, d);
      if (!route || !route.length) continue;
      const len = route.reduce((s, ei) => s + this.g.edges[ei].length, 0);
      if (len < 100 && k < 5) continue;
      return route;
    }
    return null;
  }
}
