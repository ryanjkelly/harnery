import { COORD_NAMES } from "../../../src/core/agents/state/name-pool";
import type { BroadcastAgent, BroadcastFrame } from "../../../src/core/presence/broadcast";
import {
  CODEC_SCHEMA_VERSION,
  type CodecActionCategory,
  type CodecContextBand,
  type CodecPanelScene,
  type CodecScene,
  FALLBACK_PACK,
  type Presented,
} from "./contracts";
import { deriveExpressiveChannels, type ExpressiveAction } from "./expression";
import { CODEC_FEED_STALE_AFTER_MS } from "./feed-health";
import { deriveRelationships } from "./relationships";
import { tuningFromModel } from "./runtime-labels";

export interface BroadcastSnapshot {
  frames: BroadcastFrame[];
  now: number;
}

type Portrait = Pick<CodecPanelScene["character"], "pack_id" | "pack_version">;
// Only the built-in pack manifests enter the viewer. No filesystem or registry.
declare const __CODEC_PACKS__: Portrait[];
const builtIn = typeof __CODEC_PACKS__ === "undefined" ? [] : __CODEC_PACKS__;

function character(
  agent: BroadcastAgent,
  packs: readonly Portrait[],
): CodecPanelScene["character"] {
  if (!packs.length) return FALLBACK_PACK;
  // Match the two alphabet passes in packs.ts. A machine or roster change
  // must not reassign a canonical name to a different character.
  const index = (COORD_NAMES as readonly string[]).indexOf(agent.name);
  const letter = index % 26;
  const slot = Math.floor(index / 26) % 2 === 0 ? letter + 1 : 27 + (letter ^ 1);
  const named = index >= 0 && packs.find((p) => Number(p.pack_id.slice(1, 3)) === slot);
  const pack = named || packs[Number.parseInt(agent.id.slice(0, 8), 16) % packs.length];
  return pack
    ? { pack_id: pack.pack_id, pack_version: pack.pack_version, neutral_motion: true }
    : FALLBACK_PACK;
}

const captions: Record<CodecActionCategory, string> = {
  research: "Looking up information",
  diagnostic: "Checking the details",
  build: "Building the project",
  edit: "Making changes",
  test: "Running tests",
  coordinate: "Coordinating with other agents",
  other: "Running a tool",
};

// The publisher already aliases identifiers. Scope them again here so a
// faulty peer cannot collide with another machine's React keys or cues.
const scoped = (frame: BroadcastFrame, id: string) => `${frame.machine}:${id}`;
// The wall can give a character a voice without transmitting a local
// summary, prompt, or generated monologue. Keep fiction out of status logic.
const asides: Record<CodecActionCategory, readonly string[]> = {
  research: [
    "Can I find a second source?",
    "One more clue might settle this.",
    "Where did that detail come from?",
  ],
  diagnostic: [
    "Which clue explains the whole thing?",
    "Time to follow the trail backward.",
    "What changed since the last check?",
  ],
  build: ["Will all the pieces fit together?", "Let's see how this comes together."],
  edit: [
    "A small change might do it.",
    "Does this read better now?",
    "One more pass over that bit.",
  ],
  test: [
    "What happens right at the limit?",
    "Let's try the awkward case first.",
    "Will this hold up on a second run?",
  ],
  coordinate: ["Who's got the other piece?", "Time to compare notes with the crew."],
  other: [],
};

const iso = (at: number) => new Date(at).toISOString();
function projection<T>(value: T, at: number): Presented<T> {
  return { value, observed_at: iso(at), provenance: "projection", confidence: "medium" };
}

/** Nobody asks a helper for a caption. Borrow the nearest lead's and name it. */
function inheritedTask(agent: BroadcastAgent, frame: BroadcastFrame): string | undefined {
  const seen = new Set([agent.id]);
  let id = agent.parent;
  while (id && !seen.has(id)) {
    seen.add(id);
    const lead = frame.agents.find((a) => a.id === id);
    if (lead?.title) return `Helping ${lead.name}: ${lead.title}`;
    id = lead?.parent;
  }
}

function panelFor(
  agent: BroadcastAgent,
  frame: BroadcastFrame,
  now: number,
  packs: readonly Portrait[],
  spoken: Set<string>,
): CodecPanelScene {
  const online = now - frame.at < 30_000;
  const presence = online ? "online" : "unknown";
  const activity = online ? agent.activity : "unknown";
  const lifecycle = online ? agent.lifecycle : "unknown";
  const band: CodecContextBand =
    agent.context === undefined
      ? "unknown"
      : agent.context >= 85
        ? "low"
        : agent.context >= 65
          ? "reduced"
          : "ample";
  const tuning = tuningFromModel(agent.harness ?? null, agent.model ?? null);
  const observed = iso(agent.at);
  const parent = frame.agents.find((a) => a.id === agent.parent && a.id !== agent.id);
  const actions: ExpressiveAction[] = agent.actions
    .filter((a) => a.at <= now && now - a.at < 120_000)
    .map((a) => ({
      event_id: scoped(frame, a.id),
      ts: iso(a.at),
      category: a.category,
      outcome: a.outcome,
    }))
    .reverse();
  const latest = actions.at(-1);
  if (latest?.outcome === "error") {
    latest.failure = {
      severity: "failure",
      first_event_id: latest.event_id,
      first_observed_at: latest.ts,
    };
  }
  const { expression, attention } = deriveExpressiveChannels(
    {
      presence,
      activity,
      contextBand: band,
      lastObservedAt: observed,
      openSubagents: frame.agents.filter((a) => a.parent === agent.id && a.lifecycle === "active")
        .length,
      lifecycleState: lifecycle === "unknown" ? undefined : { value: lifecycle, ts: observed },
      actions,
    },
    iso(now),
  );
  const inherited = agent.title ? undefined : inheritedTask(agent, frame);
  const panel: CodecPanelScene = {
    instance_id: scoped(frame, agent.id),
    machine: frame.machine,
    remote_source: {
      relay: projection(
        { state: online ? "fresh" : "aging", age_ms: Math.max(0, now - frame.at) },
        frame.at,
      ),
    },
    identity: {
      display_name: agent.name,
      ...(agent.title && { task: projection(agent.title, agent.at) }),
    },
    presence: projection(presence, agent.at),
    activity: projection(activity, agent.at),
    lifecycle: projection(lifecycle, agent.at),
    context_band: projection(band, agent.at),
    runtime: projection(
      {
        harness: agent.harness ?? null,
        model: agent.model ?? null,
        effort: agent.effort ?? tuning.effort,
        speed: agent.speed ?? tuning.speed,
      },
      agent.at,
    ),
    expression,
    attention,
    progress_rhythm: projection("unknown", agent.at),
    recent_actions: agent.actions.map((a) => ({
      event_id: scoped(frame, a.id),
      observed_at: iso(a.at),
      category: a.category,
      outcome: a.outcome,
    })),
    character: character(agent, packs),
    ...(inherited && { broadcastInheritedTask: inherited }),
    ...(!agent.title && !inherited && { broadcastUncaptioned: true }),
    updated_at: observed,
  };
  if (agent.context !== undefined) {
    panel.context_usage = projection(
      { used_percent: agent.context, remaining_percent: 100 - agent.context },
      agent.at,
    );
  }
  if (parent && agent.parentAt !== undefined) {
    // Only a timestamped handoff can drive a Director shot. Use a stable
    // alias for that single event, never the timestamp of a later heartbeat.
    panel.parent_instance_id = {
      value: scoped(frame, parent.id),
      observed_at: iso(agent.parentAt),
      provenance: "event",
      confidence: "high",
      evidence_event_ids: [`parent:${panel.instance_id}:${agent.parentAt}`],
    };
  }
  if (latest && activity === "working" && lifecycle === "active") {
    const label = captions[latest.category];
    const lines =
      latest.outcome === "error" ? ["Which part should I check first?"] : asides[latest.category];
    if (now - Date.parse(latest.ts) < 45_000 && lines.length) {
      const start = Number.parseInt(latest.event_id.slice(-6), 16) % lines.length;
      for (let i = 0; i < lines.length; i++) {
        const line = lines[(start + i) % lines.length];
        if (!line || spoken.has(line)) continue;
        spoken.add(line);
        panel.broadcastAside = line;
        break;
      }
    }
    if (latest.outcome === "started") {
      panel.operation = projection(
        { category: latest.category, label, state: "active" },
        Date.parse(latest.ts),
      );
    } else {
      panel.focus_bubble = {
        value: {
          text: latest.outcome === "error" ? `${label} · error` : label,
          basis: "event-backed",
        },
        observed_at: latest.ts,
        provenance: "event",
        confidence: "high",
        evidence_event_ids: [latest.event_id],
        expires_at: iso(Date.parse(latest.ts) + 120_000),
      };
    }
  }
  return panel;
}

/** Only replace the complete current scene. The caller hydrates snapshots
 * without playing effects and compares subsequent scenes through CodecView. */
export function broadcastScene({ frames, now }: BroadcastSnapshot, packs = builtIn): CodecScene {
  const scene: CodecScene = {
    schema_version: CODEC_SCHEMA_VERSION,
    generated_at: iso(now),
    freshness: projection("live", now),
    team_ambience: projection("calm", now),
    panels: [],
    relationships: [],
    remote_machines: [],
    transients: [],
  };
  const spoken = new Set<string>();
  for (const frame of frames) {
    if (frame.v !== 1 || now - frame.at >= 45_000) continue;
    const age = Math.max(0, now - frame.at);
    scene.remote_machines.push({
      machine: frame.machine,
      state: age < 30_000 ? "fresh" : "aging",
      age_ms: age,
      observed_at: iso(frame.at),
      visible_agent_count: frame.agents.length,
    });
    for (const agent of frame.agents) {
      scene.panels.push(panelFor(agent, frame, now, packs, spoken));
    }
    const ids = new Set(frame.agents.map((a) => a.id));
    for (const cue of frame.cues) {
      if (
        cue.at > now ||
        now - cue.at >= CODEC_FEED_STALE_AFTER_MS ||
        cue.from === cue.to ||
        !ids.has(cue.from) ||
        !ids.has(cue.to)
      )
        continue;
      scene.transients.push({
        cue_id: scoped(frame, cue.id),
        kind: cue.kind,
        from_instance_id: scoped(frame, cue.from),
        to_instance_id: scoped(frame, cue.to),
        occurred_at: iso(cue.at),
        expires_at: iso(cue.at + CODEC_FEED_STALE_AFTER_MS),
        provenance: "event",
      });
    }
  }
  if (
    scene.panels.some((p) => p.activity.value === "needs-input" || p.lifecycle.value === "blocked")
  ) {
    scene.team_ambience.value = "alert";
  } else if (scene.panels.some((p) => p.activity.value === "working")) {
    scene.team_ambience.value = "busy";
  }
  scene.relationships = deriveRelationships(scene.panels);
  return scene;
}
