import type { Network } from '../data/network';
import type { SignalTiming } from '../sim/intersections';
import { Sim, type SimOptions } from '../sim/sim';
import type { EditOp } from './editor';

export interface RunResult { avgSpeedKmh: number; totalDelay: number; completed: number }
export interface Scenario { version: 1; area: string; ops: EditOp[]; baseline: RunResult | null }

export interface RunOptions {
  seconds?: number; seed?: number; level?: number; timing?: SignalTiming;
  aadt?: Record<string, number>; baseVehPerHour?: number; nodeBias?: Map<number, number>;
}

/** Run the simulation headless for a fixed time and return averaged metrics. */
export function runScenario(net: Network, opts: RunOptions = {}): RunResult {
  const simOpts: SimOptions = { seed: opts.seed ?? 1 };
  if (opts.level !== undefined) simOpts.level = opts.level;
  if (opts.aadt) simOpts.aadt = opts.aadt;
  if (opts.baseVehPerHour !== undefined) simOpts.baseVehPerHour = opts.baseVehPerHour;
  if (opts.nodeBias) simOpts.nodeBias = opts.nodeBias;
  const sim = new Sim(net, simOpts);
  if (opts.timing) sim.intersections.timing = { ...opts.timing };
  const seconds = opts.seconds ?? 300;
  let sum = 0, samples = 0, nextSample = 10;
  while (sim.t < seconds) {
    sim.step();
    if (sim.t >= nextSample) {
      nextSample += 10;
      const s = sim.stats();
      if (s.vehicles > 0) { sum += s.avgSpeedKmh; samples++; }
    }
  }
  return { avgSpeedKmh: samples ? sum / samples : 0, totalDelay: sim.metrics.totalDelay, completed: sim.metrics.completed };
}

export interface Delta { avgSpeedKmh: number; totalDelay: number; completed: number }

export const compareRuns = (base: RunResult, now: RunResult): Delta => ({
  avgSpeedKmh: now.avgSpeedKmh - base.avgSpeedKmh,
  totalDelay: now.totalDelay - base.totalDelay,
  completed: now.completed - base.completed,
});

export function formatDelta(d: Delta): string {
  const sign = (v: number, digits: number) => (v >= 0 ? '+' : '') + v.toFixed(digits);
  return `(fixed seed, completed trips only) Avg speed ${sign(d.avgSpeedKmh, 1)} km/h, total delay ${sign(d.totalDelay / 60, 1)} min, trips ${sign(d.completed, 0)}`;
}

/** Storage key for an area, from a bbox rounded to about 100 m. */
export const areaKey = (b: { south: number; west: number; north: number; east: number }): string =>
  [b.south, b.west, b.north, b.east].map((v) => v.toFixed(3)).join(',');

const KEY = (area: string) => `trafficsim:scenario:${area}`;

export function saveScenario(store: Pick<Storage, 'setItem'>, s: Scenario): void {
  store.setItem(KEY(s.area), JSON.stringify(s));
}

export function loadScenario(store: Pick<Storage, 'getItem'>, area: string): Scenario | null {
  const raw = store.getItem(KEY(area));
  return raw ? parseScenario(raw) : null;
}

const num = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const optNum = (v: unknown) => v === undefined || num(v);
const validPoint = (p: unknown) => Array.isArray(p) && p.length >= 2 && num(p[0]) && num(p[1]) && Math.abs(p[0]) <= 180 && Math.abs(p[1]) <= 90;

/** Check an op's type and the fields its type needs. */
export function validOp(o: any): boolean {
  if (!o || typeof o !== 'object' || !OP_TYPES.has(o.type)) return false;
  switch (o.type) {
    case 'addRoad':
      return Array.isArray(o.points) && o.points.length >= 2 && o.points.every(validPoint) && num(o.lanes) && num(o.speed) &&
        typeof o.oneway === 'boolean' && typeof o.highway === 'string';
    case 'setRoad': return num(o.wayId) && optNum(o.lanes) && optNum(o.speed);
    case 'deleteRoad': return num(o.wayId);
    case 'setControl': return num(o.nodeId) && ['none', 'stop', 'signal', 'roundabout'].includes(o.control);
    case 'setTiming': return !!o.timing && num(o.timing.green) && num(o.timing.yellow) && num(o.timing.allRed) &&
      o.timing.green > 0 && o.timing.yellow >= 0 && o.timing.allRed >= 0;
  }
  return false;
}

const OP_TYPES = new Set(['addRoad', 'setRoad', 'deleteRoad', 'setControl', 'setTiming']);

/** Parse and validate scenario JSON (from storage or a user file). Returns null if invalid. */
export function parseScenario(text: string): Scenario | null {
  try {
    const s = JSON.parse(text);
    if (!s || s.version !== 1 || typeof s.area !== 'string' || !Array.isArray(s.ops)) return null;
    if (!s.ops.every(validOp)) return null;
    return { version: 1, area: s.area, ops: s.ops, baseline: s.baseline ?? null };
  } catch {
    return null;
  }
}

export const serializeScenario = (s: Scenario): string => JSON.stringify(s, null, 1);
