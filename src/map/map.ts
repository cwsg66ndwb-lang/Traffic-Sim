import { Map as MapLibreMap, GeoJSONSource, setWorkerUrl } from 'maplibre-gl';
import workerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?url';
import 'maplibre-gl/dist/maplibre-gl.css';
import type { BBox } from '../data/overpass';
import type { Network } from '../data/network';
import { networkToGeoJSON } from '../data/network';

export function createMap(container: string | HTMLElement): MapLibreMap {
  // maplibre 6 looks for its worker next to the entry script, which the bundle does not emit.
  setWorkerUrl(new URL(workerUrl, location.href).href);
  const map = new MapLibreMap({
    container,
    style: {
      version: 8,
      sources: {
        osm: {
          type: 'raster',
          tiles: ['https://tile.openstreetmap.org/{z}/{x}/{y}.png'],
          tileSize: 256,
          maxzoom: 19,
          attribution: '&copy; OpenStreetMap contributors',
        },
      },
      layers: [{ id: 'osm', type: 'raster', source: 'osm' }],
    },
    center: [-86.2911, 36.2081], // Lebanon, Tennessee
    zoom: 13,
    pitchWithRotate: false,
    touchPitch: false,
    dragRotate: false,
  });
  map.touchZoomRotate.disableRotation();
  return map;
}

export function getBBox(map: MapLibreMap): BBox {
  const b = map.getBounds();
  return { south: b.getSouth(), west: b.getWest(), north: b.getNorth(), east: b.getEast() };
}

export function drawNetwork(map: MapLibreMap, net: Network): void {
  const data = networkToGeoJSON(net);
  const src = map.getSource('roads') as GeoJSONSource | undefined;
  if (src) { src.setData(data); return; }
  map.addSource('roads', { type: 'geojson', data });
  map.addLayer({
    id: 'roads',
    type: 'line',
    source: 'roads',
    layout: { 'line-cap': 'round', 'line-join': 'round' },
    paint: {
      'line-color': '#2d6cdf',
      'line-width': ['interpolate', ['linear'], ['zoom'], 12, 1, 18, ['*', ['get', 'lanes'], 4]],
      'line-opacity': 0.8,
    },
  });
}
