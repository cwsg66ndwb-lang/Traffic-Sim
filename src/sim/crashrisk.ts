import type { Control, LngLat, NetEdge, NetNode, Network } from '../data/network';
import { SEVERITIES, type CrashRecord, type Severity } from '../data/crashes';
import { crashMultipliers, type Environment } from './environment';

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
  /** The records behind nodeCount, for per-junction reasons (angle crashes, night share). */
  nodeRecords: Map<number, CrashRecord[]>;
  matched: number;
  unmatched: number;
  total: number;
  /** Severity counts over matched crashes. */
  severityMix: Record<Severity, number>;
}

const zeroMix = (): Record<Severity, number> => ({ pdo: 0, possible: 0, minor: 0, serious: 0, fatal: 0 });

/** Match result for "no crash data loaded". */
export function emptyMatch(): CrashMatch {
  return { edgeCount: {}, nodeCount: new Map(), nodeRecords: new Map(), matched: 0, unmatched: 0, total: 0, severityMix: zeroMix() };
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
      if (nid !== null) {
        res.nodeCount.set(nid, (res.nodeCount.get(nid) ?? 0) + 1);
        const l = res.nodeRecords.get(nid);
        if (l) l.push(c); else res.nodeRecords.set(nid, [c]);
        done = true;
      }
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

// ---------------------------------------------------------------------------------------------
// Problem intersections
// ---------------------------------------------------------------------------------------------

/** A node is problematic with at least this many matched crashes and ... */
export const PROBLEM_MIN_CRASHES = 5;
/** ... an observed count at least this many times what the pooled prior rate for its control type predicts. */
export const PROBLEM_MIN_RATIO = 1.5;
/** Pseudo count that shrinks a node's own light or weather mix toward the area wide mix. */
const LOCAL_MIX_K = 5;

export interface ProblemNode {
  nodeId: number;
  lng: number;
  lat: number;
  control: NodeKey;
  crashes: number; // matched crashes over the observation period
  expectedPerYear: number; // modelled crashes per year at average conditions
  currentPerYear: number; // expectedPerYear under the clock and weather given to rankProblemNodes
  priorPerYear: number; // crashes per year the pooled rate for this control type predicts at this traffic
  excessPerYear: number; // observed per year minus priorPerYear
  ratioToPrior: number; // observed over predicted by the pooled prior, 0 when the prior predicts nothing
  multiplier: number; // current-conditions multiplier for this node, area wide times local mix
  problematic: boolean;
  reasons: string[];
}

export interface ProblemOptions {
  years: number; // observation period of the crash records
  limit?: number;
  sortBy?: 'expected' | 'excess';
  minCrashes?: number;
  minRatio?: number;
}

const isDark = (r: CrashRecord) => r.light === 'dark';
const isWet = (r: CrashRecord) => r.weather === 'rain' || r.weather === 'snow' || r.weather === 'fog';

interface AreaShare { known: number; share: number }

/** Area wide share of known records that satisfy pick. Computed once per call, not per node. */
function areaShare(all: CrashRecord[], known: (r: CrashRecord) => boolean, pick: (r: CrashRecord) => boolean): AreaShare {
  let k = 0, p = 0;
  for (const r of all) if (known(r)) { k++; if (pick(r)) p++; }
  return { known: k, share: k ? p / k : 0 };
}

/** Node specific factor: its own share of crashes in a condition over the area wide share, shrunk by sample size. */
function localFactor(own: CrashRecord[], area: AreaShare, known: (r: CrashRecord) => boolean, pick: (r: CrashRecord) => boolean): number {
  if (!area.known || area.share <= 0) return 1;
  let k = 0, p = 0;
  for (const r of own) if (known(r)) { k++; if (pick(r)) p++; }
  if (!k) return 1;
  const w = k / (k + LOCAL_MIX_K);
  const ratio = p / k / area.share;
  return 1 + w * (ratio - 1);
}

const hasLight = (r: CrashRecord) => r.light !== undefined;
const hasWeather = (r: CrashRecord) => r.weather !== undefined;

/**
 * Rank junctions by modelled crashes per year under the given conditions and flag the problem ones.
 * `rates` and `match` come from computeRates and matchCrashes, `aadt` is per direction by edge id,
 * `clockSeconds` is the absolute clock for the environment. A node is problematic when it has at
 * least PROBLEM_MIN_CRASHES matched crashes and its observed count is at least PROBLEM_MIN_RATIO
 * times what the area's pooled rate for its control type predicts at its traffic (the "prior").
 * The current multiplier is the area wide hour and weather multiplier for junctions times a local
 * factor: if it is dark (wet), the node's own share of dark (wet) crashes over the area share.
 * Reasons are plain text such as "unsignalised", "angle crashes 60%", "night crashes 45%".
 */
export function rankProblemNodes(
  net: Network,
  rates: CrashRates,
  match: CrashMatch,
  aadt: Record<string, number>,
  env: Environment | undefined,
  clockSeconds: number,
  opts: ProblemOptions,
): ProblemNode[] {
  const years = Math.max(opts.years, 1e-9);
  const minCrashes = opts.minCrashes ?? PROBLEM_MIN_CRASHES, minRatio = opts.minRatio ?? PROBLEM_MIN_RATIO;
  const inc = incomingAadt(net, aadt);
  const areaMult = env ? crashMultipliers(env, clockSeconds).node : 1;
  const dark = env ? env.lightAtClock(clockSeconds) === 'dark' : false;
  const wx = env ? env.weatherAt(clockSeconds) : 'clear';
  const wet = wx === 'rain' || wx === 'snow' || wx === 'fog';
  // Area shares only matter when dark or wet. One pass over the matched junction records per call.
  const all: CrashRecord[] = [];
  if (dark || wet) for (const l of match.nodeRecords.values()) for (const r of l) all.push(r);
  const darkArea = dark ? areaShare(all, hasLight, isDark) : null;
  const wetArea = wet ? areaShare(all, hasWeather, isWet) : null;
  const out: ProblemNode[] = [];
  for (const nd of net.nodes.values()) {
    const n = match.nodeCount.get(nd.id) ?? 0;
    const recs = match.nodeRecords.get(nd.id) ?? [];
    const key = nodeKey(nd);
    const flowPerYear = ((inc.get(nd.id) ?? 0) * 365) / 1e6; // million vehicles per year
    const expectedPerYear = (rates.nodeRate.get(nd.id) ?? 0) * flowPerYear;
    const priorPerYear = (rates.priors.node[key] ?? 0) * flowPerYear;
    const observedPerYear = n / years;
    const ratio = priorPerYear > 0 ? observedPerYear / priorPerYear : 0;
    let local = 1;
    if (darkArea) local *= localFactor(recs, darkArea, hasLight, isDark);
    if (wetArea) local *= localFactor(recs, wetArea, hasWeather, isWet);
    const multiplier = areaMult * local;
    const problematic = n >= minCrashes && ratio >= minRatio;
    const reasons: string[] = [];
    if (key === 'none') reasons.push('uncontrolled');
    else if (key === 'stop') reasons.push('unsignalised (stop or yield)');
    else if (key === 'signal') reasons.push('signalised');
    else reasons.push('roundabout');
    if (n > 0 && ratio > 0) reasons.push(`${ratio.toFixed(1)}x the ${key} prior`);
    const angle = recs.filter((r) => (r.manner ?? '').toUpperCase().includes('ANGLE')).length;
    if (recs.length >= 3 && angle / recs.length >= 0.4) reasons.push(`angle crashes ${Math.round((angle / recs.length) * 100)}%`);
    const lightKnown = recs.filter((r) => r.light !== undefined);
    if (lightKnown.length >= 3) {
      const share = lightKnown.filter(isDark).length / lightKnown.length;
      if (share >= 0.35) reasons.push(`night crashes ${Math.round(share * 100)}%`);
    }
    const wxKnown = recs.filter((r) => r.weather !== undefined);
    if (wxKnown.length >= 3) {
      const share = wxKnown.filter(isWet).length / wxKnown.length;
      if (share >= 0.25) reasons.push(`wet weather crashes ${Math.round(share * 100)}%`);
    }
    out.push({
      nodeId: nd.id, lng: nd.lng, lat: nd.lat, control: key, crashes: n,
      expectedPerYear, currentPerYear: expectedPerYear * multiplier, priorPerYear,
      excessPerYear: observedPerYear - priorPerYear, ratioToPrior: ratio, multiplier, problematic, reasons,
    });
  }
  const byExcess = opts.sortBy === 'excess';
  out.sort((a, b) => {
    if (a.problematic !== b.problematic) return a.problematic ? -1 : 1;
    const d = byExcess ? b.excessPerYear * b.multiplier - a.excessPerYear * a.multiplier : b.currentPerYear - a.currentPerYear;
    return d || a.nodeId - b.nodeId;
  });
  return opts.limit !== undefined ? out.slice(0, opts.limit) : out;
}
