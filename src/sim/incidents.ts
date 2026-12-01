import type { Network, LngLat } from '../data/network';
import type { Severity } from '../data/crashes';
import type { Graph } from './graph';
import { DEFAULT_SEVERITY_MIX, type CrashRates } from './crashrisk';

/**
 * Rough typical lane-blocking durations in seconds per severity. These are order-of-magnitude
 * placeholders for how long a lane stays blocked, not Tennessee data.
 */
export const DEFAULT_CLEARANCE_S: Record<Severity, number> = { pdo: 1200, possible: 1800, minor: 2400, serious: 3600, fatal: 10800 };

export const DEFAULT_MAX_ACTIVE = 6;

/** Input to the simulation. Arrays are indexed by edge index in the Sim graph. */
export interface CrashModel {
  edgeProb: Float64Array; // probability a vehicle traversing the edge crashes on it
  nodeProb: Float64Array; // probability a vehicle leaving the edge through its end node crashes there
  frequencyScale?: number; // multiplies both probabilities (default 1)
  severityMix?: Record<Severity, number>;
  clearanceSeconds?: Record<Severity, number>;
  maxActive?: number;
}

export interface CrashLogEntry {
  id: number;
  t: number;
  edge: number; // edge index
  edgeId: string;
  lngLat: LngLat;
  severity: Severity;
  vehicles: number;
  clearAt: number;
  cleared: boolean;
}

export interface CrashStats {
  count: number; // crashes simulated so far
  expected: number; // deterministic risk: sum of edgeProb + nodeProb per edge traversal. Excludes frequencyScale, includes the time of day and weather multipliers
  activeIncidents: number;
  bySeverity: Record<Severity, number>;
  blockedDelaySeconds: number;
  blockedDelayMinutes: number;
  log: CrashLogEntry[];
}

export interface CrashModelOptions {
  frequencyScale?: number;
  severityMix?: Record<Severity, number>;
  clearanceSeconds?: Record<Severity, number>;
  maxActive?: number;
}

/** Convert per-million-vehicle rates keyed by edge id and node id into per-edge probabilities. */
export function buildCrashModel(graph: Graph, net: Network, rates: CrashRates, opts: CrashModelOptions = {}): CrashModel {
  const n = graph.edges.length;
  const edgeProb = new Float64Array(n), nodeProb = new Float64Array(n);
  graph.edges.forEach((e, i) => {
    edgeProb[i] = Math.max(0, rates.edgeRate[e.id] ?? 0) * 1e-6;
    nodeProb[i] = net.nodes.has(e.to) ? Math.max(0, rates.nodeRate.get(e.to) ?? 0) * 1e-6 : 0;
  });
  return {
    edgeProb, nodeProb,
    frequencyScale: opts.frequencyScale,
    severityMix: opts.severityMix ?? { ...DEFAULT_SEVERITY_MIX },
    clearanceSeconds: opts.clearanceSeconds ?? { ...DEFAULT_CLEARANCE_S },
    maxActive: opts.maxActive,
  };
}
