import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, renameSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { removeDir } from "../../../../tests/helpers/remove-dir.ts";
import { initializeEventLedgerV3, rotateOversizedEventLedgerV3 } from "./bootstrap.ts";
import { normalizeNativeIdV3, sha256V3 } from "./canonical.ts";
import { readEventV3ControlState } from "./control.ts";
import { fingerprintContextV3 } from "./fingerprint-keys.ts";
import { delegationIdV3, generationIdV3 } from "./ids.ts";
import { recordLiveHookSignalV3, resolveLiveEventLedgerRouteV3 } from "./live-routing.ts";
import {
  appendHookIntakeRecordV3,
  type HookIntakeRecordV3,
  listHookIntakeGroupsV3,
} from "./producers/intake.ts";
import { drainHookIntakeSpoolV3, recordHookSignalV3 } from "./producers/recorder.ts";
import { readLedgerV3 } from "./reader.ts";

const SESSION = "native-busy-parent";
const INSTANCE = "agent-BusyParent";
const roots: string[] = [];
const savedThreshold = process.env.HARNERY_EVENT_V3_ROTATE_ACTIVE_BYTES;

beforeEach(() => {
  process.env.HARNERY_EVENT_V3_ROTATE_ACTIVE_BYTES = "0";
});

afterEach(() => {
  for (const root of roots.splice(0)) removeDir(root);
  if (savedThreshold === undefined) delete process.env.HARNERY_EVENT_V3_ROTATE_ACTIVE_BYTES;
  else process.env.HARNERY_EVENT_V3_ROTATE_ACTIVE_BYTES = savedThreshold;
});

function activeRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "harnery-v3-intake-rotation-"));
  roots.push(root);
  initializeEventLedgerV3({
    coordRoot: root,
    harneryBuild: "fixture",
    hostBuild: "fixture-host",
    configDigest: sha256V3("config"),
    approvalRecordId: "fixture-initial",
  });
  return root;
}

function record(root: string, eventName: string, payload: Record<string, unknown> = {}) {
  const route = resolveLiveEventLedgerRouteV3(root);
  if (route.state !== "v3") throw new Error("expected V3 route");
  return recordLiveHookSignalV3({
    coordRoot: root,
    route,
    eventName,
    payload: { session_id: SESSION, raw: {}, ...payload },
    adapter: "claude-code",
    instanceId: INSTANCE,
  });
}

function sessionHashOf(root: string, nativeSessionId: string): `hid_${string}` {
  const control = readEventV3ControlState(root);
  if (control.state !== "active") throw new Error("expected an active ledger");
  const { event, profile } = control.genesis;
  const context = fingerprintContextV3(
    root,
    event.scope.root_id as `root_${string}`,
    undefined,
    profile.privacy_key_epoch,
  );
  return normalizeNativeIdV3(context, "claude-code.session", nativeSessionId);
}

/** Queue a signal as a hook does when another process holds the session's lease. */
function queue(
  root: string,
  signal: HookIntakeRecordV3["signal"],
  payload: Record<string, unknown>,
  other?: { child: string; delegated_child?: Record<string, string> },
): string {
  const route = resolveLiveEventLedgerRouteV3(root);
  if (route.state !== "v3") throw new Error("expected V3 route");
  const states = readdirSync(
    join(root, ".harnery", "ledgers", "v3", "private-producers", "claude-code"),
  ).filter((name) => /^hid_[a-f0-9]{64}\.json$/.test(name));
  expect(states).toHaveLength(1);
  const sessionHash = other
    ? sessionHashOf(root, other.child)
    : (states[0]!.slice(0, -".json".length) as `hid_${string}`);
  return appendHookIntakeRecordV3(root, sessionHash, {
    format: "harnery-v3-hook-intake",
    format_version: 1,
    mode: route.mode,
    signal,
    payload: { session_id: SESSION, raw: {}, ...payload },
    adapter: "claude-code",
    instance_id: `inst_${other?.child ?? INSTANCE}`,
    producer_id: "prd_agent-hook",
    build_id: route.build_id,
    platform: "linux",
    observed_at: new Date().toISOString(),
    ...(other?.delegated_child ? { delegated_child: other.delegated_child } : {}),
  } as HookIntakeRecordV3);
}

function intakeFiles(epochDir: string): string[] {
  const directory = join(epochDir, "intake");
  return existsSync(directory)
    ? readdirSync(directory, { recursive: true, encoding: "utf8" }).filter((name) =>
        name.endsWith(".json"),
      )
    : [];
}

describe("hook intake across an epoch rotation", () => {
  test("signals still queued at the rotation are recorded in the new epoch, not stranded", () => {
    const root = activeRoot();
    expect(record(root, "session-start").state).toBe("recorded");
    expect(record(root, "user-prompt-submit", { turn_id: "turn-1", prompt: "go" }).state).toBe(
      "recorded",
    );
    const tool = { turn_id: "turn-1", tool_use_id: "tool-1", tool_name: "Read" };
    queue(root, "pre-tool-use", { ...tool, tool_input: { file_path: "/tmp/secret-name.png" } });
    queue(root, "post-tool-use", { ...tool, tool_response: { type: "image", file: "RAWBYTES" } });

    const rotated = rotateOversizedEventLedgerV3(root, { thresholdBytes: 1 });
    expect(rotated.state).toBe("rotated");
    expect(intakeFiles(rotated.archived_epoch!)).toEqual([]);

    drainHookIntakeSpoolV3(root);

    expect(listHookIntakeGroupsV3(root).flatMap((g) => readdirSync(g.directory))).toEqual([]);
    const ledger = readLedgerV3(root);
    expect(ledger).toMatchObject({ complete: true, diagnostics: [] });
    const types = ledger.events.map(({ event }) => event.event_type);
    expect(types.filter((type) => type === "tool.requested")).toHaveLength(1);
    expect(types.filter((type) => type === "tool.completed")).toHaveLength(1);
    expect(readFileSync(join(root, ".harnery/ledgers/v3/active.ndjson"), "utf8")).not.toContain(
      "RAWBYTES",
    );
  });

  test("a drainer that outlives its epoch leaves the carried queue alone", () => {
    const root = activeRoot();
    expect(record(root, "session-start").state).toBe("recorded");
    const turn = { turn_id: "turn-1" };
    expect(record(root, "user-prompt-submit", { ...turn, prompt: "go" }).state).toBe("recorded");
    // These two sort after the signal below, so its drainer reaches them last.
    const tool = { ...turn, tool_use_id: "tool-late", tool_name: "Read" };
    const later = [queue(root, "pre-tool-use", tool), queue(root, "post-tool-use", tool)];
    later.forEach((path, index) => {
      renameSync(path, join(dirname(path), `999999999999999-${index}.json`));
    });

    const route = resolveLiveEventLedgerRouteV3(root);
    if (route.state !== "v3") throw new Error("expected V3 route");
    let archived: string | undefined;
    recordHookSignalV3({
      coordRoot: root,
      mode: route.mode,
      signal: "pre-tool-use",
      payload: {
        session_id: SESSION,
        turn_id: "turn-1",
        tool_use_id: "tool-early",
        tool_name: "Read",
        raw: {},
      },
      adapter: "claude-code",
      instance_id: `inst_${INSTANCE}`,
      producer_id: "prd_agent-hook",
      build_id: route.build_id,
      platform: "linux",
      writerOptions: {
        onStep: (step) => {
          if (step !== "ready_published" || archived) return;
          archived = rotateOversizedEventLedgerV3(root, { thresholdBytes: 1 }).archived_epoch;
        },
      },
    });
    expect(archived).toBeDefined();
    const waiting = () =>
      listHookIntakeGroupsV3(root).flatMap((group) => readdirSync(group.directory));
    expect(waiting().filter((name) => name.startsWith("999999999999999-"))).toHaveLength(2);

    drainHookIntakeSpoolV3(root);
    expect(waiting()).toEqual([]);
    const ledger = readLedgerV3(root);
    expect(ledger).toMatchObject({ complete: true, diagnostics: [] });
    const types = ledger.events.map(({ event }) => event.event_type);
    expect(types).toContain("tool.requested");
    expect(types).toContain("tool.completed");
  });

  test("a session end queued at the rotation ends the session in the new epoch", () => {
    const root = activeRoot();
    expect(record(root, "session-start").state).toBe("recorded");
    queue(root, "session-end", {});
    const rotated = rotateOversizedEventLedgerV3(root, { thresholdBytes: 1 });
    expect(rotated.state).toBe("rotated");
    drainHookIntakeSpoolV3(root);
    const ledger = readLedgerV3(root);
    expect(ledger).toMatchObject({ complete: true, diagnostics: [] });
    expect(ledger.events.map(({ event }) => event.event_type)).toContain("session.ended");
  });

  test("a signal queued after its session ended does not reopen the session", () => {
    const root = activeRoot();
    expect(record(root, "session-start").state).toBe("recorded");
    expect(record(root, "session-end").state).toBe("recorded");
    queue(root, "post-tool-use", { turn_id: "turn-1", tool_use_id: "late", tool_name: "Read" });
    const rotated = rotateOversizedEventLedgerV3(root, { thresholdBytes: 1 });
    expect(rotated.state).toBe("rotated");
    drainHookIntakeSpoolV3(root);
    const ledger = readLedgerV3(root);
    expect(ledger).toMatchObject({ complete: true, diagnostics: [] });
    expect(ledger.events.map(({ event }) => event.event_type)).not.toContain("session.started");
  });

  test("a restart queued after its session ended opens the session in the new epoch", () => {
    const root = activeRoot();
    expect(record(root, "session-start").state).toBe("recorded");
    expect(record(root, "session-end").state).toBe("recorded");
    queue(root, "post-tool-use", { turn_id: "turn-1", tool_use_id: "late", tool_name: "Read" });
    queue(root, "session-start", { source: "resume" });
    rotateOversizedEventLedgerV3(root, { thresholdBytes: 1 });
    drainHookIntakeSpoolV3(root);
    const types = readLedgerV3(root).events.map(({ event }) => event.event_type);
    expect(types.filter((type) => type === "session.started")).toHaveLength(1);
    expect(types).not.toContain("tool.completed");
  });

  test("a subagent start queued at the rotation is recorded without its old-epoch parent event", () => {
    const root = activeRoot();
    expect(record(root, "session-start").state).toBe("recorded");
    expect(record(root, "user-prompt-submit", { turn_id: "turn-1", prompt: "go" }).state).toBe(
      "recorded",
    );
    const cause = readLedgerV3(root).events.at(-1)!.event.event_id;
    const child = "native-busy-child";
    const delegation = {
      generation_id: generationIdV3(),
      parent_generation_id: generationIdV3(),
      delegation_id: delegationIdV3(),
      caused_by_event_id: cause,
    };
    const payload = { session_id: child, agent_id: child, parent_session_id: SESSION };
    queue(root, "session-start", payload, { child, delegated_child: delegation });
    queue(
      root,
      "pre-tool-use",
      { ...payload, tool_use_id: "child-tool", tool_name: "Read" },
      { child },
    );
    rotateOversizedEventLedgerV3(root, { thresholdBytes: 1 });
    drainHookIntakeSpoolV3(root);

    const spool = join(root, ".harnery/ledgers/v3/spool");
    expect(readdirSync(spool).filter((name) => name.endsWith(".ready"))).toEqual([]);
    const ledger = readLedgerV3(root);
    expect(ledger).toMatchObject({ complete: true, diagnostics: [] });
    const own = ledger.events
      .map(({ event }) => event)
      .filter((event) => event.scope.instance_id === `inst_${child}`);
    expect(own.map((event) => event.event_type)).toEqual(["session.started", "tool.requested"]);
    // Recorded from the queued start, not reconstructed from the first tool.
    expect(own[0]!.payload).not.toHaveProperty("resume.reason", "mid_flight_onboarding");
  });
});
