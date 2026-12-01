import type { BBox } from './overpass';
import { fetchWithRetry, HttpError, type RetryOptions } from './http';

export type Severity = 'pdo' | 'possible' | 'minor' | 'serious' | 'fatal';
export const SEVERITIES: Severity[] = ['pdo', 'possible', 'minor', 'serious', 'fatal'];

/** One historical crash at a geocoded point. */
export interface CrashRecord {
  lng: number;
  lat: number;
  date?: number; // epoch ms
  time?: number; // minutes since midnight
  severity: Severity;
  vehicles: number;
  junction: boolean;
  manner?: string;
  light?: LightClass; // undefined when unknown
  weather?: WeatherClass; // undefined when unknown
}

export type LightClass = 'day' | 'dawn_dusk' | 'dark';
export type WeatherClass = 'clear' | 'cloudy' | 'rain' | 'snow' | 'fog' | 'other';

export const CRASHES_URL =
  'https://services2.arcgis.com/nf3p7v7Zy4fTOh6M/arcgis/rest/services/Tennessee_Crashes_JAN_2021_JAN_2025/FeatureServer/0/query';
export const PAGE_SIZE = 2000;
const MAX_PAGES = 30;
const BBOX_PAD = 0.0005; // degrees, about 50 m
const OUT_FIELDS = 'DATEOFCRAS,TIMEOFCRAS,TYPEOFCRAS,TOTALVEHIC,MANNEROFCO,RELATIONTO,LIGHTCONDI,WEATHERCON';
/** The TDOT service covers Jan 2021 to Jan 2025. */
export const TDOT_SERVICE_YEARS = 4;

export function buildCrashesUrl(b: BBox, offset = 0): string {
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
  return `${CRASHES_URL}?${p.toString()}`;
}

/** Map a TDOT TYPEOFCRAS string or a plain severity word to a Severity. Unknown values count as pdo. */
export function mapSeverity(s: unknown): Severity {
  const t = typeof s === 'string' ? s.trim().toLowerCase() : '';
  if (t.startsWith('fatal')) return 'fatal';
  if (t.includes('serious')) return 'serious';
  if (t.includes('minor')) return 'minor';
  if (t.includes('possible')) return 'possible';
  return 'pdo';
}

const isLngLat = (c: unknown): c is [number, number] =>
  Array.isArray(c) && Number.isFinite(c[0]) && Number.isFinite(c[1]) && Math.abs(c[0]) <= 180 && Math.abs(c[1]) <= 90;

/** Case-insensitive property lookup. */
function prop(props: Record<string, unknown> | null | undefined, ...names: string[]): unknown {
  if (!props) return undefined;
  for (const k of Object.keys(props)) if (names.includes(k.toLowerCase())) return props[k];
  return undefined;
}

/** HHMM number or "HH:MM" / "HHMM" string to minutes since midnight. 0 is ambiguous (midnight or unknown) and gives undefined. */
function parseTime(v: unknown): number | undefined {
  if (v === undefined || v === null || v === '') return undefined;
  let h: number, m: number;
  if (typeof v === 'string' && v.includes(':')) {
    const [a, b] = v.split(':');
    h = parseInt(a, 10); m = parseInt(b, 10);
  } else {
    const n = typeof v === 'number' ? v : parseInt(String(v), 10);
    if (!Number.isFinite(n)) return undefined;
    h = Math.floor(n / 100); m = n % 100;
  }
  if (!Number.isFinite(h) || !Number.isFinite(m) || h < 0 || h > 23 || m < 0 || m > 59) return undefined;
  if (h === 0 && m === 0) return undefined;
  return h * 60 + m;
}

/**
 * TDOT LIGHTCONDI to a light class. '--', 'Unknown', 'OTHER', numeric codes and anything else
 * unrecognised give undefined. 'DARK-UNKNOWN LIGHTING' still means dark.
 */
export function normalizeLight(v: unknown): LightClass | undefined {
  if (typeof v !== 'string') return undefined;
  const t = v.trim().toLowerCase();
  if (t === 'daylight' || t === 'day') return 'day';
  if (t === 'dawn' || t === 'dusk' || t === 'dawn_dusk') return 'dawn_dusk';
  if (t.startsWith('dark')) return 'dark';
  return undefined;
}

/**
 * TDOT WEATHERCON to a weather class. '--', 'Unknown', 'OTHER' and numeric strings such as '11'
 * give undefined. Blowing snow counts as snow, other named conditions (cross winds, blowing sand)
 * as 'other'.
 */
export function normalizeWeather(v: unknown): WeatherClass | undefined {
  if (typeof v !== 'string') return undefined;
  const t = v.trim().toLowerCase();
  if (!t || t === '--' || t === 'unknown' || t === 'other' || /^\d+$/.test(t)) return undefined;
  if (t === 'clear') return 'clear';
  if (t === 'cloudy') return 'cloudy';
  if (t === 'rain') return 'rain';
  if (t.includes('snow') || t.includes('sleet') || t.includes('hail') || t.includes('freezing')) return 'snow';
  if (t.includes('fog') || t.includes('smoke')) return 'fog';
  if (t.includes('wind') || t.includes('blowing')) return 'other';
  return undefined;
}

function parseDate(v: unknown): number | undefined {
  if (v === undefined || v === null || v === '') return undefined;
  if (typeof v === 'number') return Number.isFinite(v) && v > 0 ? v : undefined;
  const s = String(v).trim();
  const t = /^\d{9,}$/.test(s) ? parseInt(s, 10) : Date.parse(s);
  return Number.isFinite(t) && t > 0 ? t : undefined;
}

function parseVehicles(v: unknown): number {
  const n = typeof v === 'number' ? v : parseInt(String(v ?? ''), 10);
  return Number.isFinite(n) && n >= 1 ? Math.round(n) : 2;
}

/**
 * Distinct RELATIONTO values seen in a real Lebanon, TN response: 'NON_JUNCTION', 'INTERSECTION',
 * 'INTERSECTION RELATED', 'DRIVEWAY, ALLEY ACCESS, ETC.', 'RAIL GRADE CROSSING' and '--' (unknown).
 * Only the two intersection values mean a crash tied to a network node. Driveway and rail crossing
 * crashes are not at a modelled junction, and '--' is unknown, so those stay road (edge) crashes.
 */
export function isJunctionRelation(v: unknown): boolean {
  if (typeof v !== 'string') return false;
  const t = v.trim().toUpperCase();
  return t === 'INTERSECTION' || t === 'INTERSECTION RELATED';
}

function truthy(v: unknown): boolean {
  if (typeof v === 'boolean') return v;
  if (typeof v === 'number') return v !== 0;
  const t = String(v ?? '').trim().toLowerCase();
  return t === 'true' || t === 'yes' || t === 'y' || t === '1';
}

/** Convert service GeoJSON features to crash records, skipping features without a point geometry. */
export function featuresToCrashes(features: any[]): CrashRecord[] {
  const out: CrashRecord[] = [];
  for (const f of features ?? []) {
    const c = f?.geometry?.type === 'Point' ? f.geometry.coordinates : undefined;
    if (!isLngLat(c)) continue;
    const p = f.properties;
    const manner = prop(p, 'mannerofco');
    out.push({
      lng: c[0],
      lat: c[1],
      date: parseDate(prop(p, 'dateofcras')),
      time: parseTime(prop(p, 'timeofcras')),
      severity: mapSeverity(prop(p, 'typeofcras')),
      vehicles: parseVehicles(prop(p, 'totalvehic')),
      junction: isJunctionRelation(prop(p, 'relationto')),
      manner: typeof manner === 'string' && manner ? manner : undefined,
      light: normalizeLight(prop(p, 'lightcondi')),
      weather: normalizeWeather(prop(p, 'weathercon')),
    });
  }
  return out;
}

/**
 * Fetch crash records for a bbox from the TDOT crash service, paging until the service says there
 * is nothing more. `fetchImpl` is injectable so tests never touch the network.
 */
export async function fetchTdotCrashes(
  b: BBox,
  fetchImpl: typeof fetch = fetch,
  signal?: AbortSignal,
  options: RetryOptions & { onTruncated?: (records: number) => void } = {},
): Promise<CrashRecord[]> {
  const { onTruncated, ...retry } = options;
  const features: any[] = [];
  for (let page = 0; page < MAX_PAGES; page++) {
    let res: Response;
    try {
      res = await fetchWithRetry([buildCrashesUrl(b, page * PAGE_SIZE)], { signal, headers: { Accept: 'application/json' } }, { ...retry, fetchImpl });
    } catch (e) {
      if (signal?.aborted || (e as Error).name === 'AbortError') throw e;
      if (e instanceof HttpError && e.status !== undefined) throw new Error(`TDOT crash service error ${e.status}`);
      throw new Error('Network error contacting TDOT crash service: ' + (e as Error).message);
    }
    let json: any;
    try {
      json = await res.json();
    } catch {
      throw new Error('TDOT crash service returned an unreadable response');
    }
    if (json?.error) {
      const d = Array.isArray(json.error.details) && json.error.details.length ? ` (${json.error.details.join('; ')})` : '';
      throw new Error(`TDOT crash service error: ${json.error.message ?? 'unknown'}${d}`);
    }
    if (!json || !Array.isArray(json.features)) throw new Error('Unexpected TDOT crash service response');
    features.push(...json.features);
    const more = json.exceededTransferLimit === true || json.properties?.exceededTransferLimit === true;
    if (!more || json.features.length === 0) break;
    if (page === MAX_PAGES - 1) onTruncated?.(features.length);
  }
  return featuresToCrashes(features);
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
 * Parse a user supplied crash file. Accepts a GeoJSON FeatureCollection of Points (properties
 * severity or typeofcras, date or dateofcras, time or timeofcras, vehicles or totalvehic, junction)
 * or a CSV with header columns lat, lon (or lng) and optional date, time, severity, vehicles,
 * junction, light, weather. Severity words: pdo/property, possible, minor, serious, fatal, or TDOT strings.
 * Throws if the file is empty or has no usable rows.
 */
export function parseCrashesFile(text: string): CrashRecord[] {
  const t = text.replace(/^\uFEFF/, '').trim();
  if (!t) throw new Error('The crashes file is empty');
  let recs: CrashRecord[];
  if (t.startsWith('{') || t.startsWith('[')) {
    let json: any;
    try { json = JSON.parse(t); } catch { throw new Error('The crashes file is not valid GeoJSON'); }
    const feats = json?.type === 'FeatureCollection' ? json.features : json?.type === 'Feature' ? [json] : null;
    if (!Array.isArray(feats)) throw new Error('Expected a GeoJSON FeatureCollection');
    recs = [];
    for (const f of feats) {
      const c = f?.geometry?.type === 'Point' ? f.geometry.coordinates : undefined;
      if (!isLngLat(c)) continue;
      const p = f.properties;
      const jn = prop(p, 'junction');
      recs.push({
        lng: c[0], lat: c[1],
        date: parseDate(prop(p, 'date', 'dateofcras')),
        time: parseTime(prop(p, 'time', 'timeofcras')),
        severity: mapSeverity(prop(p, 'severity', 'typeofcras')),
        vehicles: parseVehicles(prop(p, 'vehicles', 'totalvehic')),
        junction: jn !== undefined ? truthy(jn) : isJunctionRelation(prop(p, 'relationto')),
        manner: typeof prop(p, 'mannerofco') === 'string' ? (prop(p, 'mannerofco') as string) : undefined,
        light: normalizeLight(prop(p, 'light', 'lightcondi')),
        weather: normalizeWeather(prop(p, 'weather', 'weathercon')),
      });
    }
  } else {
    const lines = t.split(/\r?\n/).filter((l) => l.trim() !== '');
    const head = splitCsvLine(lines[0]).map((h) => h.toLowerCase());
    const iLat = head.indexOf('lat');
    const iLon = head.includes('lon') ? head.indexOf('lon') : head.indexOf('lng');
    if (iLat < 0 || iLon < 0) throw new Error('CSV needs header columns lat and lon (or lng)');
    const col = (name: string) => head.indexOf(name);
    const iDate = col('date'), iTime = col('time'), iSev = col('severity'), iVeh = col('vehicles'), iJn = col('junction');
    const iLight = col('light'), iWeather = col('weather');
    recs = [];
    for (const line of lines.slice(1)) {
      const c = splitCsvLine(line);
      const lat = parseFloat(c[iLat]), lng = parseFloat(c[iLon]);
      if (!isLngLat([lng, lat])) continue;
      recs.push({
        lng, lat,
        date: iDate >= 0 ? parseDate(c[iDate]) : undefined,
        time: iTime >= 0 ? parseTime(c[iTime]) : undefined,
        severity: iSev >= 0 ? mapSeverity(c[iSev]) : 'pdo',
        vehicles: iVeh >= 0 ? parseVehicles(c[iVeh]) : 2,
        junction: iJn >= 0 ? truthy(c[iJn]) : false,
        light: iLight >= 0 ? normalizeLight(c[iLight]) : undefined,
        weather: iWeather >= 0 ? normalizeWeather(c[iWeather]) : undefined,
      });
    }
  }
  if (!recs.length) throw new Error('No usable crashes found (need valid coordinates)');
  return recs;
}

const YEAR_MS = 365.25 * 24 * 3600 * 1000;

/**
 * Years of observation covered by the records: the span between the earliest and latest dated
 * record, at least 1. With no dates, 1. For the TDOT service pass TDOT_SERVICE_YEARS instead,
 * since it covers Jan 2021 to Jan 2025 whatever the dates in a small area happen to be.
 */
export function observationYears(records: CrashRecord[]): number {
  let lo = Infinity, hi = -Infinity;
  for (const r of records) {
    if (r.date === undefined) continue;
    if (r.date < lo) lo = r.date;
    if (r.date > hi) hi = r.date;
  }
  if (!Number.isFinite(lo)) return 1;
  return Math.max(1, (hi - lo) / YEAR_MS);
}
