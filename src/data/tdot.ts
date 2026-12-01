import type { LngLat } from './network';
import type { BBox } from './overpass';
import { fetchWithRetry, HttpError, type RetryOptions } from './http';

/**
 * One piece of DOT count data. Line segments (TDOT Traffic Lines, GeoJSON files) have two or more
 * coords and carry a two-way AADT. Point counts (CSV rows, GeoJSON Points) are represented as a
 * segment with exactly one coord; the matcher assigns them to the nearest network edge by distance
 * only, since a point has no bearing.
 */
export interface CountSegment {
  aadt: number; // two-way vehicles per day
  year?: string;
  fc?: number; // functional class
  counted: boolean; // true for measured counts, false for DOT estimates
  coords: LngLat[];
}

export const TRAFFIC_LINES_URL =
  'https://services2.arcgis.com/nf3p7v7Zy4fTOh6M/arcgis/rest/services/Traffic_Lines/FeatureServer/0/query';
export const PAGE_SIZE = 2000;
const MAX_PAGES = 10;
const BBOX_PAD = 0.001; // degrees, about 100 m
const OUT_FIELDS = 'AADT,AADTYEAR,FUNCTIONAL_CLASS,AADT_CODE,K_FACTOR,DIR_FACTOR,TN_TIMES_ID';

export function buildTrafficLinesUrl(b: BBox, offset = 0): string {
  const p = new URLSearchParams({
    where: '1=1',
    geometry: `${b.west - BBOX_PAD},${b.south - BBOX_PAD},${b.east + BBOX_PAD},${b.north + BBOX_PAD}`,
    geometryType: 'esriGeometryEnvelope',
    inSR: '4326',
    outSR: '4326',
    spatialRel: 'esriSpatialRelIntersects',
    outFields: OUT_FIELDS,
    orderByFields: 'OBJECTID',
    resultOffset: String(offset),
    resultRecordCount: String(PAGE_SIZE),
    f: 'geojson',
  });
  return `${TRAFFIC_LINES_URL}?${p.toString()}`;
}

const isLngLat = (c: unknown): c is LngLat =>
  Array.isArray(c) && Number.isFinite(c[0]) && Number.isFinite(c[1]) && Math.abs(c[0]) <= 180 && Math.abs(c[1]) <= 90;

/** Case-insensitive property lookup. */
function prop(props: Record<string, unknown> | null | undefined, ...names: string[]): unknown {
  if (!props) return undefined;
  for (const k of Object.keys(props)) if (names.includes(k.toLowerCase())) return props[k];
  return undefined;
}

function positiveNumber(v: unknown): number | undefined {
  const n = typeof v === 'string' ? parseFloat(v.replace(/,/g, '')) : typeof v === 'number' ? v : NaN;
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

/** Convert GeoJSON features to count segments, skipping features without a usable AADT or geometry. */
export function featuresToSegments(features: any[]): CountSegment[] {
  const out: CountSegment[] = [];
  for (const f of features ?? []) {
    const aadt = positiveNumber(prop(f?.properties, 'aadt', 'adt'));
    const g = f?.geometry;
    if (aadt === undefined || !g) continue;
    const code = positiveNumber(prop(f.properties, 'aadt_code'));
    const times = prop(f.properties, 'tn_times_id');
    const hasMeta = prop(f.properties, 'aadt_code') !== undefined || times !== undefined;
    const counted = hasMeta ? code !== undefined || (typeof times === 'string' && times !== '') : true;
    const yr = prop(f.properties, 'aadtyear', 'year');
    const year = yr === undefined || yr === null || yr === '' ? undefined : String(yr);
    const fcv = positiveNumber(prop(f.properties, 'functional_class'));
    const base = { aadt: Math.round(aadt), year, fc: fcv, counted };
    let lines: unknown[][] = [];
    if (g.type === 'LineString') lines = [g.coordinates];
    else if (g.type === 'MultiLineString') lines = g.coordinates;
    else if (g.type === 'Point') {
      if (isLngLat(g.coordinates)) out.push({ ...base, coords: [[g.coordinates[0], g.coordinates[1]]] });
      continue;
    }
    for (const l of lines) {
      if (!Array.isArray(l)) continue;
      const coords = l.filter(isLngLat).map((c) => [c[0], c[1]] as LngLat);
      if (coords.length >= 2) out.push({ ...base, coords });
    }
  }
  return out;
}

/**
 * Fetch AADT segments for a bbox from the TDOT Traffic Lines service, paging until the service says
 * there is nothing more. `fetchImpl` is injectable so tests never touch the network.
 */
export async function fetchTdotCounts(
  b: BBox,
  fetchImpl: typeof fetch = fetch,
  signal?: AbortSignal,
  retry: RetryOptions = {},
): Promise<CountSegment[]> {
  const features: any[] = [];
  for (let page = 0; page < MAX_PAGES; page++) {
    let res: Response;
    try {
      res = await fetchWithRetry([buildTrafficLinesUrl(b, page * PAGE_SIZE)], { signal, headers: { Accept: 'application/json' } }, { ...retry, fetchImpl });
    } catch (e) {
      if (signal?.aborted || (e as Error).name === 'AbortError') throw e;
      if (e instanceof HttpError && e.status !== undefined) throw new Error(`TDOT traffic service error ${e.status}`);
      throw new Error('Network error contacting TDOT traffic service: ' + (e as Error).message);
    }
    let json: any;
    try {
      json = await res.json();
    } catch {
      throw new Error('TDOT traffic service returned an unreadable response');
    }
    if (json?.error) {
      const d = Array.isArray(json.error.details) && json.error.details.length ? ` (${json.error.details.join('; ')})` : '';
      throw new Error(`TDOT traffic service error: ${json.error.message ?? 'unknown'}${d}`);
    }
    if (!json || !Array.isArray(json.features)) throw new Error('Unexpected TDOT traffic service response');
    features.push(...json.features);
    const more = json.exceededTransferLimit === true || json.properties?.exceededTransferLimit === true;
    if (!more || json.features.length === 0) break;
  }
  return featuresToSegments(features);
}

function splitCsvLine(line: string): string[] {
  const out: string[] = [];
  let cur = '', q = false;
  for (const ch of line) {
    if (ch === '"') q = !q;
    else if (ch === ',' && !q) { out.push(cur.trim()); cur = ''; }
    else cur += ch;
  }
  out.push(cur.trim());
  return out;
}

/**
 * Parse a user supplied counts file. Accepts a GeoJSON FeatureCollection (LineString,
 * MultiLineString or Point features with an aadt/adt property) or a CSV with header columns
 * lat, lon (or lng) and aadt, plus an optional year. Throws if no usable count is found.
 */
export function parseCountsFile(text: string): CountSegment[] {
  const t = text.replace(/^\uFEFF/, '').trim();
  if (!t) throw new Error('The counts file is empty');
  let segs: CountSegment[];
  if (t.startsWith('{') || t.startsWith('[')) {
    let json: any;
    try { json = JSON.parse(t); } catch { throw new Error('The counts file is not valid GeoJSON'); }
    const feats = json?.type === 'FeatureCollection' ? json.features : json?.type === 'Feature' ? [json] : null;
    if (!Array.isArray(feats)) throw new Error('Expected a GeoJSON FeatureCollection');
    segs = featuresToSegments(feats);
  } else {
    const lines = t.split(/\r?\n/).filter((l) => l.trim() !== '');
    const head = splitCsvLine(lines[0]).map((h) => h.toLowerCase());
    const iLat = head.indexOf('lat'), iAadt = head.indexOf('aadt');
    const iLon = head.includes('lon') ? head.indexOf('lon') : head.indexOf('lng');
    const iYear = head.indexOf('year');
    if (iLat < 0 || iLon < 0 || iAadt < 0) throw new Error('CSV needs header columns lat, lon (or lng) and aadt');
    segs = [];
    for (const line of lines.slice(1)) {
      const c = splitCsvLine(line);
      const lat = parseFloat(c[iLat]), lng = parseFloat(c[iLon]);
      const aadt = positiveNumber(c[iAadt]);
      if (aadt === undefined || !isLngLat([lng, lat])) continue;
      segs.push({ aadt: Math.round(aadt), year: iYear >= 0 && c[iYear] ? c[iYear] : undefined, counted: true, coords: [[lng, lat]] });
    }
  }
  if (!segs.length) throw new Error('No usable counts found (need a positive AADT and valid coordinates)');
  return segs;
}
