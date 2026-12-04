import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type EventV3Fixture,
  eventV3Fixture,
  fixtureObject,
} from "../../tests/helpers/event-v3.ts";
import { removeDir } from "../../tests/helpers/remove-dir.ts";
import type { EmitContext } from "../commander.ts";
import { createHarneryProgram, loadLazyCommand } from "../commander.ts";
import { canonicalJsonV3 } from "../core/events/v3/canonical.ts";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) removeDir(root);
});

describe("events latency command", () => {
  test("registers read-only V3 latency views", async () => {
    const program = createHarneryProgram();
    await loadLazyCommand(program, "events");
    const command = program.commands.find((candidate) => candidate.name() === "events");
    expect(command?.commands.map((candidate) => candidate.name())).toEqual([
      "recover-ready",
      "latency",
      "epochs",
      "query",
    ]);
    expect(
      command?.commands
        .find((candidate) => candidate.name() === "latency")
        ?.options.map(({ long }) => long),
    ).toEqual([
      "--root",
      "--since",
      "--until",
      "--session",
      "--limit",
      "--candidate",
      "--by-tool",
      "--by-generation",
      "--full",
      "--json",
    ]);
  });

  test("snapshots turn, generation, and tool views from one candidate ledger", async () => {
    const root = fixtureLedger();

    const turn = captureEmit();
    await run(root, [], turn.emit);
    expect(turn.text().trimEnd().split("\n")).toMatchInlineSnapshot(`
      [
        "GENERATION                                TURN                                                                  WALL    TOOL   COMMAND  WAIT  ACTION  POST-TOOL  INFERENCE  HARNESS  RESIDUAL  CONTEXT",
        "----------------------------------------  --------------------------------------------------------------------  ------  -----  -------  ----  ------  ---------  ---------  -------  --------  -------",
        "gen_00000000-0000-7000-8000-000000000001  sid_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa  1000ms  300ms  0ms      ?     ?       700ms      50ms       20ms     ?         ?",
      ]
    `);

    const generation = captureEmit();
    await run(root, ["--by-generation"], generation.emit);
    expect(generation.text().trimEnd().split("\n")).toMatchInlineSnapshot(`
      [
        "GENERATION                                TURNS  WALL    TOOL   COMMAND  WAIT  ACTION  INFERENCE  HARNESS  RESIDUAL",
        "----------------------------------------  -----  ------  -----  -------  ----  ------  ---------  -------  --------",
        "gen_00000000-0000-7000-8000-000000000001  1      1000ms  300ms  0ms      ?     ?       50ms       20ms     ?",
      ]
    `);

    const tool = captureEmit();
    await run(root, ["--by-tool"], tool.emit);
    expect(tool.text().trimEnd().split("\n")).toMatchInlineSnapshot(`
      [
        "NAMESPACE  TOOL  CALLS  INCLUSIVE  COVERAGE",
        "---------  ----  -----  ---------  --------",
        "functions  exec  1      300ms      complete",
      ]
      `);
  }, 15_000);

  test("JSON preserves unknown metrics, omits full projections by default, and includes them with --full", async () => {
    const root = fixtureLedger({ unknownToolDuration: true });
    const compact = captureEmit();
    await run(root, ["--json"], compact.emit);
    const parsed = JSON.parse(compact.text()) as Record<string, unknown>;
    expect(parsed.latency).toBeUndefined();
    expect(parsed.economics).toBeUndefined();
    const view = parsed.view as { kind: string; rows: Array<{ tool_ms: Record<string, unknown> }> };
    expect(view.rows[0]?.tool_ms).toMatchObject({ state: "unknown", known_ms: 0 });
    expect(parsed.meta).toMatchObject({ total_turns: 1, matched_turns: 1, shown: 1 });

    const full = captureEmit();
    await run(root, ["--json", "--full"], full.emit);
    const parsedFull = JSON.parse(full.text()) as Record<string, unknown>;
    const latency = parsedFull.latency as { turns: Array<{ tool_ms: Record<string, unknown> }> };
    expect(latency.turns[0]?.tool_ms).toMatchObject({ state: "unknown", known_ms: 0 });
    expect(parsedFull.economics).toBeDefined();
  });

  test("filters turns by --since, --until, --session, and --limit", async () => {
    const root = fixtureLedger();
    const futureOut = captureEmit();
    await run(root, ["--since", "2099-01-01T00:00:00Z", "--json"], futureOut.emit);
    expect((JSON.parse(futureOut.text()) as { view: { rows: unknown[] } }).view.rows).toHaveLength(
      0,
    );

    const matchedOut = captureEmit();
    await run(root, ["--since", "2020-01-01T00:00:00Z", "--limit", "1", "--json"], matchedOut.emit);
    expect((JSON.parse(matchedOut.text()) as { view: { rows: unknown[] } }).view.rows).toHaveLength(
      1,
    );
  });
});

async function run(root: string, options: string[], emit: EmitContext): Promise<void> {
  await createHarneryProgram({ emit }).parseAsync(
    ["events", "latency", "--root", root, "--candidate", ...options],
    { from: "user" },
  );
}

function fixtureLedger(options: { unknownToolDuration?: boolean } = {}): string {
  const root = mkdtempSync(join(tmpdir(), "harnery-events-cli-"));
  roots.push(root);
  const genesis = eventV3Fixture("ledger.genesis", 1);
  const session = eventV3Fixture("session.started", 2);
  const sessionScope = fixtureObject(session.scope);
  const runtimeAttestation = fixtureObject(fixtureObject(session.payload).runtime_attestation);
  runtimeAttestation.attestation_id = session.attestation_id;
  runtimeAttestation.generation_id = sessionScope.generation_id;
  runtimeAttestation.declared_by_event_id = session.event_id;
  const tool = terminal("tool.completed", 3, 300);
  fixtureObject(tool.payload).tool = { namespace: "functions", name: "exec" };
  const turn = terminal("turn.completed", 4, 1000);
  const turnPayload = fixtureObject(turn.payload);
  turnPayload.tool_call_count = observed(1);
  turnPayload.inference = observed({ api_time_ms: 50, request_count: 1 });
  turnPayload.harness = observed({ hook_time_ms: 20, hook_count: 2 });
  alignTurn(turn, tool);
  if (options.unknownToolDuration) {
    const unknown = { state: "unknown", reason: "terminal_timing_unavailable" };
    fixtureObject(tool.payload).duration_ms = unknown;
    fixtureObject(fixtureObject(tool.payload).span).duration_ms = structuredClone(unknown);
  }
  const ledgerRoot = join(root, ".harnery", "ledgers", "v3");
  mkdirSync(ledgerRoot, { recursive: true });
  writeFileSync(
    join(ledgerRoot, "active.ndjson"),
    [genesis, session, tool, turn].map((event) => `${canonicalJsonV3(event)}\n`).join(""),
    "utf8",
  );
  return root;
}

function terminal(
  eventType: "tool.completed" | "turn.completed",
  sequence: number,
  duration: number,
) {
  const event = eventV3Fixture(eventType, sequence);
  const payload = fixtureObject(event.payload);
  payload.duration_ms = observed(duration);
  const span = fixtureObject(payload.span);
  span.opened_at = "2026-08-18T14:00:00.000Z";
  span.duration_ms = observed(duration);
  return event;
}

function alignTurn(turn: EventV3Fixture, event: EventV3Fixture): void {
  const turnScope = fixtureObject(turn.scope);
  const eventScope = fixtureObject(event.scope);
  eventScope.generation_id = turnScope.generation_id;
  eventScope.turn_id = turnScope.turn_id;
}

function observed(value: unknown) {
  return { state: "observed", value, attestation: "native", confidence: "exact" };
}

function captureEmit(): { emit: EmitContext; text: () => string } {
  let buffer = "";
  const append = (value: unknown) => {
    buffer += typeof value === "string" ? value : `${JSON.stringify(value)}\n`;
  };
  return {
    emit: {
      config: () => {},
      data: append,
      rows: append,
      text: append,
      file: () => {},
      error: append,
      log: () => {},
      setExitCode: () => {},
    },
    text: () => buffer,
  };
}
