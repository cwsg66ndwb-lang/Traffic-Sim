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

export const OVERPASS_URL = 'https://overpass-api.de/api/interpreter';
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

export async function fetchRoads(b: BBox, signal?: AbortSignal): Promise<OverpassResponse> {
  if (bboxArea(b) > MAX_BBOX_AREA) {
    throw new Error('Area too large. Zoom in and try again.');
  }
  let res: Response;
  try {
    res = await fetch(OVERPASS_URL, {
      method: 'POST',
      signal,
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/x-www-form-urlencoded',
        'X-Requested-With': 'traffic-sim-web-app',
      },
      body: 'data=' + encodeURIComponent(buildQuery(b)),
    });
  } catch (e) {
    throw new Error('Network error contacting Overpass: ' + (e as Error).message);
  }
  if (res.status === 429 || res.status === 504) throw new Error('Overpass is busy. Try again shortly.');
  if (!res.ok) throw new Error(`Overpass error ${res.status}`);
  const json = (await res.json()) as OverpassResponse;
  if (!json || !Array.isArray(json.elements)) throw new Error('Unexpected Overpass response');
  return json;
}
