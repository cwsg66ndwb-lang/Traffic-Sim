import type { Graph } from './graph';
import { freeSpeed } from './graph';
import type { Vehicle } from './types';

export type Congestion = 'green' | 'yellow' | 'red';

/** Speed ratio (speed / free speed) to congestion level. */
export function congestionLevel(ratio: number): Congestion {
  if (ratio > 0.7) return 'green';
  if (ratio >= 0.4) return 'yellow';
  return 'red';
}

export const CONGESTION_COLORS: Record<Congestion, string> = { green: '#2ecc71', yellow: '#f1c40f', red: '#e74c3c' };

const BUCKET = 10; // seconds
const BUCKETS = 30; // 5 minute window

export class Metrics {
  ratio: Float32Array;
  private counts: Uint16Array;
  private lastBucket = 0;
  elapsed = 0;
  completed = 0;
  totalDelay = 0;
  tau = 20;

  constructor(private g: Graph) {
    this.ratio = new Float32Array(g.edges.length).fill(1);
    this.counts = new Uint16Array(g.edges.length * BUCKETS);
  }

  reset(): void {
    this.ratio.fill(1); this.counts.fill(0); this.lastBucket = 0; this.elapsed = 0; this.completed = 0; this.totalDelay = 0;
  }

  private advance(t: number): void {
    const b = Math.floor(t / BUCKET);
    while (this.lastBucket < b) {
      this.lastBucket++;
      const slot = this.lastBucket % BUCKETS;
      for (let e = 0; e < this.g.edges.length; e++) this.counts[e * BUCKETS + slot] = 0;
    }
  }

  recordExit(edge: number, t: number): void {
    this.advance(t);
    this.counts[edge * BUCKETS + (Math.floor(t / BUCKET) % BUCKETS)]++;
  }

  recordTrip(v: Vehicle, t: number): void {
    this.completed++;
    this.totalDelay += Math.max(0, t - v.born - v.freeFlowTime);
  }

  /** Update rolling mean speed ratio per edge. `lanes[e]` is the list of per-lane vehicle arrays. */
  update(t: number, dt: number, lanes: Vehicle[][][]): void {
    this.advance(t);
    this.elapsed = t;
    const k = Math.min(1, dt / this.tau);
    for (let e = 0; e < lanes.length; e++) {
      let sum = 0, n = 0;
      for (const lane of lanes[e]) for (const v of lane) { sum += v.speed; n++; }
      if (n === 0) { this.ratio[e] += (1 - this.ratio[e]) * k * 0.5; continue; }
      const r = Math.min(1, sum / n / freeSpeed(this.g.edges[e]));
      this.ratio[e] += (r - this.ratio[e]) * k;
    }
  }

  /** Flow in vehicles per hour over the rolling window. */
  flow(edge: number): number {
    let sum = 0;
    for (let i = 0; i < BUCKETS; i++) sum += this.counts[edge * BUCKETS + i];
    const window = Math.min(BUCKET * BUCKETS, Math.max(BUCKET, this.elapsed));
    return (sum / window) * 3600;
  }

  level(edge: number): Congestion { return congestionLevel(this.ratio[edge]); }
}
