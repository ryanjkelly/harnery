import type { RouteEffectKind } from "./contracts";
import { clamp, ice, light, noise, out, ring, star, TAU, white } from "./light-art";
import { ARRIVAL_MS, GATHER_MS, type MessageArc, messagePosition } from "./message-art";

type Brush = CanvasRenderingContext2D;
type Handoff = Exclude<RouteEffectKind, "ping">;
export const handoffColors = {
  delegated: { source: "#be8aff", target: ice },
  "dependency-completed": { source: "#63ffc2", target: "#ffcf59" },
} as const;
const ink = "#07132c";

// A pair of luminous rails opens between the agents. Chase lights on the
// rails always point toward the receiver, even on a reverse or vertical trip.
function track(c: Brush, route: MessageArc, kind: Handoff, travel: number, alpha: number) {
  const { source, target } = handoffColors[kind];
  const { start, control, end } = route;
  const gradient = c.createLinearGradient(start.x, start.y, end.x, end.y);
  gradient.addColorStop(0, source);
  gradient.addColorStop(0.54, white);
  gradient.addColorStop(1, target);
  c.beginPath();
  c.moveTo(start.x, start.y);
  c.quadraticCurveTo(control.x, control.y, end.x, end.y);
  c.strokeStyle = gradient;
  for (const [width, strength] of [
    [23, 0.055],
    [11, 0.12],
    [3, 0.53],
  ] as const) {
    c.lineWidth = width;
    c.globalAlpha = strength * alpha;
    c.stroke();
  }
  for (const side of [-1, 1]) {
    c.beginPath();
    for (let i = 0; i <= 40; i++) {
      const t = i / 40;
      const p = messagePosition(route, t);
      const gap = side * 10 * Math.sin(t * Math.PI);
      c.lineTo(p.x + gap * p.nx, p.y + gap * p.ny);
    }
    c.lineWidth = 1.2;
    c.globalAlpha = alpha * 0.7;
    c.stroke();
    for (let i = 0; i < 4; i++) {
      const t = (travel + i / 4) % 1;
      const p = messagePosition(route, t);
      const gap = side * 10 * Math.sin(t * Math.PI);
      star(c, p.x + gap * p.nx, p.y + gap * p.ny, 3.7, white, alpha * Math.sin(t * Math.PI));
    }
  }
}

// Keep the dispatch ticket and the embossed check upright while they fly.
function token(c: Brush, returned: boolean, color: string) {
  c.lineWidth = 4;
  c.strokeStyle = ink;
  c.fillStyle = color;
  c.beginPath();
  if (returned) {
    for (let i = 0; i < 24; i++) {
      const a = (i * TAU) / 24;
      const r = i % 2 ? 22 : 27;
      c.lineTo(r * Math.cos(a), r * Math.sin(a));
    }
    c.closePath();
  } else {
    c.roundRect(-19, -24, 38, 48, 5);
  }
  c.stroke();
  c.fill();
  c.fillStyle = ink;
  c.beginPath();
  if (returned) c.arc(0, 0, 17, 0, TAU);
  else c.roundRect(-16, -21, 32, 42, 3);
  c.fill();
  c.strokeStyle = white;
  c.beginPath();
  if (returned) {
    c.moveTo(-9, -1);
    c.lineTo(-2, 6);
    c.lineTo(10, -7);
  } else {
    c.moveTo(-8, -6);
    c.lineTo(8, -6);
    c.moveTo(-8, 2);
    c.lineTo(4, 2);
    c.moveTo(-8, 10);
    c.lineTo(0, 10);
    c.fillStyle = color;
    c.roundRect(-9, -25, 18, 10, 3);
    c.fill();
  }
  c.stroke();
}

export function paintHandoff(
  c: Brush,
  kind: Handoff,
  route: MessageArc,
  time: number,
  flight: number,
  arrival: number,
) {
  const returned = kind === "dependency-completed";
  const { source, target } = handoffColors[kind];
  const charge = out(time / GATHER_MS);
  const impact = clamp(arrival / ARRIVAL_MS);
  const fade = 1 - clamp((impact - 0.5) * 2);
  const p = messagePosition(route, flight);
  const color = flight < 0.5 ? source : target;
  c.save();
  c.lineCap = "round";
  c.lineJoin = "round";
  c.globalCompositeOperation = "lighter";
  track(c, route, kind, time / 1800, charge * (1 - out(impact)));
  for (const [point, hue, power] of [
    [route.start, source, charge * (1 - out(flight))],
    [route.end, target, out(flight) * (1 - impact)],
  ] as const) {
    c.save();
    c.translate(point.x, point.y);
    light(c, 0, 0, 71, hue, power * 0.58);
    for (let i = 0; i < 4; i++) {
      const angle = time / 520 + (i * TAU) / 4;
      ring(c, 31 + power * 7, hue, power, 2.4, angle, angle + 1.15);
    }
    c.restore();
  }
  c.translate(p.x, p.y);
  light(c, 0, 0, 83, color, charge * fade * 0.86);
  if (impact > 0) {
    ring(c, 25 + out(impact) * 67, target, (1 - impact) ** 2, 3);
    for (let i = 0; i < 23; i++) {
      const angle = i * 2.4;
      const r = 27 + (22 + 75 * noise(i)) * out(impact);
      star(
        c,
        r * Math.cos(angle),
        r * Math.sin(angle),
        2 + 5 * noise(i + 1),
        i % 3 ? target : white,
        Math.sin(Math.PI * Math.sqrt(impact)),
      );
    }
  }
  c.globalCompositeOperation = "source-over";
  c.globalAlpha = fade;
  c.rotate(0.18 * Math.sin(flight * TAU));
  const scale = charge * (1 + 0.24 * Math.sin(Math.PI * clamp(impact * 3)));
  c.scale(scale, scale);
  token(c, returned, returned ? target : source);
  c.restore();
}
