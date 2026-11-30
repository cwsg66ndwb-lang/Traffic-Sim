import type { Graph } from './graph';
import { travelTime } from './graph';

/** Dijkstra on edge free-flow travel time. Returns edge indices or null. */
export function shortestPath(g: Graph, from: number, to: number): number[] | null {
  if (from === to) return [];
  const dist = new Map<number, number>([[from, 0]]);
  const prev = new Map<number, number>(); // node -> edge index used to reach it
  const heap: [number, number][] = [[0, from]];
  const push = (item: [number, number]) => {
    heap.push(item);
    let i = heap.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (heap[p][0] <= heap[i][0]) break;
      [heap[p], heap[i]] = [heap[i], heap[p]];
      i = p;
    }
  };
  const pop = (): [number, number] => {
    const top = heap[0];
    const last = heap.pop()!;
    if (heap.length) {
      heap[0] = last;
      let i = 0;
      for (;;) {
        const l = 2 * i + 1, r = l + 1;
        let m = i;
        if (l < heap.length && heap[l][0] < heap[m][0]) m = l;
        if (r < heap.length && heap[r][0] < heap[m][0]) m = r;
        if (m === i) break;
        [heap[m], heap[i]] = [heap[i], heap[m]];
        i = m;
      }
    }
    return top;
  };
  while (heap.length) {
    const [d, n] = pop();
    if (d > (dist.get(n) ?? Infinity)) continue;
    if (n === to) break;
    for (const ei of g.out.get(n) ?? []) {
      const e = g.edges[ei];
      const nd = d + travelTime(e);
      if (nd < (dist.get(e.to) ?? Infinity)) {
        dist.set(e.to, nd);
        prev.set(e.to, ei);
        push([nd, e.to]);
      }
    }
  }
  if (!prev.has(to)) return null;
  const path: number[] = [];
  let n = to;
  while (n !== from) {
    const ei = prev.get(n)!;
    path.push(ei);
    n = g.edges[ei].from;
  }
  return path.reverse();
}
