import { describe, expect, test } from "bun:test";
import { Value } from "@sinclair/typebox/value";
import { eventV3Fixture, fixtureObject } from "../../../tests/helpers/event-v3.ts";
import type { EventV3 } from "../events/v3/contract.ts";
import type { LiveDisplayRowV3 } from "../events/v3/live-feed.ts";
import type { ReadLedgerV3Result } from "../events/v3/reader.ts";
import { SemanticEvidenceV1Schema } from "./contract.ts";
import { currentWorkSteps, projectSemanticEvidenceV1 } from "./evidence.ts";
import { buildSemanticPrompt } from "./prompt.ts";
import { hasSpecificIncidentReason, semanticIncident } from "./validate.ts";

const INSTANCE = "inst_fixture";

function semanticRead(extra: EventV3[] = []): ReadLedgerV3Result {
  const start = eventV3Fixture("session.started", 1) as unknown as Extract<
    EventV3,
    { event_type: "session.started" }
  >;
  const scope = fixtureObject(start.scope);
  const generationId = scope.generation_id as string;
  const attestationId = start.attestation_id;
  scope.instance_id = INSTANCE;
  const attestation = fixtureObject(fixtureObject(start.payload).runtime_attestation);
  attestation.adapter = {
    state: "observed",
    value: { id: "codex", version: "0.144.5" },
    attestation: "native",
    confidence: "exact",
  };
  attestation.harness = {
    state: "observed",
    value: { id: "codex", version: "0.144.5" },
    attestation: "native",
    confidence: "exact",
  };

  const tool = eventV3Fixture("tool.requested", 2) as unknown as Extract<
    EventV3,
    { event_type: "tool.requested" }
  >;
  setGeneration(tool, generationId, attestationId);
  fixtureObject(tool.payload).tool = { namespace: "functions", name: "view_image" };
  for (const event of extra) setGeneration(event, generationId, attestationId);
  const events: EventV3[] = [start, tool, ...extra];
  return {
    events: events.map((event, index) => ({
      event,
      position: { segment_ordinal: 1, byte_offset: index * 100 },
    })),
    diagnostics: [],
    complete: true,
    genesis_id: "gex_fixture",
    bytes: 400,
  };
}

function setGeneration(event: EventV3, generationId: string, attestationId: string): void {
  const scope = fixtureObject(event.scope);
  scope.instance_id = INSTANCE;
  scope.generation_id = generationId;
  (event as EventV3 & { attestation_id?: string }).attestation_id = attestationId;
}

function commandAttempt(
  sequence: number,
  executable: string,
  errorClass?: string,
): [EventV3, EventV3] {
  const start = eventV3Fixture("command.started", sequence) as unknown as EventV3;
  const end = eventV3Fixture("command.completed", sequence + 1) as unknown as EventV3;
  const span = start.event_id.replace("evt_", "span_");
  for (const row of [start, end]) fixtureObject(row.links).span_id = span;
  fixtureObject(start.payload).executable = executable;
  if (errorClass)
    Object.assign(end.payload, { outcome: "failed", error_class: errorClass, exit_code: 1 });
  return [start, end];
}

describe("semantic evidence projection", () => {
  test("routes a generation to its source harness and reuses controlled operation labels", () => {
    const result = projectSemanticEvidenceV1(semanticRead());
    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({
      source_harness: "codex",
      operation: { category: "build", label: "Building" },
    });
  });

  test("takes only two distinct, recent tool purposes from the current task and turn", () => {
    const read = semanticRead(
      [3, 4, 5].map((i) => eventV3Fixture("tool.requested", i) as unknown as EventV3),
    );
    const events = read.events.map((row) => row.event);
    const now = Date.parse(events.at(-1)!.time.observed_at);
    const generation = projectSemanticEvidenceV1(read)[0];
    const rows = events.slice(1).map(
      (event, i): LiveDisplayRowV3 => ({
        format: "harnery-event-v3-live-display",
        format_version: 1,
        row_id: "live_fixture",
        generation_id: generation.generation_id,
        event_id: event.event_id,
        written_at: event.time.observed_at,
        expires_at: new Date(now + 600_000).toISOString(),
        intent_display: [
          "Check export",
          "Compare column counts",
          "Review missing rows",
          "Review missing rows",
        ][i],
      }),
    );
    expect(generation.work_steps).toBeUndefined();
    expect(currentWorkSteps(events, rows, now)).toEqual([
      { value: "Compare column counts", event_id: events[2].event_id },
      { value: "Review missing rows", event_id: events[4].event_id },
    ]);
    expect(currentWorkSteps(events, rows, now + 301_000)).toEqual([]);
    for (const type of [
      "turn.started",
      "turn.completed",
      "coord.task_changed",
      "session.ended",
    ] as const) {
      const boundary = eventV3Fixture(type, 6) as unknown as EventV3;
      expect(currentWorkSteps([...events, boundary], rows, now)).toEqual([]);
    }
    for (const override of [
      { generation_id: "gen_other" },
      { event_id: "evt_other" },
      { expires_at: new Date(now).toISOString() },
      { written_at: new Date(now + 1).toISOString() },
      ...[
        "Inspect src/private.ts",
        "Open secrets.json",
        "Contact me@example.com",
        "Visit https://example.org",
        "password=abc",
        "x".repeat(201),
      ].map((intent_display) => ({ intent_display })),
    ]) {
      expect(currentWorkSteps(events, [{ ...rows[0], ...override }], now)).toEqual([]);
    }
    const command = commandAttempt(7, "git")[0];
    setGeneration(command, generation.generation_id, events[0].attestation_id);
    expect(
      currentWorkSteps(
        [command],
        [{ ...rows[0], event_id: command.event_id }],
        Date.parse(command.time.observed_at),
      ),
    ).toEqual([]);
  });

  test("ignores output-only traffic in the stable evidence digest", () => {
    const baseline = projectSemanticEvidenceV1(semanticRead())[0];
    const output = eventV3Fixture("command.output_observed", 4) as unknown as EventV3;
    const withOutput = projectSemanticEvidenceV1(semanticRead([output]))[0];
    expect(withOutput?.evidence_digest).toBe(baseline?.evidence_digest);
    expect(withOutput?.source.observed_through_event_id).toBe(
      baseline?.source.observed_through_event_id,
    );
  });

  test("reports a command that ran outside any turn as a session action", () => {
    const command = eventV3Fixture("command.completed", 4) as unknown as Extract<
      EventV3,
      { event_type: "command.completed" }
    >;
    // A command recorded against its session carries no turn_id.
    delete fixtureObject(command.scope).turn_id;
    fixtureObject(command.payload).outcome = "succeeded";
    const result = projectSemanticEvidenceV1(semanticRead([command]));
    expect(result).toHaveLength(1);
    expect(result[0]?.source.observed_through_event_id).toBe(command.event_id);
  });

  test("cites failed command evidence with a controlled reason and the observed exit", () => {
    const command = eventV3Fixture("command.completed", 4) as unknown as EventV3;
    Object.assign(command.payload, {
      outcome: "failed",
      error_class: "page_content_mismatch",
      exit_code: 1,
    });
    const evidence = projectSemanticEvidenceV1(semanticRead([command]))[0]!;
    expect(evidence.attention).toMatchObject({
      event_id: command.event_id,
      kind: "error",
      label: "Expected text missing from page (exit 1)",
      error_class: "page_content_mismatch",
    });
    expect(buildSemanticPrompt(evidence).prompt).toContain(
      "Expected text missing from page (exit 1)",
    );
    fixtureObject(command.payload).error_class = "private_customer_token";
    const fallback = projectSemanticEvidenceV1(semanticRead([command]))[0]!;
    expect(fallback.attention?.label).toBe("Command failed (exit 1)");
    expect(hasSpecificIncidentReason(fallback)).toBe(false);
    expect(buildSemanticPrompt(fallback).prompt).not.toContain("private_customer_token");
  });

  test("pins a repeated failure across unrelated successes even when an explicit wait takes attention", () => {
    const failure = commandAttempt(4, "private_fixture", "missing_option");
    const repeat = commandAttempt(6, "private_fixture", "missing_option");
    const burst = Array.from({ length: 12 }, (_, i) => commandAttempt(8 + i * 2, "other")).flat();
    const events = [...failure, ...repeat, ...burst];
    const repeated = projectSemanticEvidenceV1(semanticRead([...failure, ...repeat]))[0]!;
    expect(repeated.source.observed_through_event_id).toBe(repeat[1].event_id);
    expect(repeated.attention?.event_id).toBe(failure[1].event_id);
    expect(repeated.recent.at(-1)).toMatchObject({
      outcome: "repeated_failure",
      label: "Same failure observed 2 times",
    });
    const evidence = projectSemanticEvidenceV1(semanticRead(events))[0]!;
    expect(Value.Check(SemanticEvidenceV1Schema, evidence)).toBe(true);
    expect(evidence.recent).toHaveLength(8);
    expect(evidence.recent[0]).toEqual(evidence.attention!);
    expect(evidence.recent.at(-1)?.event_id).toBe(burst.at(-1)!.event_id);
    expect(semanticIncident(evidence)?.failure).toMatchObject({
      event_id: failure[1].event_id,
      label: "Required option missing (exit 1)",
      outcome: "unresolved",
    });
    expect(hasSpecificIncidentReason(evidence)).toBe(true);
    expect(evidence.evidence_event_ids).not.toContain(repeat[1].event_id);
    const wait = eventV3Fixture("wait.started", 33) as unknown as EventV3;
    const waiting = projectSemanticEvidenceV1(semanticRead([...events, wait]))[0]!;
    expect(waiting.attention?.kind).toBe("wait");
    expect(semanticIncident(waiting)).toEqual(semanticIncident(evidence));
    const prompt = buildSemanticPrompt(waiting).prompt;
    expect(prompt).not.toContain("private_fixture");
    expect(prompt).not.toContain("sha256:");
    expect(prompt).not.toContain(failure[1].event_id);
    const wire = JSON.parse(prompt.split("Evidence JSON begins after this line:\n")[1]);
    expect(waiting.evidence_event_ids[wire.recent[0].event_id - 1]).toBe(failure[1].event_id);
  });

  test("retains both citations for a retry and preserves an independent unresolved error", () => {
    const first = commandAttempt(4, "one", "unknown_option");
    const second = commandAttempt(6, "two", "permission_denied");
    const retry = commandAttempt(8, "two");
    const burst = Array.from({ length: 12 }, (_, i) => commandAttempt(10 + i * 2, "other")).flat();
    const recovered = [...second, ...retry, ...burst];
    const evidence = projectSemanticEvidenceV1(semanticRead(recovered))[0]!;
    expect(evidence.attention).toBeUndefined();
    expect(semanticIncident(evidence)).toMatchObject({
      failure: { event_id: second[1].event_id, outcome: "recovered" },
      recovery: { event_id: retry[1].event_id, outcome: "retry_succeeded" },
    });
    const mixed = projectSemanticEvidenceV1(semanticRead([...first, ...recovered]))[0]!;
    expect(mixed.recent).toHaveLength(8);
    expect(mixed.attention?.event_id).toBe(first[1].event_id);
    expect(semanticIncident(mixed, "recovered")).toEqual(semanticIncident(evidence));
    expect(semanticIncident(mixed, "unresolved")?.failure).toEqual(mixed.attention!);
    const nextTurn = eventV3Fixture("turn.started", 40) as unknown as EventV3;
    const next = projectSemanticEvidenceV1(semanticRead([...first, ...recovered, nextTurn]))[0]!;
    expect(semanticIncident(next)).toBeUndefined();
  });

  test("a classified search miss is a neutral observation and cannot erase an earlier real failure", () => {
    const search = commandAttempt(6, "search", "search_no_match");
    const evidence = projectSemanticEvidenceV1(semanticRead(search))[0]!;
    expect(evidence.attention).toBeUndefined();
    expect(semanticIncident(evidence)).toBeUndefined();
    expect(evidence.recent).toMatchObject([
      { kind: "action", outcome: "no_match", event_id: search[1].event_id },
    ]);
    const failure = commandAttempt(4, "other", "file_not_found");
    const mixed = projectSemanticEvidenceV1(semanticRead([...failure, ...search]))[0]!;
    expect(mixed.attention?.event_id).toBe(failure[1].event_id);
  });

  test("changes the digest at a typed wait boundary", () => {
    const baseline = projectSemanticEvidenceV1(semanticRead())[0];
    const wait = eventV3Fixture("wait.started", 4) as unknown as Extract<
      EventV3,
      { event_type: "wait.started" }
    >;
    fixtureObject(wait.payload).kind = "needs_input";
    const waiting = projectSemanticEvidenceV1(semanticRead([wait]))[0];
    expect(waiting?.evidence_digest).not.toBe(baseline?.evidence_digest);
    expect(waiting?.attention).toMatchObject({ kind: "wait", label: "Waiting for input" });
  });

  test("keeps an ended generation only for Codec's thirty-minute evidence window", () => {
    const ended = eventV3Fixture("session.ended", 4) as unknown as Extract<
      EventV3,
      { event_type: "session.ended" }
    >;
    fixtureObject(ended.time).observed_at = "2026-08-22T20:00:00.000Z";
    const read = semanticRead([ended]);
    expect(
      projectSemanticEvidenceV1(read, [], Date.parse("2026-08-22T20:29:59.999Z")),
    ).toHaveLength(1);
    expect(
      projectSemanticEvidenceV1(read, [], Date.parse("2026-08-22T20:30:00.001Z")),
    ).toHaveLength(0);
  });
});
