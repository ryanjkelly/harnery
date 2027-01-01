import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  recordLiveLifecycleChangeV3,
  recordLiveTaskChangeV3,
} from "../../src/core/agents/live-authority-v3.ts";
import { readHeartbeat } from "../../src/core/agents/state/heartbeat-writer.ts";
import { ensureLiveCoordinationHeartbeat } from "../../src/core/agents/state/live-coordination-writer.ts";
import { priorBreakingDigestV3 } from "../../src/core/events/v3/__fixtures__/ledger-replay.ts";
import { initializeEventLedgerV3 } from "../../src/core/events/v3/bootstrap.ts";
import { sha256V3 } from "../../src/core/events/v3/canonical.ts";
import { EVENT_V3_GENESIS_MANIFEST } from "../../src/core/events/v3/control.ts";
import {
  recordLiveHookSignalV3,
  resolveLiveEventLedgerRouteV3,
} from "../../src/core/events/v3/live-routing.ts";
import {
  readHookProducerStateV3,
  recordApprovedSessionEndV3,
} from "../../src/core/events/v3/producers/recorder.ts";
import { readLedgerV3 } from "../../src/core/events/v3/reader.ts";
import { peerInbox } from "../../src/core/inbox/peer-messages.ts";
import { removeDir } from "../helpers/remove-dir.ts";
import { runProcess } from "../helpers/run-process.ts";

// Every test starts real CLI processes. The limit must outlast the deadline
// `runProcess` gives each one, so a hang is reported by command.
setDefaultTimeout(15_000);

const HARNERY_DIR = path.resolve(import.meta.dir, "../..");
// The `.mjs` launcher through the running runtime, not the bash wrapper, which
// Windows cannot spawn directly.
const HARN = path.join(HARNERY_DIR, "bin", "harn.mjs");
const OWNER = "surface-owner";
const sandboxes: string[] = [];

function makeSandbox(): string {
  const root = mkdtempSync(path.join(os.tmpdir(), "harn-surfaces-"));
  sandboxes.push(root);
  mkdirSync(path.join(root, ".harnery", "active"), { recursive: true });
  const now = "2026-08-13T15:00:00Z";
  writeFileSync(
    path.join(root, ".harnery", ".name-history"),
    `${JSON.stringify({ instance_id: OWNER, name: "Hollis", kind: "session", ts: now })}\n`,
  );
  initializeEventLedgerV3({
    coordRoot: root,
    harneryBuild: "fixture",
    hostBuild: "fixture",
    configDigest: sha256V3("config"),
    approvalRecordId: "test-agents-surfaces",
  });
  const route = resolveLiveEventLedgerRouteV3(root);
  if (route.state !== "v3") throw new Error("expected active V3 route");
  const record = (eventName: string, payload: Record<string, unknown>) =>
    recordLiveHookSignalV3({
      coordRoot: root,
      route,
      eventName,
      payload: { session_id: OWNER, raw: {}, ...payload },
      adapter: "codex",
      instanceId: OWNER,
    });
  record("session-start", { model: "gpt-5.6" });
  record("user-prompt-submit", { turn_id: "turn-surface", prompt: "review auth" });
  record("permission-request", { turn_id: "turn-surface", permission_type: "command" });
  ensureLiveCoordinationHeartbeat(root, OWNER, OWNER, "codex", "gpt-5.6");
  recordLiveTaskChangeV3({
    coordRoot: root,
    owner: OWNER,
    nativeSessionId: OWNER,
    adapter: "codex",
    task: "Review auth",
  });
  recordLiveLifecycleChangeV3({
    coordRoot: root,
    owner: OWNER,
    nativeSessionId: OWNER,
    adapter: "codex",
    state: "blocked",
    reason: "waiting for approval",
  });
  return root;
}

function harn(root: string, args: string[], extraEnv: Record<string, string> = {}) {
  return runProcess(`harn ${args.join(" ")}`, [process.execPath, HARN, ...args], {
    cwd: root,
    env: {
      ...process.env,
      HARNERY_COORD_ROOT_OVERRIDE: root,
      HARNERY_AGENT_COORD_OWNER: OWNER,
      HARNERY_AGENT_COORD_BRIDGE: "",
      HARNERY_AGENT_COORD_SESSION_ID: "",
      CODEX_THREAD_ID: "",
      ...extraEnv,
    },
  });
}

function failingCoordBinDir(root: string): string {
  const binDir = path.join(root, "failing-bin");
  mkdirSync(binDir, { recursive: true });
  const binary = path.join(binDir, "agent-coord");
  writeFileSync(binary, "#!/bin/sh\nprintf 'forced emit failure\\n' >&2\nexit 73\n", "utf8");
  chmodSync(binary, 0o755);
  // Windows runs the sibling `.mjs` launcher through the runtime instead.
  writeFileSync(
    `${binary}.mjs`,
    "process.stderr.write('forced emit failure\\n');\nprocess.exit(73);\n",
    "utf8",
  );
  return binDir;
}

function json(result: ReturnType<typeof harn>): Record<string, unknown> {
  if (result.status !== 0) throw new Error(result.stderr || result.stdout);
  return JSON.parse(result.stdout) as Record<string, unknown>;
}

afterEach(() => {
  while (sandboxes.length > 0) {
    const root = sandboxes.pop();
    if (root) removeDir(root);
  }
});

describe("harn agents state surfaces", () => {
  test("list and whoami JSON expose both axes with compatibility timestamps", () => {
    const root = makeSandbox();
    const listed = json(harn(root, ["agents", "list", "--json"]));
    expect((listed.rows as Array<Record<string, unknown>>)[0]).toMatchObject({
      activity: "needs_input",
      activity_source: "event-v3-coordination-view",
      task_state: "blocked",
      task_state_scope: "current",
    });

    expect(json(harn(root, ["agents", "whoami", "--json"]))).toMatchObject({
      activity: "needs_input",
      activity_updated_at: expect.any(String),
      task_state: "blocked",
      task_state_scope: "current",
      task_state_updated_at: expect.any(String),
    });
  });

  test(
    "status and show render explicit activity and lifecycle labels",
    () => {
      const root = makeSandbox();
      expect(json(harn(root, ["agents", "status", "--json", "--session-id", OWNER]))).toMatchObject(
        {
          activity: "needs_input",
          task_state: "blocked",
        },
      );
      expect(harn(root, ["agents", "status", "--session-id", OWNER]).stdout).toContain("lifecycle");

      expect(json(harn(root, ["agents", "show", "Hollis", "--json"]))).toMatchObject({
        activity: "needs_input",
        task_state: "blocked",
        task_state_scope: "current",
      });
      const shown = harn(root, ["agents", "show", "Hollis"]);
      expect(shown.stdout).toContain("activity:       needs_input");
      expect(shown.stdout).toContain("lifecycle:      blocked");
    },
    { timeout: 15_000 },
  );

  // Real ledger setup and fresh CLI processes exceed five seconds under CPU contention.
  test(
    "end-turn status fails without printing its box when the observation cannot be recorded",
    () => {
      const root = makeSandbox();
      const result = harn(root, ["agents", "status", "--end-turn", "--session-id", OWNER], {
        HARNERY_BIN_DIR: failingCoordBinDir(root),
      });

      expect(result.status).toBe(1);
      expect(`${result.stdout}\n${result.stderr}`).toContain("status_event_failed");
      expect(`${result.stdout}\n${result.stderr}`).toContain("no status box was issued");
      expect(result.stdout).toBe("");
    },
    { timeout: 15_000 },
  );

  test(
    "trace folds durable activity and lifecycle and renders their events",
    () => {
      const root = makeSandbox();
      const traced = json(harn(root, ["agents", "trace", "Hollis", "--json"]));
      expect(traced).toMatchObject({
        activity: "needs_input",
        activity_source: "event-v3-coordination-view",
        task_state: "blocked",
        task_state_scope: "current",
      });
      const entries = traced.entries as Array<Record<string, unknown>>;
      expect(entries.some((entry) => entry.event_type === "wait.started")).toBe(true);
      expect(entries.some((entry) => entry.event_type === "coord.lifecycle_changed")).toBe(true);
      const human = harn(root, ["agents", "trace", "Hollis"]);
      expect(human.stdout).toContain("activity=needs_input · session=live · lifecycle=blocked");
    },
    { timeout: 15_000 },
  );

  test(
    "trace labels an ended session separately from its durable work lifecycle",
    () => {
      const root = makeSandbox();
      recordLiveLifecycleChangeV3({
        coordRoot: root,
        owner: OWNER,
        nativeSessionId: OWNER,
        adapter: "codex",
        state: "active",
      });
      const liveTrace = json(harn(root, ["agents", "trace", "Hollis", "--json"]));
      expect(liveTrace).toMatchObject({
        session_state: "live",
        task_state: "active",
        task_state_scope: "current",
        task_state_updated_at: expect.any(String),
      });
      const route = resolveLiveEventLedgerRouteV3(root);
      if (route.state !== "v3") throw new Error("expected active V3 route");
      recordLiveHookSignalV3({
        coordRoot: root,
        route,
        eventName: "stop",
        payload: { session_id: OWNER, turn_id: "turn-surface", raw: {} },
        adapter: "codex",
        instanceId: OWNER,
      });
      const state = readHookProducerStateV3(root, "codex", OWNER);
      if (!state) throw new Error("expected producer state");
      expect(
        recordApprovedSessionEndV3({
          coordRoot: root,
          mode: "active",
          instance_id: state.instance_id,
          generation_id: state.generation_id,
          build_id: route.build_id,
          platform: "linux",
          reason: "approved_explicit_end",
          outcome: "succeeded",
          coordination_finalized: true,
        }).state,
      ).toBe("recorded");

      expect((json(harn(root, ["agents", "list", "--json"])).rows as unknown[]).length).toBe(0);
      expect(harn(root, ["agents", "show", "Hollis", "--json"]).status).toBe(1);
      expect(json(harn(root, ["agents", "trace", "Hollis", "--json"]))).toMatchObject({
        session_state: "ended",
        activity: "idle",
        task_state: "active",
        task_state_scope: "historical",
        task_state_updated_at: liveTrace.task_state_updated_at,
      });
      expect(harn(root, ["agents", "trace", "Hollis"]).stdout).toContain(
        "activity=idle · session=ended · lifecycle=historical(active)",
      );
    },
    { timeout: 15_000 },
  );

  test("an incomplete disposable cache cannot override V3 evidence", () => {
    const root = makeSandbox();
    writeFileSync(
      path.join(root, ".harnery", "active", `${OWNER}.json`),
      JSON.stringify({
        instance_id: OWNER,
        session_id: OWNER,
        name: "Hollis",
        started_at: "2026-08-13T15:00:00Z",
        last_heartbeat: new Date().toISOString(),
        files_touched: [],
      }),
    );
    const listed = json(harn(root, ["agents", "list", "--json"]));
    expect((listed.rows as Array<Record<string, unknown>>)[0]).toMatchObject({
      activity: "needs_input",
      task_state: "blocked",
    });
  });
});

describe("codex-wsl bridge ping attribution", () => {
  const TARGET = "surface-target";

  function addTarget(root: string): string {
    const route = resolveLiveEventLedgerRouteV3(root);
    if (route.state !== "v3") throw new Error("expected active V3 route");
    recordLiveHookSignalV3({
      coordRoot: root,
      route,
      eventName: "session-start",
      payload: { session_id: TARGET, raw: {} },
      adapter: "claude-code",
      instanceId: TARGET,
    });
    writeFileSync(
      path.join(root, ".harnery", ".name-history"),
      `${JSON.stringify({ instance_id: TARGET, name: "Target", kind: "session", ts: new Date().toISOString() })}\n`,
      { flag: "a" },
    );
    ensureLiveCoordinationHeartbeat(root, TARGET, TARGET, "claude-code");
    return path.join(root, ".harnery", "active", `${TARGET}.json`);
  }

  test("an unknown ping target exits with no_peer before creating an inbox", () => {
    const root = makeSandbox();
    const result = harn(root, [
      "agents",
      "ping",
      "NeverAssignedTask",
      "must not deliver",
      "--json",
    ]);
    expect(result.status).toBe(1);
    expect(`${result.stdout}\n${result.stderr}`).toContain("no_peer");
    expect(existsSync(path.join(root, ".harnery", "inbox"))).toBe(false);
  });

  test("validated bridge session delivers ping as the Codex owner", () => {
    const root = makeSandbox();
    addTarget(root);
    const result = harn(root, ["agents", "ping", "Target", "bridge verdict", "--json"], {
      HARNERY_AGENT_COORD_BRIDGE: "codex-wsl",
      HARNERY_AGENT_COORD_PLATFORM: "codex",
      HARNERY_AGENT_COORD_SESSION_ID: OWNER,
      CODEX_THREAD_ID: OWNER,
      HARNERY_AGENT_COORD_OWNER: "foreign-owner",
    });
    expect(result).toMatchObject({ status: 0 });
    const delivered = JSON.parse(result.stdout) as {
      from: string;
      peer_instance_id: string;
      message_id: string;
    };
    expect(delivered.from).toBe("Hollis");
    expect(delivered.peer_instance_id).toBe(TARGET);
    expect(peerInbox(root).pending(TARGET)).toMatchObject([
      { message_id: delivered.message_id, sender_display_name: "Hollis", body: "bridge verdict" },
    ]);
    expect(existsSync(path.join(root, ".harnery", "journal", `${TARGET}.md`))).toBe(false);
    const ledger = readLedgerV3(root);
    const observation = ledger.events.find(
      ({ event }) =>
        event.event_type === "coord.message_observed" &&
        event.payload.message_id === delivered.message_id,
    );
    expect(observation?.event.payload).toMatchObject({
      message_id: delivered.message_id,
      direction: "sent",
      body_length: Buffer.byteLength("bridge verdict"),
      body_fingerprint: expect.any(Object),
    });
    expect(JSON.stringify(ledger.events)).not.toContain("bridge verdict");
  });

  test("invalid bridge session delivers no ping", () => {
    const root = makeSandbox();
    addTarget(root);
    const result = harn(root, ["agents", "ping", "Target", "must not deliver", "--json"], {
      HARNERY_AGENT_COORD_BRIDGE: "codex-wsl",
      HARNERY_AGENT_COORD_PLATFORM: "codex",
      HARNERY_AGENT_COORD_SESSION_ID: "missing-thread",
      CODEX_THREAD_ID: "missing-thread",
      HARNERY_AGENT_COORD_OWNER: OWNER,
    });
    expect(result.status).toBe(1);
    expect(`${result.stdout}\n${result.stderr}`).toContain("session_generation_unavailable");
    expect(existsSync(path.join(root, ".harnery", "journal", `${TARGET}.md`))).toBe(false);
  });

  test(
    "refreshed bridge commands keep one identity through lifecycle and Harn End",
    () => {
      const root = makeSandbox();
      addTarget(root);
      const bridgeEnv = {
        HARNERY_AGENT_COORD_BRIDGE: "codex-wsl",
        HARNERY_AGENT_COORD_PLATFORM: "codex",
        HARNERY_AGENT_COORD_SESSION_ID: OWNER,
        CODEX_THREAD_ID: OWNER,
        HARNERY_AGENT_COORD_OWNER: TARGET,
      };

      const whoami = json(harn(root, ["agents", "whoami", "--json"], bridgeEnv));
      expect(whoami).toMatchObject({
        instance_id: OWNER,
        resolution_source: "session_env",
      });
      expect(whoami.session_id).toMatch(/^sid_/);
      const status = json(harn(root, ["agents", "status", "--json"], bridgeEnv));
      expect(status).toMatchObject({
        instance_id: OWNER,
      });
      expect(harn(root, ["agents", "lifecycle", "done"], bridgeEnv).status).toBe(0);
      const shown = json(harn(root, ["agents", "show", "Hollis", "--json"], bridgeEnv));
      expect(shown).toMatchObject({
        instance_id: OWNER,
        session_id: whoami.session_id,
        task_state: "done",
      });

      const ended = harn(
        root,
        ["agents", "status", "--end-turn", "--end-session", "--json"],
        bridgeEnv,
      );
      expect(ended.status).toBe(0);
      expect(json(ended)).toMatchObject({
        instance_id: OWNER,
        session_end: { state: "queued", request_id: expect.any(String) },
      });
      expect(readHookProducerStateV3(root, "codex", OWNER)?.terminal).toBe(false);
      expect(readHookProducerStateV3(root, "claude-code", TARGET)?.terminal).toBe(false);
    },
    { timeout: 30_000 },
  );

  test(
    "status restores epoch state when onboarding exits after creating its generation",
    () => {
      const root = makeSandbox();
      const genesisPath = path.join(root, EVENT_V3_GENESIS_MANIFEST);
      const genesis = JSON.parse(readFileSync(genesisPath, "utf8"));
      genesis.profile.initial_schema_digest = priorBreakingDigestV3();
      writeFileSync(genesisPath, `${JSON.stringify(genesis)}\n`);

      const binDir = path.join(root, "interrupted-bin");
      mkdirSync(binDir);
      const moduleUrl = (relative: string) => pathToFileURL(path.join(HARNERY_DIR, relative)).href;
      const child = path.join(binDir, "agent-hook.mjs");
      writeFileSync(
        child,
        `import { readFileSync } from "node:fs";
import { recordLiveHookSignalV3, resolveLiveEventLedgerRouteV3 } from ${JSON.stringify(moduleUrl("src/core/events/v3/live-routing.ts"))};
import { ensureLiveCoordinationHeartbeat } from ${JSON.stringify(moduleUrl("src/core/agents/state/live-coordination-writer.ts"))};
const payload = JSON.parse(readFileSync(0, "utf8"));
const root = payload.cwd;
const owner = payload.session_id;
recordLiveHookSignalV3({ coordRoot: root, route: resolveLiveEventLedgerRouteV3(root), eventName: "session-start", payload: { ...payload, raw: {} }, adapter: "codex", instanceId: owner });
ensureLiveCoordinationHeartbeat(root, owner, owner, "codex");
process.exit(73);
`,
      );
      const binary = path.join(binDir, "agent-hook");
      // Pass runtime and script paths as quoted shell arguments, including spaces.
      const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
      writeFileSync(binary, `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(child)} "$@"\n`);
      chmodSync(binary, 0o755);

      const bridgeEnv = {
        HARNERY_BIN_DIR: binDir,
        HARNERY_AGENT_COORD_BRIDGE: "codex-wsl",
        HARNERY_AGENT_COORD_PLATFORM: "codex",
        HARNERY_AGENT_COORD_SESSION_ID: OWNER,
        CODEX_THREAD_ID: OWNER,
        HARNERY_AGENT_COORD_OWNER: "stale-owner",
      };
      const first = json(harn(root, ["agents", "status", "--json"], bridgeEnv));
      const second = json(harn(root, ["agents", "status", "--json"], bridgeEnv));
      expect(first).toMatchObject({
        instance_id: OWNER,
        task_state: "blocked",
        task_state_reason: "waiting for approval",
      });
      expect(second).toMatchObject({ task_state: "blocked" });
      expect(readHeartbeat(root, OWNER)?.task).toBe("Review auth");
      const events = readLedgerV3(root).events.map(({ event }) => event);
      expect(events.filter((event) => event.event_type === "session.started")).toHaveLength(1);
      expect(events.filter((event) => event.event_type === "coord.lifecycle_changed")).toHaveLength(
        1,
      );
      expect(JSON.stringify(events)).not.toContain("waiting for approval");
    },
    { timeout: 30_000 },
  );

  test(
    "status repairs a schema epoch and preserves the bridged session state once",
    () => {
      const root = makeSandbox();
      const genesisPath = path.join(root, EVENT_V3_GENESIS_MANIFEST);
      const genesis = JSON.parse(readFileSync(genesisPath, "utf8")) as {
        profile: { initial_schema_digest: string };
      };
      genesis.profile.initial_schema_digest = priorBreakingDigestV3();
      writeFileSync(genesisPath, `${JSON.stringify(genesis)}\n`, "utf8");
      const bridgeEnv = {
        HARNERY_AGENT_COORD_BRIDGE: "codex-wsl",
        HARNERY_AGENT_COORD_PLATFORM: "codex",
        HARNERY_AGENT_COORD_SESSION_ID: OWNER,
        CODEX_THREAD_ID: OWNER,
        HARNERY_AGENT_COORD_OWNER: "stale-owner",
      };

      const first = json(harn(root, ["agents", "status", "--json"], bridgeEnv));
      const second = json(harn(root, ["agents", "status", "--json"], bridgeEnv));

      expect(first).toMatchObject({
        instance_id: OWNER,
        task_state: "blocked",
        task_state_reason: "waiting for approval",
      });
      expect(second).toMatchObject({ instance_id: OWNER, task_state: "blocked" });
      expect(readHeartbeat(root, OWNER)).toMatchObject({
        task: "Review auth",
        task_state: "blocked",
        task_state_reason: "waiting for approval",
      });
      const ledger = readLedgerV3(root).events.map(({ event }) => event);
      expect(ledger.filter((event) => event.event_type === "session.started")).toHaveLength(1);
      expect(JSON.stringify(ledger)).not.toContain("Review auth");
      expect(JSON.stringify(ledger)).not.toContain("waiting for approval");
    },
    { timeout: 30_000 },
  );

  test("status names a damaged V3 control packet instead of blaming pid-map", () => {
    const root = makeSandbox();
    writeFileSync(path.join(root, EVENT_V3_GENESIS_MANIFEST), "{\n", "utf8");
    const result = harn(root, ["agents", "status", "--json"], {
      HARNERY_AGENT_COORD_BRIDGE: "codex-wsl",
      HARNERY_AGENT_COORD_PLATFORM: "codex",
      HARNERY_AGENT_COORD_SESSION_ID: OWNER,
      CODEX_THREAD_ID: OWNER,
      HARNERY_AGENT_COORD_OWNER: "stale-owner",
    });

    expect(result.status).toBe(1);
    expect(`${result.stdout}\n${result.stderr}`).toContain("event_v3_control_unavailable");
    expect(`${result.stdout}\n${result.stderr}`).not.toContain("no_pidmap_entry");
  });

  // Replay across three separate processes is the point here. The limit leaves
  // room for two slow starts before a third that hangs.
  test(
    "CLI operation replay preserves one child message and exposes unknown parent evidence",
    () => {
      const root = makeSandbox();
      addTarget(root);
      const args = [
        "agents",
        "ping",
        "Target",
        "same exact intent",
        "--operation-id",
        "cli-frozen-operation",
        "--json",
      ];
      const first = harn(root, args);
      const second = harn(root, args);
      expect(first.status).toBe(0);
      expect(second.status).toBe(0);
      const data = JSON.parse(first.stdout);
      expect(data).toMatchObject({
        operation_id: "cli-frozen-operation",
        complete: true,
        child: { ok: true, target: { instance_id: TARGET } },
        parent_reference: { state: "unknown" },
        parent_copy: { state: "skipped" },
      });
      expect(JSON.parse(second.stdout).child.message_id).toBe(data.child.message_id);
      expect(peerInbox(root).pending(TARGET)).toHaveLength(1);
      const conflict = harn(root, [
        "agents",
        "ping",
        "Target",
        "changed intent",
        "--operation-id",
        "cli-frozen-operation",
        "--json",
      ]);
      expect(conflict.status).toBe(1);
      expect(JSON.parse(conflict.stdout)).toMatchObject({
        ok: false,
        code: "operation_conflict",
        complete: false,
      });
    },
    { timeout: 30_000 },
  );

  // A real V3 ledger and three fresh CLI processes can exceed five seconds on
  // a shared runner. Keep the same bounded allowance as the other CLI checks.
  test(
    "CLI refuses a different exact generation and prints parent truth in show/status",
    () => {
      const root = makeSandbox();
      addTarget(root);
      const refused = harn(root, [
        "agents",
        "ping",
        "Target",
        "must not deliver",
        "--generation-id",
        "gen_not-current",
        "--json",
      ]);
      expect(refused.status).toBe(1);
      expect(JSON.parse(refused.stdout)).toMatchObject({
        code: "generation_mismatch",
        complete: false,
      });
      expect(peerInbox(root).pending(TARGET)).toHaveLength(0);
      for (const args of [
        ["agents", "show", "Target", "--json"],
        ["agents", "status", "--json"],
      ]) {
        const result = harn(root, args);
        expect(result.status).toBe(0);
        expect(JSON.parse(result.stdout)).toMatchObject({
          parent_reference: { state: "unknown", reason: expect.any(String) },
        });
      }
    },
    { timeout: 15_000 },
  );
});
