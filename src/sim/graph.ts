import type { Network, NetEdge } from '../data/network';

export interface Graph {
  edges: NetEdge[];
  out: Map<number, number[]>; // node -> outgoing edge indices
  inc: Map<number, number[]>; // node -> incoming edge indices
  edgeIndex: Map<string, number>;
}

export function buildGraph(net: Network): Graph {
  const out = new Map<number, number[]>();
  const inc = new Map<number, number[]>();
  const edgeIndex = new Map<string, number>();
  net.edges.forEach((e, i) => {
    edgeIndex.set(e.id, i);
    if (!out.has(e.from)) out.set(e.from, []);
    out.get(e.from)!.push(i);
    if (!inc.has(e.to)) inc.set(e.to, []);
    inc.get(e.to)!.push(i);
  });
  return { edges: net.edges, out, inc, edgeIndex };
}

export const freeSpeed = (e: NetEdge): number => Math.max(e.speedLimit, 5) / 3.6;
export const travelTime = (e: NetEdge): number => e.length / freeSpeed(e);
