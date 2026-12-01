import type { LngLat, NetEdge, Network } from '../data/network';
import type { CountSegment } from '../data/tdot';

export interface MatchOptions {
  maxDist: number; // meters between edge midpoint and count segment
  maxAngle: number; // degrees, compared modulo 180
  cell: number; // spatial grid cell size in meters
  countedBonus: number; // meters of distance credit given to measured segments
}
export const DEFAULT_MATCH: MatchOptions = { maxDist: 25, maxAngle: 30, cell: 100, countedBonus: 3 };

export interface MatchResult {
  aadt: Record<string, number>; // per directed edge id
  counted: Record<string, number>; // subset of aadt matched to measured counts (not DOT estimates)
  matched: number;
  total: number;
}

type XY = [number, number];
interface Piece { a: XY; b: XY; counted: boolean; aadt: number }

/** Default AADT for a road class (two-way), used when no count matches. */
export const DEFAULT_AADT: Record<string, number> = {
  motorway: 40000, trunk: 20000, primary: 12000, secondary: 6000, tertiary: 2500,
  unclassified: 800, residential: 400, living_street: 100,
};
export function defaultAadt(highway: string): number {
  if (highway.endsWith('_link')) return Math.round(0.3 * (DEFAULT_AADT[highway.slice(0, -5)] ?? 400));
  return DEFAULT_AADT[highway] ?? DEFAULT_AADT.residential;
}

function projector(net: Network, segs: CountSegment[]): (c: LngLat) => XY {
  let lat = 0, n = 0;
  for (const nd of net.nodes.values()) { lat += nd.lat; n++; }
  if (!n) for (const s of segs) for (const c of s.coords) { lat += c[1]; n++; }
  const k = Math.cos(((n ? lat / n : 0) * Math.PI) / 180);
  return (c) => [c[0] * 111320 * k, c[1] * 110540];
}

function distToSeg(p: XY, a: XY, b: XY): number {
  const dx = b[0] - a[0], dy = b[1] - a[1];
  const l2 = dx * dx + dy * dy;
  const t = l2 === 0 ? 0 : Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / l2));
  return Math.hypot(p[0] - (a[0] + t * dx), p[1] - (a[1] + t * dy));
}

/** Smallest angle between two undirected lines, in degrees (0 to 90). */
function lineAngle(a: XY, b: XY, c: XY, d: XY): number {
  let diff = Math.abs(Math.atan2(b[1] - a[1], b[0] - a[0]) - Math.atan2(d[1] - c[1], d[0] - c[0])) * (180 / Math.PI);
  diff %= 180;
  return diff > 90 ? 180 - diff : diff;
}

const reverseId = (e: NetEdge) => `${e.wayId}:${e.to}>${e.from}`;

/**
 * Match two-way AADT count data to directed network edges.
 *
 * Line segments: each edge is tested at its midpoint against the nearest count segment within
 * maxDist whose bearing is within maxAngle (mod 180) of the edge. Measured segments get a small
 * distance credit so they win near-ties against DOT estimates.
 * Point counts (one coord): assigned to the single nearest edge within maxDist, ignoring bearing,
 * and override line matches on that edge and its reverse.
 * The AADT is two-way, so edges that have a reverse twin get half; one-way edges get all of it.
 * DIR_FACTOR is not used because the peak direction of a segment is not known per edge.
 */
export function matchCounts(net: Network, segments: CountSegment[], opts: Partial<MatchOptions> = {}): MatchResult {
  const o = { ...DEFAULT_MATCH, ...opts };
  const proj = projector(net, segments);
  const grid = new Map<string, Piece[]>();
  const key = (cx: number, cy: number) => cx + ',' + cy;
  const points: { p: XY; aadt: number; counted: boolean }[] = [];
  for (const s of segments) {
    if (s.coords.length === 1) { points.push({ p: proj(s.coords[0]), aadt: s.aadt, counted: s.counted }); continue; }
    for (let i = 0; i + 1 < s.coords.length; i++) {
      const a = proj(s.coords[i]), b = proj(s.coords[i + 1]);
      if (a[0] === b[0] && a[1] === b[1]) continue;
      const piece: Piece = { a, b, counted: s.counted, aadt: s.aadt };
      const x0 = Math.floor((Math.min(a[0], b[0]) - o.maxDist) / o.cell), x1 = Math.floor((Math.max(a[0], b[0]) + o.maxDist) / o.cell);
      const y0 = Math.floor((Math.min(a[1], b[1]) - o.maxDist) / o.cell), y1 = Math.floor((Math.max(a[1], b[1]) + o.maxDist) / o.cell);
      for (let cx = x0; cx <= x1; cx++) for (let cy = y0; cy <= y1; cy++) {
        const k = key(cx, cy);
        const list = grid.get(k);
        if (list) list.push(piece); else grid.set(k, [piece]);
      }
    }
  }

  const ids = new Set(net.edges.map((e) => e.id));
  const perDir = (e: NetEdge, aadt: number) => (ids.has(reverseId(e)) ? aadt / 2 : aadt);
  const result: Record<string, number> = {};
  const counted: Record<string, number> = {};

  for (const e of net.edges) {
    const a = proj(e.geometry[0]), b = proj(e.geometry[e.geometry.length - 1]);
    const m: XY = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
    const list = grid.get(key(Math.floor(m[0] / o.cell), Math.floor(m[1] / o.cell)));
    if (!list) continue;
    let best: Piece | null = null, bestScore = Infinity;
    for (const p of list) {
      const d = distToSeg(m, p.a, p.b);
      if (d > o.maxDist || lineAngle(a, b, p.a, p.b) > o.maxAngle) continue;
      const score = d - (p.counted ? o.countedBonus : 0);
      if (score < bestScore) { bestScore = score; best = p; }
    }
    if (best) { result[e.id] = perDir(e, best.aadt); if (best.counted) counted[e.id] = result[e.id]; }
  }

  for (const pt of points) {
    let best: NetEdge | null = null, bestD = o.maxDist;
    for (const e of net.edges) {
      const d = distToSeg(pt.p, proj(e.geometry[0]), proj(e.geometry[e.geometry.length - 1]));
      if (d <= bestD) { bestD = d; best = e; }
    }
    if (!best) continue;
    result[best.id] = perDir(best, pt.aadt);
    if (ids.has(reverseId(best))) result[reverseId(best)] = perDir(best, pt.aadt);
    if (pt.counted) {
      counted[best.id] = result[best.id];
      if (ids.has(reverseId(best))) counted[reverseId(best)] = result[reverseId(best)];
    }
  }

  return { aadt: result, counted, matched: Object.keys(result).length, total: net.edges.length };
}

export interface FilledCounts {
  aadt: Record<string, number>; // complete per-edge map (measured plus estimated)
  measured: number;
  estimated: number;
}

function median(v: number[]): number {
  const s = [...v].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/**
 * Give every edge a per-direction AADT. Measured edges keep their value. Others get the median
 * measured value of the same highway class, or else the default table (halved when the edge has
 * a reverse twin).
 */
export function fillEstimates(net: Network, matched: Record<string, number>): FilledCounts {
  const byClass = new Map<string, number[]>();
  for (const e of net.edges) {
    const v = matched[e.id];
    if (v === undefined) continue;
    const l = byClass.get(e.highway);
    if (l) l.push(v); else byClass.set(e.highway, [v]);
  }
  const med = new Map<string, number>();
  for (const [k, v] of byClass) med.set(k, median(v));
  const ids = new Set(net.edges.map((e) => e.id));
  const aadt: Record<string, number> = {};
  let measured = 0;
  for (const e of net.edges) {
    if (matched[e.id] !== undefined) { aadt[e.id] = matched[e.id]; measured++; continue; }
    aadt[e.id] = med.get(e.highway) ?? (ids.has(reverseId(e)) ? defaultAadt(e.highway) / 2 : defaultAadt(e.highway));
  }
  return { aadt, measured, estimated: net.edges.length - measured };
}
