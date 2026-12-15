import type { CodecScene } from "../contracts";

export const CODEC_EFFECT_LABELS = {
  ping: "Message",
  delegated: "Task assigned",
  resumed: "Work resumed",
  input: "Needs input",
  blocked: "Task blocked",
  error: "Recent error",
  passed: "Check passed",
  completed: "Task complete",
  artifact: "Artifact created",
  online: "Back online",
  unblocked: "Unblocked",
  restored: "Telemetry restored",
  "dependency-completed": "Dependency completed",
} as const;

export type CodecEffectKind = keyof typeof CODEC_EFFECT_LABELS;
export type RouteEffectKind = "ping" | "delegated" | "dependency-completed";

export function isRouteEffect(kind: CodecEffectKind): kind is RouteEffectKind {
  return kind === "ping" || kind === "delegated" || kind === "dependency-completed";
}
export type CodecEffectPriority = 1 | 2 | 3;

/** A presentation-only request. Effect ids are deterministic so repeated
 * snapshots cannot replay the same moment. */
export interface CodecEffectCue {
  id: string;
  kind: CodecEffectKind;
  targetInstanceId: string;
  sourceInstanceId?: string;
  priority: CodecEffectPriority;
  label?: "Context restored" | "Delegated task done" | "Artifact published";
}

export interface CodecEffectPreview {
  sequence: number;
  kind: CodecEffectKind;
  targetInstanceId: string;
  sourceInstanceId?: string;
}

export interface CodecEffectEndpoint {
  kind: CodecEffectKind;
  role: "source" | "target";
  phase: "sent" | "incoming" | "impact";
  label: string;
  peerName?: string;
}

export type CodecEffectEndpointMap = Record<string, CodecEffectEndpoint>;

export interface CodecEffectRuntimeHandle {
  play(cue: CodecEffectCue, scene: CodecScene): boolean;
  playMany(cues: readonly CodecEffectCue[], scene: CodecScene): number;
  refreshLayout(): void;
  cancelAll(): void;
}
