import type { IdmParams } from './types';

export const MAX_BRAKE = 9;

/**
 * Intelligent Driver Model acceleration.
 * @param gap bumper to bumper distance to leader (Infinity for free road)
 * @param leaderSpeed speed of the leader (0 for a wall)
 */
export function idmAccel(p: IdmParams, speed: number, gap: number, leaderSpeed: number): number {
  const free = 1 - Math.pow(speed / Math.max(p.v0, 0.1), 4);
  if (!isFinite(gap)) return Math.max(-MAX_BRAKE, p.a * free);
  const dv = speed - leaderSpeed;
  const sStar = p.s0 + Math.max(0, speed * p.T + (speed * dv) / (2 * Math.sqrt(p.a * p.b)));
  const s = Math.max(gap, 0.01);
  const a = p.a * (free - (sStar / s) ** 2);
  return Math.max(-MAX_BRAKE, a);
}

export function defaultIdm(v0: number, T = 1.2): IdmParams {
  return { a: 1.5, b: 2.0, T, s0: 2.0, v0 };
}
