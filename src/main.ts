import { createMap, drawNetwork, getBBox } from './map/map';
import { initSearch } from './ui/search';
import { fetchRoads } from './data/overpass';
import { buildNetwork } from './data/network';

const statusEl = document.getElementById('status')!;
const setStatus = (s: string) => { statusEl.textContent = s; };

const map = createMap('map');
initSearch(map, setStatus);

document.getElementById('import')!.addEventListener('click', async () => {
  setStatus('Importing roads...');
  try {
    const data = await fetchRoads(getBBox(map));
    const net = buildNetwork(data);
    const draw = () => drawNetwork(map, net);
    if (map.isStyleLoaded()) draw(); else map.once('load', draw);
    setStatus(`Imported ${net.nodes.size} nodes, ${net.edges.length} road segments.`);
  } catch (e) {
    setStatus((e as Error).message);
  }
});

if ('serviceWorker' in navigator) {
  import('virtual:pwa-register').then((m) => m.registerSW({ immediate: true })).catch(() => {});
}
