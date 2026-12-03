/** Insights panel: tabbed container for the flow prediction (#flow), problem intersections (#problems) and the rough cost estimate (#cost). */
type Tab = 'flow' | 'problems' | 'cost';

const EMPTY: Record<Tab, string> = {
  flow: 'Add or change a road to see how traffic would shift. Results appear here.',
  problems: 'Open Layers, tap Crashes, then Load TDOT crashes (or File) to rank problem intersections.',
  cost: 'Import roads, then add a road, a signal or a roundabout, or delete a road, to see a rough cost estimate.',
};

export function initPanel(): { open(tab?: Tab): void; close(): void } {
  const $ = <T extends HTMLElement>(sel: string) => document.querySelector<T>(sel)!;
  const panel = $('#panel'), toggle = $('#insights'), empty = $('#panelempty');
  const roots: Record<Tab, HTMLElement> = { flow: $('#flow'), problems: $('#problems'), cost: $('#cost') };
  const tabBtn: Record<Tab, HTMLElement> = { flow: $('#panel [data-tab=flow]'), problems: $('#panel [data-tab=problems]'), cost: $('#panel [data-tab=cost]') };
  const dots: Record<Tab, boolean> = { flow: false, problems: false, cost: false };
  let tab: Tab = 'flow';
  const isOpen = () => panel.classList.contains('open');

  const render = () => {
    panel.dataset.tab = tab;
    panel.classList.toggle('open', isOpen());
    (Object.keys(tabBtn) as Tab[]).forEach((t) => {
      tabBtn[t].classList.toggle('on', t === tab);
      tabBtn[t].classList.toggle('new', dots[t]);
    });
    toggle.classList.toggle('new', dots.flow || dots.problems);
    toggle.classList.toggle('on', isOpen());
    const hasContent = roots[tab].style.display === 'block';
    empty.textContent = hasContent ? '' : EMPTY[tab];
    empty.style.display = hasContent ? 'none' : 'block';
  };
  const mark = (t: Tab) => { if (!(isOpen() && tab === t)) dots[t] = true; render(); };
  const setOpen = (on: boolean) => { panel.classList.toggle('open', on); if (on) dots[tab] = false; render(); };

  // Panel modules show and hide their roots with inline styles, so watch for new results instead of auto-opening.
  new MutationObserver(() => mark('flow')).observe($('#flowcard'), { childList: true });
  let probVisible = false;
  new MutationObserver(() => {
    const v = roots.problems.style.display === 'block';
    if (v && !probVisible) mark('problems'); else render();
    probVisible = v;
  }).observe(roots.problems, { attributes: true, attributeFilter: ['style'] });
  new MutationObserver(render).observe(roots.cost, { attributes: true, attributeFilter: ['style'] });
  new MutationObserver(render).observe(roots.flow, { attributes: true, attributeFilter: ['style'] });

  toggle.addEventListener('click', () => setOpen(!isOpen()));
  $('#panelclose').addEventListener('click', () => setOpen(false));
  (Object.keys(tabBtn) as Tab[]).forEach((t) => tabBtn[t].addEventListener('click', () => { tab = t; dots[t] = false; render(); }));

  // The bottom sheet sits above the dock, whose height changes as rows open and close.
  const dock = $('#dock');
  const sizeDock = () => document.documentElement.style.setProperty('--dockh', `${dock.offsetHeight}px`);
  if (typeof ResizeObserver !== 'undefined') new ResizeObserver(sizeDock).observe(dock);
  sizeDock();
  render();
  return { open(t) { if (t) tab = t; setOpen(true); }, close() { setOpen(false); } };
}
