/** Draw one message from its timeline. No particle state survives a frame,
 * so a slow frame, a scroll and a resize all land on the same choreography. */
type Brush = CanvasRenderingContext2D;
type Point = { x: number; y: number };
export interface MessageArc {
  start: Point;
  control: Point;
  end: Point;
  duration: number;
}

const TAU = 2 * Math.PI;
export const GATHER_MS = 360;
export const ARRIVAL_MS = 920;
const amber = "#ffac32";
const ice = "#51edff";
const white = "#fffbe3";
const clamp = (p: number) => Math.min(1, Math.max(0, p));
const out = (p: number) => 1 - (1 - clamp(p)) ** 3;
const noise = (i: number) => {
  const n = Math.sin(837.27 * i + 51.8) * 11391.1;
  return n - Math.floor(n);
};

function frame({ start, control, end }: MessageArc, t: number) {
  const u = 1 - t;
  const dx = u * (control.x - start.x) + t * (end.x - control.x);
  const dy = u * (control.y - start.y) + t * (end.y - control.y);
  const length = Math.hypot(dx, dy) || 1;
  return {
    x: u * u * start.x + 2 * u * t * control.x + t * t * end.x,
    y: u * u * start.y + 2 * u * t * control.y + t * t * end.y,
    nx: -dy / length,
    ny: dx / length,
  };
}

function distanceFraction(progress: number) {
  const p = clamp(progress);
  // Ease into launch, carry enough velocity into the catch to sell the impact.
  return p * p * (2.4 - 1.4 * p);
}

export function messagePosition(arc: MessageArc, progress: number) {
  return frame(arc, distanceFraction(progress));
}

function light(c: Brush, x: number, y: number, r: number, color: string, alpha: number) {
  const g = c.createRadialGradient(x, y, 0, x, y, r);
  g.addColorStop(0, color);
  g.addColorStop(0.36, `${color}6b`);
  g.addColorStop(1, `${color}00`);
  c.globalAlpha = clamp(alpha);
  c.fillStyle = g;
  c.fillRect(x - r, y - r, 2 * r, 2 * r);
}

function star(c: Brush, x: number, y: number, r: number, color: string, alpha: number) {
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

function ring(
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

function gate(c: Brush, center: Point, time: number, power: number, incoming: boolean) {
  if (power <= 0) return;
  const color = incoming ? ice : amber;
  c.save();
  c.translate(center.x, center.y);
  const r = 22 + 18 * power;
  light(c, 0, 0, r * 2.3, color, 0.64 * power);
  ring(c, r, color, power * 0.8, 1.3);
  ring(c, r - 5, white, power * 0.4, 0.8);
  for (let i = 0; i < 4; i++) {
    const a = (i * TAU) / 4 + time * 0.002 * (incoming ? 1 : -1);
    ring(c, r + 4, color, power, 2.6, a, a + 0.92);
    ring(c, r + 7, white, power * 0.82, 1, a + 0.58, a + 0.92);
    star(c, Math.cos(a) * (r + 4), Math.sin(a) * (r + 4), 4.5, white, power);
  }
  c.restore();
}

/** Converging flecks at dispatch, then an expanding wave of sparks on arrival. */
function burst(c: Brush, point: Point, t: number, incoming: boolean) {
  if (t < 0 || t >= 1) return;
  const color = incoming ? ice : amber;
  const strength = Math.sin(Math.PI * Math.sqrt(t));
  const travel = incoming ? out(t) : 1 - t * t;
  c.save();
  c.translate(point.x, point.y);
  if (incoming) {
    ring(c, 18 + 107 * out(t), ice, 0.88 * (1 - t) ** 2, 2.5);
    ring(c, 14 + 86 * out(t), white, 0.8 * (1 - t) ** 2, 1);
  }
  light(c, 0, 0, 95, color, strength * 0.78);
  c.save();
  c.scale(1, 0.075);
  light(c, 0, 0, 156, white, strength * 0.95);
  c.restore();
  for (let i = 0; i < 38; i++) {
    const a = i * 2.39996 + travel * 0.35;
    const r = 12 + travel * (40 + noise(i) * 90);
    const x = Math.cos(a) * r,
      y = Math.sin(a) * r;
    const size = 1.4 + noise(i + 47) * 5;
    star(c, x, y, size, i % 3 ? color : white, strength);
  }
  c.restore();
}

/** The two outer strands cross the core as they wind around the flight path.
 * Sample in distance along the arc so the tail tapers even on short hops. */
function wake(c: Brush, arc: MessageArc, head: number, time: number, fade: number) {
  const tail = Math.max(0, head - 0.76 + fade * 0.76);
  if (head - tail < 0.002) return;
  const strands = [new Path2D(), new Path2D(), new Path2D()] as const;
  const origin = frame(arc, tail);
  const tip = frame(arc, head);
  const gradient = c.createLinearGradient(origin.x, origin.y, tip.x, tip.y);
  gradient.addColorStop(0, "#ff9e2700");
  gradient.addColorStop(0.25, "#ffad4380");
  gradient.addColorStop(0.62, "#ffe8a9");
  gradient.addColorStop(0.86, "#78fbff");
  gradient.addColorStop(1, "#ffffff");
  const opacity = 1 - fade;
  for (let i = 0; i <= 52; i++) {
    const f = i / 52;
    const t = tail + (head - tail) * f;
    const p = frame(arc, t);
    const wave = Math.sin(12 * t - time * 0.004) * Math.sin(f * Math.PI) * 15;
    for (const [index, path] of strands.entries()) {
      const shift = (index - 1) * wave;
      path.lineTo(p.x + shift * p.nx, p.y + shift * p.ny);
    }
    const scatter = (noise(i) - 0.5) * (1 - f) * 106;
    const size = (i % 7 === 0 ? 5 : 1.8) * (0.55 + noise(i + 1));
    star(
      c,
      p.x + p.nx * scatter,
      p.y + p.ny * scatter,
      size,
      i % 3 ? white : ice,
      opacity * Math.sin(f * Math.PI),
    );
  }
  c.lineCap = "round";
  c.strokeStyle = gradient;
  for (const [width, alpha] of [
    [32, 0.055],
    [17, 0.12],
    [8, 0.34],
    [3, 1],
  ] as const) {
    c.lineWidth = width;
    c.globalAlpha = opacity * alpha;
    c.stroke(strands[1]);
  }
  c.lineWidth = 1.6;
  c.globalAlpha = opacity * 0.84;
  c.stroke(strands[0]);
  c.stroke(strands[2]);
}

function fold(c: Brush, color: string, ...points: number[]) {
  c.fillStyle = color;
  c.beginPath();
  for (let i = 0; i < points.length; i += 2) c.lineTo(points[i], points[i + 1]);
  c.closePath();
  c.fill();
  c.stroke();
}

function plane(c: Brush, arc: MessageArc, progress: number, power: number) {
  const p = messagePosition(arc, progress);
  c.save();
  c.translate(p.x, p.y);
  c.rotate(Math.atan2(-p.nx, p.ny));
  const size = power * (0.84 + 0.36 * Math.sin(Math.PI * progress));
  c.scale(size, size * (0.86 + 0.14 * Math.cos(progress * TAU)));
  light(c, -6, 0, 79, "#00cdff", 0.95);
  light(c, -10, 0, 42, white, 0.9);
  c.globalCompositeOperation = "source-over";
  c.globalAlpha = power;
  c.lineJoin = "round";
  c.strokeStyle = "#083553";
  c.lineWidth = 1.7;
  fold(c, "#087fa8", 32, 0, -20, -2, -27, 13);
  fold(c, "#ffbc53", -27, 13, -10, 5, -16, -1);
  fold(c, "#ffffff", 32, 0, -27, -23, -18, -2);
  fold(c, "#9ff8ff", 32, 0, -18, 2, -27, 23);
  c.strokeStyle = "#ffffff";
  c.lineWidth = 1.4;
  c.beginPath();
  c.moveTo(-27, -23);
  c.lineTo(32, 0);
  c.lineTo(-27, 23);
  c.stroke();
  star(c, 32, 0, 6, white, power);
  c.restore();
}

function letter(c: Brush, point: Point, t: number) {
  const scale = out(t * 5) * (1 + 0.18 * Math.sin(Math.PI * clamp(t * 3.5)));
  c.save();
  c.translate(point.x, point.y - 7 * out(t));
  c.scale(scale, scale);
  c.globalCompositeOperation = "source-over";
  c.globalAlpha = clamp((1 - t) * 4);
  c.lineJoin = "round";
  c.lineWidth = 2;
  c.strokeStyle = "#0f5268";
  fold(c, "#73e6f8", -23, -15, 23, -15, 23, 15, -23, 15);
  fold(c, "#ccfcff", -23, 15, 0, -3, 23, 15);
  fold(c, "#fffdf4", -23, -15, 23, -15, 0, 4);
  fold(c, "#ffb039", 0, -3, 6, 3, 0, 9, -6, 3);
  star(c, 0, 3, 3, white, clamp((1 - t) * 4));
  c.restore();
}

export function paintMessage(
  c: Brush,
  arc: MessageArc,
  time: number,
  flight: number,
  arrival: number,
) {
  c.save();
  c.globalCompositeOperation = "lighter";
  const gather = clamp(time / GATHER_MS);
  const impact = clamp(arrival / ARRIVAL_MS);
  const head = distanceFraction(flight);
  gate(c, arc.start, time, out(gather) * (1 - clamp(flight * 1.7)), false);
  gate(c, arc.end, time, out((flight - 0.34) * 1.6) * (1 - out(impact)), true);
  burst(c, arc.start, gather, false);
  wake(c, arc, head, time, clamp(impact * 2.5));
  if (flight < 1)
    plane(c, arc, flight, out((gather - 0.3) / 0.7) * (1 - clamp((flight - 0.94) / 0.06)));
  else {
    burst(c, arc.end, impact, true);
    letter(c, arc.end, impact);
  }
  c.restore();
}
