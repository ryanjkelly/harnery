import type { EventAdapterIdV3 } from "./adapter-id.ts";
import { canonicalJsonV3, sha256V3 } from "./canonical.ts";

export type CapabilitySupportV3 = "native" | "derived" | "conditional" | "unsupported";

export type AdapterDurationCapabilityV3 = "turn_duration" | "tool_duration";

export type CursorExecutionModeV3 = "local" | "cloud" | "unknown";

export type AdapterWaitKindV3 =
  | "permission"
  | "needs_input"
  | "decision"
  | "approval"
  | "scheduled"
  | "rate_limit"
  | "unknown";

export const ADAPTER_WAIT_KINDS_V3: readonly AdapterWaitKindV3[] = [
  "permission",
  "needs_input",
  "decision",
  "approval",
  "scheduled",
  "rate_limit",
  "unknown",
] as const;

export interface WaitKindCapabilityV3 {
  span_delivery: CapabilitySupportV3;
  turn_completeness: CapabilitySupportV3;
}

export type BaseAdapterSignalV3 =
  | "session_start"
  | "session_end"
  | "prompt"
  | "turn_id"
  | "turn_completion"
  | "assistant_reply_text"
  | "tool_request"
  | "tool_result"
  | "tool_failure"
  | "tool_call_id"
  | "tool_duration"
  | "permission"
  | "subagent"
  | "shell"
  | "pre_compaction"
  | "post_compaction"
  | "context_usage"
  | "model_identity";

export type AdapterSignalV3 =
  | BaseAdapterSignalV3
  | "model_usage"
  | "inference_timing"
  | "harness_timing"
  | "capability_drift";

export interface AdapterCapabilityProfileV3 {
  format: "harnery-v3-adapter-capabilities";
  format_version: 1;
  adapter: EventAdapterIdV3;
  signals: Record<AdapterSignalV3, CapabilitySupportV3>;
}

const SHARED_SIGNAL_SUPPORT = {
  session_start: "native",
  prompt: "native",
  turn_completion: "native",
  assistant_reply_text: "native",
  tool_request: "native",
  tool_result: "native",
  tool_failure: "native",
  tool_call_id: "native",
  tool_duration: "derived",
  subagent: "native",
  shell: "native",
  pre_compaction: "native",
  model_identity: "conditional",
} as const;

const BASE_SIGNAL_SUPPORT: Record<
  EventAdapterIdV3,
  Record<BaseAdapterSignalV3, CapabilitySupportV3>
> = {
  "claude-code": {
    ...SHARED_SIGNAL_SUPPORT,
    session_end: "native",
    turn_id: "conditional",
    permission: "native",
    post_compaction: "native",
    context_usage: "conditional",
  },
  codex: {
    ...SHARED_SIGNAL_SUPPORT,
    session_end: "native",
    turn_id: "native",
    permission: "native",
    post_compaction: "native",
    context_usage: "derived",
  },
  cursor: {
    ...SHARED_SIGNAL_SUPPORT,
    session_end: "native",
    turn_id: "unsupported",
    tool_request: "conditional",
    tool_result: "conditional",
    tool_failure: "conditional",
    tool_call_id: "conditional",
    tool_duration: "conditional",
    shell: "conditional",
    permission: "conditional",
    post_compaction: "unsupported",
    context_usage: "conditional",
  },
  opencode: {
    ...SHARED_SIGNAL_SUPPORT,
    // OpenCode sessions are persistent server objects, and the plugin reports
    // an end only when one is deleted (session.deleted), so end is conditional.
    // A turn ends with session.execution.succeeded, failed or interrupted. Only
    // the prompt hook names the turn, by the user message id.
    session_end: "conditional",
    turn_id: "conditional",
    permission: "native",
    // The plugin reports a compaction before it runs and after it succeeds.
    // Context use is derived from per-call tokens and the model catalog's
    // limit, which the catalog does not have for every model.
    post_compaction: "native",
    context_usage: "conditional",
  },
  antigravity: {
    ...SHARED_SIGNAL_SUPPORT,
    // Antigravity ships SessionStart, PreInvocation, PreToolUse, PostToolUse
    // (with error), PostInvocation, and Stop. It has no SessionEnd,
    // PermissionRequest, SubagentStart/Stop, or compaction hooks today.
    session_end: "unsupported",
    turn_id: "conditional",
    permission: "unsupported",
    subagent: "unsupported",
    pre_compaction: "unsupported",
    post_compaction: "unsupported",
    context_usage: "conditional",
  },
  openclaw: {
    session_start: "conditional",
    session_end: "native",
    prompt: "native",
    turn_id: "native",
    turn_completion: "native",
    assistant_reply_text: "unsupported",
    tool_request: "native",
    tool_result: "native",
    tool_failure: "conditional",
    tool_call_id: "native",
    tool_duration: "unsupported",
    permission: "unsupported",
    subagent: "unsupported",
    shell: "native",
    pre_compaction: "unsupported",
    post_compaction: "unsupported",
    context_usage: "unsupported",
    model_identity: "unsupported",
  },
};

function profile(
  adapter: EventAdapterIdV3,
  economics: Pick<Record<AdapterSignalV3, CapabilitySupportV3>, "model_usage" | "inference_timing">,
  harnessTiming: CapabilitySupportV3 = "derived",
): AdapterCapabilityProfileV3 {
  return {
    format: "harnery-v3-adapter-capabilities",
    format_version: 1,
    adapter,
    signals: {
      ...BASE_SIGNAL_SUPPORT[adapter],
      ...economics,
      harness_timing: harnessTiming,
      capability_drift: "derived",
    },
  };
}

export const ADAPTER_CAPABILITY_PROFILES_V3: Record<EventAdapterIdV3, AdapterCapabilityProfileV3> =
  {
    "claude-code": profile("claude-code", {
      model_usage: "conditional",
      inference_timing: "unsupported",
    }),
    codex: profile("codex", {
      model_usage: "conditional",
      inference_timing: "unsupported",
    }),
    cursor: profile("cursor", {
      model_usage: "unsupported",
      inference_timing: "unsupported",
    }),
    opencode: profile("opencode", {
      model_usage: "conditional",
      inference_timing: "unsupported",
    }),
    antigravity: profile("antigravity", {
      model_usage: "conditional",
      inference_timing: "unsupported",
    }),
    openclaw: profile(
      "openclaw",
      {
        model_usage: "unsupported",
        inference_timing: "unsupported",
      },
      "unsupported",
    ),
  };

/**
 * Profiles a published release declared and a later one changed. An older
 * runtime replaces any epoch that does not approve all of its own profiles, so
 * new epochs keep approving these and both releases can serve one root. Add
 * the old digest here whenever a published profile changes.
 */
export const SUPERSEDED_CAPABILITY_PROFILE_DIGESTS_V3: readonly `sha256:${string}`[] = [
  // OpenCode through 0.59.0, before post-compaction and context support.
  "sha256:bd78b776766d986519a0576c35ba8baf18d1a44bfa26ccffa8498db6225398f3",
];

/**
 * Every other profile digest an earlier build declared. New epochs do not
 * approve these. They are listed so that an old epoch is recognized as old: a
 * digest in neither list nor in the current profiles was written by a newer
 * release. Never remove one.
 */
export const RETIRED_CAPABILITY_PROFILE_DIGESTS_V3: readonly `sha256:${string}`[] = [
  // claude-code
  "sha256:1f8c37044a0ccad01d69c4aeaacf8774a7997fb0e9d3047527e29fead157733d",
  "sha256:5155aa06fc522bf9e8ff5a625ef7650319c317e9c5db62f08e868172e1dd03bd",
  "sha256:964511ec17cfb2a3e27724888574b95a21314dfb2362f4436e4256555eec36af",
  "sha256:d64e96f0df5d1adc4bb55f68878e13ae1f3e2a995311eae7e0f7c9ef0e7a5963",
  // codex
  "sha256:197c388795d2a8185b13e5f8891c08db24e74cf96450e982c1d1cac7188d3af7",
  "sha256:2c81e70bf765c217d5f41ca4ba7e537415ec646d4f9633761fd254ce05623061",
  "sha256:4016ebd43ad27d5121271ca0023aaa807e3a51ab61f713e9b8ec64f0789ffd37",
  "sha256:777ef919e822efb90966ad33c7bad6fef24a263e5dc9dd7df41ba7639f6fdd9c",
  "sha256:86fb8b79cbd7c9fa30e7bdcc8742b175935319bb3063db12b9c078a1d7f1966c",
  // cursor
  "sha256:5d6537b841cc645003b5b767ac0ad02d856b87e9e80314f81bb9faaabc05f17b",
  "sha256:a7bead41f91774d5ef37e83005bba39f639d440343743e385fe6fea74d75f117",
  "sha256:ad6bc4790a2798ebacb92a7d45e636b277a2d6dcd65461cabd333a4fc55c9b2d",
  "sha256:c909f36cc1b50d2529856dad1b9726b20502bd975413c34b802226a7b15cf154",
  // antigravity
  "sha256:0830f868351533e58706f7140f55aa9b031fbe05db158036528220bb531bab63",
  // openclaw
  "sha256:d7af8790fe03bb61d1d289fe174a0a59cd784e8ca72a8678e61d4cf72053911c",
];

/** Every profile digest a new epoch approves, sorted. */
export function approvedCapabilityProfileDigestsV3(): string[] {
  const current = Object.values(ADAPTER_CAPABILITY_PROFILES_V3).map((profile) =>
    sha256V3(canonicalJsonV3(profile)),
  );
  return [...new Set<string>([...current, ...SUPERSEDED_CAPABILITY_PROFILE_DIGESTS_V3])].sort();
}

/**
 * True for a session that started under an earlier release's profile that every
 * new epoch still approves. It keeps that profile, so both releases can go on
 * recording it.
 */
export function supersededCapabilityProfileV3(profile: `cap_${string}`): boolean {
  return (SUPERSEDED_CAPABILITY_PROFILE_DIGESTS_V3 as readonly string[]).includes(
    `sha256:${profile.slice("cap_".length)}`,
  );
}

/** Control and route reason for an epoch approving a profile this runtime has never heard of. */
export const EPOCH_CAPABILITY_UNKNOWN_REASON_V3 = "epoch_capability_unknown" as const;

/**
 * What the profiles an epoch approves say about it, as this runtime sees them.
 *
 * | The epoch's approved digests | Verdict |
 * |---|---|
 * | Hold every current profile of this runtime | `current`; further digests do not matter |
 * | Miss one, and all are known | `stale`: an older epoch this runtime may replace |
 * | Miss one, and hold a digest this runtime does not know | `unknown`: a newer release wrote it; block this runtime only |
 */
export function epochCapabilityVerdictV3(
  approvedDigests: readonly string[],
): "current" | "stale" | "unknown" {
  const approved = new Set(approvedDigests);
  const current = Object.values(ADAPTER_CAPABILITY_PROFILES_V3).map((profile) =>
    sha256V3(canonicalJsonV3(profile)),
  );
  if (current.every((digest) => approved.has(digest))) return "current";
  const known = new Set<string>([
    ...approvedCapabilityProfileDigestsV3(),
    ...RETIRED_CAPABILITY_PROFILE_DIGESTS_V3,
  ]);
  return approvedDigests.every((digest) => known.has(digest)) ? "stale" : "unknown";
}

export function adapterCapabilityProfileV3(adapter: EventAdapterIdV3): AdapterCapabilityProfileV3 {
  return ADAPTER_CAPABILITY_PROFILES_V3[adapter];
}

export function adapterCapabilityProfileDigestV3(adapter: EventAdapterIdV3): `cap_${string}` {
  return `cap_${sha256V3(canonicalJsonV3(adapterCapabilityProfileV3(adapter))).slice(7)}`;
}

export function adapterSignalSupportV3(
  adapter: EventAdapterIdV3,
  signal: AdapterSignalV3,
): CapabilitySupportV3 {
  return adapterCapabilityProfileV3(adapter).signals[signal];
}

/**
 * Duration support for terminal spans. Tool duration is part of the digested
 * adapter profile. Turn duration predates that profile dimension, so keep its
 * compatibility-preserving classification here until the next contract major.
 */
export function adapterDurationSupportV3(
  adapter: EventAdapterIdV3,
  capability: AdapterDurationCapabilityV3,
): CapabilitySupportV3 {
  if (capability === "tool_duration") {
    return adapterSignalSupportV3(adapter, "tool_duration");
  }
  return adapter === "openclaw" ? "unsupported" : "derived";
}

/**
 * Adapter hooks only expose permission waits today. Other wait kinds can be
 * authored by coordination producers, but they are not observable from an
 * adapter's native turn channel.
 */
export function adapterWaitKindSupportV3(
  adapter: EventAdapterIdV3,
  kind: AdapterWaitKindV3,
): CapabilitySupportV3 {
  return kind === "permission" ? adapterSignalSupportV3(adapter, "permission") : "unsupported";
}

/** No current adapter supplies an independent completed-turn wait aggregate. */
export function adapterTurnWaitCountSupportV3(_adapter: EventAdapterIdV3): CapabilitySupportV3 {
  return "unsupported";
}

/**
 * Per-kind wait matrix for native adapter turns. Span delivery and independent
 * completed-turn completeness are deliberately separate: observing a span
 * never proves that an absent span means zero.
 */
export function adapterWaitCoverageMatrixV3(
  adapter: EventAdapterIdV3,
): Record<AdapterWaitKindV3, WaitKindCapabilityV3> {
  return Object.fromEntries(
    ADAPTER_WAIT_KINDS_V3.map((kind) => [
      kind,
      {
        span_delivery: adapterWaitKindSupportV3(adapter, kind),
        turn_completeness: adapterTurnWaitCountSupportV3(adapter),
      },
    ]),
  ) as Record<AdapterWaitKindV3, WaitKindCapabilityV3>;
}

/**
 * Local Cursor sessions expose the generic tool channel. Cloud/private-worker
 * sessions cannot guarantee whole-turn delivery because hooks may start only
 * after the execution environment becomes writable.
 */
export function cursorToolChannelSupportV3(mode: CursorExecutionModeV3): CapabilitySupportV3 {
  if (mode === "local") return "native";
  if (mode === "cloud") return "unsupported";
  return "conditional";
}
