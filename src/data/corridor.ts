import type { LngLat } from './network';
import { haversine } from './network';
import type { EditOp } from '../edit/editor';
import { OVERPASS_URLS } from './overpass';
import { fetchWithRetry, HttpError, type RetryOptions } from './http';

/** Overpass `out geom` gives each way a `geometry` array of {lat, lon} points. */
export interface OverpassGeomPoint { lat: number; lon: number }
export interface CorridorElement {
  type: 'way' | 'node' | 'relation';
  id: number;
  tags?: Record<string, string>;
  geometry?: OverpassGeomPoint[];
}
export interface CorridorResponse { elements: CorridorElement[] }

export interface Corridor {
  buildings: { id: number; poly: LngLat[] }[];
  waterLines: { id: number; kind: string; line: LngLat[] }[];
  waterAreas: { id: number; poly: LngLat[] }[];
  rails: { id: number; line: LngLat[] }[];
}

/** Search distance around each new road. Covers half the widest corridor plus snapping slack. */
export const CORRIDOR_RADIUS_M = 40;
export const MAX_CORRIDOR_KM = 15;

export const emptyCorridor = (): Corridor => ({ buildings: [], waterLines: [], waterAreas: [], rails: [] });

/** One polyline per addRoad op in the edit log. */
export function corridorPolylines(log: EditOp[]): LngLat[][] {
  const out: LngLat[][] = [];
  for (const op of log) if (op.type === 'addRoad' && op.points.length >= 2) out.push(op.points.map((p) => [p[0], p[1]] as LngLat));
  return out;
}

/** Identifies the set of corridors, so cached structure data is only reused for the same roads. */
export function corridorSignature(polylines: LngLat[][]): string {
  return polylines.map((l) => l.map((p) => `${p[0].toFixed(6)},${p[1].toFixed(6)}`).join(';')).join('|');
}

export function polylineLengthM(line: LngLat[]): number {
  let t = 0;
  for (let i = 0; i + 1 < line.length; i++) t += haversine(line[i], line[i + 1]);
  return t;
}

export function buildCorridorQuery(polylines: LngLat[][], radiusM: number = CORRIDOR_RADIUS_M): string {
  const filters = [
    'way["building"]',
    'way["waterway"~"^(river|stream|canal|drain|ditch)$"]',
    'way["natural"="water"]',
    'way["landuse"="reservoir"]',
    'way["railway"~"^(rail|light_rail|narrow_gauge|tram)$"]',
  ];
  const parts: string[] = [];
  for (const line of polylines) {
    const around = `(around:${radiusM},${line.map((p) => `${p[1].toFixed(6)},${p[0].toFixed(6)}`).join(',')})`;
    for (const f of filters) parts.push(`${f}${around};`);
  }
  return `[out:json][timeout:25];(${parts.join('')});out geom tags;`;
}

const pts = (g: OverpassGeomPoint[]): LngLat[] => g.map((p) => [p.lon, p.lat] as LngLat);
const underground = (t: Record<string, string>) =>
  ['yes', 'culvert', 'building_passage', 'flooded'].includes(t.tunnel ?? '') || t.culvert === 'yes';

export function parseCorridor(json: CorridorResponse): Corridor {
  const c = emptyCorridor();
  for (const e of json.elements) {
    if (e.type !== 'way' || !e.tags || !Array.isArray(e.geometry)) continue;
    const t = e.tags;
    const g = pts(e.geometry.filter((p) => Number.isFinite(p?.lat) && Number.isFinite(p?.lon)));
    if (t.building && t.building !== 'no') {
      if (g.length >= 3) c.buildings.push({ id: e.id, poly: g });
    } else if (t.railway) {
      if (['disused', 'abandoned'].includes(t.railway) || t.disused === 'yes' || t.abandoned === 'yes') continue;
      if (!['rail', 'light_rail', 'narrow_gauge', 'tram'].includes(t.railway) || underground(t)) continue;
      if (g.length >= 2) c.rails.push({ id: e.id, line: g });
    } else if (t.waterway) {
      if (underground(t) || g.length < 2) continue;
      c.waterLines.push({ id: e.id, kind: t.waterway, line: g });
    } else if (t.natural === 'water' || t.landuse === 'reservoir') {
      if (g.length >= 3) c.waterAreas.push({ id: e.id, poly: g });
    }
  }
  return c;
}

export async function fetchCorridor(polylines: LngLat[][], signal?: AbortSignal, opts: RetryOptions = {}): Promise<Corridor> {
  if (!polylines.length) return emptyCorridor();
  const km = polylines.reduce((s, l) => s + polylineLengthM(l), 0) / 1000;
  if (km > MAX_CORRIDOR_KM) throw new Error(`The new roads total ${km.toFixed(1)} km. Structure lookup is limited to ${MAX_CORRIDOR_KM} km.`);
  let res: Response;
  try {
    res = await fetchWithRetry(OVERPASS_URLS, {
      method: 'POST',
      signal,
      headers: { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'data=' + encodeURIComponent(buildCorridorQuery(polylines)),
    }, { attempts: OVERPASS_URLS.length * 2, ...opts });
  } catch (e) {
    if (signal?.aborted || (e as Error).name === 'AbortError') throw e;
    if (e instanceof HttpError) {
      throw new Error(e.status === undefined || [429, 502, 503, 504].includes(e.status)
        ? 'The map data service is busy or unreachable right now. Check your connection and try again in a minute.'
        : `Map data service error (${e.status}).`);
    }
    throw e;
  }
  let json: CorridorResponse;
  try { json = (await res.json()) as CorridorResponse; } catch { throw new Error('The map data service sent an unreadable response. Try again.'); }
  if (!json || !Array.isArray(json.elements)) throw new Error('Unexpected Overpass response');
  return parseCorridor(json);
}
