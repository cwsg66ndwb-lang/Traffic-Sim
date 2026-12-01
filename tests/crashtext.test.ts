import { describe, it, expect } from 'vitest';
import { buildNetwork } from '../src/data/network';
import type { OverpassResponse } from '../src/data/overpass';
import { Editor } from '../src/edit/editor';
import { parseScenario, formatDelta, compareRuns } from '../src/edit/scenario';
import {
  CRASH_SCALES, crashCompareNote, crashLoadSummary, crashPopupHtml, crashStatsText, crashesToGeoJSON, describeEditEffects, escapeHtml, incidentsToGeoJSON,
} from '../src/ui/crashtext';
import type { CrashStats } from '../src/sim/incidents';

const stats = (over: Partial<CrashStats> = {}): CrashStats => ({
  count: 3, expected: 1, activeIncidents: 1, bySeverity: { pdo: 3, possible: 0, minor: 0, serious: 0, fatal: 0 },
  blockedDelaySeconds: 90, blockedDelayMinutes: 1.5, log: [], ...over,
});

describe('crash text helpers', () => {
  it('escapes html in popups', () => {
    expect(escapeHtml('<img onerror="x">&')).toBe('&lt;img onerror=&quot;x&quot;&gt;&amp;');
    const h = crashPopupHtml({ severity: 'fatal', date: Date.UTC(2022, 2, 5), time: 843, manner: '<script>' });
    expect(h).toContain('Fatal');
    expect(h).toContain('2022-03-05 14:03');
    expect(h).toContain('&lt;script&gt;');
    expect(h).not.toContain('<script>');
  });
  it('omits missing date and manner', () => {
    expect(crashPopupHtml({ severity: 'pdo', date: null, time: null, manner: null })).toBe('<b>Property damage</b>');
  });
  it('builds geojson for history and active incidents only', () => {
    const g = crashesToGeoJSON([{ lng: -86, lat: 36, severity: 'minor', vehicles: 2, junction: false }]);
    expect(g.features[0].geometry.coordinates).toEqual([-86, 36]);
    const live = incidentsToGeoJSON([
      { id: 1, t: 0, edge: 0, edgeId: 'a', lngLat: [1, 2], severity: 'pdo', vehicles: 1, clearAt: 10, cleared: false },
      { id: 2, t: 0, edge: 0, edgeId: 'a', lngLat: [3, 4], severity: 'pdo', vehicles: 1, clearAt: 10, cleared: true },
    ]);
    expect(live.features.length).toBe(1);
  });
  it('labels frequency scaling and the model figure', () => {
    expect(crashStatsText(stats(), 12.34, 1)).toEqual(['Crashes/yr (model) 12', 'Sim crashes 3 (x1)', 'Crash-area delay (approx., includes red lights) 1.5 min']);
    expect(crashStatsText(stats(), null, 100)[0]).toBe('Sim crashes 3, frequency x100, not a forecast');
    expect(CRASH_SCALES).toEqual([1, 10, 100, 1000]);
  });
  it('summarises a load and the compare note', () => {
    const t = crashLoadSummary({ total: 100, matched: 80, perYear: 25.04, years: 4, period: 'Jan 2021 to Jan 2025', hasCounts: true });
    expect(t).toBe('Loaded 100 crashes (Jan 2021 to Jan 2025), 80 matched to roads. Model estimate 25.0 crashes/yr in this area (vs 20.0/yr reported).');
    expect(crashLoadSummary({ total: 100, matched: 80, perYear: 25, years: 4, period: 'p' })).toContain('estimated from road class');
    expect(crashCompareNote(10)).toContain('approximate');
    expect(crashCompareNote(10)).toContain('x10');
  });
});

describe('describeEditEffects', () => {
  const resp: OverpassResponse = { elements: [
    { type: 'node', id: 1, lat: 40, lon: -75 }, { type: 'node', id: 2, lat: 40.001, lon: -75, tags: { highway: 'traffic_signals' } }, { type: 'node', id: 3, lat: 40.002, lon: -75 },
    { type: 'way', id: 10, nodes: [1, 2, 3], tags: { highway: 'secondary', maxspeed: '50 km/h' } },
  ] } as any;
  it('reports roundabout and speed CMFs as approximate, and nothing when unchanged', () => {
    const ed = new Editor(buildNetwork(resp));
    expect(describeEditEffects(ed.baseNet, ed.net)).toBe('');
    ed.apply({ type: 'setControl', nodeId: 2, control: 'roundabout' });
    ed.apply({ type: 'setRoad', wayId: 10, speed: 25 });
    const t = describeEditEffects(ed.baseNet, ed.net);
    expect(t).toContain('approximate');
    expect(t).toContain('0.52');
    expect(t).toContain('0.25');
  });
});

describe('scenario compatibility', () => {
  it('parses old scenarios and baselines without crash fields', () => {
    const old = JSON.stringify({ version: 1, area: 'a', ops: [], baseline: { avgSpeedKmh: 30, totalDelay: 10, completed: 5 } });
    const sc = parseScenario(old)!;
    expect(sc.baseline!.expectedCrashes).toBeUndefined();
    const d = compareRuns(sc.baseline!, { avgSpeedKmh: 31, totalDelay: 9, completed: 5 });
    expect(formatDelta(d)).not.toContain('crash');
  });
  it('round trips a baseline with crash fields', () => {
    const b = { avgSpeedKmh: 30, totalDelay: 10, completed: 5, crashes: 1, expectedCrashes: 0.5, crashDelayMin: 2, crashesPerYear: 12 };
    expect(parseScenario(JSON.stringify({ version: 1, area: 'a', ops: [], baseline: b }))!.baseline).toEqual(b);
  });
});
