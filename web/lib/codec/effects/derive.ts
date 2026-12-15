import type { CodecPanelScene, CodecScene, CodecTransient } from "../contracts";
import type {
  CodecEffectCue,
  CodecEffectKind,
  CodecEffectPreview,
  CodecEffectPriority,
} from "./contracts";

const priority: Record<CodecEffectKind, CodecEffectPriority> = {
  ping: 3,
  resumed: 1,
  input: 2,
  blocked: 2,
  error: 2,
  passed: 1,
  completed: 2,
  online: 2,
  unblocked: 2,
  restored: 2,
  "dependency-completed": 2,
};

interface DeriveCodecEffectsOptions {
  seenTransientIds?: ReadonlySet<string>;
}

/** Translate truthful scene changes into presentation-only effect requests.
 * Initial snapshots never call this with animation enabled, so opening Codec
 * cannot manufacture a celebration from old state. */
export function deriveCodecEffects(
  previous: CodecScene,
  next: CodecScene,
  options: DeriveCodecEffectsOptions = {},
): CodecEffectCue[] {
  const cues: CodecEffectCue[] = [];
  const seen = options.seenTransientIds ?? new Set<string>();

  for (const transient of next.transients) {
    if (seen.has(transient.cue_id)) continue;
    const cue = effectForTransient(transient);
    if (cue) cues.push(cue);
  }

  const previousPanels = new Map(previous.panels.map((panel) => [panel.instance_id, panel]));
  for (const panel of next.panels) {
    const prior = previousPanels.get(panel.instance_id);
    if (!prior) continue;
    const cue = effectForPanelChange(prior, panel);
    if (cue) cues.push(cue);
  }

  return cues;
}

export function effectForPreview(preview: CodecEffectPreview): CodecEffectCue {
  return {
    id: `preview:${preview.kind}:${preview.sequence}`,
    kind: preview.kind,
    targetInstanceId: preview.targetInstanceId,
    ...(preview.sourceInstanceId ? { sourceInstanceId: preview.sourceInstanceId } : {}),
    priority: priority[preview.kind],
  };
}

function effectForTransient(transient: CodecTransient): CodecEffectCue | undefined {
  const { from_instance_id: source, to_instance_id: target } = transient;
  if (!target) return undefined;
  const kind = transient.kind === "message" ? "ping" : transient.kind;
  if (kind === "ping" && (!source || source === target)) return undefined;
  return {
    id: `transient:${transient.cue_id}`,
    kind,
    targetInstanceId: target,
    ...(kind === "ping" ? { sourceInstanceId: source } : {}),
    priority: priority[kind],
  };
}

function effectForPanelChange(
  previous: CodecPanelScene,
  next: CodecPanelScene,
): CodecEffectCue | undefined {
  if (next.presence.value !== "online") return undefined;
  const cue = (kind: CodecEffectKind): CodecEffectCue => ({
    id: `${kind}:${next.instance_id}:${next.updated_at}`,
    kind,
    targetInstanceId: next.instance_id,
    priority: priority[kind],
  });
  if (previous.presence.value === "online") {
    if (next.activity.value === "needs-input" && previous.activity.value !== "needs-input")
      return cue("input");
    if (next.lifecycle.value === "blocked" && previous.lifecycle.value !== "blocked")
      return cue("blocked");
    if (next.lifecycle.value === "done" && previous.lifecycle.value === "active")
      return cue("completed");
    if (next.attention.value === "error" && previous.attention.value !== "error")
      return cue("error");
  }
  if (previous.lifecycle.value === "blocked" && next.lifecycle.value === "active") {
    return cue("unblocked");
  }
  if (previous.telemetry?.value === "degraded" && next.telemetry?.value === "healthy") {
    return cue("restored");
  }
  if (previous.presence.value === "offline") return cue("online");
  if (
    previous.presence.value === "online" &&
    next.attention.value === "completion" &&
    previous.attention.value !== "completion"
  ) {
    const action = next.recent_actions.find((action) =>
      next.attention.evidence_event_ids?.includes(action.event_id),
    );
    if (action?.outcome === "ok" && (action.category === "build" || action.category === "test"))
      return cue("passed");
  }
  // A successful tool call is routine and says nothing about task completion.
  // Only show the transition into work when the previous state is known.
  if (
    previous.presence.value === "online" &&
    (previous.activity.value === "idle" || previous.activity.value === "needs-input") &&
    next.activity.value === "working" &&
    next.lifecycle.value === "active" &&
    next.telemetry?.value !== "degraded"
  ) {
    return cue("resumed");
  }
  return undefined;
}
