import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeDir } from "../../../tests/helpers/remove-dir.ts";
import { initializeEventLedgerV3 } from "../events/v3/bootstrap.ts";
import { sha256V3 } from "../events/v3/canonical.ts";
import {
  recordLiveHookSignalV3,
  resolveLiveEventLedgerRouteV3,
} from "../events/v3/live-routing.ts";
import {
  readHookProducerStateV3,
  recordApprovedSessionEndV3,
} from "../events/v3/producers/recorder.ts";
import { readLedgerV3 } from "../events/v3/reader.ts";
import { reopenLiveCoordinationGenerationV3 } from "./live-authority-v3.ts";
import { countOutputLines, writeSessionEvent } from "./session-events.ts";

const roots: string[] = [];
const priorCoordRoot = process.env.HARNERY_COORD_ROOT_OVERRIDE;

afterEach(() => {
  if (priorCoordRoot === undefined) delete process.env.HARNERY_COORD_ROOT_OVERRIDE;
  else process.env.HARNERY_COORD_ROOT_OVERRIDE = priorCoordRoot;
  for (const root of roots.splice(0)) removeDir(root);
});

describe("session event live ledger routing", () => {
  test("refuses command recording before the V3 ledger is initialized", () => {
    const root = temporaryRoot();
    process.env.HARNERY_COORD_ROOT_OVERRIDE = root;

    writeSessionEvent("command.started", {
      instance_id: "agent-uninitialized",
      cmd_id: "cmd-uninitialized",
      cmd: "acme agents status",
      intent: "inspect status",
    });

    expect(existsSync(join(root, ".harnery", "ledgers", "v3", "active.ndjson"))).toBeFalse();
  });

  test("records command spans in the active V3 ledger", () => {
    const root = activeRoot();
    const instanceId = "agent-v3-fixture";
    const nativeSession = "native-v3-session";
    process.env.HARNERY_COORD_ROOT_OVERRIDE = root;
    const route = resolveLiveEventLedgerRouteV3(root);
    if (route.state !== "v3") throw new Error("expected V3 route");
    expect(
      recordLiveHookSignalV3({
        coordRoot: root,
        route,
        eventName: "session-start",
        payload: { session_id: nativeSession, raw: {} },
        adapter: "claude-code",
        instanceId,
      }).state,
    ).toBe("recorded");
    expect(
      recordLiveHookSignalV3({
        coordRoot: root,
        route,
        eventName: "user-prompt-submit",
        payload: { session_id: nativeSession, turn_id: "turn-1", prompt: "run it", raw: {} },
        adapter: "claude-code",
        instanceId,
      }).state,
    ).toBe("recorded");

    const secret = "do-not-retain-this-output";
    writeSessionEvent("command.started", {
      instance_id: instanceId,
      cmd_id: "cmd-v3",
      cmd: "acme agents status --json",
      intent: "inspect agents",
    });
    writeSessionEvent("command.output_observed", {
      instance_id: instanceId,
      cmd_id: "cmd-v3",
      stream: "stdout",
      line: secret,
    });
    writeSessionEvent("command.completed", {
      instance_id: instanceId,
      cmd_id: "cmd-v3",
      exit: 0,
      duration_ms: 25,
    });

    const commandEvents = readLedgerV3(root)
      .events.map(({ event }) => event)
      .filter((event) => event.producer.component === "session-tee");
    expect(commandEvents.map((event) => event.event_type)).toEqual([
      "command.started",
      "command.output_observed",
      "command.completed",
    ]);
    expect(existsSync(join(root, ".harnery/active", `${instanceId}.json`))).toBeFalse();
    expect(readFileSync(join(root, ".harnery/ledgers/v3/active.ndjson"), "utf8")).not.toContain(
      secret,
    );
  });

  test("only failed commands retain approved classifications, never free-form diagnostics", () => {
    const root = activeRoot();
    process.env.HARNERY_COORD_ROOT_OVERRIDE = root;
    const instanceId = "agent-v3-errors";
    const route = resolveLiveEventLedgerRouteV3(root);
    if (route.state !== "v3") throw new Error("expected V3 route");
    recordLiveHookSignalV3({
      coordRoot: root,
      route,
      eventName: "session-start",
      payload: { session_id: "native-errors", raw: {} },
      adapter: "claude-code",
      instanceId,
    });
    for (const [cmd_id, exit, error_class] of [
      ["known", 1, "unknown_option"],
      ["success", 0, "unknown_option"],
      ["untrusted", 1, "private_customer_token"],
      ["inherited", 1, "constructor"],
      ["unspecified", 1, undefined],
    ] as const) {
      const key = { instance_id: instanceId, cmd_id };
      writeSessionEvent("command.started", { ...key, cmd: "acme test" });
      writeSessionEvent("command.completed", { ...key, exit, error_class });
    }
    const completions = readLedgerV3(root).events.flatMap(({ event }) =>
      event.event_type === "command.completed" ? [event.payload.error_class] : [],
    );
    expect(completions).toEqual(["unknown_option", undefined, undefined, undefined, undefined]);
    expect(readFileSync(join(root, ".harnery/ledgers/v3/active.ndjson"), "utf8")).not.toContain(
      "private_customer_token",
    );
  });

  test("counts the lines and bytes of a multi-line output chunk", () => {
    const root = activeRoot();
    const instanceId = "agent-v3-chunk";
    const nativeSession = "native-v3-chunk";
    process.env.HARNERY_COORD_ROOT_OVERRIDE = root;
    const route = resolveLiveEventLedgerRouteV3(root);
    if (route.state !== "v3") throw new Error("expected V3 route");
    for (const [eventName, payload] of [
      ["session-start", { session_id: nativeSession, raw: {} }],
      [
        "user-prompt-submit",
        { session_id: nativeSession, turn_id: "turn-1", prompt: "run it", raw: {} },
      ],
    ] as const) {
      expect(
        recordLiveHookSignalV3({
          coordRoot: root,
          route,
          eventName,
          payload,
          adapter: "claude-code",
          instanceId,
        }).state,
      ).toBe("recorded");
    }
    const chunk = "first line\nsecond line\n\nthird line";
    writeSessionEvent("command.started", {
      instance_id: instanceId,
      cmd_id: "cmd-chunk",
      cmd: "acme fetch x",
    });
    writeSessionEvent("command.output_observed", {
      instance_id: instanceId,
      cmd_id: "cmd-chunk",
      stream: "stdout",
      line: chunk,
    });
    writeSessionEvent("command.completed", {
      instance_id: instanceId,
      cmd_id: "cmd-chunk",
      exit: 0,
    });

    const observed = readLedgerV3(root)
      .events.map(({ event }) => event)
      .filter((event) => event.event_type === "command.output_observed");
    expect(observed).toHaveLength(1);
    expect(observed[0]!.payload).toMatchObject({
      stream: "stdout",
      lines: 3,
      bytes: Buffer.byteLength(chunk, "utf8"),
    });
    expect(countOutputLines("")).toBe(0);
    expect(countOutputLines("one")).toBe(1);
  });

  test("buffers a burst without disk writes and flushes separate stream totals once", () => {
    const instanceId = "agent-output-burst";
    const root = startedRoot(instanceId);
    const fields = { instance_id: instanceId, cmd_id: "burst" };
    writeSessionEvent("command.started", { ...fields, cmd: "acme progress" });
    const before = snapshot(root);
    const chunk = "private-é-output\n\nnext";
    for (let index = 0; index < 100; index++) {
      writeSessionEvent("command.output_observed", { ...fields, stream: "stdout", line: chunk });
      writeSessionEvent("command.output_observed", {
        ...fields,
        stream: "stderr",
        line: "warning",
      });
    }
    expect(snapshot(root)).toEqual(before);
    writeSessionEvent("command.completed", { ...fields, exit: 7 });
    writeSessionEvent("command.completed", { ...fields, exit: 7 });
    const events = readLedgerV3(root)
      .events.map(({ event }) => event)
      .filter((event) => event.producer.component === "session-tee");
    expect(events.map((event) => event.event_type)).toEqual([
      "command.started",
      "command.output_observed",
      "command.output_observed",
      "command.completed",
    ]);
    expect(events[1]!.payload).toMatchObject({
      stream: "stdout",
      bytes: 100 * Buffer.byteLength(chunk),
      lines: 200,
    });
    expect(events[2]!.payload).toMatchObject({ stream: "stderr", bytes: 700, lines: 100 });
    expect(events[3]!.payload).toMatchObject({ exit_code: 7, outcome: "failed" });
    expect(events.map((event) => event.producer.sequence)).toEqual([1, 2, 3, 4]);
    // The output summaries were staged without draining; the completion write
    // must have appended them, leaving nothing behind in the spool.
    const spool = join(root, ".harnery", "ledgers", "v3", "spool");
    expect(readdirSync(spool).filter((name) => name.endsWith(".ready"))).toEqual([]);
    expect(JSON.stringify(snapshot(root))).not.toContain(chunk);
    expect(JSON.stringify(snapshot(root))).not.toContain("private-é-output");
  });

  test("keeps interleaved commands separate and pins their original root", () => {
    const instanceId = "agent-interleaved";
    const root = startedRoot(instanceId);
    for (const cmd_id of ["one", "two"]) {
      writeSessionEvent("command.started", {
        instance_id: instanceId,
        cmd_id,
        cmd: "acme progress",
      });
    }
    process.env.HARNERY_COORD_ROOT_OVERRIDE = temporaryRoot();
    for (const [cmd_id, line] of [
      ["one", "first"],
      ["two", "second"],
      ["one", "third"],
    ]) {
      writeSessionEvent("command.output_observed", { instance_id: instanceId, cmd_id, line });
    }
    for (const cmd_id of ["two", "one"]) {
      writeSessionEvent("command.completed", { instance_id: instanceId, cmd_id, exit: 0 });
    }
    const outputs = readLedgerV3(root)
      .events.map(({ event }) => event)
      .filter((event) => event.event_type === "command.output_observed");
    expect(outputs.map((event) => event.payload.bytes)).toEqual([6, 10]);
    expect(outputs.map((event) => event.payload.lines)).toEqual([1, 2]);
    expect(outputs.every((event) => event.payload.stream === "combined")).toBeTrue();
  });

  test("flushes output on process.exit without inventing successful completion", () => {
    const instanceId = "agent-exit-output";
    const root = startedRoot(instanceId);
    const source = `
      import { writeSessionEvent } from ${JSON.stringify(join(import.meta.dir, "session-events.ts"))};
      const fields = { instance_id: ${JSON.stringify(instanceId)}, cmd_id: "exiting" };
      writeSessionEvent("command.started", { ...fields, cmd: "acme exit" });
      writeSessionEvent("command.output_observed", { ...fields, stream: "stdout", line: "exit output" });
      process.exit(9);
    `;
    const child = Bun.spawnSync([process.execPath, "--eval", source], {
      env: { ...process.env, HARNERY_COORD_ROOT_OVERRIDE: root },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(child.exitCode).toBe(9);
    expect(child.stderr.toString()).toBe("");
    const events = readLedgerV3(root)
      .events.map(({ event }) => event)
      .filter((event) => event.producer.component === "session-tee");
    expect(events.map((event) => event.event_type)).toEqual([
      "command.started",
      "command.output_observed",
    ]);
    expect(events[1]!.payload).toMatchObject({ stream: "stdout", bytes: 11, lines: 1 });
  });

  test("records a command outside an open turn against its session", () => {
    const root = activeRoot();
    const instanceId = "agent-v3-no-turn";
    process.env.HARNERY_COORD_ROOT_OVERRIDE = root;
    const route = resolveLiveEventLedgerRouteV3(root);
    if (route.state !== "v3") throw new Error("expected V3 route");
    expect(
      recordLiveHookSignalV3({
        coordRoot: root,
        route,
        eventName: "session-start",
        payload: { session_id: "native-v3-no-turn", raw: {} },
        adapter: "claude-code",
        instanceId,
      }).state,
    ).toBe("recorded");

    writeSessionEvent("command.started", {
      instance_id: instanceId,
      cmd_id: "cmd-no-turn",
      cmd: "acme agents status",
      intent: "inspect status",
    });
    writeSessionEvent("command.completed", {
      instance_id: instanceId,
      cmd_id: "cmd-no-turn",
      exit: 0,
      duration_ms: 5,
    });

    expect(diagnosticNames(root)).toEqual([]);
    const read = readLedgerV3(root);
    expect(read.diagnostics).toEqual([]);
    const commands = read.events
      .map(({ event }) => event)
      .filter((event) => event.producer.component === "session-tee");
    expect(commands.map((event) => event.event_type)).toEqual([
      "command.started",
      "command.completed",
    ]);
    for (const event of commands) expect("turn_id" in event.scope).toBeFalse();
  });

  test("still reports a command whose session has no hook generation", () => {
    const root = activeRoot();
    process.env.HARNERY_COORD_ROOT_OVERRIDE = root;
    writeSessionEvent("command.started", {
      instance_id: "agent-v3-no-generation",
      cmd_id: "cmd-no-generation",
      cmd: "acme agents status",
      intent: "inspect status",
    });
    const unjoinable = diagnosticNames(root).filter((name) =>
      name.startsWith("command_emit_unjoinable-"),
    );
    expect(unjoinable).toHaveLength(1);
    const body = readFileSync(
      join(root, ".harnery/ledgers/v3/diagnostics", unjoinable[0] as string),
      "utf8",
    );
    expect(body).toContain("hook_generation_not_found");
  });

  test("records the lifecycle-reopen gap against the session, then joins the first prompt", () => {
    const root = activeRoot();
    const instanceId = "agent-v3-reopen";
    const nativeSession = "native-v3-reopen";
    process.env.HARNERY_COORD_ROOT_OVERRIDE = root;
    const route = resolveLiveEventLedgerRouteV3(root);
    if (route.state !== "v3") throw new Error("expected V3 route");
    expect(
      recordLiveHookSignalV3({
        coordRoot: root,
        route,
        eventName: "session-start",
        payload: { session_id: nativeSession, raw: {} },
        adapter: "claude-code",
        instanceId,
      }).state,
    ).toBe("recorded");
    const terminal = readHookProducerStateV3(root, "claude-code", nativeSession);
    if (!terminal) throw new Error("expected initial producer state");
    expect(
      recordApprovedSessionEndV3({
        coordRoot: root,
        mode: route.mode,
        instance_id: terminal.instance_id,
        generation_id: terminal.generation_id,
        build_id: route.build_id,
        platform: "linux",
        reason: "approved_explicit_end",
        outcome: "succeeded",
        coordination_finalized: true,
      }).state,
    ).toBe("recorded");
    expect(
      reopenLiveCoordinationGenerationV3({
        coordRoot: root,
        owner: instanceId,
        nativeSessionId: nativeSession,
      }).state,
    ).toBe("reopened");

    for (const [type, fields] of [
      ["command.started", { cmd: "acme agents lifecycle active", intent: "reopen work" }],
      ["command.output_observed", { stream: "stdout", line: "reopened" }],
      ["command.completed", { exit: 0, duration_ms: 5 }],
    ] as const) {
      writeSessionEvent(type, { instance_id: instanceId, cmd_id: "cmd-reopen", ...fields });
    }
    expect(diagnosticNames(root).some((name) => name.startsWith("command_emit_unjoinable-"))).toBe(
      false,
    );
    const gapCommands = readLedgerV3(root)
      .events.map(({ event }) => event)
      .filter((event) => event.producer.component === "session-tee");
    expect(gapCommands.map((event) => event.event_type)).toEqual([
      "command.started",
      "command.output_observed",
      "command.completed",
    ]);
    for (const event of gapCommands) expect("turn_id" in event.scope).toBeFalse();
    const awaitingPrompt = readHookProducerStateV3(root, "claude-code", nativeSession);
    expect(awaitingPrompt).toMatchObject({
      session_start_derivation: "approved_lifecycle_reopen",
    });
    expect(awaitingPrompt?.current_turn_id).toBeUndefined();

    expect(
      recordLiveHookSignalV3({
        coordRoot: root,
        route,
        eventName: "user-prompt-submit",
        payload: { session_id: nativeSession, turn_id: "turn-after-reopen", raw: {} },
        adapter: "claude-code",
        instanceId,
      }).state,
    ).toBe("recorded");
    const prompted = readHookProducerStateV3(root, "claude-code", nativeSession);
    expect(prompted).toMatchObject({
      current_turn_id: expect.stringMatching(/^tid_/),
    });
    expect(prompted?.session_start_derivation).toBeUndefined();
    writeSessionEvent("command.started", {
      instance_id: instanceId,
      cmd_id: "cmd-after-prompt",
      cmd: "acme agents status",
      intent: "inspect status",
    });
    writeSessionEvent("command.completed", {
      instance_id: instanceId,
      cmd_id: "cmd-after-prompt",
      exit: 0,
      duration_ms: 10,
    });
    const read = readLedgerV3(root);
    expect(read.diagnostics).toEqual([]);
    const commands = read.events
      .map(({ event }) => event)
      .filter((event) => event.producer.component === "session-tee");
    expect(commands.map((event) => event.event_type)).toEqual([
      "command.started",
      "command.output_observed",
      "command.completed",
      "command.started",
      "command.completed",
    ]);
    expect(commands.slice(3).every((event) => "turn_id" in event.scope)).toBeTrue();
  });
});

function diagnosticNames(root: string): string[] {
  const directory = join(root, ".harnery/ledgers/v3/diagnostics");
  return existsSync(directory) ? readdirSync(directory) : [];
}

function activeRoot(): string {
  const root = temporaryRoot();
  initializeEventLedgerV3({
    coordRoot: root,
    harneryBuild: "fixture",
    hostBuild: "fixture",
    configDigest: sha256V3("config"),
    approvalRecordId: "test-session-events",
    now: () => new Date("2026-08-16T18:00:00.000Z"),
  });
  return root;
}

function startedRoot(instanceId: string): string {
  const root = activeRoot();
  process.env.HARNERY_COORD_ROOT_OVERRIDE = root;
  const route = resolveLiveEventLedgerRouteV3(root);
  if (route.state !== "v3") throw new Error("expected V3 route");
  for (const [eventName, payload] of [
    ["session-start", { session_id: instanceId, raw: {} }],
    ["user-prompt-submit", { session_id: instanceId, turn_id: "turn-1", raw: {} }],
  ] as const) {
    expect(
      recordLiveHookSignalV3({
        coordRoot: root,
        route,
        eventName,
        payload,
        adapter: "claude-code",
        instanceId,
      }).state,
    ).toBe("recorded");
  }
  return root;
}

function snapshot(root: string): Record<string, string> {
  const files: Record<string, string> = {};
  for (const entry of readdirSync(root, { recursive: true, withFileTypes: true })) {
    if (entry.isFile()) {
      const path = join(entry.parentPath, entry.name);
      files[path] = readFileSync(path, "utf8");
    }
  }
  return files;
}

function temporaryRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "harnery-session-events-routing-"));
  roots.push(root);
  return root;
}
