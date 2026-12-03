import type { FlowPrediction } from '../sim/predict';
import type { Delta } from '../edit/scenario';
import { escapeHtml } from './crashtext';
import { ROUTE_COLORS } from '../map/flowpreview';

export type FlowCompare = 'prev' | 'orig';

export interface FlowState { enabled: boolean; compare: FlowCompare }
export const initialFlowState = (): FlowState => ({ enabled: true, compare: 'prev' });

export interface FlowHandlers {
  onToggle(enabled: boolean): void;
  onCompare(c: FlowCompare): void;
  onVerify(): void;
}

export const FLOW_ASSUMPTIONS = [
  'Trips: a few hundred (250 live, 400 by default) origin and destination pairs drawn with the same weights the simulation spawns from (traffic counts or road class, calibration, area edges). The same pairs are used before and after.',
  'Capacity is ASSUMED: 900 veh/h per lane, 600 per lane on approaches to stop signs and signals. Delay follows the standard BPR curve.',
  'Route choice is user-equilibrium-like: every driver knows the current travel times and picks the fastest route, with no driver differences. Flows are averaged over a few iterations, so the result is approximate.',
  'Trips start and end only at intersections of the network before the edit. A new road\'s own end points and any point where it joins the middle of an existing road never generate or attract trips.',
  'No induced demand: a better network does not create new trips. Total demand stays the same.',
  'Signals, turning delays and intersection queues are not modeled. Free-flow speeds are the speed limits.',
  'This is a quick estimate. Use Verify with simulation for the full microscopic run.',
];

const f0 = (v: number) => Math.round(v).toLocaleString('en-US');
const sec = (v: number) => (Math.abs(v) >= 90 ? `${(v / 60).toFixed(1)} min` : `${v.toFixed(0)} s`);

/** Plain text lines for the result card (no HTML). */
export function flowCardLines(p: FlowPrediction | null): string[] {
  if (!p) return ['Make an edit to see a prediction.'];
  const lines: string[] = [];
  if (p.odPairs === 0) return ['No routable trips were found in this area, so nothing can be predicted.'];
  if (p.newEdges.length) {
    lines.push(`About ${f0(p.vehOnNew)} veh/h (${(p.shareOnNew * 100).toFixed(0)}% of trips) would use the new road.`);
  } else if (p.removedEdges.length) {
    const carried = Math.max(0, ...p.removedEdges.map((id) => p.flowBefore[id] ?? 0));
    lines.push(Math.round(carried) > 0
      ? `This edit removes road. Before, it carried up to ${f0(carried)} veh/h in one direction, which now has to reroute.`
      : 'This edit removes road. No sampled trips used it, so no traffic has to reroute.');
  } else {
    lines.push('This edit adds no new road segment.');
  }
  if (p.newlyReachable) lines.push(`${p.newlyReachable} of ${p.odPairs} sampled trips become possible (no route before).`);
  if (p.newlyUnreachable) lines.push(`${p.newlyUnreachable} of ${p.odPairs} sampled trips lose their only route.`);
  const c = p.avgTripChangeSec;
  lines.push(Math.abs(c) < 0.5 ? 'Trip time per vehicle: no change.' : `Trip time per vehicle: ${c < 0 ? 'saves' : 'adds'} ${sec(Math.abs(c))} (${sec(p.avgTripSecBefore)} to ${sec(p.avgTripSecAfter)}).`);
  const vh = p.vehHoursSavedPerHour;
  if (Math.abs(vh) >= 0.05) lines.push(`Network: ${vh > 0 ? 'saves' : 'adds'} ${Math.abs(vh).toFixed(1)} vehicle hours per hour.`);
  lines.push(`${p.routesChanged} of ${p.odPairs} sampled routes diverted (${p.diverted.length} largest shown).`);
  if (p.busiest && p.busiest.vcBefore >= 0.5) {
    lines.push(`Busiest road: ${f0(p.busiest.flowBefore)} to ${f0(p.busiest.flowAfter)} veh/h (load ${(p.busiest.vcBefore * 100).toFixed(0)}% to ${(p.busiest.vcAfter * 100).toFixed(0)}% of assumed capacity).`);
  }
  if (p.method === 'free-flow') lines.push('Congestion did not settle, so routes use free-flow times only.');
  return lines;
}

/** Text for the simulation check, set beside the prediction. */
export function verifyLine(d: Delta, p: FlowPrediction | null): string {
  const sign = (v: number, digits: number) => (v >= 0 ? '+' : '') + v.toFixed(digits);
  let t = `Simulation (fixed seed, 5 min): avg speed ${sign(d.avgSpeedKmh, 1)} km/h, total delay ${sign(d.totalDelay / 60, 1)} min, trips ${sign(d.completed, 0)}.`;
  if (p) {
    const predicted = p.avgTripChangeSec < -0.5 ? 'faster trips' : p.avgTripChangeSec > 0.5 ? 'slower trips' : 'no trip time change';
    const simulated = d.totalDelay < -1 || d.avgSpeedKmh > 0.3 ? 'less delay' : d.totalDelay > 1 || d.avgSpeedKmh < -0.3 ? 'more delay' : 'little change';
    t += ` Prediction said ${predicted}, simulation shows ${simulated}.`;
  }
  return t;
}

/** Controls and result card for the flow prediction. */
export function initFlowPanel(root: HTMLElement, st: FlowState, h: FlowHandlers): {
  setResult(lines: string[], routes: number): void; setVerify(text: string): void; setBusy(on: boolean): void; hide(): void;
} {
  root.innerHTML = `
    <div class="frow">
      <button id="flowon" aria-label="Predict traffic"></button>
      <select id="flowcmp" aria-label="Compare prediction with">
        <option value="prev">vs previous edit</option><option value="orig">vs original import</option>
      </select>
    </div>
    <div id="flowcard"></div>
    <div id="flowlegend"></div>
    <div class="frow"><button id="flowverify">Verify with simulation</button></div>
    <div id="flowverifyout"></div>
    <details><summary>Assumptions</summary><ul>${FLOW_ASSUMPTIONS.map((a) => `<li>${escapeHtml(a)}</li>`).join('')}</ul></details>`;
  const q = <T extends HTMLElement>(id: string) => root.querySelector<T>('#' + id)!;
  const on = q('flowon'), cmp = q<HTMLSelectElement>('flowcmp'), card = q('flowcard'), legend = q('flowlegend');
  const verify = q<HTMLButtonElement>('flowverify'), out = q('flowverifyout');
  const sync = () => {
    on.textContent = st.enabled ? 'Predict traffic: on' : 'Predict traffic: off';
    on.style.opacity = st.enabled ? '1' : '0.6';
    cmp.value = st.compare;
    cmp.style.display = verify.style.display = st.enabled ? '' : 'none';
    if (!st.enabled) { card.textContent = ''; legend.innerHTML = ''; out.textContent = ''; }
  };
  sync();
  on.addEventListener('click', () => { st.enabled = !st.enabled; sync(); h.onToggle(st.enabled); });
  cmp.addEventListener('change', () => { st.compare = cmp.value as FlowCompare; out.textContent = ''; h.onCompare(st.compare); });
  verify.addEventListener('click', h.onVerify);
  return {
    setResult(lines, routes) {
      root.style.display = 'block';
      card.innerHTML = lines.map((l) => `<div>${escapeHtml(l)}</div>`).join('');
      legend.innerHTML = lines.length > 1
        ? `<small><i style="background:#ff5a1f"></i>more traffic <i style="background:#2d8cff"></i>less traffic <i style="background:#00e5ff"></i>new road` +
          (routes ? ` ${Array.from({ length: routes }, (_, i) => `<i style="background:${ROUTE_COLORS[i % ROUTE_COLORS.length]}"></i>${i + 1}`).join(' ')} diverted routes (ring = destination)` : '') + '</small>'
        : '';
      out.textContent = '';
    },
    setVerify(text) { out.textContent = text; },
    setBusy(b) { verify.disabled = b; verify.textContent = b ? 'Simulating...' : 'Verify with simulation'; },
    hide() { root.style.display = 'none'; },
  };
}
