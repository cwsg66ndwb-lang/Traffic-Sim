import { describe, it, expect } from 'vitest';
import { buildNetwork } from '../src/data/network';
import type { OverpassResponse } from '../src/data/overpass';
import { Editor, checkNetwork, snapPoint } from '../src/edit/editor';
import { buildGraph } from '../src/sim/graph';
import { shortestPath } from '../src/sim/routing';
import { addedText, connectWarning, finishLabel, roadGuideText } from '../src/ui/roadguide';

/** Same layout as tests/editor.test.ts: streets 1-2-3 (lat 40) and 4-5-6 (lat 40.001), no link. */
function twoStreets(): OverpassResponse {
  const els: any[] = [];
  [[1, 2, 3], [4, 5, 6]].forEach((row, r) => row.forEach((id, c) => els.push({ type: 'node', id, lat: 40 + r * 0.001, lon: -75 + c * 0.002 })));
  els.push({ type: 'way', id: 100, nodes: [1, 2, 3], tags: { highway: 'residential' } });
  els.push({ type: 'way', id: 101, nodes: [4, 5, 6], tags: { highway: 'residential' } });
  return { elements: els } as OverpassResponse;
}
const mk = () => new Editor(buildNetwork(twoStreets()));

describe('snapPoint', () => {
  it('snaps to a nearby node', () => {
    const ed = mk();
    const s = snapPoint(ed.net, [-74.99998, 40.00002], 10, 10);
    expect(s.kind).toBe('node');
    expect(s.point).toEqual([-75, 40]);
    expect(s.nodeId).toBe(1);
  });

  it('snaps to the projected point on an edge', () => {
    const ed = mk();
    // about 5 m north of the midpoint of segment 1-2
    const s = snapPoint(ed.net, [-74.999, 40.000045], 10, 10);
    expect(s.kind).toBe('edge');
    expect(s.point[0]).toBeCloseTo(-74.999, 6);
    expect(s.point[1]).toBeCloseTo(40, 6);
    expect(s.edgeIndex).toBeGreaterThanOrEqual(0);
  });

  it('is free away from roads and returns the input point', () => {
    const ed = mk();
    const p: [number, number] = [-74.999, 40.0005];
    expect(snapPoint(ed.net, p, 10, 10)).toEqual({ point: p, kind: 'free' });
  });

  it('prefers the node over an edge when both are in range', () => {
    const ed = mk();
    expect(snapPoint(ed.net, [-74.99999, 40.00001], 20, 20).kind).toBe('node');
  });

  it('builds a connected road from snapped taps', () => {
    const ed = mk();
    expect(shortestPath(buildGraph(ed.net), 1, 4)).toBeNull();
    const a = snapPoint(ed.net, [-74.999, 40.00003], 10, 10); // on street 1-2
    const b = snapPoint(ed.net, [-75.00001, 40.00098], 10, 10); // node 4
    expect([a.kind, b.kind]).toEqual(['edge', 'node']);
    ed.apply({ type: 'addRoad', points: [a.point, b.point], lanes: 1, speed: 40, oneway: false, highway: 'residential' });
    expect(checkNetwork(ed.net)).toEqual([]);
    expect(shortestPath(buildGraph(ed.net), 1, 4)).not.toBeNull();
    expect(shortestPath(buildGraph(ed.net), 3, 6)).not.toBeNull();
  });
});

describe('road guide text', () => {
  it('changes with the number of points', () => {
    expect(roadGuideText(0)).toMatch(/^Step 1/);
    expect(roadGuideText(1)).toMatch(/^Step 2/);
    expect(roadGuideText(2)).toMatch(/Finish road/);
    expect(roadGuideText(5)).toBe(roadGuideText(2));
  });
  it('summarizes connections on the finish button', () => {
    expect(finishLabel(1, 'node', undefined)).toBe('Finish road');
    expect(finishLabel(2, 'node', 'free')).toBe('Finish road (start connected, end free)');
    expect(finishLabel(3, 'free', 'edge')).toBe('Finish road (start free, end connected)');
  });
  it('warns only when an end is free', () => {
    expect(connectWarning(0, undefined, undefined)).toBe('');
    expect(connectWarning(1, 'free', undefined)).toMatch(/Not connected/);
    expect(connectWarning(1, 'node', undefined)).toBe('');
    expect(connectWarning(2, 'node', 'free')).toMatch(/Not connected/);
    expect(connectWarning(2, 'edge', 'node')).toBe('');
  });
  it('reports the result of finishing', () => {
    expect(addedText('node', 'edge')).toBe('Road added and connected at 2 ends');
    expect(addedText('free', 'edge')).toBe('Road added and connected at 1 end');
    expect(addedText('free', 'free')).toMatch(/not connected/);
  });
});
