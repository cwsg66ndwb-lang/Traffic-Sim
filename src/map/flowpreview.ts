import type { Map as MapLibreMap, GeoJSONSource } from 'maplibre-gl';
import type { LngLat, Network } from '../data/network';
import type { FlowPrediction } from '../sim/predict';

type FC = { type: 'FeatureCollection'; features: any[] };
const EMPTY: FC = { type: 'FeatureCollection', features: [] };

export interface FlowGeoJSON { deltas: FC; routes: FC; newRoads: FC }

/** Rank colours for the diverted routes (rank 1 first). */
export const ROUTE_COLORS = ['#8e44ad', '#16a085', '#d35400', '#2c3e50', '#c0392b'];

/** Smallest change drawn, veh/h. Hides numerical noise and keeps the layer light. */
export const minDrawnDelta = (p: FlowPrediction): number => Math.max(5, p.demandVehPerHour * 0.01);

function routeLine(net: Network, ids: string[]): LngLat[] {
  const byId = new Map(net.edges.map((e) => [e.id, e]));
  const pts: LngLat[] = [];
  for (const id of ids) {
    const e = byId.get(id);
    if (!e) continue;
    for (const p of e.geometry) {
      const last = pts[pts.length - 1];
      if (!last || last[0] !== p[0] || last[1] !== p[1]) pts.push(p);
    }
  }
  return pts;
}

/**
 * Pure builder for the three map sources. deltas: edges coloured by flow change (sign) and
 * sized by its size (abs, veh/h). newRoads: the added edges. routes: the main diverted routes
 * before (grey) and after (ranked colour), with start and end points.
 */
export function buildFlowGeoJSON(before: Network, after: Network, p: FlowPrediction): FlowGeoJSON {
  const min = minDrawnDelta(p);
  const deltas: any[] = [];
  const draw = (net: Network) => {
    for (const e of net.edges) {
      const d = p.delta[e.id];
      if (d === undefined || Math.abs(d) < min) continue;
      deltas.push({ type: 'Feature', properties: { id: e.id, delta: Math.round(d), abs: Math.round(Math.abs(d)), sign: d > 0 ? 'more' : 'less' }, geometry: { type: 'LineString', coordinates: e.geometry } });
    }
  };
  draw(after);
  // Removed roads lose all their traffic. Draw them from the before network.
  const gone = new Set(p.removedEdges);
  draw({ nodes: before.nodes, edges: before.edges.filter((e) => gone.has(e.id)) });

  const isNew = new Set(p.newEdges);
  const newRoads: any[] = after.edges.filter((e) => isNew.has(e.id)).map((e) => ({ type: 'Feature', properties: { id: e.id }, geometry: { type: 'LineString', coordinates: e.geometry } }));

  const routes: any[] = [];
  p.diverted.forEach((r, i) => {
    const rank = i + 1, color = ROUTE_COLORS[i % ROUTE_COLORS.length];
    const b = routeLine(before, r.before), a = routeLine(after, r.after);
    if (b.length > 1) routes.push({ type: 'Feature', properties: { kind: 'before', rank, color }, geometry: { type: 'LineString', coordinates: b } });
    if (a.length > 1) {
      routes.push({ type: 'Feature', properties: { kind: 'after', rank, color, volume: Math.round(r.volume) }, geometry: { type: 'LineString', coordinates: a } });
      routes.push({ type: 'Feature', properties: { kind: 'start', rank, color }, geometry: { type: 'Point', coordinates: a[0] } });
      routes.push({ type: 'Feature', properties: { kind: 'end', rank, color }, geometry: { type: 'Point', coordinates: a[a.length - 1] } });
    }
  });
  return { deltas: { type: 'FeatureCollection', features: deltas }, routes: { type: 'FeatureCollection', features: routes }, newRoads: { type: 'FeatureCollection', features: newRoads } };
}

const SOURCES = ['flow-delta', 'flow-routes', 'flow-new'] as const;

/** Map layers for the traffic flow prediction. One GeoJSON source per layer group, removable. */
export class FlowPreview {
  private data: Record<(typeof SOURCES)[number], FC> = { 'flow-delta': EMPTY, 'flow-routes': EMPTY, 'flow-new': EMPTY };
  private pending = false;

  constructor(private map: MapLibreMap) {
    // Layers can only be added once the style has loaded. Updates that arrive earlier are re-sent on idle.
    map.on('idle', () => { if (this.pending) this.flush(); });
  }

  private ensure(): boolean {
    const map = this.map;
    if (!map.isStyleLoaded()) return false;
    for (const s of SOURCES) if (!map.getSource(s)) map.addSource(s, { type: 'geojson', data: this.data[s] });
    const widthByDelta = ['interpolate', ['linear'], ['get', 'abs'], 0, 2, 100, 5, 400, 9, 1000, 14] as any;
    if (!map.getLayer('flow-delta')) {
      map.addLayer({
        id: 'flow-delta', type: 'line', source: 'flow-delta',
        layout: { 'line-cap': 'round', 'line-join': 'round' },
        paint: { 'line-color': ['match', ['get', 'sign'], 'more', '#ff5a1f', '#2d8cff'], 'line-width': widthByDelta, 'line-opacity': 0.85 },
      });
    }
    if (!map.getLayer('flow-routes-before')) {
      map.addLayer({
        id: 'flow-routes-before', type: 'line', source: 'flow-routes', filter: ['==', ['get', 'kind'], 'before'],
        layout: { 'line-cap': 'butt', 'line-join': 'round' },
        paint: { 'line-color': '#5f6b7a', 'line-width': 3, 'line-dasharray': [1.5, 1.5], 'line-opacity': 0.8 },
      });
    }
    if (!map.getLayer('flow-routes-after')) {
      map.addLayer({
        id: 'flow-routes-after', type: 'line', source: 'flow-routes', filter: ['==', ['get', 'kind'], 'after'],
        layout: { 'line-cap': 'round', 'line-join': 'round' },
        paint: { 'line-color': ['get', 'color'], 'line-width': ['interpolate', ['linear'], ['zoom'], 12, 7, 18, 16], 'line-opacity': 0.4 },
      });
    }
    if (!map.getLayer('flow-ends')) {
      // Start points are small and white, end points are larger and filled with the route colour, so direction reads without text.
      map.addLayer({
        id: 'flow-ends', type: 'circle', source: 'flow-routes', filter: ['in', ['get', 'kind'], ['literal', ['start', 'end']]],
        paint: {
          'circle-radius': ['match', ['get', 'kind'], 'end', 9, 5],
          'circle-color': ['match', ['get', 'kind'], 'end', ['get', 'color'], '#ffffff'],
          'circle-stroke-color': ['get', 'color'], 'circle-stroke-width': 3,
        },
      });
    }
    if (!map.getLayer('flow-new')) {
      map.addLayer({
        id: 'flow-new', type: 'line', source: 'flow-new',
        layout: { 'line-cap': 'butt', 'line-join': 'round' },
        paint: { 'line-color': '#00e5ff', 'line-width': ['interpolate', ['linear'], ['zoom'], 12, 4, 18, 9], 'line-dasharray': [2, 1.2] },
      });
    }
    return true;
  }

  private flush(): void {
    if (!this.ensure()) return;
    this.pending = false;
    for (const s of SOURCES) (this.map.getSource(s) as GeoJSONSource | undefined)?.setData(this.data[s]);
  }

  /** Draw a prediction, replacing the previous one. */
  show(before: Network, after: Network, p: FlowPrediction): void {
    const g = buildFlowGeoJSON(before, after, p);
    this.data = { 'flow-delta': g.deltas, 'flow-routes': g.routes, 'flow-new': g.newRoads };
    this.pending = true;
    this.flush();
  }

  /** Remove everything drawn. The layers stay empty until the next show(). */
  clear(): void {
    this.data = { 'flow-delta': EMPTY, 'flow-routes': EMPTY, 'flow-new': EMPTY };
    this.pending = true;
    this.flush();
  }
}
