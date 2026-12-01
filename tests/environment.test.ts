import { describe, it, expect } from 'vitest';
import crashFixture from './fixtures/lebanon-crashes.json';
import small from './fixtures/small.json';
import { buildNetwork, type NetEdge, type NetNode, type Network } from '../src/data/network';
import type { OverpassResponse } from '../src/data/overpass';
import { featuresToCrashes, normalizeLight, normalizeWeather, type CrashRecord } from '../src/data/crashes';
import {
  ambientLook, ASSUMED_HOURLY_VOLUME, buildEnvironmentModel, crashMultipliers, dayOfYear, deriveHourlyRisk, deriveWeatherRisk,
  describeEnvironment, Environment, formatClock, hourOfClock, lightAt, neutralEnvironmentModel, sunTimes, WeatherSpells, WEATHERS,
} from '../src/sim/environment';
import { Sim } from '../src/sim/sim';
import { buildGraph } from '../src/sim/graph';
import { buildCrashModel, type CrashModel } from '../src/sim/incidents';
import { computeRates, emptyMatch, matchCrashes, rankProblemNodes, PROBLEM_MIN_CRASHES } from '../src/sim/crashrisk';
import { runScenario } from '../src/edit/scenario';

const LEBANON_LAT = 36.2;
const SUMMER = 172, WINTER = 355;

const rec = (hour: number, extra: Partial<CrashRecord> = {}): CrashRecord => ({
  lng: -86.3, lat: 36.2, severity: 'pdo', vehicles: 2, junction: false, time: hour * 60 + 5, ...extra,
});
const volMean = (m: number[]) => m.reduce((s, x, h) => s + x * ASSUMED_HOURLY_VOLUME[h], 0);

describe('normalisers', () => {
  it('maps light values and treats unknowns as undefined', () => {
    expect(normalizeLight('Daylight')).toBe('day');
    expect(normalizeLight('Dark-Lighted')).toBe('dark');
    expect(normalizeLight('Dark-Not Lighted')).toBe('dark');
    expect(normalizeLight('DARK-UNKNOWN LIGHTING')).toBe('dark');
    expect(normalizeLight('Dawn')).toBe('dawn_dusk');
    expect(normalizeLight('Dusk')).toBe('dawn_dusk');
    for (const v of ['--', 'Unknown', 'OTHER', '11', '', undefined, 5]) expect(normalizeLight(v)).toBeUndefined();
  });
  it('maps weather values and treats unknowns as undefined', () => {
    expect(normalizeWeather('Clear')).toBe('clear');
    expect(normalizeWeather('Cloudy')).toBe('cloudy');
    expect(normalizeWeather('Rain')).toBe('rain');
    expect(normalizeWeather('Snow')).toBe('snow');
    expect(normalizeWeather('Blowing Snow')).toBe('snow');
    expect(normalizeWeather('Fog')).toBe('fog');
    expect(normalizeWeather('Severe Cross-Winds')).toBe('other');
    for (const v of ['--', 'Unknown', 'OTHER', '11', '', undefined, 3]) expect(normalizeWeather(v)).toBeUndefined();
  });
});

describe('sun model', () => {
  it('gives longer summer days than winter days at Lebanon, TN', () => {
    const s = sunTimes(LEBANON_LAT, SUMMER), w = sunTimes(LEBANON_LAT, WINTER);
    expect(s.sunset - s.sunrise).toBeGreaterThan(14);
    expect(s.sunset - s.sunrise).toBeLessThan(15.5);
    expect(w.sunset - w.sunrise).toBeGreaterThan(9);
    expect(w.sunset - w.sunrise).toBeLessThan(10.5);
  });
  it('labels the same clock hour differently in summer and winter', () => {
    expect(lightAt(18.5, LEBANON_LAT, SUMMER)).toBe('day');
    expect(lightAt(18.5, LEBANON_LAT, WINTER)).toBe('dark');
    expect(lightAt(12, LEBANON_LAT, WINTER)).toBe('day');
    expect(lightAt(2, LEBANON_LAT, SUMMER)).toBe('dark');
    expect(lightAt(26, LEBANON_LAT, SUMMER)).toBe('dark'); // wraps
    const w = sunTimes(LEBANON_LAT, WINTER);
    expect(lightAt(w.sunset + 0.25, LEBANON_LAT, WINTER)).toBe('dawn_dusk');
    expect(lightAt(w.sunrise - 0.25, LEBANON_LAT, WINTER)).toBe('dawn_dusk');
    expect(lightAt(w.sunset + 0.75, LEBANON_LAT, WINTER)).toBe('dark');
    let nightS = 0, nightW = 0;
    for (let h = 0; h < 24; h += 0.25) {
      if (lightAt(h, LEBANON_LAT, SUMMER) === 'dark') nightS++;
      if (lightAt(h, LEBANON_LAT, WINTER) === 'dark') nightW++;
    }
    expect(nightW).toBeGreaterThan(nightS + 8);
  });
  it('handles polar extremes and day of year', () => {
    expect(sunTimes(80, 355).sunset - sunTimes(80, 355).sunrise).toBe(0);
    expect(sunTimes(80, 172).sunset - sunTimes(80, 172).sunrise).toBe(24);
    expect(dayOfYear(new Date(Date.UTC(2024, 0, 1)))).toBe(1);
    expect(dayOfYear(new Date(Date.UTC(2023, 11, 31)))).toBe(365);
  });
});

describe('deriveHourlyRisk', () => {
  it('gives a night multiplier above 1 for night heavy crashes and normalises the mean', () => {
    const recs: CrashRecord[] = [];
    for (let i = 0; i < 400; i++) recs.push(rec(i % 2 ? 1 : 2));
    for (let i = 0; i < 400; i++) recs.push(rec(8 + (i % 10)));
    const r = deriveHourlyRisk(recs);
    expect(r.nEdge).toBe(800);
    expect(r.edge[2]).toBeGreaterThan(1);
    expect(r.edge[2]).toBeGreaterThan(r.edge[12]);
    expect(volMean(r.edge)).toBeCloseTo(1, 10);
    expect(volMean(r.node)).toBeCloseTo(1, 10);
    for (const x of r.edge) { expect(x).toBeGreaterThan(0); expect(Number.isFinite(x)).toBe(true); }
  });
  it('keeps a tiny sample close to 1 and skips records without a time', () => {
    const r = deriveHourlyRisk([rec(2), rec(3), { ...rec(0), time: undefined }]);
    expect(r.nEdge).toBe(2);
    for (let h = 0; h < 24; h++) { expect(r.edge[h]).toBeGreaterThan(0.6); expect(r.edge[h]).toBeLessThan(1.8); }
    expect(volMean(r.edge)).toBeCloseTo(1, 10);
  });
  it('uses separate tables for junction and other crashes', () => {
    const recs: CrashRecord[] = [];
    for (let i = 0; i < 300; i++) recs.push(rec(17, { junction: true }), rec(3, { junction: false }));
    const r = deriveHourlyRisk(recs);
    expect(r.nNode).toBe(300);
    expect(r.node[17]).toBeGreaterThan(r.node[3]);
    expect(r.edge[3]).toBeGreaterThan(r.edge[17]);
  });
  it('falls back to a placeholder profile without records, higher at night', () => {
    const r = deriveHourlyRisk([]);
    expect(r.nEdge).toBe(0);
    expect(r.edge[2]).toBeGreaterThan(r.edge[12]);
    expect(volMean(r.edge)).toBeCloseTo(1, 10);
    expect(buildEnvironmentModel([]).measured).toBe(false);
  });
  it('works on the real Lebanon fixture', () => {
    const recs = featuresToCrashes((crashFixture as any).features);
    const r = deriveHourlyRisk(recs);
    expect(r.nEdge + r.nNode).toBeGreaterThan(100);
    expect(volMean(r.node)).toBeCloseTo(1, 10);
    expect(Math.max(...r.edge)).toBeLessThanOrEqual(3.5 / 0.2);
  });
});

describe('deriveWeatherRisk', () => {
  it('reads light and weather from the real fixture', () => {
    const recs = featuresToCrashes((crashFixture as any).features);
    expect(recs.some((r) => r.weather === 'rain')).toBe(true);
    expect(recs.some((r) => r.light === 'dark')).toBe(true);
    expect(recs.some((r) => r.weather === undefined)).toBe(true);
  });
  it('without weather data returns the placeholder prior, normalised', () => {
    const w = deriveWeatherRisk([]);
    expect(w.rain.risk.edge).toBeGreaterThan(w.clear.risk.edge);
    expect(w.snow.risk.node).toBeGreaterThan(w.rain.risk.node);
    let mean = 0;
    for (const k of WEATHERS) mean += w[k].exposure * w[k].risk.edge;
    expect(mean).toBeCloseTo(1, 10);
    expect(WEATHERS.reduce((s, k) => s + w[k].climate, 0)).toBeCloseTo(1, 10);
  });
  it('moves toward the measured share with enough data and records counts', () => {
    const recs: CrashRecord[] = [];
    for (let i = 0; i < 300; i++) recs.push(rec(12, { weather: 'rain' }));
    for (let i = 0; i < 300; i++) recs.push(rec(12, { weather: 'clear' }));
    const w = deriveWeatherRisk(recs);
    expect(w.rain.n.edge).toBe(300);
    expect(w.rain.measuredShare.edge).toBeCloseTo(0.5, 10);
    expect(w.rain.risk.edge).toBeGreaterThan(deriveWeatherRisk([]).rain.risk.edge);
    let mean = 0;
    for (const k of WEATHERS) mean += w[k].exposure * w[k].risk.edge;
    expect(mean).toBeCloseTo(1, 10);
  });
});

describe('describeEnvironment', () => {
  it('tags every figure measured or assumed', () => {
    for (const recs of [[], featuresToCrashes((crashFixture as any).features)]) {
      const d = describeEnvironment(buildEnvironmentModel(recs));
      const rows = d.flatMap((s) => s.rows);
      expect(rows.length).toBeGreaterThan(50);
      for (const r of rows) {
        expect(['measured', 'assumed']).toContain(r.tag);
        expect(Number.isFinite(r.value)).toBe(true);
        expect(r.label.length).toBeGreaterThan(0);
      }
      expect(rows.some((r) => r.tag === 'assumed')).toBe(true);
    }
    const withData = describeEnvironment(buildEnvironmentModel(featuresToCrashes((crashFixture as any).features))).flatMap((s) => s.rows);
    expect(withData.some((r) => r.tag === 'measured' && r.label.startsWith('Crashes with a known hour'))).toBe(true);
    const climate = withData.filter((r) => r.label.startsWith('Share of hours'));
    expect(climate.length).toBe(5);
    for (const r of climate) expect(r.tag).toBe('assumed');
    for (const r of describeEnvironment(buildEnvironmentModel([])).flatMap((s) => s.rows)) {
      if (!r.label.startsWith('Crashes')) expect(r.tag).toBe('assumed');
    }
  });
});

describe('Environment', () => {
  it('multiplies hour and weather and respects riskEffects', () => {
    const model = buildEnvironmentModel([]);
    const env = new Environment(model, { startHour: 2, weather: 'clear' });
    const night = crashMultipliers(env, 2 * 3600), day = crashMultipliers(env, 12 * 3600);
    expect(night.edge).toBeGreaterThan(day.edge);
    env.weather = 'rain';
    expect(crashMultipliers(env, 12 * 3600).node).toBeGreaterThan(day.node);
    expect(env.driving(12 * 3600).speed).toBeLessThan(1);
    expect(env.driving(12 * 3600).headway).toBeGreaterThan(1);
    env.riskEffects = false;
    expect(crashMultipliers(env, 2 * 3600)).toEqual({ edge: 1, node: 1 });
    expect(env.driving(2 * 3600)).toEqual({ speed: 1, headway: 1 });
  });
  it('scales demand by the assumed profile only when asked', () => {
    const env = new Environment(buildEnvironmentModel([]));
    expect(env.volumeScale(8 * 3600)).toBe(1);
    env.timeVolume = true;
    expect(env.volumeScale(8 * 3600)).toBeGreaterThan(1.3);
    expect(env.volumeScale(3 * 3600)).toBeLessThan(0.3);
  });
  it('auto weather is seeded, deterministic and mostly clear or cloudy', () => {
    const a = new WeatherSpells(3), b = new WeatherSpells(3);
    const seen = new Set<string>();
    let fair = 0;
    for (let h = 0; h < 24 * 200; h += 3) {
      const w = a.at(h * 3600);
      expect(b.at(h * 3600)).toBe(w);
      seen.add(w);
      if (w === 'clear' || w === 'cloudy') fair++;
    }
    expect(seen.has('rain')).toBe(true);
    expect(fair / (24 * 200 / 3)).toBeGreaterThan(0.7);
  });
  it('gives an ambient look and clock text', () => {
    expect(ambientLook('day', 'clear').color).toBe('rgba(0,0,0,0.00)');
    expect(ambientLook('dark', 'rain').label).toBe('Night, rain');
    expect(ambientLook('dark', 'clear').color).toMatch(/^rgba\(/);
    expect(formatClock(13.5)).toBe('13:30');
    expect(formatClock(24.25)).toBe('00:15');
  });
});

// ---------------------------------------------------------------------------------------------
// Simulation
// ---------------------------------------------------------------------------------------------

function uniformModel(net: Network, edgeP: number, nodeP: number, extra: Partial<CrashModel> = {}): CrashModel {
  const n = net.edges.length;
  return { edgeProb: new Float64Array(n).fill(edgeP), nodeProb: new Float64Array(n).fill(nodeP), maxActive: 1000, clearanceSeconds: { pdo: 60, possible: 60, minor: 60, serious: 60, fatal: 60 }, ...extra };
}
const smallNet = () => buildNetwork(small as unknown as OverpassResponse);

describe('simulation with an environment', () => {
  it('a neutral environment reproduces the run without one exactly', () => {
    const net = smallNet();
    const run = (env?: Environment) => {
      const sim = new Sim(net, { seed: 5, level: 1.5, crashes: uniformModel(net, 2e-4, 2e-4, { frequencyScale: 50 }), environment: env });
      sim.run(3000);
      return { stats: sim.stats(), crash: sim.crashStats(), spawned: sim.spawned };
    };
    const base = run();
    const neutral = run(new Environment(neutralEnvironmentModel(), { startHour: 2, weather: 'rain', timeVolume: false }));
    expect(neutral.crash.count).toBeGreaterThan(0);
    expect(neutral).toEqual(base);
    const off = run(new Environment(buildEnvironmentModel(featuresToCrashes((crashFixture as any).features)), { startHour: 2, weather: 'snow', riskEffects: false }));
    expect(off).toEqual(base);
  });

  it('runScenario is unchanged by a neutral environment', () => {
    const net = smallNet();
    const crashModel = uniformModel(net, 1e-4, 1e-4);
    const a = runScenario(net, { seconds: 200, crashModel, frequencyScale: 20 });
    const b = runScenario(net, { seconds: 200, crashModel, frequencyScale: 20, environment: new Environment(neutralEnvironmentModel()) });
    expect(b).toEqual(a);
  });

  it('simulates more crashes in rain and at night than in clear daytime (fixed seed, high frequency)', () => {
    const net = smallNet();
    const model = buildEnvironmentModel([]);
    const count = (hour: number, weather: 'clear' | 'rain' | 'snow') => {
      const env = new Environment(model, { startHour: hour, weather });
      const sim = new Sim(net, { seed: 9, level: 1.5, crashes: uniformModel(net, 1e-4, 1e-4, { frequencyScale: 100 }), environment: env });
      sim.run(3000);
      return sim.crashStats();
    };
    const clearDay = count(12, 'clear'), rain = count(12, 'rain'), night = count(2, 'clear'), snow = count(12, 'snow');
    expect(clearDay.count).toBeGreaterThan(0);
    expect(rain.count).toBeGreaterThan(clearDay.count);
    expect(night.count).toBeGreaterThan(clearDay.count);
    expect(snow.count).toBeGreaterThan(rain.count);
    expect(rain.expected).toBeGreaterThan(0);
  });

  it('includes the environment in expected but not frequencyScale', () => {
    const net = smallNet();
    const model = buildEnvironmentModel([]);
    const exp = (hour: number, scale: number) => {
      const sim = new Sim(net, { seed: 2, crashes: uniformModel(net, 1e-6, 1e-6, { frequencyScale: scale }), environment: new Environment(model, { startHour: hour }) });
      sim.run(500);
      return sim.crashStats().expected;
    };
    // scale 0 and 1 differ only by crash draws, which are too rare at this probability to alter traffic
    expect(exp(12, 0)).toBeCloseTo(exp(12, 1), 12);
    expect(exp(2, 1)).toBeGreaterThan(exp(12, 1));
  });

  it('weather slows free flow traffic and clock advances with sim time', () => {
    const net = smallNet();
    const model = buildEnvironmentModel([]);
    const speed = (weather: 'clear' | 'snow') => {
      const sim = new Sim(net, { seed: 4, environment: new Environment(model, { startHour: 12, weather }) });
      sim.run(1500);
      return sim.stats().avgSpeedKmh;
    };
    expect(speed('snow')).toBeLessThan(speed('clear'));
    const sim = new Sim(net, { environment: new Environment(model, { startHour: 23.5 }) });
    sim.run(5 * 60 * 5);
    expect(sim.clock / 3600).toBeCloseTo(23.5 + sim.t / 3600, 9);
    expect(sim.t).toBeGreaterThan(299);
    sim.setClockStart(6); sim.setWeather('fog');
    expect(sim.clock).toBeCloseTo(6 * 3600 + sim.t, 6);
    expect(sim.environment!.weather).toBe('fog');
  });

  it('time of day volume changes how many vehicles spawn', () => {
    const net = smallNet();
    const model = buildEnvironmentModel([]);
    const spawned = (hour: number) => {
      const sim = new Sim(net, { seed: 4, environment: new Environment(model, { startHour: hour, timeVolume: true }) });
      sim.run(1500);
      return sim.spawned;
    };
    expect(spawned(17)).toBeGreaterThan(spawned(3));
  });
});

// ---------------------------------------------------------------------------------------------
// Problem intersections
// ---------------------------------------------------------------------------------------------

const M_LNG = 1 / 111320;
const M_LAT = 1 / 110540;
function lineNet(): Network {
  const nodes = new Map<number, NetNode>();
  const xs = [0, 200, 400, 600];
  const ctl: Array<NetNode['control']> = ['none', 'stop', 'stop', 'none'];
  xs.forEach((x, i) => nodes.set(i + 1, { id: i + 1, lng: x * M_LNG, lat: 0, control: ctl[i], roundabout: false }));
  const edges: NetEdge[] = [];
  for (let i = 1; i < 4; i++) {
    for (const [a, b] of [[i, i + 1], [i + 1, i]]) {
      const A = nodes.get(a)!, B = nodes.get(b)!;
      edges.push({ id: `${i}:${a}>${b}`, from: a, to: b, wayId: i, highway: 'primary', length: 200, lanes: 1, speedLimit: 50, geometry: [[A.lng, A.lat], [B.lng, B.lat]] });
    }
  }
  return { nodes, edges };
}
const at = (x: number, extra: Partial<CrashRecord>): CrashRecord => ({ lng: x * M_LNG, lat: 3 * M_LAT, severity: 'pdo', vehicles: 2, junction: true, ...extra });

describe('rankProblemNodes', () => {
  const net = lineNet();
  const crashes: CrashRecord[] = [];
  for (let i = 0; i < 9; i++) crashes.push(at(200, { light: i < 6 ? 'dark' : 'day', weather: i < 3 ? 'rain' : 'clear', manner: i < 6 ? 'ANGLE' : 'REAR-END', time: 23 * 60 + i }));
  crashes.push(at(400, { light: 'day', weather: 'clear', manner: 'REAR-END', time: 12 * 60 }));
  for (let i = 0; i < 4; i++) crashes.push(at(400, { light: 'day', weather: 'clear', junction: false, time: 12 * 60 + i }));
  const match = matchCrashes(net, crashes);
  const aadt: Record<string, number> = {};
  for (const e of net.edges) aadt[e.id] = 6000;
  const rates = computeRates(net, match, aadt, 4);
  const model = buildEnvironmentModel(crashes, { lat: 0, doy: 80 });
  const env = new Environment(model, { startHour: 12, weather: 'clear' });

  it('flags the node well above the pooled prior and ranks it first', () => {
    const list = rankProblemNodes(net, rates, match, aadt, env, 12 * 3600, { years: 4 });
    expect(list.length).toBe(4);
    expect(list[0].nodeId).toBe(2);
    expect(list[0].problematic).toBe(true);
    expect(list[0].crashes).toBeGreaterThanOrEqual(PROBLEM_MIN_CRASHES);
    expect(list[0].ratioToPrior).toBeGreaterThanOrEqual(1.5);
    expect(list[0].excessPerYear).toBeGreaterThan(0);
    expect(list[0].reasons.join(' ')).toContain('unsignalised');
    expect(list[0].reasons.join(' ')).toContain('angle crashes 67%');
    expect(list[0].reasons.join(' ')).toContain('night crashes 67%');
    expect(list.find((p) => p.nodeId === 3)!.problematic).toBe(false);
    expect(list.filter((p) => p.problematic).length).toBe(1);
    for (let i = 1; i < list.length; i++) if (list[i].problematic === list[i - 1].problematic) expect(list[i].currentPerYear).toBeLessThanOrEqual(list[i - 1].currentPerYear);
  });
  it('requires a minimum crash count', () => {
    const list = rankProblemNodes(net, rates, match, aadt, env, 12 * 3600, { years: 4, minCrashes: 10 });
    expect(list.some((p) => p.problematic)).toBe(false);
  });
  it('changes with time and weather, and honours limit and sortBy', () => {
    const day = rankProblemNodes(net, rates, match, aadt, env, 12 * 3600, { years: 4 });
    const night = rankProblemNodes(net, rates, match, aadt, env, 23.5 * 3600, { years: 4 });
    const d2 = day.find((p) => p.nodeId === 2)!, n2 = night.find((p) => p.nodeId === 2)!;
    expect(n2.currentPerYear).not.toBeCloseTo(d2.currentPerYear, 6);
    expect(n2.multiplier / (night.find((p) => p.nodeId === 3)!.multiplier)).toBeGreaterThan(d2.multiplier / day.find((p) => p.nodeId === 3)!.multiplier);
    const rainy = new Environment(model, { startHour: 12, weather: 'rain' });
    const wet = rankProblemNodes(net, rates, match, aadt, rainy, 12 * 3600, { years: 4 });
    expect(wet.find((p) => p.nodeId === 2)!.multiplier).not.toBeCloseTo(d2.multiplier, 6);
    expect(rankProblemNodes(net, rates, match, aadt, env, 0, { years: 4, limit: 2 }).length).toBe(2);
    const ex = rankProblemNodes(net, rates, match, aadt, undefined, 0, { years: 4, sortBy: 'excess' });
    expect(ex[0].nodeId).toBe(2);
    expect(ex.every((p) => p.multiplier === 1)).toBe(true);
  });
  it('works with no crash data and on the real fixture', () => {
    const none = rankProblemNodes(net, computeRates(net, emptyMatch(), aadt, 4), emptyMatch(), aadt, env, 0, { years: 4 });
    expect(none.every((p) => !p.problematic)).toBe(true);
    const buildG = buildGraph(net); expect(buildG.edges.length).toBe(net.edges.length);
    const m = buildCrashModel(buildG, net, rates);
    expect(m.nodeProb.length).toBe(net.edges.length);
  });
});

describe('hourOfClock', () => {
  it('wraps the clock reading into 0 to 24 hours', () => {
    expect(hourOfClock(12 * 3600)).toBe(12);
    expect(hourOfClock(25.5 * 3600)).toBeCloseTo(1.5, 9);
    expect(hourOfClock(-3600)).toBe(23);
  });
  it('carries a live clock into a rebuilt Environment without moving the scenario start', () => {
    const scenarioStart = 12;
    const live = new Environment(neutralEnvironmentModel(), { startHour: scenarioStart });
    const carried = hourOfClock(live.clockAt(600));
    const rebuilt = new Environment(neutralEnvironmentModel(), { startHour: carried });
    expect(rebuilt.clockAt(0)).toBeCloseTo(live.clockAt(600), 6);
    expect(live.startHour).toBe(scenarioStart);
  });
});
