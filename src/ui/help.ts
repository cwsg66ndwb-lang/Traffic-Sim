export const HELP_KEY = 'traffic-sim-help-seen';

const STEPS = [
  ['Import roads', 'Zoom to a neighborhood and tap Import to load its roads from OpenStreetMap.'],
  ['Press play', 'Use the controls at the bottom to start the simulation and watch the traffic.'],
  ['Build with the Road tool', 'Tap Road, then tap points on the map and press Finish road.'],
  ['Remove a road', 'Tap Select, tap a road and press Delete this section to remove just the stretch between two intersections. Undo brings it back.'],
  ['Insights', 'Open Insights for the traffic flow prediction, problem intersections and a rough Cost estimate of your edits.'],
];

export const HELP_HTML = `<div id="helpcard" role="dialog" aria-modal="true" aria-labelledby="helptitle">
<h2 id="helptitle">Welcome to Traffic Sim</h2>
<ol>${STEPS.map(([t, d]) => `<li><b>${t}.</b> ${d}</li>`).join('')}</ol>
<h3>How to connect roads</h3>
<p>In Road mode, green rings mark intersections. Tap a green ring or an existing road for the first and last point and the new road joins it. Points that are not on a road stay orange and the road will not be connected.</p>
<button id="helpclose">Got it</button>
</div>`;

/** Shows the help overlay once (remembered in storage) and reopens it from the '?' button. */
export function initHelp(button: HTMLElement, storage: Pick<Storage, 'getItem' | 'setItem'>): { open(): void; close(): void } {
  const el = document.createElement('div');
  el.id = 'help';
  el.hidden = true;
  el.innerHTML = HELP_HTML;
  document.body.appendChild(el);
  const close = () => {
    el.hidden = true;
    try { storage.setItem(HELP_KEY, '1'); } catch { /* storage blocked */ }
    button.focus();
  };
  const open = () => { el.hidden = false; el.querySelector<HTMLButtonElement>('#helpclose')!.focus(); };
  el.querySelector('#helpclose')!.addEventListener('click', close);
  el.addEventListener('click', (ev) => { if (ev.target === el) close(); });
  document.addEventListener('keydown', (ev) => { if (ev.key === 'Escape' && !el.hidden) close(); });
  button.addEventListener('click', open);
  let seen = false;
  try { seen = storage.getItem(HELP_KEY) === '1'; } catch { /* storage blocked */ }
  if (!seen) open();
  return { open, close };
}
