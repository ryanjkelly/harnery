"use client";

import { type CSSProperties, useEffect, useRef } from "react";
import type { CodecEffectEndpoint } from "@/lib/codec/effects/contracts";
import { handoffColors } from "@/lib/codec/effects/handoff-art";
import {
  paintStatus,
  STATUS_MS,
  type StatusKind,
  statusColor,
} from "@/lib/codec/effects/status-art";
import styles from "./codec.module.css";

export function signalStyle(effect?: CodecEffectEndpoint) {
  if (!effect || effect.kind === "ping") return;
  const hue =
    effect.kind === "delegated" || (effect.kind === "dependency-completed" && effect.peerName)
      ? handoffColors[effect.kind][effect.role]
      : statusColor[effect.kind];
  const rgb = parseInt(hue.slice(1), 16);
  return { "--signal": [rgb >> 16, (rgb >> 8) & 255, rgb & 255].join(" ") } as CSSProperties;
}

// Stay inside the portrait so scrolling, clipping and grid reflows need no JS.
export function CodecStatusArt({ effect }: { effect: CodecEffectEndpoint }) {
  if (
    effect.kind === "ping" ||
    effect.kind === "delegated" ||
    (effect.kind === "dependency-completed" && effect.peerName)
  ) {
    return null;
  }
  return <StatusCanvas kind={effect.kind} />;
}

function StatusCanvas({ kind }: { kind: StatusKind }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const canvas = ref.current;
    if (!canvas) return;
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)");
    if (reduced.matches) return;
    const rect = canvas.getBoundingClientRect();
    if (
      !rect.width ||
      rect.right < 0 ||
      rect.bottom < 0 ||
      rect.top > innerHeight ||
      rect.left > innerWidth
    )
      return;
    const c = canvas.getContext("2d");
    if (!c) return;
    const size = Math.min(560, Math.ceil(rect.width * devicePixelRatio));
    canvas.width = canvas.height = size;
    c.setTransform(size / 280, 0, 0, size / 280, size / 2, size / 2);
    const start = performance.now();
    let frame = 0;
    const render = (now: number) => {
      const t = Math.max(0, now - start);
      c.clearRect(-140, -140, 280, 280);
      if (t >= STATUS_MS || reduced.matches) return;
      canvas.style.opacity = String(Math.min(1, t / 120, (STATUS_MS - t) / 510));
      paintStatus(c, kind, t);
      frame = requestAnimationFrame(render);
    };
    frame = requestAnimationFrame(render);
    return () => cancelAnimationFrame(frame);
  }, [kind]);
  return <canvas ref={ref} aria-hidden data-codec-status-art={kind} className={styles.statusArt} />;
}
