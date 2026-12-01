import type { Network } from '../data/network';
import { fillEstimates } from './counts';
import { DEFAULT_DEMAND } from './demand';
import { Sim } from './sim';

/** Share of daily traffic in the busy hour (TDOT K factors are typically 8 to 10 percent). */
export const BUSY_HOUR = 0.09;
/** Share of daily traffic in an average hour. */
export const AVERAGE_HOUR = 1 / 24;

export interface FitStats {
  n: number; // measured edges compared
  r2: number; // coefficient of determination of simulated vs observed (can be negative)
  mape: number; // mean absolute percent error, as a fraction (0.3 = 30 percent)
  within25: number; // share of edges with simulated within 25 percent of observed
  ratio: number; // total simulated / total observed
}

export const NEUTRAL_FIT: FitStats = { n: 0, r2: 0, mape: 0, within25: 0, ratio: 1 };

/** Convert daily AADT per directed edge to veh/h using an hour factor. */
export function observedHourly(aadtPerEdge: Record<string, number>, hourFactor = BUSY_HOUR): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [id, a] of Object.entries(aadtPerEdge)) out[id] = a * hourFactor;
  return out;
}

/** Fit of simulated flows (veh/h) against observed flows, over the given pairs only. */
export function fitStats(pairs: { sim: number; obs: number }[]): FitStats {
  const p = pairs.filter((x) => x.obs > 0 && Number.isFinite(x.sim));
  if (!p.length) return { ...NEUTRAL_FIT };
  const n = p.length;
  let so = 0, ss = 0, ape = 0, ok = 0;
  for (const x of p) {
    so += x.obs; ss += x.sim;
    ape += Math.abs(x.sim - x.obs) / x.obs;
    if (Math.abs(x.sim - x.obs) <= 0.25 * x.obs) ok++;
  }
  const mean = so / n;
  let res = 0, tot = 0;
  for (const x of p) { res += (x.obs - x.sim) ** 2; tot += (x.obs - mean) ** 2; }
  return { n, r2: tot > 0 ? 1 - res / tot : 0, mape: ape / n, within25: ok / n, ratio: ss / so };
}

/** Simulated rolling-window flow versus observed veh/h on the observed edges. */
export function simFit(sim: Sim, observed: Record<string, number>): FitStats {
  return fitStats(simPairs(sim, observed).map(({ s, o }) => ({ sim: s, obs: o })));
}

function simPairs(sim: Sim, observed: Record<string, number>): { id: string; s: number; o: number; from: number; to: number }[] {
  const out: { id: string; s: number; o: number; from: number; to: number }[] = [];
  sim.graph.edges.forEach((e, i) => {
    const o = observed[e.id];
    if (o !== undefined && o > 0) out.push({ id: e.id, s: sim.metrics.flow(i), o, from: e.from, to: e.to });
  });
  return out;
}

export interface CalibrateOptions {
  seed?: number;
  hourFactor?: number; // default BUSY_HOUR
  baseVehPerHour?: number; // starting demand
  nodeBias?: Map<number, number>; // starting biases
  rounds?: number; // default 4
  warmup?: number; // seconds before the 300 s flow window is read, default 300
  window?: number; // seconds of measured flow, default 300 (the Metrics.flow window)
  level?: number;
  onProgress?: (done: number, total: number) => void;
}

export interface CalibrationResult {
  baseVehPerHour: number;
  nodeBias: Map<number, number>;
  before: FitStats;
  after: FitStats;
}

export const SCALE_CLAMP: [number, number] = [0.25, 4];
/** Overall bound on baseVehPerHour relative to the starting value. */
export const BASE_TOTAL_CLAMP: [number, number] = [1 / 16, 16];
export const BIAS_STEP_CLAMP: [number, number] = [0.5, 2];
export const BIAS_TOTAL_CLAMP: [number, number] = [0.25, 4];
const clamp = (v: number, [lo, hi]: [number, number]) => Math.min(hi, Math.max(lo, v));

/**
 * Tune demand so simulated flows on measured edges approach the observed busy-hour flows.
 * `measured` is per-direction AADT on edges with real counts (not estimates). Edges without counts
 * use class-based estimates for demand weights. Each round runs one headless sim (warm-up plus
 * the flow window), then (1) scales baseVehPerHour toward the observed total and (2) nudges
 * per-node demand multipliers by the square root of observed/simulated. When a round is worse
 * than the best so far (for example because the network saturates), the next round retries
 * halfway between the best and the failed settings. The best round by MAPE (round 0 included)
 * is returned, so `after.mape` never exceeds `before.mape`. Work is bounded by
 * (rounds + 1) x (warmup + window) simulated seconds.
 */
export function calibrate(net: Network, measured: Record<string, number>, opts: CalibrateOptions = {}): CalibrationResult {
  const base0 = opts.baseVehPerHour ?? DEFAULT_DEMAND.baseVehPerHour;
  const bias0 = new Map(opts.nodeBias ?? []);
  const observed = observedHourly(measured, opts.hourFactor ?? BUSY_HOUR);
  if (!Object.values(observed).some((v) => v > 0)) {
    return { baseVehPerHour: base0, nodeBias: bias0, before: { ...NEUTRAL_FIT }, after: { ...NEUTRAL_FIT } };
  }
  const aadt = fillEstimates(net, measured).aadt;
  const rounds = opts.rounds ?? 4;
  const seconds = (opts.warmup ?? 300) + (opts.window ?? 300);
  const seed = opts.seed ?? 1;

  let base = base0;
  let bias = bias0;
  let best: CalibrationResult | null = null;
  let before: FitStats = { ...NEUTRAL_FIT };

  for (let r = 0; r <= rounds; r++) {
    opts.onProgress?.(r, rounds + 1);
    const sim = new Sim(net, { seed, aadt, baseVehPerHour: base, nodeBias: bias, ...(opts.level !== undefined ? { level: opts.level } : {}) });
    while (sim.t < seconds) sim.step();
    const pairs = simPairs(sim, observed);
    const fit = fitStats(pairs.map((x) => ({ sim: x.s, obs: x.o })));
    if (r === 0) before = fit;
    const improved = !best || fit.mape < best.after.mape;
    if (improved) best = { baseVehPerHour: base, nodeBias: bias, before, after: fit };
    if (r === rounds) break;
    if (!improved) {
      // Overshoot (for example the network saturates): retry halfway, in log terms, between the
      // best settings and the ones that just failed.
      const b = best!;
      base = Math.sqrt(base * b.baseVehPerHour);
      const mid = new Map<number, number>();
      for (const nd of new Set([...bias.keys(), ...b.nodeBias.keys()])) mid.set(nd, Math.sqrt((bias.get(nd) ?? 1) * (b.nodeBias.get(nd) ?? 1)));
      bias = mid;
      continue;
    }

    const so = pairs.reduce((a, x) => a + x.o, 0), ss = pairs.reduce((a, x) => a + x.s, 0);
    const scale = clamp(so / Math.max(ss, 1), SCALE_CLAMP);
    base = clamp(base * scale, [base0 * BASE_TOTAL_CLAMP[0], base0 * BASE_TOTAL_CLAMP[1]]);
    // Per-node factors: geometric mean over the measured edges touching the node. The global
    // scale step above already absorbs the overall ratio, so divide it out to keep the nudge relative.
    const logs = new Map<number, { sum: number; n: number }>();
    for (const x of pairs) {
      const rel = x.o / Math.max(x.s, 1e-6) / scale;
      const f = Math.log(clamp(Math.sqrt(rel), BIAS_STEP_CLAMP));
      for (const nd of [x.from, x.to]) {
        const a = logs.get(nd) ?? { sum: 0, n: 0 };
        a.sum += f; a.n++; logs.set(nd, a);
      }
    }
    const next = new Map(bias);
    for (const [nd, a] of logs) next.set(nd, clamp((next.get(nd) ?? 1) * Math.exp(a.sum / a.n), BIAS_TOTAL_CLAMP));
    bias = next;
  }
  return { ...best!, before };
}
