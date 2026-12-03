import { Marker, type Map as MapLibreMap, type GeoJSONSource, type MapMouseEvent } from 'maplibre-gl';
import type { LngLat } from '../data/network';
import { SNAP_EDGE_M, SNAP_NODE_M, nearestEdge, nearestNode, previewSectionDelete, snapPoint, type ControlKind, type Editor, type SnapResult } from '../edit/editor';
import { addedText, connectWarning, finishLabel, isConnected, roadGuideText, type SnapKind } from './roadguide';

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
/** Snap rings are drawn from this zoom up, below it they would cover the map. */
const SNAP_ZOOM = 15;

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
  let kinds: SnapKind[] = [];
  let cursor: SnapResult | null = null;
  let note = '';
  let optsOpen = false;
  const road = { lanes: 1, speed: 40, oneway: false, cls: 0 };
  let selEdge: number | null = null;
  let selNode: number | null = null;
  let stubsOn = true;
  let wholeOpen = false;

  if (!map.getSource('draft')) {
    map.addSource('draft', { type: 'geojson', data: EMPTY });
    map.addSource('snapnodes', { type: 'geojson', data: EMPTY });
    map.addLayer({ id: 'snap-nodes', type: 'circle', source: 'snapnodes', layout: { visibility: 'none' }, paint: { 'circle-radius': 10, 'circle-color': '#ffffff', 'circle-opacity': 0.55, 'circle-stroke-color': '#0f9d4a', 'circle-stroke-width': 4 } });
    map.addLayer({ id: 'draft-hover', type: 'line', source: 'draft', filter: ['==', ['get', 'role'], 'hover'], paint: { 'line-color': '#ffffff', 'line-width': 9, 'line-opacity': 0.8 } });
    map.addLayer({ id: 'draft-line', type: 'line', source: 'draft', filter: ['all', ['==', ['geometry-type'], 'LineString'], ['==', ['get', 'role'], 'draft']], paint: { 'line-color': '#ff9f1a', 'line-width': 5, 'line-dasharray': [2, 1] } });
    map.addLayer({ id: 'draft-prev', type: 'line', source: 'draft', filter: ['==', ['get', 'role'], 'preview'], paint: { 'line-color': '#ffffff', 'line-width': 3, 'line-dasharray': [1.5, 1.5] } });
    map.addLayer({ id: 'draft-ring', type: 'circle', source: 'draft', filter: ['==', ['get', 'role'], 'ring'], paint: { 'circle-radius': 15, 'circle-color': '#ffffff', 'circle-opacity': 0.6, 'circle-stroke-color': '#0f9d4a', 'circle-stroke-width': 4 } });
    map.addLayer({ id: 'draft-pt', type: 'circle', source: 'draft', filter: ['all', ['==', ['geometry-type'], 'Point'], ['==', ['get', 'role'], 'draft']], paint: { 'circle-radius': 7, 'circle-color': ['case', ['==', ['get', 'c'], 'g'], '#2ecc71', '#ff9f1a'], 'circle-stroke-color': ['case', ['==', ['get', 'c'], 'g'], '#0b6b3a', '#fff'], 'circle-stroke-width': 3 } });
  }
  const startTag = document.createElement('div');
  startTag.textContent = 'Start';
  startTag.style.cssText = 'background:#000c;color:#fff;font:600 12px system-ui,sans-serif;padding:2px 6px;border-radius:8px;pointer-events:none';
  const startMarker = new Marker({ element: startTag, anchor: 'bottom', offset: [0, -12] });
  let startMarkerOn = false;
  const drawDraft = () => {
    const feats: any[] = [];
    const net = editor.net;
    if (mode === 'road') {
      if (draft.length > 1) feats.push({ type: 'Feature', properties: { role: 'draft' }, geometry: { type: 'LineString', coordinates: draft } });
      draft.forEach((p, i) => feats.push({ type: 'Feature', properties: { role: 'draft', c: isConnected(kinds[i]) ? 'g' : 'o' }, geometry: { type: 'Point', coordinates: p } }));
      if (cursor) {
        if (draft.length) feats.push({ type: 'Feature', properties: { role: 'preview' }, geometry: { type: 'LineString', coordinates: [draft[draft.length - 1], cursor.point] } });
        if (cursor.kind !== 'free') feats.push({ type: 'Feature', properties: { role: 'ring' }, geometry: { type: 'Point', coordinates: cursor.point } });
        const he = cursor.edgeIndex !== undefined ? net.edges[cursor.edgeIndex] : undefined;
        if (he) for (const e of net.edges) if (e.wayId === he.wayId) feats.push({ type: 'Feature', properties: { role: 'hover' }, geometry: { type: 'LineString', coordinates: e.geometry } });
      }
      if (draft.length) { startMarker.setLngLat(draft[0]); if (!startMarkerOn) { startMarker.addTo(map); startMarkerOn = true; } }
    }
    if (mode !== 'road' || !draft.length) { if (startMarkerOn) { startMarker.remove(); startMarkerOn = false; } }
    if (selEdge !== null && net.edges[selEdge]) {
      const ids = new Set(previewSectionDelete(net, selEdge)?.section.edgeIds);
      for (const e of net.edges) if (ids.has(e.id)) feats.push({ type: 'Feature', properties: { role: 'draft' }, geometry: { type: 'LineString', coordinates: e.geometry } });
    }
    const n = selNode !== null ? net.nodes.get(selNode) : undefined;
    if (n) feats.push({ type: 'Feature', properties: { role: 'draft', c: 'o' }, geometry: { type: 'Point', coordinates: [n.lng, n.lat] } });
    (map.getSource('draft') as GeoJSONSource | undefined)?.setData({ type: 'FeatureCollection', features: feats });
  };

  const metersPerPx = (lat: number) => (156543.03 * Math.cos((lat * Math.PI) / 180)) / 2 ** map.getZoom();
  const btn = (id: string, label: string, active = false) => `<button data-a="${id}"${active ? ' class="on"' : ''}>${label}</button>`;
  const stepper = (label: string, val: string, dec: string, inc: string) =>
    `<div class="row"><span class="lbl">${label}</span>${btn(dec, '&minus;')}<span class="val">${val}</span>${btn(inc, '+')}</div>`;

  /** Intersections (3 or more connected roads, or any control) as green rings, Road mode only. */
  function refreshSnapNodes(): void {
    const on = mode === 'road' && map.getZoom() >= SNAP_ZOOM;
    if (map.getLayer('snap-nodes')) map.setLayoutProperty('snap-nodes', 'visibility', on ? 'visible' : 'none');
    if (!on) return;
    const b = map.getBounds();
    const deg = new Map<number, Set<number>>();
    for (const e of editor.net.edges) {
      for (const [x, y] of [[e.from, e.to], [e.to, e.from]]) {
        let set = deg.get(x);
        if (!set) deg.set(x, (set = new Set()));
        set.add(y);
      }
    }
    const feats: any[] = [];
    for (const [id, set] of deg) {
      const n = editor.net.nodes.get(id);
      if (!n || !b.contains([n.lng, n.lat])) continue;
      if (set.size >= 3 || n.control !== 'none' || n.roundabout) feats.push({ type: 'Feature', properties: {}, geometry: { type: 'Point', coordinates: [n.lng, n.lat] } });
    }
    (map.getSource('snapnodes') as GeoJSONSource | undefined)?.setData({ type: 'FeatureCollection', features: feats });
  }

  function renderSheet(): void {
    const net = editor.net;
    let html = '';
    if (mode === 'road') {
      const st = kinds[0], en = kinds[kinds.length - 1];
      const warn = connectWarning(draft.length, st, kinds.length >= 2 ? en : undefined);
      const hint = map.getZoom() < SNAP_ZOOM ? 'Zoom in to connect to intersections' : '';
      const sum = `${road.lanes} lane${road.lanes > 1 ? 's' : ''}, ${road.speed} km/h, ${road.oneway ? 'one way' : 'two way'}, ${CLASSES[road.cls]}`;
      html = `<div class="guide">${roadGuideText(draft.length)}</div>` +
        (note && !draft.length ? `<div class="note">${note}</div>` : '') +
        (hint ? `<div class="hint">${hint}</div>` : '') +
        (warn ? `<div class="warn">${warn}</div>` : '') +
        `<details id="roadopts"${optsOpen ? ' open' : ''}><summary>Road options: ${sum}</summary>` +
        stepper('Lanes', String(road.lanes), 'lanes-', 'lanes+') +
        stepper('Speed km/h', String(road.speed), 'speed-', 'speed+') +
        `<div class="row">${btn('oneway', road.oneway ? 'One way' : 'Two way')}${btn('cls', CLASSES[road.cls])}</div></details>` +
        `<div class="row actions"><button data-a="undopt"${draft.length ? '' : ' disabled'}>Undo point</button>` +
        `<button data-a="done" class="primary"${draft.length >= 2 ? '' : ' disabled'}>${finishLabel(draft.length, st, kinds.length >= 2 ? en : undefined)}</button>` +
        `<button data-a="cancel">Cancel</button></div>`;
    } else if (mode === 'select') {
      const e = selEdge !== null ? net.edges[selEdge] : undefined;
      const pv = e && selEdge !== null ? previewSectionDelete(net, selEdge) : null;
      if (e && pv) {
        const sec = pv.section, len = `${Math.round(sec.lengthM)} m`;
        html = `<div class="title">${e.highway} road, ${len}, ${sec.lanes} lane${sec.lanes > 1 ? 's' : ''}</div>` +
          `<div class="row">${btn('delsec', `Delete this section<br><small>Between two intersections, ${len}</small>`)}</div>`;
        if (pv.stubCount) html += `<div class="row">${btn('stubs', `${stubsOn ? '&#10003; ' : ''}Also remove ${pv.stubCount} leftover dead-end bit${pv.stubCount > 1 ? 's' : ''} (${Math.round(pv.stubLengthM)} m)`, stubsOn)}</div>`;
        if (pv.splitsNetwork) html += `<div class="warn">This leaves part of the map cut off.</div>`;
        if (pv.keptDeadEnds.length) html += `<div class="hint">A longer dead-end road (${Math.round(Math.max(...pv.keptDeadEnds.map((k) => k.lengthM)))} m) would remain, so it is kept.</div>`;
        html += `<details id="wholeopts"${wholeOpen ? ' open' : ''}><summary>Whole road options</summary>` +
          stepper('Lanes (whole road)', String(e.lanes), 'rlanes-', 'rlanes+') +
          stepper('Speed km/h (whole road)', String(e.speedLimit), 'rspeed-', 'rspeed+') +
          `<div class="row">${btn('delete', 'Delete whole road (all of way ' + e.wayId + ')')}</div></details>`;
      } else html = (note ? `<div class="note">${note}</div>` : '') + `<div class="title">Tap a road to select it</div>`;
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
    refreshSnapNodes();
  }

  const changed = () => { h.onChange(); selEdge = null; renderSheet(); };
  const setMode = (m: Mode) => { mode = m; h.onMode?.(m); draft = []; kinds = []; cursor = null; note = ''; selEdge = null; selNode = null; renderSheet(); };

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
    else if (a === 'undopt') { draft.pop(); kinds.pop(); cursor = null; }
    else if (a === 'cancel') {
      if (!draft.length) return setMode('pan');
      draft = []; kinds = []; cursor = null;
    } else if (a === 'done') {
      if (draft.length >= 2) {
        note = addedText(kinds[0], kinds[kinds.length - 1]);
        kinds = []; cursor = null;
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
    } else if (a === 'stubs') stubsOn = !stubsOn;
    else if (a === 'delsec') {
      const pv = selEdge !== null ? previewSectionDelete(editor.net, selEdge) : null;
      if (pv) {
        const stubs = stubsOn && pv.stubCount > 0;
        editor.apply({ type: 'deleteSection', edgeIds: pv.section.edgeIds, pruneStubs: stubsOn });
        note = stubs ? `Removed the section and ${pv.stubCount} leftover dead-end bit${pv.stubCount > 1 ? 's' : ''}.` : 'Removed the section.';
        changed();
        return;
      }
    } else if (a === 'delete') {
      const e = wayEdge();
      if (e) { editor.apply({ type: 'deleteRoad', wayId: e.wayId }); note = 'Removed the whole road.'; changed(); return; }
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
  $('#undo').addEventListener('click', () => { if (editor.undo()) { note = ''; changed(); } });
  $('#redo').addEventListener('click', () => { if (editor.redo()) { note = ''; changed(); } });
  const scenMenu = $('#scenmenu'), scenBtn = $('#scenario');
  const toggleScen = (on: boolean) => { scenMenu.classList.toggle('open', on); scenBtn.classList.toggle('on', on); };
  scenBtn.addEventListener('click', () => toggleScen(!scenMenu.classList.contains('open')));
  const scen = (id: string, fn: () => void) => $(id).addEventListener('click', () => { toggleScen(false); fn(); });
  scen('#baseline', () => h.onBaseline());
  scen('#compare', () => h.onCompare());
  scen('#export', () => h.onExport());
  scen('#importjson', () => h.onImportFile());

  const snapAt = (p: LngLat): SnapResult => {
    const m = TAP_PX * metersPerPx(p[1]);
    return snapPoint(editor.net, p, Math.max(m, SNAP_NODE_M), Math.max(m, SNAP_EDGE_M));
  };
  const onMove = (ev: MapMouseEvent) => {
    if (mode !== 'road') return;
    cursor = snapAt([ev.lngLat.lng, ev.lngLat.lat]);
    drawDraft();
  };
  const onLeave = () => { if (cursor) { cursor = null; drawDraft(); } };
  const onKey = (ev: KeyboardEvent) => {
    if (mode !== 'road' || (ev.target as HTMLElement | null)?.closest?.('input,select,textarea')) return;
    if (ev.key === 'Escape') { draft = []; kinds = []; cursor = null; renderSheet(); }
    else if (ev.key === 'Enter' && draft.length >= 2) sheet.querySelector<HTMLButtonElement>('[data-a=done]')?.click();
  };
  sheet.addEventListener('toggle', (ev) => { const t = ev.target as HTMLElement; if (t.id === 'roadopts') optsOpen = (t as HTMLDetailsElement).open; else if (t.id === 'wholeopts') wholeOpen = (t as HTMLDetailsElement).open; }, true);
  document.addEventListener('keydown', onKey);
  map.on('mousemove', onMove);
  map.on('mouseout', onLeave);
  map.on('moveend', refreshSnapNodes);

  const onTap = (ev: MapMouseEvent) => {
    if (mode === 'pan') return;
    const p: LngLat = [ev.lngLat.lng, ev.lngLat.lat];
    const m = TAP_PX * metersPerPx(p[1]);
    if (mode === 'road') {
      const sn = snapAt(p);
      const last = draft[draft.length - 1];
      if (last && last[0] === sn.point[0] && last[1] === sn.point[1]) return;
      draft.push(sn.point);
      kinds.push(sn.kind);
      cursor = null;
      note = '';
    } else if (mode === 'select') {
      const hit = nearestEdge(editor.net, p, m);
      selEdge = hit ? hit.index : null;
      note = '';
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
    map.off('mousemove', onMove);
    map.off('mouseout', onLeave);
    map.off('moveend', refreshSnapNodes);
    document.removeEventListener('keydown', onKey);
    startMarker.remove();
    if (map.getLayer('snap-nodes')) map.setLayoutProperty('snap-nodes', 'visibility', 'none');
    (map.getSource('draft') as GeoJSONSource | undefined)?.setData(EMPTY);
    root.innerHTML = '';
    root.style.display = 'none';
  };
}
