import type { Network, NetEdge } from '../data/network';
import type { Graph } from './graph';
import type { Vehicle } from './types';

export interface SignalTiming { green: number; yellow: number; allRed: number }
export const DEFAULT_TIMING: SignalTiming = { green: 20, yellow: 3, allRed: 1 };
export type SignalColor = 'green' | 'yellow' | 'red';

/** Two-phase fixed-time signal. `group` is the approach group (0 or 1) that gets green in its phase. */
export function signalColor(group: number, t: number, timing: SignalTiming = DEFAULT_TIMING, offset = 0): SignalColor {
  const phaseLen = timing.green + timing.yellow + timing.allRed;
  const tt = (((t + offset) % (2 * phaseLen)) + 2 * phaseLen) % (2 * phaseLen);
  const phase = Math.floor(tt / phaseLen);
  if (phase !== group) return 'red';
  const local = tt - phase * phaseLen;
  if (local < timing.green) return 'green';
  if (local < timing.green + timing.yellow) return 'yellow';
  return 'red';
}

/** Approach bearing in degrees [0,360) of the final segment of an edge. */
export function approachBearing(e: NetEdge): number {
  const g = e.geometry;
  const a = g[g.length - 2], b = g[g.length - 1];
  const rad = Math.PI / 180;
  const dx = (b[0] - a[0]) * Math.cos(b[1] * rad);
  const dy = b[1] - a[1];
  return ((Math.atan2(dx, dy) / rad) + 360) % 360;
}

export function approachGroup(e: NetEdge): number {
  const m = approachBearing(e) % 180;
  return m < 45 || m >= 135 ? 0 : 1;
}

interface SignalInfo { groupOf: Map<number, number>; single: boolean; offset: number }

export class Intersections {
  private signals = new Map<number, SignalInfo>();
  private busyUntil = new Map<number, number>();
  timing: SignalTiming;

  constructor(private net: Network, private g: Graph, private vehiclesOn: (edge: number) => Vehicle[], timing: SignalTiming = DEFAULT_TIMING) {
    this.timing = timing;
    for (const [id, n] of net.nodes) {
      if (n.control !== 'signal') continue;
      const groupOf = new Map<number, number>();
      for (const ei of g.inc.get(id) ?? []) groupOf.set(ei, approachGroup(g.edges[ei]));
      const groups = new Set(groupOf.values());
      this.signals.set(id, { groupOf, single: groups.size < 2, offset: (id % 7) * 5 });
    }
  }

  reset(): void { this.busyUntil.clear(); }

  /** Signal color facing an edge's end node, or null if that node is not signalized. */
  colorFor(edge: number, t: number): SignalColor | null {
    const s = this.signals.get(this.g.edges[edge].to);
    if (!s) return null;
    if (s.single) return 'green';
    return signalColor(s.groupOf.get(edge)!, t, this.timing, s.offset);
  }

  /**
   * True if the end of `edge` acts as a wall for vehicle `v` right now.
   * With commit=true, per-vehicle bookkeeping (waiting, stop clearance) is updated.
   */
  blocked(v: Vehicle, edge: number, t: number, dt: number, commit: boolean): boolean {
    const e = this.g.edges[edge];
    const node = this.net.nodes.get(e.to);
    if (!node) return false;
    const dist = e.length - v.pos;
    const isLast = v.ri === v.route.length - 1;
    if (isLast) return false;
    if (node.control === 'signal') {
      const c = this.colorFor(edge, t);
      if (c === 'green') return false;
      if (c === 'yellow') return dist > (v.speed * v.speed) / (2 * 3) + 1; // stop only if comfortable
      return dist > 0.5 || v.speed < 0.5;
    }
    if (v.cleared) return false;
    if (node.control === 'stop') {
      const stopped = v.speed < 0.3 && dist < 4;
      if (!stopped) return true;
      if ((this.busyUntil.get(node.id) ?? -1) > t) return true;
      if (commit) { v.cleared = true; this.busyUntil.set(node.id, t + 2); }
      return false;
    }
    const entering = node.roundabout ? !this.net.nodes.get(e.from)!.roundabout : node.control === 'yield';
    if (!entering) return false;
    if (dist > 40) return false;
    if (commit && v.speed < 0.5) v.wait += dt;
    if (v.wait > 6) { if (commit) v.cleared = true; return false; }
    for (const oi of this.g.inc.get(node.id) ?? []) {
      if (oi === edge) continue;
      const o = this.g.edges[oi];
      const oFrom = this.net.nodes.get(o.from)!;
      if (node.roundabout && !oFrom.roundabout) continue; // other entries do not have priority
      for (const ov of this.vehiclesOn(oi)) {
        if (o.length - ov.pos < 30 && ov.speed > 0.5) return true;
      }
    }
    if (commit && dist < 5) v.cleared = true;
    return false;
  }
}
