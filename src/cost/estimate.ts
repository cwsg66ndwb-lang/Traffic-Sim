/**
 * Rough planning-level cost model for the edited scenario. Pure, no DOM.
 * Every unit cost is a PLACEHOLDER ASSUMPTION, not sourced data. Replace them with local DOT bid
 * tabulations and local right-of-way costs before relying on any number.
 */
import type { LngLat, Network, NetEdge } from '../data/network';
import { applyOp, cloneNetwork, type EditOp } from '../edit/editor';
import { DEFAULT_TIMING } from '../sim/intersections';
import type { Corridor } from '../data/corridor';

export interface Units {
  laneMileResidential: number; laneMileTertiary: number; laneMileSecondary: number; laneMilePrimary: number;
  tieIn: number; stopControl: number; signal: number; roundabout: number;
  bridgeM2: number; culvert: number; railCrossing: number; building: number; rowM2: number;
  pavementRemovalLaneMile: number; maintenanceLaneMileYear: number;
  designPct: number; contingencyPct: number;
}
export type UnitKey = keyof Units;

export const DEFAULT_UNITS: Units = {
  laneMileResidential: 1_500_000, laneMileTertiary: 2_000_000, laneMileSecondary: 2_500_000, laneMilePrimary: 3_500_000,
  tieIn: 75_000, stopControl: 5_000, signal: 350_000, roundabout: 1_200_000,
  bridgeM2: 4_500, culvert: 150_000, railCrossing: 400_000, building: 350_000, rowM2: 30,
  pavementRemovalLaneMile: 250_000, maintenanceLaneMileYear: 6_000,
  designPct: 20, contingencyPct: 30,
};

const PH = 'Placeholder assumption, not sourced. ';
export const UNIT_INFO: Record<UnitKey, { label: string; unit: string; note: string }> = {
  laneMileResidential: { label: 'Residential road', unit: 'USD per lane-mile', note: PH + 'Includes grading, base, paving, drainage and striping.' },
  laneMileTertiary: { label: 'Tertiary road', unit: 'USD per lane-mile', note: PH + 'Includes grading, base, paving, drainage and striping.' },
  laneMileSecondary: { label: 'Secondary road', unit: 'USD per lane-mile', note: PH + 'Includes grading, base, paving, drainage and striping.' },
  laneMilePrimary: { label: 'Primary road', unit: 'USD per lane-mile', note: PH + 'Includes grading, base, paving, drainage and striping.' },
  tieIn: { label: 'Intersection tie-in', unit: 'USD each', note: PH + 'Where a new road meets an existing road.' },
  stopControl: { label: 'Stop control', unit: 'USD each', note: PH + 'Signs and markings.' },
  signal: { label: 'Traffic signal', unit: 'USD each', note: PH + 'New signal at an intersection.' },
  roundabout: { label: 'Roundabout', unit: 'USD each', note: PH + 'Single-lane roundabout.' },
  bridgeM2: { label: 'Bridge deck', unit: 'USD per m2', note: PH + 'Deck area = span x (lanes x 3.6 m + 3 m).' },
  culvert: { label: 'Culvert', unit: 'USD each', note: PH + 'Streams, ditches and drains.' },
  railCrossing: { label: 'Rail at-grade crossing', unit: 'USD each', note: PH + 'Crossing surface, gates and signals.' },
  building: { label: 'Building acquisition and demolition', unit: 'USD each', note: PH + 'Any building touching the new road corridor.' },
  rowM2: { label: 'Right-of-way land', unit: 'USD per m2', note: PH + 'Local land prices vary widely.' },
  pavementRemovalLaneMile: { label: 'Pavement removal', unit: 'USD per lane-mile', note: PH + 'For deleted existing roads.' },
  maintenanceLaneMileYear: { label: 'Maintenance', unit: 'USD per lane-mile per year', note: PH + 'Added for new roads, saved for removed roads.' },
  designPct: { label: 'Design, utilities and oversight', unit: '% of subtotal', note: PH + 'Applied to the subtotal.' },
  contingencyPct: { label: 'Contingency', unit: '% of subtotal plus design', note: PH + 'Applied after design.' },
};
export const UNIT_KEYS = Object.keys(DEFAULT_UNITS) as UnitKey[];

export const UNITS_STORAGE_KEY = 'trafficsim:costunits';

export function loadUnits(storage: Pick<Storage, 'getItem'>): Units {
  const u = { ...DEFAULT_UNITS };
  try {
    const o = JSON.parse(storage.getItem(UNITS_STORAGE_KEY) ?? 'null') as Record<string, unknown> | null;
    if (o && typeof o === 'object') for (const k of UNIT_KEYS) { const v = o[k]; if (typeof v === 'number' && Number.isFinite(v) && v >= 0) u[k] = v; }
  } catch { /* bad JSON, use defaults */ }
  return u;
}
export function saveUnits(storage: Pick<Storage, 'setItem' | 'removeItem'>, u: Units): void {
  try {
    const changed: Partial<Units> = {};
    for (const k of UNIT_KEYS) if (u[k] !== DEFAULT_UNITS[k]) changed[k] = u[k];
    if (Object.keys(changed).length) storage.setItem(UNITS_STORAGE_KEY, JSON.stringify(changed)); else storage.removeItem(UNITS_STORAGE_KEY);
  } catch { /* storage full or blocked */ }
}

export const LANE_WIDTH_M = 3.65;
export const SHOULDER_ROW_M = 6;
export const DECK_LANE_M = 3.6;
export const DECK_EXTRA_M = 3;
export const SPAN_RIVER_M = 40;
export const SPAN_CANAL_M = 20;
export const SPAN_MIN_WATER_M = 20;
export const EXISTING_ROW_NEAR_M = 10;
export const RANGE_LOW = 0.7;
export const RANGE_HIGH = 1.5;
const MILE_M = 1609.344;

export interface LineItem { key: string; label: string; qty: number; unit: string; unitCost: number; cost: number; basis: string }

export interface Estimate {
  items: LineItem[];
  subtotal: number;
  designPct: number; designCost: number;
  contingencyPct: number; contingencyCost: number;
  total: number;
  low: number; high: number;
  rangeNote: string;
  maintenanceAdded: number; maintenanceSaved: number; maintenanceDelta: number;
  newLengthM: number; newLaneMiles: number; removedLengthM: number; removedLaneMiles: number;
  warnings: string[];
  assumptions: string[];
  structuresChecked: boolean;
}

export interface EstimateOpts {
  /** Edit log. Needed to find removed existing roads (deleteRoad and deleteSection ops). */
  log?: EditOp[];
}

type XY = [number, number];
interface Seg { a: number; b: number; wayIds: Set<number>; lanes: number; lengthM: number; highway: string }

const corridorWidth = (lanes: number) => lanes * LANE_WIDTH_M + SHOULDER_ROW_M;
const deckWidth = (lanes: number) => lanes * DECK_LANE_M + DECK_EXTRA_M;

function classRate(hw: string): { key: UnitKey; name: string } {
  const h = hw.replace(/_link$/, '');
  if (h === 'motorway' || h === 'trunk' || h === 'primary') return { key: 'laneMilePrimary', name: 'primary' };
  if (h === 'secondary') return { key: 'laneMileSecondary', name: 'secondary' };
  if (h === 'tertiary' || h === 'unclassified') return { key: 'laneMileTertiary', name: 'tertiary' };
  return { key: 'laneMileResidential', name: 'residential' };
}

/** Physical segments: both directions of a node pair merged, lanes summed. */
function physicalSegments(edges: NetEdge[]): Seg[] {
  const m = new Map<string, Seg>();
  for (const e of edges) {
    const k = e.from < e.to ? `${e.from}_${e.to}` : `${e.to}_${e.from}`;
    const s = m.get(k);
    if (s) { s.lanes += e.lanes; s.lengthM = Math.max(s.lengthM, e.length); s.wayIds.add(e.wayId); }
    else m.set(k, { a: Math.min(e.from, e.to), b: Math.max(e.from, e.to), wayIds: new Set([e.wayId]), lanes: e.lanes, lengthM: e.length, highway: e.highway });
  }
  return [...m.values()];
}

/** Existing roads that were deleted by the edit log (not new roads, not pieces that were only split). */
function removedEdges(base: Network, log: EditOp[]): NetEdge[] {
  const net = cloneNetwork(base);
  const counters = { nextNode: -1, nextWay: -1 };
  const state = { timing: { ...DEFAULT_TIMING } };
  const gone = new Map<string, NetEdge>();
  for (const op of log) {
    const before = net.edges.slice();
    applyOp(net, op, counters, state);
    if (op.type !== 'deleteRoad' && op.type !== 'deleteSection') continue;
    const now = new Set(net.edges.map((e) => e.id));
    for (const e of before) if (!now.has(e.id) && e.wayId > 0) gone.set(e.id, e);
  }
  return [...gone.values()];
}

// ---- geometry in local meters ----
const cross = (ax: number, ay: number, bx: number, by: number) => ax * by - ay * bx;

function segIntersect(p: XY, p2: XY, q: XY, q2: XY): XY | null {
  const rx = p2[0] - p[0], ry = p2[1] - p[1], sx = q2[0] - q[0], sy = q2[1] - q[1];
  const den = cross(rx, ry, sx, sy);
  if (Math.abs(den) < 1e-9) return null;
  const t = cross(q[0] - p[0], q[1] - p[1], sx, sy) / den;
  const u = cross(q[0] - p[0], q[1] - p[1], rx, ry) / den;
  if (t < 0 || t > 1 || u < 0 || u > 1) return null;
  return [p[0] + rx * t, p[1] + ry * t];
}
function pointSegDist(p: XY, a: XY, b: XY): number {
  const dx = b[0] - a[0], dy = b[1] - a[1], l2 = dx * dx + dy * dy;
  const t = l2 > 0 ? Math.min(1, Math.max(0, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / l2)) : 0;
  return Math.hypot(p[0] - a[0] - dx * t, p[1] - a[1] - dy * t);
}
function segSegDist(a: XY, b: XY, c: XY, d: XY): number {
  if (segIntersect(a, b, c, d)) return 0;
  return Math.min(pointSegDist(a, c, d), pointSegDist(b, c, d), pointSegDist(c, a, b), pointSegDist(d, a, b));
}
function inPoly(p: XY, poly: XY[]): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i], [xj, yj] = poly[j];
    if ((yi > p[1]) !== (yj > p[1]) && p[0] < ((xj - xi) * (p[1] - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}
function segPolyDist(a: XY, b: XY, poly: XY[]): number {
  if (inPoly(a, poly) || inPoly(b, poly)) return 0;
  let d = Infinity;
  for (let i = 0; i < poly.length; i++) d = Math.min(d, segSegDist(a, b, poly[i], poly[(i + 1) % poly.length]));
  return d;
}

const usd = (v: number) => '$' + Math.round(v).toLocaleString('en-US');

export function estimateScenario(base: Network, final: Network, structures: Corridor | null, units: Units, opts: EstimateOpts = {}): Estimate {
  const items: LineItem[] = [];
  const warnings: string[] = [];
  const add = (key: string, label: string, qty: number, unit: string, unitCost: number, basis: string) => {
    if (qty > 0) items.push({ key, label, qty, unit, unitCost, cost: qty * unitCost, basis });
  };

  const newEdges = final.edges.filter((e) => e.wayId < 0);
  const segs = physicalSegments(newEdges);
  const removed = removedEdges(base, opts.log ?? []);
  const remSegs = physicalSegments(removed);

  const ref = ((): LngLat => {
    const n = segs.length ? final.nodes.get(segs[0].a) : [...final.nodes.values()][0];
    return n ? [n.lng, n.lat] : [0, 0];
  })();
  const kx = 111320 * Math.cos((ref[1] * Math.PI) / 180);
  const xy = (p: LngLat): XY => [(p[0] - ref[0]) * kx, (p[1] - ref[1]) * 110540];
  const nodeXY = (id: number): XY => { const n = final.nodes.get(id)!; return xy([n.lng, n.lat]); };

  // New road construction by class
  const byClass = new Map<string, { name: string; key: UnitKey; laneMiles: number; lengthM: number }>();
  let newLaneMiles = 0, newLengthM = 0;
  for (const s of segs) {
    const c = classRate(s.highway);
    const lm = (s.lanes * s.lengthM) / MILE_M;
    const g = byClass.get(c.key) ?? { ...c, laneMiles: 0, lengthM: 0 };
    g.laneMiles += lm; g.lengthM += s.lengthM;
    byClass.set(c.key, g);
    newLaneMiles += lm; newLengthM += s.lengthM;
  }
  for (const g of byClass.values()) {
    add(`road:${g.name}`, `New ${g.name} road`, g.laneMiles, 'lane-mi', units[g.key], `${Math.round(g.lengthM)} m of road, lanes counted in both directions`);
  }

  // Tie-ins: nodes touching a new edge and an edge of a different way
  const waysAt = new Map<number, Set<number>>();
  for (const e of final.edges) for (const n of [e.from, e.to]) { (waysAt.get(n) ?? waysAt.set(n, new Set()).get(n)!).add(e.wayId); }
  const newNodes = new Set<number>();
  for (const e of newEdges) { newNodes.add(e.from); newNodes.add(e.to); }
  let tieIns = 0;
  for (const n of newNodes) if ((waysAt.get(n)?.size ?? 0) > 1) tieIns++;
  add('tiein', 'Intersection tie-ins', tieIns, 'each', units.tieIn, 'New road meets an existing road');

  // Control changes
  let stops = 0, signals = 0, rounds = 0;
  for (const n of final.nodes.values()) {
    const b = base.nodes.get(n.id);
    if (n.roundabout && !b?.roundabout) rounds++;
    else if (n.control === 'signal' && b?.control !== 'signal') signals++;
    else if (n.control === 'stop' && b?.control !== 'stop') stops++;
  }
  add('signal', 'New traffic signals', signals, 'each', units.signal, 'Signals added by the scenario');
  add('stop', 'New stop control', stops, 'each', units.stopControl, 'Stop signs added by the scenario');
  add('roundabout', 'New roundabouts', rounds, 'each', units.roundabout, 'Roundabouts added by the scenario');

  // Existing roads for right-of-way overlap and unconnected-crossing warnings
  const existing: { a: XY; b: XY; from: number; to: number }[] = [];
  for (const e of final.edges) if (e.wayId > 0) existing.push({ a: nodeXY(e.from), b: nodeXY(e.to), from: e.from, to: e.to });
  for (const e of removed) existing.push({ a: xy(e.geometry[0]), b: xy(e.geometry[e.geometry.length - 1]), from: e.from, to: e.to });

  let rowM2 = 0, rowSavedM2 = 0;
  const crossingPts: XY[] = [];
  let unconnected = 0;
  for (const s of segs) {
    const a = nodeXY(s.a), b = nodeXY(s.b);
    const W = corridorWidth(s.lanes);
    const n = Math.max(1, Math.ceil(s.lengthM / 2));
    const lo: XY = [Math.min(a[0], b[0]) - EXISTING_ROW_NEAR_M, Math.min(a[1], b[1]) - EXISTING_ROW_NEAR_M];
    const hi: XY = [Math.max(a[0], b[0]) + EXISTING_ROW_NEAR_M, Math.max(a[1], b[1]) + EXISTING_ROW_NEAR_M];
    const near = existing.filter((x) => x.from !== s.a && x.from !== s.b && x.to !== s.a && x.to !== s.b
      && Math.max(x.a[0], x.b[0]) >= lo[0] && Math.min(x.a[0], x.b[0]) <= hi[0] && Math.max(x.a[1], x.b[1]) >= lo[1] && Math.min(x.a[1], x.b[1]) <= hi[1]);
    let hits = 0;
    if (near.length) {
      for (let i = 0; i < n; i++) {
        const t = (i + 0.5) / n, p: XY = [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
        if (near.some((x) => pointSegDist(p, x.a, x.b) <= EXISTING_ROW_NEAR_M)) hits++;
      }
    }
    const share = hits / n;
    rowM2 += s.lengthM * W * (1 - share);
    rowSavedM2 += s.lengthM * W * share;
    for (const x of near) {
      const pt = segIntersect(a, b, x.a, x.b);
      if (pt && !crossingPts.some((q) => Math.hypot(q[0] - pt[0], q[1] - pt[1]) < 3)) { crossingPts.push(pt); unconnected++; }
    }
  }
  if (unconnected) warnings.push(`The new road crosses ${unconnected} existing road${unconnected === 1 ? '' : 's'} without a junction. The editor does not connect crossings, so they are not costed. Add a connection if drivers should turn there.`);

  // Structures
  const structuresChecked = structures !== null;
  if (structures && segs.length) {
    const bldIds = new Set<number>();
    const wlPts: XY[] = [];
    let culverts = 0, bridgeM2 = 0, riverN = 0, canalN = 0, lakeN = 0, rails = 0;
    const railPts: XY[] = [];
    const areas = structures.waterAreas.map((w) => w.poly.map(xy));
    const bldPolys = structures.buildings.map((b) => ({ id: b.id, poly: b.poly.map(xy) }));
    for (const s of segs) {
      const a = nodeXY(s.a), b = nodeXY(s.b);
      const half = corridorWidth(s.lanes) / 2;
      for (const bd of bldPolys) if (!bldIds.has(bd.id) && segPolyDist(a, b, bd.poly) <= half) bldIds.add(bd.id);
      for (const w of structures.waterLines) {
        const line = w.line.map(xy);
        for (let i = 0; i + 1 < line.length; i++) {
          const pt = segIntersect(a, b, line[i], line[i + 1]);
          if (!pt || wlPts.some((q) => Math.hypot(q[0] - pt[0], q[1] - pt[1]) < 5) || areas.some((poly) => inPoly(pt, poly))) continue;
          wlPts.push(pt);
          if (w.kind === 'river') { riverN++; bridgeM2 += SPAN_RIVER_M * deckWidth(s.lanes); }
          else if (w.kind === 'canal') { canalN++; bridgeM2 += SPAN_CANAL_M * deckWidth(s.lanes); }
          else culverts++;
        }
      }
      for (const poly of areas) {
        const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
        const n = Math.max(1, Math.ceil(len / 2));
        let inside = 0;
        for (let i = 0; i < n; i++) { const t = (i + 0.5) / n; if (inPoly([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t], poly)) inside++; }
        if (inside) { lakeN++; bridgeM2 += Math.max(SPAN_MIN_WATER_M, (inside / n) * len) * deckWidth(s.lanes); }
      }
      for (const r of structures.rails) {
        const line = r.line.map(xy);
        for (let i = 0; i + 1 < line.length; i++) {
          const pt = segIntersect(a, b, line[i], line[i + 1]);
          if (pt && !railPts.some((q) => Math.hypot(q[0] - pt[0], q[1] - pt[1]) < 5)) { railPts.push(pt); rails++; }
        }
      }
    }
    add('building', 'Buildings acquired and demolished', bldIds.size, 'each', units.building, 'Buildings within half the corridor width of a new road');
    const parts = [riverN && `${riverN} river (${SPAN_RIVER_M} m span)`, canalN && `${canalN} canal (${SPAN_CANAL_M} m span)`, lakeN && `${lakeN} water body (crossed length, min ${SPAN_MIN_WATER_M} m)`].filter(Boolean);
    add('bridge', 'Bridge deck', bridgeM2, 'm2', units.bridgeM2, parts.join(', '));
    add('culvert', 'Culverts', culverts, 'each', units.culvert, 'Streams, ditches and drains crossed');
    add('rail', 'Rail at-grade crossings', rails, 'each', units.railCrossing, 'Rail lines crossed');
  } else if (segs.length) {
    warnings.push('Buildings, water crossings and rail were not checked, so the estimate excludes them. Use Check buildings, water and rail.');
  }

  add('row', 'Right-of-way land', rowM2, 'm2', units.rowM2, rowSavedM2 > 0.5
    ? `Corridor width lanes x ${LANE_WIDTH_M} m + ${SHOULDER_ROW_M} m. ${Math.round(rowSavedM2)} m2 treated as existing road right-of-way`
    : `Corridor width lanes x ${LANE_WIDTH_M} m + ${SHOULDER_ROW_M} m`);

  // Removed existing roads
  let removedLaneMiles = 0, removedLengthM = 0;
  for (const s of remSegs) { removedLaneMiles += (s.lanes * s.lengthM) / MILE_M; removedLengthM += s.lengthM; }
  add('removal', 'Removed road: pavement removal', removedLaneMiles, 'lane-mi', units.pavementRemovalLaneMile, `${Math.round(removedLengthM)} m of existing road deleted`);

  const subtotal = items.reduce((s, i) => s + i.cost, 0);
  const designCost = (subtotal * units.designPct) / 100;
  const contingencyCost = ((subtotal + designCost) * units.contingencyPct) / 100;
  const total = subtotal * (1 + units.designPct / 100) * (1 + units.contingencyPct / 100);
  const maintenanceAdded = newLaneMiles * units.maintenanceLaneMileYear;
  const maintenanceSaved = removedLaneMiles * units.maintenanceLaneMileYear;

  const assumptions = [
    'Every unit cost is a placeholder assumption, not a quote or sourced price. Replace them with local DOT bid tabulations (for example TDOT average unit prices) and local right-of-way costs.',
    `Lane-mile cost counts every lane in both directions, so a two-way road with 1 lane each way is 2 lanes. Costs include grading, base, paving, drainage and striping.`,
    `Right-of-way corridor is lanes x ${LANE_WIDTH_M} m + ${SHOULDER_ROW_M} m wide. Land under a stretch within ${EXISTING_ROW_NEAR_M} m of an existing road is not charged, since it is treated as using existing right-of-way.`,
    `Bridge deck width is lanes x ${DECK_LANE_M} m + ${DECK_EXTRA_M} m. Spans: river ${SPAN_RIVER_M} m, canal ${SPAN_CANAL_M} m, other water the crossed length (at least ${SPAN_MIN_WATER_M} m). Streams, ditches and drains get a culvert.`,
    'Structures come from OpenStreetMap ways only (buildings, waterways, water areas, rail). Lakes mapped as relations, utilities, wetlands, steep terrain, soil and environmental permits are not covered. Tunneled or culverted waterways and disused rail are ignored.',
    'Crossings of existing roads without a junction are not costed. Lane and speed edits made with Select are not costed. Traffic control changes count only nodes whose control changed.',
    `Design and contingency percentages apply as subtotal x (1 + design) x (1 + contingency). The range is ${Math.round((1 - RANGE_LOW) * 100)}% below to ${Math.round((RANGE_HIGH - 1) * 100)}% above the total, an assumed typical early-stage spread.`,
    'No inflation, financing, utility relocation, traffic control during construction, or land use benefits are included.',
  ];

  return {
    items, subtotal, designPct: units.designPct, designCost, contingencyPct: units.contingencyPct, contingencyCost, total,
    low: total * RANGE_LOW, high: total * RANGE_HIGH,
    rangeNote: `Assumed early-stage range, ${usd(total * RANGE_LOW)} to ${usd(total * RANGE_HIGH)}`,
    maintenanceAdded, maintenanceSaved, maintenanceDelta: maintenanceAdded - maintenanceSaved,
    newLengthM, newLaneMiles, removedLengthM, removedLaneMiles,
    warnings, assumptions, structuresChecked,
  };
}
