import { haversine, type LngLat, type Network, type NetEdge, type NetNode } from '../data/network';
import { DEFAULT_TIMING, type SignalTiming } from '../sim/intersections';

export type ControlKind = 'none' | 'stop' | 'signal' | 'roundabout';

export type EditOp =
  | { type: 'addRoad'; points: LngLat[]; lanes: number; speed: number; oneway: boolean; highway: string }
  | { type: 'setRoad'; wayId: number; lanes?: number; speed?: number }
  | { type: 'deleteRoad'; wayId: number }
  | { type: 'deleteSection'; edgeIds: string[]; pruneStubs?: boolean }
  | { type: 'setControl'; nodeId: number; control: ControlKind }
  | { type: 'setTiming'; timing: SignalTiming };

export const SNAP_NODE_M = 15;
export const SNAP_EDGE_M = 12;
export const MAX_LANES = 6;
/** A dead-end fragment this short or shorter, left behind by a section delete, counts as an orphan stub. */
export const STUB_MAX_M = 150;

interface Counters { nextNode: number; nextWay: number }

function toMeters(p: LngLat, ref: LngLat): [number, number] {
  const k = Math.cos((ref[1] * Math.PI) / 180);
  return [(p[0] - ref[0]) * 111320 * k, (p[1] - ref[1]) * 110540];
}

export function nearestNode(net: Network, p: LngLat, maxM: number): NetNode | null {
  let best: NetNode | null = null, bd = maxM;
  for (const n of net.nodes.values()) {
    if (Math.abs(n.lat - p[1]) > 0.001 || Math.abs(n.lng - p[0]) > 0.002) continue;
    const d = haversine(p, [n.lng, n.lat]);
    if (d <= bd) { bd = d; best = n; }
  }
  return best;
}

/** Closest point on a (straight) edge. t is the fraction along the edge from its start. */
export function nearestEdge(net: Network, p: LngLat, maxM: number): { index: number; t: number; dist: number } | null {
  let best: { index: number; t: number; dist: number } | null = null;
  for (let i = 0; i < net.edges.length; i++) {
    const g = net.edges[i].geometry;
    const a = g[0], b = g[g.length - 1];
    if (Math.abs(a[1] - p[1]) > 0.01 || Math.abs(a[0] - p[0]) > 0.01) continue;
    const [bx, by] = toMeters(b, a), [px, py] = toMeters(p, a);
    const len2 = bx * bx + by * by;
    const t = len2 > 0 ? Math.min(1, Math.max(0, (px * bx + py * by) / len2)) : 0;
    const dist = Math.hypot(px - bx * t, py - by * t);
    if (dist <= maxM && (!best || dist < best.dist)) best = { index: i, t, dist };
  }
  return best;
}

export interface SnapResult { point: LngLat; kind: 'node' | 'edge' | 'free'; nodeId?: number; edgeIndex?: number }

/** Where a tapped point would attach: an intersection, a point on an existing road, or free space. */
export function snapPoint(net: Network, p: LngLat, nodeM: number, edgeM: number): SnapResult {
  const n = nearestNode(net, p, nodeM);
  if (n) return { point: [n.lng, n.lat], kind: 'node', nodeId: n.id };
  const ne = nearestEdge(net, p, edgeM);
  if (ne) {
    const g = net.edges[ne.index].geometry;
    const a = g[0], b = g[g.length - 1];
    return { point: [a[0] + (b[0] - a[0]) * ne.t, a[1] + (b[1] - a[1]) * ne.t], kind: 'edge', edgeIndex: ne.index };
  }
  return { point: p, kind: 'free' };
}

const edgeId = (wayId: number, from: number, to: number) => `${wayId}:${from}>${to}`;

function makeEdge(net: Network, proto: Pick<NetEdge, 'wayId' | 'highway' | 'lanes' | 'speedLimit'>, from: number, to: number): NetEdge {
  const a = net.nodes.get(from)!, b = net.nodes.get(to)!;
  const ga: LngLat = [a.lng, a.lat], gb: LngLat = [b.lng, b.lat];
  return { id: edgeId(proto.wayId, from, to), from, to, wayId: proto.wayId, highway: proto.highway, length: haversine(ga, gb), lanes: proto.lanes, speedLimit: proto.speedLimit, geometry: [ga, gb] };
}

function addNode(net: Network, c: Counters, p: LngLat): number {
  const id = c.nextNode--;
  net.nodes.set(id, { id, lng: p[0], lat: p[1], control: 'none', roundabout: false });
  return id;
}

/** Split an edge (and its opposite twin, if any) at fraction t. Returns the new node id. */
export function splitEdge(net: Network, c: Counters, index: number, t: number): number {
  const e = net.edges[index];
  const a = net.nodes.get(e.from)!, b = net.nodes.get(e.to)!;
  const mid = addNode(net, c, [a.lng + (b.lng - a.lng) * t, a.lat + (b.lat - a.lat) * t]);
  const twinIdx = net.edges.findIndex((x) => x.from === e.to && x.to === e.from && x.wayId === e.wayId);
  const twin = twinIdx >= 0 ? net.edges[twinIdx] : null;
  const drop = new Set([index, twinIdx]);
  net.edges = net.edges.filter((_, i) => !drop.has(i));
  net.edges.push(makeEdge(net, e, e.from, mid), makeEdge(net, e, mid, e.to));
  if (twin) net.edges.push(makeEdge(net, twin, twin.from, mid), makeEdge(net, twin, mid, twin.to));
  return mid;
}

function resolvePoint(net: Network, c: Counters, p: LngLat): number {
  const n = nearestNode(net, p, SNAP_NODE_M);
  if (n) return n.id;
  const ne = nearestEdge(net, p, SNAP_EDGE_M);
  if (ne) return splitEdge(net, c, ne.index, ne.t);
  return addNode(net, c, p);
}

function pruneNodes(net: Network): void {
  const used = new Set<number>();
  for (const e of net.edges) { used.add(e.from); used.add(e.to); }
  for (const id of [...net.nodes.keys()]) if (!used.has(id)) net.nodes.delete(id);
}

export interface RoadSection {
  edgeIds: string[];
  nodeIds: number[];
  lengthM: number;
  lanes: number;
  highway: string;
  wayIds: number[];
  endNodes: [number, number];
}

type Adj = Map<number, Map<number, NetEdge[]>>;

function buildAdj(net: Network, skip?: Set<string>): Adj {
  const adj: Adj = new Map();
  const put = (a: number, b: number, e: NetEdge) => {
    let m = adj.get(a);
    if (!m) adj.set(a, (m = new Map()));
    const l = m.get(b);
    if (l) l.push(e); else m.set(b, [e]);
  };
  for (const e of net.edges) {
    if (skip?.has(e.id)) continue;
    put(e.from, e.to, e); put(e.to, e.from, e);
  }
  return adj;
}

/** Every edge (both directions) joining consecutive nodes of the chain, without duplicates. */
function chainEdges(adj: Adj, nodeIds: number[]): NetEdge[] {
  const seen = new Set<string>(), out: NetEdge[] = [];
  for (let i = 0; i + 1 < nodeIds.length; i++) {
    for (const e of adj.get(nodeIds[i])?.get(nodeIds[i + 1]) ?? []) if (!seen.has(e.id)) { seen.add(e.id); out.push(e); }
  }
  return out;
}

const pairLength = (adj: Adj, a: number, b: number) => Math.max(0, ...(adj.get(a)?.get(b) ?? []).map((e) => e.length));

/**
 * The stretch of road containing an edge, running between intersections, controlled nodes,
 * roundabouts or dead ends. It can span several OSM ways and nodes.
 */
export function roadSection(net: Network, edgeIndex: number): RoadSection | null {
  const sel = net.edges[edgeIndex];
  if (!sel) return null;
  const adj = buildAdj(net);
  const passes = (id: number) => {
    const n = net.nodes.get(id);
    return !!n && adj.get(id)?.size === 2 && n.control === 'none' && !n.roundabout;
  };
  const visited = new Set<number>([sel.from, sel.to]);
  const walk = (start: number, prev: number): number[] => {
    const out: number[] = [];
    let cur = start, before = prev;
    while (passes(cur)) {
      const next = [...adj.get(cur)!.keys()].find((k) => k !== before);
      if (next === undefined || visited.has(next)) break;
      visited.add(next);
      out.push(next);
      before = cur; cur = next;
    }
    return out;
  };
  const fwd = walk(sel.to, sel.from);
  const back = walk(sel.from, sel.to);
  const nodeIds = [...back.reverse(), sel.from, sel.to, ...fwd];
  const edges = chainEdges(adj, nodeIds);
  let lengthM = 0;
  for (let i = 0; i + 1 < nodeIds.length; i++) lengthM += pairLength(adj, nodeIds[i], nodeIds[i + 1]);
  return {
    edgeIds: edges.map((e) => e.id), nodeIds, lengthM, lanes: Math.max(...edges.map((e) => e.lanes)),
    highway: sel.highway, wayIds: [...new Set(edges.map((e) => e.wayId))],
    endNodes: [nodeIds[0], nodeIds[nodeIds.length - 1]],
  };
}

export interface StubInfo { edgeIds: string[]; lengthM: number; count: number; kept: { nodeId: number; lengthM: number }[] }

/**
 * Dead-end fragments created by removing the given edges. From each end node that is left with a
 * single neighbour, follow the chain to the next intersection. Chains up to STUB_MAX_M are stubs,
 * longer ones are real dead-end roads and are only reported in `kept`.
 */
export function findStubs(net: Network, removedEdgeIds: Iterable<string>): StubInfo {
  const removed = new Set(removedEdgeIds);
  const adj = buildAdj(net, removed);
  const ends = new Set<number>();
  for (const e of net.edges) if (removed.has(e.id)) { ends.add(e.from); ends.add(e.to); }
  const info: StubInfo = { edgeIds: [], lengthM: 0, count: 0, kept: [] };
  const taken = new Set<string>();
  for (const end of [...ends].sort((a, b) => a - b)) {
    if (adj.get(end)?.size !== 1) continue;
    const chain = [end];
    const seen = new Set<number>(chain);
    for (;;) {
      const last = chain[chain.length - 1];
      const nb = adj.get(last)!;
      if (chain.length > 1 && nb.size !== 2) break;
      const next = [...nb.keys()].find((k) => !seen.has(k));
      if (next === undefined) break;
      seen.add(next); chain.push(next);
    }
    let len = 0;
    for (let i = 0; i + 1 < chain.length; i++) len += pairLength(adj, chain[i], chain[i + 1]);
    if (len <= STUB_MAX_M) {
      const es = chainEdges(adj, chain).filter((e) => !taken.has(e.id));
      for (const e of es) { taken.add(e.id); info.edgeIds.push(e.id); }
      info.lengthM += len; info.count++;
    } else info.kept.push({ nodeId: end, lengthM: len });
  }
  return info;
}

function componentCount(adj: Adj): number {
  const seen = new Set<number>();
  let n = 0;
  for (const start of adj.keys()) {
    if (seen.has(start)) continue;
    n++;
    const stack = [start];
    seen.add(start);
    while (stack.length) for (const k of adj.get(stack.pop()!)!.keys()) if (!seen.has(k)) { seen.add(k); stack.push(k); }
  }
  return n;
}

export interface SectionPreview {
  section: RoadSection;
  stubEdgeIds: string[];
  stubLengthM: number;
  stubCount: number;
  keptDeadEnds: { nodeId: number; lengthM: number }[];
  /** True when deleting (with stubs) leaves more disconnected parts of the map than before. */
  splitsNetwork: boolean;
}

export function previewSectionDelete(net: Network, edgeIndex: number): SectionPreview | null {
  const section = roadSection(net, edgeIndex);
  if (!section) return null;
  const stubs = findStubs(net, section.edgeIds);
  const gone = new Set([...section.edgeIds, ...stubs.edgeIds]);
  return {
    section, stubEdgeIds: stubs.edgeIds, stubLengthM: stubs.lengthM, stubCount: stubs.count, keptDeadEnds: stubs.kept,
    splitsNetwork: componentCount(buildAdj(net, gone)) > componentCount(buildAdj(net)),
  };
}

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

/** Apply one edit to a network in place. Deterministic given the same counters. */
export function applyOp(net: Network, op: EditOp, c: Counters, state: { timing: SignalTiming }): void {
  switch (op.type) {
    case 'addRoad': {
      const wayId = c.nextWay--;
      const proto = { wayId, highway: op.highway, lanes: clamp(Math.round(op.lanes), 1, MAX_LANES), speedLimit: clamp(Math.round(op.speed), 5, 130) };
      let prev: number | null = null;
      for (const p of op.points) {
        const id = resolvePoint(net, c, p);
        if (prev !== null && id !== prev) {
          const has = (f: number, t: number) => net.edges.some((e) => e.from === f && e.to === t);
          if (!has(prev, id)) net.edges.push(makeEdge(net, proto, prev, id));
          if (!op.oneway && !has(id, prev)) net.edges.push(makeEdge(net, proto, id, prev));
        }
        prev = id;
      }
      pruneNodes(net);
      break;
    }
    case 'setRoad':
      for (const e of net.edges) {
        if (e.wayId !== op.wayId) continue;
        if (op.lanes !== undefined) e.lanes = clamp(Math.round(op.lanes), 1, MAX_LANES);
        if (op.speed !== undefined) e.speedLimit = clamp(Math.round(op.speed), 5, 130);
      }
      break;
    case 'deleteRoad':
      net.edges = net.edges.filter((e) => e.wayId !== op.wayId);
      pruneNodes(net);
      break;
    case 'deleteSection': {
      const gone = new Set(op.edgeIds);
      if (op.pruneStubs) for (const id of findStubs(net, op.edgeIds).edgeIds) gone.add(id);
      net.edges = net.edges.filter((e) => !gone.has(e.id));
      pruneNodes(net);
      break;
    }
    case 'setControl': {
      const n = net.nodes.get(op.nodeId);
      if (!n) break;
      n.roundabout = op.control === 'roundabout';
      n.control = op.control === 'roundabout' ? 'yield' : op.control;
      break;
    }
    case 'setTiming':
      state.timing = { ...op.timing };
      break;
  }
}

/** Returns a list of consistency problems (empty when the network is sound). */
export function checkNetwork(net: Network): string[] {
  const problems: string[] = [];
  const ids = new Set<string>();
  for (const e of net.edges) {
    if (ids.has(e.id)) problems.push(`duplicate edge id ${e.id}`);
    ids.add(e.id);
    if (!net.nodes.has(e.from) || !net.nodes.has(e.to)) problems.push(`edge ${e.id} references a missing node`);
    if (e.from === e.to) problems.push(`edge ${e.id} is a loop`);
    if (!(e.length > 0)) problems.push(`edge ${e.id} has no length`);
    if (e.lanes < 1) problems.push(`edge ${e.id} has no lanes`);
  }
  const used = new Set<number>();
  for (const e of net.edges) { used.add(e.from); used.add(e.to); }
  for (const id of net.nodes.keys()) if (!used.has(id)) problems.push(`node ${id} is orphaned`);
  return problems;
}

export function cloneNetwork(net: Network): Network {
  return { nodes: new Map([...net.nodes].map(([k, v]) => [k, { ...v }])), edges: net.edges.map((e) => ({ ...e, geometry: e.geometry.map((p) => [...p] as LngLat) })) };
}

/**
 * Edit session over an imported base network. The edit log is the source of truth: undo and
 * redo replay the log on a clone of the base, so a saved log can be re-applied to the same import.
 */
export class Editor {
  net: Network;
  timing: SignalTiming = { ...DEFAULT_TIMING };
  private ops: EditOp[] = [];
  private redoStack: EditOp[] = [];
  private counters: Counters = { nextNode: -1, nextWay: -1 };

  constructor(private base: Network) { this.net = cloneNetwork(base); }

  /** The unedited imported network. Crash rate CMFs compare it with `net`. */
  get baseNet(): Network { return this.base; }
  get log(): EditOp[] { return this.ops.slice(); }
  get canUndo(): boolean { return this.ops.length > 0; }
  get canRedo(): boolean { return this.redoStack.length > 0; }

  apply(op: EditOp): void {
    applyOp(this.net, op, this.counters, this);
    this.ops.push(op);
    this.redoStack = [];
  }

  undo(): boolean {
    const op = this.ops.pop();
    if (!op) return false;
    this.redoStack.push(op);
    this.replay();
    return true;
  }

  redo(): boolean {
    const op = this.redoStack.pop();
    if (!op) return false;
    this.ops.push(op);
    this.replay();
    return true;
  }

  /** Replace the edit log (for example when loading a saved scenario) and rebuild. */
  load(ops: EditOp[]): void {
    const prev = { ops: this.ops, redo: this.redoStack };
    this.ops = ops.slice();
    this.redoStack = [];
    try {
      this.replay();
    } catch (e) {
      this.ops = prev.ops;
      this.redoStack = prev.redo;
      this.replay();
      throw e;
    }
  }

  /** The network after the first n edits (0 is the original import). Replays the log like undo does. */
  netAt(n: number): Network {
    const net = cloneNetwork(this.base);
    const counters: Counters = { nextNode: -1, nextWay: -1 };
    const state = { timing: { ...DEFAULT_TIMING } };
    for (const op of this.ops.slice(0, Math.max(0, n))) applyOp(net, op, counters, state);
    return net;
  }

  /** The network before the most recent edit, or null when there are no edits. */
  netBeforeLast(): Network | null { return this.ops.length ? this.netAt(this.ops.length - 1) : null; }

  private replay(): void {
    this.net = cloneNetwork(this.base);
    this.timing = { ...DEFAULT_TIMING };
    this.counters = { nextNode: -1, nextWay: -1 };
    for (const op of this.ops) applyOp(this.net, op, this.counters, this);
  }
}
