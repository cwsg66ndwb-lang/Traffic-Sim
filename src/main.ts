import { createMap, drawNetwork, getBBox } from './map/map';
import { initSearch } from './ui/search';
import { fetchRoads } from './data/overpass';
import { buildNetwork, type Network } from './data/network';
import { Sim } from './sim/sim';
import { VehicleLayer } from './map/vehicles';
import { RoadOverlay } from './map/overlay';
import { initControls } from './ui/controls';

const statusEl = document.getElementById('status')!;
const setStatus = (s: string) => { statusEl.textContent = s; };

const map = createMap('map');
initSearch(map, setStatus);

let stopLoop: (() => void) | null = null;
const vehicleLayer = new VehicleLayer(map);

function startSim(net: Network): void {
  stopLoop?.();
  const sim = new Sim(net);
  const overlay = new RoadOverlay(map, net);
  const panel = document.getElementById('controls')!;
  panel.style.display = 'block';
  const ui = initControls(panel, sim, {
    onOverlay: (m) => { overlay.setMode(m); overlay.update(sim); },
    onToggleVehicles: (s) => { vehicleLayer.visible = s; },
  });
  let last = performance.now(), sinceUi = 0, raf = 0;
  const frame = (now: number) => {
    const dt = Math.min(0.1, (now - last) / 1000);
    last = now;
    sim.advance(dt);
    vehicleLayer.draw(sim);
    sinceUi += dt;
    if (sinceUi >= 1 && !sim.paused) { sinceUi = 0; overlay.update(sim); ui.updateStats(); }
    raf = requestAnimationFrame(frame);
  };
  raf = requestAnimationFrame(frame);
  map.on('move', () => vehicleLayer.draw(sim));
  stopLoop = () => cancelAnimationFrame(raf);
}

document.getElementById('import')!.addEventListener('click', async () => {
  setStatus('Importing roads...');
  try {
    const data = await fetchRoads(getBBox(map));
    const net = buildNetwork(data);
    const draw = () => { drawNetwork(map, net); startSim(net); };
    if (map.isStyleLoaded()) draw(); else map.once('load', draw);
    setStatus(`Imported ${net.nodes.size} nodes, ${net.edges.length} road segments.`);
  } catch (e) {
    setStatus((e as Error).message);
  }
});

if ('serviceWorker' in navigator) {
  import('virtual:pwa-register').then((m) => m.registerSW({ immediate: true })).catch(() => {});
}
