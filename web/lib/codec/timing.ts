import type { AgentsSnapshot } from "@/lib/coord-reader";
import type { CodecPanelScene, CodecSourceEvidence } from "./contracts";

type CodecTiming = NonNullable<CodecPanelScene["timing"]>;
type TimingBucket = CodecTiming["value"]["current_bucket"];

const SESSION_BOUNDARIES = new Set(["session.started", "session.resumed"]);

function eventTime(event: CodecSourceEvidence): number {
  return Date.parse(event.ts);
}

export function projectCodecTimings(
  events: readonly CodecSourceEvidence[],
  now: string,
  startedAtByInstance: ReadonlyMap<string, string> = new Map(),
): Map<string, CodecTiming> {
  return projectCodecMeasurements(events, now, startedAtByInstance).timings;
}

/** Older measurements are joined only to generations represented in the
 * current snapshot or action tail. They cannot create panels or prove liveness. */
export function projectCodecMeasurements(
  events: readonly CodecSourceEvidence[],
  now: string,
  startedAtByInstance: ReadonlyMap<string, string>,
  snapshot?: Pick<AgentsSnapshot, "active" | "stale" | "terminal">,
  earlierMeasurements?: ReadonlyMap<string, readonly CodecSourceEvidence[]>,
) {
  const nowMs = Date.parse(now);
  const timings = new Map<string, CodecTiming>();
  const contextByInstance = new Map<string, CodecSourceEvidence>();
  if (!Number.isFinite(nowMs)) return { timings, contextByInstance };

  const byInstance = new Map<string, CodecSourceEvidence[]>();
  const generations = new Map<string, string>();
  const staleAt = new Map<string, number>();
  const seen = new Set<string>();
  for (const event of events) {
    const ts = eventTime(event);
    if (seen.has(event.event_id) || !Number.isFinite(ts) || ts > nowMs) continue;
    seen.add(event.event_id);
    const rows = byInstance.get(event.instance_id) ?? [];
    rows.push(event);
    byInstance.set(event.instance_id, rows);
    if (event.generation_id) generations.set(event.instance_id, event.generation_id);
  }
  if (snapshot) {
    for (const hb of [...snapshot.terminal, ...snapshot.stale, ...snapshot.active]) {
      const generation = hb.generation_id ?? hb.v3_generation_id;
      if (generation) generations.set(hb.instance_id, generation);
    }
    for (const hb of snapshot.stale) {
      // A disposable stale cache can still have live, evidence-backed work.
      // Only a retained stale authority panel has unknown presence.
      if (hb.ledger_state && hb.ledger_state !== "terminal") {
        staleAt.set(hb.instance_id, Date.parse(hb.last_heartbeat));
      }
    }
    for (const hb of snapshot.active) staleAt.delete(hb.instance_id);
  }

  const instanceIds = new Set([
    ...byInstance.keys(),
    ...startedAtByInstance.keys(),
    ...generations.keys(),
  ]);
  for (const instanceId of instanceIds) {
    const generation = generations.get(instanceId);
    const history = generation && earlierMeasurements?.get(generation);
    const rows = (byInstance.get(instanceId) ?? []).filter(
      (row) => !generation || !row.generation_id || row.generation_id === generation,
    );
    const stale = staleAt.has(instanceId);
    let stopAt = staleAt.get(instanceId) ?? nowMs;
    if (stale) {
      if (!Number.isFinite(stopAt) || stopAt > nowMs) stopAt = 0;
      for (const event of rows) {
        if (
          event.event_type !== "session.termination_observed" &&
          event.event_type !== "lifecycle.sweep_observed"
        ) {
          stopAt = Math.max(stopAt, eventTime(event));
        }
      }
      if (!stopAt) continue;
    }
    if (history) {
      for (const row of history) {
        if (
          row.generation_id !== generation ||
          seen.has(row.event_id) ||
          !(eventTime(row) <= stopAt)
        ) {
          continue;
        }
        seen.add(row.event_id);
        rows.push(row);
      }
    }
    const ordered = rows.sort(
      (left, right) =>
        eventTime(left) - eventTime(right) || left.event_id.localeCompare(right.event_id),
    );
    const boundaryIndex = ordered.findLastIndex((event) =>
      SESSION_BOUNDARIES.has(event.event_type),
    );
    const started = ordered[boundaryIndex];
    const heartbeatStartedAt = Date.parse(startedAtByInstance.get(instanceId) ?? "");
    const startedAt = started ? eventTime(started) : heartbeatStartedAt;
    const scoped = started
      ? ordered.slice(boundaryIndex)
      : ordered.filter((event) => !Number.isFinite(startedAt) || eventTime(event) >= startedAt);
    const context = scoped.findLast((event) => event.event_type.startsWith("context."));
    // An unavailable sample, particularly after compaction, supersedes older counts.
    if (context?.used_percent !== undefined) contextByInstance.set(instanceId, context);
    if (!Number.isFinite(startedAt) || startedAt > stopAt) continue;
    timings.set(instanceId, measureSession(scoped, started, startedAt, stopAt, stale));
  }
  return { timings, contextByInstance };
}

/** Partition observed wall time. A wait can pause a turn, but its eventual
 * completion cannot reopen that turn or end another concurrent wait. */
function measureSession(
  scoped: readonly CodecSourceEvidence[],
  started: CodecSourceEvidence | undefined,
  startedAt: number,
  stopAt: number,
  stale: boolean,
): CodecTiming {
  let cursor = startedAt;
  let bucket: Exclude<TimingBucket, "stopped"> = started ? "idle" : "unknown";
  let observedFromEvent: CodecSourceEvidence | undefined;
  let workingMs = 0;
  let idleMs = 0;
  let lastTurnStarted: CodecSourceEvidence | undefined;
  let turnTerminal: CodecSourceEvidence | undefined;
  let ended: CodecSourceEvidence | undefined;
  const waits = new Set<string>();
  function accrue(ts: number) {
    if (bucket === "working") workingMs += ts - cursor;
    else if (bucket === "idle") idleMs += ts - cursor;
    cursor = ts;
  }
  for (const event of scoped) {
    const previous = bucket;
    const mismatchedTurn =
      lastTurnStarted?.turn_id && event.turn_id && event.turn_id !== lastTurnStarted.turn_id;
    const wait = event.wait_id ?? event.span_id ?? "";
    accrue(eventTime(event));
    switch (event.event_type) {
      case "turn.started":
        lastTurnStarted = event;
        turnTerminal = undefined;
        waits.clear();
        bucket = "working";
        break;
      case "wait.started":
        if (mismatchedTurn || turnTerminal) break;
        waits.add(wait);
        bucket = "idle";
        break;
      case "wait.ended":
        if (mismatchedTurn || turnTerminal || !waits.delete(wait) || waits.size) break;
        bucket = lastTurnStarted ? "working" : "idle";
        break;
      case "turn.completed":
        if (mismatchedTurn || turnTerminal) break;
        turnTerminal = event;
        waits.clear();
        bucket = "idle";
        break;
      case "session.ended":
        ended = event;
        bucket = "idle";
        break;
    }
    if (previous === "unknown" && bucket !== "unknown") observedFromEvent = event;
    if (ended) break;
  }
  const measuredAt = ended ? eventTime(ended) : stopAt;
  accrue(measuredAt);
  const observedAt = new Date(measuredAt).toISOString();
  const sessionActive = !ended && !stale;
  const evidenceIds = new Set<string>();
  for (const event of [started, observedFromEvent, lastTurnStarted, turnTerminal, ended]) {
    if (event) evidenceIds.add(event.event_id);
  }
  return {
    value: {
      session_duration_ms: measuredAt - startedAt,
      ...(lastTurnStarted
        ? {
            last_turn_duration_ms:
              (turnTerminal ? eventTime(turnTerminal) : measuredAt) - eventTime(lastTurnStarted),
          }
        : {}),
      working_duration_ms: workingMs,
      idle_duration_ms: idleMs,
      boundary_source: started ? "event" : "heartbeat",
      ...(!started ? { observed_from: observedFromEvent?.ts ?? observedAt } : {}),
      session_active: sessionActive,
      last_turn_active: Boolean(sessionActive && lastTurnStarted && !turnTerminal),
      current_bucket: sessionActive || bucket === "unknown" ? bucket : "stopped",
    },
    provenance: started ? "event" : "projection",
    confidence: started ? "high" : "medium",
    observed_at: observedAt,
    evidence_event_ids: [...evidenceIds],
  };
}
