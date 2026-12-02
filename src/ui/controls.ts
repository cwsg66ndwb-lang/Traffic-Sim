import type { Sim } from '../sim/sim';
import type { OverlayMode } from '../map/overlay';
import { CRASH_SCALES, crashStatsText } from './crashtext';
import { formatClock, type Weather } from '../sim/environment';

export interface ControlHandlers {
  onOverlay(mode: OverlayMode): void;
  onToggleVehicles(show: boolean): void;
  /** DOT counts actions from the Counts row. */
  onCounts?(action: CountsAction): void;
  /** Crash data actions from the Crashes row. */
  onCrashes?(action: CrashAction): void;
  onCrashScale?(scale: number): void;
  /** Modeled crashes per year for the current network, or null when no crash data is loaded. */
  crashesPerYear?(): number | null;
  /** Time or weather settings changed, or the clock moved (called about once a second while running). */
  onEnvironment?(): void;
}

export type CountsAction = 'tdot' | 'file' | 'calibrate' | 'clear';
export type CrashAction = 'tdot' | 'file' | 'markers' | 'clear';

const SPEEDS = [1, 2, 4, 8, 16, 32];

/** Control settings that survive a sim rebuild (for example after an edit). */
export interface ControlState { paused: boolean; speedIndex: number; level: number; mode: OverlayMode; showVehicles: boolean; showCounts: boolean; showCrashes: boolean; showCrashMarkers: boolean; crashScaleIndex: number; showEnv: boolean; showMore: boolean; clockHour: number; scenarioHour: number; weather: Weather | 'auto'; timeVolume: boolean; riskEffects: boolean }
export const initialControlState = (): ControlState => ({ paused: true, speedIndex: 0, level: 1, mode: 'congestion', showVehicles: true, showCounts: false, showCrashes: false, showCrashMarkers: true, crashScaleIndex: 0, showEnv: false, showMore: false, clockHour: 12, scenarioHour: 12, weather: 'clear', timeVolume: false, riskEffects: true });

/** Touch-friendly simulation control panel and stats readout. */
export function initControls(root: HTMLElement, sim: Sim, h: ControlHandlers, st: ControlState = initialControlState()): { updateStats(): void } {
  root.innerHTML = `
    <div class="row transport">
      <button id="play" aria-label="Play or pause">&#9654;</button>
      <button id="speed" aria-label="Simulation speed">1x</button>
      <button id="reset" aria-label="Reset">&#8634;</button>
      <button id="layers" aria-label="Layers and settings">Layers</button>
    </div>
    <div id="stats" class="stats"></div>
    <div id="more">
    <div class="row">
      <button id="overlay" aria-label="Overlay">Congestion</button>
      <button id="veh" aria-label="Toggle vehicles">Cars</button>
      <button id="counts" aria-label="Traffic counts">Counts</button>
      <button id="crashes" aria-label="Crashes">Crashes</button>
      <button id="env" aria-label="Time and weather">Time</button>
    </div>
    <div id="envrow">
      <div class="row">
        <span id="clockv" class="clockv"></span>
        <input id="clock" type="range" min="0" max="23.75" step="0.25" aria-label="Clock time" />
      </div>
      <div class="row">
        <select id="weather" aria-label="Weather">
          <option value="clear">Clear</option><option value="cloudy">Cloudy</option><option value="rain">Rain</option>
          <option value="snow">Snow</option><option value="fog">Fog</option><option value="auto">Auto (random spells)</option>
        </select>
        <button id="timevol" aria-label="Time of day affects traffic volume">Day traffic</button>
        <button id="risk" aria-label="Time and weather affect crash risk">Risk effects</button>
      </div>
    </div>
    <div class="row" id="countsrow">
      <button data-counts="tdot">Load TDOT counts</button>
      <button data-counts="file">File</button>
      <button data-counts="calibrate">Calibrate</button>
      <button data-counts="clear">Clear</button>
    </div>
    <div class="row" id="crashesrow">
      <button data-crashes="tdot">Load TDOT crashes</button>
      <button data-crashes="file">File</button>
      <button data-crashes="markers" id="crashmarkers">Markers</button>
      <button id="crashscale" aria-label="Crash frequency">Freq 1x</button>
      <button data-crashes="clear">Clear</button>
    </div>
    <label class="row">Traffic <input id="level" type="range" min="0" max="3" step="0.1" value="1" /><span id="levelv">1.0x</span></label>
    <div id="stats2" class="stats"></div>
    </div>`;
  const $ = <T extends HTMLElement>(id: string) => root.querySelector<T>('#' + id)!;
  const play = $('play'), speed = $('speed'), overlay = $('overlay'), veh = $('veh');
  const level = $<HTMLInputElement>('level');
  const clockEl = $<HTMLInputElement>('clock'), weatherEl = $<HTMLSelectElement>('weather');
  const more = $('more'), layers = $('layers');
  const syncMore = () => { more.classList.toggle('open', st.showMore); layers.classList.toggle('on', st.showMore); };
  syncMore();
  layers.addEventListener('click', () => { st.showMore = !st.showMore; syncMore(); });
  const envRow = $('envrow'), timeVol = $('timevol'), risk = $('risk');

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
  const crashesRow = $('crashesrow'), crashScale = $('crashscale'), crashMarkers = $('crashmarkers');
  const syncCrashes = () => { crashesRow.style.display = st.showCrashes ? 'flex' : 'none'; };
  const scale = () => CRASH_SCALES[st.crashScaleIndex] ?? 1;
  const syncScale = () => { crashScale.textContent = `Freq ${scale()}x`; if (sim.crashModel) sim.setCrashFrequency(scale()); };
  const syncMarkers = () => { crashMarkers.style.opacity = st.showCrashMarkers ? '1' : '0.5'; };
  syncCrashes(); syncScale(); syncMarkers();
  $('crashes').addEventListener('click', () => { st.showCrashes = !st.showCrashes; syncCrashes(); });
  crashesRow.querySelectorAll<HTMLButtonElement>('button[data-crashes]').forEach((b) => {
    b.addEventListener('click', () => {
      const a = b.dataset.crashes as CrashAction;
      if (a === 'markers') { st.showCrashMarkers = !st.showCrashMarkers; syncMarkers(); }
      h.onCrashes?.(a);
    });
  });
  crashScale.addEventListener('click', () => {
    st.crashScaleIndex = (st.crashScaleIndex + 1) % CRASH_SCALES.length;
    syncScale(); h.onCrashScale?.(scale()); updateStats();
  });
  // Time and weather. The settings live in ControlState, the sim holds the Environment object.
  const syncEnvButtons = () => {
    envRow.style.display = st.showEnv ? 'block' : 'none';
    timeVol.style.opacity = st.timeVolume ? '1' : '0.5';
    risk.style.opacity = st.riskEffects ? '1' : '0.5';
  };
  const applyEnv = () => {
    const env = sim.environment;
    if (!env) return;
    env.startHour = st.clockHour; env.weather = st.weather; env.timeVolume = st.timeVolume; env.riskEffects = st.riskEffects;
    sim.setClockStart(st.clockHour);
  };
  weatherEl.value = st.weather;
  clockEl.value = String(Math.floor(st.clockHour * 4) / 4);
  syncEnvButtons(); applyEnv();
  $('env').addEventListener('click', () => { st.showEnv = !st.showEnv; syncEnvButtons(); });
  clockEl.addEventListener('input', () => {
    // The slider sets the clock now. The start hour kept in ControlState is that hour minus elapsed sim time.
    const hr = parseFloat(clockEl.value);
    st.clockHour = (((hr - sim.t / 3600) % 24) + 24) % 24;
    st.scenarioHour = hr; // Baseline and Compare always start at the hour the user chose
    applyEnv(); updateStats(); h.onEnvironment?.();
  });
  weatherEl.addEventListener('change', () => { st.weather = weatherEl.value as Weather | 'auto'; applyEnv(); updateStats(); h.onEnvironment?.(); });
  timeVol.addEventListener('click', () => { st.timeVolume = !st.timeVolume; syncEnvButtons(); applyEnv(); h.onEnvironment?.(); });
  risk.addEventListener('click', () => { st.riskEffects = !st.riskEffects; syncEnvButtons(); applyEnv(); updateStats(); h.onEnvironment?.(); });
  level.addEventListener('input', () => { const l = parseFloat(level.value); sim.setLevel(l); st.level = l; $('levelv').textContent = `${l.toFixed(1)}x`; });

  function updateStats(): void {
    const env = sim.environment;
    if (env) {
      const hour = (sim.clock / 3600) % 24;
      $('clockv').textContent = `${formatClock(hour)} ${env.weatherAt(sim.clock)}`;
      if (document.activeElement !== clockEl) clockEl.value = String(Math.floor(hour * 4) / 4);
    }
    const s = sim.stats();
    $('stats').innerHTML = `<span>Vehicles ${s.vehicles}</span><span>Avg ${s.avgSpeedKmh.toFixed(0)} km/h</span><span>Delay ${s.avgDelay.toFixed(0)} s</span>`;
    $('stats2').innerHTML = `<span>Trips ${s.completed}</span>`;
    if (sim.crashModel) {
      const lines = crashStatsText(sim.crashStats(), h.crashesPerYear?.() ?? null, sim.crashFrequency);
      $('stats2').innerHTML += lines.map((l) => `<span>${l}</span>`).join('');
    }
  }
  updateStats();
  return { updateStats };
}
