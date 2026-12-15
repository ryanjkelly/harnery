import type { CodecPanelScene, CodecScene, CodecSourceEvidence } from "./contracts";
import { CODEC_FEED_STALE_AFTER_MS } from "./feed-health";

export interface TheaterEvent {
  id: string;
  kind: "joined" | "departed" | "completed" | "recovered";
  instanceId: string;
  name: string;
  machine?: string;
}

/** Keep only terminal event identifiers. In particular a stale heartbeat
 * or the disappearance of a peer publication is not a signoff. */
export function recentDepartures(
  events: readonly Pick<CodecSourceEvidence, "event_type" | "ts" | "instance_id" | "event_id">[],
  generatedAt: string,
): NonNullable<CodecScene["departures"]> {
  const departures: NonNullable<CodecScene["departures"]> = [];
  const now = Date.parse(generatedAt);
  for (let i = events.length - 1; i >= 0 && departures.length < 32; i--) {
    const e = events[i]!;
    if (e.event_type !== "session.ended") continue;
    const age = now - Date.parse(e.ts);
    if (age >= 0 && age <= CODEC_FEED_STALE_AFTER_MS) {
      departures.push({ instance_id: e.instance_id, event_id: e.event_id, observed_at: e.ts });
    }
  }
  return departures;
}

const priority = { completed: 0, recovered: 1, departed: 2, joined: 3 };
const MAX_EVENTS = 3;

function nativeId(id: string): string {
  return id.replace(/^inst_/, "");
}

// A heartbeat can replace the canonical ledger id with its native spelling.
// Mark collisions explicitly so they cannot become two unrelated transitions.
function roster(scene: CodecScene) {
  const panels = new Map<string, CodecPanelScene | null>();
  for (const panel of scene.panels) {
    const key = nativeId(panel.instance_id);
    panels.set(key, panels.has(key) ? null : panel);
  }
  return panels;
}

/** Compare complete scenes before any search, filters or layout changes.
 * Snapshots seed the comparison. Never replay an earlier session's signals. */
export function deriveTheaterEvents(
  previous: CodecScene | null,
  next: CodecScene,
  options: { seenIds?: ReadonlySet<string> } = {},
): TheaterEvent[] {
  if (previous?.freshness.value !== "live" || next.freshness.value !== "live") return [];
  const start = Date.parse(previous.generated_at);
  const end = Date.parse(next.generated_at);
  if (!(end > start)) return [];
  // Heartbeats and peer publications can round down to whole seconds.
  const fresh = (at: number) =>
    at >= Math.max(start - 999, end - CODEC_FEED_STALE_AFTER_MS) && at <= end;
  const before = roster(previous);
  const after = roster(next);
  const events: TheaterEvent[] = [];
  function add(panel: CodecPanelScene, kind: TheaterEvent["kind"], proof: string) {
    const id = `${kind}:${nativeId(panel.instance_id)}:${proof}`;
    if (options.seenIds?.has(id)) return;
    events.push({
      id,
      kind,
      instanceId: panel.instance_id,
      name: panel.identity.display_name,
      ...(panel.machine && { machine: panel.machine }),
    });
  }

  for (const [key, panel] of after) {
    const prior = before.get(key);
    if (!panel || prior === null || panel.presence.value === "unknown") continue;
    if (prior && (prior.machine !== panel.machine || prior.presence.value !== "online")) continue;
    if (panel.machine) {
      // A new connection can reveal a whole roster of existing sessions.
      const peer = previous.remote_machines.find((m) => m.machine === panel.machine);
      const relay = panel.remote_source?.relay;
      if (
        peer?.state !== "fresh" ||
        relay?.value.state !== "fresh" ||
        !(Date.parse(relay.observed_at) > Date.parse(peer.observed_at))
      )
        continue;
    }
    if (!prior) {
      if (panel.presence.value !== "online") continue;
      const timing = panel.timing;
      const joined =
        timing?.value.session_active && !timing.value.observed_from
          ? Date.parse(timing.observed_at) - timing.value.session_duration_ms
          : panel.machine
            ? Date.parse(panel.presence.observed_at)
            : Number.NaN;
      if (fresh(joined)) add(panel, "joined", String(joined));
      continue;
    }
    const lifecycle = panel.lifecycle;
    if (
      prior.lifecycle.value === "active" &&
      lifecycle.value === "done" &&
      fresh(Date.parse(lifecycle.observed_at))
    ) {
      add(panel, "completed", lifecycle.evidence_event_ids?.[0] ?? lifecycle.observed_at);
      continue;
    }
    if (panel.presence.value === "offline") {
      const presence = panel.presence;
      if (fresh(Date.parse(presence.observed_at))) {
        add(panel, "departed", presence.evidence_event_ids?.[0] ?? presence.observed_at);
      }
      continue;
    }
    const recovery = panel.last_recovery;
    // The projection appends the exact successful retry to the failure's
    // evidence. A vanishing error or an unrelated OK action proves nothing.
    const retry = recovery?.evidence_event_ids?.at(-1);
    if (
      recovery?.provenance === "event" &&
      retry &&
      !panel.last_failure &&
      prior.last_recovery?.evidence_event_ids?.at(-1) !== retry &&
      fresh(Date.parse(recovery.observed_at))
    )
      add(panel, "recovered", retry);
  }

  // Terminal sessions normally leave the grid immediately. Require the
  // local end event to distinguish a real exit from a missing or stale row.
  for (const exit of next.departures ?? []) {
    const key = nativeId(exit.instance_id);
    const prior = before.get(key);
    if (!prior || prior.machine || prior.presence.value !== "online" || after.has(key)) continue;
    if (!fresh(Date.parse(exit.observed_at))) continue;
    if (previous.departures?.some((old) => old.event_id === exit.event_id)) continue;
    add(prior, "departed", exit.event_id);
    before.delete(key);
  }

  return events.sort((a, b) => priority[a.kind] - priority[b.kind]).slice(0, MAX_EVENTS);
}
