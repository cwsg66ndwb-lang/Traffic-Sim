import type { Map as MapLibreMap } from 'maplibre-gl';
import type { Sim } from '../sim/sim';
import { CONGESTION_COLORS, congestionLevel } from '../sim/metrics';
import { freeSpeed } from '../sim/graph';

/** Canvas overlay that draws each vehicle as a dot colored by its speed ratio. */
export class VehicleLayer {
  private canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D;
  visible = true;

  constructor(private map: MapLibreMap) {
    this.canvas = document.createElement('canvas');
    Object.assign(this.canvas.style, { position: 'absolute', inset: '0', pointerEvents: 'none', zIndex: '1' });
    map.getContainer().appendChild(this.canvas);
    this.ctx = this.canvas.getContext('2d')!;
    map.on('resize', () => this.resize());
    this.resize();
  }

  private resize(): void {
    const c = this.map.getContainer();
    const dpr = window.devicePixelRatio || 1;
    this.canvas.width = c.clientWidth * dpr;
    this.canvas.height = c.clientHeight * dpr;
    this.canvas.style.width = `${c.clientWidth}px`;
    this.canvas.style.height = `${c.clientHeight}px`;
  }

  draw(sim: Sim): void {
    const dpr = window.devicePixelRatio || 1;
    const ctx = this.ctx;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
    if (!this.visible) return;
    const zoom = this.map.getZoom();
    const r = Math.max(1.5, Math.min(7, (zoom - 11) * 0.9));
    const w = this.canvas.width / dpr, h = this.canvas.height / dpr;
    for (const v of sim.vehicles()) {
      const e = sim.graph.edges[v.route[v.ri]];
      const p = this.map.project(sim.vehicleLngLat(v));
      if (p.x < -10 || p.y < -10 || p.x > w + 10 || p.y > h + 10) continue;
      ctx.fillStyle = CONGESTION_COLORS[congestionLevel(v.speed / freeSpeed(e))];
      ctx.beginPath();
      ctx.arc(p.x, p.y, r, 0, Math.PI * 2);
      ctx.fill();
      ctx.lineWidth = 1;
      ctx.strokeStyle = '#000a';
      ctx.stroke();
    }
  }
}
