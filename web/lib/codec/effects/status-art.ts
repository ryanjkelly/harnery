import type { CodecEffectKind } from "./contracts";
import { amber, clamp, ice, light, noise, out, ring, star, TAU, white } from "./light-art";

type Brush = CanvasRenderingContext2D;
export type StatusKind = Exclude<CodecEffectKind, "ping" | "delegated">;
export const STATUS_MS = 2000;
const mint = "#58ffb1";
const violet = "#bf8bff";
const rose = "#ff527b";
const gold = "#ffdc65";
const ink = "#07132c";
export const statusColor: Record<StatusKind, string> = {
  resumed: ice,
  input: "#ffabed",
  blocked: "#ff8562",
  error: rose,
  passed: mint,
  completed: gold,
  artifact: "#ff8ddf",
  online: "#39ffdf",
  unblocked: amber,
  restored: "#69bcff",
  "dependency-completed": violet,
};

// Outline the bright strokes in ink so they survive light hair and bright backgrounds.
function stroke(c: Brush, color: string, width: number, fill?: string) {
  c.globalAlpha = 1;
  if (fill) {
    c.fillStyle = fill;
    c.fill();
  }
  c.strokeStyle = ink;
  c.lineWidth = width + 4;
  c.stroke();
  c.strokeStyle = color;
  c.lineWidth = width;
  c.stroke();
  c.strokeStyle = white;
  c.lineWidth = width * 0.35;
  c.stroke();
}

function path(c: Brush, ...xy: number[]) {
  c.beginPath();
  for (let i = 0; i < xy.length; i += 2) c.lineTo(xy[i], xy[i + 1]);
}

function check(c: Brush, p: number) {
  const a = clamp(p * 3),
    b = clamp((p - 1 / 3) * 1.5);
  if (!a) return;
  const x = -24 + 17 * a + 36 * b,
    y = 17 * a - 37 * b;
  path(c, -24, 0);
  if (b) c.lineTo(-7, 17);
  c.lineTo(x, y);
  stroke(c, mint, 11);
  star(c, x, y, 13, white, 1 - b * 0.6);
}

function victory(c: Brush, t: number) {
  const rise = out(t / 650);
  c.translate(0, 42 * (1 - rise) - 4 * Math.sin(t / 360));
  // The two wings unfurl a feather at a time.
  for (const side of [-1, 1]) {
    c.save();
    c.scale(side, 1);
    for (let i = 0; i < 3; i++) {
      const d = out((t - 260 - 90 * i) / 420);
      if (!d) continue;
      c.beginPath();
      c.moveTo(24, 4 + i * 8);
      c.quadraticCurveTo(48, 6 + i * 9, 30 + (65 - i * 10) * d, 4 + i * 19 - 33 * d);
      c.quadraticCurveTo(63 - i * 8, 17 + i * 10, 23, 16 + i * 8);
      c.closePath();
      stroke(c, gold, 2, i === 0 ? white : amber);
    }
    c.restore();
  }
  c.rotate((rise - 1) * 1.25);
  const vertices = Array.from({ length: 10 }, (_, i) => {
    const angle = (TAU * i) / 10 - Math.PI / 2,
      r = i % 2 ? 22 : 48;
    return [Math.cos(angle) * r, Math.sin(angle) * r] as const;
  });
  path(c, ...vertices.flat());
  c.closePath();
  stroke(c, white, 6, amber);
  for (let i = 0; i < 10; i++) {
    path(c, 0, 0, ...vertices[i], ...vertices[(i + 1) % 10]);
    c.fillStyle = i % 2 ? "#ff9429" : i < 4 ? white : gold;
    c.fill();
  }
  star(c, -10, -9, 19, white, 0.8);
  star(c, 41, -14, 14 + 8 * Math.sin(t / 160), white, 1);
}

function symbol(c: Brush, kind: StatusKind, t: number, color: string) {
  const enter = out(t / 480);
  switch (kind) {
    case "completed":
      victory(c, t);
      break;
    case "resumed":
      for (let i = 0; i < 2; i++) {
        c.save();
        const x =
          14 - i * 32 - 71 * (1 - out((t - 95 * i) / 470)) + 83 * clamp((t - 1470) / 520) ** 2;
        c.translate(x, 0);
        for (const y of [-23, 0, 23]) {
          const ray = c.createLinearGradient(-70, 0, 0, 0);
          ray.addColorStop(0, "#51edff00");
          ray.addColorStop(1, ice);
          c.fillStyle = ray;
          c.fillRect(-70, y, 76, 3);
        }
        path(c, -16, -31, 2, -31, 30, 0, 2, 31, -16, 31, 9, 0);
        c.closePath();
        stroke(c, ice, 3, i ? violet : white);
        c.restore();
      }
      break;
    case "online":
      for (const side of [-1, 1]) {
        for (let i = 0; i < 3; i++) {
          const wave = clamp((t - 110 * i) / 420);
          if (!wave) continue;
          const r = 23 + 14 * i + 4 * Math.sin(t / 210 - i);
          const a = side === 1 ? 0 : Math.PI;
          ring(c, r, ink, 1, 10, a - wave * 0.78, a + wave * 0.78);
          ring(c, r, color, 1, 6, a - wave * 0.78, a + wave * 0.78);
          ring(c, r, white, 1, 2, a - wave * 0.78, a + wave * 0.78);
        }
      }
      path(c, 0, 0, 0, 36);
      stroke(c, color, 7);
      ring(c, 8, ink, 1, 13);
      ring(c, 6, white, 1, 12);
      light(c, 0, 0, 30, color, 0.8);
      star(c, 0, 0, 16, white, 1);
      break;
    case "input":
      c.translate(0, -6 + 4 * Math.sin(t / 190));
      c.rotate(-0.11 * (1 - enter));
      c.beginPath();
      c.moveTo(-23, 24);
      c.lineTo(-27, 40);
      c.lineTo(-4, 24);
      c.arcTo(42, 24, 42, -30, 14);
      c.arcTo(42, -30, -42, -30, 14);
      c.arcTo(-42, -30, -42, 24, 14);
      c.arcTo(-42, 24, 0, 24, 14);
      c.closePath();
      stroke(c, color, 5, "#36143f");
      for (let i = -1; i <= 1; i++) {
        const y = -3 - 8 * Math.max(0, Math.sin(t / 130 - i * 1.7));
        light(c, 20 * i, y, 17, color, 0.8);
        c.fillStyle = white;
        c.globalAlpha = 1;
        c.beginPath();
        c.arc(20 * i, y, 5, 0, TAU);
        c.fill();
      }
      break;
    case "blocked":
      c.translate(0, -64 * (1 - enter));
      path(c, 0, -46, 38, -29, 33, 12, 22, 30, 0, 45, -22, 30, -33, 12, -38, -29);
      c.closePath();
      stroke(c, color, 5, "#47172b");
      path(c, 0, -40, 31, -25, 27, 10, 17, 25, 0, 38);
      c.fillStyle = "#8f293d";
      c.fill();
      path(c, -20 * enter, 0, 20 * enter, 0);
      stroke(c, color, 10);
      break;
    case "error":
      c.translate(9 * (1 - enter) * Math.sin(t / 28), 0);
      path(c, 0, -43, 44, 32, -44, 32);
      c.closePath();
      stroke(c, color, 6, "#48112b");
      path(c, 0, -14, 0, 4);
      stroke(c, white, 7);
      star(c, 0, 18, 6, white, 1);
      for (const side of [-1, 1]) {
        c.save();
        c.scale(side, 1);
        const d = out((t - 200) / 550);
        path(c, 42, 0, 58, -20 * d, 55, 0, 55 + 39 * d, -42 * d);
        stroke(c, color, 3);
        c.restore();
      }
      break;
    case "unblocked": {
      const spring = out((t - 410) / 470);
      c.save();
      c.translate(-20, 0);
      c.rotate(-spring * 0.58);
      c.beginPath();
      c.moveTo(0, 0);
      c.lineTo(0, -17);
      c.arc(20, -17, 20, Math.PI, TAU);
      c.lineTo(40, 0);
      stroke(c, gold, 9);
      star(c, 40, 0, 22 * Math.sin(spring * Math.PI), white, 1);
      c.restore();
      c.beginPath();
      c.roundRect(-32, -5, 64, 46, 9);
      stroke(c, gold, 5, "#783618");
      path(c, 0, 14, 0, 27);
      stroke(c, white, 5);
      c.translate(0, 13);
      ring(c, 4, white, 1, 8);
      break;
    }
    case "artifact": {
      // A faceted jewel lifts out of an opening case.
      const lift = out((t - 240) / 600);
      c.translate(0, 14);
      c.save();
      c.translate(-35, 0);
      c.rotate(-lift * 1.08);
      c.beginPath();
      c.roundRect(0, -18, 70, 18, 5);
      stroke(c, gold, 4, "#742989");
      c.restore();
      c.save();
      c.translate(0, -lift * 54 + 3 * Math.sin(t / 145));
      c.scale(lift + 0.01, lift + 0.01);
      light(c, 0, 0, 60, color, 1);
      path(c, -26, -4, -14, -18, 14, -18, 26, -4, 0, 24);
      c.closePath();
      stroke(c, white, 4, "#9e3cff");
      path(c, -24, -4, 0, 22, -9, -4, 0, -16);
      c.fillStyle = ice;
      c.fill();
      path(c, -9, -4, 9, -4, 0, 22);
      c.fillStyle = color;
      c.fill();
      path(c, -24, -4, 24, -4, 0, -16);
      c.fillStyle = white;
      c.fill();
      star(c, 19, -11, 12 + 5 * Math.sin(t / 110), white, 1);
      c.restore();
      c.beginPath();
      c.roundRect(-36, 0, 72, 32, 5);
      stroke(c, gold, 4, "#5a236e");
      path(c, -5, 1, 5, 1, 5, 12, -5, 12);
      c.closePath();
      stroke(c, gold, 2, gold);
      break;
    }
    case "restored": {
      const sweep = clamp((t - 90) / 950);
      const x = -75 + 150 * sweep;
      c.save();
      c.beginPath();
      c.rect(-80, -60, x + 80, 120);
      c.clip();
      path(c, -72, 0, -39, 0, -29, -12, -16, 17, 0, -41, 16, 36, 29, -7, 39, 0, 72, 0);
      stroke(c, ice, 6);
      c.restore();
      light(c, x, 0, 36, ice, 1 - sweep);
      star(c, x, 0, 22, white, 1 - sweep);
      break;
    }
    case "dependency-completed":
      for (const side of [-1, 1]) {
        c.save();
        c.rotate(-0.56);
        c.translate((21 + 50 * (1 - enter)) * side, 0);
        c.beginPath();
        c.roundRect(-29, -19, 58, 38, 19);
        stroke(c, side === 1 ? mint : violet, 8);
        c.restore();
      }
      c.translate(27, 26);
      c.scale(0.67, 0.67);
      check(c, clamp((t - 460) / 430));
      break;
    case "passed":
      ring(c, 42, ink, 1, 10, -1.57, -1.57 + TAU * enter);
      ring(c, 42, mint, 1, 5, -1.57, -1.57 + TAU * enter);
      check(c, clamp((t - 230) / 500));
      break;
  }
}

// Deterministic bursts keep their trajectory even when a frame is dropped.
function burst(c: Brush, t: number, color: string, kind: StatusKind) {
  const celebrate = kind === "completed";
  const warning = kind === "blocked" || kind === "error";
  for (let i = 0; i < (celebrate ? 44 : 19); i++) {
    const p = clamp((t - 125 - noise(i) * 390) / (celebrate ? 1500 : 1100));
    if (!p || p === 1) continue;
    const a = TAU * noise(i + 60) + color.charCodeAt(3),
      r = 34 + out(p) * (33 + 56 * noise(i + 20));
    const x = r * Math.cos(a),
      y = r * Math.sin(a) * (celebrate ? 0.65 : 1) + (celebrate ? 118 * p * p - 34 : 0);
    const tint = i % 3 === 0 ? white : i % 3 === 1 ? color : celebrate ? ice : gold;
    const alpha = Math.sin(Math.PI * p);
    c.save();
    c.translate(x, y);
    if (warning || kind === "resumed") {
      c.globalAlpha = alpha;
      c.rotate(warning ? a : 0);
      c.fillStyle = i % 3 ? color : white;
      c.fillRect(-10 * alpha, -1.5, alpha * (warning ? 16 : 29), 2.5);
    } else if (celebrate && i % 2) {
      c.rotate(a + p * 8);
      c.fillStyle = tint;
      c.globalAlpha = alpha;
      c.fillRect(-2, -5, 4, 10 * Math.cos(9 * p));
    } else {
      star(c, 0, 0, (3 + 7 * noise(i + 40)) * alpha, tint, alpha);
    }
    c.restore();
  }
}

/** A 280-unit square, centered on the lower half of the portrait. */
export function paintStatus(c: Brush, kind: StatusKind, ms: number) {
  const color = statusColor[kind];
  const open = out(ms / 460);
  const wave = clamp((ms - 150) / 1090);
  c.save();
  c.lineJoin = "round";
  c.lineCap = "round";
  light(c, 0, 0, 125, color, 0.78 * open);
  light(c, 0, 0, 92, ink, 1);
  c.globalCompositeOperation = "lighter";
  ring(c, 34 + 94 * out(wave), color, 0.95 * (1 - wave), 3 - 2 * wave);
  if (kind === "blocked" || kind === "error") {
    // The warning brackets snap inward. No celebratory sparkle on failures.
    for (let i = 0; i < 4; i++) {
      c.rotate(TAU / 4);
      const r = 82 - 29 * open;
      path(c, r - 20, r, r, r, r, r - 20);
      c.globalAlpha = 0.92;
      c.strokeStyle = color;
      c.lineWidth = 4;
      c.stroke();
    }
  } else if (kind === "online" || kind === "restored") {
    for (let i = 0; i < 3; i++) {
      const p = clamp((ms - i * 340) / 1100);
      ring(c, 29 + 97 * p, color, 1 - p, 4 - 3 * p);
    }
  } else if (kind !== "resumed") {
    for (let i = 0; i < 3; i++) {
      const a = (TAU * i) / 3 + ms / 510;
      const r = 67 + 7 * i;
      ring(c, r, color, 0.65, 1.7, a - open * 1.6, a);
      const x = r * Math.cos(a),
        y = r * Math.sin(a);
      light(c, x, y, 16, color, 0.8);
      star(c, x, y, 8, white, 1);
    }
  }
  c.globalCompositeOperation = "source-over";
  burst(c, ms, color, kind);
  const scale = 0.42 + 0.58 * open + 0.1 * Math.sin(Math.PI * clamp(ms / 520));
  c.scale(scale, scale);
  symbol(c, kind, ms, color);
  c.restore();
}
