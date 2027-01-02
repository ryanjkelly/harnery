import { afterEach, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { removeDir } from "../../../tests/helpers/remove-dir.ts";
import type { CodeChangeWatch } from "../code-identity.ts";
import { installedHarneryBuild } from "../events/v3/runtime-build.ts";
import type { ResourceSnapshot } from "../resources/contract.ts";
import { resourcePaths } from "../resources/storage.ts";
import { writePrivateJsonAtomic } from "../storage/atomic-json.ts";
import {
  SUPERVISOR_ACTIVITY_SCHEMA_VERSION,
  SUPERVISOR_LOG_FEED_SCHEMA_VERSION,
  SUPERVISOR_STATUS_SCHEMA_VERSION,
  type SupervisorActivitySnapshot,
  type SupervisorLogFeed,
  type SupervisorServiceStatusRecord,
  type SupervisorStatus,
} from "./contract.ts";
import { explainSupervisorFinding } from "./explanations.ts";
import { updateSupervisorFindings } from "./findings.ts";
import { updateSupervisorHistory } from "./history.ts";
import { readSupervisorHookHealth } from "./hook-health-storage.ts";
import { collectHookHealth, exactHookEntrypoint } from "./hooks.ts";
import {
  ensureSupervisorRunning,
  requestSupervisorStop,
  runSupervisor,
  spawnSupervisor,
  supervisorReplacePath,
} from "./service.ts";
import {
  collectServiceHealth,
  registerSupervisorConsumer,
  unregisterSupervisorConsumer,
} from "./services.ts";
import { readSupervisorStatus } from "./status.ts";
import { supervisorPaths } from "./storage.ts";
import { buildSupervisorTimeline } from "./timeline.ts";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) removeDir(root);
});

describe("supervisor process identity", () => {
  function fixture(overrides: Partial<SupervisorServiceStatusRecord> = {}): string {
    const root = mkdtempSync(join(tmpdir(), "harn-supervisor-identity-"));
    roots.push(root);
    writePrivateJsonAtomic(supervisorPaths(root).service, {
      ...statusRecord(),
      start_token: "recorded",
      ...overrides,
    });
    return root;
  }

  test("leaves a reused PID untouched and records a durable stop", () => {
    const root = fixture();
    const signals: number[] = [];
    const result = requestSupervisorStop(root, {
      readToken: () => "another-generation",
      probePid: () => true,
      kill: (pid) => signals.push(pid),
    });
    expect(result).toMatchObject({
      running: false,
      generation: "different",
      liveness: "stopped",
      signal_sent: false,
      signal_verdict: "different",
    });
    expect(signals).toEqual([]);
    expect(existsSync(supervisorPaths(root).stop)).toBe(true);
  });

  test("a record without a start token is unknown and blocks another start", async () => {
    const root = fixture({ start_token: undefined });
    const signals: number[] = [];
    const result = requestSupervisorStop(root, {
      readToken: () => "current",
      kill: (pid) => signals.push(pid),
    });
    expect(result).toMatchObject({
      running: false,
      generation: "unknown",
      liveness: "unknown",
      signal_sent: false,
      signal_verdict: "unknown",
    });
    const stop = readFileSync(supervisorPaths(root).stop, "utf8");
    await expect(spawnSupervisor(root)).rejects.toThrow("durable stop request");
    await expect(runSupervisor({ coordRoot: root, maxCycles: 1 })).rejects.toThrow(
      "durable stop request",
    );
    expect(readFileSync(supervisorPaths(root).stop, "utf8")).toBe(stop);
    expect(signals).toEqual([]);
  });

  test("an unreadable token is unknown and never signals", () => {
    const root = fixture();
    const signals: number[] = [];
    const result = requestSupervisorStop(root, {
      readToken: () => {
        throw new Error("probe unavailable");
      },
      probePid: () => true,
      kill: (pid) => signals.push(pid),
    });
    expect(result).toMatchObject({
      generation: "unknown",
      liveness: "unknown",
      signal_sent: false,
      signal_verdict: "unknown",
    });
    expect(signals).toEqual([]);
  });

  test("rechecks a token changed after status and before the signal", () => {
    const root = fixture();
    let reads = 0;
    const signals: number[] = [];
    const result = requestSupervisorStop(root, {
      probePid: () => true,
      readToken: () => {
        reads += 1;
        if (reads > 1) expect(existsSync(supervisorPaths(root).stop)).toBe(true);
        return reads === 1 ? "recorded" : "replacement";
      },
      kill: (pid) => signals.push(pid),
    });
    expect(result.signal_sent).toBe(false);
    expect(result.signal_verdict).toBe(process.platform === "win32" ? "same" : "different");
    expect(reads).toBeGreaterThanOrEqual(2);
    expect(signals).toEqual([]);
  });

  test("sends a verified signal only after writing the durable request", () => {
    const root = fixture();
    const signals: Array<[number, NodeJS.Signals | number]> = [];
    const result = requestSupervisorStop(root, {
      probePid: () => true,
      readToken: () => "recorded",
      kill: (pid, signal) => {
        expect(existsSync(supervisorPaths(root).stop)).toBe(true);
        signals.push([pid, signal]);
      },
    });
    expect(result.signal_verdict).toBe("same");
    expect(result.signal_sent).toBe(process.platform !== "win32");
    expect(signals).toEqual(process.platform === "win32" ? [] : [[process.pid, "SIGTERM"]]);
  });

  test("supervisor stop also writes a durable request for an unknown legacy observer", () => {
    const root = fixture();
    writePrivateJsonAtomic(resourcePaths(root).service, {
      schema_version: 1,
      pid: process.pid,
      host: hostname(),
      state: "running",
      heartbeat_at: new Date().toISOString(),
    });
    const signals: number[] = [];
    const result = requestSupervisorStop(root, {
      readToken: () => null,
      probePid: () => true,
      kill: (pid) => signals.push(pid),
    });
    expect(result.signal_sent).toBe(false);
    expect(existsSync(supervisorPaths(root).stop)).toBe(true);
    expect(existsSync(resourcePaths(root).stop)).toBe(true);
    expect(signals).toEqual([]);
  });

  test("only a clear missing process proves dead when token reads fail", () => {
    const root = fixture();
    for (const code of ["ESRCH", "EPERM", "EIO"]) {
      const status = readSupervisorStatus(root, Date.now(), {
        readToken: () => "recorded",
        probePid: () => {
          throw Object.assign(new Error(code), { code });
        },
      });
      expect(status.generation).toBe("unknown");
      expect(status.liveness).toBe(code === "ESRCH" ? "stopped" : "unknown");
      expect(status.running).toBe(false);
    }
  });

  test("a stale heartbeat does not authorize replacing a live owner", () => {
    const root = fixture({ heartbeat_at: new Date(0).toISOString() });
    expect(readSupervisorStatus(root, Date.now(), { readToken: () => "recorded" })).toMatchObject({
      running: false,
      stale: true,
      liveness: "running",
      generation: "same",
    });
  });

  test("a foreign host is unknown even when its last record says stopped", () => {
    const root = fixture({ host: `${hostname()}-elsewhere`, state: "stopped" });
    expect(readSupervisorStatus(root)).toMatchObject({
      running: false,
      generation: "unknown",
      liveness: "unknown",
    });
  });

  test("a stopped record cannot hide an unverified process during start", async () => {
    const root = fixture({ start_token: undefined, state: "stopped" });
    await expect(spawnSupervisor(root)).rejects.toThrow("durable stop request");
    await expect(runSupervisor({ coordRoot: root, maxCycles: 1 })).rejects.toThrow(
      "durable stop request",
    );
    expect(readSupervisorStatus(root).liveness).toBe("unknown");
  });

  test("a verified local foreground completion can report stopped", () => {
    const root = fixture({ start_token: "recorded", state: "stopped" });
    expect(readSupervisorStatus(root, Date.now(), { readToken: () => "recorded" })).toMatchObject({
      generation: "same",
      liveness: "stopped",
      running: false,
    });
  });

  test("malformed lease ownership is unknown and is never removed", async () => {
    const root = mkdtempSync(join(tmpdir(), "harn-supervisor-malformed-lease-"));
    roots.push(root);
    const paths = supervisorPaths(root);
    writePrivateJsonAtomic(paths.lease, { pid: -99999999, host: hostname(), nonce: "invalid" });
    const before = readFileSync(paths.lease, "utf8");
    await expect(spawnSupervisor(root)).rejects.toThrow("durable stop request");
    await expect(runSupervisor({ coordRoot: root, maxCycles: 1 })).rejects.toThrow(
      "durable stop request",
    );
    expect(readFileSync(paths.lease, "utf8")).toBe(before);
  });

  test("startup never signals an unverified legacy observer or removes a durable request", async () => {
    const root = mkdtempSync(join(tmpdir(), "harn-supervisor-legacy-"));
    roots.push(root);
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      stdio: "ignore",
    });
    try {
      if (!child.pid) throw new Error("child did not start");
      writePrivateJsonAtomic(resourcePaths(root).service, {
        schema_version: 1,
        pid: child.pid,
        host: hostname(),
        state: "running",
        heartbeat_at: new Date().toISOString(),
      });
      writePrivateJsonAtomic(supervisorPaths(root).stop, { retained: true });
      const stop = readFileSync(supervisorPaths(root).stop, "utf8");
      await expect(spawnSupervisor(root)).rejects.toThrow(
        "legacy resource observer has not stopped",
      );
      expect(child.exitCode).toBeNull();
      expect(process.kill(child.pid, 0)).toBe(true);
      expect(existsSync(resourcePaths(root).stop)).toBe(true);
      expect(readFileSync(supervisorPaths(root).stop, "utf8")).toBe(stop);
    } finally {
      child.kill("SIGTERM");
      await new Promise<void>((done) => child.once("exit", () => done()));
    }
  });

  test("an unknown lease blocks the daemon and launcher without removing its stop request", async () => {
    const root = mkdtempSync(join(tmpdir(), "harn-supervisor-lease-"));
    roots.push(root);
    const paths = supervisorPaths(root);
    writePrivateJsonAtomic(paths.lease, {
      pid: process.pid,
      host: hostname(),
      nonce: "owner",
      created_at: new Date().toISOString(),
    });
    writePrivateJsonAtomic(paths.stop, { retained: true });
    const lease = readFileSync(paths.lease, "utf8");
    const stop = readFileSync(paths.stop, "utf8");
    await expect(runSupervisor({ coordRoot: root, maxCycles: 1 })).rejects.toThrow(
      "durable stop request",
    );
    await expect(spawnSupervisor(root)).rejects.toThrow("durable stop request");
    expect(readFileSync(paths.lease, "utf8")).toBe(lease);
    expect(readFileSync(paths.stop, "utf8")).toBe(stop);
  });

  test("missing build evidence is unknown and different builds require restart", () => {
    const root = fixture();
    expect(readSupervisorStatus(root)).toMatchObject({
      running_build: null,
      restart_needed: true,
      build_status: "running build unknown; restart needed",
    });
    const installed = installedHarneryBuild();
    writePrivateJsonAtomic(supervisorPaths(root).service, {
      ...statusRecord(),
      running_build: installed,
    });
    expect(readSupervisorStatus(root)).toMatchObject({
      running_build: installed,
      installed_build: installed,
      restart_needed: false,
      build_status: "current",
    });
    writePrivateJsonAtomic(supervisorPaths(root).service, {
      ...statusRecord(),
      running_build: { ...installed, revision: "other-build" },
    });
    expect(readSupervisorStatus(root)).toMatchObject({
      restart_needed: true,
      build_status: "restart needed",
    });
  });
});

describe("local supervisor collectors", () => {
  test("labels machine contention apart from attribution and diagnostic findings", () => {
    const resource = resourceAt(Date.now());
    resource.collector_cpu_ms = 80;
    resource.pressure = {
      state: "supported",
      cpu: { avg10: 1, avg60: 1, avg300: 1 },
      memory: { avg10: 1, avg60: 1, avg300: 1 },
      io: { avg10: 1, avg60: 1, avg300: 1 },
      memory_full: { avg10: 95, avg60: 40, avg300: 10 },
      io_full: { avg10: 0, avg60: 0, avg300: 0 },
    };
    resource.oom = {
      state: "supported",
      total_kills: 6,
      kills_since_last_sample: 1,
      last_kill_age_ms: 1_000,
    };
    resource.disks = [
      {
        path: "/",
        state: "supported",
        total_bytes: 100 * 1_024 ** 3,
        available_bytes: 1_024 ** 3 * 0.5,
        used_percent: 99,
      },
    ];
    resource.groups = [resourceGroup("agent-Big", 3 * 1_024 ** 3)];
    resource.processes = [
      {
        pid: 42,
        ppid: 1,
        start_id: "42:100",
        state: "S",
        name: "bun",
        command: "bun run build",
        cpu_percent: 5,
        rss_bytes: 2 * 1_024 ** 3,
        age_seconds: 30,
        owner_kind: "agent",
        owner_id: "agent-Big",
        owner_root_pid: 42,
      },
    ];
    const active = updateSupervisorFindings({
      resource,
      services: [{ id: "supervisor", state: "stale", heartbeat_at: resource.sampled_at }],
      hooks: [],
      history: updateSupervisorHistory(undefined, resource).history,
      logFeed: { ...emptyFeed(), unavailable_families: 1 },
    }).active;
    const classes = new Map(active.map((entry) => [entry.finding_kind, entry.finding_class]));
    expect(classes.get("machine.memory-full-stall")).toBe("contention");
    expect(classes.get("machine.oom-kill")).toBe("contention");
    expect(classes.get("machine.disk-space")).toBe("contention");
    expect(classes.get("process.memory-pressure")).toBe("attribution");
    expect(classes.get("group.memory-pressure")).toBe("attribution");
    expect(classes.get("service.stale")).toBe("attribution");
    expect(classes.get("supervisor.collector-overhead")).toBe("diagnostic");
    expect(classes.get("source.capability-degraded")).toBe("diagnostic");
    // No finding may carry a class outside the frozen set.
    for (const entry of active)
      expect(["contention", "attribution", "diagnostic"]).toContain(entry.finding_class);
  });

  test("reports severe full stalls even with ample available RAM and a low one-minute average", () => {
    const resource = resourceAt(Date.now());
    resource.machine.memory_available_bytes = 8 * 2 ** 30;
    resource.machine.memory_percent = 50;
    resource.pressure = {
      state: "supported",
      cpu: null,
      memory: { avg10: 75, avg60: 4, avg300: 1 },
      io: null,
      memory_full: { avg10: 70, avg60: 3, avg300: 1 },
      io_full: null,
    };
    const input = {
      resource,
      services: [],
      hooks: [],
      history: updateSupervisorHistory(undefined, resource).history,
      logFeed: emptyFeed(),
    };
    expect(updateSupervisorFindings(input).active).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          finding_kind: "machine.memory-full-stall",
          severity: "critical",
          summary: expect.stringContaining("rising"),
        }),
      ]),
    );
    resource.pressure.memory_full = { avg10: 30, avg60: 15, avg300: 5 };
    expect(updateSupervisorFindings(input).active).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ finding_kind: "machine.memory-full-stall", severity: "warning" }),
      ]),
    );
    resource.pressure.memory_full = { avg10: 30, avg60: 45, avg300: 55 };
    expect(
      updateSupervisorFindings(input).active.some(
        (entry) => entry.finding_kind === "machine.memory-full-stall",
      ),
    ).toBe(false);
  });

  test("keeps a new OOM incident visible for one minute but never alerts on historic kills", () => {
    const resource = resourceAt(Date.now());
    resource.oom = {
      state: "supported",
      total_kills: 12,
      kills_since_last_sample: null,
      last_kill_age_ms: null,
    };
    const input = {
      resource,
      services: [],
      hooks: [],
      history: updateSupervisorHistory(undefined, resource).history,
      logFeed: emptyFeed(),
    };
    const finding = () =>
      updateSupervisorFindings(input).active.find(
        (entry) => entry.finding_kind === "machine.oom-kill",
      );
    expect(finding()).toBeUndefined();
    resource.oom = {
      state: "supported",
      total_kills: 13,
      kills_since_last_sample: 1,
      last_kill_age_ms: 0,
    };
    expect(finding()?.severity).toBe("critical");
    resource.oom.kills_since_last_sample = 0;
    resource.oom.last_kill_age_ms = 10_000;
    expect(finding()?.severity).toBe("critical");
    resource.oom.last_kill_age_ms = 60_001;
    expect(finding()).toBeUndefined();
    resource.oom.state = "error";
    resource.oom.last_kill_age_ms = 0;
    expect(finding()).toBeUndefined();
  });

  test("reports low disk capacity and sustained PSI with replayable findings", () => {
    const resource = resourceAt(Date.now());
    resource.disks = [
      {
        path: "/workspace",
        state: "supported",
        total_bytes: 100 * 2 ** 30,
        available_bytes: 0.5 * 2 ** 30,
        used_percent: 99.5,
      },
    ];
    resource.pressure = {
      state: "partial",
      cpu: null,
      memory: { avg10: 1, avg60: 12, avg300: 8 },
      io: null,
      memory_full: null,
      io_full: null,
    };
    const input = {
      resource,
      services: [],
      hooks: [],
      history: updateSupervisorHistory(undefined, resource).history,
      logFeed: emptyFeed(),
    };
    const findings = updateSupervisorFindings(input);
    expect(findings.active).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          finding_kind: "machine.disk-space",
          severity: "critical",
          scope_id: "/workspace",
        }),
        expect.objectContaining({ finding_kind: "machine.memory-stall", severity: "critical" }),
      ]),
    );
    resource.disks[0]!.state = "error";
    resource.pressure.state = "unsupported";
    const next = updateSupervisorFindings({ ...input, previous: findings });
    expect(
      next.active.some((f) =>
        ["machine.disk-space", "machine.memory-stall"].includes(f.finding_kind),
      ),
    ).toBe(false);
  });

  test("keeps Windows host pressure separate and expires old host measurements", () => {
    const resource = resourceAt(Date.now());
    resource.namespace = "wsl";
    resource.host = {
      platform: "win32",
      sampled_at: resource.sampled_at,
      state: "supported",
      disks: [],
      machine: { ...resource.machine, memory_percent: 95 },
    };
    const input = {
      resource,
      services: [],
      hooks: [],
      history: updateSupervisorHistory(undefined, resource).history,
      logFeed: emptyFeed(),
    };
    expect(updateSupervisorFindings(input).active).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          finding_kind: "machine.host-memory-pressure",
          scope_id: "windows-host",
          severity: "info",
          summary: expect.stringContaining("capacity in use, not contention"),
        }),
      ]),
    );
    resource.host.sampled_at = new Date(Date.parse(resource.sampled_at) + 1_000).toISOString();
    resource.sample_duration_ms = 1_500;
    expect(
      updateSupervisorFindings(input).active.some(
        (f) => f.finding_kind === "machine.host-memory-pressure",
      ),
    ).toBe(true);
    resource.host.sampled_at = new Date(Date.parse(resource.sampled_at) - 31_000).toISOString();
    resource.sample_duration_ms = 1;
    expect(
      updateSupervisorFindings(input).active.some(
        (f) => f.finding_kind === "machine.host-memory-pressure",
      ),
    ).toBe(false);
  });

  test("bounds 15-minute history at 90 ten-second points", () => {
    let history = updateSupervisorHistory(undefined, resourceAt(0)).history;
    expect(history.points).toHaveLength(1);
    expect(updateSupervisorHistory(history, resourceAt(5_000)).changed).toBe(false);
    for (let index = 1; index <= 100; index += 1) {
      history = updateSupervisorHistory(history, resourceAt(index * 10_000)).history;
    }
    expect(history.points).toHaveLength(90);
    expect(history.points[0]?.sampled_at).toBe(new Date(110_000).toISOString());
  });

  test("stores one-minute load with machine history and leaves unsupported load unknown", () => {
    const resource = resourceAt(0);
    resource.machine.load_average = [3.25, 2.5, 1.5];
    expect(
      updateSupervisorHistory(undefined, resource).history.points[0]?.machine.load_average_1,
    ).toBe(3.25);
    resource.machine.load_average = null;
    expect(
      updateSupervisorHistory(undefined, resource).history.points[0]?.machine.load_average_1,
    ).toBeNull();
  });

  test("stores the stall and swap readings the pressure trend follows", () => {
    const resource = resourceAt(0);
    resource.pressure = {
      state: "supported",
      cpu: { avg10: 5, avg60: 4, avg300: 3 },
      memory: { avg10: 0, avg60: 0, avg300: 0 },
      io: { avg10: 12, avg60: 8, avg300: 4 },
      memory_full: { avg10: 7, avg60: 2, avg300: 1 },
      io_full: { avg10: 11, avg60: 6, avg300: 3 },
    };
    resource.vmstat = {
      state: "supported",
      swap_in_bytes_per_second: 0,
      swap_out_bytes_per_second: 2_048,
      direct_reclaim_pages_per_second: 0,
      major_faults_per_second: 0,
      counters_reset: false,
    };
    expect(updateSupervisorHistory(undefined, resource).history.points[0]?.pressure).toEqual({
      memory_full_avg10: 7,
      io_full_avg10: 11,
      cpu_some_avg60: 4,
      cpu_runnable_per_processor: null,
      swap_out_bytes_per_second: 2_048,
    });
    // An unsupported sampler is a gap, not a calm reading.
    const bare = resourceAt(0);
    expect(updateSupervisorHistory(undefined, bare).history.points[0]?.pressure).toEqual({
      memory_full_avg10: null,
      io_full_avg10: null,
      cpu_some_avg60: null,
      cpu_runnable_per_processor: null,
      swap_out_bytes_per_second: null,
    });
  });

  test("labels hooks only after agent ownership and an exact entrypoint agree", () => {
    const resource = resourceAt(Date.now());
    resource.processes = [
      {
        pid: 10,
        ppid: 1,
        start_id: "10:1",
        state: "S",
        name: "agent-hook",
        command: "/package/bin/agent-hook session-start",
        cpu_percent: 0,
        rss_bytes: 1_024,
        age_seconds: 121,
        owner_kind: "agent",
        owner_id: "agent-a",
        owner_root_pid: 10,
      },
      {
        pid: 11,
        ppid: 1,
        start_id: "11:1",
        state: "S",
        name: "agent-hook",
        command: "/package/bin/agent-hook session-start",
        cpu_percent: 0,
        rss_bytes: 1_024,
        age_seconds: 121,
        owner_kind: "unattributed",
        owner_id: null,
        owner_root_pid: null,
      },
    ];
    expect(exactHookEntrypoint("bun", "bun /package/bin/agent-hook stop")).toBe(true);
    expect(exactHookEntrypoint("bun", "bun hook-worker.ts")).toBe(false);
    expect(collectHookHealth(resource)).toMatchObject([
      { pid: 10, owner_id: "agent-a", long_running: true },
    ]);
  });

  test("opens and resolves bounded deterministic findings", () => {
    const pressured = resourceAt(Date.now());
    pressured.machine.memory_percent = 90;
    const history = updateSupervisorHistory(undefined, pressured).history;
    const first = updateSupervisorFindings({
      resource: pressured,
      services: [],
      hooks: [],
      history,
      logFeed: emptyFeed(),
      now: new Date(pressured.sampled_at),
    });
    const active = first.active.find((entry) => entry.finding_kind === "machine.memory-pressure");
    expect(active).toBeDefined();
    if (!active) throw new Error("expected machine memory finding");
    const rebuilt = updateSupervisorFindings({
      resource: pressured,
      services: [],
      hooks: [],
      history,
      logFeed: emptyFeed(),
      now: new Date(pressured.sampled_at),
    });
    expect(rebuilt.active[0]?.id).toBe(active.id);
    const recovered = resourceAt(Date.parse(pressured.sampled_at) + 10_000);
    recovered.machine.memory_percent = 20;
    const second = updateSupervisorFindings({
      previous: first,
      resource: recovered,
      services: [],
      hooks: [],
      history: updateSupervisorHistory(history, recovered).history,
      logFeed: emptyFeed(),
      now: new Date(recovered.sampled_at),
    });
    expect(second.active.some((entry) => entry.finding_kind === "machine.memory-pressure")).toBe(
      false,
    );
    expect(
      second.transitions.some(
        (entry) => entry.finding_kind === "machine.memory-pressure" && entry.state === "resolved",
      ),
    ).toBe(true);
    const pressuredAgain = resourceAt(Date.parse(recovered.sampled_at) + 10_000);
    pressuredAgain.machine.memory_percent = 91;
    const reopened = updateSupervisorFindings({
      previous: second,
      resource: pressuredAgain,
      services: [],
      hooks: [],
      history: updateSupervisorHistory(history, pressuredAgain).history,
      logFeed: emptyFeed(),
      now: new Date(pressuredAgain.sampled_at),
    });
    const reopenedFinding = reopened.active.find(
      (entry) => entry.finding_kind === "machine.memory-pressure",
    );
    expect(reopenedFinding?.fingerprint).toBe(active.fingerprint);
    expect(reopenedFinding?.id).toBe(active.id);
    expect(reopenedFinding?.occurrence_count).toBe(2);
    expect(reopenedFinding?.peak_observed_value).toBe(91);
    const afterGap = resourceAt(Date.parse(recovered.sampled_at) + 6 * 60_000);
    afterGap.machine.memory_percent = 92;
    const newEpisode = updateSupervisorFindings({
      previous: second,
      resource: afterGap,
      services: [],
      hooks: [],
      history: updateSupervisorHistory(history, afterGap).history,
      logFeed: emptyFeed(),
      now: new Date(afterGap.sampled_at),
    }).active.find((entry) => entry.finding_kind === "machine.memory-pressure");
    expect(newEpisode?.id).not.toBe(active.id);
    expect(newEpisode?.occurrence_count).toBe(1);
    expect(second.transitions.length).toBeLessThanOrEqual(100);
  });

  test("adds validated ownership and raises idle memory growth above active work", () => {
    const baseline = resourceAt(Date.parse("2026-08-30T12:00:00.000Z"));
    baseline.groups = [resourceGroup("agent-a", 512 * 1_024 ** 2)];
    const firstHistory = updateSupervisorHistory(undefined, baseline).history;
    const current = resourceAt(Date.parse("2026-08-30T12:02:00.000Z"));
    current.groups = [resourceGroup("agent-a", 1_024 * 1_024 ** 2)];
    const history = updateSupervisorHistory(firstHistory, current).history;
    const shared = {
      resource: current,
      services: [],
      hooks: [],
      history,
      logFeed: emptyFeed(),
      now: new Date(current.sampled_at),
    };
    const active = updateSupervisorFindings({
      ...shared,
      activity: activityAt("agent-a", "working", "active", current.sampled_at),
    }).active.find((entry) => entry.finding_kind === "resource.memory-growth");
    const idle = updateSupervisorFindings({
      ...shared,
      activity: activityAt("agent-a", "idle", "active", current.sampled_at),
    }).active.find((entry) => entry.finding_kind === "resource.memory-growth");
    expect(active).toMatchObject({
      severity: "warning",
      scope_id: "agent-a",
      attribution: { state: "attributed", owner_kind: "agent", owner_id: "agent-a" },
      workload_context: { relationship: "active-work", declared_activity: "working" },
    });
    expect(idle).toMatchObject({
      severity: "critical",
      workload_context: { relationship: "unexpected-idle-growth", declared_activity: "idle" },
    });
    expect(idle?.evidence).toHaveLength(2);
  });

  test("keeps explicit unattributed evidence on large processes", () => {
    const resource = resourceAt(Date.parse("2026-08-30T12:00:00.000Z"));
    resource.processes = [
      {
        pid: 70,
        ppid: 1,
        start_id: "70:700",
        state: "S",
        name: "node",
        command: "node worker.js",
        cpu_percent: 1,
        rss_bytes: 2 * 1_024 ** 3,
        age_seconds: 300,
        owner_kind: "unattributed",
        owner_id: null,
        owner_root_pid: null,
      },
    ];
    const finding = updateSupervisorFindings({
      resource,
      services: [],
      hooks: [],
      history: updateSupervisorHistory(undefined, resource).history,
      logFeed: emptyFeed(),
      now: new Date(resource.sampled_at),
    }).active.find((entry) => entry.finding_kind === "process.memory-pressure");
    expect(finding).toMatchObject({
      attribution: { state: "unattributed", reason_code: "no-validated-process-anchor" },
      primary_source: { record_id: "70:700" },
    });
  });

  test("replays the frozen memory-growth scenario with stable identity", () => {
    const fixture = JSON.parse(
      readFileSync(
        join(import.meta.dir, "../../../tests/fixtures/diagnostics/source-scenarios.json"),
        "utf8",
      ),
    ) as {
      scenarios: Array<{
        id: string;
        resources?: Array<{ observed_at: string; group_id: string; rss_bytes: number }>;
        expected: { finding_kind?: string };
      }>;
    };
    const scenario = fixture.scenarios.find((entry) => entry.id === "cache-rebuild-identity");
    expect(scenario?.resources).toHaveLength(2);
    const [baseline, current] = scenario!.resources!;
    const firstResource = resourceAt(Date.parse(baseline!.observed_at));
    firstResource.groups = [resourceGroup(baseline!.group_id, baseline!.rss_bytes)];
    const firstHistory = updateSupervisorHistory(undefined, firstResource).history;
    const currentResource = resourceAt(Date.parse(current!.observed_at));
    currentResource.groups = [resourceGroup(current!.group_id, current!.rss_bytes)];
    const history = updateSupervisorHistory(firstHistory, currentResource).history;
    const input = {
      resource: currentResource,
      services: [],
      hooks: [],
      history,
      logFeed: emptyFeed(),
      now: new Date(current!.observed_at),
    };
    const first = updateSupervisorFindings(input);
    const rebuilt = updateSupervisorFindings(input);
    const finding = first.active.find((entry) => entry.finding_kind === "resource.memory-growth");
    expect(finding).toBeDefined();
    expect(rebuilt.active.find((entry) => entry.fingerprint === finding!.fingerprint)?.id).toBe(
      finding?.id,
    );
  });

  test("separates observed, related, possible, and degraded-capability evidence", () => {
    const resource = resourceAt(Date.parse("2026-08-30T12:05:00.000Z"));
    resource.machine.memory_percent = 90;
    const finding = updateSupervisorFindings({
      resource,
      services: [],
      hooks: [],
      history: updateSupervisorHistory(undefined, resource).history,
      logFeed: emptyFeed(),
      now: new Date(resource.sampled_at),
    }).active.find((entry) => entry.finding_kind === "machine.memory-pressure");
    expect(finding).toBeDefined();
    if (!finding) throw new Error("expected memory finding");
    const degraded = {
      source_kind: "resource.process-io",
      state: "unsupported" as const,
      reason_code: "platform-sampler-unavailable",
    };
    const withCapability = { ...finding, capabilities: [...finding.capabilities, degraded] };
    const relatedSource = {
      id: "v3:evt_17",
      source_kind: "coordination.v3",
      source_id: "event-warning-17",
      record_id: "evt_17",
      observed_at: resource.sampled_at,
      capability: "supported" as const,
    };
    const timeline = buildSupervisorTimeline(withCapability, [relatedSource]);
    expect(timeline.entries.some((entry) => entry.relation === "observed")).toBe(true);
    expect(timeline.entries.some((entry) => entry.relation === "related")).toBe(true);
    expect(timeline.entries.some((entry) => entry.relation === "capability")).toBe(true);
    expect(JSON.stringify(timeline)).not.toContain("payload");
    const explanation = explainSupervisorFinding(withCapability);
    expect(explanation.observed.length).toBeGreaterThan(0);
    expect(explanation.possible.length).toBeGreaterThan(0);
    expect(explanation.missing_capabilities).toContainEqual(degraded);
  });

  test("keeps only process-start-validated dashboard consumers", () => {
    const root = mkdtempSync(join(tmpdir(), "harn-supervisor-consumer-"));
    roots.push(root);
    registerSupervisorConsumer(root, { id: "dashboard", pid: process.pid });
    const health = collectServiceHealth(root, statusRecord());
    expect(health.consumers).toHaveLength(1);
    expect(health.services.find((entry) => entry.id === "dashboard")?.state).toBe("running");
    unregisterSupervisorConsumer(root, "dashboard");
    expect(collectServiceHealth(root, statusRecord()).consumers).toHaveLength(0);
  });

  test("exits after the configured idle grace without live consumers or agents", async () => {
    const root = mkdtempSync(join(tmpdir(), "harn-supervisor-idle-"));
    roots.push(root);
    let nowMs = Date.parse("2026-08-30T12:00:00.000Z");
    const result = await runSupervisor({
      coordRoot: root,
      intervalMs: 500,
      idleExitMs: 5_000,
      now: () => new Date(nowMs),
      wait: async (milliseconds) => {
        nowMs += milliseconds;
      },
    });
    expect(result.state).toBe("stopped");
    expect(result.running_build).toEqual(installedHarneryBuild());
    expect(result.cycle_count).toBeGreaterThan(1);
    expect(Date.parse(result.stopped_at ?? "")).toBeGreaterThanOrEqual(
      Date.parse(result.started_at) + 5_000,
    );
    const coordination = JSON.parse(
      readFileSync(supervisorPaths(root).coordination_health, "utf8"),
    ) as { capability?: { source_kind?: string }; recent_events?: unknown[] };
    expect(coordination.capability?.source_kind).toBe("coordination.v3.references");
    expect(Array.isArray(coordination.recent_events)).toBe(true);
    expect(readSupervisorHookHealth(root)).toMatchObject({
      schema_version: 1,
      capability: {
        source_kind: "hook.terminal-log",
        state: "supported",
      },
      source_record_count: 0,
    });
  });
});

function statusRecord(): SupervisorServiceStatusRecord {
  const now = new Date().toISOString();
  return {
    schema_version: SUPERVISOR_STATUS_SCHEMA_VERSION,
    pid: process.pid,
    host: hostname(),
    nonce: "test",
    state: "running",
    started_at: now,
    heartbeat_at: now,
    interval_ms: 2_000,
    keep_alive: false,
    idle_exit_ms: 120_000,
    cycle_count: 1,
  };
}

function resourceAt(nowMs: number): ResourceSnapshot {
  return {
    schema_version: 2,
    sampled_at: new Date(nowMs).toISOString(),
    interval_ms: 2_000,
    sample_duration_ms: 4,
    collector_cpu_ms: 4,
    platform: "linux",
    namespace: "host",
    support: { state: "supported", sampler: "procfs" },
    machine: {
      cpu_percent: 10,
      cpu_logical_count: 8,
      load_average: [0.1, 0.1, 0.1],
      memory_total_bytes: 16 * 1_024 ** 3,
      memory_available_bytes: 12 * 1_024 ** 3,
      memory_used_bytes: 4 * 1_024 ** 3,
      memory_percent: 25,
      swap_total_bytes: 8 * 1_024 ** 3,
      swap_used_bytes: 0,
      process_count: 20,
    },
    groups: [],
    processes: [],
    visible_process_count: 0,
    omitted_process_count: 20,
    unattributed_process_count: 0,
  };
}

function emptyFeed(): SupervisorLogFeed {
  return {
    schema_version: SUPERVISOR_LOG_FEED_SCHEMA_VERSION,
    captured_at: new Date().toISOString(),
    sequence: 1,
    lanes: [],
    total_records: 0,
    unavailable_families: 0,
  };
}

function resourceGroup(id: string, rssBytes: number): ResourceSnapshot["groups"][number] {
  return {
    kind: "agent",
    id,
    process_count: 1,
    cpu_percent: 1,
    rss_bytes: rssBytes,
    root_pids: [42],
  };
}

function activityAt(
  id: string,
  declaredActivity: "working" | "needs_input" | "idle" | "unknown",
  taskState: "active" | "blocked" | "done",
  observedAt: string,
): SupervisorActivitySnapshot {
  const source = {
    id: `src-${id}`,
    source_kind: "coordination.activity-projection",
    source_id: `inst-${id}:gen-test`,
    observed_at: observedAt,
    schema_version: SUPERVISOR_ACTIVITY_SCHEMA_VERSION,
    capability: "supported" as const,
  };
  return {
    schema_version: SUPERVISOR_ACTIVITY_SCHEMA_VERSION,
    observed_at: observedAt,
    max_entries: 64,
    omitted_entry_count: 0,
    capability: { source_kind: "coordination.activity-projection", state: "supported" },
    entries: [
      {
        scope_kind: "agent",
        scope_id: id,
        session_id: `session-${id}`,
        declared_activity: declaredActivity,
        task_state: taskState,
        observed_at: observedAt,
        source,
      },
    ],
  };
}

describe("supervisor code changes", () => {
  function changingWatch(confirmOnPoll: number): CodeChangeWatch {
    let polls = 0;
    const change = { from: "1.0.0@old", to: "1.0.0@new" };
    return {
      initial: { id: "1.0.0@old", root: "/pkg" },
      poll() {
        polls += 1;
        return polls >= confirmOnPoll ? change : null;
      },
      checkNow: () => change,
    };
  }

  test("exits on a confirmed code change, releases its lease, then relaunches", async () => {
    const root = mkdtempSync(join(tmpdir(), "harn-supervisor-code-"));
    roots.push(root);
    let nowMs = Date.parse("2026-08-30T12:00:00.000Z");
    const leaseHeld: boolean[] = [];
    const result = await runSupervisor({
      coordRoot: root,
      intervalMs: 500,
      keepAlive: true,
      maxCycles: 20,
      now: () => new Date(nowMs),
      wait: async (milliseconds) => {
        nowMs += milliseconds;
      },
      codeWatch: changingWatch(2),
      async relaunch() {
        leaseHeld.push(existsSync(supervisorPaths(root).lease));
      },
    });
    expect(result.state).toBe("stopped");
    expect(result.exit_reason).toBe("code_changed");
    expect(result.cycle_count).toBe(1);
    expect(result.code).toEqual({ id: "1.0.0@old", root: "/pkg" });
    expect(leaseHeld).toEqual([false]);
    expect(readSupervisorStatus(root).liveness).toBe("stopped");
  });

  test("a stop request never relaunches", async () => {
    const root = mkdtempSync(join(tmpdir(), "harn-supervisor-code-stop-"));
    roots.push(root);
    let relaunched = false;
    const result = await runSupervisor({
      coordRoot: root,
      intervalMs: 500,
      keepAlive: true,
      maxCycles: 20,
      wait: async () => {
        writePrivateJsonAtomic(supervisorPaths(root).stop, { requested_at: "x" });
      },
      codeWatch: changingWatch(Number.POSITIVE_INFINITY),
      async relaunch() {
        relaunched = true;
      },
    });
    expect(result.exit_reason).toBeUndefined();
    expect(relaunched).toBe(false);
  });

  const oldCode = { id: "1.0.0@old", root: "/pkg" };
  const newCode = { id: "1.0.0@new", root: "/pkg" };

  function liveStatus(
    code: { id: string | null; root: string } | undefined,
    extra: Partial<SupervisorServiceStatusRecord> = {},
  ): SupervisorStatus {
    return {
      running: true,
      stale: false,
      generation: "same",
      liveness: "running",
      running_build: null,
      installed_build: { version: "1.0.0", revision: "x" },
      restart_needed: false,
      build_status: "current",
      record: { ...statusRecord(), nonce: "old-generation", ...(code ? { code } : {}), ...extra },
      status_path: "/s",
      snapshot_path: "/p",
    };
  }
  const stoppedStatus = (): SupervisorStatus => ({
    ...liveStatus(undefined),
    running: false,
    liveness: "stopped",
    record: undefined,
  });

  function tempRoot(): string {
    const root = mkdtempSync(join(tmpdir(), "harn-supervisor-replace-"));
    roots.push(root);
    return root;
  }

  test("ensure never restarts an explicitly stopped supervisor, and starts others honoring stops (F1)", async () => {
    const root = tempRoot();
    const starts: unknown[] = [];
    const ensure = () =>
      ensureSupervisorRunning(root, {
        readStatus: () => stoppedStatus(),
        start: async (_root, options) => {
          starts.push(options);
          return liveStatus(newCode);
        },
        currentCode: () => newCode,
        wait: async () => {},
        replacementTimeoutMs: 0,
      });
    // An ordinary stopped service with no stop request starts, honoring stops.
    expect((await ensure()).state).toBe("started");
    expect(starts).toEqual([{ honorStop: true }]);
    // After `supervisor stop`, web up and workflow admission leave it stopped.
    requestSupervisorStop(root);
    const stopped = await ensure();
    expect(stopped.state).toBe("unavailable");
    expect(starts).toHaveLength(1);
    expect(existsSync(supervisorPaths(root).stop)).toBe(true);
  });

  test("ensure leaves current and foreign supervisors alone", async () => {
    const root = tempRoot();
    let starts = 0;
    const ensure = (status: SupervisorStatus) =>
      ensureSupervisorRunning(root, {
        readStatus: () => status,
        start: async () => {
          starts += 1;
          return status;
        },
        currentCode: () => newCode,
        wait: async () => {},
        replacementTimeoutMs: 0,
      });
    expect((await ensure(liveStatus(newCode))).state).toBe("running");
    expect((await ensure(liveStatus(oldCode, { host: `${hostname()}-elsewhere` }))).state).toBe(
      "running",
    );
    expect(starts).toBe(0);
  });

  test("a stop already pending on a stale supervisor is honored, not overwritten (F7)", async () => {
    const root = tempRoot();
    // On Windows a stop sends no signal, so the supervisor still runs a cycle.
    requestSupervisorStop(root);
    const before = readFileSync(supervisorPaths(root).stop, "utf8");
    let starts = 0;
    const result = await ensureSupervisorRunning(root, {
      readStatus: () => liveStatus(oldCode),
      start: async () => {
        starts += 1;
        return liveStatus(newCode);
      },
      currentCode: () => newCode,
      wait: async () => {},
      replacementTimeoutMs: 5_000,
    });
    expect(result.state).toBe("running");
    expect(starts).toBe(0);
    expect(readFileSync(supervisorPaths(root).stop, "utf8")).toBe(before);
    expect(existsSync(supervisorReplacePath(root))).toBe(false);
  });

  test("a live supervisor from before code identities is never replaced or touched (F9)", async () => {
    const root = tempRoot();
    let starts = 0;
    const result = await ensureSupervisorRunning(root, {
      readStatus: () => liveStatus(undefined),
      start: async () => {
        starts += 1;
        return liveStatus(newCode);
      },
      currentCode: () => newCode,
      wait: async () => {},
      replacementTimeoutMs: 5_000,
    });
    expect(result.state).toBe("running");
    expect(starts).toBe(0);
    expect(existsSync(supervisorPaths(root).stop)).toBe(false);
    expect(existsSync(supervisorReplacePath(root))).toBe(false);
  });

  test("a stop issued while a supervisor hands over wins (F2)", async () => {
    const root = tempRoot();
    let current = liveStatus(oldCode);
    let starts = 0;
    const result = await ensureSupervisorRunning(root, {
      readStatus: () => current,
      start: async () => {
        starts += 1;
        return current;
      },
      currentCode: () => newCode,
      wait: async () => {
        requestSupervisorStop(root);
        current = stoppedStatus();
      },
      replacementTimeoutMs: 5_000,
    });
    expect(result.state).toBe("unavailable");
    expect(starts).toBe(0);
    // The request went to its own file, never the stop request.
    expect(JSON.parse(readFileSync(supervisorReplacePath(root), "utf8")).target_nonce).toBe(
      "old-generation",
    );
    expect(existsSync(supervisorPaths(root).stop)).toBe(true);
  });

  test("an automatic start never deletes a stop landing as it takes the lease (F10)", async () => {
    const root = tempRoot();
    await expect(
      runSupervisor({
        coordRoot: root,
        honorStop: true,
        maxCycles: 1,
        codeWatch: changingWatch(Number.POSITIVE_INFINITY),
        // The operator stops it between the startup check and the lease.
        beforeLease: () => {
          requestSupervisorStop(root);
        },
      }),
    ).rejects.toThrow("pending stop request");
    expect(existsSync(supervisorPaths(root).stop)).toBe(true);
    // The lease was released: an explicit start runs and clears the request.
    const explicit = await runSupervisor({
      coordRoot: root,
      maxCycles: 1,
      codeWatch: changingWatch(Number.POSITIVE_INFINITY),
    });
    expect(explicit.state).toBe("stopped");
    expect(existsSync(supervisorPaths(root).stop)).toBe(false);
  });

  test("an automatic start keeps a pending stop request (F2)", async () => {
    const root = tempRoot();
    writePrivateJsonAtomic(supervisorPaths(root).stop, { requested_at: "x" });
    await expect(
      runSupervisor({
        coordRoot: root,
        honorStop: true,
        maxCycles: 1,
        codeWatch: changingWatch(Number.POSITIVE_INFINITY),
      }),
    ).rejects.toThrow("pending stop request");
    expect(existsSync(supervisorPaths(root).stop)).toBe(true);
  });

  test("exits on a replacement request for its own generation only, then relaunches", async () => {
    const root = tempRoot();
    let waits = 0;
    let relaunched = false;
    const result = await runSupervisor({
      coordRoot: root,
      intervalMs: 500,
      keepAlive: true,
      maxCycles: 20,
      wait: async () => {
        waits += 1;
        const nonce = (
          JSON.parse(readFileSync(supervisorPaths(root).service, "utf8")) as { nonce: string }
        ).nonce;
        writePrivateJsonAtomic(supervisorReplacePath(root), {
          schema_version: 1,
          target_nonce: waits === 1 ? "someone-else" : nonce,
        });
      },
      codeWatch: changingWatch(Number.POSITIVE_INFINITY),
      async relaunch() {
        relaunched = true;
      },
    });
    expect(result.exit_reason).toBe("replacement_requested");
    expect(result.cycle_count).toBe(2);
    expect(relaunched).toBe(true);
    expect(existsSync(supervisorReplacePath(root))).toBe(false);
  });

  test("a supervisor that hands over without a successor is restarted with its settings (F4)", async () => {
    const root = tempRoot();
    let current = liveStatus(oldCode, {
      interval_ms: 750,
      idle_exit_ms: 60_000,
      keep_alive: true,
    });
    const starts: unknown[] = [];
    const result = await ensureSupervisorRunning(root, {
      readStatus: () => current,
      start: async (_root, options) => {
        starts.push(options);
        return liveStatus(newCode, { nonce: "fresh" });
      },
      currentCode: () => newCode,
      wait: async () => {
        current = stoppedStatus();
      },
      replacementTimeoutMs: 5_000,
    });
    expect(result.state).toBe("replaced");
    expect(starts).toEqual([
      { intervalMs: 750, idleExitMs: 60_000, keepAlive: true, honorStop: true },
    ]);
    // The launcher never writes the stop request.
    expect(existsSync(supervisorPaths(root).stop)).toBe(false);
  });
});
