import { describe, it, expect } from 'vitest';
import { buildNetwork } from '../src/data/network';
import type { OverpassResponse } from '../src/data/overpass';
import { Editor, checkNetwork, nearestEdge, type EditOp } from '../src/edit/editor';
import { buildGraph } from '../src/sim/graph';
import { shortestPath } from '../src/sim/routing';
import { areaKey, compareRuns, loadScenario, parseScenario, runScenario, saveScenario, serializeScenario } from '../src/edit/scenario';

/** Two parallel east-west streets (nodes 1-2-3 and 4-5-6), about 111 m apart vertically, no link between them. */
function twoStreets(): OverpassResponse {
  const els: any[] = [];
  const ids = [[1, 2, 3], [4, 5, 6]];
  ids.forEach((row, r) => row.forEach((id, c) => els.push({ type: 'node', id, lat: 40 + r * 0.001, lon: -75 + c * 0.002 })));
  els.push({ type: 'way', id: 100, nodes: [1, 2, 3], tags: { highway: 'residential' } });
  els.push({ type: 'way', id: 101, nodes: [4, 5, 6], tags: { highway: 'residential' } });
  return { elements: els } as OverpassResponse;
}

const mk = () => new Editor(buildNetwork(twoStreets()));

describe('Editor', () => {
  it('splits an edge when a new road starts mid-segment and keeps the graph consistent', () => {
    const ed = mk();
    const before = ed.net.edges.length;
    // start in the middle of the segment 1-2 (lon -74.999), end at node 5
    ed.apply({ type: 'addRoad', points: [[-74.999, 40.0001], [-74.998, 40.001]], lanes: 1, speed: 30, oneway: false, highway: 'residential' });
    expect(checkNetwork(ed.net)).toEqual([]);
    // 1-2 and 2-1 split into 4 edges (+2), plus the new two-way link (+2)
    expect(ed.net.edges.length).toBe(before + 4);
    expect(ed.net.edges.some((e) => e.from === 1 && e.to < 0)).toBe(true);
    expect(nearestEdge(ed.net, [-74.999, 40.0], 5)).not.toBeNull();
  });

  it('routes over a newly built road', () => {
    const ed = mk();
    const before = shortestPath(buildGraph(ed.net), 1, 4);
    expect(before).toBeNull();
    ed.apply({ type: 'addRoad', points: [[-75, 40], [-75, 40.001]], lanes: 2, speed: 50, oneway: false, highway: 'tertiary' });
    expect(checkNetwork(ed.net)).toEqual([]);
    const path = shortestPath(buildGraph(ed.net), 1, 4);
    expect(path).not.toBeNull();
    expect(path!.length).toBe(1);
  });

  it('one-way roads only create the forward edge', () => {
    const ed = mk();
    ed.apply({ type: 'addRoad', points: [[-75, 40], [-75, 40.001]], lanes: 1, speed: 30, oneway: true, highway: 'residential' });
    const g = buildGraph(ed.net);
    expect(shortestPath(g, 1, 4)).not.toBeNull();
    expect(shortestPath(g, 4, 1)).toBeNull();
  });

  it('undo and redo restore state', () => {
    const ed = mk();
    const edges0 = ed.net.edges.length;
    ed.apply({ type: 'addRoad', points: [[-75, 40], [-75, 40.001]], lanes: 1, speed: 30, oneway: false, highway: 'residential' });
    ed.apply({ type: 'setControl', nodeId: 2, control: 'signal' });
    expect(ed.net.nodes.get(2)!.control).toBe('signal');
    expect(ed.undo()).toBe(true);
    expect(ed.net.nodes.get(2)!.control).toBe('none');
    expect(ed.undo()).toBe(true);
    expect(ed.net.edges.length).toBe(edges0);
    expect(ed.undo()).toBe(false);
    expect(ed.redo()).toBe(true);
    expect(ed.redo()).toBe(true);
    expect(ed.net.nodes.get(2)!.control).toBe('signal');
    expect(ed.net.edges.length).toBe(edges0 + 2);
    ed.undo();
    ed.apply({ type: 'setControl', nodeId: 2, control: 'stop' });
    expect(ed.canRedo).toBe(false);
  });

  it('edits lanes and speed for a whole way, and deletes it', () => {
    const ed = mk();
    ed.apply({ type: 'setRoad', wayId: 100, lanes: 3, speed: 70 });
    const w = ed.net.edges.filter((e) => e.wayId === 100);
    expect(w.length).toBe(4);
    expect(w.every((e) => e.lanes === 3 && e.speedLimit === 70)).toBe(true);
    expect(ed.net.edges.filter((e) => e.wayId === 101).every((e) => e.lanes === 1)).toBe(true);
    ed.apply({ type: 'deleteRoad', wayId: 100 });
    expect(ed.net.edges.some((e) => e.wayId === 100)).toBe(false);
    expect(ed.net.nodes.has(1)).toBe(false);
    expect(checkNetwork(ed.net)).toEqual([]);
  });

  it('sets roundabout and signal timing', () => {
    const ed = mk();
    ed.apply({ type: 'setControl', nodeId: 5, control: 'roundabout' });
    expect(ed.net.nodes.get(5)).toMatchObject({ roundabout: true, control: 'yield' });
    ed.apply({ type: 'setControl', nodeId: 5, control: 'stop' });
    expect(ed.net.nodes.get(5)).toMatchObject({ roundabout: false, control: 'stop' });
    ed.apply({ type: 'setTiming', timing: { green: 35, yellow: 4, allRed: 1 } });
    expect(ed.timing.green).toBe(35);
    ed.undo();
    expect(ed.timing.green).toBe(20);
  });

  it('replaying a saved log on the same base reproduces the network', () => {
    const a = mk();
    a.apply({ type: 'addRoad', points: [[-74.999, 40.0001], [-74.998, 40.001]], lanes: 1, speed: 30, oneway: false, highway: 'residential' });
    a.apply({ type: 'setRoad', wayId: 100, lanes: 2 });
    const b = mk();
    b.load(parseScenario(serializeScenario({ version: 1, area: 'x', ops: a.log, baseline: null }))!.ops);
    expect(b.net.edges.map((e) => e.id).sort()).toEqual(a.net.edges.map((e) => e.id).sort());
    expect(checkNetwork(b.net)).toEqual([]);
  });
});

describe('scenario', () => {
  it('persists and validates scenarios', () => {
    const mem = new Map<string, string>();
    const store = { setItem: (k: string, v: string) => void mem.set(k, v), getItem: (k: string) => mem.get(k) ?? null };
    const area = areaKey({ south: 40, west: -75, north: 40.01, east: -74.99 });
    saveScenario(store, { version: 1, area, ops: [{ type: 'deleteRoad', wayId: 1 }], baseline: null });
    expect(loadScenario(store, area)!.ops).toHaveLength(1);
    expect(loadScenario(store, 'other')).toBeNull();
    expect(parseScenario('not json')).toBeNull();
    expect(parseScenario('{"version":1,"area":"a","ops":[{"type":"bogus"}]}')).toBeNull();
  });

  it('compares runs and runs headless deterministically', () => {
    const ed = mk();
    const a = runScenario(ed.net, { seconds: 60 });
    const b = runScenario(ed.net, { seconds: 60 });
    expect(a).toEqual(b);
    const d = compareRuns({ avgSpeedKmh: 20, totalDelay: 100, completed: 5 }, { avgSpeedKmh: 25, totalDelay: 60, completed: 7 });
    expect(d).toEqual({ avgSpeedKmh: 5, totalDelay: -40, completed: 2 });
  });
});

describe('scenario validation', () => {
  const wrap = (ops: unknown[]) => JSON.stringify({ version: 1, area: 'a', ops, baseline: null });
  it('rejects malformed op payloads', () => {
    expect(parseScenario(wrap([{ type: 'addRoad', points: 'x', lanes: 1, speed: 30, oneway: false, highway: 'residential' }]))).toBeNull();
    expect(parseScenario(wrap([{ type: 'addRoad', points: [[0, 0], [0, 1]], lanes: 'x', speed: 30, oneway: false, highway: 'residential' }]))).toBeNull();
    expect(parseScenario(wrap([{ type: 'deleteRoad' }]))).toBeNull();
    expect(parseScenario(wrap([{ type: 'setControl', nodeId: 1, control: 'bogus' }]))).toBeNull();
    expect(parseScenario(wrap([{ type: 'setTiming', timing: { green: 0, yellow: 3, allRed: 1 } }]))).toBeNull();
  });
  it('accepts well-formed ops', () => {
    const ok = [{ type: 'addRoad', points: [[-75, 40], [-75, 40.001]], lanes: 2, speed: 30, oneway: false, highway: 'residential' }, { type: 'setRoad', wayId: 100, lanes: 2 }];
    expect(parseScenario(wrap(ok))?.ops.length).toBe(2);
  });
  it('Editor.load leaves state unchanged when replay throws', () => {
    const ed = mk();
    ed.apply({ type: 'deleteRoad', wayId: 100 });
    const bad: any = { type: 'addRoad', points: null, lanes: 1, speed: 30, oneway: false, highway: 'residential' };
    expect(() => ed.load([bad])).toThrow();
    expect(ed.log.length).toBe(1);
    expect(ed.log[0].type).toBe('deleteRoad');
  });
});

describe('netAt and netBeforeLast', () => {
  const road = (p: [number, number][]): EditOp => ({ type: 'addRoad', points: p, lanes: 1, speed: 40, oneway: false, highway: 'residential' });
  it('rebuilds the network before the last edit and matches the live state afterwards', () => {
    const ed = mk();
    expect(ed.netBeforeLast()).toBeNull();
    ed.apply({ type: 'setRoad', wayId: 100, lanes: 3 });
    const afterFirst = JSON.stringify([...ed.net.edges]);
    ed.apply(road([[-75, 40], [-74.998, 40.001]]));
    const prev = ed.netBeforeLast()!;
    expect(JSON.stringify(prev.edges)).toBe(afterFirst);
    expect(ed.net.edges.length).toBeGreaterThan(prev.edges.length);
    expect(JSON.stringify(ed.netAt(2).edges)).toBe(JSON.stringify(ed.net.edges));
    expect(ed.netAt(0).edges.length).toBe(ed.baseNet.edges.length);
    expect(ed.netAt(-3).edges.length).toBe(ed.baseNet.edges.length);
  });
});
