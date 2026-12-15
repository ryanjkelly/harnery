import type { CodecScene } from "../contracts";
import { CodecEffectBudget } from "./budget";
import {
  CODEC_EFFECT_LABELS,
  type CodecEffectCue,
  type CodecEffectEndpoint,
  type CodecEffectRuntimeHandle,
} from "./contracts";

export interface CodecEffectRuntimeOptions {
  layer: HTMLElement;
  anchorRoot: HTMLElement;
  classes: { route: string; guide: string; sender: string; receiver: string; envelope: string };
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
        const label = CODEC_EFFECT_LABELS[kind];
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

interface PingGeometry {
  start: Point;
  end: Point;
  control: Point;
  duration: number;
}

/** Start and finish just inside the facing edges. Adjacent cards still have
 * room for a visible transfer without a path across their entire contents. */
export function measurePingGeometry(source: PingRect, target: PingRect): PingGeometry {
  const dx = target.left + target.width / 2 - (source.left + source.width / 2);
  const dy = target.top + target.height / 2 - (source.top + source.height / 2);
  const inset = (rect: PingRect, direction: number): Point => {
    const ratio = Math.max(Math.abs(dx) / rect.width, Math.abs(dy) / rect.height);
    const reach = ratio > 0 ? Math.min(0.36, 0.36 / ratio) : 0;
    return {
      x: rect.left + rect.width / 2 + direction * dx * reach,
      y: rect.top + rect.height / 2 + direction * dy * reach,
    };
  };
  const start = inset(source, 1);
  const end = inset(target, -1);
  const distance = Math.hypot(end.x - start.x, end.y - start.y);
  // Bend towards the top on horizontal trips, towards the left on vertical
  // ones. Cap the arc inside the smaller card, including compact grid rows.
  const horizontal = Math.abs(dx) >= Math.abs(dy);
  const bend = Math.min(
    92,
    distance * 0.26,
    (horizontal ? Math.min(source.height, target.height) : Math.min(source.width, target.width)) *
      0.24,
  );
  return {
    start,
    end,
    control: {
      x: (start.x + end.x) / 2 - (horizontal ? 0 : bend),
      y: (start.y + end.y) / 2 - (horizontal ? bend : 0),
    },
    duration: Math.min(1_250, 720 + distance * 0.45),
  };
}

/** Cubic ease-in-out along the same quadratic Bézier drawn by the SVG guide. */
export function measurePingFlightFrame(geometry: PingGeometry, progress: number): Point {
  const { start, end, control } = geometry;
  const p = Math.max(0, Math.min(1, progress));
  const t = p * p * (3 - 2 * p);
  const coordinate = (axis: keyof Point) =>
    (1 - t) ** 2 * start[axis] + 2 * t * (1 - t) * control[axis] + t ** 2 * end[axis];
  return { x: coordinate("x"), y: coordinate("y") };
}

/** Follow elapsed time even on a throttled display. Limit any single jump
 * to a third of the path so the envelope stays visible after a long frame. */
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
  const { layer, anchorRoot, classes } = options;
  const view = layer.ownerDocument.defaultView;
  if (!view || options.reducedMotion()) return;

  const measure = () => {
    const anchors = anchorRoot.querySelectorAll<HTMLElement>("[data-codec-effect-anchor]");
    const bounds = (instanceId: string): PingRect | undefined => {
      for (const node of anchors) {
        if (node.dataset.codecEffectAnchor !== instanceId) continue;
        const rect = node.getBoundingClientRect();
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
  const svg = <T extends keyof SVGElementTagNameMap>(tag: T, className: string) => {
    const node = layer.ownerDocument.createElementNS("http://www.w3.org/2000/svg", tag);
    node.setAttribute("class", className);
    return node;
  };
  const route = svg("svg", classes.route);
  route.dataset.codecEffect = id;
  route.dataset.effectKind = "ping";
  route.dataset.sourceInstance = source;
  route.dataset.targetInstance = target;
  const guide = svg("path", classes.guide);
  const sender = svg("circle", classes.sender);
  const receiver = svg("circle", classes.receiver);
  const envelope = svg("g", classes.envelope);
  const disc = svg("circle", "");
  disc.setAttribute("r", "13");
  const icon = svg("path", "");
  icon.setAttribute("d", "M-7 -5 H7 V5 H-7 Z M-7 -5 L0 0 L7 -5");
  envelope.append(disc, icon);
  route.append(guide, sender, receiver, envelope);

  let progress = 0;
  const startedAt = view.performance.now();
  let frame = 0;
  let stopped = false;
  const placeEnvelope = () => {
    const { x, y } = measurePingFlightFrame(geometry, progress);
    envelope.setAttribute("transform", `translate(${x} ${y})`);
    route.style.opacity = String(Math.min(1, progress * 8, (1 - progress) * 8));
  };
  const draw = () => {
    const { start, end, control } = geometry;
    guide.setAttribute("d", `M${start.x} ${start.y} Q${control.x} ${control.y} ${end.x} ${end.y}`);
    for (const [dot, position] of [
      [sender, start],
      [receiver, end],
    ] as const) {
      dot.setAttribute("cx", String(position.x));
      dot.setAttribute("cy", String(position.y));
      dot.setAttribute("r", "4");
    }
    placeEnvelope();
  };
  const stop = () => {
    stopped = true;
    view.cancelAnimationFrame(frame);
    route.remove();
  };
  const arrive = () => {
    stop();
    onArrival();
  };
  const animate = (now: number) => {
    progress = pingProgress(progress, now - startedAt, geometry.duration);
    if (progress === 1) return arrive();
    placeEnvelope();
    frame = view.requestAnimationFrame(animate);
  };
  draw();
  layer.appendChild(route);
  frame = view.requestAnimationFrame(animate);
  return {
    stop,
    refresh() {
      if (stopped) return;
      const next = measure();
      if (!next || options.reducedMotion()) return arrive();
      geometry = next;
      draw();
    },
  };
}
