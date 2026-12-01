import type { Sim } from '../sim/sim';
import type { OverlayMode } from '../map/overlay';

export interface ControlHandlers {
  onOverlay(mode: OverlayMode): void;
  onToggleVehicles(show: boolean): void;
  /** DOT counts actions from the Counts row. */
  onCounts?(action: CountsAction): void;
}

export type CountsAction = 'tdot' | 'file' | 'calibrate' | 'clear';

const SPEEDS = [1, 2, 4, 8];

/** Control settings that survive a sim rebuild (for example after an edit). */
export interface ControlState { paused: boolean; speedIndex: number; level: number; mode: OverlayMode; showVehicles: boolean; showCounts: boolean }
export const initialControlState = (): ControlState => ({ paused: true, speedIndex: 0, level: 1, mode: 'congestion', showVehicles: true, showCounts: false });

/** Touch-friendly simulation control panel and stats readout. */
export function initControls(root: HTMLElement, sim: Sim, h: ControlHandlers, st: ControlState = initialControlState()): { updateStats(): void } {
  root.innerHTML = `
    <div class="row">
      <button id="play" aria-label="Play or pause">&#9654;</button>
      <button id="speed" aria-label="Simulation speed">1x</button>
      <button id="reset" aria-label="Reset">&#8634;</button>
      <button id="overlay" aria-label="Overlay">Congestion</button>
      <button id="veh" aria-label="Toggle vehicles">Cars</button>
      <button id="counts" aria-label="Traffic counts">Counts</button>
    </div>
    <div class="row" id="countsrow">
      <button data-counts="tdot">Load TDOT counts</button>
      <button data-counts="file">File</button>
      <button data-counts="calibrate">Calibrate</button>
      <button data-counts="clear">Clear</button>
    </div>
    <label class="row">Traffic <input id="level" type="range" min="0" max="3" step="0.1" value="1" /><span id="levelv">1.0x</span></label>
    <div id="stats" class="stats"></div>`;
  const $ = <T extends HTMLElement>(id: string) => root.querySelector<T>('#' + id)!;
  const play = $('play'), speed = $('speed'), overlay = $('overlay'), veh = $('veh');
  const level = $<HTMLInputElement>('level');

  const syncPlay = () => { play.innerHTML = sim.paused ? '&#9654;' : '&#10074;&#10074;'; };
  sim.setPaused(st.paused);
  sim.setSpeed(SPEEDS[st.speedIndex]);
  sim.setLevel(st.level);
  speed.textContent = `${SPEEDS[st.speedIndex]}x`;
  level.value = String(st.level);
  $('levelv').textContent = `${st.level.toFixed(1)}x`;
  overlay.textContent = st.mode === 'congestion' ? 'Congestion' : 'Sim veh/h';
  veh.style.opacity = st.showVehicles ? '1' : '0.5';
  h.onOverlay(st.mode);
  h.onToggleVehicles(st.showVehicles);
  syncPlay();
  play.addEventListener('click', () => { sim.setPaused(!sim.paused); st.paused = sim.paused; syncPlay(); });
  speed.addEventListener('click', () => { st.speedIndex = (st.speedIndex + 1) % SPEEDS.length; sim.setSpeed(SPEEDS[st.speedIndex]); speed.textContent = `${SPEEDS[st.speedIndex]}x`; });
  $('reset').addEventListener('click', () => { sim.reset(); sim.setPaused(true); st.paused = true; syncPlay(); updateStats(); });
  overlay.addEventListener('click', () => {
    st.mode = st.mode === 'congestion' ? 'volume' : 'congestion';
    overlay.textContent = st.mode === 'congestion' ? 'Congestion' : 'Sim veh/h';
    h.onOverlay(st.mode);
  });
  veh.addEventListener('click', () => { st.showVehicles = !st.showVehicles; veh.style.opacity = st.showVehicles ? '1' : '0.5'; h.onToggleVehicles(st.showVehicles); });
  const countsRow = $('countsrow');
  const syncCounts = () => { countsRow.style.display = st.showCounts ? 'flex' : 'none'; };
  syncCounts();
  $('counts').addEventListener('click', () => { st.showCounts = !st.showCounts; syncCounts(); });
  countsRow.querySelectorAll<HTMLButtonElement>('button[data-counts]').forEach((b) => {
    b.addEventListener('click', () => h.onCounts?.(b.dataset.counts as CountsAction));
  });
  level.addEventListener('input', () => { const l = parseFloat(level.value); sim.setLevel(l); st.level = l; $('levelv').textContent = `${l.toFixed(1)}x`; });

  function updateStats(): void {
    const s = sim.stats();
    $('stats').innerHTML =
      `<span>Vehicles ${s.vehicles}</span><span>Avg ${s.avgSpeedKmh.toFixed(0)} km/h</span>` +
      `<span>Delay ${s.avgDelay.toFixed(0)} s</span><span>Trips ${s.completed}</span>`;
  }
  updateStats();
  return { updateStats };
}
