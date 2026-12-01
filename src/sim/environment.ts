import type { CrashRecord } from '../data/crashes';
import { mulberry32 } from './rng';

/**
 * Time of day, light and weather effects on crash likelihood and driving.
 *
 * Everything here is pure and DOM free. Figures come from two sources and are always tagged:
 *  - MEASURED: counts taken from the loaded crash records (hour of day, weather, light, junction split).
 *  - ASSUMED: numbers that the crash data cannot give. The crash layer only holds crashes, so the
 *    traffic volume by hour, how often it rains (exposure) and how weather changes driving are
 *    assumptions, not measurements. Relative risks that divide measured crashes by an assumed
 *    exposure are therefore tagged assumed too.
 */

export type Weather = 'clear' | 'cloudy' | 'rain' | 'snow' | 'fog';
export const WEATHERS: Weather[] = ['clear', 'cloudy', 'rain', 'snow', 'fog'];
export type Light = 'day' | 'dawn_dusk' | 'dark';
export type Tag = 'measured' | 'assumed';

// ---------------------------------------------------------------------------------------------
// Sun model
// ---------------------------------------------------------------------------------------------

const RAD = Math.PI / 180;
/** Minutes of twilight (dawn before sunrise, dusk after sunset) in hours. */
export const TWILIGHT_H = 0.5;

/** Day of year 1..366 for a date, using its UTC calendar fields. */
export function dayOfYear(d: Date): number {
  return Math.floor((Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) - Date.UTC(d.getUTCFullYear(), 0, 0)) / 86400000);
}

/**
 * Sunrise and sunset in local solar hours (12 is solar noon) from a NOAA style approximation:
 * solar declination from the day of year and the standard -0.833 degree horizon for refraction.
 * The equation of time, longitude offset and daylight saving time are ignored, so clock hours in
 * this module are local solar hours. Good to within about 20 minutes, which is enough for a
 * day, twilight or dark label.
 */
export function sunTimes(lat: number, doy: number): { sunrise: number; sunset: number } {
  const decl = 23.44 * Math.sin(((2 * Math.PI) / 365) * (284 + doy)) * RAD;
  const phi = lat * RAD;
  const cosw = (Math.sin(-0.833 * RAD) - Math.sin(phi) * Math.sin(decl)) / (Math.cos(phi) * Math.cos(decl));
  if (cosw >= 1) return { sunrise: 12, sunset: 12 }; // polar night
  if (cosw <= -1) return { sunrise: 0, sunset: 24 }; // midnight sun
  const half = Math.acos(cosw) / RAD / 15;
  return { sunrise: 12 - half, sunset: 12 + half };
}

/** Light at a clock hour (any real number, wrapped to 0..24) with 30 minutes of twilight around the night. */
/** Hour of day (0 to 24) shown by a clock reading in seconds. Used to carry the live clock across a sim rebuild. */
export function hourOfClock(clockSeconds: number): number {
  return (((clockSeconds / 3600) % 24) + 24) % 24;
}

export function lightAt(clockHour: number, lat: number, doy: number): Light {
  const h = ((clockHour % 24) + 24) % 24;
  const { sunrise, sunset } = sunTimes(lat, doy);
  if (h >= sunrise && h <= sunset) return 'day';
  if ((h >= sunrise - TWILIGHT_H && h < sunrise) || (h > sunset && h <= sunset + TWILIGHT_H)) return 'dawn_dusk';
  return 'dark';
}

// ---------------------------------------------------------------------------------------------
// Assumed inputs
// ---------------------------------------------------------------------------------------------

/**
 * ASSUMED typical urban hourly traffic volume, percent of the day's trips per hour (index 0 is
 * midnight to 1 am). A generic two-peak weekday shape, not measured in Tennessee. It is the
 * exposure denominator for the hourly crash risk.
 */
export const ASSUMED_HOURLY_VOLUME_PCT: number[] = [
  0.9, 0.6, 0.5, 0.5, 0.8, 1.7, 4.0, 6.2, 6.0, 5.0, 5.0, 5.4,
  5.9, 5.8, 6.0, 6.8, 7.5, 7.8, 6.0, 4.4, 3.4, 2.6, 1.9, 1.3,
];
const VOLUME_SUM = ASSUMED_HOURLY_VOLUME_PCT.reduce((a, b) => a + b, 0);
/** Hourly volume shares, summing to 1. */
export const ASSUMED_HOURLY_VOLUME: number[] = ASSUMED_HOURLY_VOLUME_PCT.map((v) => v / VOLUME_SUM);

/**
 * ASSUMED placeholder per-vehicle risk by hour used when no crash data is loaded. Night hours carry
 * more risk per vehicle (fatigue, impairment, light), midday less. Not measured. Normalised
 * below so the volume weighted mean is 1.
 */
export const PLACEHOLDER_HOURLY_RISK_RAW: number[] = [
  2.2, 2.4, 2.5, 2.4, 2.0, 1.4, 1.0, 0.9, 0.9, 0.85, 0.85, 0.85,
  0.85, 0.85, 0.9, 0.9, 0.95, 0.95, 1.0, 1.2, 1.4, 1.5, 1.7, 2.0,
];

interface WeatherAssumption {
  /** ASSUMED share of hours with this weather, Middle Tennessee. Sums to 1. */
  climate: number;
  /** ASSUMED traffic volume in this weather relative to clear weather. */
  traffic: number;
  /** ASSUMED placeholder relative per-vehicle crash risk (literature style, not verified). */
  priorRisk: number;
  /** ASSUMED effect on desired speed. */
  speed: number;
  /** ASSUMED effect on time headway. */
  headway: number;
}

export const WEATHER_ASSUMPTIONS: Record<Weather, WeatherAssumption> = {
  clear: { climate: 0.58, traffic: 1.0, priorRisk: 1.0, speed: 1.0, headway: 1.0 },
  cloudy: { climate: 0.3, traffic: 1.0, priorRisk: 1.0, speed: 1.0, headway: 1.0 },
  rain: { climate: 0.09, traffic: 0.95, priorRisk: 1.5, speed: 0.92, headway: 1.15 },
  snow: { climate: 0.01, traffic: 0.7, priorRisk: 2.0, speed: 0.75, headway: 1.5 },
  fog: { climate: 0.02, traffic: 0.9, priorRisk: 1.6, speed: 0.85, headway: 1.3 },
};

/** ASSUMED effect of darkness on desired speed and headway. */
export const DARK_SPEED_FACTOR = 0.97;
export const DARK_HEADWAY_FACTOR = 1.05;

/** Pseudo counts that weigh the neutral hourly profile and the weather prior against measured crashes. */
export const HOURLY_PSEUDO_COUNT = 150;
export const WEATHER_PSEUDO_COUNT = 30;
const HOURLY_CLAMP: [number, number] = [0.35, 3.5];
const WEATHER_CLAMP: [number, number] = [0.5, 4];
const clamp = (x: number, [lo, hi]: [number, number]) => Math.max(lo, Math.min(hi, x));

// ---------------------------------------------------------------------------------------------
// Deriving risk from crash records
// ---------------------------------------------------------------------------------------------

export interface HourlyRisk {
  /** Relative per-vehicle crash risk by hour for junction (node) and other (edge) crashes. */
  node: number[];
  edge: number[];
  /** Records with a known time used for each table. */
  nNode: number;
  nEdge: number;
}

/** Scale so that the volume weighted mean multiplier is 1, keeping annual totals unchanged. */
function normalise(m: number[]): number[] {
  let mean = 0;
  for (let h = 0; h < 24; h++) mean += ASSUMED_HOURLY_VOLUME[h] * m[h];
  return m.map((x) => x / (mean || 1));
}

function hourlyFromCounts(counts: number[]): { m: number[]; n: number } {
  const n = counts.reduce((a, b) => a + b, 0);
  if (n === 0) return { m: normalise(PLACEHOLDER_HOURLY_RISK_RAW), n: 0 };
  // Smooth over neighbouring hours (1/4, 1/2, 1/4, wrapping at midnight).
  const sm = counts.map((_, h) => 0.25 * counts[(h + 23) % 24] + 0.5 * counts[h] + 0.25 * counts[(h + 1) % 24]);
  const w = n / (n + HOURLY_PSEUDO_COUNT); // weight of the data, shrinking small samples toward 1
  const raw = sm.map((c, h) => {
    const share = (c + 0.5) / (n + 12);
    return Math.pow(share / ASSUMED_HOURLY_VOLUME[h], w);
  });
  return { m: normalise(raw.map((x) => clamp(x, HOURLY_CLAMP))), n };
}

/**
 * Relative per-vehicle risk by hour. For each hour, measured crash share divided by assumed volume
 * share, smoothed over neighbouring hours, shrunk toward 1 by sample size (exponent n / (n + 150)),
 * clamped to 0.35..3.5 and normalised so the volume weighted mean is 1. Records without a known
 * time are skipped. Junction and non-junction crashes get separate tables. With no usable records
 * a placeholder night heavy profile is returned (assumed, see PLACEHOLDER_HOURLY_RISK_RAW).
 */
export function deriveHourlyRisk(records: CrashRecord[]): HourlyRisk {
  const nodeC = new Array<number>(24).fill(0), edgeC = new Array<number>(24).fill(0);
  for (const r of records) {
    if (r.time === undefined) continue;
    const h = Math.min(23, Math.max(0, Math.floor(r.time / 60)));
    (r.junction ? nodeC : edgeC)[h]++;
  }
  const a = hourlyFromCounts(nodeC), b = hourlyFromCounts(edgeC);
  return { node: a.m, edge: b.m, nNode: a.n, nEdge: b.n };
}

export interface WeatherRisk {
  weather: Weather;
  climate: number; // ASSUMED share of hours
  traffic: number; // ASSUMED relative traffic volume
  exposure: number; // ASSUMED share of vehicle trips (climate x traffic, normalised)
  measuredShare: { node: number; edge: number }; // MEASURED share of known-weather crashes, 0 without data
  n: { node: number; edge: number }; // MEASURED crashes of this weather
  /** Relative per-vehicle crash risk, node (junction) and edge (other). Exposure weighted mean is 1. */
  risk: { node: number; edge: number };
  priorRisk: number; // ASSUMED placeholder
  speedFactor: number; // ASSUMED
  headwayFactor: number; // ASSUMED
}

function weatherTable(records: CrashRecord[], junction: boolean): { rr: number[]; share: number[]; n: number[]; total: number } {
  const n = WEATHERS.map(() => 0);
  for (const r of records) {
    if (!r.weather || r.weather === 'other' || r.junction !== junction) continue;
    n[WEATHERS.indexOf(r.weather)]++;
  }
  const total = n.reduce((a, b) => a + b, 0);
  const expo = weatherExposure();
  const rr = WEATHERS.map((w, i) => {
    const prior = WEATHER_ASSUMPTIONS[w].priorRisk;
    if (total === 0) return prior;
    const measured = Math.max(0.05, n[i] / total / expo[i]);
    const wt = n[i] / (n[i] + WEATHER_PSEUDO_COUNT);
    return clamp(Math.exp(wt * Math.log(measured) + (1 - wt) * Math.log(prior)), WEATHER_CLAMP);
  });
  let mean = 0;
  rr.forEach((x, i) => { mean += expo[i] * x; });
  return { rr: rr.map((x) => x / mean), share: n.map((c) => (total ? c / total : 0)), n, total };
}

function weatherExposure(): number[] {
  const raw = WEATHERS.map((w) => WEATHER_ASSUMPTIONS[w].climate * WEATHER_ASSUMPTIONS[w].traffic);
  const s = raw.reduce((a, b) => a + b, 0);
  return raw.map((x) => x / s);
}

/**
 * Weather table. relative risk = measured share of known-weather crashes / assumed exposure share
 * (climatology times the assumed lower traffic in bad weather), shrunk toward a placeholder prior by
 * n / (n + 30) on the log scale, clamped to 0.5..4 and normalised so the exposure weighted mean is 1.
 * Separate junction and non-junction figures. Without weather data the prior is used.
 */
export function deriveWeatherRisk(records: CrashRecord[]): Record<Weather, WeatherRisk> {
  const node = weatherTable(records, true), edge = weatherTable(records, false);
  const expo = weatherExposure();
  const out = {} as Record<Weather, WeatherRisk>;
  WEATHERS.forEach((w, i) => {
    const a = WEATHER_ASSUMPTIONS[w];
    out[w] = {
      weather: w, climate: a.climate, traffic: a.traffic, exposure: expo[i],
      measuredShare: { node: node.share[i], edge: edge.share[i] },
      n: { node: node.n[i], edge: edge.n[i] },
      risk: { node: node.rr[i], edge: edge.rr[i] },
      priorRisk: a.priorRisk, speedFactor: a.speed, headwayFactor: a.headway,
    };
  });
  return out;
}

// ---------------------------------------------------------------------------------------------
// Environment model and state
// ---------------------------------------------------------------------------------------------

export interface EnvironmentModel {
  hourly: HourlyRisk;
  weather: Record<Weather, WeatherRisk>;
  lat: number;
  doy: number;
  /** True when the hourly and weather tables use loaded crash records. */
  measured: boolean;
  nRecords: number;
  /** ASSUMED driving effect of darkness. */
  dark: { speed: number; headway: number };
}

export interface EnvironmentOptions { lat?: number; doy?: number }

/** Build the model from crash records (or none, which gives the assumed placeholders). */
export function buildEnvironmentModel(records: CrashRecord[] = [], opts: EnvironmentOptions = {}): EnvironmentModel {
  return {
    hourly: deriveHourlyRisk(records),
    weather: deriveWeatherRisk(records),
    lat: opts.lat ?? 36.2,
    doy: opts.doy ?? 172,
    measured: records.length > 0,
    nRecords: records.length,
    dark: { speed: DARK_SPEED_FACTOR, headway: DARK_HEADWAY_FACTOR },
  };
}

/** A model that changes nothing: every multiplier is 1 and weather has no driving effect. */
export function neutralEnvironmentModel(opts: EnvironmentOptions = {}): EnvironmentModel {
  const ones = () => new Array<number>(24).fill(1);
  const weather = {} as Record<Weather, WeatherRisk>;
  const base = deriveWeatherRisk([]);
  for (const w of WEATHERS) weather[w] = { ...base[w], risk: { node: 1, edge: 1 }, speedFactor: 1, headwayFactor: 1 };
  return {
    hourly: { node: ones(), edge: ones(), nNode: 0, nEdge: 0 }, weather,
    lat: opts.lat ?? 36.2, doy: opts.doy ?? 172, measured: false, nRecords: 0, dark: { speed: 1, headway: 1 },
  };
}

/** Seeded random weather spells (2 to 12 hours each) drawn from the assumed climatology. */
export class WeatherSpells {
  private spells: { until: number; w: Weather }[] = [];
  private rng: () => number;
  constructor(seed = 7) { this.rng = mulberry32(seed >>> 0); }

  /** Weather at an absolute clock time in seconds since the first midnight. */
  at(clockSeconds: number): Weather {
    const t = Math.max(0, clockSeconds);
    while (!this.spells.length || this.spells[this.spells.length - 1].until <= t) {
      const from = this.spells.length ? this.spells[this.spells.length - 1].until : 0;
      let x = this.rng();
      let w: Weather = 'clear';
      for (const k of WEATHERS) { x -= WEATHER_ASSUMPTIONS[k].climate; if (x < 0) { w = k; break; } }
      this.spells.push({ until: from + (2 + this.rng() * 10) * 3600, w });
    }
    for (const s of this.spells) if (s.until > t) return s.w;
    return 'clear';
  }
}

export interface Multipliers { edge: number; node: number }
export interface DrivingEffects { speed: number; headway: number }

export interface EnvironmentSettings {
  startHour?: number; // clock hour at sim time 0
  weather?: Weather | 'auto';
  riskEffects?: boolean; // apply crash multipliers and driving effects (default true)
  timeVolume?: boolean; // scale demand by the assumed hourly volume profile (default false)
  weatherSeed?: number;
}

/**
 * Mutable environment shared by the live sim and headless runs. All queries take the absolute
 * clock in seconds (start hour times 3600 plus sim time), so the object holds no sim state.
 */
export class Environment {
  startHour: number;
  weather: Weather | 'auto';
  riskEffects: boolean;
  timeVolume: boolean;
  private spells: WeatherSpells;

  constructor(public model: EnvironmentModel, s: EnvironmentSettings = {}) {
    this.startHour = s.startHour ?? 12;
    this.weather = s.weather ?? 'clear';
    this.riskEffects = s.riskEffects ?? true;
    this.timeVolume = s.timeVolume ?? false;
    this.spells = new WeatherSpells(s.weatherSeed ?? 7);
  }

  /** Clock in seconds for a sim time. */
  clockAt(simTime: number): number { return this.startHour * 3600 + simTime; }

  weatherAt(clockSeconds: number): Weather {
    return this.weather === 'auto' ? this.spells.at(clockSeconds) : this.weather;
  }

  lightAtClock(clockSeconds: number): Light { return lightAt(clockSeconds / 3600, this.model.lat, this.model.doy); }

  /** Crash multipliers (hour of day times weather). 1 and 1 when risk effects are off. */
  multipliers(clockSeconds: number): Multipliers { return crashMultipliers(this, clockSeconds); }

  /** Desired speed and headway factors from weather and darkness. 1 and 1 when risk effects are off. */
  driving(clockSeconds: number): DrivingEffects {
    if (!this.riskEffects) return { speed: 1, headway: 1 };
    const w = this.model.weather[this.weatherAt(clockSeconds)];
    const dark = this.lightAtClock(clockSeconds) === 'dark';
    return { speed: w.speedFactor * (dark ? this.model.dark.speed : 1), headway: w.headwayFactor * (dark ? this.model.dark.headway : 1) };
  }

  /** Demand scale from the assumed hourly profile (mean 1 over the day), or 1 when off. */
  volumeScale(clockSeconds: number): number {
    if (!this.timeVolume) return 1;
    const h = Math.floor(((clockSeconds / 3600) % 24 + 24) % 24);
    return ASSUMED_HOURLY_VOLUME[h] * 24;
  }
}

/** Hour of day multiplier times weather multiplier, with junction tables for node and the rest for edge. */
export function crashMultipliers(env: Environment, clockSeconds: number): Multipliers {
  if (!env.riskEffects) return { edge: 1, node: 1 };
  const h = Math.floor(((clockSeconds / 3600) % 24 + 24) % 24);
  const w = env.model.weather[env.weatherAt(clockSeconds)];
  return { edge: env.model.hourly.edge[h] * w.risk.edge, node: env.model.hourly.node[h] * w.risk.node };
}

// ---------------------------------------------------------------------------------------------
// Description for the UI and README
// ---------------------------------------------------------------------------------------------

export interface DescribedValue { label: string; value: number; unit: string; tag: Tag }
export interface DescribedSection { title: string; rows: DescribedValue[] }

/**
 * Every number the model uses, each tagged measured or assumed. Counts and shares taken from the
 * crash records are measured. Volumes, climatology, driving effects, the placeholder prior and every
 * ratio that divides by an assumed exposure are assumed.
 */
export function describeEnvironment(model: EnvironmentModel): DescribedSection[] {
  const out: DescribedSection[] = [];
  const dataTag: Tag = model.measured ? 'measured' : 'assumed';
  const hourRows: DescribedValue[] = [];
  const peak = (m: number[]) => m.reduce((b, x, h) => (x > m[b] ? h : b), 0);
  const low = (m: number[]) => m.reduce((b, x, h) => (x < m[b] ? h : b), 0);
  hourRows.push({ label: 'Crashes with a known hour, junction', value: model.hourly.nNode, unit: 'crashes', tag: 'measured' });
  hourRows.push({ label: 'Crashes with a known hour, other', value: model.hourly.nEdge, unit: 'crashes', tag: 'measured' });
  for (const [name, m] of [['junction', model.hourly.node], ['other', model.hourly.edge]] as const) {
    hourRows.push({ label: `Riskiest hour (${name})`, value: peak(m), unit: 'hour', tag: 'assumed' });
    hourRows.push({ label: `Relative risk at riskiest hour (${name}, measured crashes over assumed volume)`, value: m[peak(m)], unit: 'x', tag: 'assumed' });
    hourRows.push({ label: `Safest hour (${name})`, value: low(m), unit: 'hour', tag: 'assumed' });
    hourRows.push({ label: `Relative risk at safest hour (${name})`, value: m[low(m)], unit: 'x', tag: 'assumed' });
  }
  out.push({ title: model.measured ? 'Time of day (crash counts measured, volume assumed)' : 'Time of day (no crash data, placeholder profile assumed)', rows: hourRows });
  out.push({ title: 'Sun and clock (sunrise and sunset are local solar time, not applied to the clock)', rows: [
    { label: 'Longitude lag of solar time behind standard time, not applied', value: 45, unit: 'min', tag: 'assumed' },
    { label: 'Daylight saving shift, not applied, so "dark" can lead the recorded clock hours', value: 60, unit: 'min', tag: 'assumed' },
  ] });
  const vol: DescribedValue[] = ASSUMED_HOURLY_VOLUME.map((v, h) => ({ label: `Traffic volume share at ${String(h).padStart(2, '0')}:00`, value: v * 100, unit: '%', tag: 'assumed' as Tag }));
  out.push({ title: 'Assumed hourly traffic volume', rows: vol });
  for (const w of WEATHERS) {
    const r = model.weather[w];
    out.push({
      title: `Weather: ${w}`,
      rows: [
        { label: 'Share of hours (Middle Tennessee climatology)', value: r.climate * 100, unit: '%', tag: 'assumed' },
        { label: 'Traffic volume relative to clear', value: r.traffic, unit: 'x', tag: 'assumed' },
        { label: 'Share of junction crashes', value: r.measuredShare.node * 100, unit: '%', tag: dataTag },
        { label: 'Share of other crashes', value: r.measuredShare.edge * 100, unit: '%', tag: dataTag },
        { label: 'Crashes of this weather (junction + other)', value: r.n.node + r.n.edge, unit: 'crashes', tag: dataTag },
        { label: 'Placeholder risk prior', value: r.priorRisk, unit: 'x', tag: 'assumed' },
        { label: 'Relative risk, junction', value: r.risk.node, unit: 'x', tag: 'assumed' },
        { label: 'Relative risk, other', value: r.risk.edge, unit: 'x', tag: 'assumed' },
        { label: 'Desired speed factor', value: r.speedFactor, unit: 'x', tag: 'assumed' },
        { label: 'Time headway factor', value: r.headwayFactor, unit: 'x', tag: 'assumed' },
      ],
    });
  }
  out.push({
    title: 'Darkness driving effect',
    rows: [
      { label: 'Desired speed factor', value: model.dark.speed, unit: 'x', tag: 'assumed' },
      { label: 'Time headway factor', value: model.dark.headway, unit: 'x', tag: 'assumed' },
    ],
  });
  return out;
}

// ---------------------------------------------------------------------------------------------
// Ambient look (pure, used by the map overlay)
// ---------------------------------------------------------------------------------------------

/** CSS colour and label for the tint over the map. Night is dark blue, dusk orange, rain grey, fog pale. */
export function ambientLook(light: Light, weather: Weather): { color: string; label: string } {
  const base = light === 'dark' ? [10, 20, 60, 0.38] : light === 'dawn_dusk' ? [255, 140, 60, 0.18] : [0, 0, 0, 0];
  const wx: Record<Weather, [number, number, number, number]> = {
    clear: [0, 0, 0, 0], cloudy: [90, 100, 110, 0.1], rain: [60, 80, 110, 0.2], snow: [235, 240, 250, 0.22], fog: [220, 220, 220, 0.3],
  };
  const w = wx[weather];
  const a = 1 - (1 - base[3]) * (1 - w[3]);
  const mix = (i: number) => (a > 0 ? Math.round((base[i] * base[3] * (1 - w[3]) + w[i] * w[3]) / a) : 0);
  const lightLabel = light === 'dark' ? 'Night' : light === 'dawn_dusk' ? 'Dawn or dusk' : 'Day';
  return { color: `rgba(${mix(0)},${mix(1)},${mix(2)},${a.toFixed(2)})`, label: `${lightLabel}, ${weather}` };
}

export const formatClock = (hour: number): string => {
  const m = Math.round((((hour % 24) + 24) % 24) * 60) % 1440;
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
};
