import { expect, test } from "bun:test";
import type { CodecSourceEvidence } from "../lib/codec/contracts";
import { ROSTER_EXPRESSIONS } from "../lib/codec/packs";
import { auditExpressions } from "./codec-expression-audit";

const end = Date.parse("2026-08-16T12:00:00Z");

function turn(offset: number): CodecSourceEvidence {
  return {
    schema_version: 2,
    instance_id: "private-instance",
    event_id: `private-event-${offset}`,
    ts: new Date(end + offset).toISOString(),
    event_type: "turn.started",
  };
}

test("reports every expression, including zeros, without projecting future evidence", () => {
  const report = auditExpressions([turn(-15_000), turn(1)], end);
  expect(report.panels).toBe(2);
  expect(report.working).toBe(2);
  expect(report.evidenceRowsIncludingWarmup).toBe(1);
  expect(Object.keys(report.samples)).toEqual([...ROSTER_EXPRESSIONS]);
  expect(report.samples.neutral).toEqual({ total: 0, working: 0 });
  expect(JSON.stringify(report)).not.toContain("private");
});

test("warmup contributes to the first scene without counting earlier panels", () => {
  const event = turn(-3_600_001);
  const replay = auditExpressions([event], end);
  expect(replay.panels).toBe(29);
  expect(replay.working).toBe(29);
  expect(auditExpressions([], end).panels).toBe(0);
});
