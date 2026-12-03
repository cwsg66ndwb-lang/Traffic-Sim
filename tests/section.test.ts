import { describe, it, expect } from 'vitest';
import { buildNetwork } from '../src/data/network';
import type { OverpassResponse } from '../src/data/overpass';
import { Editor, checkNetwork, findStubs, previewSectionDelete, roadSection } from '../src/edit/editor';
import { parseScenario, serializeScenario } from '../src/edit/scenario';

/**
 * Main street along lat 40: nodes 1..7 at 0.001 deg spacing (about 85 m), way 100 for 1-4 and way 101 for 4-7.
 * Side streets: node 2 to 12 (way 200, north) and node 6 to 16 (way 201, north), so 2 and 6 are intersections.
 * Node 4 has two ways meeting (OSM split) but is not an intersection.
 */
function grid(extra: any[] = [], tags: Record<number, any> = {}): OverpassResponse {
  const els: any[] = [];
  for (let i = 1; i <= 7; i++) els.push({ type: 'node', id: i, lat: 40, lon: -75 + i * 0.001, tags: tags[i] });
  els.push({ type: 'node', id: 12, lat: 40.001, lon: -75 + 0.002 }, { type: 'node', id: 16, lat: 40.001, lon: -75 + 0.006 });
  els.push({ type: 'way', id: 100, nodes: [1, 2, 3, 4], tags: { highway: 'residential' } });
  els.push({ type: 'way', id: 101, nodes: [4, 5, 6, 7], tags: { highway: 'residential' } });
  els.push({ type: 'way', id: 200, nodes: [2, 12], tags: { highway: 'residential' } });
  els.push({ type: 'way', id: 201, nodes: [6, 16], tags: { highway: 'residential' } });
  return { elements: [...els, ...extra] } as OverpassResponse;
}
const mk = (extra: any[] = [], tags = {}) => new Editor(buildNetwork(grid(extra, tags)));
const idx = (ed: Editor, from: number, to: number) => ed.net.edges.findIndex((e) => e.from === from && e.to === to);
const key = (ed: Editor) => ed.net.edges.map((e) => e.id).sort().join(',');

describe('roadSection', () => {
  it('stops at intersections and spans the OSM way split at node 4', () => {
    const ed = mk();
    const s = roadSection(ed.net, idx(ed, 4, 5))!;
    expect(s.nodeIds).toEqual([2, 3, 4, 5, 6]);
    expect(s.endNodes).toEqual([2, 6]);
    expect(s.wayIds.sort()).toEqual([100, 101]);
    expect(s.edgeIds.length).toBe(8);
    expect(s.lengthM).toBeGreaterThan(300);
    expect(s.lengthM).toBeLessThan(360);
  });

  it('stops at a controlled node', () => {
    const ed = mk([], { 4: { highway: 'traffic_signals' } });
    const s = roadSection(ed.net, idx(ed, 2, 3))!;
    expect(s.nodeIds).toEqual([2, 3, 4]);
  });
});

describe('deleteSection', () => {
  it('removes only the section and leaves the rest of the way', () => {
    const ed = mk();
    const s = roadSection(ed.net, idx(ed, 3, 4))!;
    ed.apply({ type: 'deleteSection', edgeIds: s.edgeIds });
    expect(ed.net.edges.some((e) => e.wayId === 100 && e.from === 1)).toBe(true);
    expect(ed.net.edges.some((e) => e.wayId === 100 && e.from === 3)).toBe(false);
    expect(ed.net.edges.some((e) => e.wayId === 101 && e.from === 6)).toBe(true);
    expect(ed.net.nodes.has(4)).toBe(false);
    expect(checkNetwork(ed.net)).toEqual([]);
  });

  it('undo and redo round trip the edge set', () => {
    const ed = mk();
    const before = key(ed), nodes = ed.net.nodes.size;
    ed.apply({ type: 'deleteSection', edgeIds: roadSection(ed.net, idx(ed, 3, 4))!.edgeIds });
    const after = key(ed);
    expect(after).not.toBe(before);
    ed.undo();
    expect(key(ed)).toBe(before);
    expect(ed.net.nodes.size).toBe(nodes);
    ed.redo();
    expect(key(ed)).toBe(after);
  });

  it('removes a short orphan stub but keeps a long dead end', () => {
    // node 3 gets a controlled stop sign, so it is a section end with degree 2. Deleting 3-4... leaves 2-3 as a stub.
    const ed = mk([], { 3: { highway: 'stop' } });
    const secIdx = idx(ed, 3, 4);
    const pv = previewSectionDelete(ed.net, secIdx)!;
    expect(pv.section.nodeIds).toEqual([3, 4, 5, 6]);
    expect(pv.stubCount).toBe(1);
    expect(pv.stubLengthM).toBeLessThan(150);
    ed.apply({ type: 'deleteSection', edgeIds: pv.section.edgeIds, pruneStubs: true });
    expect(ed.net.edges.some((e) => e.from === 3 || e.to === 3)).toBe(false);
    expect(ed.net.edges.some((e) => e.from === 2 && e.to === 1)).toBe(true);
    expect(checkNetwork(ed.net)).toEqual([]);

    // without pruneStubs the stub stays
    const ed2 = mk([], { 3: { highway: 'stop' } });
    ed2.apply({ type: 'deleteSection', edgeIds: pv.section.edgeIds });
    expect(ed2.net.edges.some((e) => e.from === 2 && e.to === 3)).toBe(true);
  });

  it('keeps a stub longer than the limit and reports it', () => {
    // Long dead end: way 300 runs 200 m east of node 7 chain, controlled node at 7 splits it.
    const els = [
      { type: 'node', id: 20, lat: 40, lon: -75 + 0.0095 },
      { type: 'node', id: 21, lat: 40, lon: -75 + 0.0115 },
      { type: 'way', id: 300, nodes: [7, 20, 21], tags: { highway: 'residential' } },
    ];
    const ed = mk(els, { 7: { highway: 'stop' } });
    // section 6-7 ends at controlled node 7, whose remaining chain 7-20-21 is about 170 m
    const pv = previewSectionDelete(ed.net, idx(ed, 6, 7))!;
    expect(pv.section.nodeIds).toEqual([6, 7]);
    expect(pv.stubCount).toBe(0);
    expect(pv.keptDeadEnds.length).toBe(1);
    expect(pv.keptDeadEnds[0].lengthM).toBeGreaterThan(150);
    const before = ed.net.edges.length;
    ed.apply({ type: 'deleteSection', edgeIds: pv.section.edgeIds, pruneStubs: true });
    expect(ed.net.edges.length).toBe(before - 2);
  });

  it('keeps a pre-existing cul-de-sac untouched', () => {
    const ed = mk();
    // cul-de-sac 2-12 is not an end of the deleted section's far node alone; delete 4-5 section and check way 200 stays.
    ed.apply({ type: 'deleteSection', edgeIds: roadSection(ed.net, idx(ed, 4, 5))!.edgeIds, pruneStubs: true });
    expect(ed.net.edges.some((e) => e.wayId === 200)).toBe(true);
    expect(ed.net.edges.some((e) => e.wayId === 201)).toBe(true);
  });

  it('reports a network split', () => {
    const ed = mk();
    expect(previewSectionDelete(ed.net, idx(ed, 4, 5))!.splitsNetwork).toBe(true);
    // add a parallel bypass and the same delete no longer splits
    ed.apply({ type: 'addRoad', points: [[-75 + 0.002, 40.001], [-75 + 0.004, 40.002], [-75 + 0.006, 40.001]], lanes: 1, speed: 30, oneway: false, highway: 'residential' });
    expect(previewSectionDelete(ed.net, idx(ed, 4, 5))!.splitsNetwork).toBe(false);
  });

  it('removes an old stretch after a realigning road is added without leaving orphans', () => {
    const ed = mk();
    ed.apply({ type: 'addRoad', points: [[-75 + 0.002, 40.001], [-75 + 0.004, 40.002], [-75 + 0.006, 40.001]], lanes: 2, speed: 30, oneway: false, highway: 'residential' });
    ed.apply({ type: 'deleteSection', edgeIds: roadSection(ed.net, idx(ed, 4, 5))!.edgeIds, pruneStubs: true });
    expect(checkNetwork(ed.net)).toEqual([]);
    const added = roadSection(ed.net, ed.net.edges.findIndex((e) => e.wayId < 0))!;
    ed.apply({ type: 'deleteSection', edgeIds: added.edgeIds, pruneStubs: true });
    expect(checkNetwork(ed.net)).toEqual([]);
    expect(ed.net.edges.some((e) => e.wayId < 0)).toBe(false);
  });

  it('round trips through scenario JSON and replays deterministically', () => {
    const ed = mk();
    ed.apply({ type: 'addRoad', points: [[-75 + 0.002, 40.001], [-75 + 0.004, 40.002]], lanes: 1, speed: 30, oneway: false, highway: 'residential' });
    ed.apply({ type: 'deleteSection', edgeIds: roadSection(ed.net, idx(ed, 4, 5))!.edgeIds, pruneStubs: true });
    const sc = parseScenario(serializeScenario({ version: 1, area: 'a', ops: ed.log, baseline: null }))!;
    expect(sc).not.toBeNull();
    const ed2 = mk();
    ed2.load(sc.ops);
    expect(key(ed2)).toBe(key(ed));
  });

  it('rejects malformed deleteSection ops', () => {
    const base = { version: 1, area: 'x', ops: [] as any[] };
    const bad = [{ type: 'deleteSection' }, { type: 'deleteSection', edgeIds: [] }, { type: 'deleteSection', edgeIds: [1] }, { type: 'deleteSection', edgeIds: ['a'], pruneStubs: 'yes' }];
    for (const op of bad) expect(parseScenario(JSON.stringify({ ...base, ops: [op] }))).toBeNull();
    expect(parseScenario(JSON.stringify({ ...base, ops: [{ type: 'deleteSection', edgeIds: ['1:2>3'], pruneStubs: true }] }))).not.toBeNull();
  });

  it('findStubs ignores chains that still reach an intersection', () => {
    const ed = mk();
    expect(findStubs(ed.net, roadSection(ed.net, idx(ed, 3, 4))!.edgeIds).count).toBe(0);
  });
});
