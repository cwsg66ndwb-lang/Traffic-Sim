import type { Control, LngLat, NetEdge, NetNode, Network } from '../data/network';
import { SEVERITIES, type CrashRecord, type Severity } from '../data/crashes';

type XY = [number, number];

// ---------------------------------------------------------------------------------------------
// Matching crashes to the network
// ---------------------------------------------------------------------------------------------

export interface CrashMatchOptions {
  edgeMaxDist: number; // m, crash to road centreline
  nodeMaxDist: number; // m, junction crash to node
  cell: number; // spatial grid cell size in meters
}
export const DEFAULT_CRASH_MATCH: CrashMatchOptions = { edgeMaxDist: 30, nodeMaxDist: 40, cell: 100 };

export interface CrashMatch {
  /** Crashes per directed edge id. An undirected road with a twin splits each crash 0.5 / 0.5. */
  edgeCount: Record<string, number>;
  nodeCount: Map<number, number>;
  matched: number;
  unmatched: number;
  total: number;
  /** Severity counts over matched crashes. */
  severityMix: Record<Severity, number>;
}

const zeroMix = (): Record<Severity, number> => ({ pdo: 0, possible: 0, minor: 0, serious: 0, fatal: 0 });

/** Match result for "no crash data loaded". */
export function emptyMatch(): CrashMatch {
  return { edgeCount: {}, nodeCount: new Map(), matched: 0, unmatched: 0, total: 0, severityMix: zeroMix() };
}

function distToSeg(p: XY, a: XY, b: XY): number {
  const dx = b[0] - a[0], dy = b[1] - a[1];
  const l2 = dx * dx + dy * dy;
  const t = l2 === 0 ? 0 : Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / l2));
  return Math.hypot(p[0] - (a[0] + t * dx), p[1] - (a[1] + t * dy));
}

const reverseId = (e: NetEdge) => `${e.wayId}:${e.to}>${e.from}`;

/**
 * Match crashes to the network. Non-junction crashes go to the nearest edge (direction ignored)
 * within edgeMaxDist. Junction crashes go to the nearest node within nodeMaxDist, falling back to
 * the nearest edge. A crash on a two-way road is split equally between the edge and its twin.
 * Uses a grid index so thousands of crashes against thousands of edges stay fast.
 */
export function matchCrashes(net: Network, crashes: CrashRecord[], opts: Partial<CrashMatchOptions> = {}): CrashMatch {
  const o = { ...DEFAULT_CRASH_MATCH, ...opts };
  const res = emptyMatch();
  res.total = crashes.length;
  if (!crashes.length) return res;

  let lat = 0, n = 0;
  for (const nd of net.nodes.values()) { lat += nd.lat; n++; }
  if (!n) for (const c of crashes) { lat += c.lat; n++; }
  const k = Math.cos(((n ? lat / n : 0) * Math.PI) / 180);
  const proj = (c: LngLat): XY => [c[0] * 111320 * k, c[1] * 110540];

  const key = (cx: number, cy: number) => cx + ',' + cy;
  const edgeGrid = new Map<string, { e: NetEdge; pts: XY[] }[]>();
  for (const e of net.edges) {
    const pts = e.geometry.map(proj);
    const item = { e, pts };
    let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
    for (const p of pts) { x0 = Math.min(x0, p[0]); x1 = Math.max(x1, p[0]); y0 = Math.min(y0, p[1]); y1 = Math.max(y1, p[1]); }
    for (let cx = Math.floor((x0 - o.edgeMaxDist) / o.cell); cx <= Math.floor((x1 + o.edgeMaxDist) / o.cell); cx++) {
      for (let cy = Math.floor((y0 - o.edgeMaxDist) / o.cell); cy <= Math.floor((y1 + o.edgeMaxDist) / o.cell); cy++) {
        const kk = key(cx, cy);
        const l = edgeGrid.get(kk);
        if (l) l.push(item); else edgeGrid.set(kk, [item]);
      }
    }
  }
  const nodeGrid = new Map<string, { id: number; p: XY }[]>();
  for (const nd of net.nodes.values()) {
    const p = proj([nd.lng, nd.lat]);
    const kk = key(Math.floor(p[0] / o.cell), Math.floor(p[1] / o.cell));
    const item = { id: nd.id, p };
    const l = nodeGrid.get(kk);
    if (l) l.push(item); else nodeGrid.set(kk, [item]);
  }

  const ids = new Set(net.edges.map((e) => e.id));

  const nearestEdge = (p: XY): NetEdge | null => {
    const list = edgeGrid.get(key(Math.floor(p[0] / o.cell), Math.floor(p[1] / o.cell)));
    if (!list) return null;
    let best: NetEdge | null = null, bestD = o.edgeMaxDist;
    for (const { e, pts } of list) {
      for (let i = 0; i + 1 < pts.length; i++) {
        const d = distToSeg(p, pts[i], pts[i + 1]);
        if (d <= bestD) { bestD = d; best = e; }
      }
    }
    return best;
  };
  const nearestNode = (p: XY): number | null => {
    const cx = Math.floor(p[0] / o.cell), cy = Math.floor(p[1] / o.cell);
    const r = Math.ceil(o.nodeMaxDist / o.cell);
    let best: number | null = null, bestD = o.nodeMaxDist;
    for (let x = cx - r; x <= cx + r; x++) for (let y = cy - r; y <= cy + r; y++) {
      const l = nodeGrid.get(key(x, y));
      if (!l) continue;
      for (const nd of l) {
        const d = Math.hypot(p[0] - nd.p[0], p[1] - nd.p[1]);
        if (d <= bestD) { bestD = d; best = nd.id; }
      }
    }
    return best;
  };

  for (const c of crashes) {
    const p = proj([c.lng, c.lat]);
    let done = false;
    if (c.junction) {
      const nid = nearestNode(p);
      if (nid !== null) { res.nodeCount.set(nid, (res.nodeCount.get(nid) ?? 0) + 1); done = true; }
    }
    if (!done) {
      const e = nearestEdge(p);
      if (e) {
        const rid = reverseId(e);
        if (ids.has(rid)) {
          res.edgeCount[e.id] = (res.edgeCount[e.id] ?? 0) + 0.5;
          res.edgeCount[rid] = (res.edgeCount[rid] ?? 0) + 0.5;
        } else {
          res.edgeCount[e.id] = (res.edgeCount[e.id] ?? 0) + 1;
        }
        done = true;
      }
    }
    if (done) { res.matched++; res.severityMix[c.severity]++; } else res.unmatched++;
  }
  return res;
}

// ---------------------------------------------------------------------------------------------
// Exposure and rates
// ---------------------------------------------------------------------------------------------

/**
 * Order-of-magnitude placeholder rates (crashes per million vehicles). They are used only where
 * local data is missing: a class or control type with no exposure in the area, or no crash data
 * at all. They are not calibrated to any dataset.
 */
export const PRIOR_EDGE_RATE: Record<string, number> = {
  motorway: 0.3, trunk: 0.6, primary: 0.9, secondary: 0.8, tertiary: 0.6,
  unclassified: 0.5, residential: 0.4, living_street: 0.3,
};
const DEFAULT_EDGE_PRIOR = 0.4;
export function priorEdgeRate(highway: string): number {
  const base = highway.endsWith('_link') ? highway.slice(0, -5) : highway;
  return (PRIOR_EDGE_RATE[base] ?? DEFAULT_EDGE_PRIOR) * (highway.endsWith('_link') ? 0.8 : 1);
}

export type NodeKey = 'none' | 'stop' | 'signal' | 'roundabout';
export const PRIOR_NODE_RATE: Record<NodeKey, number> = { none: 0.05, stop: 0.3, signal: 0.6, roundabout: 0.3 };

/** Control type used for node priors and CMFs. Yield signs are grouped with stop signs. */
export function nodeKey(n: { control: Control; roundabout: boolean }): NodeKey {
  if (n.roundabout) return 'roundabout';
  if (n.control === 'yield') return 'stop';
  return n.control;
}

/** Pseudo exposure, in million vehicles, that weighs the class prior in the blend. */
export const PRIOR_WEIGHT_MVM = 0.5;

/** Millions of vehicles passing in `years` at a per-direction AADT. */
export function exposureMvm(aadtPerDirection: number, years: number): number {
  return (aadtPerDirection * 365 * years) / 1e6;
}

export interface CrashRates {
  edgeRate: Record<string, number>; // crashes per million vehicles traversing the directed edge
  nodeRate: Map<number, number>; // crashes per million vehicles entering the node
  priors: { edge: Record<string, number>; node: Record<NodeKey, number> };
}

function incomingAadt(net: Network, aadt: Record<string, number>): Map<number, number> {
  const m = new Map<number, number>();
  for (const e of net.edges) m.set(e.to, (m.get(e.to) ?? 0) + (aadt[e.id] ?? 0));
  return m;
}

/**
 * Per-location crash rates. rate = (n + K * prior) / (E + K), with n the observed crashes, E the
 * exposure in million vehicles over `years` and K = PRIOR_WEIGHT_MVM. The prior is the pooled
 * observed rate of the same highway class (edges) or control type (nodes) in this area, or the
 * placeholder table when the class has no exposure or no observed crashes. Without crash data
 * (match.total is 0) the tables alone are used.
 */
export function computeRates(
  net: Network,
  match: CrashMatch,
  aadtByEdge: Record<string, number>,
  years: number,
): CrashRates {
  const useLocal = match.total > 0;
  const inc = incomingAadt(net, aadtByEdge);

  const clsN = new Map<string, number>(), clsE = new Map<string, number>();
  for (const e of net.edges) {
    clsN.set(e.highway, (clsN.get(e.highway) ?? 0) + (match.edgeCount[e.id] ?? 0));
    clsE.set(e.highway, (clsE.get(e.highway) ?? 0) + exposureMvm(aadtByEdge[e.id] ?? 0, years));
  }
  const edgePrior: Record<string, number> = {};
  for (const e of net.edges) {
    if (e.highway in edgePrior) continue;
    const n = clsN.get(e.highway) ?? 0, E = clsE.get(e.highway) ?? 0;
    edgePrior[e.highway] = useLocal && E > 0 && n > 0 ? n / E : priorEdgeRate(e.highway);
  }

  const keyN = new Map<NodeKey, number>(), keyE = new Map<NodeKey, number>();
  for (const nd of net.nodes.values()) {
    const k = nodeKey(nd);
    keyN.set(k, (keyN.get(k) ?? 0) + (match.nodeCount.get(nd.id) ?? 0));
    keyE.set(k, (keyE.get(k) ?? 0) + exposureMvm(inc.get(nd.id) ?? 0, years));
  }
  const nodePrior = { ...PRIOR_NODE_RATE };
  for (const k of Object.keys(PRIOR_NODE_RATE) as NodeKey[]) {
    const n = keyN.get(k) ?? 0, E = keyE.get(k) ?? 0;
    if (useLocal && E > 0 && n > 0) nodePrior[k] = n / E;
  }

  const K = PRIOR_WEIGHT_MVM;
  const edgeRate: Record<string, number> = {};
  for (const e of net.edges) {
    const n = useLocal ? match.edgeCount[e.id] ?? 0 : 0;
    const E = exposureMvm(aadtByEdge[e.id] ?? 0, years);
    edgeRate[e.id] = (n + K * edgePrior[e.highway]) / (E + K);
  }
  const nodeRate = new Map<number, number>();
  for (const nd of net.nodes.values()) {
    const n = useLocal ? match.nodeCount.get(nd.id) ?? 0 : 0;
    const E = exposureMvm(inc.get(nd.id) ?? 0, years);
    nodeRate.set(nd.id, (n + K * nodePrior[nodeKey(nd)]) / (E + K));
  }
  return { edgeRate, nodeRate, priors: { edge: edgePrior, node: nodePrior } };
}

// ---------------------------------------------------------------------------------------------
// Crash modification factors
// ---------------------------------------------------------------------------------------------

export interface Cmf {
  id: string;
  label: string;
  factor: number | string; // number, or a formula for the speed model
  source: string;
  approx: true; // always labelled approximate in the UI
}

export const CMFS: Cmf[] = [
  { id: 'signal-to-roundabout', label: 'Signal to roundabout', factor: 0.52, source: 'FHWA / NCHRP Report 572 style all-severity reduction of about 48 percent', approx: true },
  { id: 'stop-to-roundabout', label: 'Stop or yield control to roundabout', factor: 0.53, source: 'FHWA / NCHRP Report 572 style all-severity reduction of about 47 percent', approx: true },
  { id: 'none-to-roundabout', label: 'Uncontrolled junction to roundabout', factor: 0.53, source: 'Same figure as stop control, assumed', approx: true },
  { id: 'speed', label: 'Speed limit change', factor: '(new / old)^2, clamped to 0.25 to 4', source: 'Nilsson power model with exponent 2 for all crashes, approximation', approx: true },
];

export function describeCmfs(): Cmf[] {
  return CMFS.map((c) => ({ ...c }));
}

/** Crash modification factor for changing a node's control. 1 means no change is claimed. */
export function cmfForNodeChange(oldKey: NodeKey | Control, newKey: NodeKey | Control): number {
  if (newKey !== 'roundabout' || oldKey === 'roundabout') return 1;
  if (oldKey === 'signal') return 0.52;
  return 0.53; // stop, yield, none
}

export function cmfForSpeedChange(oldKmh: number, newKmh: number): number {
  if (!(oldKmh > 0) || !(newKmh > 0)) return 1;
  return Math.max(0.25, Math.min(4, (newKmh / oldKmh) ** 2));
}

/**
 * Rates for an edited network. `baseNet` is the unedited import (Editor.baseNet) that `baseRates`
 * was computed on. Locations that exist in the base keep their rate, scaled by the node control
 * CMF or the speed CMF. New edges and nodes (negative ids) get the class or control prior.
 */
export function adjustRatesForEdits(baseNet: Network, editedNet: Network, baseRates: CrashRates): CrashRates {
  const baseEdges = new Map(baseNet.edges.map((e) => [e.id, e]));
  const edgeRate: Record<string, number> = {};
  for (const e of editedNet.edges) {
    const old = baseEdges.get(e.id);
    const r = baseRates.edgeRate[e.id];
    if (old && r !== undefined) edgeRate[e.id] = r * cmfForSpeedChange(old.speedLimit, e.speedLimit);
    else edgeRate[e.id] = baseRates.priors.edge[e.highway] ?? priorEdgeRate(e.highway);
  }
  const nodeRate = new Map<number, number>();
  for (const nd of editedNet.nodes.values()) {
    const old: NetNode | undefined = baseNet.nodes.get(nd.id);
    const r = baseRates.nodeRate.get(nd.id);
    if (old && r !== undefined) nodeRate.set(nd.id, r * cmfForNodeChange(nodeKey(old), nodeKey(nd)));
    else nodeRate.set(nd.id, baseRates.priors.node[nodeKey(nd)]);
  }
  return { edgeRate, nodeRate, priors: baseRates.priors };
}

// ---------------------------------------------------------------------------------------------
// Totals and severity
// ---------------------------------------------------------------------------------------------

/** Expected crashes per year over the whole network at the given per-direction AADT. */
export function expectedCrashesPerYear(net: Network, rates: CrashRates, aadtByEdge: Record<string, number>): number {
  let sum = 0;
  for (const e of net.edges) sum += (rates.edgeRate[e.id] ?? 0) * ((aadtByEdge[e.id] ?? 0) * 365) / 1e6;
  const inc = incomingAadt(net, aadtByEdge);
  for (const nd of net.nodes.values()) sum += (rates.nodeRate.get(nd.id) ?? 0) * ((inc.get(nd.id) ?? 0) * 365) / 1e6;
  return sum;
}

export const DEFAULT_SEVERITY_MIX: Record<Severity, number> = { pdo: 0.8, possible: 0.1, minor: 0.07, serious: 0.02, fatal: 0.01 };
const MIN_SEVERITY_SAMPLE = 20;

/** Severity probabilities from matched crashes, or the default mix when fewer than 20 matched. */
export function severityDistribution(match: CrashMatch): Record<Severity, number> {
  if (match.matched < MIN_SEVERITY_SAMPLE) return { ...DEFAULT_SEVERITY_MIX };
  const total = SEVERITIES.reduce((s, k) => s + match.severityMix[k], 0);
  if (total <= 0) return { ...DEFAULT_SEVERITY_MIX };
  const out = zeroMix();
  for (const k of SEVERITIES) out[k] = match.severityMix[k] / total;
  return out;
}
