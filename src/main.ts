import { createMap, drawNetwork, getBBox } from './map/map';
import { initSearch } from './ui/search';
import { fetchRoads } from './data/overpass';
import { buildNetwork, type Network } from './data/network';
import { Sim } from './sim/sim';
import { VehicleLayer } from './map/vehicles';
import { RoadOverlay } from './map/overlay';
import { initControls, initialControlState } from './ui/controls';
import { initToolbar } from './ui/toolbar';
import { Editor } from './edit/editor';
import {
  areaKey, compareRuns, formatDelta, loadScenario, parseScenario, runScenario, saveScenario, serializeScenario,
  type Scenario,
} from './edit/scenario';

const statusEl = document.getElementById('status')!;
const setStatus = (s: string) => { statusEl.textContent = s; };

const map = createMap('map');
let editMode = 'pan';
initSearch(map, setStatus, () => editMode === 'pan');
const controlState = initialControlState();

let stopLoop: (() => void) | null = null;
const vehicleLayer = new VehicleLayer(map);

let editor: Editor | null = null;
let area = '';
let baseline: Scenario['baseline'] = null;
let destroyToolbar: (() => void) | null = null;

function startSim(net: Network): void {
  stopLoop?.();
  const sim = new Sim(net);
  if (editor) sim.intersections.timing = { ...editor.timing };
  const overlay = new RoadOverlay(map, net);
  const panel = document.getElementById('controls')!;
  panel.style.display = 'block';
  const ui = initControls(panel, sim, {
    onOverlay: (m) => { overlay.setMode(m); overlay.update(sim); },
    onToggleVehicles: (s) => { vehicleLayer.visible = s; },
  }, controlState);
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
  const onMove = () => vehicleLayer.draw(sim);
  map.on('move', onMove);
  stopLoop = () => { cancelAnimationFrame(raf); map.off('move', onMove); };
}

const persist = () => {
  if (!editor) return;
  try { saveScenario(localStorage, { version: 1, area, ops: editor.log, baseline }); } catch { /* storage full or blocked */ }
};

/** Redraw the edited network, rebuild routing by starting a fresh sim, and save. */
function applyEdits(): void {
  if (!editor) return;
  drawNetwork(map, editor.net);
  startSim(editor.net);
  persist();
}

const runAsync = (label: string, fn: () => void) => {
  setStatus(label);
  setTimeout(() => { try { fn(); } catch (e) { setStatus((e as Error).message); } }, 30);
};

function exportScenario(): void {
  if (!editor) return;
  const blob = new Blob([serializeScenario({ version: 1, area, ops: editor.log, baseline })], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = 'traffic-scenario.json';
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

function importScenarioFile(): void {
  const input = document.createElement('input');
  input.type = 'file';
  input.accept = 'application/json,.json';
  input.onchange = async () => {
    const file = input.files?.[0];
    if (!file || !editor) return;
    const sc = parseScenario(await file.text());
    if (!sc) { setStatus('Not a valid scenario file.'); return; }
    try { editor.load(sc.ops); } catch (e) { setStatus('Scenario could not be applied: ' + (e as Error).message); return; }
    baseline = sc.baseline;
    applyEdits();
    setStatus(`Loaded scenario with ${sc.ops.length} edits.${sc.area !== area ? ' Note: it was saved for a different area.' : ''}`);
  };
  input.click();
}

function startEditing(net: Network, bbox: ReturnType<typeof getBBox>): void {
  destroyToolbar?.();
  area = areaKey(bbox);
  editor = new Editor(net);
  const saved = loadScenario(localStorage, area);
  baseline = saved?.baseline ?? null;
  let restored = saved;
  if (saved) { try { editor.load(saved.ops); } catch { restored = null; baseline = null; } }
  drawNetwork(map, editor.net);
  startSim(editor.net);
  destroyToolbar = initToolbar(document.getElementById('toolbar')!, map, editor, {
    onChange: applyEdits,
    onBaseline: () => runAsync('Running baseline...', () => {
      baseline = runScenario(editor!.net, { timing: editor!.timing, level: controlState.level });
      persist();
      setStatus(`Baseline saved: avg ${baseline.avgSpeedKmh.toFixed(1)} km/h, delay ${(baseline.totalDelay / 60).toFixed(1)} min.`);
    }),
    onCompare: () => {
      if (!baseline) { setStatus('Tap Baseline first, then edit, then Compare.'); return; }
      runAsync('Running comparison...', () => {
        const now = runScenario(editor!.net, { timing: editor!.timing, level: controlState.level });
        setStatus(formatDelta(compareRuns(baseline!, now)));
      });
    },
    onMode: (m) => { editMode = m; },
    onExport: exportScenario,
    onImportFile: importScenarioFile,
  });
  if (restored) setStatus(`Restored ${restored.ops.length} saved edits for this area.`);
}

document.getElementById('import')!.addEventListener('click', async () => {
  setStatus('Importing roads...');
  try {
    const bbox = getBBox(map);
    const data = await fetchRoads(bbox);
    const net = buildNetwork(data);
    const draw = () => startEditing(net, bbox);
    if (map.isStyleLoaded()) draw(); else map.once('load', draw);
    setStatus(`Imported ${net.nodes.size} nodes, ${net.edges.length} road segments. Traffic volumes are modeled from road class, not measured.`);
  } catch (e) {
    setStatus((e as Error).message);
  }
});

if ('serviceWorker' in navigator) {
  import('virtual:pwa-register').then((m) => m.registerSW({ immediate: true })).catch(() => {});
}
