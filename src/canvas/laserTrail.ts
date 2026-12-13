import type { LaserToolConfig } from '../types/ink';
import type { Point } from './geometry';

interface TrailPoint extends Point { timestamp: number }
export interface LaserTrail { config: LaserToolConfig; points: TrailPoint[] }

export const LASER_TRAIL_DURATION = 1800;

export function appendLaserPoint(trails: LaserTrail[], trail: LaserTrail, point: Point, timestamp: number): void {
  const last = trail.points.at(-1);
  if (last && (timestamp < last.timestamp || Math.hypot(point.x - last.x, point.y - last.y) < .01)) return;
  if (!trail.points.length) trails.push(trail);
  trail.points.push({ ...point, timestamp });
}

export function paintLaserTrails(ctx: CanvasRenderingContext2D | null, trails: LaserTrail[], now: number, deviceScale: number): void {
  for (let index = trails.length - 1; index >= 0; index--) {
    const { points } = trails[index];
    let expired = 0;
    while (expired < points.length && now - points[expired].timestamp >= LASER_TRAIL_DURATION) expired++;
    if (expired) points.splice(0, expired);
    if (!points.length) trails.splice(index, 1);
  }
  if (!ctx || !trails.length) return;

  ctx.save();
  ctx.lineCap = 'round';
  for (const { points, config: { color, size } } of trails) {
    const profile = points.map(({ timestamp }, index) => {
      const age = Math.max(0, now - timestamp) / LASER_TRAIL_DURATION;
      const taper = points.length === 1 ? 1 : .12 + .88 * Math.sqrt(index / (points.length - 1));
      return { alpha: (1 - age) ** 1.6 * taper, width: size * taper * Math.sqrt(1 - age) };
    });
    const layers = [
      { color, width: 2, alpha: .38, blur: size * 1.9 },
      { color, width: 1, alpha: .93, blur: size * .7 },
      { color: '#FFFFFF', width: .35, alpha: .96, blur: 0 },
    ];
    for (const layer of layers) {
      ctx.strokeStyle = ctx.fillStyle = layer.color;
      ctx.shadowColor = color;
      ctx.shadowBlur = layer.blur * deviceScale;
      for (let index = 1; index < points.length; index++) {
        const start = points[index - 1], end = points[index];
        const a = profile[index - 1], b = profile[index];
        ctx.beginPath();
        ctx.moveTo(start.x, start.y);
        ctx.lineTo(end.x, end.y);
        ctx.lineWidth = layer.width * (a.width + b.width) / 2;
        ctx.globalAlpha = layer.alpha * (a.alpha + b.alpha) / 2;
        ctx.stroke();
      }
      const head = points.at(-1)!;
      const { alpha, width } = profile.at(-1)!;
      ctx.globalAlpha = layer.alpha * alpha;
      ctx.beginPath();
      ctx.arc(head.x, head.y, layer.width * width / 2, 0, 2 * Math.PI);
      ctx.fill();
    }
  }
  ctx.restore();
}
