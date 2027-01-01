import { afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { initializeV3Fixture, seedV3Session } from "../../../../tests/helpers/event-v3-runtime.ts";
import {
  admitWaitingSubjectRowsV3,
  queueWaitingSubjectRowsV3,
} from "../../../../tests/helpers/event-v3-waiting.ts";
import { removeDir } from "../../../../tests/helpers/remove-dir.ts";
import { initializeEventLedgerV3 } from "../../events/v3/bootstrap.ts";
import { sha256V3 } from "../../events/v3/canonical.ts";
import {
  recordLiveHookSignalV3,
  resolveLiveEventLedgerRouteV3,
} from "../../events/v3/live-routing.ts";
import { readLedgerV3 } from "../../events/v3/reader.ts";
import { eventV3Paths } from "../../events/v3/writer.ts";
import { readLiveCoordinationRows } from "./live-coordination-view.ts";
import { readOpenWork } from "./open-work.ts";
import { recordOpenWork } from "./open-work-writer.ts";
import { staleSweep } from "./stale-sweep.ts";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) removeDir(root);
});

describe("staleSweep V3 audit fallback", () => {
  test("removes dead-session resource hashes separately from peer hash counts", () => {
    const root = fixtureRoot();
    seedV3Session(root, "live", { adapter: "codex" });
    writeStaleHeartbeat(root, "dead", "dead-session", "codex");
    const cache = join(root, ".harnery");
    for (const owner of ["live", "dead", "missing"]) {
      writeFileSync(join(cache, `.last-resource-hash.${owner}`), "fresh:normal::true");
    }
    writeFileSync(join(cache, ".last-peer-hash.dead"), "peer-hash");
    writeFileSync(join(cache, ".last-resource-hash.live.123.tmp"), "write in progress");

    expect(staleSweep(root)).toMatchObject({ peerHashesRemoved: 1, resourceHashesRemoved: 2 });
    expect(existsSync(join(cache, ".last-resource-hash.live"))).toBeTrue();
    expect(existsSync(join(cache, ".last-resource-hash.live.123.tmp"))).toBeTrue();
    expect(existsSync(join(cache, ".last-resource-hash.dead"))).toBeFalse();
    expect(existsSync(join(cache, ".last-resource-hash.missing"))).toBeFalse();
    expect(staleSweep(root)).toMatchObject({ peerHashesRemoved: 0, resourceHashesRemoved: 0 });
  });

  test("prunes stale .last-intent and aged turn-ritual/task-nudge/council stamps while preserving fresh idle stamps", () => {
    const root = fixtureRoot();
    seedV3Session(root, "live", { adapter: "codex" });
    const cache = join(root, ".harnery");
    const nowSec = Math.floor(Date.now() / 1000);
    const oldIntentSec = nowSec - 3600;
    const oldLongSec = nowSec - 8 * 86_400;

    const liveIntent = join(cache, ".last-intent.live");
    const deadOldIntent = join(cache, ".last-intent.dead-old");
    const deadFreshIntent = join(cache, ".last-intent.dead-fresh");
    const deadOldRitual = join(cache, ".last-turn-ritual.dead-old");
    const deadFreshRitual = join(cache, ".last-turn-ritual.dead-fresh");
    const deadOldNudge = join(cache, ".last-task-nudge-hash.dead-old");
    const deadOldCouncil = join(cache, ".last-council-hash.dead-old");

    for (const p of [
      liveIntent,
      deadOldIntent,
      deadFreshIntent,
      deadOldRitual,
      deadFreshRitual,
      deadOldNudge,
      deadOldCouncil,
    ]) {
      writeFileSync(p, "stamp");
    }
    utimesSync(liveIntent, oldIntentSec, oldIntentSec);
    utimesSync(deadOldIntent, oldIntentSec, oldIntentSec);
    utimesSync(deadOldRitual, oldLongSec, oldLongSec);
    utimesSync(deadOldNudge, oldLongSec, oldLongSec);
    utimesSync(deadOldCouncil, oldLongSec, oldLongSec);

    const res = staleSweep(root);
    expect(res.sessionStampsRemoved).toBe(4);
    expect(existsSync(liveIntent)).toBeTrue();
    expect(existsSync(deadFreshIntent)).toBeTrue();
    expect(existsSync(deadFreshRitual)).toBeTrue();
    expect(existsSync(deadOldIntent)).toBeFalse();
    expect(existsSync(deadOldRitual)).toBeFalse();
    expect(existsSync(deadOldNudge)).toBeFalse();
    expect(existsSync(deadOldCouncil)).toBeFalse();
  });

  test("keeps a resource hash when a fresh malformed heartbeat prevents a dead-owner determination", () => {
    const root = fixtureRoot();
    const heartbeat = join(root, ".harnery", "active", "uncertain.json");
    mkdirSync(dirname(heartbeat), { recursive: true });
    writeFileSync(heartbeat, "{");
    const hash = join(root, ".harnery", ".last-resource-hash.uncertain");
    writeFileSync(hash, "fresh:normal::true");
    expect(staleSweep(root).resourceHashesRemoved).toBe(0);
    expect(existsSync(hash)).toBeTrue();
  });

  test("removes a terminal generation cache without appending after its terminal", () => {
    const root = fixtureRoot();
    seedV3Session(root, "terminal", { adapter: "codex", sessionId: "terminal-session" });
    const route = resolveLiveEventLedgerRouteV3(root);
    if (route.state !== "v3") throw new Error(`fixture_v3_route:${route.reason}`);
    expect(
      recordLiveHookSignalV3({
        coordRoot: root,
        route,
        eventName: "session-end",
        adapter: "codex",
        instanceId: "terminal",
        payload: { session_id: "terminal-session", raw: {} },
      }).state,
    ).toBe("recorded");
    const before = readLedgerV3(root).events.map(({ event }) => event.event_type);
    const heartbeat = writeStaleHeartbeat(root, "terminal", "terminal-session", "codex");

    expect(staleSweep(root).heartbeatsRemoved).toEqual(["terminal.json"]);
    expect(existsSync(heartbeat)).toBeFalse();
    expect(readLedgerV3(root).events.map(({ event }) => event.event_type)).toEqual(before);
    expect(readSweepDiagnostics(root)).toContainEqual(
      expect.objectContaining({
        category: "heartbeat_sweep_unrecorded",
        instance_id: "terminal",
        reason: expect.stringContaining("hook_generation_not_joinable"),
      }),
    );
  });

  test("removes a stale cache with missing producer state and preserves the failed audit", () => {
    const root = fixtureRoot();
    const heartbeat = writeStaleHeartbeat(root, "missing", "missing-session", "cursor");

    expect(staleSweep(root).heartbeatsRemoved).toEqual(["missing.json"]);
    expect(existsSync(heartbeat)).toBeFalse();
    expect(
      readLedgerV3(root).events.some(
        ({ event }) => event.event_type === "lifecycle.sweep_observed",
      ),
    ).toBeFalse();
    expect(readSweepDiagnostics(root)).toContainEqual(
      expect.objectContaining({
        category: "heartbeat_sweep_unrecorded",
        instance_id: "missing",
        reason: expect.stringContaining("hook_generation_not_joinable"),
      }),
    );
  });

  test("reaps an archived-epoch cache without changing either epoch or the current roster", () => {
    const root = fixtureRoot();
    seedV3Session(root, "archived", { adapter: "cursor", sessionId: "archived-session" });
    const heartbeat = join(root, ".harnery", "active", "archived.json");
    const cache = JSON.parse(readFileSync(heartbeat, "utf8"));
    expect(cache.v3_generation_id).toMatch(/^gen_/);
    writeFileSync(
      heartbeat,
      JSON.stringify({
        ...cache,
        last_heartbeat: "2020-01-01T00:00:00.000Z",
      }),
    );
    const archivedBytesBefore = readFileSync(eventV3Paths(root).active);
    expect(
      readLedgerV3(root).events.some(({ event }) => event.event_type === "session.ended"),
    ).toBeFalse();

    const rotated = initializeEventLedgerV3({
      coordRoot: root,
      harneryBuild: "fixture",
      hostBuild: "fixture",
      configDigest: sha256V3("fixture-config"),
      approvalRecordId: "test-archived-cache-sweep",
      replacement: { kind: "approved", command: "initialize_force_new_epoch" },
    });
    if (!rotated.archived_epoch) throw new Error("fixture epoch was not archived");
    const archivedActive = join(rotated.archived_epoch, "active.ndjson");
    expect(readFileSync(archivedActive)).toEqual(archivedBytesBefore);
    expect(existsSync(heartbeat)).toBeTrue();
    seedV3Session(root, "current", { adapter: "codex", sessionId: "current-session" });
    const currentBytesBefore = readFileSync(eventV3Paths(root).active);
    const currentRowsBefore = readLiveCoordinationRows(root);
    expect(currentRowsBefore.map((row) => row.instance_id)).toEqual(["current"]);

    expect(staleSweep(root).heartbeatsRemoved).toEqual(["archived.json"]);
    expect(existsSync(heartbeat)).toBeFalse();
    expect(existsSync(join(root, ".harnery", "active", "current.json"))).toBeTrue();
    expect(readSweepDiagnostics(root)).toContainEqual(
      expect.objectContaining({
        category: "heartbeat_sweep_unrecorded",
        instance_id: "archived",
        reason: expect.stringContaining("hook_generation_not_joinable"),
      }),
    );
    expect(staleSweep(root).heartbeatsRemoved).toEqual([]);
    expect(readFileSync(archivedActive)).toEqual(archivedBytesBefore);
    expect(readFileSync(eventV3Paths(root).active)).toEqual(currentBytesBefore);
    expect(readLiveCoordinationRows(root)).toEqual(currentRowsBefore);
    expect(readLedgerV3(root)).toMatchObject({ complete: true, diagnostics: [] });
  });

  test("keeps a working session whose cache timestamp fell behind its ledger activity", () => {
    const root = fixtureRoot();
    seedV3Session(root, "live", { adapter: "claude-code", sessionId: "live-session" });
    const heartbeat = writeStaleHeartbeat(root, "live", "live-session", "claude-code");

    expect(staleSweep(root).heartbeatsRemoved).toEqual([]);
    expect(existsSync(heartbeat)).toBeTrue();
    expect(sweepObservations(root)).toEqual([]);
  });

  test("keeps a quiet session with open work, and sweeps it once its process is gone", () => {
    const root = fixtureRoot();
    seedV3Session(root, "live", { adapter: "claude-code", sessionId: "live-session" });
    const heartbeat = writeStaleHeartbeat(root, "live", "live-session", "claude-code");
    recordOpenWork(root, "live", "background", process.pid);

    expect(staleSweep(root, anHourFromNow()).heartbeatsRemoved).toEqual([]);
    expect(existsSync(heartbeat)).toBeTrue();
    expect(readOpenWork(root, "live")?.kind).toBe("background");

    recordOpenWork(root, "live", "background", 2 ** 30);
    expect(staleSweep(root, anHourFromNow()).heartbeatsRemoved).toEqual(["live.json"]);
    expect(readOpenWork(root, "live")).toBeNull();
  });

  test("records a provisional lifecycle observation for a joinable stale generation", () => {
    const root = fixtureRoot();
    seedV3Session(root, "live", { adapter: "claude-code", sessionId: "live-session" });
    const heartbeat = writeStaleHeartbeat(root, "live", "live-session", "claude-code");

    expect(staleSweep(root, anHourFromNow()).heartbeatsRemoved).toEqual(["live.json"]);
    expect(existsSync(heartbeat)).toBeFalse();
    const swept = readLedgerV3(root)
      .events.map(({ event }) => event)
      .filter((event) => event.event_type === "lifecycle.sweep_observed");
    expect(swept).toHaveLength(1);
    expect(swept[0]?.payload).toMatchObject({
      observation: "stale_heartbeat",
      provisional: true,
      subject_instance_id: "inst_live",
    });
    expect(readSweepDiagnostics(root)).toEqual([]);
  });

  test("skips a generation with waiting rows, keeps its heartbeat, and records on the next pass", () => {
    const root = fixtureRoot();
    seedV3Session(root, "held", { adapter: "claude-code", sessionId: "held-session" });
    const heartbeat = writeStaleHeartbeat(root, "held", "held-session", "claude-code");
    const rows = queueWaitingSubjectRowsV3(root, "claude-code", "held-session");

    expect(staleSweep(root, anHourFromNow()).heartbeatsRemoved).toEqual([]);
    expect(existsSync(heartbeat)).toBeTrue();
    expect(sweepObservations(root)).toEqual([]);
    expect(readSweepDiagnostics(root)).toEqual([]);
    expect(readLedgerV3(root)).toMatchObject({ complete: true, diagnostics: [] });

    admitWaitingSubjectRowsV3(root, rows);
    expect(staleSweep(root, anHourFromNow()).heartbeatsRemoved).toEqual(["held.json"]);
    expect(existsSync(heartbeat)).toBeFalse();
    expect(sweepObservations(root)).toHaveLength(1);
    expect(readLedgerV3(root)).toMatchObject({ complete: true, diagnostics: [] });
  });

  test("keeps the heartbeat on the failure path while the generation has waiting rows", () => {
    const root = fixtureRoot();
    seedV3Session(root, "held-ended", { adapter: "codex", sessionId: "held-ended-session" });
    const heartbeat = writeStaleHeartbeat(root, "held-ended", "held-ended-session", "codex");
    const rows = queueWaitingSubjectRowsV3(root, "codex", "held-ended-session");
    // Ending the generation makes the observation throw (not joinable), which
    // would otherwise route the sweep to its diagnostic and delete the file.
    endSession(root, "held-ended", "held-ended-session");

    expect(staleSweep(root).heartbeatsRemoved).toEqual([]);
    expect(existsSync(heartbeat)).toBeTrue();
    expect(readSweepDiagnostics(root)).toEqual([]);

    admitWaitingSubjectRowsV3(root, rows);
    expect(staleSweep(root).heartbeatsRemoved).toEqual(["held-ended.json"]);
    expect(readSweepDiagnostics(root)).toHaveLength(1);
  });

  test("keeps a fresh malformed cache row without attempting an audit", () => {
    const root = fixtureRoot();
    const heartbeat = join(root, ".harnery", "active", "fresh-malformed.json");
    mkdirSync(dirname(heartbeat), { recursive: true });
    writeFileSync(heartbeat, "{", "utf8");

    expect(staleSweep(root).heartbeatsRemoved).toEqual([]);
    expect(existsSync(heartbeat)).toBeTrue();
    expect(readSweepDiagnostics(root)).toEqual([]);
  });

  test("keeps a stale cache when neither audit record can be persisted", () => {
    const root = fixtureRoot();
    const heartbeat = writeStaleHeartbeat(root, "blocked", "blocked-session", "codex");
    const diagnostics = eventV3Paths(root).diagnostics;
    rmSync(diagnostics, { recursive: true, force: true });
    writeFileSync(diagnostics, "not a directory", "utf8");

    expect(staleSweep(root).heartbeatsRemoved).toEqual([]);
    expect(existsSync(heartbeat)).toBeTrue();
  });

  test("observes silent open V3 generations without a heartbeat file and prunes empty old .set-task-leases dirs", async () => {
    const root = fixtureRoot();
    const { recordHookSignalV3 } = await import("../../events/v3/producers/recorder.ts");
    const route = resolveLiveEventLedgerRouteV3(root);
    if (route.state !== "v3") throw new Error("expected V3 route");
    expect(
      recordHookSignalV3({
        coordRoot: root,
        mode: route.mode,
        signal: "session-start",
        payload: { session_id: "silent-old-session", raw: {} },
        adapter: "antigravity",
        instance_id: "inst_silent-old",
        producer_id: "prd_stale-sweep-test",
        build_id: route.build_id,
        platform: "linux",
        observed_at: "2020-01-01T00:00:00.000Z",
      }).state,
    ).toBe("recorded");
    const leasesDir = join(root, ".harnery", "active", ".set-task-leases");
    const oldEmpty = join(leasesDir, "old-owner.lease");
    const oldHeld = join(leasesDir, "held-owner.lease");
    mkdirSync(oldEmpty, { recursive: true });
    mkdirSync(oldHeld, { recursive: true });
    writeFileSync(join(oldHeld, "owner.json"), "{}\n");
    const longAgo = new Date("2020-01-01T00:00:00.000Z");
    utimesSync(oldEmpty, longAgo, longAgo);
    utimesSync(oldHeld, longAgo, longAgo);

    const swept = staleSweep(root);
    expect(swept.silentGenerationsSwept).toBe(1);
    expect(swept.leaseDirsRemoved).toBe(1);
    expect(existsSync(oldEmpty)).toBeFalse();
    expect(existsSync(oldHeld)).toBeTrue();
    expect(
      sweepObservations(root).some(
        (event) =>
          event.payload.observation === "stale_heartbeat" &&
          event.payload.subject_instance_id === "inst_silent-old",
      ),
    ).toBeTrue();
  });
});

function anHourFromNow(): number {
  return Date.now() + 3_600_000;
}

function sweepObservations(root: string) {
  return readLedgerV3(root)
    .events.map(({ event }) => event)
    .filter((event) => event.event_type === "lifecycle.sweep_observed");
}

function endSession(root: string, instanceId: string, sessionId: string): void {
  const route = resolveLiveEventLedgerRouteV3(root);
  if (route.state !== "v3") throw new Error(`fixture_v3_route:${route.reason}`);
  const ended = recordLiveHookSignalV3({
    coordRoot: root,
    route,
    eventName: "session-end",
    adapter: "codex",
    instanceId,
    payload: { session_id: sessionId, raw: {} },
  });
  if (ended.state !== "recorded") throw new Error(`fixture_v3_end:${ended.state}`);
}

function fixtureRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "harnery-stale-sweep-v3-"));
  roots.push(root);
  initializeV3Fixture(root);
  return root;
}

function writeStaleHeartbeat(
  root: string,
  instanceId: string,
  sessionId: string,
  platform: "claude-code" | "cursor" | "codex",
): string {
  const path = join(root, ".harnery", "active", `${instanceId}.json`);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(
    path,
    `${JSON.stringify({
      schema_version: 2,
      instance_id: instanceId,
      session_id: sessionId,
      platform,
      started_at: "2020-01-01T00:00:00.000Z",
      last_heartbeat: "2020-01-01T00:00:00.000Z",
      files_touched: [],
    })}\n`,
    "utf8",
  );
  return path;
}

function readSweepDiagnostics(root: string): Array<Record<string, unknown>> {
  const diagnostics = eventV3Paths(root).diagnostics;
  if (!existsSync(diagnostics)) return [];
  return readdirSync(diagnostics)
    .filter((name) => name.startsWith("heartbeat_sweep_unrecorded-") && name.endsWith(".json"))
    .map((name) => JSON.parse(readFileSync(join(diagnostics, name), "utf8")));
}
