import type { Sim } from '../sim/sim';
import type { OverlayMode } from '../map/overlay';

export interface ControlHandlers {
  onOverlay(mode: OverlayMode): void;
  onToggleVehicles(show: boolean): void;
}

const SPEEDS = [1, 2, 4, 8];

/** Touch-friendly simulation control panel and stats readout. */
export function initControls(root: HTMLElement, sim: Sim, h: ControlHandlers): { updateStats(): void } {
  root.innerHTML = `
    <div class="row">
      <button id="play" aria-label="Play or pause">&#9654;</button>
      <button id="speed" aria-label="Simulation speed">1x</button>
      <button id="reset" aria-label="Reset">&#8634;</button>
      <button id="overlay" aria-label="Overlay">Congestion</button>
      <button id="veh" aria-label="Toggle vehicles">Cars</button>
    </div>
    <label class="row">Traffic <input id="level" type="range" min="0" max="3" step="0.1" value="1" /><span id="levelv">1.0x</span></label>
    <div id="stats" class="stats"></div>`;
  const $ = <T extends HTMLElement>(id: string) => root.querySelector<T>('#' + id)!;
  const play = $('play'), speed = $('speed'), overlay = $('overlay'), veh = $('veh');
  const level = $<HTMLInputElement>('level');
  let mode: OverlayMode = 'congestion';
  let showVeh = true;
  let si = 0;

  const syncPlay = () => { play.innerHTML = sim.paused ? '&#9654;' : '&#10074;&#10074;'; };
  sim.setPaused(true);
  syncPlay();
  play.addEventListener('click', () => { sim.setPaused(!sim.paused); syncPlay(); });
  speed.addEventListener('click', () => { si = (si + 1) % SPEEDS.length; sim.setSpeed(SPEEDS[si]); speed.textContent = `${SPEEDS[si]}x`; });
  $('reset').addEventListener('click', () => { sim.reset(); sim.setPaused(true); syncPlay(); updateStats(); });
  overlay.addEventListener('click', () => {
    mode = mode === 'congestion' ? 'volume' : 'congestion';
    overlay.textContent = mode === 'congestion' ? 'Congestion' : 'Volume';
    h.onOverlay(mode);
  });
  veh.addEventListener('click', () => { showVeh = !showVeh; veh.style.opacity = showVeh ? '1' : '0.5'; h.onToggleVehicles(showVeh); });
  level.addEventListener('input', () => { const l = parseFloat(level.value); sim.setLevel(l); $('levelv').textContent = `${l.toFixed(1)}x`; });

  function updateStats(): void {
    const s = sim.stats();
    $('stats').innerHTML =
      `<span>Vehicles ${s.vehicles}</span><span>Avg ${s.avgSpeedKmh.toFixed(0)} km/h</span>` +
      `<span>Delay ${s.avgDelay.toFixed(0)} s</span><span>Trips ${s.completed}</span>`;
  }
  updateStats();
  return { updateStats };
}
