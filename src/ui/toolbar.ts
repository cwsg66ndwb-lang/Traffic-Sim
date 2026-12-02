import type { Map as MapLibreMap, GeoJSONSource, MapMouseEvent } from 'maplibre-gl';
import type { LngLat } from '../data/network';
import { nearestEdge, nearestNode, type ControlKind, type Editor } from '../edit/editor';

export type Mode = 'pan' | 'road' | 'select' | 'junction';

export interface ToolbarHandlers {
  /** Called after any edit, undo or redo so the caller can rebuild the sim and persist. */
  onChange(): void;
  onBaseline(): void;
  onCompare(): void;
  onExport(): void;
  onImportFile(): void;
  /** Called when the edit mode changes, so other tap handlers can stand down. */
  onMode?(mode: Mode): void;
}

const CLASSES = ['residential', 'tertiary', 'secondary', 'primary'];
const TAP_PX = 24;

const EMPTY = { type: 'FeatureCollection' as const, features: [] as any[] };

/** Bottom toolbar and bottom-sheet property panel. Returns a destroy function. */
export function initToolbar(root: HTMLElement, map: MapLibreMap, editor: Editor, h: ToolbarHandlers): () => void {
  root.innerHTML = `
    <div id="sheet" hidden></div>
    <div class="row" id="scenmenu">
      <button id="baseline">Baseline</button><button id="compare">Compare</button>
      <button id="export">Export</button><button id="importjson">Load</button>
    </div>
    <div class="row" id="modes">
      <button data-mode="pan">Pan</button><button data-mode="road">Road</button>
      <button data-mode="select">Select</button><button data-mode="junction">Junction</button>
      <button id="undo" aria-label="Undo">Undo</button><button id="redo" aria-label="Redo">Redo</button>
      <button id="scenario" aria-label="Scenario menu">Scenario</button>
    </div>`;
  root.style.display = 'block';
  const $ = <T extends HTMLElement>(sel: string) => root.querySelector<T>(sel)!;
  const sheet = $('#sheet');

  let mode: Mode = 'pan';
  let draft: LngLat[] = [];
  const road = { lanes: 1, speed: 40, oneway: false, cls: 0 };
  let selEdge: number | null = null;
  let selNode: number | null = null;

  if (!map.getSource('draft')) {
    map.addSource('draft', { type: 'geojson', data: EMPTY });
    map.addLayer({ id: 'draft-line', type: 'line', source: 'draft', filter: ['==', '$type', 'LineString'], paint: { 'line-color': '#ff9f1a', 'line-width': 5, 'line-dasharray': [2, 1] } });
    map.addLayer({ id: 'draft-pt', type: 'circle', source: 'draft', filter: ['==', '$type', 'Point'], paint: { 'circle-radius': 7, 'circle-color': '#ff9f1a', 'circle-stroke-color': '#fff', 'circle-stroke-width': 2 } });
  }
  const drawDraft = () => {
    const feats: any[] = [];
    if (draft.length > 1) feats.push({ type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: draft } });
    for (const p of draft) feats.push({ type: 'Feature', properties: {}, geometry: { type: 'Point', coordinates: p } });
    const net = editor.net;
    if (selEdge !== null && net.edges[selEdge]) {
      const w = net.edges[selEdge].wayId;
      for (const e of net.edges) if (e.wayId === w) feats.push({ type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: e.geometry } });
    }
    const n = selNode !== null ? net.nodes.get(selNode) : undefined;
    if (n) feats.push({ type: 'Feature', properties: {}, geometry: { type: 'Point', coordinates: [n.lng, n.lat] } });
    (map.getSource('draft') as GeoJSONSource | undefined)?.setData({ type: 'FeatureCollection', features: feats });
  };

  const metersPerPx = (lat: number) => (156543.03 * Math.cos((lat * Math.PI) / 180)) / 2 ** map.getZoom();
  const btn = (id: string, label: string, active = false) => `<button data-a="${id}"${active ? ' class="on"' : ''}>${label}</button>`;
  const stepper = (label: string, val: string, dec: string, inc: string) =>
    `<div class="row"><span class="lbl">${label}</span>${btn(dec, '&minus;')}<span class="val">${val}</span>${btn(inc, '+')}</div>`;

  function renderSheet(): void {
    const net = editor.net;
    let html = '';
    if (mode === 'road') {
      html = `<div class="title">New road: tap points on the map</div>` +
        stepper('Lanes', String(road.lanes), 'lanes-', 'lanes+') +
        stepper('Speed km/h', String(road.speed), 'speed-', 'speed+') +
        `<div class="row">${btn('oneway', road.oneway ? 'One way' : 'Two way')}${btn('cls', CLASSES[road.cls])}</div>` +
        `<div class="row">${btn('done', `Add road (${draft.length} pts)`)}${btn('cancel', 'Cancel')}</div>`;
    } else if (mode === 'select') {
      const e = selEdge !== null ? net.edges[selEdge] : undefined;
      html = e
        ? `<div class="title">${e.highway} road, way ${e.wayId}</div>` +
          stepper('Lanes', String(e.lanes), 'rlanes-', 'rlanes+') +
          stepper('Speed km/h', String(e.speedLimit), 'rspeed-', 'rspeed+') +
          `<div class="row">${btn('delete', 'Delete road')}</div>`
        : `<div class="title">Tap a road to select it</div>`;
    } else if (mode === 'junction') {
      const n = selNode !== null ? net.nodes.get(selNode) : undefined;
      if (n) {
        const cur: ControlKind = n.roundabout ? 'roundabout' : n.control === 'yield' ? 'none' : n.control;
        html = `<div class="title">Intersection control</div><div class="row">` +
          (['none', 'stop', 'signal', 'roundabout'] as ControlKind[]).map((c) => btn('ctl:' + c, c, c === cur)).join('') + `</div>`;
        if (cur === 'signal') {
          const t = editor.timing;
          html += stepper('Green s', String(t.green), 'green-', 'green+') + stepper('Yellow s', String(t.yellow), 'yellow-', 'yellow+');
        }
      } else html = `<div class="title">Tap an intersection</div>`;
    }
    sheet.innerHTML = html;
    sheet.hidden = !html;
    root.querySelectorAll<HTMLButtonElement>('#modes button').forEach((b) => b.classList.toggle('on', b.dataset.mode === mode));
    $<HTMLButtonElement>('#undo').disabled = !editor.canUndo;
    $<HTMLButtonElement>('#redo').disabled = !editor.canRedo;
    drawDraft();
  }

  const changed = () => { h.onChange(); selEdge = null; renderSheet(); };
  const setMode = (m: Mode) => { mode = m; h.onMode?.(m); draft = []; selEdge = null; selNode = null; renderSheet(); };

  const wayEdge = () => (selEdge !== null ? editor.net.edges[selEdge] : undefined);
  const clampTiming = (k: 'green' | 'yellow', d: number) => {
    const t = { ...editor.timing };
    t[k] = Math.max(k === 'green' ? 5 : 2, Math.min(90, t[k] + d));
    editor.apply({ type: 'setTiming', timing: t });
    h.onChange(); renderSheet();
  };

  sheet.addEventListener('click', (ev) => {
    const a = (ev.target as HTMLElement).closest<HTMLElement>('[data-a]')?.dataset.a;
    if (!a) return;
    if (a === 'lanes-') road.lanes = Math.max(1, road.lanes - 1);
    else if (a === 'lanes+') road.lanes = Math.min(6, road.lanes + 1);
    else if (a === 'speed-') road.speed = Math.max(10, road.speed - 5);
    else if (a === 'speed+') road.speed = Math.min(120, road.speed + 5);
    else if (a === 'oneway') road.oneway = !road.oneway;
    else if (a === 'cls') road.cls = (road.cls + 1) % CLASSES.length;
    else if (a === 'cancel') draft = [];
    else if (a === 'done') {
      if (draft.length >= 2) {
        editor.apply({ type: 'addRoad', points: draft, lanes: road.lanes, speed: road.speed, oneway: road.oneway, highway: CLASSES[road.cls] });
        draft = [];
        changed();
        return;
      }
    } else if (a.startsWith('rlanes') || a.startsWith('rspeed')) {
      const e = wayEdge();
      if (e) {
        const d = a.endsWith('+') ? 1 : -1;
        editor.apply(a.startsWith('rlanes')
          ? { type: 'setRoad', wayId: e.wayId, lanes: Math.max(1, Math.min(6, e.lanes + d)) }
          : { type: 'setRoad', wayId: e.wayId, speed: Math.max(10, Math.min(120, e.speedLimit + d * 5)) });
        const w = e.wayId;
        h.onChange();
        selEdge = editor.net.edges.findIndex((x) => x.wayId === w);
        renderSheet();
        return;
      }
    } else if (a === 'delete') {
      const e = wayEdge();
      if (e) { editor.apply({ type: 'deleteRoad', wayId: e.wayId }); changed(); return; }
    } else if (a.startsWith('ctl:') && selNode !== null) {
      editor.apply({ type: 'setControl', nodeId: selNode, control: a.slice(4) as ControlKind });
      h.onChange(); renderSheet();
      return;
    } else if (a === 'green-') return clampTiming('green', -5);
    else if (a === 'green+') return clampTiming('green', 5);
    else if (a === 'yellow-') return clampTiming('yellow', -1);
    else if (a === 'yellow+') return clampTiming('yellow', 1);
    renderSheet();
  });

  root.querySelectorAll<HTMLButtonElement>('#modes button').forEach((b) => b.addEventListener('click', () => setMode(b.dataset.mode as Mode)));
  $('#undo').addEventListener('click', () => { if (editor.undo()) changed(); });
  $('#redo').addEventListener('click', () => { if (editor.redo()) changed(); });
  const scenMenu = $('#scenmenu'), scenBtn = $('#scenario');
  const toggleScen = (on: boolean) => { scenMenu.classList.toggle('open', on); scenBtn.classList.toggle('on', on); };
  scenBtn.addEventListener('click', () => toggleScen(!scenMenu.classList.contains('open')));
  const scen = (id: string, fn: () => void) => $(id).addEventListener('click', () => { toggleScen(false); fn(); });
  scen('#baseline', () => h.onBaseline());
  scen('#compare', () => h.onCompare());
  scen('#export', () => h.onExport());
  scen('#importjson', () => h.onImportFile());

  const onTap = (ev: MapMouseEvent) => {
    if (mode === 'pan') return;
    const p: LngLat = [ev.lngLat.lng, ev.lngLat.lat];
    const m = TAP_PX * metersPerPx(p[1]);
    if (mode === 'road') {
      draft.push(p);
    } else if (mode === 'select') {
      const hit = nearestEdge(editor.net, p, m);
      selEdge = hit ? hit.index : null;
    } else {
      const n = nearestNode(editor.net, p, m);
      selNode = n ? n.id : null;
    }
    renderSheet();
  };
  map.on('click', onTap);
  renderSheet();

  return () => {
    h.onMode?.('pan');
    map.off('click', onTap);
    (map.getSource('draft') as GeoJSONSource | undefined)?.setData(EMPTY);
    root.innerHTML = '';
    root.style.display = 'none';
  };
}
