import { ambientLook, type Light, type Weather } from '../sim/environment';

/**
 * Day and night tint plus a weather label over the map. One absolutely positioned div with a
 * flat background colour and a small badge, so it costs nothing per frame on iPhone Safari.
 */
export class Ambient {
  private last = '';
  constructor(private tint: HTMLElement, private badge: HTMLElement) {}

  /** Update only when the look changes. Pass null to hide both. */
  set(state: { light: Light; weather: Weather } | null): void {
    const key = state ? `${state.light}|${state.weather}` : '';
    if (key === this.last) return;
    this.last = key;
    if (!state) { this.tint.style.background = 'transparent'; this.badge.style.display = 'none'; return; }
    const look = ambientLook(state.light, state.weather);
    this.tint.style.background = look.color;
    this.badge.textContent = look.label;
    this.badge.style.display = 'block';
  }
}
