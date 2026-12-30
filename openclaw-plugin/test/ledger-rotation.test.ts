import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type EventV3EpochReplacementStepV3,
  rotateOversizedEventLedgerV3,
} from "../../src/core/events/v3/bootstrap.ts";
import type { EventV3 } from "../../src/core/events/v3/contract.ts";
import { readLedgerV3 } from "../../src/core/events/v3/reader.ts";
import { eventV3Paths } from "../../src/core/events/v3/writer.ts";
import { removeDir } from "../../tests/helpers/remove-dir.ts";
import { createRecordQueue } from "../src/record.ts";
import {
  createRecordWorkerProcessor,
  type RecordWorkerProcessor,
  type RecordWorkerRuntimeDependencies,
} from "../src/record-worker-runtime.ts";
import type { HarneryOpenClawConfig, OpenClawTranslation } from "../src/types.ts";

const roots: string[] = [];
const savedThreshold = process.env.HARNERY_EVENT_V3_ROTATE_ACTIVE_BYTES;

beforeEach(() => setThreshold(0));

afterEach(() => {
  for (const root of roots.splice(0)) removeDir(root);
  if (savedThreshold === undefined) delete process.env.HARNERY_EVENT_V3_ROTATE_ACTIVE_BYTES;
  else process.env.HARNERY_EVENT_V3_ROTATE_ACTIVE_BYTES = savedThreshold;
});

function setThreshold(bytes: number): void {
  process.env.HARNERY_EVENT_V3_ROTATE_ACTIVE_BYTES = String(bytes);
}

function freshRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "openclaw-rotation-"));
  roots.push(root);
  return root;
}

function pluginConfig(root: string): HarneryOpenClawConfig {
  return {
    mode: "record",
    ledgerRoot: root,
    logRoot: join(root, "logs"),
    agents: ["main"],
    excludeAgents: [],
    debug: true,
    recorderFault: false,
    queueCapacity: 128,
  };
}

function worker(
  root: string,
  dependencies: RecordWorkerRuntimeDependencies = {},
): RecordWorkerProcessor {
  return createRecordWorkerProcessor(
    { config: pluginConfig(root), packageVersion: "0.1.0", instanceId: "inst_openclaw-fixture" },
    dependencies,
  );
}

let nextMessage = 0;

function send(
  processor: RecordWorkerProcessor,
  signal: OpenClawTranslation["signal"],
  session: string,
  payload: Record<string, unknown> = {},
): void {
  expect(
    processor.processDetailed({
      id: ++nextMessage,
      kind: "record",
      hook: "session_start",
      translation: { signal, payload: { raw: {}, session_id: session, ...payload } },
    }),
  ).toEqual({ ok: true });
}

const prompt = (p: RecordWorkerProcessor, session: string, turn: string) =>
  send(p, "user-prompt-submit", session, { turn_id: turn, prompt: "go" });
const stop = (p: RecordWorkerProcessor, session: string, turn: string) =>
  send(p, "stop", session, { turn_id: turn });
const tool = (p: RecordWorkerProcessor, phase: "pre" | "post", session: string, turn: string) =>
  send(p, `${phase}-tool-use`, session, {
    turn_id: turn,
    tool_use_id: `${session}-${turn}-tool`,
    tool_name: "Read",
    tool_input: { path: "a" },
    ...(phase === "post" ? { tool_response: "ok" } : {}),
  });

/** The worker rotates after the event loop turn that recorded the signals. */
const idle = () => new Promise<void>((resolve) => setImmediate(() => setImmediate(resolve)));

const flush = (p: RecordWorkerProcessor) =>
  expect(p.process({ id: ++nextMessage, kind: "flush" })).toBe(true);

function archivedEpochs(root: string): string[] {
  const directory = join(root, ".harnery", "ledgers", "v3-archives");
  return existsSync(directory)
    ? readdirSync(directory)
        .sort()
        .map((name) => join(directory, name))
    : [];
}

function archivedEvents(epoch: string): EventV3[] {
  return readFileSync(join(epoch, "active.ndjson"), "utf8")
    .trimEnd()
    .split("\n")
    .map((line) => JSON.parse(line) as EventV3);
}

/** Every event of the live epoch, after proving that none is stuck in its queue. */
function liveEvents(root: string): EventV3[] {
  const ledger = readLedgerV3(root);
  expect(ledger).toMatchObject({ complete: true, diagnostics: [] });
  expect(readdirSync(eventV3Paths(root).spool)).toEqual([]);
  return ledger.events.map(({ event }) => event);
}

/** Events the gateway reported itself, without the ones a rotation derives. */
function native(events: EventV3[], type: EventV3["event_type"]): EventV3[] {
  return events.filter(
    (event) => event.event_type === type && event.provenance.attestation === "native",
  );
}

const ofType = (events: EventV3[], type: EventV3["event_type"]) =>
  events.filter((event) => event.event_type === type);

const debugLog = (root: string) =>
  readFileSync(join(root, "logs", "debug.jsonl"), "utf8")
    .trimEnd()
    .split("\n")
    .map((line) => JSON.parse(line) as Record<string, unknown>);

describe("OpenClaw ledger rotation", () => {
  test("a rotation between two signals loses neither and duplicates neither", async () => {
    const root = freshRoot();
    const processor = worker(root);
    send(processor, "session-start", "a");
    send(processor, "session-start", "b");
    prompt(processor, "a", "one");
    tool(processor, "pre", "a", "one");
    tool(processor, "post", "a", "one");
    setThreshold(1);
    stop(processor, "a", "one");
    await idle();
    setThreshold(0);

    const [epoch, ...others] = archivedEpochs(root);
    expect(others).toEqual([]);
    const before = archivedEvents(epoch!);

    prompt(processor, "a", "two");
    stop(processor, "a", "two");
    prompt(processor, "b", "one");
    stop(processor, "b", "one");
    send(processor, "session-end", "a");
    send(processor, "session-end", "b");
    flush(processor);
    const after = liveEvents(root);

    // Each signal is in exactly one epoch.
    for (const [type, first, second] of [
      ["session.started", 2, 0],
      ["turn.started", 1, 2],
      ["tool.requested", 1, 0],
      ["tool.completed", 1, 0],
      ["turn.completed", 1, 2],
      ["session.ended", 0, 2],
    ] as const) {
      expect([type, native(before, type).length, native(after, type).length]).toEqual([
        type,
        first,
        second,
      ]);
    }
    const ids = [...before, ...after].map((event) => event.event_id);
    expect(new Set(ids).size).toBe(ids.length);

    // Both sessions stay open across the boundary under one new generation each.
    const reopened = ofType(after, "session.started");
    expect(reopened.map((event) => event.provenance.attestation)).toEqual(["derived", "derived"]);
    const generation = (event: EventV3) =>
      "generation_id" in event.scope ? event.scope.generation_id : undefined;
    expect(new Set(ofType(after, "session.ended").map(generation))).toEqual(
      new Set(reopened.map(generation)),
    );
    expect(before.map(generation)).not.toContain(generation(reopened[0]!));
  }, 30_000);

  test("idle sessions cost a rotation nothing and still end once", async () => {
    const root = freshRoot();
    const processor = worker(root);
    for (const session of ["idle", "ended", "untouched"]) send(processor, "session-start", session);
    setThreshold(1);
    send(processor, "session-end", "ended");
    await idle();
    expect(liveEvents(root).map((event) => event.event_type)).toEqual([
      "ledger.genesis",
      "ledger.activated",
    ]);

    // A second rotation, so that the idle session is not in the newest archive.
    send(processor, "session-start", "later");
    await idle();
    setThreshold(0);
    expect(archivedEpochs(root)).toHaveLength(2);

    send(processor, "session-end", "idle");
    // A repeated end of a closed session reopens nothing, in either epoch.
    send(processor, "session-end", "idle");
    send(processor, "session-end", "ended");
    flush(processor);
    const after = liveEvents(root);
    expect(ofType(after, "session.started")).toHaveLength(1);
    expect(ofType(after, "session.started")[0]!.provenance.source_event).toBe(
      "openclaw.epoch-rotation-reanchor",
    );
    expect(native(after, "session.ended")).toHaveLength(1);
  }, 30_000);

  test("a rotation waits for an open turn, so no tool call straddles it", async () => {
    const root = freshRoot();
    const processor = worker(root);
    send(processor, "session-start", "busy");
    prompt(processor, "busy", "one");
    tool(processor, "pre", "busy", "one");
    setThreshold(statSize(root));
    send(processor, "session-start", "other");
    await idle();
    expect(archivedEpochs(root)).toEqual([]);

    tool(processor, "post", "busy", "one");
    stop(processor, "busy", "one");
    await idle();
    expect(archivedEpochs(root)).toHaveLength(1);
    setThreshold(0);
    const before = archivedEvents(archivedEpochs(root)[0]!);
    expect(native(before, "tool.completed")).toHaveLength(1);
    expect(native(before, "turn.completed")).toHaveLength(1);
  }, 30_000);

  test("a turn that never ends cannot hold back rotation for good", async () => {
    const root = freshRoot();
    const processor = worker(root);
    send(processor, "session-start", "stuck");
    prompt(processor, "stuck", "one");
    tool(processor, "pre", "stuck", "one");
    setThreshold(1);
    send(processor, "session-start", "other");
    await idle();
    expect(archivedEpochs(root)).toHaveLength(1);
    setThreshold(0);

    // The open turn continues in the new epoch and its tool result is kept.
    tool(processor, "post", "stuck", "one");
    stop(processor, "stuck", "one");
    send(processor, "session-end", "stuck");
    flush(processor);
    const after = liveEvents(root);
    expect(native(after, "tool.completed")).toHaveLength(1);
    expect(native(after, "turn.completed")).toHaveLength(1);
    expect(native(after, "session.ended")).toHaveLength(1);
  }, 30_000);

  test("a new worker rotates a ledger that is already far over the limit", async () => {
    const root = freshRoot();
    const first = worker(root);
    send(first, "session-start", "old");
    for (const turn of ["one", "two", "three"]) {
      prompt(first, "old", turn);
      stop(first, "old", turn);
    }
    await idle();
    const bytes = readFileSync(eventV3Paths(root).active);
    expect(archivedEpochs(root)).toEqual([]);

    setThreshold(1024);
    const second = worker(root);
    send(second, "session-start", "new");
    await idle();
    setThreshold(0);

    const [epoch, ...others] = archivedEpochs(root);
    expect(others).toEqual([]);
    const archived = readFileSync(join(epoch!, "active.ndjson"));
    // The old history is kept byte for byte, followed only by the new signal.
    expect(archived.subarray(0, bytes.length).equals(bytes)).toBe(true);
    expect(native(archivedEvents(epoch!), "session.started")).toHaveLength(2);

    prompt(second, "old", "four");
    stop(second, "old", "four");
    flush(second);
    expect(native(liveEvents(root), "turn.completed")).toHaveLength(1);
  }, 30_000);

  test("queued session endings land in the epoch that is closed", async () => {
    const root = freshRoot();
    const processor = worker(root);
    send(processor, "session-start", "a");
    send(processor, "session-start", "b");
    setThreshold(1);
    send(processor, "session-end", "a");
    send(processor, "session-end", "b");
    await idle();
    setThreshold(0);
    expect(archivedEpochs(root)).toHaveLength(1);
    expect(native(archivedEvents(archivedEpochs(root)[0]!), "session.ended")).toHaveLength(2);
    flush(processor);
    // Neither session is reopened by the rotation.
    expect(liveEvents(root).map((event) => event.event_type)).toEqual([
      "ledger.genesis",
      "ledger.activated",
    ]);
  }, 30_000);

  test("no rotation starts after the worker has shut down", async () => {
    const root = freshRoot();
    const processor = worker(root);
    send(processor, "session-start", "a");
    setThreshold(1);
    send(processor, "session-end", "a");
    expect(processor.process({ id: ++nextMessage, kind: "shutdown" })).toBe(true);
    await idle();
    expect(archivedEpochs(root)).toEqual([]);
  });

  for (const failedStep of [
    "replacement_decided",
    "epoch_archived",
    "genesis_published",
  ] as const satisfies readonly EventV3EpochReplacementStepV3[]) {
    test(`recording continues after a rotation fails at ${failedStep}`, async () => {
      const root = freshRoot();
      let failures = 0;
      const processor = worker(root, {
        rotateLedger: (coordRoot, options) =>
          rotateOversizedEventLedgerV3(coordRoot, {
            ...options,
            onStep: (step) => {
              if (step !== failedStep || failures > 0) return;
              failures += 1;
              throw new Error("injected rotation failure");
            },
          }),
      });
      send(processor, "session-start", "a");
      prompt(processor, "a", "one");
      setThreshold(1);
      stop(processor, "a", "one");
      await idle();
      setThreshold(0);
      expect(failures).toBe(1);
      expect(debugLog(root)).toContainEqual(
        expect.objectContaining({
          event: "ledger_rotation_failed",
          reason: "injected rotation failure",
        }),
      );

      prompt(processor, "a", "two");
      stop(processor, "a", "two");
      send(processor, "session-end", "a");
      flush(processor);
      const events = [...archivedEpochs(root).flatMap(archivedEvents), ...liveEvents(root)];
      expect(native(events, "turn.started")).toHaveLength(2);
      expect(native(events, "turn.completed")).toHaveLength(2);
      expect(native(events, "session.ended")).toHaveLength(1);
    }, 30_000);
  }

  test("the real worker thread rotates and keeps every queued signal", async () => {
    const root = freshRoot();
    setThreshold(4096);
    const reports: string[] = [];
    const queue = createRecordQueue(pluginConfig(root), {
      packageVersion: "0.1.0",
      report: (line) => reports.push(line),
    });
    const enqueue = (signal: OpenClawTranslation["signal"], payload: Record<string, unknown>) =>
      queue.enqueue("session_start", {
        signal,
        payload: { raw: {}, session_id: "threaded", ...payload },
      });
    const turns = 12;
    void enqueue("session-start", {});
    for (let turn = 0; turn < turns; turn += 1) {
      const turnId = { turn_id: `turn-${turn}` };
      void enqueue("user-prompt-submit", { ...turnId, prompt: "go" });
      // Let the worker go idle now and then, as a gateway does between turns.
      const stopped = enqueue("stop", turnId);
      if (turn % 3 === 0) await stopped;
    }
    void enqueue("session-end", {});
    await queue.close();
    setThreshold(0);

    expect(reports).toEqual([]);
    expect(archivedEpochs(root).length).toBeGreaterThan(0);
    const events = [...archivedEpochs(root).flatMap(archivedEvents), ...liveEvents(root)];
    expect(native(events, "turn.started")).toHaveLength(turns);
    expect(native(events, "turn.completed")).toHaveLength(turns);
    expect(native(events, "session.ended")).toHaveLength(1);
    expect(new Set(events.map((event) => event.event_id)).size).toBe(events.length);
  }, 60_000);
});

/** A limit the active file has reached, but not twice over. */
function statSize(root: string): number {
  return readFileSync(eventV3Paths(root).active).length;
}
