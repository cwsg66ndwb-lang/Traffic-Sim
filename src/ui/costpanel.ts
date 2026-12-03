import { DEFAULT_UNITS, UNIT_INFO, UNIT_KEYS, loadUnits, saveUnits, type Estimate, type Units, type UnitKey } from '../cost/estimate';
import { escapeHtml } from './crashtext';

export const COST_BANNER = 'Rough planning-level estimate, not a quote. Unit costs are placeholder assumptions.';

export type StructureStatus = 'none' | 'unchecked' | 'busy' | 'checked' | 'stale' | 'error';
export interface CostContext { status: StructureStatus; message?: string; canCheck: boolean }

export interface CostHandlers {
  onCheck(): void;
  /** Called after a unit cost changes. The caller recomputes and calls show() again. */
  onUnits(u: Units): void;
}

const usd = (v: number) => '$' + Math.round(v).toLocaleString('en-US');
const compact = (v: number) => (Math.abs(v) >= 1e6 ? `$${(v / 1e6).toFixed(2)}M` : usd(v));
const qtyText = (q: number, unit: string) => `${q >= 100 ? Math.round(q).toLocaleString('en-US') : q.toFixed(q >= 10 ? 1 : 2).replace(/\.?0+$/, '')} ${unit}`;

const STATUS_TEXT: Record<StructureStatus, string> = {
  none: 'Add a road to check for buildings, water and rail along it.',
  unchecked: 'Buildings, water and rail along the new roads have not been checked. The estimate excludes them.',
  busy: 'Checking buildings, water and rail...',
  checked: 'Buildings, water and rail along the new roads are included.',
  stale: 'Roads changed since the last structure check. The estimate excludes structures until you check again.',
  error: 'Structure check failed. The estimate excludes structures.',
};

export function initCostPanel(root: HTMLElement, h: CostHandlers): {
  units(): Units; show(e: Estimate | null, ctx: CostContext): void; hide(): void;
} {
  let units = loadUnits(localStorage);
  root.innerHTML = `
    <div id="costbanner"><b>${escapeHtml(COST_BANNER)}</b></div>
    <div class="crow"><button id="costcheck">Check buildings, water and rail</button></div>
    <div id="coststatus"></div>
    <div id="costout"></div>
    <details id="costunits"><summary>Unit costs (editable placeholders)</summary>
      <div id="costinputs"></div>
      <div class="crow"><button id="costreset">Reset to defaults</button></div>
    </details>
    <details id="costassume"><summary>Assumptions</summary><ul id="costalist"></ul></details>`;
  const q = <T extends HTMLElement>(id: string) => root.querySelector<T>('#' + id)!;
  const check = q<HTMLButtonElement>('costcheck'), statusEl = q('coststatus'), out = q('costout'), inputs = q('costinputs');

  const fields = new Map<UnitKey, HTMLInputElement>();
  inputs.innerHTML = UNIT_KEYS.map((k) => `<label class="cu"><span>${escapeHtml(UNIT_INFO[k].label)} <small>${escapeHtml(UNIT_INFO[k].unit)}</small></span>
      <input type="number" inputmode="decimal" min="0" step="any" data-k="${k}" aria-label="${escapeHtml(UNIT_INFO[k].label)} ${escapeHtml(UNIT_INFO[k].unit)}"><small class="cn">${escapeHtml(UNIT_INFO[k].note)}</small></label>`).join('');
  inputs.querySelectorAll<HTMLInputElement>('input').forEach((el) => {
    const k = el.dataset.k as UnitKey;
    fields.set(k, el);
    el.addEventListener('input', () => {
      const v = el.valueAsNumber;
      if (!Number.isFinite(v) || v < 0) return;
      units = { ...units, [k]: v };
      saveUnits(localStorage, units);
      h.onUnits(units);
    });
  });
  const fill = () => fields.forEach((el, k) => { el.value = String(units[k]); });
  fill();
  q('costreset').addEventListener('click', () => { units = { ...DEFAULT_UNITS }; saveUnits(localStorage, units); fill(); h.onUnits(units); });
  check.addEventListener('click', h.onCheck);

  return {
    units: () => units,
    show(e, ctx) {
      root.style.display = 'block';
      check.disabled = !ctx.canCheck || ctx.status === 'busy';
      check.textContent = ctx.status === 'error' ? 'Retry structure check' : ctx.status === 'busy' ? 'Checking...' : 'Check buildings, water and rail';
      statusEl.className = ctx.status === 'checked' ? 'ok' : ctx.status === 'none' ? '' : 'warn';
      statusEl.textContent = (ctx.message ? ctx.message + ' ' : '') + STATUS_TEXT[ctx.status];
      if (!e || (!e.items.length && !e.warnings.length)) {
        out.innerHTML = '<div class="muted">Nothing to estimate yet. Add a road, a signal or a roundabout, or delete a road.</div>';
        q('costalist').innerHTML = '';
        return;
      }
      const rows = e.items.map((i) => `<tr><td>${escapeHtml(i.label)}<small>${escapeHtml(i.basis)}</small></td><td class="r">${escapeHtml(qtyText(i.qty, i.unit))}</td><td class="r">${usd(i.unitCost)}</td><td class="r">${usd(i.cost)}</td></tr>`).join('');
      const maint = e.maintenanceDelta === 0 ? 'no change' : `${e.maintenanceDelta > 0 ? '+' : '-'}${usd(Math.abs(e.maintenanceDelta))} per year`;
      out.innerHTML = `
        <div id="costtotal">About ${compact(e.total)}</div>
        <div class="muted">${escapeHtml(e.rangeNote)}. Rough, early-stage figures only.</div>
        <table><thead><tr><th>Item</th><th class="r">Qty</th><th class="r">Unit cost</th><th class="r">Cost</th></tr></thead><tbody>${rows}
        <tr class="sub"><td colspan="3">Subtotal</td><td class="r">${usd(e.subtotal)}</td></tr>
        <tr><td colspan="3">Design, utilities, oversight (${e.designPct}%)</td><td class="r">${usd(e.designCost)}</td></tr>
        <tr><td colspan="3">Contingency (${e.contingencyPct}%)</td><td class="r">${usd(e.contingencyCost)}</td></tr>
        <tr class="sub"><td colspan="3">Total</td><td class="r">${usd(e.total)}</td></tr></tbody></table>
        ${e.removedLaneMiles > 0 ? `<div class="crem">Removed road: ${Math.round(e.removedLengthM)} m deleted. Maintenance saved ${usd(e.maintenanceSaved)} per year.</div>` : ''}
        <div class="crem">Annual maintenance change: ${maint} (added ${usd(e.maintenanceAdded)}, saved ${usd(e.maintenanceSaved)}).</div>
        ${e.warnings.map((w) => `<div class="cwarn">${escapeHtml(w)}</div>`).join('')}`;
      q('costalist').innerHTML = e.assumptions.map((a) => `<li>${escapeHtml(a)}</li>`).join('');
    },
    hide() { root.style.display = 'none'; },
  };
}
