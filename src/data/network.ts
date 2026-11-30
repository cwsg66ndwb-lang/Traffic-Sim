import type { OverpassResponse } from './overpass';

export type Control = 'none' | 'signal' | 'stop' | 'yield';
export type LngLat = [number, number];

export interface NetNode { id: number; lng: number; lat: number; control: Control; roundabout: boolean }
export interface NetEdge {
  id: string;
  from: number;
  to: number;
  wayId: number;
  highway: string;
  length: number; // meters
  lanes: number;
  speedLimit: number; // km/h
  geometry: LngLat[];
}
export interface Network { nodes: Map<number, NetNode>; edges: NetEdge[] }

const DEFAULT_SPEED: Record<string, number> = {
  motorway: 100, motorway_link: 60, trunk: 80, trunk_link: 50, primary: 60, primary_link: 40,
  secondary: 50, secondary_link: 40, tertiary: 40, tertiary_link: 30, unclassified: 40,
  residential: 30, living_street: 15,
};
const DEFAULT_LANES: Record<string, number> = { motorway: 2, trunk: 2, primary: 1, motorway_link: 1 };

export function haversine(a: LngLat, b: LngLat): number {
  const R = 6371008.8, rad = Math.PI / 180;
  const dLat = (b[1] - a[1]) * rad, dLng = (b[0] - a[0]) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a[1] * rad) * Math.cos(b[1] * rad) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

export function parseSpeed(v: string | undefined, fallback: number): number {
  if (!v) return fallback;
  const m = /^(\d+(?:\.\d+)?)\s*(mph)?$/.exec(v.trim());
  if (!m) return fallback;
  return Math.round(parseFloat(m[1]) * (m[2] ? 1.609344 : 1));
}

function controlOf(tags: Record<string, string> | undefined): Control {
  const h = tags?.highway;
  if (h === 'traffic_signals') return 'signal';
  if (h === 'stop') return 'stop';
  if (h === 'give_way') return 'yield';
  return 'none';
}

export function buildNetwork(data: OverpassResponse): Network {
  const raw = new Map<number, { lng: number; lat: number; tags?: Record<string, string> }>();
  for (const e of data.elements) {
    if (e.type === 'node' && e.lat !== undefined && e.lon !== undefined) raw.set(e.id, { lng: e.lon, lat: e.lat, tags: e.tags });
  }
  const nodes = new Map<number, NetNode>();
  const edges: NetEdge[] = [];
  const touch = (id: number, roundabout: boolean): boolean => {
    const r = raw.get(id);
    if (!r) return false;
    const n = nodes.get(id);
    if (n) { n.roundabout = n.roundabout || roundabout; return true; }
    nodes.set(id, { id, lng: r.lng, lat: r.lat, control: controlOf(r.tags), roundabout });
    return true;
  };

  for (const w of data.elements) {
    if (w.type !== 'way' || !w.nodes || !w.tags?.highway) continue;
    const t = w.tags;
    const hw = t.highway;
    if (!(hw in DEFAULT_SPEED)) continue;
    const roundabout = t.junction === 'roundabout' || t.junction === 'circular';
    let oneway: 'both' | 'fwd' | 'rev' = 'both';
    if (t.oneway === 'yes' || t.oneway === 'true' || t.oneway === '1' || roundabout || hw === 'motorway') oneway = 'fwd';
    else if (t.oneway === '-1' || t.oneway === 'reverse') oneway = 'rev';
    const speed = parseSpeed(t.maxspeed, DEFAULT_SPEED[hw]);
    const total = parseInt(t.lanes ?? '', 10);
    const defLanes = DEFAULT_LANES[hw] ?? 1;
    const perDir = oneway === 'both'
      ? (total > 0 ? Math.max(1, Math.floor(total / 2)) : defLanes)
      : (total > 0 ? total : defLanes);

    const ids = w.nodes.filter((id) => raw.has(id));
    for (let i = 0; i + 1 < ids.length; i++) {
      const a = ids[i], b = ids[i + 1];
      if (a === b) continue;
      touch(a, roundabout); touch(b, roundabout);
      const na = nodes.get(a)!, nb = nodes.get(b)!;
      const ga: LngLat = [na.lng, na.lat], gb: LngLat = [nb.lng, nb.lat];
      const length = haversine(ga, gb);
      const mk = (from: number, to: number, geometry: LngLat[]) =>
        edges.push({ id: `${w.id}:${from}>${to}`, from, to, wayId: w.id, highway: hw, length, lanes: perDir, speedLimit: speed, geometry });
      if (oneway !== 'rev') mk(a, b, [ga, gb]);
      if (oneway !== 'fwd') mk(b, a, [gb, ga]);
    }
  }
  return { nodes, edges };
}

export function networkToGeoJSON(net: Network): { type: 'FeatureCollection'; features: any[] } {
  return {
    type: 'FeatureCollection',
    features: net.edges.map((e) => ({
      type: 'Feature' as const,
      properties: { id: e.id, highway: e.highway, lanes: e.lanes, speed: e.speedLimit },
      geometry: { type: 'LineString' as const, coordinates: e.geometry },
    })),
  };
}
