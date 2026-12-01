import type { Network } from '../data/network';
import type { CrashRecord, Severity } from '../data/crashes';
import type { CrashStats } from '../sim/incidents';
import { cmfForNodeChange, cmfForSpeedChange, nodeKey } from '../sim/crashrisk';

/** Frequency multipliers the Frequency button cycles through. 1 is the real modeled rate. */
export const CRASH_SCALES = [1, 10, 100, 1000];

export const SEVERITY_LABEL: Record<Severity, string> = {
  pdo: 'Property damage', possible: 'Possible injury', minor: 'Minor injury', serious: 'Serious injury', fatal: 'Fatal',
};

/** Escape text for interpolation into HTML (popups). */
export function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
}

const pad = (n: number) => String(n).padStart(2, '0');

/** HTML for a historical crash marker popup. All record text is escaped. */
export function crashPopupHtml(c: { severity: string; date?: number | null; time?: number | null; manner?: string | null }): string {
  const sev = SEVERITY_LABEL[c.severity as Severity] ?? c.severity;
  const lines = [`<b>${escapeHtml(sev)}</b>`];
  if (typeof c.date === 'number' && Number.isFinite(c.date)) {
    const d = new Date(c.date);
    let when = `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
    if (typeof c.time === 'number' && Number.isFinite(c.time)) when += ` ${pad(Math.floor(c.time / 60))}:${pad(c.time % 60)}`;
    lines.push(escapeHtml(when));
  }
  if (c.manner) lines.push(escapeHtml(String(c.manner)));
  return lines.join('<br>');
}

/** GeoJSON for the history layer. */
export function crashesToGeoJSON(records: CrashRecord[]) {
  return {
    type: 'FeatureCollection' as const,
    features: records.map((c) => ({
      type: 'Feature' as const,
      geometry: { type: 'Point' as const, coordinates: [c.lng, c.lat] },
      properties: { severity: c.severity, date: c.date ?? null, time: c.time ?? null, manner: c.manner ?? null },
    })),
  };
}

/** GeoJSON for the active incidents (not yet cleared). */
export function incidentsToGeoJSON(log: CrashStats['log']) {
  return {
    type: 'FeatureCollection' as const,
    features: log.filter((e) => !e.cleared).map((e) => ({
      type: 'Feature' as const,
      geometry: { type: 'Point' as const, coordinates: [e.lngLat[0], e.lngLat[1]] },
      properties: { severity: e.severity, id: e.id },
    })),
  };
}

/** Crash readouts appended to the stats panel. */
export function crashStatsText(s: CrashStats, perYear: number | null, scale: number): string[] {
  const out: string[] = [];
  if (perYear !== null) out.push(`Crashes/yr (model) ${perYear.toFixed(perYear < 10 ? 1 : 0)}`);
  out.push(scale > 1 ? `Sim crashes ${s.count}, frequency x${scale}, not a forecast` : `Sim crashes ${s.count} (x1)`);
  out.push(`Crash-area delay (approx., includes red lights) ${s.blockedDelayMinutes.toFixed(1)} min`);
  return out;
}

/** Status line after crash data is loaded. */
export function crashLoadSummary(o: { total: number; matched: number; perYear: number; years: number; period: string; hasCounts?: boolean }): string {
  const reported = o.matched / o.years;
  const note = o.hasCounts ? '' : ' Traffic volumes are estimated from road class (no counts loaded), so this comparison is rough.';
  return `Loaded ${o.total} crashes (${o.period}), ${o.matched} matched to roads. ` +
    `Model estimate ${o.perYear.toFixed(1)} crashes/yr in this area (vs ${reported.toFixed(1)}/yr reported).${note}`;
}

/** Note appended to Compare output when crashes are modeled. */
export function crashCompareNote(scale: number): string {
  return `CMFs are approximate published values (FHWA/NCHRP), simulated crashes are random at x${scale} frequency.`;
}

/**
 * Describe edits that change crash rates through a CMF, for example a signal turned into a
 * roundabout or a changed speed limit. Returns an empty string when nothing applies.
 */
export function describeEditEffects(base: Network, edited: Network): string {
  const parts: string[] = [];
  for (const nd of edited.nodes.values()) {
    const old = base.nodes.get(nd.id);
    if (!old) continue;
    const f = cmfForNodeChange(nodeKey(old), nodeKey(nd));
    if (f !== 1) parts.push(`${nodeKey(old)} to ${nodeKey(nd)} junction CMF ${f.toFixed(2)}`);
  }
  const baseEdges = new Map(base.edges.map((e) => [e.id, e]));
  const seenWays = new Set<number>();
  for (const e of edited.edges) {
    const old = baseEdges.get(e.id);
    if (!old || seenWays.has(e.wayId)) continue;
    const f = cmfForSpeedChange(old.speedLimit, e.speedLimit);
    if (f !== 1) { seenWays.add(e.wayId); parts.push(`speed ${old.speedLimit} to ${e.speedLimit} km/h CMF ${f.toFixed(2)}`); }
  }
  if (!parts.length) return '';
  const shown = parts.slice(0, 3).join('; ') + (parts.length > 3 ? `; and ${parts.length - 3} more` : '');
  return `Crash risk effect (approximate): ${shown}.`;
}
