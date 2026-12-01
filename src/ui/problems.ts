import type { ProblemNode } from '../sim/crashrisk';
import { describeEnvironment, type EnvironmentModel } from '../sim/environment';
import { escapeHtml } from './crashtext';

/** Colour for a node by its current-conditions multiplier: grey near 1, orange above 1.3, red above 2. */
export function multiplierColor(m: number): string {
  return m >= 2 ? '#e74c3c' : m >= 1.3 ? '#ff9f1a' : m < 0.8 ? '#4caf50' : '#9aa0a6';
}

const f1 = (v: number) => v.toFixed(v < 10 ? 2 : 1);

/** HTML for the problem intersection list. All text is escaped. */
export function problemsHtml(list: ProblemNode[]): string {
  if (!list.length) return '<div class="muted">Load crashes to rank intersections.</div>';
  return list.map((p, i) =>
    `<div class="prob" data-i="${i}"><span class="dot" style="background:${multiplierColor(p.multiplier)}"></span>` +
    `<span class="pt"><b>${p.problematic ? 'Problem: ' : ''}${escapeHtml(p.control)}</b> ${p.crashes} crashes, ` +
    `${f1(p.currentPerYear)}/yr now (x${p.multiplier.toFixed(2)})<br><small>${escapeHtml(p.reasons.join(', '))}</small></span></div>`).join('');
}

/** HTML table of every environment figure tagged measured or assumed. */
export function environmentTableHtml(model: EnvironmentModel): string {
  const sections = describeEnvironment(model).filter((s) => s.title !== 'Assumed hourly traffic volume');
  return sections.map((s) =>
    `<div class="etitle">${escapeHtml(s.title)}</div>` +
    s.rows.map((r) => `<div class="erow"><span>${escapeHtml(r.label)}</span><span>${f1(r.value)} ${escapeHtml(r.unit)} <i class="tag ${r.tag}">${r.tag}</i></span></div>`).join('')).join('');
}

/** Problem intersections panel: top list that pans the map on tap, and the measured versus assumed table. */
export function initProblems(root: HTMLElement, onPick: (p: ProblemNode) => void): { update(list: ProblemNode[], model: EnvironmentModel | null): void; hide(): void } {
  root.innerHTML = `<details id="probd"><summary>Problem intersections</summary><div id="problist"></div>
    <details id="envd"><summary>Assumed vs measured</summary><div id="envtable"></div></details></details>`;
  const listEl = root.querySelector<HTMLElement>('#problist')!, tableEl = root.querySelector<HTMLElement>('#envtable')!;
  const envd = root.querySelector<HTMLDetailsElement>('#envd')!;
  let current: ProblemNode[] = [];
  let shownModel: EnvironmentModel | null = null;
  listEl.addEventListener('click', (e) => {
    const row = (e.target as HTMLElement).closest<HTMLElement>('.prob');
    const p = row ? current[Number(row.dataset.i)] : undefined;
    if (p) onPick(p);
  });
  let modelNow: EnvironmentModel | null = null;
  envd.addEventListener('toggle', () => { if (envd.open && modelNow) { tableEl.innerHTML = environmentTableHtml(modelNow); shownModel = modelNow; } });
  return {
    update(list, model) {
      modelNow = model;
      current = list;
      root.style.display = 'block';
      listEl.innerHTML = problemsHtml(list);
      if (model && model !== shownModel && envd.open) { tableEl.innerHTML = environmentTableHtml(model); shownModel = model; }
      if (model && !envd.open) shownModel = null;
    },
    hide() { root.style.display = 'none'; current = []; },
  };
}
