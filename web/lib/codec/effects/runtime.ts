import type { CodecScene } from "../contracts";
import { CodecEffectBudget } from "./budget";
import {
  CODEC_EFFECT_LABELS,
  type CodecEffectCue,
  type CodecEffectEndpoint,
  type CodecEffectRuntimeHandle,
} from "./contracts";

import { ARRIVAL_MS, GATHER_MS, type MessageArc, paintMessage } from "./message-art";

export interface CodecEffectRuntimeOptions {
  layer: HTMLElement;
  anchorRoot: HTMLElement;
  routeClass: string;
  onEndpointChange: (instanceId: string, endpoint: CodecEffectEndpoint | null) => void;
  onAnnouncement: (message: string) => void;
  reducedMotion: () => boolean;
  maxConcurrent: () => number;
}

interface ActiveEffect {
  cue: CodecEffectCue;
  timer: ReturnType<typeof setTimeout>;
  motion?: { refresh: () => void; stop: () => void };
}

export function createCodecEffectRuntime(
  options: CodecEffectRuntimeOptions,
): CodecEffectRuntimeHandle {
  const budget = new CodecEffectBudget({ maxConcurrent: options.maxConcurrent });
  const active = new Map<string, ActiveEffect>();

  const finish = (id: string) => {
    const effect = active.get(id);
    if (!effect) return;
    clearTimeout(effect.timer);
    effect.motion?.stop();
    const { targetInstanceId, sourceInstanceId } = effect.cue;
    if (sourceInstanceId) options.onEndpointChange(sourceInstanceId, null);
    options.onEndpointChange(targetInstanceId, null);
    active.delete(id);
    budget.finish(id);
  };

  return {
    play(cue, scene) {
      const { id, kind, targetInstanceId: target, sourceInstanceId: source } = cue;
      if (options.layer.ownerDocument.visibilityState === "hidden") return false;
      if (kind === "ping" && (!source || source === target)) return false;
      if (!budget.start(cue, finish)) return false;

      const effect: ActiveEffect = {
        cue,
        timer: setTimeout(() => finish(id), kind === "ping" ? 3_200 : 2_400),
      };
      active.set(id, effect);
      const targetName = nameOf(scene, target);
      if (kind === "ping" && source) {
        const sourceName = nameOf(scene, source);
        options.onAnnouncement(`${sourceName} sent a message to ${targetName}.`);
        options.onEndpointChange(source, {
          kind,
          role: "source",
          phase: "sent",
          label: "Sent to",
          peerName: targetName,
        });
        const showMessage = (phase: "incoming" | "impact") => {
          options.onEndpointChange(target, {
            kind,
            role: "target",
            phase,
            label: "Message from",
            peerName: sourceName,
          });
        };
        effect.motion = animateMessage(options, id, source, target, () => showMessage("impact"));
        showMessage(effect.motion ? "incoming" : "impact");
      } else {
        const label = cue.label ?? CODEC_EFFECT_LABELS[kind];
        options.onAnnouncement(`${targetName}. ${label}.`);
        options.onEndpointChange(target, { kind, role: "target", phase: "impact", label });
      }
      return true;
    },
    playMany(cues, scene) {
      return [...cues]
        .sort((a, b) => b.priority - a.priority)
        .reduce((count, cue) => count + (this.play(cue, scene) ? 1 : 0), 0);
    },
    refreshLayout() {
      for (const effect of active.values()) effect.motion?.refresh();
    },
    cancelAll() {
      for (const id of active.keys()) finish(id);
    },
  };
}

function nameOf(scene: CodecScene, instanceId: string): string {
  return (
    scene.panels.find((panel) => panel.instance_id === instanceId)?.identity.display_name ??
    "Unknown agent"
  );
}

type PingRect = Pick<DOMRect, "left" | "top" | "width" | "height">;
type Point = { x: number; y: number };

/** Aim at the lower outside of the portraits, leaving the eyes and nameplates clear. */
export function measurePingGeometry(source: PingRect, target: PingRect): MessageArc {
  const dx = target.left + target.width / 2 - source.left - source.width / 2;
  const dy = target.top + target.height / 2 - source.top - source.height / 2;
  const horizontal = Math.abs(dx) >= Math.abs(dy);
  const anchor = (rect: PingRect, direction: number): Point => ({
    x: rect.left + rect.width * (0.5 + (horizontal ? Math.sign(dx) * direction * 0.19 : 0.18)),
    y: rect.top + rect.height * (0.65 + (horizontal ? 0 : Math.sign(dy) * direction * 0.065)),
  });
  const start = anchor(source, 1);
  const end = anchor(target, -1);
  const distance = Math.hypot(end.x - start.x, end.y - start.y);
  const bend = Math.min(distance * 0.51, 320);
  const midX = (start.x + end.x) / 2;
  const midY = (start.y + end.y) / 2;
  return {
    start,
    end,
    control: {
      // Portraits occupy the left side of each card. Sweep out over the
      // interior so a vertical flight clears the eyes and sender label.
      x: horizontal ? midX : midX + Math.min(bend, 1.5 * Math.min(source.width, target.width)),
      y: horizontal ? Math.max(36, midY - bend) : midY,
    },
    duration: Math.min(1250, 830 + distance * 0.46),
  };
}

/** Follow elapsed time even on a throttled display. Limit any single jump
 * to a third of the flight so the plane stays visible after a long frame. */
export function pingProgress(previous: number, elapsed: number, duration: number): number {
  return Math.min(1, previous + 1 / 3, Math.max(previous, elapsed / duration));
}

function animateMessage(
  options: CodecEffectRuntimeOptions,
  id: string,
  source: string,
  target: string,
  onArrival: () => void,
): ActiveEffect["motion"] {
  const { layer, anchorRoot } = options;
  const view = layer.ownerDocument.defaultView;
  if (!view || options.reducedMotion()) return;

  const measure = () => {
    const anchors = anchorRoot.querySelectorAll<HTMLElement>("[data-codec-effect-anchor]");
    const bounds = (instanceId: string): PingRect | undefined => {
      for (const node of anchors) {
        if (node.dataset.codecEffectAnchor !== instanceId) continue;
        const rect = (
          node.querySelector("[data-codec-portrait-surface]") ?? node
        ).getBoundingClientRect();
        const left = Math.max(0, rect.left);
        const top = Math.max(0, rect.top);
        const width = Math.min(view.innerWidth, rect.right) - left;
        const height = Math.min(view.innerHeight, rect.bottom) - top;
        if (width >= 64 && height >= 64) return { left, top, width, height };
      }
    };
    const from = bounds(source);
    const to = bounds(target);
    if (!from || !to) return;
    const route = measurePingGeometry(from, to);
    if (Math.hypot(route.end.x - route.start.x, route.end.y - route.start.y) >= 36) return route;
  };

  const initial = measure();
  if (!initial) return;
  let geometry = initial;
  const canvas = layer.ownerDocument.createElement("canvas");
  const brush = canvas.getContext("2d");
  if (!brush) return;
  canvas.className = options.routeClass;
  canvas.dataset.codecEffect = id;
  canvas.dataset.effectKind = "ping";
  canvas.dataset.sourceInstance = source;
  canvas.dataset.targetInstance = target;
  // Allocate only the route and its halo. Bound pixel memory even on a 4K display.
  const fit = () => {
    const { start, end, control } = geometry;
    const x = Math.max(0, Math.floor(Math.min(start.x, end.x, control.x) - 160));
    const y = Math.max(0, Math.floor(Math.min(start.y, end.y, control.y) - 160));
    const w = Math.min(view.innerWidth, Math.ceil(Math.max(start.x, end.x, control.x) + 160)) - x;
    const h = Math.min(view.innerHeight, Math.ceil(Math.max(start.y, end.y, control.y) + 160)) - y;
    const scale = Math.min(2, view.devicePixelRatio || 1, Math.sqrt(1_800_000 / (w * h)));
    canvas.style.left = `${x}px`;
    canvas.style.top = `${y}px`;
    canvas.style.width = `${w}px`;
    canvas.style.height = `${h}px`;
    const width = Math.ceil(w * scale),
      height = Math.ceil(h * scale);
    if (canvas.width !== width) canvas.width = width;
    if (canvas.height !== height) canvas.height = height;
    brush.setTransform(scale, 0, 0, scale, -x * scale, -y * scale);
  };
  let progress = 0;
  const startedAt = view.performance.now();
  let arrivedAt: number | undefined;
  let frame = 0;
  let stopped = false;
  const stop = () => {
    stopped = true;
    view.cancelAnimationFrame(frame);
    canvas.remove();
  };
  const animate = (now: number) => {
    if (stopped) return;
    const elapsed = Math.max(0, now - startedAt);
    progress = pingProgress(progress, elapsed - GATHER_MS, geometry.duration);
    if (progress === 1 && arrivedAt === undefined) {
      arrivedAt = now;
      onArrival();
    }
    const arrival = arrivedAt === undefined ? 0 : now - arrivedAt;
    if (arrival >= ARRIVAL_MS) return stop();
    brush.save();
    brush.resetTransform();
    brush.clearRect(0, 0, canvas.width, canvas.height);
    brush.restore();
    paintMessage(brush, geometry, elapsed, progress, arrival);
    frame = view.requestAnimationFrame(animate);
  };
  fit();
  layer.appendChild(canvas);
  frame = view.requestAnimationFrame(animate);
  return {
    stop,
    refresh() {
      if (stopped) return;
      const next = measure();
      if (!next || options.reducedMotion()) {
        stop();
        if (arrivedAt === undefined) onArrival();
        return;
      }
      geometry = next;
      fit();
    },
  };
}
