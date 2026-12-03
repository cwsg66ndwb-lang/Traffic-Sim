import { createMap, drawNetwork, getBBox } from './map/map';
import { initSearch } from './ui/search';
import { fetchRoads } from './data/overpass';
import { buildNetwork, type Network } from './data/network';
import { Sim } from './sim/sim';
import { VehicleLayer } from './map/vehicles';
import { RoadOverlay } from './map/overlay';
import { initControls, initialControlState, type CountsAction, type CrashAction } from './ui/controls';
import { fetchTdotCrashes, parseCrashesFile, observationYears, TDOT_SERVICE_YEARS, type CrashRecord } from './data/crashes';
import { matchCrashes, computeRates, rankProblemNodes, adjustRatesForEdits, expectedCrashesPerYear, severityDistribution, type CrashMatch, type CrashRates, type ProblemNode } from './sim/crashrisk';
import { buildCrashModel, type CrashModel } from './sim/incidents';
import { buildGraph, type Graph } from './sim/graph';
import { CrashMarkers } from './map/crashes';
import { Ambient } from './map/ambient';
import { initProblems, multiplierColor } from './ui/problems';
import { buildEnvironmentModel, dayOfYear, Environment, hourOfClock, type EnvironmentModel } from './sim/environment';
import { CRASH_SCALES, crashLoadSummary, crashCompareNote, describeEditEffects } from './ui/crashtext';
import { fetchTdotCounts, parseCountsFile, type CountSegment } from './data/tdot';
import type { BBox } from './data/overpass';
import { matchCounts, fillEstimates } from './sim/counts';
import { calibrate, type FitStats } from './sim/calibrate';
import { initToolbar } from './ui/toolbar';
import { Editor } from './edit/editor';
import { predictFlow, LIVE_PREDICT, type FlowPrediction } from './sim/predict';
import { FlowPreview } from './map/flowpreview';
import { initPanel } from './ui/panel';
import { initHelp } from './ui/help';
import { initCostPanel, type StructureStatus } from './ui/costpanel';
import { estimateScenario } from './cost/estimate';
import { fetchCorridor, corridorPolylines, corridorSignature, type Corridor } from './data/corridor';
import { initFlowPanel, initialFlowState, flowCardLines, verifyLine } from './ui/flowpanel';
import {
  areaKey, compareRuns, formatDelta, loadScenario, parseScenario, runScenario, saveScenario, serializeScenario,
  type Scenario,
} from './edit/scenario';

const statusEl = document.getElementById('status')!;
initHelp(document.getElementById('helpbtn')!, localStorage);
const setStatus = (s: string) => { statusEl.textContent = s; };
statusEl.addEventListener('click', () => statusEl.classList.toggle('open'));

const map = createMap('map');
let editMode = 'pan';
initSearch(map, setStatus, () => editMode === 'pan');
const controlState = initialControlState();

let stopLoop: (() => void) | null = null;
let currentSim: Sim | null = null;
const vehicleLayer = new VehicleLayer(map);
const crashMarkers = new CrashMarkers(map);
const ambient = new Ambient(document.getElementById('ambient')!, document.getElementById('weatherbadge')!);
const problemsUi = initProblems(document.getElementById('problems')!, (p) => {
  map.flyTo({ center: [p.lng, p.lat], zoom: Math.max(map.getZoom(), 17) });
});

// Time of day and weather. The model is rebuilt from the crash records when they change. The
// Environment object is created per sim and reads its settings from controlState.
let envModelCache: { data: CrashRecord[] | null; model: EnvironmentModel } | null = null;
let currentEnv: Environment | undefined;
let problemCtx: { net: Network; rates: CrashRates; match: CrashMatch; aadt: Record<string, number> } | null = null;
function environmentModel(): EnvironmentModel {
  if (envModelCache && envModelCache.data === crashData) return envModelCache.model;
  const c = map.getCenter();
  const model = buildEnvironmentModel(crashData ?? [], { lat: c.lat, doy: dayOfYear(new Date()) });
  envModelCache = { data: crashData, model };
  return model;
}

/** Update the tint, the weather badge and the problem intersection list for the current clock and weather. */
function refreshEnvironmentUi(): void {
  const env = currentEnv, sim = currentSim;
  if (!env || !sim) { ambient.set(null); return; }
  const c = sim.clock;
  ambient.set({ light: env.lightAtClock(c), weather: env.weatherAt(c) });
  if (!problemCtx || !crashData) { problemsUi.hide(); crashMarkers.setProblems([]); return; }
  const list: ProblemNode[] = rankProblemNodes(problemCtx.net, problemCtx.rates, problemCtx.match, problemCtx.aadt, env, c, { years: crashYears, limit: 8 });
  problemsUi.update(list, env.model);
  crashMarkers.setProblems(list.filter((p) => p.problematic).map((p) => ({ lng: p.lng, lat: p.lat, color: multiplierColor(p.multiplier) })));
}

// Traffic flow prediction preview. Runs after each edit (debounced) on a before and an after network.
const flowState = initialFlowState();
const flowLayer = new FlowPreview(map);
let flowTimer: ReturnType<typeof setTimeout> | undefined;
let lastFlow: { before: Network; after: Network; pred: FlowPrediction } | null = null;
const flowPanel = initFlowPanel(document.getElementById('flow')!, flowState, {
  onToggle: () => { clearTimeout(flowTimer); if (flowState.enabled) runPrediction(); else { flowLayer.clear(); lastFlow = null; } },
  onCompare: () => { clearTimeout(flowTimer); runPrediction(); },
  onVerify: () => verifyFlow(),
});
initPanel();
const flowDemand = () => ({ ...demandOpts(), level: controlState.level });

function schedulePrediction(): void {
  clearTimeout(flowTimer);
  if (!flowState.enabled) return;
  flowTimer = setTimeout(runPrediction, 300);
}

function runPrediction(): void {
  if (!editor || !flowState.enabled) return;
  const before = flowState.compare === 'prev' ? editor.netBeforeLast() : (editor.log.length ? editor.baseNet : null);
  if (!before) { flowLayer.clear(); lastFlow = null; flowPanel.setResult(flowCardLines(null), 0); return; }
  const after = editor.net;
  const t0 = performance.now();
  const pred = predictFlow(before, after, { ...LIVE_PREDICT, demand: flowDemand() });
  lastFlow = { before, after, pred };
  flowLayer.show(before, after, pred);
  flowPanel.setResult(flowCardLines(pred), pred.diverted.length);
  console.debug(`flow prediction ${(performance.now() - t0).toFixed(0)} ms`);
}

function verifyFlow(): void {
  if (!editor || !lastFlow) { setStatus('Make an edit first, then verify.'); return; }
  const { before, after, pred } = lastFlow;
  flowPanel.setBusy(true);
  setStatus('Running the simulation on both networks...');
  setTimeout(() => {
    try {
      const o = { level: controlState.level, ...demandOpts() };
      const a = runScenario(before, { ...o, timing: editor!.timing });
      const b = runScenario(after, { ...o, timing: editor!.timing });
      flowPanel.setVerify(verifyLine(compareRuns(a, b), pred));
      setStatus('Simulation check done.');
    } catch (e) { setStatus((e as Error).message); }
    flowPanel.setBusy(false);
  }, 30);
}

let editor: Editor | null = null;
let area = '';
let baseline: Scenario['baseline'] = null;
let destroyToolbar: (() => void) | null = null;

// DOT counts state. Segments are kept as downloaded and re-matched on every startSim, since edge
// ids change on edits. Calibration results (nodeBias keyed by node id) stay valid across edits.
// Rough cost estimate (Cost tab). Structures come from a separate Overpass lookup, cached per set of new roads.
let corridor: { sig: string; data: Corridor } | null = null;
let costAbort: AbortController | undefined;
let costBusy = false, costError = '', costMessage = '';
const costPanel = initCostPanel(document.getElementById('cost')!, { onCheck: () => checkStructures(), onUnits: () => refreshCost() });

function refreshCost(): void {
  if (!editor) { costPanel.hide(); return; }
  const polylines = corridorPolylines(editor.log);
  const sig = corridorSignature(polylines);
  const fresh = corridor && corridor.sig === sig ? corridor.data : null;
  const est = estimateScenario(editor.baseNet, editor.net, fresh, costPanel.units(), { log: editor.log });
  const status: StructureStatus = costBusy ? 'busy' : !polylines.length ? 'none' : fresh ? 'checked' : costError ? 'error' : corridor ? 'stale' : 'unchecked';
  // A failed recheck of unchanged roads keeps the previous result, so say so instead of hiding the failure.
  const message = status === 'error' ? costError : status === 'checked' && costError ? `Recheck failed (${costError}), showing the previous result.` : costMessage;
  costPanel.show(est, { status, message, canCheck: polylines.length > 0 });
}

function checkStructures(): void {
  if (!editor || costBusy) return;
  const polylines = corridorPolylines(editor.log);
  if (!polylines.length) return;
  const sig = corridorSignature(polylines);
  costAbort?.abort();
  const ctl = costAbort = new AbortController();
  costBusy = true; costError = ''; costMessage = '';
  refreshCost();
  fetchCorridor(polylines, ctl.signal, {
    onRetry: (r) => { costMessage = `Map data service busy, retrying (try ${r.attempt} of ${r.attempts}).`; refreshCost(); },
  }).then((data) => {
    if (ctl.signal.aborted) return;
    corridor = { sig, data };
    costMessage = '';
  }).catch((e) => {
    if (ctl.signal.aborted) return;
    costError = (e as Error).message;
    costMessage = '';
  }).finally(() => {
    if (costAbort !== ctl) return;
    costBusy = false;
    refreshCost();
  });
}

let importBBox: BBox | null = null;
let countSegments: CountSegment[] | null = null;
let countsMatch: { measured: Record<string, number>; aadt: Record<string, number>; nMeasured: number; nMatched: number; nEstimated: number } | null = null;
let countsAbort: AbortController | null = null;
// Identifies the counts and calibration behind the saved baseline. null means unknown (restored or imported).
let baselineSig: string | null = null;
const demandSig = () => `${countSegments?.length ?? 0}|${calib?.baseVehPerHour ?? 0}|${crashData?.length ?? 0}|${crashScale()}|${envSig()}`;
const envSig = () => `${controlState.scenarioHour}|${controlState.weather}|${controlState.timeVolume}|${controlState.riskEffects}`;

// Crash state. Records are kept as downloaded. Base rates are computed once on the ORIGINAL imported
// network (editor.baseNet) and adjusted for edits (CMFs) each time the sim is rebuilt.
let crashData: CrashRecord[] | null = null;
let crashYears = 1;
let crashPeriod = '';
let crashAbort: AbortController | null = null;
let crashCache: { net: Network; data: CrashRecord[]; counts: CountSegment[] | null; match: CrashMatch; rates: CrashRates } | null = null;
let crashPerYear: number | null = null;
const crashScale = () => CRASH_SCALES[controlState.crashScaleIndex] ?? 1;

function baseCrashRates(): { match: CrashMatch; rates: CrashRates } | null {
  if (!editor || !crashData) return null;
  const base = editor.baseNet;
  if (crashCache && crashCache.net === base && crashCache.data === crashData && crashCache.counts === countSegments) return crashCache;
  const aadt = fillEstimates(base, countSegments ? matchCounts(base, countSegments).aadt : {}).aadt;
  const match = matchCrashes(base, crashData);
  crashCache = { net: base, data: crashData, counts: countSegments, match, rates: computeRates(base, match, aadt, crashYears) };
  return crashCache;
}

/** Crash model and modeled crashes per year for a (possibly edited) network, or null without crash data. */
function crashFor(net: Network, graph: Graph): { model: CrashModel; perYear: number; rates: CrashRates; match: CrashMatch; aadt: Record<string, number> } | null {
  const b = baseCrashRates();
  if (!b || !editor) return null;
  const rates = adjustRatesForEdits(editor.baseNet, net, b.rates);
  const aadt = countsMatch?.aadt ?? fillEstimates(net, {}).aadt;
  const model = buildCrashModel(graph, net, rates, { frequencyScale: crashScale(), severityMix: severityDistribution(b.match) });
  return { model, perYear: expectedCrashesPerYear(net, rates, aadt), rates, match: b.match, aadt };
}

/** Crash options for runScenario (Baseline and Compare). */
function crashRunOpts(net: Network) {
  const c = crashFor(net, buildGraph(net));
  return { ...(c ? { crashModel: c.model, frequencyScale: crashScale(), crashesPerYear: c.perYear } : {}), ...(currentEnv ? { environment: new Environment(environmentModel(), { startHour: controlState.scenarioHour, weather: controlState.weather, timeVolume: controlState.timeVolume, riskEffects: controlState.riskEffects }) } : {}) };
}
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
  // Keep the displayed clock across edits: the stored start hour is the hour at sim time 0 of the OLD sim.
  if (currentSim && currentEnv) controlState.clockHour = hourOfClock(currentEnv.clockAt(currentSim.t));
  const sim = new Sim(net, demandOpts());
  const crash = crashFor(net, sim.graph);
  if (crash) sim.crashModel = crash.model;
  currentEnv = new Environment(environmentModel(), { startHour: controlState.clockHour, weather: controlState.weather, timeVolume: controlState.timeVolume, riskEffects: controlState.riskEffects });
  sim.setEnvironment(currentEnv);
  currentSim = sim;
  problemCtx = crash ? { net, rates: crash.rates, match: crash.match, aadt: crash.aadt } : null;
  crashPerYear = crash ? crash.perYear : null;
  if (editor) sim.intersections.timing = { ...editor.timing };
  const overlay = new RoadOverlay(map, net);
  const panel = document.getElementById('controls')!;
  panel.style.display = 'block';
  const ui = initControls(panel, sim, {
    onOverlay: (m) => { overlay.setMode(m); overlay.update(sim); },
    onToggleVehicles: (s) => { vehicleLayer.visible = s; },
    onCounts,
    onCrashes,
    crashesPerYear: () => crashPerYear,
    onEnvironment: refreshEnvironmentUi,
  }, controlState);
  refreshEnvironmentUi();
  crashMarkers.updateLive(crash ? sim.crashStats() : null);
  let last = performance.now(), sinceUi = 0, raf = 0;
  const frame = (now: number) => {
    const dt = Math.min(0.1, (now - last) / 1000);
    last = now;
    sim.advance(dt);
    vehicleLayer.draw(sim);
    sinceUi += dt;
    if (sinceUi >= 1 && !sim.paused) { sinceUi = 0; overlay.update(sim); ui.updateStats(); crashMarkers.updateLive(sim.crashModel ? sim.crashStats() : null); refreshEnvironmentUi(); }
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
  schedulePrediction();
  refreshCost();
  if (crashData) { const note = describeEditEffects(editor.baseNet, editor.net); if (note) setStatus(note); }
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

function useCrashes(records: CrashRecord[], years: number, period: string, prefix: string): void {
  if (!editor) return;
  crashData = records; crashYears = years; crashPeriod = period;
  crashMarkers.setHistory(records);
  crashMarkers.setVisible(controlState.showCrashMarkers);
  startSim(editor.net);
  const b = baseCrashRates()!;
  setStatus(`${prefix} ${crashLoadSummary({ total: records.length, matched: b.match.matched, perYear: crashPerYear ?? 0, years, period, hasCounts: !!countSegments })}`);
}

function loadCrashesFile(): void {
  const input = document.createElement('input');
  input.type = 'file';
  input.accept = '.json,.geojson,.csv,application/json,application/geo+json,text/csv';
  input.onchange = async () => {
    const file = input.files?.[0];
    if (!file) return;
    const bbox = importBBox;
    try {
      const text = await file.text();
      if (importBBox !== bbox) { setStatus('Crashes file ignored, area changed. Load it again for the new area.'); return; }
      const recs = parseCrashesFile(text);
      const years = observationYears(recs);
      useCrashes(recs, years, `${years.toFixed(1)} years of records`, `${file.name}:`);
    } catch (e) { setStatus('Crashes file: ' + (e as Error).message); }
  };
  input.click();
}

function onCrashes(a: CrashAction): void {
  if (a === 'markers') { crashMarkers.setVisible(controlState.showCrashMarkers); return; }
  if (!editor || !importBBox) { setStatus('Import roads first, then load crashes.'); return; }
  if (a === 'tdot') {
    const bbox = importBBox;
    crashAbort?.abort();
    const ctl = crashAbort = new AbortController();
    setStatus('Downloading TDOT crash records...');
    let truncated = false;
    fetchTdotCrashes(bbox, fetch, ctl.signal, {
      onTruncated: () => { truncated = true; },
      onRetry: (r) => { if (!ctl.signal.aborted) setStatus(`TDOT crash service busy (${r.reason}). Retrying, try ${r.attempt} of ${r.attempts}...`); },
    })
      .then((recs) => {
        if (ctl.signal.aborted || importBBox !== bbox) return;
        if (!recs.length) { setStatus('TDOT returned no crashes here (crash records cover Tennessee only). Try Crashes > File.'); return; }
        useCrashes(recs, TDOT_SERVICE_YEARS, 'Jan 2021 to Jan 2025', 'Downloaded.');
        if (truncated) setStatus(`Warning: the area has more crashes than the ${recs.length} loaded (download limit), so modeled rates are too low. Use a smaller area. ${statusEl.textContent}`);
      })
      .catch((e) => { if (ctl.signal.aborted || importBBox !== bbox) return; setStatus(`${(e as Error).message}. You can load a crashes file instead (Crashes > File).`); });
  } else if (a === 'file') {
    loadCrashesFile();
  } else {
    crashAbort?.abort();
    crashData = null; crashCache = null;
    crashMarkers.clear();
    startSim(editor.net);
    setStatus('Crashes cleared. The simulation runs without crashes.');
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
  clearTimeout(flowTimer); flowLayer.clear(); lastFlow = null;
  flowPanel.setResult(flowCardLines(null), 0);
  if (restored?.ops.length) schedulePrediction();
  refreshCost();
  destroyToolbar = initToolbar(document.getElementById('toolbar')!, map, editor, {
    onChange: applyEdits,
    onBaseline: () => runAsync('Running baseline...', () => {
      baseline = runScenario(editor!.net, { timing: editor!.timing, level: controlState.level, ...demandOpts(), ...crashRunOpts(editor!.net) });
      baselineSig = demandSig();
      persist();
      setStatus(`Baseline saved: avg ${baseline.avgSpeedKmh.toFixed(1)} km/h, delay ${(baseline.totalDelay / 60).toFixed(1)} min.`);
    }),
    onCompare: () => {
      if (!baseline) { setStatus('Tap Baseline first, then edit, then Compare.'); return; }
      runAsync('Running comparison...', () => {
        const now = runScenario(editor!.net, { timing: editor!.timing, level: controlState.level, ...demandOpts(), ...crashRunOpts(editor!.net) });
        const warn = baselineSig === demandSig() ? '' : ' Warning: the baseline may have used different counts, calibration or crash frequency, so results can differ. Re-run Baseline to be sure.';
        setStatus(formatDelta(compareRuns(baseline!, now)) + (now.crashes !== undefined ? ' ' + crashCompareNote(crashScale()) : '') + warn);
      });
    },
    onMode: (m) => { editMode = m; },
    onExport: exportScenario,
    onImportFile: importScenarioFile,
  });
  if (restored) setStatus(`Restored ${restored.ops.length} saved edits for this area.`);
}

let mapLoaded = false;
map.once('load', () => { mapLoaded = true; });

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
      costAbort?.abort(); costBusy = false; costError = ''; costMessage = ''; corridor = null;
      countsAbort?.abort();
      crashAbort?.abort();
      crashData = null; crashCache = null; crashMarkers.clear();
      countSegments = null; countsMatch = null; calib = null;
      startEditing(net, bbox);
    };
    // isStyleLoaded() is false whenever tiles are loading, and 'load' fires only once, so waiting on it can hang forever.
    if (mapLoaded) draw(); else map.once('load', draw);
    setStatus(`Imported ${net.nodes.size} nodes, ${net.edges.length} road segments. Modeled from road class. Tap Counts > Load TDOT counts to use measured AADT.`);
  } catch (e) {
    setStatus((e as Error).message);
  }
});

if ('serviceWorker' in navigator) {
  import('virtual:pwa-register').then((m) => m.registerSW({ immediate: true })).catch(() => {});
}
