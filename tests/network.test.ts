import { describe, it, expect } from 'vitest';
import fixture from './fixtures/small.json';
import { buildNetwork, haversine, parseSpeed } from '../src/data/network';
import type { OverpassResponse } from '../src/data/overpass';

const net = buildNetwork(fixture as OverpassResponse);

describe('buildNetwork', () => {
  it('creates nodes only for drivable ways', () => {
    expect([...net.nodes.keys()].sort()).toEqual([1, 2, 3, 4, 5]);
  });
  it('makes two directed edges for two-way roads', () => {
    expect(net.edges.filter((e) => e.wayId === 10)).toHaveLength(2);
  });
  it('makes one edge per segment for oneway roads', () => {
    const e = net.edges.filter((x) => x.wayId === 11);
    expect(e.map((x) => x.id)).toEqual(['11:2>3', '11:3>4']);
  });
  it('treats roundabouts as oneway and flags nodes', () => {
    expect(net.edges.filter((e) => e.wayId === 12)).toHaveLength(2);
    expect(net.nodes.get(5)!.roundabout).toBe(true);
  });
  it('applies lane and speed defaults and tags', () => {
    const res = net.edges.find((e) => e.wayId === 10)!;
    expect(res.lanes).toBe(1);
    expect(res.speedLimit).toBe(30);
    const pri = net.edges.find((e) => e.wayId === 11)!;
    expect(pri.lanes).toBe(2);
    expect(pri.speedLimit).toBe(48);
  });
  it('detects signal and stop nodes', () => {
    expect(net.nodes.get(2)!.control).toBe('signal');
    expect(net.nodes.get(3)!.control).toBe('stop');
    expect(net.nodes.get(1)!.control).toBe('none');
  });
  it('computes edge lengths in meters', () => {
    const e = net.edges.find((x) => x.id === '10:1>2')!;
    expect(e.length).toBeCloseTo(haversine([-75, 40], [-74.999, 40]), 3);
    expect(e.length).toBeGreaterThan(80);
    expect(e.length).toBeLessThan(90);
  });
  it('parses speeds', () => {
    expect(parseSpeed('50', 10)).toBe(50);
    expect(parseSpeed('walk', 10)).toBe(10);
  });
});
