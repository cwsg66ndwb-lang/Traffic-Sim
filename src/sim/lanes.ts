import type { Vehicle } from './types';

export interface MobilInput {
  aCur: number; // own accel in current lane
  aNew: number; // own accel in target lane
  followerNewBefore: number; // target-lane follower accel without us
  followerNewAfter: number; // target-lane follower accel with us as leader
  followerOldBefore: number; // current-lane follower accel with us
  followerOldAfter: number; // current-lane follower accel without us
}

export interface MobilOptions { politeness: number; threshold: number; bSafe: number; keepRight?: number }

export const DEFAULT_MOBIL: MobilOptions = { politeness: 0.3, threshold: 0.2, bSafe: 4 };

/** MOBIL decision: true if changing lanes is safe and worthwhile. */
export function mobil(i: MobilInput, o: MobilOptions = DEFAULT_MOBIL): boolean {
  if (i.followerNewAfter < -o.bSafe) return false;
  const own = i.aNew - i.aCur;
  const others = (i.followerNewAfter - i.followerNewBefore) + (i.followerOldAfter - i.followerOldBefore);
  return own + o.politeness * others > o.threshold;
}

/** Leader and follower around `pos` in a lane (array sorted by pos descending). */
export function neighbors(lane: Vehicle[], pos: number, self?: Vehicle): { leader?: Vehicle; follower?: Vehicle } {
  let leader: Vehicle | undefined;
  let follower: Vehicle | undefined;
  for (const v of lane) {
    if (v === self) continue;
    if (v.pos >= pos) leader = v; // last one found with pos >= is the closest ahead
    else { follower = v; break; }
  }
  return { leader, follower };
}

/** Physical fit check: enough room front and back to insert `self` at pos. */
export function fits(self: Vehicle, pos: number, leader?: Vehicle, follower?: Vehicle, margin = 2): boolean {
  if (leader && leader.pos - leader.len - pos < margin) return false;
  if (follower && pos - self.len - follower.pos < margin) return false;
  return true;
}
