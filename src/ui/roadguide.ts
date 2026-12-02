export type SnapKind = 'node' | 'edge' | 'free';

export const isConnected = (k: SnapKind | undefined) => k === 'node' || k === 'edge';

/** Step text for the Road sheet, depending on how many points are drafted. */
export function roadGuideText(pointCount: number): string {
  if (pointCount <= 0) return 'Step 1: tap where the road starts. Tap a green dot or an existing road to connect to it.';
  if (pointCount === 1) return 'Step 2: tap the next point. Tap an existing road or intersection to connect the other end.';
  return 'Tap more points to bend the road, or press Finish road.';
}

/** Label of the Finish button, with a connection summary once there are two points. */
export function finishLabel(pointCount: number, start: SnapKind | undefined, end: SnapKind | undefined): string {
  if (pointCount < 2) return 'Finish road';
  const s = isConnected(start) ? 'connected' : 'free';
  const e = isConnected(end) ? 'connected' : 'free';
  return `Finish road (start ${s}, end ${e})`;
}

/** Warning shown when an end of the draft is not attached to any road, else ''. */
export function connectWarning(pointCount: number, start: SnapKind | undefined, end: SnapKind | undefined): string {
  if (pointCount < 1) return '';
  const missing = !isConnected(start) || (pointCount >= 2 && !isConnected(end));
  return missing ? 'Not connected to any road yet. Tap on a green dot or road to connect.' : '';
}

/** Message after a road is added. */
export function addedText(start: SnapKind | undefined, end: SnapKind | undefined): string {
  const n = (isConnected(start) ? 1 : 0) + (isConnected(end) ? 1 : 0);
  if (n === 2) return 'Road added and connected at 2 ends';
  if (n === 1) return 'Road added and connected at 1 end';
  return 'Road added, not connected to other roads';
}
