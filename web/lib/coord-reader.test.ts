import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clearOpenWork, recordOpenWork } from "../../src/core/agents/state/open-work-writer.ts";
import { initializeEventLedgerV3 } from "../../src/core/events/v3/bootstrap.ts";
import { sha256V3 } from "../../src/core/events/v3/canonical.ts";
import {
  recordLiveHookSignalV3,
  resolveLiveEventLedgerRouteV3,
} from "../../src/core/events/v3/live-routing.ts";
import type { CodecSourceEvidence } from "./codec/contracts";
import { projectScene } from "./codec/projector";
import {
  __resetCoordRootCache,
  __resetNameHistoryCache,
  classifyAgentLedgerStateV3,
  coordRootFound,
  fileServingRoot,
  historyNameForInstance,
  readAgents,
  readCachedAgentsForCodec,
  readEvents,
} from "./coord-reader.ts";
import { resolveDir } from "./file-tree.ts";

const roots: string[] = [];
const previousRoot = process.env.HARNERY_COORD_ROOT;

afterEach(() => {
  if (previousRoot === undefined) delete process.env.HARNERY_COORD_ROOT;
  else process.env.HARNERY_COORD_ROOT = previousRoot;
  __resetCoordRootCache();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("V3 web coordination reader", () => {
  test("distinguishes ending, recovery-required, and terminal generations", () => {
    expect(
      classifyAgentLedgerStateV3({
        terminal: false,
        pending_finalization: true,
        open_span_count: 2,
        turn_open: false,
      }),
    ).toBe("ending");
    expect(
      classifyAgentLedgerStateV3({
        terminal: false,
        pending_finalization: false,
        open_span_count: 2,
        turn_open: false,
      }),
    ).toBe("recovery-required");
    expect(
      classifyAgentLedgerStateV3({
        terminal: true,
        pending_finalization: false,
        open_span_count: 0,
        turn_open: false,
      }),
    ).toBe("terminal");
  });

  test("projects agents and events only from an initialized V3 ledger", () => {
    const root = freshRoot();
    process.env.HARNERY_COORD_ROOT = root;
    __resetCoordRootCache();

    expect(readEvents().rows).toEqual([]);
    initializeEventLedgerV3({
      coordRoot: root,
      harneryBuild: "fixture",
      hostBuild: "fixture",
      configDigest: sha256V3("config"),
      approvalRecordId: "test-web-reader",
      now: () => new Date("2026-08-18T12:00:00.000Z"),
    });
    const route = resolveLiveEventLedgerRouteV3(root);
    if (route.state !== "v3") throw new Error("expected active V3 route");
    expect(
      recordLiveHookSignalV3({
        coordRoot: root,
        route,
        eventName: "session-start",
        payload: { session_id: "native-web-test", raw: {} },
        adapter: "codex",
        instanceId: "web-test-agent",
      }).state,
    ).toBe("recorded");

    const events = readEvents({ type: "session.started" });
    expect(events.rows).toHaveLength(1);
    expect(events.rows[0]?.schema_version).toBe(3);
    expect(events.meta.path).toContain("ledgers/v3/active.ndjson");
    const agents = readAgents();
    expect(agents.active).toHaveLength(1);
    expect(agents.active[0]?.platform).toBe("codex");
  });

  test("Codec keeps a quiet session active while its background work runs", () => {
    const root = freshRoot();
    process.env.HARNERY_COORD_ROOT = root;
    __resetCoordRootCache();
    mkdirSync(join(root, ".harnery", "active"), { recursive: true });
    writeFileSync(
      join(root, ".harnery", "active", "quiet.json"),
      JSON.stringify({
        schema_version: 2,
        instance_id: "quiet",
        v3_instance_id: "inst_quiet",
        v3_generation_id: "gen_quiet",
        name: "Wren",
        last_heartbeat: new Date(Date.now() - 3_600_000).toISOString(),
        files_touched: [],
      }),
    );
    expect(readCachedAgentsForCodec().active).toEqual([]);
    recordOpenWork(root, "quiet", "background", process.pid);
    expect(readCachedAgentsForCodec().active.map((agent) => agent.name)).toEqual(["Wren"]);
    expect(readCachedAgentsForCodec().stale).toEqual([]);
  });

  test("Codec keeps a session whose process closed while its helper works", () => {
    const root = freshRoot();
    process.env.HARNERY_COORD_ROOT = root;
    __resetCoordRootCache();
    mkdirSync(join(root, ".harnery", "active"), { recursive: true });
    mkdirSync(join(root, ".harnery", "session-titles"), { recursive: true });
    writeFileSync(
      join(root, ".harnery", ".name-history"),
      `${JSON.stringify({ instance_id: "lead", name: "Petra", kind: "session" })}\n`,
    );
    writeFileSync(
      join(root, ".harnery", "session-titles", "lead.json"),
      JSON.stringify({
        instance_id: "lead",
        session_id: "lead",
        name: "Petra",
        suggested_session_name: "Agent Petra - Orders page - phase 2",
      }),
    );
    writeFileSync(
      join(root, ".harnery", "active", "helper.json"),
      JSON.stringify({
        schema_version: 2,
        instance_id: "helper",
        v3_instance_id: "inst_helper",
        v3_generation_id: "gen_helper",
        name: "Cassidy",
        last_heartbeat: new Date().toISOString(),
        files_touched: [],
      }),
    );
    expect(readCachedAgentsForCodec().active.map((row) => row.name)).toEqual(["Cassidy"]);
    recordOpenWork(root, "helper", "turn", process.pid, new Date(), () => "lead");

    const snapshot = readCachedAgentsForCodec();
    const lead = snapshot.active.find((row) => row.instance_id === "lead");
    expect(lead).toMatchObject({
      name: "Petra",
      task: "Orders page - phase 2",
      activity: "idle",
      waiting_on_helper: true,
    });
    // Its own session.ended event must not remove the card, and the helper
    // joins it although no event links the two.
    const scene = projectScene({
      snapshot,
      events: [
        {
          schema_version: 2,
          event_id: "evt_end",
          event_type: "session.ended",
          ts: new Date().toISOString(),
          instance_id: "inst_lead",
        },
      ],
    });
    const card = scene.panels.find((panel) => panel.instance_id === "lead");
    expect(card?.presence.value).toBe("online");
    expect(
      scene.panels.find((panel) => panel.instance_id === "helper")?.parent_instance_id?.value,
    ).toBe("lead");
  });

  test("Codec keeps a closed session's card when its cache file remains", () => {
    const root = freshRoot();
    process.env.HARNERY_COORD_ROOT = root;
    __resetCoordRootCache();
    mkdirSync(join(root, ".harnery", "active"), { recursive: true });
    const now = Date.now();
    const at = (minutesAgo: number) => new Date(now - minutesAgo * 60_000).toISOString();
    const cache = (id: string, name: string, minutesAgo: number) =>
      writeFileSync(
        join(root, ".harnery", "active", `${id}.json`),
        JSON.stringify({
          schema_version: 2,
          instance_id: id,
          v3_instance_id: `inst_${id}`,
          v3_generation_id: `gen_${id}`,
          name,
          last_heartbeat: at(minutesAgo),
          // The end of a turn does not rewrite the cache.
          activity: "working",
          activity_updated_at: at(minutesAgo),
          files_touched: [],
        }),
      );
    cache("lead", "Ximena", 4);
    cache("helper", "Harriet", 0);
    recordOpenWork(root, "helper", "turn", process.pid, new Date(now), () => "lead");

    const event = (
      id: string,
      type: CodecSourceEvidence["event_type"],
      minutesAgo: number,
    ): CodecSourceEvidence => ({
      schema_version: 2,
      event_id: id,
      event_type: type,
      ts: at(minutesAgo),
      instance_id: "inst_lead",
      generation_id: "gen_lead",
    });
    const closed = [
      event("evt_start", "session.started", 6),
      event("evt_turn", "turn.started", 5),
      event("evt_stop", "turn.completed", 3),
      event("evt_end", "session.ended", 1),
    ];
    const panels = (events = closed) =>
      new Map(
        projectScene({ snapshot: readCachedAgentsForCodec(), events }).panels.map((panel) => [
          panel.instance_id,
          panel,
        ]),
      );

    // The card stays idle, also after the log tail has moved past its events.
    for (const events of [closed, []]) {
      const scene = panels(events);
      expect(scene.get("lead")?.presence.value).toBe("online");
      expect(scene.get("lead")?.activity.value).toBe("idle");
      expect(scene.get("helper")?.parent_instance_id?.value).toBe("lead");
    }

    // A lead that comes back shows its own new turn.
    cache("lead", "Ximena", 0);
    recordOpenWork(root, "lead", "turn", process.pid);
    const back = panels([...closed, event("evt_back", "turn.started", 0)]);
    expect(back.get("lead")?.activity.value).toBe("working");
    expect(back.get("helper")?.parent_instance_id?.value).toBe("lead");
    clearOpenWork(root, "lead");
    cache("lead", "Ximena", 4);

    // Without a working helper the ended session leaves the wall.
    clearOpenWork(root, "helper");
    expect([...panels().keys()]).toEqual(["helper"]);
  });

  test("Codec caches recover a history name instead of a blank or UUID heading", () => {
    const root = freshRoot();
    process.env.HARNERY_COORD_ROOT = root;
    __resetCoordRootCache();
    const native = "f60993f5-5a32-4d5a-bd8f-825bca29167e";
    mkdirSync(join(root, ".harnery", "active"), { recursive: true });
    writeFileSync(
      join(root, ".harnery", ".name-history"),
      `${JSON.stringify({
        instance_id: native,
        name: "Kestrel",
        kind: "session",
        source: "pool",
        ts: "2026-09-01T06:48:00Z",
      })}\n`,
    );
    writeFileSync(
      join(root, ".harnery", "active", `${native}.json`),
      JSON.stringify({
        schema_version: 2,
        instance_id: native,
        v3_instance_id: `inst_${native}`,
        v3_generation_id: "gen_fixture",
        name: "",
        last_heartbeat: new Date().toISOString(),
        files_touched: [],
        activity: "working",
        task_state: "active",
        task: "Wrap session",
      }),
    );

    const snapshot = readCachedAgentsForCodec();
    expect(snapshot.active).toHaveLength(1);
    expect(snapshot.active[0]?.name).toBe("Kestrel");
    expect(snapshot.active[0]?.generation_id).toBe("gen_fixture");
    expect(snapshot.active[0]?.task).toBe("Wrap session");
  });
});

describe("name-history index", () => {
  test("the newest row wins across id forms and a rewrite refreshes the index", () => {
    const root = freshRoot();
    process.env.HARNERY_COORD_ROOT = root;
    __resetCoordRootCache();
    __resetNameHistoryCache();
    const native = "f60993f5-5a32-4d5a-bd8f-825bca29167e";
    const historyPath = join(root, ".harnery", ".name-history");
    const row = (instance_id: string, name: string) =>
      `${JSON.stringify({ instance_id, name, kind: "session", source: "pool", ts: "t" })}\n`;
    writeFileSync(historyPath, row(native, "agent-Kestrel") + row(`inst_${native}`, "Wren"));
    expect(historyNameForInstance(native)).toBe("Wren");
    expect(historyNameForInstance(`inst_${native}`)).toBe("Wren");
    expect(historyNameForInstance("00000000-0000-4000-8000-000000000000")).toBeUndefined();

    // Same size, later mtime: the index must notice the rewrite.
    const later = new Date(Date.now() + 5_000);
    writeFileSync(historyPath, row(`inst_${native}`, "Wren") + row(native, "agent-Kestrel"));
    utimesSync(historyPath, later, later);
    expect(historyNameForInstance(native)).toBe("Kestrel");
  });
});

function freshRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "harnery-web-v3-"));
  roots.push(root);
  mkdirSync(join(root, ".harnery"), { recursive: true });
  return root;
}

describe("coord root discovery", () => {
  test("file serving refuses when no .harnery directory exists", () => {
    const outside = mkdtempSync(join(tmpdir(), "coord-root-none-"));
    roots.push(outside);
    const cwd = process.cwd();
    delete process.env.HARNERY_COORD_ROOT;
    process.chdir(outside);
    try {
      __resetCoordRootCache();
      expect(coordRootFound()).toBe(false);
      expect(() => fileServingRoot()).toThrow(/no \.harnery directory/);
      const dir = resolveDir("");
      expect(dir.ok).toBe(false);
      if (!dir.ok) expect(dir.code).toBe("config_error");
    } finally {
      process.chdir(cwd);
    }
  });

  test("an env root with .harnery is found", () => {
    const root = mkdtempSync(join(tmpdir(), "coord-root-env-"));
    roots.push(root);
    mkdirSync(join(root, ".harnery"));
    process.env.HARNERY_COORD_ROOT = root;
    __resetCoordRootCache();
    expect(coordRootFound()).toBe(true);
    expect(fileServingRoot()).toBe(root);
  });
});
