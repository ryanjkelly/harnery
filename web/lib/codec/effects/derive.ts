import type { CodecPanelScene, CodecScene, CodecTransient } from "../contracts";
import { CODEC_FEED_STALE_AFTER_MS } from "../feed-health";
import type {
  CodecEffectCue,
  CodecEffectKind,
  CodecEffectPreview,
  CodecEffectPriority,
} from "./contracts";

const priority: Record<CodecEffectKind, CodecEffectPriority> = {
  ping: 3,
  delegated: 2,
  resumed: 1,
  input: 2,
  blocked: 2,
  error: 2,
  passed: 1,
  completed: 2,
  artifact: 1,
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

  const previousPanels = new Map(previous.panels.map((panel) => [panel.instance_id, panel]));
  const online = new Set(
    next.panels.filter((p) => p.presence.value === "online").map((p) => p.instance_id),
  );
  for (const transient of next.transients) {
    if (seen.has(transient.cue_id)) continue;
    const cue = effectForTransient(transient, online);
    if (cue) cues.push(cue);
  }

  const start = Date.parse(previous.generated_at);
  const end = Date.parse(next.generated_at);
  for (const panel of next.panels) {
    const prior = previousPanels.get(panel.instance_id);
    const cue = prior && effectForPanelChange(prior, panel);
    if (cue) cues.push(cue);
    const parent = panel.parent_instance_id;
    if (
      parent?.provenance !== "event" ||
      parent.value === panel.instance_id ||
      !online.has(parent.value) ||
      !online.has(panel.instance_id)
    )
      continue;
    // A completed child is a fact about that assignment, not the parent's task.
    if (cue?.kind === "completed") {
      cues.push({
        id: `child:${cue.id}`,
        kind: "dependency-completed",
        label: "Delegated task done",
        sourceInstanceId: panel.instance_id,
        targetInstanceId: parent.value,
        priority: priority["dependency-completed"],
      });
      continue;
    }

    // A new child may first appear in this very frame. Repeated activity
    // can refresh its parent evidence, which is not another assignment.
    const proof = parent.evidence_event_ids?.[0];
    const at = Date.parse(parent.observed_at);
    if (
      proof &&
      previous.freshness.value === "live" &&
      next.freshness.value === "live" &&
      previousPanels.get(parent.value)?.presence.value === "online" &&
      prior?.parent_instance_id?.value !== parent.value &&
      panel.lifecycle.value !== "done" &&
      end > start &&
      at >= Math.max(start - 999, end - CODEC_FEED_STALE_AFTER_MS) &&
      at <= end
    ) {
      cues.push({
        id: `delegated:${proof}`,
        kind: "delegated",
        sourceInstanceId: parent.value,
        targetInstanceId: panel.instance_id,
        priority: priority.delegated,
      });
    }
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

function effectForTransient(
  transient: CodecTransient,
  online: ReadonlySet<string>,
): CodecEffectCue | undefined {
  const { from_instance_id: source, to_instance_id: target } = transient;
  if (!target) return undefined;
  const kind = transient.kind === "message" ? "ping" : transient.kind;
  if (kind === "ping" && (!source || source === target)) return undefined;
  return {
    id: `transient:${transient.cue_id}`,
    kind,
    targetInstanceId: target,
    ...(kind === "ping" || (source && source !== target && online.has(source) && online.has(target))
      ? { sourceInstanceId: source }
      : {}),
    priority: priority[kind],
  };
}

function effectForPanelChange(
  previous: CodecPanelScene,
  next: CodecPanelScene,
): CodecEffectCue | undefined {
  if (next.presence.value !== "online") return undefined;
  const cue = (kind: CodecEffectKind, event = next.updated_at): CodecEffectCue => ({
    id: `${kind}:${next.instance_id}:${event}`,
    kind,
    targetInstanceId: next.instance_id,
    priority: priority[kind],
  });
  const attentionId = next.attention.evidence_event_ids?.[0];
  const freshAttention =
    previous.attention.value !== next.attention.value ||
    (attentionId && !previous.attention.evidence_event_ids?.includes(attentionId));
  if (previous.presence.value === "online") {
    if (next.activity.value === "needs-input" && previous.activity.value !== "needs-input")
      return cue("input");
    if (next.lifecycle.value === "blocked" && previous.lifecycle.value !== "blocked")
      return cue("blocked");
    if (next.lifecycle.value === "done" && previous.lifecycle.value === "active")
      return cue("completed", next.lifecycle.evidence_event_ids?.[0] ?? next.lifecycle.observed_at);
    if (next.attention.value === "error" && freshAttention) return cue("error", attentionId);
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
    freshAttention
  ) {
    const action = next.recent_actions.find((action) =>
      next.attention.evidence_event_ids?.includes(action.event_id),
    );
    if (action?.outcome === "ok" && (action.category === "build" || action.category === "test"))
      return cue("passed", action.event_id);
  }
  const context = next.context_usage;
  if (
    previous.presence.value === "online" &&
    previous.telemetry_reason?.value === "context-observation-missing" &&
    next.telemetry?.value !== "degraded" &&
    context?.provenance === "event" &&
    Date.parse(context.observed_at) > Date.parse(previous.telemetry_reason.observed_at) &&
    context.observed_at !== previous.context_usage?.observed_at
  ) {
    return { ...cue("restored", context.observed_at), label: "Context restored" };
  }
  const artifact = next.artifact_cue;
  const artifactId = artifact?.evidence_event_ids?.[0];
  if (
    previous.presence.value === "online" &&
    artifact?.provenance === "event" &&
    artifactId &&
    !previous.artifact_cue?.evidence_event_ids?.includes(artifactId)
  ) {
    if (artifact.value.operation === "created") return cue("artifact", artifactId);
    if (artifact.value.operation === "published")
      return { ...cue("artifact", artifactId), label: "Artifact published" };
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
