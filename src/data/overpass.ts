export interface BBox { south: number; west: number; north: number; east: number }
export interface OverpassElement {
  type: 'node' | 'way';
  id: number;
  lat?: number;
  lon?: number;
  nodes?: number[];
  tags?: Record<string, string>;
}
export interface OverpassResponse { elements: OverpassElement[] }

import { fetchWithRetry, HttpError, type RetryOptions } from './http';

export const OVERPASS_URLS = [
  'https://overpass-api.de/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
  'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
];
export const OVERPASS_URL = OVERPASS_URLS[0];
/** Max viewport area in square degrees (about 3 km x 3 km at mid latitudes). */
export const MAX_BBOX_AREA = 0.0008;

export function bboxArea(b: BBox): number {
  const midLat = ((b.south + b.north) / 2) * Math.PI / 180;
  return (b.north - b.south) * (b.east - b.west) * Math.cos(midLat);
}

export function buildQuery(b: BBox): string {
  const bb = `${b.south},${b.west},${b.north},${b.east}`;
  const hw = 'motorway|motorway_link|trunk|trunk_link|primary|primary_link|secondary|secondary_link|tertiary|tertiary_link|unclassified|residential|living_street';
  return `[out:json][timeout:25];(way["highway"~"^(${hw})$"](${bb}););(._;>;);out body;`;
}

export async function fetchRoads(b: BBox, signal?: AbortSignal, opts: RetryOptions = {}): Promise<OverpassResponse> {
  if (bboxArea(b) > MAX_BBOX_AREA) {
    throw new Error('Area too large. Zoom in and try again.');
  }
  let res: Response;
  try {
    res = await fetchWithRetry(OVERPASS_URLS, {
      method: 'POST',
      signal,
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: 'data=' + encodeURIComponent(buildQuery(b)),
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
  let json: OverpassResponse;
  try { json = (await res.json()) as OverpassResponse; } catch { throw new Error('The map data service sent an unreadable response. Try again.'); }
  if (!json || !Array.isArray(json.elements)) throw new Error('Unexpected Overpass response');
  return json;
}
