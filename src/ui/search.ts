import type { Map as MapLibreMap } from 'maplibre-gl';

interface Place { display_name: string; lat: string; lon: string; boundingbox?: string[] }

export async function searchPlaces(q: string): Promise<Place[]> {
  const url = 'https://nominatim.openstreetmap.org/search?format=json&limit=5&q=' + encodeURIComponent(q);
  const res = await fetch(url, { headers: { Accept: 'application/json' } });
  if (!res.ok) throw new Error(`Search failed (${res.status})`);
  return (await res.json()) as Place[];
}

export function initSearch(map: MapLibreMap, setStatus: (s: string) => void, canPick: () => boolean = () => true): void {
  const q = document.getElementById('q') as HTMLInputElement;
  const results = document.getElementById('results') as HTMLElement;

  const flyTo = (lng: number, lat: number, zoom = 15) => {
    results.hidden = true;
    map.flyTo({ center: [lng, lat], zoom });
  };

  const run = async () => {
    const text = q.value.trim();
    if (!text) return;
    setStatus('Searching...');
    try {
      const places = await searchPlaces(text);
      results.replaceChildren();
      if (!places.length) { setStatus('No results.'); results.hidden = true; return; }
      for (const p of places) {
        const d = document.createElement('div');
        d.textContent = p.display_name;
        d.addEventListener('click', () => { flyTo(parseFloat(p.lon), parseFloat(p.lat)); setStatus('Tap Import to load roads in view.'); });
        results.appendChild(d);
      }
      results.hidden = false;
      setStatus('Pick a result.');
    } catch (e) {
      setStatus((e as Error).message);
    }
  };

  document.getElementById('go')!.addEventListener('click', run);
  q.addEventListener('keydown', (e) => { if (e.key === 'Enter') run(); });

  document.getElementById('loc')!.addEventListener('click', () => {
    if (!navigator.geolocation) { setStatus('Geolocation unavailable.'); return; }
    setStatus('Locating...');
    navigator.geolocation.getCurrentPosition(
      (p) => { flyTo(p.coords.longitude, p.coords.latitude, 16); setStatus('Tap Import to load roads in view.'); },
      (err) => setStatus('Location error: ' + err.message),
      { enableHighAccuracy: true, timeout: 10000 },
    );
  });

  // Tap-to-pick: center the map on the tapped point.
  map.on('click', (e) => {
    if (!canPick()) return;
    results.hidden = true;
    map.easeTo({ center: e.lngLat, zoom: Math.max(map.getZoom(), 15) });
    setStatus(`Picked ${e.lngLat.lat.toFixed(4)}, ${e.lngLat.lng.toFixed(4)}. Tap Import.`);
  });
}
