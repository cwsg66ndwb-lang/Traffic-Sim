import type { Network } from '../data/network';
import type { SignalTiming } from '../sim/intersections';
import { Sim, type SimOptions } from '../sim/sim';
import type { CrashModel } from '../sim/incidents';
import type { Environment } from '../sim/environment';
import type { EditOp } from './editor';

export interface RunResult {
  avgSpeedKmh: number; totalDelay: number; completed: number;
  crashes?: number; // simulated crashes (random, fixed seed)
  expectedCrashes?: number; // deterministic risk of the run: sum of per-traversal probabilities
  crashDelayMin?: number;
  crashesPerYear?: number; // model figure echoed from RunOptions
}
export interface Scenario { version: 1; area: string; ops: EditOp[]; baseline: RunResult | null }

export interface RunOptions {
  seconds?: number; seed?: number; level?: number; timing?: SignalTiming;
  aadt?: Record<string, number>; baseVehPerHour?: number; nodeBias?: Map<number, number>;
  crashModel?: CrashModel; frequencyScale?: number; crashesPerYear?: number;
  environment?: Environment; // clock start, weather and effects; absent means a neutral run
}

/** Run the simulation headless for a fixed time and return averaged metrics. */
export function runScenario(net: Network, opts: RunOptions = {}): RunResult {
  const simOpts: SimOptions = { seed: opts.seed ?? 1 };
  if (opts.level !== undefined) simOpts.level = opts.level;
  if (opts.aadt) simOpts.aadt = opts.aadt;
  if (opts.baseVehPerHour !== undefined) simOpts.baseVehPerHour = opts.baseVehPerHour;
  if (opts.nodeBias) simOpts.nodeBias = opts.nodeBias;
  if (opts.crashModel) simOpts.crashes = opts.crashModel;
  if (opts.environment) simOpts.environment = opts.environment;
  const sim = new Sim(net, simOpts);
  if (opts.crashModel && opts.frequencyScale !== undefined) sim.setCrashFrequency(opts.frequencyScale);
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
  const res: RunResult = { avgSpeedKmh: samples ? sum / samples : 0, totalDelay: sim.metrics.totalDelay, completed: sim.metrics.completed };
  if (opts.crashModel) {
    const c = sim.crashStats();
    res.crashes = c.count; res.expectedCrashes = c.expected; res.crashDelayMin = c.blockedDelayMinutes;
    if (opts.crashesPerYear !== undefined) res.crashesPerYear = opts.crashesPerYear;
  }
  return res;
}

export interface Delta {
  avgSpeedKmh: number; totalDelay: number; completed: number;
  crashesPerYear?: number; // modeled crashes per year, now minus baseline
  riskPct?: number; // change in the deterministic simulated risk, percent
  crashDelayMin?: number;
}

export function compareRuns(base: RunResult, now: RunResult): Delta {
  const d: Delta = {
    avgSpeedKmh: now.avgSpeedKmh - base.avgSpeedKmh,
    totalDelay: now.totalDelay - base.totalDelay,
    completed: now.completed - base.completed,
  };
  if (base.expectedCrashes !== undefined && now.expectedCrashes !== undefined) {
    d.riskPct = base.expectedCrashes > 0 ? ((now.expectedCrashes - base.expectedCrashes) / base.expectedCrashes) * 100 : 0;
    d.crashDelayMin = (now.crashDelayMin ?? 0) - (base.crashDelayMin ?? 0);
    if (base.crashesPerYear !== undefined && now.crashesPerYear !== undefined) d.crashesPerYear = now.crashesPerYear - base.crashesPerYear;
  }
  return d;
}

export function formatDelta(d: Delta): string {
  const sign = (v: number, digits: number) => (v >= 0 ? '+' : '') + v.toFixed(digits);
  let text = `(fixed seed, completed trips only) Avg speed ${sign(d.avgSpeedKmh, 1)} km/h, total delay ${sign(d.totalDelay / 60, 1)} min, trips ${sign(d.completed, 0)}`;
  if (d.riskPct !== undefined) {
    text += `, modeled crashes/yr ${d.crashesPerYear !== undefined ? sign(d.crashesPerYear, 1) : 'n/a'}, simulated risk ${sign(d.riskPct, 1)}%, crash-area delay (approx.) ${sign(d.crashDelayMin ?? 0, 1)} min (approximate CMF)`;
  }
  return text;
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
    case 'deleteSection': return Array.isArray(o.edgeIds) && o.edgeIds.length > 0 && o.edgeIds.every((x: unknown) => typeof x === 'string') &&
      (o.pruneStubs === undefined || typeof o.pruneStubs === 'boolean');
    case 'setControl': return num(o.nodeId) && ['none', 'stop', 'signal', 'roundabout'].includes(o.control);
    case 'setTiming': return !!o.timing && num(o.timing.green) && num(o.timing.yellow) && num(o.timing.allRed) &&
      o.timing.green > 0 && o.timing.yellow >= 0 && o.timing.allRed >= 0;
  }
  return false;
}

const OP_TYPES = new Set(['addRoad', 'setRoad', 'deleteRoad', 'deleteSection', 'setControl', 'setTiming']);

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
