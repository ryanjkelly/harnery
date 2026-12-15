#!/usr/bin/env bun

/**
 * From web/, run with HARNERY_COORD_ROOT set to the project to inspect:
 * bun scripts/codec-expression-audit.ts [ISO end time]
 *
 * Sample an hour at ten-second intervals, warming up on five minutes of
 * preceding events. Use the same end time on both revisions and check that
 * the available history matches. The active ledger can rotate or truncate.
 *
 * Counts are local event-backed panel samples, not screenshots or unique
 * sessions. Short flashes can fall between samples. Today's heartbeats,
 * expiring local intent overlays, remote cards and AI summaries cannot
 * reconstruct the past, so the replay omits them.
 */
import type { CodecExpression, CodecSourceEvidence } from "../lib/codec/contracts";
import { ROSTER_EXPRESSIONS } from "../lib/codec/packs";
import { __resetContextBandMemory, projectScene } from "../lib/codec/projector";
import { readIncrementalSanitizedTail } from "../lib/codec/scene-source";
import { type AgentsSnapshot, eventsPath } from "../lib/coord-reader";

const STEP_MS = 10_000;
const HOUR_MS = 3_600_000;
const WARMUP_MS = 300_000;
// Leave room for new events between a baseline and its fixed-time replay.
const TAIL_BYTES = 48_000_000;

// Passing current heartbeat rows into a historical projection would make
// agents appear before they joined and leak later activity into earlier cues.
const snapshot: AgentsSnapshot = {
  active: [],
  stale: [],
  terminal: [],
  claims: [],
  meta: {
    scanned_dir: "",
    count: 0,
    invalid: [],
    stale_threshold_seconds: 300,
    read_state: { ok: true },
  },
};

/** Input is the validated, time-ordered tail from the dashboard reader. */
export function auditExpressions(events: readonly CodecSourceEvidence[], end: number) {
  const start = end - HOUR_MS;
  const rows = events.filter((event) => {
    const time = Date.parse(event.ts);
    return time > start - WARMUP_MS && time <= end;
  });
  const samples = Object.fromEntries(
    ROSTER_EXPRESSIONS.map((name) => [name, { total: 0, working: 0 }]),
  ) as Record<CodecExpression, { total: number; working: number }>;
  const actionRows: Record<string, number> = {};
  for (const row of rows) {
    if (row.category && Date.parse(row.ts) > start) {
      actionRows[row.category] = (actionRows[row.category] ?? 0) + 1;
    }
  }

  __resetContextBandMemory();
  let cursor = 0;
  let panels = 0;
  let working = 0;
  for (let time = start + STEP_MS; time <= end; time += STEP_MS) {
    while (cursor < rows.length && Date.parse(rows[cursor]!.ts) <= time) cursor++;
    if (!cursor) continue;
    const scene = projectScene({
      snapshot,
      now: new Date(time).toISOString(),
      events: rows.slice(0, cursor),
    });
    for (const panel of scene.panels) {
      const counter = samples[panel.expression.value];
      counter.total++;
      panels++;
      if (panel.activity.value === "working") {
        counter.working++;
        working++;
      }
    }
  }
  return {
    end: new Date(end).toISOString(),
    intervalSeconds: STEP_MS / 1000,
    snapshots: HOUR_MS / STEP_MS,
    evidenceRowsIncludingWarmup: rows.length,
    firstEvidence: rows[0]?.ts ?? null,
    lastEvidence: rows.at(-1)?.ts ?? null,
    actionRows,
    panels,
    working,
    samples,
  };
}

if (import.meta.main) {
  const end = process.argv[2]
    ? Date.parse(process.argv[2])
    : Math.floor(Date.now() / STEP_MS) * STEP_MS;
  if (!Number.isFinite(end) || process.argv.length > 3) {
    throw new Error("Usage: bun scripts/codec-expression-audit.ts [ISO end time]");
  }
  const rows = await readIncrementalSanitizedTail(eventsPath(), TAIL_BYTES).catch(() => {
    throw new Error("Cannot read the active ledger. Check HARNERY_COORD_ROOT and read access.");
  });
  const report = auditExpressions(rows, end);
  console.log(JSON.stringify(report, null, 2));
  if (!report.panels) {
    console.error(
      "No event-backed panels in this window. Check HARNERY_COORD_ROOT and ledger coverage.",
    );
    process.exitCode = 1;
  }
}
