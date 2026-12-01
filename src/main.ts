import { createMap, drawNetwork, getBBox } from './map/map';
import { initSearch } from './ui/search';
import { fetchRoads } from './data/overpass';
import { buildNetwork, type Network } from './data/network';
import { Sim } from './sim/sim';
import { VehicleLayer } from './map/vehicles';
import { RoadOverlay } from './map/overlay';
import { initControls, initialControlState, type CountsAction } from './ui/controls';
import { fetchTdotCounts, parseCountsFile, type CountSegment } from './data/tdot';
import type { BBox } from './data/overpass';
import { matchCounts, fillEstimates } from './sim/counts';
import { calibrate, type FitStats } from './sim/calibrate';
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

// DOT counts state. Segments are kept as downloaded and re-matched on every startSim, since edge
// ids change on edits. Calibration results (nodeBias keyed by node id) stay valid across edits.
let importBBox: BBox | null = null;
let countSegments: CountSegment[] | null = null;
let countsMatch: { measured: Record<string, number>; aadt: Record<string, number>; nMeasured: number; nMatched: number; nEstimated: number } | null = null;
let countsAbort: AbortController | null = null;
// Identifies the counts and calibration behind the saved baseline. null means unknown (restored or imported).
let baselineSig: string | null = null;
const demandSig = () => `${countSegments?.length ?? 0}|${calib?.baseVehPerHour ?? 0}`;
let calib: { baseVehPerHour: number; nodeBias: Map<number, number> } | null = null;

/** Demand options for the live sim and for Baseline/Compare runs. */
const demandOpts = () => ({
  ...(countsMatch ? { aadt: countsMatch.aadt } : {}),
  ...(calib ? { baseVehPerHour: calib.baseVehPerHour, nodeBias: calib.nodeBias } : {}),
});

function rematchCounts(net: Network): void {
  if (!countSegments) { countsMatch = null; return; }
  const m = matchCounts(net, countSegments);
  const f = fillEstimates(net, m.aadt);
  countsMatch = { measured: m.counted, aadt: f.aadt, nMeasured: Object.keys(m.counted).length, nMatched: f.measured, nEstimated: f.estimated };
}

function startSim(net: Network): void {
  stopLoop?.();
  rematchCounts(net);
  const sim = new Sim(net, demandOpts());
  if (editor) sim.intersections.timing = { ...editor.timing };
  const overlay = new RoadOverlay(map, net);
  const panel = document.getElementById('controls')!;
  panel.style.display = 'block';
  const ui = initControls(panel, sim, {
    onOverlay: (m) => { overlay.setMode(m); overlay.update(sim); },
    onToggleVehicles: (s) => { vehicleLayer.visible = s; },
    onCounts,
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

/** Most common AADT year among the loaded segments. */
function countsYear(segs: CountSegment[]): string {
  const n = new Map<string, number>();
  for (const s of segs) if (s.year) n.set(s.year, (n.get(s.year) ?? 0) + 1);
  let best = '', c = 0;
  for (const [y, k] of n) if (k > c) { best = y; c = k; }
  return best || 'unknown';
}

function countsSummary(prefix: string): string {
  if (!countSegments || !countsMatch) return prefix;
  return `${prefix} ${countSegments.length} count segments, AADT year ${countsYear(countSegments)}. ` +
    `${countsMatch.nMatched} road segments matched to counts (${countsMatch.nMeasured} measured, ${countsMatch.nMatched - countsMatch.nMeasured} DOT estimates), ${countsMatch.nEstimated} modeled from road class.`;
}

const pct = (v: number) => `${(v * 100).toFixed(0)}%`;
const fitText = (f: FitStats) => `MAPE ${pct(f.mape)}, within 25% ${pct(f.within25)}, R2 ${f.r2.toFixed(2)}, sim/obs ${f.ratio.toFixed(2)}`;

function useCounts(segs: CountSegment[], prefix: string): void {
  if (!editor) return;
  countSegments = segs;
  calib = null;
  startSim(editor.net);
  setStatus(countsSummary(prefix) + ' Tap Calibrate to fit demand to them.');
}

function loadCountsFile(): void {
  const input = document.createElement('input');
  input.type = 'file';
  input.accept = '.json,.geojson,.csv,application/json,application/geo+json,text/csv';
  input.onchange = async () => {
    const file = input.files?.[0];
    if (!file) return;
    try { useCounts(parseCountsFile(await file.text()), `Loaded ${file.name}:`); } catch (e) { setStatus('Counts file: ' + (e as Error).message); }
  };
  input.click();
}

function onCounts(a: CountsAction): void {
  if (!editor || !importBBox) { setStatus('Import roads first, then load counts.'); return; }
  if (a === 'tdot') {
    const bbox = importBBox;
    countsAbort?.abort();
    const ctl = countsAbort = new AbortController();
    setStatus('Downloading TDOT traffic counts...');
    fetchTdotCounts(bbox, fetch, ctl.signal, {
      onRetry: (r) => { if (!ctl.signal.aborted) setStatus(`TDOT service busy (${r.reason}). Retrying, try ${r.attempt} of ${r.attempts}...`); },
    })
      .then((segs) => {
        if (ctl.signal.aborted || importBBox !== bbox) return;
        if (!segs.length) { setStatus('TDOT returned no count segments here (counts cover Tennessee only). Try Counts > File.'); return; }
        useCounts(segs, 'Downloaded');
      })
      .catch((e) => { if (ctl.signal.aborted || importBBox !== bbox) return; setStatus(`${(e as Error).message}. You can load a counts file instead (Counts > File).`); });
  } else if (a === 'file') {
    loadCountsFile();
  } else if (a === 'calibrate') {
    if (!countSegments || !countsMatch) { setStatus('Load counts first.'); return; }
    if (!countsMatch.nMeasured) { setStatus('No roads matched measured counts, so there is nothing to calibrate.'); return; }
    const measured = countsMatch.measured;
    runAsync('Calibrating demand against counts (about 2,500 simulated seconds)...', () => {
      const r = calibrate(editor!.net, measured, { seed: 1, level: 1 });
      calib = { baseVehPerHour: r.baseVehPerHour, nodeBias: r.nodeBias };
      startSim(editor!.net);
      setStatus(`Calibrated on ${r.after.n} road segments (busy hour 9% of AADT). Before: ${fitText(r.before)}. After: ${fitText(r.after)}.`);
    });
  } else {
    countSegments = null; countsMatch = null; calib = null;
    startSim(editor.net);
    setStatus('Counts cleared. Volumes are modeled from road class.');
  }
}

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
    baseline = sc.baseline; baselineSig = null;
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
  baseline = saved?.baseline ?? null; baselineSig = null;
  let restored = saved;
  if (saved) { try { editor.load(saved.ops); } catch { restored = null; baseline = null; } }
  drawNetwork(map, editor.net);
  startSim(editor.net);
  destroyToolbar = initToolbar(document.getElementById('toolbar')!, map, editor, {
    onChange: applyEdits,
    onBaseline: () => runAsync('Running baseline...', () => {
      baseline = runScenario(editor!.net, { timing: editor!.timing, level: controlState.level, ...demandOpts() });
      baselineSig = demandSig();
      persist();
      setStatus(`Baseline saved: avg ${baseline.avgSpeedKmh.toFixed(1)} km/h, delay ${(baseline.totalDelay / 60).toFixed(1)} min.`);
    }),
    onCompare: () => {
      if (!baseline) { setStatus('Tap Baseline first, then edit, then Compare.'); return; }
      runAsync('Running comparison...', () => {
        const now = runScenario(editor!.net, { timing: editor!.timing, level: controlState.level, ...demandOpts() });
        const warn = baselineSig === demandSig() ? '' : ' Warning: the baseline may have used different counts or calibration, so demand can differ. Re-run Baseline to be sure.';
        setStatus(formatDelta(compareRuns(baseline!, now)) + warn);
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
    const data = await fetchRoads(bbox, undefined, {
      onRetry: (r) => setStatus(`Map data service busy (${r.reason}). Retrying, try ${r.attempt} of ${r.attempts}...`),
    });
    const net = buildNetwork(data);
    const draw = () => {
      importBBox = bbox;
      countsAbort?.abort();
      countSegments = null; countsMatch = null; calib = null;
      startEditing(net, bbox);
    };
    if (map.isStyleLoaded()) draw(); else map.once('load', draw);
    setStatus(`Imported ${net.nodes.size} nodes, ${net.edges.length} road segments. Modeled from road class. Tap Counts > Load TDOT counts to use measured AADT.`);
  } catch (e) {
    setStatus((e as Error).message);
  }
});

if ('serviceWorker' in navigator) {
  import('virtual:pwa-register').then((m) => m.registerSW({ immediate: true })).catch(() => {});
}
