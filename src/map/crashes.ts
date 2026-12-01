import { Popup, type Map as MapLibreMap, type GeoJSONSource } from 'maplibre-gl';
import type { CrashRecord } from '../data/crashes';
import type { CrashStats } from '../sim/incidents';
import { crashPopupHtml, crashesToGeoJSON, incidentsToGeoJSON } from '../ui/crashtext';

const EMPTY = { type: 'FeatureCollection' as const, features: [] as any[] };

/** Historical crash markers (colored by severity) and live incident markers from the sim. */
export class CrashMarkers {
  private history: ReturnType<typeof crashesToGeoJSON> = EMPTY;
  private live: ReturnType<typeof incidentsToGeoJSON> = EMPTY;
  private problems: any = EMPTY;
  private visible = true;
  private wired = false;
  private pending = new Map<string, any>();
  private visibilityPending = false;

  constructor(private map: MapLibreMap) {
    // Layers can only be added once the style has loaded. ensure() is idempotent.
    if (map.isStyleLoaded()) this.ensure(); else map.once('load', () => this.ensure());
    // isStyleLoaded() is false while tiles load, so updates that arrive then are re-sent when the map goes idle.
    map.on('idle', () => this.flush());
  }

  private flush(): void {
    if (!this.pending.size && !this.visibilityPending) return;
    if (!this.ensure()) return;
    for (const [id, data] of this.pending) (this.map.getSource(id) as GeoJSONSource | undefined)?.setData(data);
    this.pending.clear();
    if (this.visibilityPending) this.applyVisibility();
  }

  private applyVisibility(): void {
    this.visibilityPending = false;
    if (this.map.getLayer('crash-history')) this.map.setLayoutProperty('crash-history', 'visibility', this.visible ? 'visible' : 'none');
  }

  private ensure(): boolean {
    const map = this.map;
    if (!map.isStyleLoaded()) return false;
    if (!map.getSource('crash-history')) map.addSource('crash-history', { type: 'geojson', data: this.history });
    if (!map.getSource('crash-live')) map.addSource('crash-live', { type: 'geojson', data: this.live });
    if (!map.getSource('crash-problems')) map.addSource('crash-problems', { type: 'geojson', data: this.problems });
    if (!map.getLayer('crash-history')) {
      map.addLayer({
        id: 'crash-history', type: 'circle', source: 'crash-history',
        layout: { visibility: this.visible ? 'visible' : 'none' },
        paint: {
          'circle-radius': ['interpolate', ['linear'], ['zoom'], 12, 2, 16, 5, 19, 8],
          'circle-color': ['match', ['get', 'severity'], 'pdo', '#9aa0a6', 'possible', '#f1c40f', 'minor', '#ff9f1a', 'serious', '#e74c3c', 'fatal', '#000000', '#9aa0a6'],
          'circle-stroke-color': ['match', ['get', 'severity'], 'fatal', '#ffffff', '#00000055'],
          'circle-stroke-width': ['match', ['get', 'severity'], 'fatal', 1.5, 0.5],
          'circle-opacity': 0.85,
        },
      });
    }
    if (!map.getLayer('crash-live')) {
      map.addLayer({
        id: 'crash-live', type: 'circle', source: 'crash-live',
        paint: {
          'circle-radius': ['interpolate', ['linear'], ['zoom'], 12, 6, 16, 11, 19, 16],
          'circle-color': '#e74c3c',
          'circle-stroke-color': '#ffffff',
          'circle-stroke-width': 3,
        },
      });
    }
    if (!map.getLayer('crash-problems')) {
      // Ring around problem intersections, coloured by the current time and weather multiplier.
      map.addLayer({
        id: 'crash-problems', type: 'circle', source: 'crash-problems',
        paint: {
          'circle-radius': ['interpolate', ['linear'], ['zoom'], 12, 9, 16, 16, 19, 24],
          'circle-color': '#000000', 'circle-opacity': 0,
          'circle-stroke-color': ['get', 'color'], 'circle-stroke-width': 3,
        },
      });
    }
    if (!this.wired) {
      this.wired = true;
      map.on('click', 'crash-history', (e) => {
        const f = e.features?.[0];
        if (!f || f.geometry.type !== 'Point') return;
        const p = f.properties as any;
        new Popup({ closeButton: true, maxWidth: '240px' })
          .setLngLat(f.geometry.coordinates as [number, number])
          .setHTML(crashPopupHtml({ severity: p.severity, date: p.date, time: p.time, manner: p.manner }))
          .addTo(map);
      });
    }
    return true;
  }

  private push(id: string, data: any): void {
    if (!this.ensure()) { this.pending.set(id, data); return; }
    this.pending.delete(id);
    (this.map.getSource(id) as GeoJSONSource | undefined)?.setData(data);
  }

  setHistory(records: CrashRecord[]): void {
    this.history = crashesToGeoJSON(records);
    this.push('crash-history', this.history);
  }

  /** Ring the given problem intersections. Colour is a CSS colour per node. */
  setProblems(nodes: { lng: number; lat: number; color: string }[]): void {
    this.problems = {
      type: 'FeatureCollection',
      features: nodes.map((n) => ({ type: 'Feature', geometry: { type: 'Point', coordinates: [n.lng, n.lat] }, properties: { color: n.color } })),
    };
    this.push('crash-problems', this.problems);
  }

  setVisible(show: boolean): void {
    this.visible = show;
    if (this.ensure()) this.applyVisibility(); else this.visibilityPending = true;
  }

  /** Update active incident markers. Call about once per second. */
  updateLive(stats: CrashStats | null): void {
    this.live = stats ? incidentsToGeoJSON(stats.log) : EMPTY;
    this.push('crash-live', this.live);
  }

  clear(): void {
    this.history = EMPTY;
    this.live = EMPTY;
    this.problems = EMPTY;
    this.push('crash-problems', EMPTY);
    this.push('crash-history', EMPTY);
    this.push('crash-live', EMPTY);
  }
}
