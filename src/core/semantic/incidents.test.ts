import { describe, expect, test } from "bun:test";
import { eventV3Fixture, fixtureObject } from "../../../tests/helpers/event-v3.ts";
import type { EventTypeV3, EventV3 } from "../events/v3/contract.ts";
import {
  type IncidentEvidence,
  incidentEvidence,
  projectIncidentEvidence,
  projectIncidents,
} from "./incidents.ts";

function event(type: EventTypeV3, id: number, span: string, payload = {}): EventV3 {
  const row = eventV3Fixture(type, id) as unknown as EventV3;
  fixtureObject(row.links).span_id = span;
  Object.assign(row.payload, payload);
  return row;
}

function start(id: number, executable = "check") {
  return event("command.started", id, String(id), { executable });
}

function end(id: number, outcome: string, details = {}) {
  return event("command.completed", id + 1, String(id), { outcome, ...details });
}

function rows(events: EventV3[]): IncidentEvidence[] {
  return events.map((e) => incidentEvidence(e)!);
}

describe("semantic incident projection", () => {
  test("a genuine error survives unrelated successes, normal turn completion and rapid churn", () => {
    const failure = end(1, "failed", { error_class: "missing_option", exit_code: 1 });
    const events = [start(1), failure];
    for (let index = 3; index < 400; index += 2) {
      events.push(start(index, "other"), end(index, "succeeded"));
    }
    events.push(event("turn.completed", 402, "turn"));
    const projection = projectIncidents(events);
    expect(projection.unresolved).toMatchObject({
      event_id: failure.event_id,
      count: 1,
      label: "Required option missing (exit 1)",
      reason: "Required option missing",
      severity: "failure",
    });
    expect(projection.recovered).toBeUndefined();
    expect(projectIncidents(events)).toEqual(projection);
  });

  test("repeats preserve the first citation and latest occurrence, then an exact retry closes them", () => {
    const failure = end(1, "failed", { error_class: "permission_denied" });
    const repeat = end(3, "failed", { error_class: "permission_denied" });
    repeat.time.observed_at = "2026-08-18T14:01:01.000Z";
    const events = [start(1), failure, start(3), repeat];
    const { unresolved } = projectIncidents(events);
    expect(unresolved).toMatchObject({
      count: 2,
      severity: "blocker",
      first_event_id: failure.event_id,
      first_observed_at: failure.time.observed_at,
      event_id: repeat.event_id,
      observed_at: repeat.time.observed_at,
    });
    const success = end(5, "succeeded");
    events.push(start(5), success);
    const recovered = projectIncidents(events);
    expect(recovered.unresolved).toBeUndefined();
    expect(recovered.recovered).toEqual({
      ...unresolved!,
      recovery: { event_id: success.event_id, observed_at: success.time.observed_at },
    });
    events.push(start(7), end(7, "failed", { error_class: "permission_denied" }));
    expect(projectIncidents(events).recovered).toBeUndefined();
    expect(projectIncidents(events).unresolved?.count).toBe(1);
  });

  test("a changed cause starts a new citation, while another operation stays unresolved", () => {
    const events = [
      start(1),
      end(1, "failed", { error_class: "unknown_option" }),
      start(3),
      end(3, "failed", { error_class: "unknown_command" }),
      start(5, "other"),
      end(5, "denied"),
      start(7, "other"),
      end(7, "succeeded"),
    ];
    const result = projectIncidents(events);
    expect(result.unresolved).toMatchObject({
      first_event_id: events[3]!.event_id,
      count: 1,
      label: "Unknown command",
    });
    expect(result.recovered).toMatchObject({ severity: "blocker", label: "Permission denied" });
  });

  test("equal argv under a different executable, key epoch or scope cannot establish recovery", () => {
    const [request, error, retry, success] = rows([
      start(1),
      end(1, "failed"),
      start(3),
      end(3, "succeeded"),
    ]);
    for (const replacement of [
      { tool_name: "other" },
      { executable_class: "other" },
      { recovered: true },
      { operation_fingerprint: undefined },
      ...[{ key_epoch: "pep_next" }, { scope: "root" as const }, { digest: "different" }].map(
        (change) => ({
          operation_fingerprint: { ...retry!.operation_fingerprint!, ...change },
        }),
      ),
    ]) {
      expect(
        projectIncidentEvidence([request!, error!, { ...retry!, ...replacement }, success!])
          .unresolved?.event_id,
      ).toBe(error!.event_id);
    }
  });

  test("concurrent success, missing request and synthetic recovery cannot clear a newer failure", () => {
    const events = [start(1), start(3), end(1, "failed"), end(3, "succeeded"), end(5, "succeeded")];
    const synthetic = { ...incidentEvidence(end(7, "succeeded"))!, recovered: true };
    expect(
      projectIncidentEvidence([...rows(events), incidentEvidence(start(7))!, synthetic]).unresolved
        ?.event_id,
    ).toBe(events[2]!.event_id);
  });

  test("a generic shell status cannot obscure a child diagnosis or create a second incident", () => {
    const command = start(2);
    fixtureObject(command.links).parent_span_id = "parent";
    const failure = end(2, "failed", { error_class: "dns_error", exit_code: 1 });
    for (const reason of ["diagnostic_unrecognized", "diagnostic_absent", "exit_status_only"]) {
      const wrapper = event("tool.completed", 4, "parent", {
        outcome: "failed",
        error: { class: reason, code: "exit_1" },
      });
      const result = projectIncidents([command, failure, wrapper]);
      expect(result.unresolved?.event_id).toBe(failure.event_id);
      expect(result.duplicate_event_ids).toEqual([wrapper.event_id]);
    }
  });

  test("only a verified no-match is neutral, even if a parent tool also reports a failure", () => {
    const command = start(2);
    fixtureObject(command.links).parent_span_id = "parent";
    const miss = end(2, "failed", { error_class: "search_no_match", exit_code: 1 });
    const wrapper = event("tool.completed", 4, "parent", {
      outcome: "failed",
      error: { class: "adapter_tool_failure" },
    });
    const projection = projectIncidents([
      event("tool.requested", 1, "parent"),
      command,
      miss,
      wrapper,
    ]);
    expect(projection.miss).toMatchObject({ severity: "miss", reason: "Search found no matches" });
    expect(projection.miss_event_ids).toEqual([miss.event_id]);
    expect(projection.duplicate_event_ids).toEqual([wrapper.event_id]);
    expect(projection.unresolved).toBeUndefined();
    for (const code of ["exit_1", "exit_144"]) {
      const shell = event("tool.completed", 4, "parent", {
        outcome: "failed",
        error: { class: "adapter_tool_failure", code },
      });
      const result = projectIncidents([command, miss, shell]);
      expect(result.unresolved?.label).toBe(
        code === "exit_1" ? undefined : "Tool failed (exit 144)",
      );
    }
    for (const payload of [
      { exit_code: 1 },
      { error_class: "search_no_match", exit_code: 2 },
      { error_class: "search_no_match" },
    ]) {
      expect(projectIncidents([end(1, "failed", payload)]).unresolved?.reason).toBe(
        "Command failed",
      );
    }
  });

  test("tool failures require exactly the same input for recovery and may report explicit misses", () => {
    const events = [
      event("tool.requested", 1, "a"),
      event("tool.completed", 2, "a", {
        outcome: "failed",
        error: { class: "authentication_required" },
      }),
      event("tool.requested", 3, "b"),
      event("tool.completed", 4, "b", { outcome: "succeeded" }),
      event("tool.completed", 5, "c", {
        outcome: "failed",
        error: { class: "search_no_match", code: "exit_1" },
      }),
    ];
    const result = projectIncidents(events);
    expect(result.recovered?.severity).toBe("blocker");
    expect(result.miss?.event_id).toBe(events[4]!.event_id);
    expect(result.unresolved).toBeUndefined();
    const input = rows(events);
    input[2]!.operation_fingerprint!.digest = "different";
    expect(projectIncidentEvidence(input).unresolved?.event_id).toBe(events[1]!.event_id);
  });

  test("keeps bounded shell statuses separate from diagnoses and labels access blockers", () => {
    const shell = (code: string) =>
      projectIncidents([
        event("tool.completed", 2, "a", {
          outcome: "failed",
          error: { class: "adapter_tool_failure", code },
        }),
      ]).unresolved;
    expect(shell("exit_144")).toMatchObject({
      label: "Tool failed (exit 144)",
      reason: "Tool failed",
    });
    for (const code of ["exit_0", "exit_01", "exit_256", "exit_1_secret", "unknown"]) {
      expect(shell(code)?.label).toBe("Tool failed");
    }
    for (const error_class of [
      "browser_token_missing",
      "browser_script_unverified",
      "browser_action_refused",
      "firewall_blocked",
    ]) {
      expect(projectIncidents([end(1, "failed", { error_class })]).unresolved?.severity).toBe(
        "blocker",
      );
    }
  });

  test("new tasks, turns, generations and resumed sessions discard stale incidents", () => {
    const events = [start(1), end(1, "failed")];
    for (const type of [
      "session.started",
      "session.resumed",
      "turn.started",
      "coord.task_changed",
    ] as const) {
      const result = projectIncidents([
        ...events,
        event(type, 3, "boundary"),
        start(4),
        end(4, "succeeded"),
      ]);
      expect(result.unresolved).toBeUndefined();
      expect(result.recovered).toBeUndefined();
    }
    const other = rows([start(3), end(3, "succeeded")]).map((row) => ({
      ...row,
      generation_id: "other",
    }));
    expect(projectIncidentEvidence([...rows(events), ...other]).unresolved).toBeUndefined();
  });

  test("a late completion from superseded work cannot shadow the current task", () => {
    const current = end(3, "failed", { error_class: "request_timeout" });
    const result = projectIncidents([
      start(1),
      event("coord.task_changed", 2, "task"),
      start(3),
      current,
      end(1, "failed", { error_class: "permission_denied" }),
    ]);
    expect(result.unresolved?.event_id).toBe(current.event_id);
  });

  test("an enclosing tool failure cannot bury the command reason or block its exact retry", () => {
    const command = start(2);
    fixtureObject(command.links).parent_span_id = "parent";
    const failure = end(2, "failed", { error_class: "invalid_argument", exit_code: 2 });
    const wrapper = event("tool.completed", 4, "parent", {
      outcome: "failed",
      error: { class: "adapter_tool_failure" },
    });
    const result = projectIncidents([
      event("tool.requested", 1, "parent"),
      command,
      failure,
      wrapper,
      start(5),
      end(5, "succeeded"),
    ]);
    expect(result.duplicate_event_ids).toEqual([wrapper.event_id]);
    expect(result.unresolved).toBeUndefined();
    expect(result.recovered).toMatchObject({
      event_id: failure.event_id,
      label: "Invalid argument (exit 2)",
    });
  });

  test("unknown causes, sensitive tokens, fingerprints and commands never reach presentation", () => {
    const events = [
      start(1, "private_command"),
      end(1, "failed", { error_class: "private_token", exit_code: 17 }),
    ];
    const projection = projectIncidents(events);
    expect(projection.unresolved?.label).toBe("Command failed (exit 17)");
    expect(JSON.stringify(projection)).not.toMatch(/private|digest|sha256|key_epoch|span_id/);
    expect(JSON.stringify(incidentEvidence(events[1]!))).not.toContain("private_token");
    for (const outcome of ["unknown", "cancelled", "interrupted"]) {
      expect(projectIncidents([end(1, outcome)]).unresolved).toBeUndefined();
    }
  });
});
