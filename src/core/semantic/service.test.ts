import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { failingLockFileSeam } from "../../../tests/helpers/lock-file-seam.ts";
import { removeDir } from "../../../tests/helpers/remove-dir.ts";
import type { CodeChangeWatch, CodeIdentityRecord } from "../code-identity.ts";
import type { readLedgerV3Since } from "../events/v3/index.ts";
import { closeProcessLoggers } from "../storage/logger.ts";
import { ownScopePrefix } from "../storage/process-log.ts";
import { SEMANTIC_PROMPT_CONTRACT_VERSION } from "./contract.ts";
import {
  acquireSemanticServiceLease,
  appendSemanticServiceDiagnostic,
  ensureSemanticServiceRunning,
  readSemanticServiceStatus,
  requestSemanticServiceStop,
  runSemanticServiceDaemon,
  type SemanticServiceStatus,
  type SemanticServiceStatusRecord,
  semanticReplacePath,
  spawnSemanticService,
} from "./service.ts";
import { readSemanticSoakReport } from "./soak.ts";
import {
  readSemanticManifest,
  semanticPaths,
  writeSemanticAgentDocument,
  writeSemanticManifest,
} from "./storage.ts";
import { emptySemanticUsageAggregate, nativeSemanticUsage } from "./usage.ts";

const roots: string[] = [];
const originalSharedLogs = process.env.HARNERY_SHARED_LOGS;

afterEach(async () => {
  await closeProcessLoggers();
  if (originalSharedLogs === undefined) delete process.env.HARNERY_SHARED_LOGS;
  else process.env.HARNERY_SHARED_LOGS = originalSharedLogs;
  for (const root of roots.splice(0)) removeDir(root);
});

function fixture(): string {
  const root = mkdtempSync(join(tmpdir(), "harnery-semantic-service-"));
  roots.push(root);
  return root;
}

describe("semantic service", () => {
  test("a launched daemon leaves the cgroup of the process that launched it", async () => {
    if (ownScopePrefix().length === 0) return;
    const root = fixture();
    const status = await spawnSemanticService(root);
    const pid = status.record?.pid as number;
    try {
      expect(readFileSync(`/proc/${pid}/cgroup`, "utf8")).not.toBe(
        readFileSync("/proc/self/cgroup", "utf8"),
      );
    } finally {
      requestSemanticServiceStop(root);
      for (let i = 0; i < 100 && readSemanticServiceStatus(root).running; i += 1) {
        await Bun.sleep(50);
      }
    }
  }, 20_000);

  test("stop writes the durable request and also sends SIGTERM to a running daemon", () => {
    const root = fixture();
    const paths = semanticPaths(root);
    mkdirSync(paths.root, { recursive: true });
    const now = new Date().toISOString();
    writeFileSync(
      paths.service,
      JSON.stringify({
        schema_version: 1,
        pid: process.pid,
        host: hostname(),
        nonce: "running",
        state: "running",
        started_at: now,
        heartbeat_at: now,
        sweep_count: 0,
        pass_count: 0,
        model_calls: 0,
        cache_hits: 0,
      }),
    );
    const originalKill = process.kill;
    const signals: Array<string | number | undefined> = [];
    process.kill = ((pid, signal) => {
      if (signal === 0) return originalKill(pid, 0);
      signals.push(signal);
      return true;
    }) as typeof process.kill;
    try {
      requestSemanticServiceStop(root);
      expect(signals).toEqual(["SIGTERM"]);
      expect(existsSync(paths.stop)).toBe(true);
    } finally {
      process.kill = originalKill;
    }
  });

  test("starts for active V3 and leaves running, paused, and inactive roots alone", async () => {
    const stopped = { running: false, stale: false, pending_count: 0 };
    const running = { running: true, stale: false, pending_count: 0 };
    let starts = 0;
    const start = async () => {
      starts += 1;
      return running;
    };

    expect(
      await ensureSemanticServiceRunning("/fixture/active", {
        readStatus: () => stopped,
        start,
        isPaused: () => false,
        isActive: () => true,
      }),
    ).toEqual({ state: "started", status: running });
    expect(
      await ensureSemanticServiceRunning("/fixture/running", {
        readStatus: () => running,
        start,
        isPaused: () => false,
        isActive: () => true,
      }),
    ).toEqual({ state: "running", status: running });
    expect(
      await ensureSemanticServiceRunning("/fixture/paused", {
        readStatus: () => stopped,
        start,
        isPaused: () => true,
        isActive: () => true,
      }),
    ).toEqual({ state: "paused", status: stopped });
    expect(
      await ensureSemanticServiceRunning("/fixture/inactive", {
        readStatus: () => stopped,
        start,
        isPaused: () => false,
        isActive: () => false,
      }),
    ).toEqual({ state: "inactive", status: stopped });
    expect(starts).toBe(1);
  });

  test("reports a failed automatic start without blocking its caller", async () => {
    const stopped = { running: false, stale: false, pending_count: 0 };
    expect(
      await ensureSemanticServiceRunning("/fixture/unavailable", {
        readStatus: () => stopped,
        start: async () => {
          throw new Error("fixture startup failure");
        },
        isPaused: () => false,
        isActive: () => true,
      }),
    ).toEqual({
      state: "unavailable",
      status: stopped,
      error: "fixture startup failure",
    });
  });

  test("refuses one live owner and recovers a stale lease", () => {
    const root = fixture();
    const release = acquireSemanticServiceLease(root);
    expect(() => acquireSemanticServiceLease(root)).toThrow("semantic service is already running");
    release();

    const paths = semanticPaths(root);
    writeFileSync(
      paths.lease,
      `${JSON.stringify({
        pid: 2_147_483_647,
        host: hostname(),
        nonce: "stale",
        created_at: "2026-08-22T20:00:00.000Z",
      })}\n`,
    );
    const releaseRecovered = acquireSemanticServiceLease(root);
    releaseRecovered();
    expect(() => readFileSync(paths.lease, "utf8")).toThrow();
  });

  test("Windows EPERM on the lease checks the owner and stays bounded when the file is gone", () => {
    const root = fixture();
    const release = acquireSemanticServiceLease(root);
    const live = failingLockFileSeam("EPERM", "win32");
    expect(() => acquireSemanticServiceLease(root, live)).toThrow(
      "semantic service is already running",
    );
    expect(live.calls).toBe(1);
    release();

    const once = failingLockFileSeam("EPERM", "win32", 1);
    const releaseOnce = acquireSemanticServiceLease(root, once);
    expect(once.calls).toBe(2);
    releaseOnce();

    const always = failingLockFileSeam("EPERM", "win32");
    expect(() => acquireSemanticServiceLease(root, always)).toThrow(
      "semantic service lease raced with another process",
    );
    expect(always.calls).toBe(2);
  });

  test("EPERM on the lease still throws on Linux", () => {
    const root = fixture();
    const seam = failingLockFileSeam("EPERM", "linux");
    expect(() => acquireSemanticServiceLease(root, seam)).toThrow(/EPERM/);
    expect(seam.calls).toBe(1);
  });

  test("keeps an operator pause until the next explicit daemon start", async () => {
    const root = fixture();
    const paths = semanticPaths(root);
    requestSemanticServiceStop(root);
    expect(existsSync(paths.stop)).toBe(true);

    await runSemanticServiceDaemon({
      coordRoot: root,
      wakeIntervalMs: 1,
      heartbeatIntervalMs: 60_000,
      maxSweeps: 1,
      readSince: (() => ({
        events: [],
        diagnostics: [],
        complete: true,
        genesis_id: "gex_fixture",
        active_schema_digest: "fixture",
        advances: [],
        bytes: 0,
        reset_required: false,
      })) as unknown as typeof readLedgerV3Since,
    });

    expect(existsSync(paths.stop)).toBe(false);
  });

  test("runs one bounded pass and leaves a stopped, inspectable receipt", async () => {
    delete process.env.HARNERY_SHARED_LOGS;
    const root = fixture();
    let calls = 0;
    const cursor = {
      genesis_id: "gex_fixture",
      segment_ordinal: 1,
      byte_offset: 128,
      event_id: "evt_01922e33-7abc-7def-8abc-0123456789ab",
    };
    const readSince = (() => ({
      events: [{}],
      diagnostics: [],
      complete: true,
      genesis_id: "gex_fixture",
      active_schema_digest: "fixture",
      advances: [],
      bytes: 128,
      cursor,
      reset_required: false,
    })) as unknown as typeof readLedgerV3Since;

    const terminal = await runSemanticServiceDaemon({
      coordRoot: root,
      debounceMs: 0,
      wakeIntervalMs: 1,
      heartbeatIntervalMs: 60_000,
      maxSweeps: 1,
      readSince,
      async runOnce() {
        calls += 1;
        return {
          schema_version: 1,
          ledger_genesis_id: "gex_fixture",
          evidence_count: 1,
          evidence_by_harness: { "claude-code": 0, codex: 1, cursor: 0, antigravity: 0 },
          model_calls: 1,
          cache_hits: 0,
          quality: {
            failures_observed: 1,
            failures_explained: 1,
            missing_reason: 0,
            failures_recovered: 0,
            explanation_ms: [12600],
            current_summaries: 1,
            stale_summaries: 0,
          },
          outcomes: [
            {
              generation_id: "gen_01922e33-7abc-7def-8abc-0123456789ab",
              source_harness: "codex",
              action: "accepted",
              model_call: true,
              duration_ms: 1250,
              input_bytes: 4096,
              output_bytes: 512,
              usage: nativeSemanticUsage({
                input_tokens: 3200,
                cached_input_tokens: 2048,
                output_tokens: 256,
              }),
            },
          ],
          completed_at: "2026-08-22T20:00:01.000Z",
        };
      },
    });

    expect(calls).toBe(1);
    expect(terminal).toMatchObject({
      state: "stopped",
      sweep_count: 1,
      pass_count: 1,
      model_calls: 1,
      cache_hits: 0,
      process_usage: {
        call_count: 1,
        native_tokens: {
          input_tokens: 3200,
          cached_input_tokens: 2048,
          output_tokens: 256,
        },
        unreported_calls: 0,
      },
    });
    expect(readSemanticServiceStatus(root)).toMatchObject({
      running: false,
      stale: false,
      record: { state: "stopped", pass_count: 1 },
    });
    const log = readFileSync(
      join(root, ".harnery", "logs", "semantic-service", "active.jsonl"),
      "utf8",
    );
    const pass = log
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { event: string; fields: Record<string, unknown> })
      .find((record) => record.event === "pass");
    expect(pass).toBeDefined();
    expect(JSON.parse(String(pass?.fields.quality))).toMatchObject({
      failures_observed: 1,
      failures_explained: 1,
      explanation_ms: [12600],
    });
    expect(JSON.parse(String(pass?.fields.harness_metrics))).toMatchObject({
      codex: {
        evidence_count: 1,
        model_calls: 1,
        cache_hits: 0,
        accepted: 1,
        unavailable: 0,
        invalid: 0,
        deferred: 0,
        duration_ms: [1250],
        input_bytes: [4096],
        output_bytes: [512],
      },
    });
    expect(JSON.parse(String(pass?.fields.usage))).toMatchObject({
      native_tokens: { input_tokens: 3200, cached_input_tokens: 2048, output_tokens: 256 },
    });
    expect(JSON.stringify(pass)).not.toContain("gen_01922e33");
    expect(existsSync(semanticPaths(root).log)).toBeFalse();
  });

  test("keeps rolling usage across a service restart and leaves old calls unreported", () => {
    const root = fixture();
    const startedAt = new Date(Date.now() - 1_000).toISOString();
    writeSemanticManifest(root, {
      budget: { active_sessions: 2, eligible_readers: 1, limit: 60, priority_reserve: 12 },
      schema_version: 2,
      ledger_genesis_id: "gex_fixture",
      configuration_digest: `sha256:${"a".repeat(64)}`,
      evidence_contract_version: 1,
      prompt_contract_version: SEMANTIC_PROMPT_CONTRACT_VERSION,
      adapter_resolutions: {},
      pending: [],
      incidents: [
        { event_id: "evt_old", observed_ms: Date.now() - 3_601_000, specific: true },
        {
          event_id: "evt_ready",
          observed_ms: Date.now() - 5000,
          specific: true,
          cited: true,
          explanation_ms: 3200,
          recovered: true,
        },
        { event_id: "evt_unknown", observed_ms: Date.now() - 4000, specific: false },
      ],
      call_history: [
        {
          generation_id: "gen_01922e33-7abc-7def-8abc-0123456789ab",
          started_at: startedAt,
          source_harness: "codex",
          configured_model: "gpt-6-luna",
          resolved_model_id: "gpt-6-luna",
          model_attestation: "requested-only",
          outcome: "accepted",
          usage: nativeSemanticUsage({ input_tokens: 100, output_tokens: 20 }),
        },
        {
          generation_id: "gen_01922e33-7abd-7def-8abc-0123456789ab",
          started_at: startedAt,
          source_harness: "codex",
          configured_model: "gpt-6-luna",
          resolved_model_id: "gpt-6-luna",
          model_attestation: "requested-only",
          outcome: "invalid",
          invalid_reason_codes: ["citation"],
        },
      ],
      updated_at: startedAt,
    });
    const writeStatus = (nonce: string, modelCalls: number) =>
      writeFileSync(
        semanticPaths(root).service,
        `${JSON.stringify({
          schema_version: 1,
          pid: process.pid,
          host: hostname(),
          nonce,
          state: "stopped",
          started_at: startedAt,
          heartbeat_at: startedAt,
          sweep_count: 1,
          pass_count: 1,
          model_calls: modelCalls,
          cache_hits: 0,
          process_usage: emptySemanticUsageAggregate(),
        })}\n`,
      );

    writeStatus("before-restart", 2);
    const before = readSemanticServiceStatus(root);
    writeStatus("after-restart", 0);
    const after = readSemanticServiceStatus(root);

    expect(after.rolling_quality).toEqual(before.rolling_quality);
    expect(after.rolling_quality).toMatchObject({
      failures_observed: 2,
      failures_explained: 1,
      failures_recovered: 1,
      missing_reason: 1,
      median_ms: 3200,
    });
    expect(JSON.stringify(after.rolling_quality)).not.toContain("evt_");
    expect(before.rolling_calls).toMatchObject({
      used: 2,
      limit: 60,
      available: 58,
      routine_available: 46,
      priority_reserve: 12,
    });
    expect(before.rolling_usage).toMatchObject({
      call_count: 2,
      outcomes: { accepted: 1, invalid: 1 },
      invalid_reasons: { citation: 1 },
      native_tokens: { input_tokens: 100, output_tokens: 20 },
      unreported_calls: 1,
    });
    expect(after.rolling_usage).toEqual(before.rolling_usage);
    expect(after.process_usage).toMatchObject({ call_count: 0, unreported_calls: 0 });
  });

  test("recovers from a saved cursor when the active V3 genesis changes", async () => {
    const root = fixture();
    const oldCursor = {
      genesis_id: "gex_old",
      segment_ordinal: 1,
      byte_offset: 128,
      event_id: "evt_01922e33-7abc-7def-8abc-0123456789ab",
    };
    const newCursor = {
      genesis_id: "gex_new",
      segment_ordinal: 1,
      byte_offset: 256,
      event_id: "evt_01922e34-7abc-7def-8abc-0123456789ab",
    };
    writeSemanticManifest(root, {
      schema_version: 2,
      ledger_genesis_id: oldCursor.genesis_id,
      cursor: oldCursor,
      configuration_digest: `sha256:${"b".repeat(64)}`,
      evidence_contract_version: 1,
      prompt_contract_version: SEMANTIC_PROMPT_CONTRACT_VERSION,
      adapter_resolutions: {},
      pending: [],
      call_history: [],
      updated_at: "2026-08-22T20:00:01.000Z",
    });
    const seenCursors: Array<typeof oldCursor | undefined> = [];
    const readSince = ((_root: string, cursor?: typeof oldCursor) => {
      seenCursors.push(cursor);
      if (cursor) {
        return {
          events: [],
          diagnostics: [{ code: "cursor_genesis_mismatch" }],
          complete: false,
          genesis_id: newCursor.genesis_id,
          active_schema_digest: "fixture",
          advances: [],
          bytes: 0,
          cursor,
          reset_required: true,
        };
      }
      return {
        events: [{}],
        diagnostics: [],
        complete: true,
        genesis_id: newCursor.genesis_id,
        active_schema_digest: "fixture",
        advances: [],
        bytes: 256,
        cursor: newCursor,
        reset_required: false,
      };
    }) as unknown as typeof readLedgerV3Since;
    let passes = 0;

    const terminal = await runSemanticServiceDaemon({
      coordRoot: root,
      debounceMs: 0,
      wakeIntervalMs: 1,
      heartbeatIntervalMs: 60_000,
      maxSweeps: 1,
      readSince,
      async runOnce() {
        passes += 1;
        return {
          schema_version: 1,
          ledger_genesis_id: newCursor.genesis_id,
          evidence_count: 1,
          evidence_by_harness: { "claude-code": 0, codex: 1, cursor: 0, antigravity: 0 },
          model_calls: 0,
          cache_hits: 1,
          outcomes: [],
          completed_at: "2026-08-22T20:00:02.000Z",
        };
      },
    });

    expect(seenCursors).toEqual([oldCursor, undefined]);
    expect(passes).toBe(1);
    expect(terminal.last_error_code).toBeUndefined();
    expect(readSemanticManifest(root)?.cursor).toEqual(newCursor);
  });

  test("retries an eligible deferred document without new ledger evidence", async () => {
    const root = fixture();
    const generationId = "gen_01922e33-7abc-7def-8abc-0123456789ab";
    const cursor = {
      genesis_id: "gex_fixture",
      segment_ordinal: 1,
      byte_offset: 128,
      event_id: "evt_01922e33-7abc-7def-8abc-0123456789ab",
    };
    writeSemanticAgentDocument(root, {
      schema_version: 2,
      instance_id: "inst_01922e33-7abc-7def-8abc-0123456789ab",
      generation_id: generationId,
      source: {
        ledger_genesis_id: "gex_fixture",
        evidence_digest: `sha256:${"a".repeat(64)}`,
        observed_through_event_id: "evt_01922e33-7abc-7def-8abc-0123456789ab",
        observed_through_ts: "2026-08-22T20:00:00.000Z",
      },
      generated_at: "2026-08-22T20:00:01.000Z",
      reader_outcome: "deferred",
      reader: {
        harness: "codex",
        configured_model: "gpt-6-luna",
        resolved_model_id: "gpt-6-luna",
        model_attestation: "requested-only",
        prompt_contract_version: SEMANTIC_PROMPT_CONTRACT_VERSION,
      },
      receipt: {
        reason_code: "rate_cap",
        eligible_after: "2026-08-22T20:01:00.000Z",
      },
    });
    writeSemanticManifest(root, {
      schema_version: 2,
      ledger_genesis_id: "gex_fixture",
      cursor,
      configuration_digest: `sha256:${"b".repeat(64)}`,
      evidence_contract_version: 1,
      prompt_contract_version: SEMANTIC_PROMPT_CONTRACT_VERSION,
      adapter_resolutions: {},
      pending: [],
      call_history: [],
      updated_at: "2026-08-22T20:00:01.000Z",
    });
    let calls = 0;
    const readSince = (() => ({
      events: [],
      diagnostics: [],
      complete: true,
      genesis_id: "gex_fixture",
      active_schema_digest: "fixture",
      advances: [],
      bytes: 0,
      cursor,
      reset_required: false,
    })) as unknown as typeof readLedgerV3Since;

    await runSemanticServiceDaemon({
      coordRoot: root,
      debounceMs: 0,
      wakeIntervalMs: 1,
      heartbeatIntervalMs: 60_000,
      maxSweeps: 1,
      now: () => new Date("2026-08-22T20:01:01.000Z"),
      readSince,
      async runOnce() {
        calls += 1;
        return {
          schema_version: 1,
          ledger_genesis_id: "gex_fixture",
          evidence_count: 1,
          evidence_by_harness: { "claude-code": 0, codex: 1, cursor: 0, antigravity: 0 },
          model_calls: 1,
          cache_hits: 0,
          outcomes: [
            {
              generation_id: generationId,
              source_harness: "codex",
              action: "accepted",
              model_call: true,
            },
          ],
          completed_at: "2026-08-22T20:01:01.000Z",
        };
      },
    });

    expect(calls).toBe(1);
  });

  test("omits deferred-only pass logs and throttles repeated sweep errors", async () => {
    process.env.HARNERY_SHARED_LOGS = "0";
    const deferredRoot = fixture();
    const cursor = {
      genesis_id: "gex_fixture",
      segment_ordinal: 1,
      byte_offset: 128,
      event_id: "evt_01922e33-7abc-7def-8abc-0123456789ab",
    };
    const readSince = (() => ({
      events: [{}],
      diagnostics: [],
      complete: true,
      genesis_id: "gex_fixture",
      active_schema_digest: "fixture",
      advances: [],
      bytes: 128,
      cursor,
      reset_required: false,
    })) as unknown as typeof readLedgerV3Since;
    await runSemanticServiceDaemon({
      coordRoot: deferredRoot,
      debounceMs: 0,
      wakeIntervalMs: 1,
      heartbeatIntervalMs: 60_000,
      maxSweeps: 1,
      readSince,
      async runOnce() {
        return {
          schema_version: 1,
          ledger_genesis_id: "gex_fixture",
          evidence_count: 1,
          evidence_by_harness: { "claude-code": 0, codex: 1, cursor: 0, antigravity: 0 },
          model_calls: 0,
          cache_hits: 0,
          outcomes: [
            {
              generation_id: "gen_01922e33-7abc-7def-8abc-0123456789ab",
              source_harness: "codex",
              action: "deferred",
              model_call: false,
            },
          ],
          completed_at: "2026-08-22T20:00:01.000Z",
        };
      },
    });
    expect(readFileSync(semanticPaths(deferredRoot).log, "utf8")).not.toContain('"event":"pass"');

    const errorRoot = fixture();
    let clock = Date.parse("2026-08-22T20:00:00.000Z");
    await runSemanticServiceDaemon({
      coordRoot: errorRoot,
      wakeIntervalMs: 1,
      heartbeatIntervalMs: 60_000,
      maxSweeps: 3,
      now: () => {
        clock += 1_000;
        return new Date(clock);
      },
      readSince: (() => {
        throw new Error("event ledger unavailable");
      }) as unknown as typeof readLedgerV3Since,
      waitForWake: async () => {},
    });
    const errors = readFileSync(semanticPaths(errorRoot).log, "utf8").match(
      /"event":"sweep_error"/g,
    );
    expect(errors).toHaveLength(1);
  });

  test("backs the wake timer off while sweeps find nothing and snaps back on new events", async () => {
    const root = fixture();
    const waits: number[] = [];
    let sweeps = 0;
    const idle = {
      events: [] as unknown[],
      diagnostics: [],
      complete: true,
      genesis_id: "gex_fixture",
      active_schema_digest: "fixture",
      advances: [],
      bytes: 0,
      cursor: undefined,
      reset_required: false,
    };
    const busy = {
      ...idle,
      events: [{ event: {}, position: { segment_ordinal: 1, byte_offset: 0 } }],
    };
    await runSemanticServiceDaemon({
      coordRoot: root,
      debounceMs: 60_000,
      wakeIntervalMs: 10,
      idleWakeMaxMs: 25,
      heartbeatIntervalMs: 60_000,
      maxSweeps: 5,
      readSince: (() => {
        sweeps += 1;
        return sweeps === 4 ? busy : idle;
      }) as unknown as typeof readLedgerV3Since,
      async runOnce() {
        throw new Error("no pass is due inside the debounce window");
      },
      waitForWake: async (milliseconds) => {
        waits.push(milliseconds);
      },
    });
    // 10 ms base: idle sweeps double to 20, then clamp at 25; the fourth sweep saw an
    // event and reset the timer; the fifth hit maxSweeps before waiting.
    expect(waits).toEqual([20, 25, 25, 10]);
  });

  test("writes shared diagnostics by default and uses only the legacy path on rollback", async () => {
    delete process.env.HARNERY_SHARED_LOGS;
    const sharedRoot = fixture();
    expect(
      appendSemanticServiceDiagnostic(sharedRoot, { event: "service_started", sweeps: 0 }),
    ).toBe("shared");
    await closeProcessLoggers();
    const sharedPath = join(sharedRoot, ".harnery", "logs", "semantic-service", "active.jsonl");
    const sharedLog = readFileSync(sharedPath, "utf8");
    expect(sharedLog).toContain('"event":"service_started"');
    expect(sharedLog.endsWith("\n")).toBeTrue();
    expect(existsSync(semanticPaths(sharedRoot).log)).toBeFalse();

    process.env.HARNERY_SHARED_LOGS = "0";
    const rollbackRoot = fixture();
    expect(appendSemanticServiceDiagnostic(rollbackRoot, { event: "service_started" })).toBe(
      "legacy",
    );
    expect(readFileSync(semanticPaths(rollbackRoot).log, "utf8")).toContain(
      '"event":"service_started"',
    );
    expect(
      existsSync(join(rollbackRoot, ".harnery", "logs", "semantic-service", "active.jsonl")),
    ).toBeFalse();
  });

  test("keeps large semantic reading fields parseable and reports element truncation", async () => {
    delete process.env.HARNERY_SHARED_LOGS;
    const root = fixture();
    const readings = Array.from({ length: 100 }, (_, index) => ({
      subject_id: `subject_${index.toString(16).padStart(16, "0")}`,
      generated_at: "2026-08-24T10:00:00.000Z",
      source_harness: "codex",
      configured_model: "gpt-6-luna",
      origin: "model-call",
      phase: "verifying",
      phase_confidence: "high",
      expression_cue: "verifying",
      expression_confidence: "medium",
    }));
    expect(
      appendSemanticServiceDiagnostic(root, {
        event: "pass",
        semantic_readings: readings,
      }),
    ).toBe("shared");
    await closeProcessLoggers();
    const record = JSON.parse(
      readFileSync(join(root, ".harnery", "logs", "semantic-service", "active.jsonl"), "utf8"),
    ) as { fields: Record<string, unknown> };
    const stored = JSON.parse(String(record.fields.semantic_readings)) as unknown[];
    expect(stored.length).toBeGreaterThan(0);
    expect(stored.length).toBeLessThan(readings.length);
    expect(record.fields.semantic_readings_truncated).toBeTrue();
    expect(record.fields.semantic_readings_omitted).toBe(readings.length - stored.length);
    const report = readSemanticSoakReport(root, { minutes: 60, now: new Date() });
    expect(report.limitations[0]).toContain(
      `${record.fields.semantic_readings_omitted} semantic readings were omitted`,
    );
    expect(() =>
      appendSemanticServiceDiagnostic(root, {
        event: "pass",
        semantic_readings: [{ ...readings[0], prompt: "must not cross the log boundary" }],
      }),
    ).toThrow("rejects field: prompt");
  });
});

describe("semantic service code changes", () => {
  const idleRead = (() => ({
    events: [],
    diagnostics: [],
    complete: true,
    genesis_id: "gex_fixture",
    active_schema_digest: "fixture",
    advances: [],
    bytes: 0,
    cursor: undefined,
    reset_required: false,
  })) as unknown as typeof readLedgerV3Since;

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
    const root = fixture();
    const relaunches: boolean[] = [];
    const terminal = await runSemanticServiceDaemon({
      coordRoot: root,
      debounceMs: 60_000,
      wakeIntervalMs: 1,
      heartbeatIntervalMs: 60_000,
      maxSweeps: 50,
      readSince: idleRead,
      async runOnce() {
        throw new Error("no pass is due");
      },
      waitForWake: async () => {},
      codeWatch: changingWatch(3),
      async relaunch() {
        // The lease is free by the time the replacement starts.
        relaunches.push(existsSync(semanticPaths(root).lease));
      },
    });
    expect(terminal.state).toBe("stopped");
    expect(terminal.exit_reason).toBe("code_changed");
    expect(terminal.sweep_count).toBe(2);
    expect(terminal.code).toEqual({ id: "1.0.0@old", root: "/pkg" });
    expect(relaunches).toEqual([false]);
    expect(readSemanticServiceStatus(root).record?.exit_reason).toBe("code_changed");
  });

  test("an operator stop never relaunches, even on changed code", async () => {
    const root = fixture();
    let relaunched = false;
    const terminal = await runSemanticServiceDaemon({
      coordRoot: root,
      debounceMs: 60_000,
      wakeIntervalMs: 1,
      heartbeatIntervalMs: 60_000,
      maxSweeps: 50,
      readSince: idleRead,
      async runOnce() {
        throw new Error("no pass is due");
      },
      waitForWake: async () => {
        writeFileSync(semanticPaths(root).stop, "{}");
      },
      codeWatch: changingWatch(Number.POSITIVE_INFINITY),
      async relaunch() {
        relaunched = true;
      },
    });
    expect(terminal.exit_reason).toBeUndefined();
    expect(relaunched).toBe(false);
  });

  const oldCode = { id: "1.0.0@old", root: "/pkg" };
  const newCode = { id: "1.0.0@new", root: "/pkg" };

  function liveStatus(
    code: CodeIdentityRecord | undefined,
    extra: Partial<SemanticServiceStatusRecord> = {},
  ): SemanticServiceStatus {
    return {
      running: true,
      stale: false,
      pending_count: 0,
      record: {
        schema_version: 1,
        pid: process.pid,
        host: hostname(),
        nonce: "old-generation",
        state: "running",
        started_at: new Date().toISOString(),
        heartbeat_at: new Date().toISOString(),
        sweep_count: 0,
        pass_count: 0,
        model_calls: 0,
        cache_hits: 0,
        ...(code ? { code } : {}),
        ...extra,
      },
    };
  }
  const stoppedStatus: SemanticServiceStatus = { running: false, stale: false, pending_count: 0 };

  test("ensure starts a stopped reader only with keepPause and never a paused one (F1)", async () => {
    const root = fixture();
    const starts: unknown[] = [];
    const ensure = () =>
      ensureSemanticServiceRunning(root, {
        readStatus: () => stoppedStatus,
        start: async (_root, options) => {
          starts.push(options);
          return liveStatus(newCode);
        },
        isActive: () => true,
        currentCode: () => newCode,
        wait: async () => {},
        replacementTimeoutMs: 0,
      });
    expect((await ensure()).state).toBe("started");
    expect(starts).toEqual([{ keepPause: true }]);
    requestSemanticServiceStop(root);
    expect((await ensure()).state).toBe("paused");
    expect(starts).toHaveLength(1);
    expect(existsSync(semanticPaths(root).stop)).toBe(true);
  });

  test("ensure leaves current, foreign, other-install, and unknown-identity readers alone", async () => {
    const root = fixture();
    let starts = 0;
    const ensure = (status: SemanticServiceStatus, currentCode: CodeIdentityRecord = newCode) =>
      ensureSemanticServiceRunning(root, {
        readStatus: () => status,
        start: async () => {
          starts += 1;
          return stoppedStatus;
        },
        isActive: () => true,
        currentCode: () => currentCode,
        wait: async () => {},
        replacementTimeoutMs: 0,
      });
    expect((await ensure(liveStatus(newCode))).state).toBe("running");
    expect((await ensure(liveStatus(oldCode), { id: null, root: "/pkg" })).state).toBe("running");
    expect((await ensure(liveStatus({ id: "1.0.0@old", root: "/other" }))).state).toBe("running");
    expect((await ensure(liveStatus(oldCode, { host: `${hostname()}-elsewhere` }))).state).toBe(
      "running",
    );
    expect(starts).toBe(0);
    expect(existsSync(semanticReplacePath(root))).toBe(false);
  });

  test("ensure never replaces a paused stale reader and keeps the pause (F1)", async () => {
    const root = fixture();
    requestSemanticServiceStop(root);
    let starts = 0;
    const result = await ensureSemanticServiceRunning(root, {
      readStatus: () => liveStatus(oldCode),
      start: async () => {
        starts += 1;
        return stoppedStatus;
      },
      isActive: () => true,
      currentCode: () => newCode,
      wait: async () => {},
      replacementTimeoutMs: 0,
    });
    expect(result.state).toBe("paused");
    expect(starts).toBe(0);
    expect(existsSync(semanticPaths(root).stop)).toBe(true);
    expect(existsSync(semanticReplacePath(root))).toBe(false);
  });

  test("a pause written during the handover survives it (F1)", async () => {
    const root = fixture();
    let current = liveStatus(oldCode);
    let starts = 0;
    const result = await ensureSemanticServiceRunning(root, {
      readStatus: () => current,
      start: async () => {
        starts += 1;
        return stoppedStatus;
      },
      isActive: () => true,
      currentCode: () => newCode,
      wait: async () => {
        // The operator pauses while the old reader is finishing its call.
        requestSemanticServiceStop(root);
        current = stoppedStatus;
      },
      replacementTimeoutMs: 5_000,
    });
    expect(result.state).toBe("paused");
    expect(starts).toBe(0);
    expect(existsSync(semanticPaths(root).stop)).toBe(true);
  });

  test("a pause arriving at the handover deadline is kept and nothing starts (F6)", async () => {
    const root = fixture();
    let reads = 0;
    let starts = 0;
    const result = await ensureSemanticServiceRunning(root, {
      readStatus: () => {
        reads += 1;
        if (reads === 1) return liveStatus(oldCode);
        // The deadline has passed by the next read: the reader stopped and
        // the operator paused at that moment.
        if (!existsSync(semanticPaths(root).stop)) requestSemanticServiceStop(root);
        return stoppedStatus;
      },
      start: async () => {
        starts += 1;
        return stoppedStatus;
      },
      isActive: () => true,
      currentCode: () => newCode,
      wait: async () => {},
      replacementTimeoutMs: 0,
    });
    expect(result.state).toBe("paused");
    expect(starts).toBe(0);
    expect(
      JSON.parse(readFileSync(semanticPaths(root).stop, "utf8")).replacement_id,
    ).toBeUndefined();
  });

  test("a live reader from before code identities is never replaced or touched (F9)", async () => {
    const root = fixture();
    let starts = 0;
    const result = await ensureSemanticServiceRunning(root, {
      readStatus: () => liveStatus(undefined),
      start: async () => {
        starts += 1;
        return stoppedStatus;
      },
      isActive: () => true,
      currentCode: () => newCode,
      wait: async () => {},
      replacementTimeoutMs: 5_000,
    });
    expect(result.state).toBe("running");
    expect(starts).toBe(0);
    // No stop request to withdraw too early, no replacement request.
    expect(existsSync(semanticPaths(root).stop)).toBe(false);
    expect(existsSync(semanticReplacePath(root))).toBe(false);
  });

  test("an automatic start never deletes a pause, even one landing as it takes the lease (F10)", async () => {
    const root = fixture();
    await expect(
      runSemanticServiceDaemon({
        coordRoot: root,
        keepPause: true,
        maxSweeps: 1,
        readSince: idleRead,
        waitForWake: async () => {},
        codeWatch: changingWatch(Number.POSITIVE_INFINITY),
        // The operator pauses between the startup check and the lease.
        beforeLease: () => {
          requestSemanticServiceStop(root);
        },
      }),
    ).rejects.toThrow("paused");
    expect(existsSync(semanticPaths(root).stop)).toBe(true);
    acquireSemanticServiceLease(root)();

    // A pause landing while it runs stops it and is left in place.
    const later = fixture();
    const terminal = await runSemanticServiceDaemon({
      coordRoot: later,
      keepPause: true,
      maxSweeps: 50,
      readSince: idleRead,
      waitForWake: async () => {
        // The pause file alone: the stop command would also signal this
        // test process, which runs the daemon in process.
        writeFileSync(semanticPaths(later).stop, "{}");
      },
      codeWatch: changingWatch(Number.POSITIVE_INFINITY),
    });
    expect(terminal.state).toBe("stopped");
    expect(existsSync(semanticPaths(later).stop)).toBe(true);
  });

  test("an automatic start keeps a pause written before the daemon ran (F1)", async () => {
    const root = fixture();
    requestSemanticServiceStop(root);
    await expect(
      runSemanticServiceDaemon({
        coordRoot: root,
        keepPause: true,
        maxSweeps: 1,
        readSince: idleRead,
        waitForWake: async () => {},
        codeWatch: changingWatch(Number.POSITIVE_INFINITY),
      }),
    ).rejects.toThrow("paused");
    expect(existsSync(semanticPaths(root).stop)).toBe(true);
    // The lease was released, so an explicit start still works.
    acquireSemanticServiceLease(root)();
  });

  test("a reader that hands over without a successor is restarted with its call ceiling (F4)", async () => {
    const root = fixture();
    let current = liveStatus(oldCode, { calls_per_hour: 12 });
    const starts: unknown[] = [];
    const result = await ensureSemanticServiceRunning(root, {
      readStatus: () => current,
      start: async (_root, options) => {
        starts.push(options);
        return liveStatus(newCode, { nonce: "fresh" });
      },
      isActive: () => true,
      currentCode: () => newCode,
      wait: async () => {
        current = stoppedStatus;
      },
      replacementTimeoutMs: 5_000,
    });
    expect(result.state).toBe("replaced");
    expect(starts).toEqual([{ keepPause: true, callsPerHour: 12 }]);
    // The launcher never writes the pause file.
    expect(existsSync(semanticPaths(root).stop)).toBe(false);
  });

  test("ensure asks a stale reader to hand over after its model call, never signalling it (F3)", async () => {
    const root = fixture();
    const busyRead = (() => ({
      events: [{}],
      diagnostics: [],
      complete: true,
      genesis_id: "gex_fixture",
      active_schema_digest: "fixture",
      advances: [],
      bytes: 0,
      cursor: undefined,
      reset_required: false,
    })) as unknown as typeof readLedgerV3Since;
    const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));
    let calls = 0;
    let completed = 0;
    let relaunched = false;
    const signals: unknown[] = [];
    const originalKill = process.kill;
    process.kill = ((pid: number, signal?: string | number) => {
      if (signal === 0) return originalKill(pid, 0);
      signals.push(signal);
      return true;
    }) as typeof process.kill;
    try {
      const daemon = runSemanticServiceDaemon({
        coordRoot: root,
        debounceMs: 0,
        wakeIntervalMs: 1,
        heartbeatIntervalMs: 60_000,
        maxSweeps: 1_000,
        readSince: busyRead,
        async runOnce() {
          calls += 1;
          await sleep(150);
          completed += 1;
          return {
            schema_version: 1,
            evidence_count: 0,
            evidence_by_harness: { "claude-code": 0, codex: 0, cursor: 0, antigravity: 0 },
            model_calls: 0,
            cache_hits: 0,
            outcomes: [],
            completed_at: new Date().toISOString(),
          };
        },
        waitForWake: () => sleep(5),
        codeWatch: changingWatch(Number.POSITIVE_INFINITY),
        async relaunch() {
          relaunched = true;
          const fresh = liveStatus(newCode, { nonce: "fresh-generation" }).record;
          writeFileSync(semanticPaths(root).service, JSON.stringify(fresh));
        },
      });
      while (!readSemanticServiceStatus(root).running) await sleep(5);
      const result = await ensureSemanticServiceRunning(root, {
        start: async () => {
          throw new Error("the reader relaunches itself; the launcher must not start one");
        },
        isActive: () => true,
        currentCode: () => newCode,
        replacementTimeoutMs: 5_000,
      });
      const terminal = await daemon;
      expect(result.state).toBe("replaced");
      expect(result.status?.record?.nonce).toBe("fresh-generation");
      expect(terminal.exit_reason).toBe("replacement_requested");
      expect(relaunched).toBe(true);
      expect(completed).toBe(calls);
      expect(signals).toEqual([]);
      expect(existsSync(semanticReplacePath(root))).toBe(false);
    } finally {
      process.kill = originalKill;
    }
  });
});
