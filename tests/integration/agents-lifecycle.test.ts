import { Database } from "bun:sqlite";
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  recordLiveClaimChangeV3,
  recordLiveTaskChangeV3,
} from "../../src/core/agents/live-authority-v3.ts";
import { SESSION_NAME_DISPLAY_NOTE } from "../../src/core/agents/session-name-display.ts";
import { KEPT_THREAD_TITLE_NOTE } from "../../src/core/agents/session-title/policy.ts";
import {
  t3CodeSurface,
  t3OpenCodeServerName,
} from "../../src/core/agents/session-title/surfaces/t3-code.ts";
import {
  stampSessionNameSeen,
  stampSessionTitleApplied,
} from "../../src/core/agents/state/heartbeat-writer.ts";
import { ensureLiveCoordinationHeartbeat } from "../../src/core/agents/state/live-coordination-writer.ts";
import { initializeEventLedgerV3 } from "../../src/core/events/v3/bootstrap.ts";
import { sha256V3 } from "../../src/core/events/v3/canonical.ts";
import {
  recordLiveHookSignalV3,
  resolveLiveEventLedgerRouteV3,
} from "../../src/core/events/v3/live-routing.ts";
import {
  readHookProducerStateV3,
  recordApprovedSessionEndV3,
} from "../../src/core/events/v3/producers/recorder.ts";
import { readLedgerV3 } from "../../src/core/events/v3/reader.ts";
import { removeDir } from "../helpers/remove-dir.ts";

const HARNERY_DIR = path.resolve(import.meta.dir, "../..");
// Run the CLI entry directly: the bin/harn shell wrapper cannot be spawned on Windows.
const HARN = path.join(HARNERY_DIR, "src", "cli.ts");
const OWNER = "45f21628-043a-463d-a394-4128789f2276";
const sandboxes: string[] = [];

setDefaultTimeout(15_000);

/**
 * The CLI's environment without any client thread id the developer's own shell
 * carries, so title-surface resolution sees only what a test passes in.
 */
function cliEnv(extra: Record<string, string> = {}): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...process.env };
  delete env.T3CODE_THREAD_ID;
  return { ...env, ...extra };
}

interface RunResult {
  stdout: string;
  stderr: string;
  status: number | null;
}

function makeSandbox(): string {
  const root = mkdtempSync(path.join(os.tmpdir(), "harn-lifecycle-"));
  sandboxes.push(root);
  const git = (args: string[]) => spawnSync("git", args, { cwd: root, stdio: "ignore" });
  git(["init", "-q"]);
  git(["config", "user.email", "test@example.com"]);
  git(["config", "user.name", "Test"]);
  writeFileSync(path.join(root, "seed.txt"), "seed\n");
  git(["add", "seed.txt"]);
  git(["commit", "-qm", "seed"]);
  initializeEventLedgerV3({
    coordRoot: root,
    harneryBuild: "fixture",
    hostBuild: "fixture",
    configDigest: sha256V3("config"),
    approvalRecordId: "test-agents-lifecycle",
  });
  writeFileSync(
    path.join(root, ".harnery", ".name-history"),
    `${JSON.stringify({ instance_id: OWNER, name: "Hollis", kind: "session", ts: new Date().toISOString() })}\n`,
  );
  const route = resolveLiveEventLedgerRouteV3(root);
  if (route.state !== "v3") throw new Error("expected V3 route");
  recordLiveHookSignalV3({
    coordRoot: root,
    route,
    eventName: "session-start",
    payload: { session_id: OWNER, raw: {}, model: "gpt-5.6" },
    adapter: "codex",
    instanceId: OWNER,
  });
  ensureLiveCoordinationHeartbeat(root, OWNER, OWNER, "codex", "gpt-5.6");
  recordLiveTaskChangeV3({
    coordRoot: root,
    owner: OWNER,
    nativeSessionId: OWNER,
    adapter: "codex",
    task: "Auth Refactor",
  });
  return root;
}

function makeMidFlightSandbox(
  materializeHeartbeat = true,
  adapter: "codex" | "claude-code" | "opencode" = "codex",
): string {
  const root = mkdtempSync(path.join(os.tmpdir(), "harn-lifecycle-mid-flight-"));
  sandboxes.push(root);
  const git = (args: string[]) => spawnSync("git", args, { cwd: root, stdio: "ignore" });
  git(["init", "-q"]);
  git(["config", "user.email", "test@example.com"]);
  git(["config", "user.name", "Test"]);
  writeFileSync(path.join(root, "seed.txt"), "seed\n");
  git(["add", "seed.txt"]);
  git(["commit", "-qm", "seed"]);
  initializeEventLedgerV3({
    coordRoot: root,
    harneryBuild: "fixture",
    hostBuild: "fixture",
    configDigest: sha256V3("config"),
    approvalRecordId: "test-agents-lifecycle-mid-flight",
  });
  // A machine with no counter starts at a name derived from its label. Pin the
  // counter so the first name is the same on every machine that runs this test.
  writeFileSync(path.join(root, ".harnery", ".name-counter"), "0");
  const route = resolveLiveEventLedgerRouteV3(root);
  if (route.state !== "v3") throw new Error("expected V3 route");
  // OpenCode's plugin always sends a session start before the first prompt.
  const signals =
    adapter === "opencode" ? ["session-start", "user-prompt-submit"] : ["user-prompt-submit"];
  for (const eventName of signals) {
    recordLiveHookSignalV3({
      coordRoot: root,
      route,
      eventName,
      payload: { session_id: OWNER, turn_id: "turn-1", prompt: "Start", raw: {} },
      adapter,
      instanceId: OWNER,
    });
  }
  if (materializeHeartbeat) {
    const hb = ensureLiveCoordinationHeartbeat(root, OWNER, OWNER, adapter, "gpt-5.6");
    if (!hb) throw new Error("expected mid-flight heartbeat");
  }
  return root;
}

function harn(root: string, args: string[], extraEnv: Record<string, string> = {}): RunResult {
  const result = spawnSync(process.execPath, [HARN, ...args], {
    cwd: root,
    encoding: "utf8",
    env: cliEnv({ HARNERY_COORD_ROOT_OVERRIDE: root, ...extraEnv }),
  });
  return { stdout: result.stdout ?? "", stderr: result.stderr ?? "", status: result.status };
}

function harnAsync(root: string, args: string[]): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [HARN, ...args], {
      cwd: root,
      env: cliEnv({ HARNERY_COORD_ROOT_OVERRIDE: root }),
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
    child.on("error", reject);
    child.on("close", (status) => {
      resolve({
        stdout: Buffer.concat(stdout).toString("utf8"),
        stderr: Buffer.concat(stderr).toString("utf8"),
        status,
      });
    });
  });
}

function heartbeat(root: string): Record<string, unknown> {
  return JSON.parse(
    readFileSync(path.join(root, ".harnery", "active", `${OWNER}.json`), "utf8"),
  ) as Record<string, unknown>;
}

function lifecycleEvents(root: string) {
  return readLedgerV3(root)
    .events.map(({ event }) => event)
    .filter((event) => event.event_type === "coord.lifecycle_changed");
}

function outputObject(result: RunResult): Record<string, unknown> {
  const line = `${result.stdout}\n${result.stderr}`
    .split("\n")
    .map((value) => value.trim())
    .reverse()
    .find((value) => value.startsWith("{"));
  if (!line) throw new Error(`missing JSON output:\n${result.stdout}\n${result.stderr}`);
  return JSON.parse(line) as Record<string, unknown>;
}

afterEach(() => {
  while (sandboxes.length > 0) {
    const root = sandboxes.pop();
    if (root) removeDir(root);
  }
});

describe("harn agents lifecycle on the V3 ledger", () => {
  test("first set-task assigns a real name to a mid-flight-onboarded session", () => {
    const root = makeMidFlightSandbox();
    expect(heartbeat(root)).toMatchObject({ name: "" });

    const result = harn(root, ["agents", "set-task", "Recovered focus", "--session-id", OWNER]);

    expect(result.status).toBe(0);
    expect(outputObject(result)).toMatchObject({
      name: "Anna",
      first_of_session: true,
      session_name_retry: false,
      suggested_session_name: "Agent Anna - Recovered focus",
      title_surface: "name-block",
      note: SESSION_NAME_DISPLAY_NOTE,
    });
    expect(heartbeat(root)).toMatchObject({
      name: "Anna",
      task: "Recovered focus",
      suggested_session_name: "Agent Anna - Recovered focus",
      session_title_surface: "name-block",
    });
    // The lease lives under active/ and set-task removes its empty folder on release.
    expect(
      existsSync(path.join(root, ".harnery", "active", ".set-task-leases", `${OWNER}.lease`)),
    ).toBeFalse();
    expect(existsSync(path.join(root, ".harnery", "private", "agent-set-task-leases"))).toBeFalse();
  });

  test("the minting set-task resolves and stores the T3 Code title surface", () => {
    const thread = "0f8c5c3e-6a3b-4c1e-9d43-2f0a7b9e1c55";
    const root = makeMidFlightSandbox(true, "claude-code");
    const result = harn(root, ["agents", "set-task", "Recovered focus", "--session-id", OWNER], {
      T3CODE_THREAD_ID: thread,
    });
    expect(result.status).toBe(0);
    expect(outputObject(result)).toMatchObject({
      first_of_session: true,
      suggested_session_name: "Agent Anna - Recovered focus",
      title_surface: "t3-code",
      note: t3CodeSurface.note,
    });
    expect(heartbeat(root)).toMatchObject({
      session_title_surface: "t3-code",
      session_title_client_thread: thread,
    });

    // Later calls report the stored surface without re-resolving or re-noting.
    const routine = harn(root, ["agents", "set-task", "Next focus", "--session-id", OWNER]);
    const routineOut = outputObject(routine);
    expect(routineOut).toMatchObject({ first_of_session: false, title_surface: "t3-code" });
    expect(routineOut.note).toBeUndefined();

    const retry = harn(root, ["agents", "suggest-name", "--json", "--session-id", OWNER]);
    expect(outputObject(retry)).toMatchObject({
      session_name_retry: true,
      title_surface: "t3-code",
      note: t3CodeSurface.note,
    });

    // Once the title is applied, only the done title may be asked for.
    stampSessionTitleApplied(root, OWNER, "Agent Anna - Recovered focus", "t3-code");
    const reprint = harn(root, ["agents", "suggest-name", "--json", "--session-id", OWNER]);
    const reprintOut = outputObject(reprint);
    expect(reprintOut).toMatchObject({ session_name_retry: false, title_surface: "t3-code" });
    expect(reprintOut.note).toBeUndefined();

    const done = harn(root, ["agents", "lifecycle", "done", "--session-id", OWNER]);
    expect(done.status).toBe(0);
    expect(outputObject(done)).toMatchObject({
      name_reminted: true,
      title_surface: "t3-code",
      note: t3CodeSurface.note,
    });
  });

  test("a new session in an already-titled T3 thread changes only the agent name", () => {
    const thread = "0f8c5c3e-6a3b-4c1e-9d43-2f0a7b9e1c55";
    const earlier = "7d1b7a0e-52a4-4d0b-8f43-0d5f6f3f9a10";
    const rememberEarlier = (root: string, clientThread: string, title: string) => {
      const dir = path.join(root, ".harnery", "session-titles");
      mkdirSync(dir, { recursive: true });
      writeFileSync(
        path.join(dir, `${earlier}.json`),
        JSON.stringify({
          instance_id: earlier,
          session_id: earlier,
          name: "Mavis",
          suggested_session_name: title,
          session_name_seen_for: title,
          session_title_surface: "t3-code",
          session_title_client_thread: clientThread,
          session_title_applied_for: title,
        }),
      );
    };
    const setTask = (root: string) =>
      harn(root, ["agents", "set-task", "Recovered focus", "--session-id", OWNER], {
        T3CODE_THREAD_ID: thread,
      });

    // An earlier agent titled the thread: the description stays and the name
    // becomes this session's.
    const kept = "Agent Mavis - Earlier account's work";
    const owed = "Agent Anna - Earlier account's work";
    const root = makeMidFlightSandbox(true, "claude-code");
    rememberEarlier(root, thread, kept);
    const result = setTask(root);
    expect(result.status).toBe(0);
    expect(outputObject(result)).toMatchObject({
      name: "Anna",
      first_of_session: true,
      suggested_session_name: owed,
      title_surface: "t3-code",
      kept_thread_title: kept,
      note: t3CodeSurface.nameChangeNote,
    });
    expect(heartbeat(root)).toMatchObject({
      suggested_session_name: owed,
      session_title_surface: "t3-code",
      session_title_client_thread: thread,
      session_title_applied_for: kept,
    });
    expect(heartbeat(root).session_name_seen_for).not.toBe(owed);
    const retry = harn(root, ["agents", "suggest-name", "--json", "--session-id", OWNER]);
    expect(outputObject(retry)).toMatchObject({
      session_name_retry: true,
      suggested_session_name: owed,
    });

    // Once the renamed title is confirmed, the done title builds on it.
    stampSessionTitleApplied(root, OWNER, owed, "t3-code");
    const done = harn(root, ["agents", "lifecycle", "done", "--session-id", OWNER]);
    expect(done.status).toBe(0);
    expect(outputObject(done)).toMatchObject({
      name_reminted: true,
      suggested_session_name: `[DONE] ${owed}`,
      title_surface: "t3-code",
      note: t3CodeSurface.note,
    });

    // A title that already carries this agent's name, or one a person reworded
    // out of Harnery's form, is left exactly as it is.
    for (const unchanged of ["Agent Anna - Earlier work", "Portal work"]) {
      const same = makeMidFlightSandbox(true, "claude-code");
      rememberEarlier(same, thread, unchanged);
      const out = outputObject(setTask(same));
      expect(out).toMatchObject({
        first_of_session: false,
        suggested_session_name: null,
        kept_thread_title: unchanged,
        note: KEPT_THREAD_TITLE_NOTE,
      });
      expect(heartbeat(same)).toMatchObject({
        suggested_session_name: "Agent Anna - Recovered focus",
        session_name_seen_for: "Agent Anna - Recovered focus",
        session_title_applied_for: unchanged,
      });
    }

    // A title confirmed on a different thread does not carry over.
    const fresh = makeMidFlightSandbox(true, "claude-code");
    rememberEarlier(fresh, "another-thread", kept);
    const mintedOut = outputObject(setTask(fresh));
    expect(mintedOut).toMatchObject({
      first_of_session: true,
      suggested_session_name: "Agent Anna - Recovered focus",
      note: t3CodeSurface.note,
    });
    expect(mintedOut.kept_thread_title).toBeUndefined();
  });

  test("a T3 thread its store marks renamed keeps its title with no session memory", () => {
    // A rename that went through a tool proxy reaches T3 but not the hooks,
    // so no session memory records it. T3's own store still knows.
    const thread = "0f8c5c3e-6a3b-4c1e-9d43-2f0a7b9e1c55";
    const writeStore = (home: string, title: string, renamed: boolean) => {
      const dir = path.join(home, ".t3", "userdata");
      mkdirSync(dir, { recursive: true });
      const db = new Database(path.join(dir, "statev2.sqlite"));
      db.exec(
        "CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY, title TEXT, payload_json TEXT)",
      );
      db.query("INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?)").run(
        thread,
        title,
        JSON.stringify({ titleRenamed: renamed }),
      );
      db.close();
    };
    const setTask = (root: string, home: string) =>
      harn(root, ["agents", "set-task", "Recovered focus", "--session-id", OWNER], {
        T3CODE_THREAD_ID: thread,
        HOME: home,
        USERPROFILE: home,
      });

    const kept = "Agent Mavis - Earlier provider's work";
    const root = makeMidFlightSandbox(true, "claude-code");
    const home = path.join(root, "home");
    writeStore(home, kept, true);
    expect(outputObject(setTask(root, home))).toMatchObject({
      first_of_session: true,
      suggested_session_name: "Agent Anna - Earlier provider's work",
      kept_thread_title: kept,
      note: t3CodeSurface.nameChangeNote,
    });
    expect(heartbeat(root)).toMatchObject({ session_title_applied_for: kept });

    // A later rename the hooks never confirmed outranks an older session memory.
    const renamedLater = makeMidFlightSandbox(true, "claude-code");
    const laterHome = path.join(renamedLater, "home");
    writeStore(laterHome, kept, true);
    const memoryDir = path.join(renamedLater, ".harnery", "session-titles");
    mkdirSync(memoryDir, { recursive: true });
    writeFileSync(
      path.join(memoryDir, "earlier.json"),
      JSON.stringify({
        instance_id: "earlier",
        session_id: "earlier",
        name: "Mavis",
        session_title_surface: "t3-code",
        session_title_client_thread: thread,
        session_title_applied_for: "Agent Mavis - Stale description",
      }),
    );
    expect(outputObject(setTask(renamedLater, laterHome))).toMatchObject({
      kept_thread_title: kept,
      suggested_session_name: "Agent Anna - Earlier provider's work",
    });

    // T3's placeholder on a thread nobody renamed is not a title to keep.
    const fresh = makeMidFlightSandbox(true, "claude-code");
    const freshHome = path.join(fresh, "home");
    writeStore(freshHome, "Reviewers Cannot Run Shell Commands", false);
    const minted = outputObject(setTask(fresh, freshHome));
    expect(minted).toMatchObject({
      first_of_session: true,
      suggested_session_name: "Agent Anna - Recovered focus",
      note: t3CodeSurface.note,
    });
    expect(minted.kept_thread_title).toBeUndefined();
  });

  describe("an OpenCode session hosted by T3 Code", () => {
    const thread = "0f8c5c3e-6a3b-4c1e-9d43-2f0a7b9e1c55";
    const server = t3OpenCodeServerName(thread);

    /** T3's store with this session's thread, in a home directory of its own. */
    function t3Home(root: string, title: string, renamed: boolean): string {
      const home = path.join(root, "home");
      const dir = path.join(home, ".t3", "userdata");
      mkdirSync(dir, { recursive: true });
      const db = new Database(path.join(dir, "statev2.sqlite"));
      db.exec(
        "CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY, title TEXT, payload_json TEXT)",
      );
      db.exec(
        "CREATE TABLE orchestration_v2_projection_provider_threads (thread_id TEXT, driver TEXT, payload_json TEXT)",
      );
      db.query("INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?)").run(
        thread,
        title,
        JSON.stringify({ titleRenamed: renamed }),
      );
      db.query("INSERT INTO orchestration_v2_projection_provider_threads VALUES (?, ?, ?)").run(
        thread,
        "opencode",
        JSON.stringify({ nativeThreadRef: { nativeId: OWNER } }),
      );
      db.close();
      return home;
    }
    const run = (root: string, home: string, ...args: string[]) =>
      outputObject(
        harn(root, ["agents", ...args, "--session-id", OWNER], { HOME: home, USERPROFILE: home }),
      );

    test("every command note gives the execute script, at the start and at done", () => {
      const root = makeMidFlightSandbox(true, "opencode");
      const home = t3Home(root, "Placeholder", false);
      const minted = run(root, home, "set-task", "New focus");
      expect(minted).toMatchObject({ first_of_session: true, title_surface: "t3-code" });
      const title = String(minted.suggested_session_name);
      expect(heartbeat(root)).toMatchObject({
        session_title_surface: "t3-code",
        session_title_client_thread: thread,
      });
      stampSessionTitleApplied(root, OWNER, title, "t3-code");

      const done = run(root, home, "lifecycle", "done");
      expect(done).toMatchObject({
        name_reminted: true,
        suggested_session_name: `[DONE] ${title}`,
        title_surface: "t3-code",
      });
      const retried = run(root, home, "suggest-name", "--json");
      for (const [note, call] of [
        [minted.note, "t3.t3_thread_update("],
        [done.note, "t3.t3_thread_read("],
        [retried.note, "t3.t3_thread_read("],
      ]) {
        expect(note).toContain("`execute`");
        expect(note).toContain(`tools["${server}"]`);
        expect(note).toContain(call as string);
        expect(note).not.toContain("with the T3 Code tool");
      }
    });

    test("a kept title's note gives the name-change script", () => {
      const root = makeMidFlightSandbox(true, "opencode");
      const home = t3Home(root, "Agent Mavis - Earlier work", true);
      const minted = run(root, home, "set-task", "New focus");
      expect(minted).toMatchObject({
        suggested_session_name: "Agent Anna - Earlier work",
        kept_thread_title: "Agent Mavis - Earlier work",
      });
      expect(minted.note).toContain(`tools["${server}"]`);
      expect(minted.note).toContain('"Anna"');
    });

    test("an unreadable store asks for the name block but stores no surface", () => {
      const root = makeMidFlightSandbox(true, "opencode");
      const home = path.join(root, "home");
      const dir = path.join(home, ".t3", "userdata");
      mkdirSync(dir, { recursive: true });
      writeFileSync(path.join(dir, "statev2.sqlite"), "not a database\n".repeat(100));
      expect(run(root, home, "set-task", "New focus")).toMatchObject({
        first_of_session: true,
        title_surface: "name-block",
        note: SESSION_NAME_DISPLAY_NOTE,
      });
      expect(heartbeat(root)).not.toHaveProperty("session_title_surface");

      // No T3 Code on the machine is an answer, so that one is stored.
      const plain = makeMidFlightSandbox(true, "opencode");
      run(plain, path.join(plain, "home"), "set-task", "New focus");
      expect(heartbeat(plain)).toMatchObject({ session_title_surface: "name-block" });
    });
  });

  test("a delegated T3 thread and a plain shell keep the name block", () => {
    const envs: Record<string, string>[] = [{ T3CODE_THREAD_ID: "thread:delegated-task:x" }, {}];
    for (const extra of envs) {
      const root = makeMidFlightSandbox(true, "claude-code");
      const result = harn(
        root,
        ["agents", "set-task", "Recovered focus", "--session-id", OWNER],
        extra,
      );
      expect(result.status).toBe(0);
      expect(outputObject(result)).toMatchObject({
        first_of_session: true,
        title_surface: "name-block",
        note: SESSION_NAME_DISPLAY_NOTE,
      });
      const row = heartbeat(root);
      expect(row.session_title_surface).toBe("name-block");
      expect(row.session_title_client_thread).toBeUndefined();
    }
  });

  test("overlapping first set-task calls name a mid-flight session before its heartbeat exists", async () => {
    const root = makeMidFlightSandbox(false);
    expect(existsSync(path.join(root, ".harnery", "active", `${OWNER}.json`))).toBeFalse();

    const args = ["agents", "set-task", "Recovered focus", "--session-id", OWNER];
    const results = await Promise.all([harnAsync(root, args), harnAsync(root, args)]);

    for (const result of results) {
      if (result.status !== 0) {
        throw new Error(`overlapping set-task failed:\n${result.stdout}\n${result.stderr}`);
      }
      expect(outputObject(result)).toMatchObject({
        name: "Anna",
        suggested_session_name: "Agent Anna - Recovered focus",
      });
      expect(`${result.stdout}\n${result.stderr}`).not.toContain("Agent unknown");
    }
    expect(heartbeat(root)).toMatchObject({
      name: "Anna",
      task: "Recovered focus",
      suggested_session_name: "Agent Anna - Recovered focus",
    });
  });

  test("routine set-task stays title-silent and suggest-name explicitly retries", () => {
    const pendingRoot = makeSandbox();
    const repeated = harn(pendingRoot, [
      "agents",
      "set-task",
      "Current Work",
      "--session-id",
      OWNER,
    ]);
    expect(repeated.status).toBe(0);
    expect(outputObject(repeated)).toMatchObject({
      first_of_session: false,
      session_name_retry: false,
      suggested_session_name: null,
    });

    const retry = harn(pendingRoot, ["agents", "suggest-name", "--json", "--session-id", OWNER]);
    expect(retry.status).toBe(0);
    expect(outputObject(retry)).toMatchObject({
      session_name_retry: true,
      suggested_session_name: "Agent Hollis - Auth Refactor",
    });

    const root = makeSandbox();
    stampSessionNameSeen(root, OWNER, "Agent Hollis - Auth Refactor");
    const alreadySeen = harn(root, ["agents", "set-task", "Auth Refactor", "--session-id", OWNER]);
    expect(alreadySeen.status).toBe(0);
    expect(outputObject(alreadySeen)).toMatchObject({
      first_of_session: false,
      session_name_retry: false,
      suggested_session_name: null,
    });

    const reprint = harn(root, ["agents", "suggest-name", "--json", "--session-id", OWNER]);
    expect(outputObject(reprint)).toMatchObject({ session_name_retry: false });
  });

  test("does not reissue an already-seen done title after a native generation restart", () => {
    const root = makeSandbox();
    const completed = harn(root, ["agents", "lifecycle", "done", "--session-id", OWNER]);
    expect(completed.status).toBe(0);
    const doneName = "[DONE] Agent Hollis - Auth Refactor";
    stampSessionNameSeen(root, OWNER, doneName);

    const route = resolveLiveEventLedgerRouteV3(root);
    if (route.state !== "v3") throw new Error("expected V3 route");
    const terminalState = readHookProducerStateV3(root, "codex", OWNER);
    if (!terminalState) throw new Error("expected hook producer state");
    expect(
      recordApprovedSessionEndV3({
        coordRoot: root,
        mode: route.mode,
        instance_id: terminalState.instance_id,
        generation_id: terminalState.generation_id,
        build_id: route.build_id,
        platform: "linux",
        reason: "approved_explicit_end",
        outcome: "succeeded",
        coordination_finalized: true,
      }).state,
    ).toBe("recorded");
    expect(
      recordLiveHookSignalV3({
        coordRoot: root,
        route,
        eventName: "session-start",
        payload: { session_id: OWNER, raw: {}, model: "gpt-5.6" },
        adapter: "codex",
        instanceId: OWNER,
      }).state,
    ).toBe("recorded");

    const restarted = harn(root, ["agents", "set-task", "Follow-up review", "--session-id", OWNER]);
    expect(restarted.status).toBe(0);
    expect(outputObject(restarted)).toMatchObject({
      first_of_session: false,
      session_name_retry: false,
      suggested_session_name: null,
    });
    expect(heartbeat(root)).toMatchObject({
      task: "Follow-up review",
      suggested_session_name: doneName,
      session_name_seen_for: doneName,
    });
  });

  test("blocks without changing the title and records one canonical lifecycle event", () => {
    const root = makeSandbox();
    const result = harn(root, [
      "agents",
      "lifecycle",
      "blocked",
      "--reason",
      "waiting for access",
      "--session-id",
      OWNER,
    ]);
    expect(result).toMatchObject({ status: 0 });
    expect(outputObject(result)).toMatchObject({
      task_state: "blocked",
      prior_state: "active",
      changed: true,
      name_reminted: false,
      suggested_session_name: null,
    });
    expect(heartbeat(root)).toMatchObject({
      schema_version: 2,
      task_state: "blocked",
      task_state_reason: "waiting for access",
      suggested_session_name: "Agent Hollis - Auth Refactor",
    });
    expect(lifecycleEvents(root)).toHaveLength(1);
    expect(lifecycleEvents(root)[0]?.payload).toMatchObject({
      new_state: "blocked",
    });
  });

  test("repeating the same state is an event-free no-op and reopening records active", () => {
    const root = makeSandbox();
    expect(
      harn(root, ["agents", "lifecycle", "blocked", "--reason", "waiting", "--session-id", OWNER])
        .status,
    ).toBe(0);
    const count = lifecycleEvents(root).length;
    const retry = harn(root, [
      "agents",
      "lifecycle",
      "blocked",
      "--reason",
      "waiting",
      "--session-id",
      OWNER,
    ]);
    expect(outputObject(retry)).toMatchObject({ changed: false, name_reminted: false });
    expect(lifecycleEvents(root)).toHaveLength(count);
    expect(harn(root, ["agents", "lifecycle", "active", "--session-id", OWNER]).status).toBe(0);
    expect(heartbeat(root)).toMatchObject({
      task_state: "active",
      suggested_session_name: "Agent Hollis - Auth Refactor",
    });
  });

  test("done refuses dirty owned work, then succeeds after Git finalization", () => {
    const root = makeSandbox();
    expect(
      harn(root, ["agents", "set-task", "Final verification", "--session-id", OWNER]).status,
    ).toBe(0);
    expect(heartbeat(root)).toMatchObject({
      task: "Final verification",
      suggested_session_name: "Agent Hollis - Auth Refactor",
    });
    writeFileSync(path.join(root, "owned.txt"), "dirty\n");
    recordLiveClaimChangeV3({
      coordRoot: root,
      owner: OWNER,
      nativeSessionId: OWNER,
      adapter: "codex",
      operation: "acquired",
      path: "owned.txt",
      access: "write",
    });
    const refused = harn(root, ["agents", "lifecycle", "done", "--session-id", OWNER]);
    expect(refused.status).not.toBe(0);
    expect(outputObject(refused).error).toMatchObject({ code: "git_not_finalized" });
    expect(lifecycleEvents(root)).toHaveLength(0);

    spawnSync("git", ["add", "owned.txt"], { cwd: root, stdio: "ignore" });
    spawnSync("git", ["commit", "-qm", "complete"], { cwd: root, stdio: "ignore" });
    // No post-commit hook runs in this sandbox, so the claim outlives the commit.
    // `done` would now release a claim on a clean path itself; the explicit
    // release below keeps the release-claim command covered.

    const release = (args: string[]) =>
      spawnSync(process.execPath, [HARN, "agents", "release-claim", ...args], {
        cwd: root,
        encoding: "utf8",
        env: cliEnv({
          HARNERY_COORD_ROOT_OVERRIDE: root,
          HARNERY_AGENT_COORD_SESSION_ID: OWNER,
        }),
      });
    expect(release([]).status).not.toBe(0);
    expect(release(["owned.txt", "--all"]).status).not.toBe(0);
    const released = release(["--all"]);
    expect(released.status).toBe(0);
    expect(
      outputObject({ stdout: released.stdout, stderr: released.stderr, status: released.status }),
    ).toMatchObject({ instance_id: OWNER, released: ["owned.txt"], files_touched: [] });
    expect(heartbeat(root).files_touched ?? []).toEqual([]);

    const completed = harn(root, [
      "agents",
      "lifecycle",
      "done",
      "--reason",
      "verified",
      "--session-id",
      OWNER,
    ]);
    expect(completed.status).toBe(0);
    expect(outputObject(completed)).toMatchObject({
      name_reminted: true,
      suggested_session_name: "[DONE] Agent Hollis - Auth Refactor",
    });
    expect(heartbeat(root)).toMatchObject({
      task_state: "done",
      suggested_session_name: "[DONE] Agent Hollis - Auth Refactor",
    });
    expect(lifecycleEvents(root)[0]?.payload).toMatchObject({ new_state: "done" });
  });

  test("active opens a fresh derived generation after an authoritative terminal", () => {
    const root = makeSandbox();
    expect(harn(root, ["agents", "lifecycle", "done", "--session-id", OWNER]).status).toBe(0);
    const route = resolveLiveEventLedgerRouteV3(root);
    if (route.state !== "v3") throw new Error("expected V3 route");
    const terminalState = readHookProducerStateV3(root, "codex", OWNER);
    if (!terminalState) throw new Error("expected hook producer state");
    const priorGenerationId = terminalState.generation_id;
    expect(
      recordApprovedSessionEndV3({
        coordRoot: root,
        mode: route.mode,
        instance_id: terminalState.instance_id,
        generation_id: priorGenerationId,
        build_id: route.build_id,
        platform: "linux",
        reason: "approved_explicit_end",
        outcome: "succeeded",
        coordination_finalized: true,
      }).state,
    ).toBe("recorded");

    const reopened = harn(root, ["agents", "lifecycle", "active", "--session-id", OWNER]);
    expect(reopened.status).toBe(0);
    expect(outputObject(reopened)).toMatchObject({
      task_state: "active",
      prior_state: null,
      changed: true,
      generation_reopened: true,
      prior_generation_id: priorGenerationId,
      generation_id: expect.stringMatching(/^gen_/),
      name_reminted: false,
    });

    const events = readLedgerV3(root).events.map(({ event }) => event);
    const starts = events.filter((event) => event.event_type === "session.started");
    const terminals = events.filter((event) => event.event_type === "session.ended");
    expect(starts).toHaveLength(2);
    expect(terminals).toHaveLength(1);
    const latestStart = starts.at(-1);
    if (latestStart?.event_type !== "session.started") {
      throw new Error("expected reopened session start");
    }
    const priorTerminal = terminals[0];
    if (priorTerminal?.event_type !== "session.ended") {
      throw new Error("expected prior session terminal");
    }
    if (!("generation_id" in latestStart.scope) || !("generation_id" in priorTerminal.scope)) {
      throw new Error("expected generation-scoped session events");
    }
    const reopenedGenerationId = latestStart.scope.generation_id;
    expect(latestStart).toMatchObject({
      provenance: {
        attestation: "derived",
        confidence: "high",
        attribution: { method: "session_env", state: "verified" },
      },
      payload: {
        resume: { state: "unknown", reason: "approved_lifecycle_reopen" },
      },
    });
    expect(reopenedGenerationId).not.toBe(priorGenerationId);
    expect(priorTerminal.scope.generation_id).toBe(priorGenerationId);
    expect(heartbeat(root)).toMatchObject({
      task_state: "active",
      v3_generation_id: reopenedGenerationId,
    });
    expect(
      harn(root, ["agents", "set-task", "Follow-up review", "--session-id", OWNER]).status,
    ).toBe(0);
  });

  test("a fork cannot end or change the lifecycle of its live fork parent without --force-ancestor", () => {
    const root = makeSandbox();
    const fork = "9c1d2e3f-0000-4000-8000-000000000001";
    writeFileSync(
      path.join(root, ".harnery", ".name-history"),
      `${JSON.stringify({ instance_id: fork, name: "Tammy", kind: "session", source: "pool", forked_from: OWNER, fork: true, ts: "2026-10-07T13:36:35Z" })}\n`,
      { flag: "a" },
    );
    const asFork = (args: string[]): RunResult => {
      const result = spawnSync(process.execPath, [HARN, ...args], {
        cwd: root,
        encoding: "utf8",
        env: cliEnv({
          HARNERY_COORD_ROOT_OVERRIDE: root,
          HARNERY_AGENT_COORD_SESSION_ID: fork,
        }),
      });
      return { stdout: result.stdout ?? "", stderr: result.stderr ?? "", status: result.status };
    };

    const end = asFork(["agents", "end", "--instance-id", OWNER]);
    expect(end.status).toBe(1);
    expect(`${end.stdout}${end.stderr}`).toContain("session_is_fork_ancestor");
    const lifecycle = asFork(["agents", "lifecycle", "done", "--session-id", OWNER]);
    expect(lifecycle.status).toBe(1);
    expect(`${lifecycle.stdout}${lifecycle.stderr}`).toContain("session_is_fork_ancestor");
    expect(lifecycleEvents(root)).toHaveLength(0);

    const forced = asFork([
      "agents",
      "lifecycle",
      "blocked",
      "--reason",
      "operator asked",
      "--session-id",
      OWNER,
      "--force-ancestor",
    ]);
    expect(forced.status).toBe(0);
    expect(lifecycleEvents(root)).toHaveLength(1);
  });

  test("validates blocked reasons and rejects non-human-facing caches", () => {
    const root = makeSandbox();
    const missingReason = harn(root, ["agents", "lifecycle", "blocked", "--session-id", OWNER]);
    expect(outputObject(missingReason).error).toMatchObject({ code: "blocked_reason_required" });

    const cachePath = path.join(root, ".harnery", "active", `${OWNER}.json`);
    writeFileSync(cachePath, JSON.stringify({ ...heartbeat(root), kind: "subagent" }));
    const nonHuman = harn(root, [
      "agents",
      "lifecycle",
      "blocked",
      "--reason",
      "waiting",
      "--session-id",
      OWNER,
    ]);
    expect(nonHuman.status).not.toBe(0);
    expect(outputObject(nonHuman).error).toMatchObject({ code: "lifecycle_not_human_facing" });
  });
});
