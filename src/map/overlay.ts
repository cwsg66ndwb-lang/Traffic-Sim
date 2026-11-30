import type { Map as MapLibreMap, GeoJSONSource } from 'maplibre-gl';
import { networkToGeoJSON, type Network } from '../data/network';
import type { Sim } from '../sim/sim';
import { congestionLevel } from '../sim/metrics';

export type OverlayMode = 'congestion' | 'volume';

const MAX_FLOW = 1200; // veh/h at full intensity

/** Colors roads by congestion (green/yellow/red) or by traffic volume (width and intensity). */
export class RoadOverlay {
  mode: OverlayMode = 'congestion';
  private data: ReturnType<typeof networkToGeoJSON>;

  constructor(private map: MapLibreMap, net: Network) {
    this.data = networkToGeoJSON(net);
    for (const f of this.data.features) { f.properties.level = 'green'; f.properties.flow = 0; }
    this.applyMode();
  }

  setMode(mode: OverlayMode): void { this.mode = mode; this.applyMode(); }

  private applyMode(): void {
    if (!this.map.getLayer('roads')) return;
    const zoomW = (m: number) => ['interpolate', ['linear'], ['zoom'], 12, 1 * m, 18, ['*', ['get', 'lanes'], 4 * m]];
    if (this.mode === 'congestion') {
      this.map.setPaintProperty('roads', 'line-color', ['match', ['get', 'level'], 'green', '#2ecc71', 'yellow', '#f1c40f', 'red', '#e74c3c', '#2d6cdf']);
      this.map.setPaintProperty('roads', 'line-width', zoomW(1) as any);
    } else {
      this.map.setPaintProperty('roads', 'line-color', ['interpolate', ['linear'], ['get', 'flow'], 0, '#9ecae1', MAX_FLOW / 2, '#3182bd', MAX_FLOW, '#08306b']);
      this.map.setPaintProperty('roads', 'line-width', ['interpolate', ['linear'], ['zoom'], 12, ['+', 1, ['/', ['get', 'flow'], 300]], 18, ['+', 3, ['/', ['get', 'flow'], 60]]] as any);
    }
    this.map.setPaintProperty('roads', 'line-offset', ['interpolate', ['linear'], ['zoom'], 14, 0, 18, 3] as any);
  }

  /** Push current sim metrics into the road layer. Call about once per second. */
  update(sim: Sim): void {
    const src = this.map.getSource('roads') as GeoJSONSource | undefined;
    if (!src) return;
    const feats = this.data.features;
    for (let i = 0; i < feats.length; i++) {
      feats[i].properties.level = congestionLevel(sim.metrics.ratio[i]);
      feats[i].properties.flow = Math.round(sim.metrics.flow(i));
    }
    src.setData(this.data);
  }
}
