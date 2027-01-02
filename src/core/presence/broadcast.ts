import { createHmac } from "node:crypto";
import {
  readLiveCoordinationRows,
  readWaitingParentRows,
  type V3HeartbeatMaterialization,
} from "../agents/state/live-coordination-view.ts";
import { hasOpenWork } from "../agents/state/open-work.ts";
import { type PositionedEventV3, readLedgerV3 } from "../events/v3/reader.ts";
import { readBroadcastTitle, validBroadcastTitle } from "./broadcast-title.ts";
import type { PresenceCodecCategory } from "./codec-digest.ts";
import { projectLiveCodecDigests } from "./codec-digest.ts";
import { codecRuntimeFields } from "./codec-runtime.ts";

/** Complete replacement for one machine. Times are Unix milliseconds.
 * IDs are machine-keyed opaque aliases, never local session/event IDs. */
export interface BroadcastFrame {
  v: 1;
  machine: string;
  at: number;
  agents: BroadcastAgent[];
  cues: {
    id: string;
    from: string;
    to: string;
    at: number;
    kind: "message" | "dependency-completed";
  }[];
}

export interface BroadcastAgent {
  id: string;
  name: string;
  activity: "working" | "needs-input" | "idle" | "unknown";
  lifecycle: "active" | "blocked" | "done" | "unknown";
  at: number;
  title?: string;
  parent?: string;
  parentAt?: number;
  harness?: string;
  model?: string;
  effort?: string;
  speed?: string;
  context?: number;
  actions: {
    id: string;
    at: number;
    category: PresenceCodecCategory;
    outcome: "started" | "ok" | "error" | "unknown";
  }[];
}

export interface BroadcastConfig {
  gateway?: { endpoint: string; name: string; value: string };
  url: string;
  machine: string;
  token: string;
}

export const BROADCAST_LABEL = /^[A-Za-z0-9_-]{1,48}$/;

function runtimeToken(value?: string): string | undefined {
  return value?.trim() && /^[A-Za-z0-9._:+ -]{1,64}$/.test(value) ? value : undefined;
}

/** Only local V3 coordination rows are eligible. A peer's presence cache
 * cannot become a second publisher for the same session. */
export function readBroadcastFrame(root: string, config: BroadcastConfig): BroadcastFrame | null {
  const rows = [...readLiveCoordinationRows(root), ...readWaitingParentRows(root)];
  const ledger = readLedgerV3(root);
  if (!ledger.complete) return null;
  const now = Date.now();
  const openWork = new Set(
    rows
      .filter((row) => hasOpenWork(root, row.instance_id, Date.parse(row.last_heartbeat), now))
      .map((row) => row.instance_id),
  );
  const captions = Object.fromEntries(
    rows.map((row) => [
      row.instance_id,
      readBroadcastTitle(root, row.v3_instance_id, row.task)?.title,
    ]),
  );
  return projectBroadcastFrame(config, rows, ledger.events, captions, now, openWork);
}

/** `openWork` holds instance ids that are quiet but still have work running. */
export function projectBroadcastFrame(
  config: BroadcastConfig,
  rows: V3HeartbeatMaterialization[],
  events: readonly PositionedEventV3[],
  captions: Record<string, unknown>,
  now: number,
  openWork: ReadonlySet<string> = new Set(),
): BroadcastFrame {
  const alias = (kind: string, key: string) =>
    createHmac("sha256", config.token)
      .update(JSON.stringify(["codec-v1", config.machine, kind, key]))
      .digest("hex")
      .slice(0, 24);
  const live = rows
    .filter(
      (row) =>
        row.kind !== "transient" &&
        (Date.parse(row.last_heartbeat) >= now - 600_000 || openWork.has(row.instance_id)) &&
        Date.parse(row.last_heartbeat) <= now + 5_000,
    )
    .sort((a, b) => Date.parse(b.last_heartbeat) - Date.parse(a.last_heartbeat))
    .slice(0, 80);
  const generations = new Map(live.map((row) => [row.v3_instance_id, row.v3_generation_id]));
  const digests = projectLiveCodecDigests(events, generations);
  const byGeneration = new Map<string, string>();
  const byInstance = new Map<string, string>();
  for (const row of live) {
    const id = alias("agent", row.v3_generation_id);
    byGeneration.set(row.v3_generation_id, id);
    byInstance.set(row.v3_instance_id, id);
  }

  const links = new Map<string, { parent: string; parentAt: number }>();
  const cues: BroadcastFrame["cues"] = [];
  // Link both endpoints only when the actual generations are on the wall.
  // A fresh operation on a child does not refresh its delegation timestamp.
  for (const { event } of events) {
    if (
      event.event_type !== "agent.started" &&
      event.event_type !== "agent.completed" &&
      event.event_type !== "coord.message_observed" &&
      event.event_type !== "session.started"
    )
      continue;
    if (!("generation_id" in event.scope)) continue;
    const source = byGeneration.get(event.scope.generation_id);
    if (!source) continue;
    const at = Date.parse(event.time.observed_at);
    if (!Number.isFinite(at) || at > now) continue;
    if (event.event_type === "session.started") {
      const { parent_generation_id } = event.links as { parent_generation_id?: string };
      const parent = parent_generation_id && byGeneration.get(parent_generation_id);
      if (parent && parent !== source && !links.has(source))
        links.set(source, { parent, parentAt: at });
      continue;
    }
    if (event.event_type === "agent.started") {
      const child = byGeneration.get(event.payload.child_generation_id);
      if (child && child !== source && !links.has(child))
        links.set(child, { parent: source, parentAt: at });
      continue;
    }
    if (at <= now - 15_000) continue;
    const id = alias("event", event.event_id);
    if (event.event_type === "coord.message_observed") {
      const to = byInstance.get(event.payload.peer_instance_id);
      if (event.payload.direction === "sent" && to && to !== source) {
        cues.push({ id, kind: "message", at, from: source, to });
      }
    } else if (event.payload.outcome === "succeeded") {
      const from = byGeneration.get(event.payload.child_generation_id);
      if (from && from !== source)
        cues.push({ id, kind: "dependency-completed", at, from, to: source });
    }
  }

  const agents = live.map((row): BroadcastAgent => {
    const id = byGeneration.get(row.v3_generation_id)!;
    const digest = digests.get(row.v3_instance_id);
    const title = captions[row.instance_id];
    const runtime = digest?.runtime;
    const model = runtime?.model ?? codecRuntimeFields({ model: row.model }).model;
    const actions: BroadcastAgent["actions"] = [];
    const working = row.activity === "working";
    const operation = working && digest?.operation;
    if (operation) {
      actions.push({
        id: alias("event", operation.event_id),
        category: operation.category,
        outcome: "started",
        at: Date.parse(operation.observed_at),
      });
    }
    for (const action of digest?.recent_actions ?? []) {
      actions.push({
        id: alias("event", action.event_id),
        category: action.category,
        outcome: action.outcome,
        at: Date.parse(action.observed_at),
      });
    }
    return {
      id,
      name: row.name && BROADCAST_LABEL.test(row.name) ? row.name : "Agent",
      activity:
        row.activity === "needs_input"
          ? "needs-input"
          : working
            ? "working"
            : row.activity === "idle"
              ? "idle"
              : "unknown",
      lifecycle:
        row.task_state === "blocked" || row.task_state === "done" || row.task_state === "active"
          ? row.task_state
          : "unknown",
      at: Math.min(now, Date.parse(row.last_heartbeat)),
      title: validBroadcastTitle(title) ? title : undefined,
      ...links.get(id),
      harness: runtimeToken(row.platform),
      model: runtimeToken(model?.split("/").at(-1)),
      effort: runtimeToken(runtime?.effort),
      speed: runtimeToken(runtime?.speed),
      context: digest?.context?.used_percent,
      actions: actions
        .filter((a) => a.at <= now && a.at > 0)
        .sort((a, b) => b.at - a.at)
        .slice(0, 3),
    };
  });
  agents.sort((a, b) => a.id.localeCompare(b.id));
  return { v: 1, machine: config.machine, at: now, agents, cues: cues.slice(-32) };
}
