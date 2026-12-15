type Brush = CanvasRenderingContext2D;
export const TAU = 2 * Math.PI;
export const amber = "#ffac32";
export const ice = "#51edff";
export const white = "#fffbe3";
export const clamp = (p: number) => Math.min(1, Math.max(0, p));
export const out = (p: number) => 1 - (1 - clamp(p)) ** 3;
export const noise = (i: number) => {
  const n = Math.sin(837.27 * i + 51.8) * 11391.1;
  return n - Math.floor(n);
};

export function light(c: Brush, x: number, y: number, r: number, color: string, alpha: number) {
  const g = c.createRadialGradient(x, y, 0, x, y, r);
  g.addColorStop(0, color);
  g.addColorStop(0.36, `${color}6b`);
  g.addColorStop(1, `${color}00`);
  c.globalAlpha = clamp(alpha);
  c.fillStyle = g;
  c.fillRect(x - r, y - r, 2 * r, 2 * r);
}

export function star(c: Brush, x: number, y: number, r: number, color: string, alpha: number) {
  c.globalAlpha = clamp(alpha);
  c.fillStyle = color;
  c.beginPath();
  c.moveTo(x, y - r * 1.45);
  c.quadraticCurveTo(x + r * 0.1, y - r * 0.12, x + r, y);
  c.quadraticCurveTo(x + r * 0.1, y + r * 0.12, x, y + r * 1.45);
  c.quadraticCurveTo(x - r * 0.1, y + r * 0.12, x - r, y);
  c.quadraticCurveTo(x - r * 0.1, y - r * 0.12, x, y - r * 1.45);
  c.fill();
}

export function ring(
  c: Brush,
  r: number,
  color: string,
  alpha: number,
  width: number,
  start = 0,
  end = TAU,
) {
  c.beginPath();
  c.arc(0, 0, r, start, end);
  c.lineWidth = width;
  c.strokeStyle = color;
  c.globalAlpha = clamp(alpha);
  c.stroke();
}
