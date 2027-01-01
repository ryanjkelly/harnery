import { Database } from "bun:sqlite";
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { removeDir } from "../../../../../tests/helpers/remove-dir.ts";
import { readCodexArchiveObservationsV3 } from "../../../agents/codex-archive-v3.ts";
import { evaluateStopHook } from "../../../agents/rules/stop-hook.ts";
import {
  listSessionFinalizationRequestsV3,
  observeHostDisappearedV3,
  reconcileSessionFinalizationV3,
  requestSessionEndExplicitV3,
} from "../../../agents/session-finalizer-v3.ts";
import {
  describeLiveAuthorityBlockV3,
  liveAuthorityBlockHintV3,
  liveAuthorityBlockV3,
} from "../../../agents/state/live-coordination-view.ts";
import { resolveTurnChanges } from "../../../agents/turn-changes.ts";
import { resolveTurnElapsed } from "../../../agents/turn-elapsed.ts";
import { resolveTurnRange } from "../../../agents/turn-range.ts";
import { codexMidFlightDiagnosticContext } from "../../../hooks/adapter/behaviors/codex.ts";
import { type ParsedPayload, parsePayload } from "../../../hooks/adapter/parse.ts";
import { clearRuntimeTelemetryCachesForTest } from "../../../hooks/adapter/runtime-telemetry.ts";
import { stableScopeId } from "../../../run/scope-id.ts";
import { acquireNoClobberLease } from "../../../storage/no-clobber-lease.ts";
import { adjacentAdditiveDigestsV3 } from "../__fixtures__/ledger-replay.ts";
import { restampStoredEventDigestsV3 } from "../__fixtures__/stored-event-digest.ts";
import { buildEventV3 } from "../builder.ts";
import { canonicalJsonV3, sha256V3 } from "../canonical.ts";
import { adapterCapabilityProfileDigestV3 } from "../capabilities.ts";
import type { EventV3 } from "../contract.ts";
import {
  type CandidateGenesisManifestV3,
  type CandidateProfileV3,
  candidateProfileDigestV3,
  EVENT_V3_GENESIS_MANIFEST,
} from "../control.ts";
import { repairEventV3ControlPair } from "../control-writer.ts";
import { loadOrCreateFingerprintKeyStoreV3 } from "../fingerprint-keys.ts";
import { EVENT_V3_SCHEMA_DIGEST } from "../generated.ts";
import { eventIdV3, generationIdV3 } from "../ids.ts";
import { projectLatencyV3 } from "../latency.ts";
import { recordLiveHookSignalV3, resolveLiveEventLedgerRouteV3 } from "../live-routing.ts";
import { reduceSafetyProjectionV3 } from "../projection.ts";
import { readLedgerV3 } from "../reader.ts";
import { readToolFailureDetailsV3 } from "../tool-failure-details.ts";
import { eventV3Paths, writeEventV3 } from "../writer.ts";
import {
  drainHookIntakeSpoolV3,
  drainHookSessionIntakeV3,
  listHookProducerStateRecordsV3,
  publishHookProducerStateForTestV3,
  readHookProducerStateV3,
  reconcilePendingRuntimeContextV3,
  recordApprovedSessionEndV3,
  recordDelegatedChildSessionV3,
  recordHookSignalV3,
  scanHookProducerStateRecordsV3,
} from "./recorder.ts";

const roots: string[] = [];

// These synchronous cases own fresh roots, so only the recorder's retry waits
// can fire inside the callback. Publish real transcript bytes at that boundary
// without racing child-process startup or the host's scheduler.
function withRecorderWaits<T>(
  action: () => T,
  onWait?: (delays: number[]) => void,
): { result: T; delays: number[] } {
  const delays: number[] = [];
  const wait = spyOn(Atomics, "wait").mockImplementation((_cell, _index, _value, timeout) => {
    delays.push(timeout ?? 0);
    onWait?.(delays);
    return "timed-out";
  });
  try {
    return { result: action(), delays };
  } finally {
    wait.mockRestore();
  }
}

afterEach(() => {
  for (const root of roots.splice(0)) removeDir(root);
});

describe("event ledger V3 persistent hook recorder", () => {
  test("links native-prompt retries across late recoveries without contaminating a newer open turn", () => {
    const root = candidateRoot();
    const session_id = "linked-recovery-session";
    const epoch = Date.parse("2026-11-04T12:00:00.000Z");
    const record = (
      signal: Parameters<typeof recordHookSignalV3>[0]["signal"],
      second: number,
      values: Partial<ParsedPayload> = {},
      turnRitual?: Parameters<typeof recordHookSignalV3>[0]["turn_ritual"],
    ) =>
      recordHookSignalV3({
        ...baseInput(root, signal, parsed({ session_id, turn_id: "original-prompt", ...values })),
        observed_at: new Date(epoch + second * 1000).toISOString(),
        monotonic_ns: String(BigInt(second + 10) * 1_000_000_000n),
        turn_ritual: turnRitual,
      });
    const events = () => readLedgerV3(root).events.map(({ event }) => event);
    record("session-start", -1);
    record("user-prompt-submit", 0);
    record("pre-tool-use", 10, {
      tool_use_id: "original-edit",
      tool_name: "apply_patch",
      tool_input: "*** Begin Patch\n*** Add File: example.txt\n+one\n+two\n*** End Patch",
    });
    record("post-tool-use", 11, { tool_use_id: "original-edit", tool_name: "apply_patch" });
    record("stop", 600);
    record("pre-tool-use", 605, { tool_use_id: "first-retry", tool_name: "Read" });
    record("post-tool-use", 606, { tool_use_id: "first-retry", tool_name: "Read" });
    let rows = events();
    let starts = rows.filter((event) => event.event_type === "turn.started");
    const turnId = (index: number) => (starts[index]!.scope as { turn_id: string }).turn_id;
    expect(starts).toHaveLength(2);
    expect(starts[1]?.payload.continues_turn_id).toBe(turnId(0));
    expect(starts[1]?.payload.stop_remediation).toBeUndefined();
    expect(resolveTurnElapsed(rows, "inst_fixture", epoch + 615_000)).toEqual({
      secs: 615,
      complete: false,
      remediation_restarts: 1,
    });
    expect(resolveTurnChanges(rows, "inst_fixture", epoch + 615_000)).toMatchObject({
      added: 2,
      removed: 0,
      measured_tools: 2,
    });

    record("stop", 620);
    record("pre-tool-use", 625, { tool_use_id: "second-retry", tool_name: "Read" });
    record("post-tool-use", 626, { tool_use_id: "second-retry", tool_name: "Read" });
    rows = events();
    starts = rows.filter((event) => event.event_type === "turn.started");
    expect(starts[2]?.payload.continues_turn_id).toBe(turnId(1));
    expect(resolveTurnElapsed(rows, "inst_fixture", epoch + 630_000)?.secs).toBe(630);
    expect(resolveTurnRange(rows, "inst_fixture", epoch + 630_000)?.continuationCount).toBe(2);
    record("stop", 640);

    record("user-prompt-submit", 700, { turn_id: "new-prompt" });
    record("pre-tool-use", 701, {
      turn_id: "new-prompt",
      tool_use_id: "new-prompt-edit",
      tool_name: "apply_patch",
      tool_input: "*** Begin Patch\n*** Add File: new.txt\n+new\n+work\n+here\n*** End Patch",
    });
    record("post-tool-use", 702, {
      turn_id: "new-prompt",
      tool_use_id: "new-prompt-edit",
      tool_name: "apply_patch",
    });
    expect(
      record("pre-tool-use", 703, {
        tool_use_id: "late-open-edit",
        tool_name: "apply_patch",
        tool_input: "*** Begin Patch\n*** Add File: stale.txt\n+unrelated\n*** End Patch",
      }).state,
    ).toBe("ignored");
    expect(
      record("post-tool-use", 704, {
        tool_use_id: "late-open-edit",
        tool_name: "apply_patch",
      }).state,
    ).toBe("ignored");
    expect(resolveTurnChanges(events(), "inst_fixture", epoch + 705_000)).toMatchObject({
      added: 3,
      measured_tools: 1,
    });
    record("stop", 710, { turn_id: "new-prompt" });
    record("pre-tool-use", 715, {
      turn_id: "new-prompt",
      tool_use_id: "new-prompt-first-retry",
      tool_name: "Read",
    });
    record("post-tool-use", 716, {
      turn_id: "new-prompt",
      tool_use_id: "new-prompt-first-retry",
      tool_name: "Read",
    });
    record("stop", 720, { turn_id: "new-prompt" });
    const cached = listHookProducerStateRecordsV3(root).find(
      ({ state }) => state.adapter === "claude-code",
    )!;
    const priorState = JSON.parse(readFileSync(cached.path, "utf8")) as Record<string, unknown>;
    delete priorState.latest_operator_turn_id;
    writeFileSync(cached.path, `${JSON.stringify(priorState)}\n`);
    record("pre-tool-use", 725, { tool_use_id: "late-original", tool_name: "Read" });
    record("post-tool-use", 726, { tool_use_id: "late-original", tool_name: "Read" });
    expect(
      record("pre-tool-use", 735, {
        turn_id: "new-prompt",
        tool_use_id: "new-prompt-second-retry",
        tool_name: "apply_patch",
        tool_input: "*** Begin Patch\n*** Add File: retry.txt\n+retained\n*** End Patch",
      }).state,
    ).toBe("recorded");
    expect(
      record("post-tool-use", 736, {
        turn_id: "new-prompt",
        tool_use_id: "new-prompt-second-retry",
        tool_name: "apply_patch",
      }).state,
    ).toBe("recorded");
    rows = events();
    starts = rows.filter((event) => event.event_type === "turn.started");
    expect(starts).toHaveLength(7);
    expect(starts[5]?.payload.continues_turn_id).toBe(turnId(2));
    expect(starts[6]?.payload.continues_turn_id).toBe(turnId(4));
    expect(resolveTurnRange(rows, "inst_fixture", epoch + 750_000)?.latest.scope.turn_id).toBe(
      turnId(6),
    );
    expect(
      resolveTurnRange(rows, "inst_fixture", epoch + 750_000)?.starts.map(
        (event) => event.scope.turn_id,
      ),
    ).toEqual([turnId(3), turnId(4), turnId(6)]);
    expect(resolveTurnElapsed(rows, "inst_fixture", epoch + 750_000)).toEqual({
      secs: 50,
      complete: false,
      remediation_restarts: 2,
    });
    expect(resolveTurnChanges(rows, "inst_fixture", epoch + 750_000)).toMatchObject({
      added: 4,
      removed: 0,
      measured_tools: 3,
    });
    record("stop", 750, { turn_id: "new-prompt" });
    record("post-tool-use", 755, { tool_use_id: "late-original-post", tool_name: "Read" });
    record(
      "stop",
      760,
      { turn_id: "new-prompt" },
      {
        status_box_present: true,
        status_box_present_strict: true,
        session_name_required: false,
        session_name_present: false,
      },
    );
    rows = events();
    const finalRange = resolveTurnRange(rows, "inst_fixture", epoch + 765_000);
    const finalTerminal = rows.filter((event) => event.event_type === "turn.completed").at(-1)!;
    expect(finalRange).not.toBeNull();
    expect((finalTerminal.scope as { turn_id: string }).turn_id).toBe(
      finalRange!.latest.scope.turn_id,
    );
    expect(finalTerminal.payload).toMatchObject({
      ritual: { status_box_present_strict: { state: "observed", value: true } },
    });
    expect(resolveTurnElapsed(rows, "inst_fixture", epoch + 765_000)).toEqual({
      secs: 60,
      complete: true,
      remediation_restarts: 3,
    });
    expect(resolveTurnChanges(rows, "inst_fixture", epoch + 765_000)?.added).toBe(4);
    const diagnosticsDir = join(root, ".harnery", "ledgers", "v3", "diagnostics");
    const ignored = readdirSync(diagnosticsDir).filter((name) =>
      name.startsWith("stale_native_turn_tool_ignored-"),
    );
    expect(ignored).toHaveLength(2);
    expect(
      ignored.map((name) => readFileSync(join(diagnosticsDir, name), "utf8")).join("\n"),
    ).toContain("native_turn_origin_mismatch");
    expect(readLedgerV3(root).complete).toBeTrue();
  }, 30_000);

  test.each([
    false,
    true,
  ])("initializes format-3 origin maps with obsolete metadata=%s", (obsolete) => {
    const root = candidateRoot();
    const session_id = "missing-turn-origin-map";
    recordHookSignalV3(baseInput(root, "session-start", parsed({ session_id })));
    const record = listHookProducerStateRecordsV3(root).find(
      ({ state }) => state.adapter === "claude-code",
    );
    if (!record) throw new Error("missing hook producer");
    const existing = JSON.parse(readFileSync(record.path, "utf8")) as Record<string, unknown>;
    expect(existing.format_version).toBe(3);
    delete existing.closed_turn_origins;
    if (obsolete) existing.last_closed_turn_origin_id = `tid_${"a".repeat(64)}`;
    writeFileSync(record.path, JSON.stringify(existing));
    const loaded = readHookProducerStateV3(root, "claude-code", session_id);
    if (!loaded) throw new Error("missing canonical loaded state");
    expect(loaded.closed_turn_origins).toEqual({});
    expect(Object.hasOwn(loaded, "last_closed_turn_origin_id")).toBeFalse();
    expect(
      recordHookSignalV3(
        baseInput(root, "user-prompt-submit", parsed({ session_id, turn_id: "current" })),
      ).state,
    ).toBe("recorded");
    expect(
      (JSON.parse(readFileSync(record.path, "utf8")) as Record<string, unknown>)
        .closed_turn_origins,
    ).toEqual({});
    expect(
      Object.hasOwn(JSON.parse(readFileSync(record.path, "utf8")), "last_closed_turn_origin_id"),
    ).toBeFalse();
  });

  test("prunes closed turn origins together with the bounded closed turn IDs", () => {
    const root = candidateRoot();
    const session_id = "bounded-turn-origins";
    recordHookSignalV3(baseInput(root, "session-start", parsed({ session_id })));
    recordHookSignalV3(
      baseInput(root, "user-prompt-submit", parsed({ session_id, turn_id: "current" })),
    );
    const record = listHookProducerStateRecordsV3(root).find(
      ({ state }) => state.adapter === "claude-code",
    );
    if (!record) throw new Error("missing hook producer");
    const closed = Array.from(
      { length: 16 },
      (_, index) => `tid_${(index + 1).toString(16).padStart(64, "0")}` as const,
    );
    record.state.closed_turn_ids = closed;
    record.state.closed_turn_origins = Object.fromEntries(closed.map((turnId) => [turnId, turnId]));
    publishHookProducerStateForTestV3(root, record.path, record.state);
    expect(
      recordHookSignalV3(baseInput(root, "stop", parsed({ session_id, turn_id: "current" }))).state,
    ).toBe("recorded");
    const after = readHookProducerStateV3(root, "claude-code", session_id);
    if (!after) throw new Error("missing hook producer after Stop");
    expect(after.closed_turn_ids).toHaveLength(16);
    expect(Object.keys(after.closed_turn_origins)).toHaveLength(16);
    expect(after.closed_turn_origins[closed[0]!]).toBeUndefined();
    expect(
      after.closed_turn_ids.every((turnId) => after.closed_turn_origins[turnId] !== undefined),
    ).toBeTrue();
  });

  test("never reports proposed line counts when an edit fails", () => {
    const root = candidateRoot();
    const session_id = "failed-edit-session";
    recordHookSignalV3(baseInput(root, "session-start", parsed({ session_id })));
    recordHookSignalV3(
      baseInput(root, "user-prompt-submit", parsed({ session_id, turn_id: "one" })),
    );
    for (const [index, signal] of (["post-tool-use-failure", "post-tool-use"] as const).entries()) {
      const tool = { session_id, tool_use_id: `failed-${index}`, tool_name: "apply_patch" };
      recordHookSignalV3(
        baseInput(
          root,
          "pre-tool-use",
          parsed({
            ...tool,
            tool_input: {
              command: "*** Begin Patch\n*** Add File: example.txt\n+new\n*** End Patch",
            },
          }),
        ),
      );
      recordHookSignalV3(
        baseInput(root, signal, parsed({ ...tool, tool_response: { isError: true } })),
      );
    }
    const terminals = readLedgerV3(root)
      .events.map((item) => item.event)
      .filter((event) => event.event_type === "tool.completed");
    expect(terminals).toHaveLength(2);
    for (const event of terminals)
      expect(event.payload.line_changes?.state).toBe("expected_but_missing");
  });

  test("keeps failure text out of the ledger and in the private detail store", () => {
    const root = candidateRoot();
    const session_id = "failure-detail-session";
    recordHookSignalV3(baseInput(root, "session-start", parsed({ session_id })));
    recordHookSignalV3(
      baseInput(root, "user-prompt-submit", parsed({ session_id, turn_id: "one" })),
    );
    const tool = { session_id, tool_use_id: "read-missing", tool_name: "Read" };
    recordHookSignalV3(
      baseInput(root, "pre-tool-use", parsed({ ...tool, tool_input: { file_path: "gone.ts" } })),
    );
    recordHookSignalV3(
      baseInput(
        root,
        "post-tool-use-failure",
        parsed({
          ...tool,
          tool_input: { file_path: "gone.ts" },
          raw: { error: "PRIVATE_FAILURE_TEXT" },
        }),
      ),
    );
    const ledger = readLedgerV3(root);
    const failed = ledger.events
      .map((item) => item.event)
      .find((event) => event.event_type === "tool.completed");
    if (!failed) throw new Error("missing failed completion");
    expect(JSON.stringify(ledger.events)).not.toContain("PRIVATE_FAILURE_TEXT");
    const details = readToolFailureDetailsV3(root, new Set([failed.event_id]));
    expect(details.get(failed.event_id)?.error).toBe("PRIVATE_FAILURE_TEXT");
    expect(details.get(failed.event_id)?.input).toBe("gone.ts");
  });

  test("retains only edit counts across hooks and records successful edits once", () => {
    const root = candidateRoot();
    const session_id = "line-count-session";
    recordHookSignalV3(baseInput(root, "session-start", parsed({ session_id })));
    recordHookSignalV3(
      baseInput(root, "user-prompt-submit", parsed({ session_id, turn_id: "one" })),
    );
    const toolPayload = {
      session_id,
      tool_use_id: "patch-one",
      tool_name: "apply_patch",
      tool_input:
        "*** Begin Patch\n*** Add File: example.txt\n+PRIVATE_FILE_CONTENT\n+second\n*** End Patch",
    };
    recordHookSignalV3(baseInput(root, "pre-tool-use", parsed(toolPayload)));
    // The completion has no tool input; the producer must use its persisted counts.
    const completion = baseInput(
      root,
      "post-tool-use",
      parsed({ session_id, tool_use_id: "patch-one", tool_name: "apply_patch" }),
    );
    recordHookSignalV3(completion);
    recordHookSignalV3(completion);
    const ledger = readLedgerV3(root);
    expect(ledger.complete).toBeTrue();
    const terminals = ledger.events
      .map((item) => item.event)
      .filter((event) => event.event_type === "tool.completed");
    expect(terminals).toHaveLength(1);
    expect(terminals[0]?.payload.line_changes).toEqual({
      state: "observed",
      value: { added: 2, removed: 0 },
      attestation: "derived",
      confidence: "high",
    });
    expect(JSON.stringify(ledger.events)).not.toContain("PRIVATE_FILE_CONTENT");
    const producerFiles = readdirSync(
      join(root, ".harnery/ledgers/v3/private-producers/claude-code"),
    ).filter((name) => name.endsWith(".json"));
    for (const file of producerFiles)
      expect(
        readFileSync(join(root, ".harnery/ledgers/v3/private-producers/claude-code", file), "utf8"),
      ).not.toContain("PRIVATE_FILE_CONTENT");
  });

  test("describes Codex mid-flight recovery without recording environment values", () => {
    expect(
      codexMidFlightDiagnosticContext(parsed({ session_id: "private-thread-id" }), {
        WSLENV: "SECRET_TOKEN/u:CODEX_THREAD_ID:PATH/p:SECRET_TOKEN",
        CODEX_THREAD_ID: "private-thread-id",
        SECRET_TOKEN: "must-not-appear",
      }),
    ).toEqual({
      thread_id_present: true,
      wslenv_present: true,
      wslenv_names: "CODEX_THREAD_ID:PATH:SECRET_TOKEN",
      identity_recovery_source: "native_session_id",
    });
  });

  test("is inert without an exact candidate or active gate", () => {
    const result = recordHookSignalV3({
      ...baseInput(temporaryRoot(), "session-start", parsed({ session_id: "native" })),
      mode: "active",
    });
    expect(result).toEqual({ state: "gate_closed", reason: "closed" });
  });

  test("preserves generation, sequence, turn, span, timing, and privacy across hook processes", () => {
    const root = candidateRoot();
    const nativeSession = "native-account-session";
    const start = recordHookSignalV3(
      baseInput(root, "session-start", parsed({ session_id: nativeSession, model: "sonnet" })),
    );
    const turn = recordHookSignalV3(
      baseInput(
        root,
        "user-prompt-submit",
        parsed({ session_id: nativeSession, turn_id: "turn-secret", prompt: "patient secret" }),
      ),
    );
    const requested = recordHookSignalV3({
      ...baseInput(
        root,
        "pre-tool-use",
        parsed({
          session_id: nativeSession,
          tool_use_id: "tool-secret",
          tool_name: "Read",
          tool_input: { file_path: "/workspace/project/src/index.ts", token: "API_SECRET_123" },
        }),
      ),
      monotonic_ns: "1000000000",
    });
    const completed = recordHookSignalV3({
      ...baseInput(
        root,
        "post-tool-use",
        parsed({
          session_id: nativeSession,
          tool_use_id: "tool-secret",
          tool_name: "Read",
          tool_response: "private output",
        }),
      ),
      monotonic_ns: "1250000000",
    });

    expect([start.state, turn.state, requested.state, completed.state]).toEqual([
      "recorded",
      "recorded",
      "recorded",
      "recorded",
    ]);
    expect(existsSync(join(root, ".harnery/private/v3-producers"))).toBeFalse();
    expect(
      readdirSync(join(root, ".harnery/ledgers/v3/private-producers/claude-code")).filter((name) =>
        name.endsWith(".json"),
      ),
    ).toHaveLength(1);
    const events = readLedgerV3(root).events.map(({ event }) => event);
    const hookEvents = events.filter((event) => event.producer.producer_id === "prd_hook");
    expect(hookEvents.map((event) => event.producer.sequence)).toEqual([1, 2, 3, 4]);
    expect(
      new Set(hookEvents.map((event) => (event.scope as { generation_id: string }).generation_id))
        .size,
    ).toBe(1);
    expect((hookEvents[0]?.links as { caused_by: string[] }).caused_by).toEqual([
      events[0]?.event_id,
    ]);
    const toolEvents = hookEvents.filter(
      (event) => event.event_type === "tool.requested" || event.event_type === "tool.completed",
    );
    expect(
      new Set(toolEvents.map((event) => (event.links as { span_id: string }).span_id)).size,
    ).toBe(1);
    const completion = hookEvents.find((event) => event.event_type === "tool.completed");
    expect(completion?.payload.duration_ms).toEqual({
      state: "observed",
      value: 250,
      attestation: "native",
      confidence: "exact",
    });
    const durable = readFileSync(eventV3Paths(root).active, "utf8");
    const state = readHookProducerStateV3(root, "claude-code", nativeSession);
    expect(`${durable}${JSON.stringify(state)}`).not.toContain("patient secret");
    expect(`${durable}${JSON.stringify(state)}`).not.toContain("API_SECRET_123");
    expect(`${durable}${JSON.stringify(state)}`).not.toContain("private output");
    expect(`${durable}${JSON.stringify(state)}`).not.toContain(nativeSession);
  });

  test("keeps mid-flight tool counts in their original turn scope", () => {
    const root = candidateRoot("codex");
    const nativeSession = "codex-mid-flight-tool-scope";
    const recordTool = (turnId: string, toolId: string) => {
      const payload = parsed({
        session_id: nativeSession,
        turn_id: turnId,
        tool_use_id: toolId,
        tool_name: "Bash",
      });
      expect(recordHookSignalV3(baseInput(root, "pre-tool-use", payload, "codex")).state).toBe(
        "recorded",
      );
      expect(recordHookSignalV3(baseInput(root, "post-tool-use", payload, "codex")).state).toBe(
        "recorded",
      );
    };

    for (let index = 0; index < 9; index += 1) {
      recordTool("pre-boundary", `pre-boundary-${index}`);
    }
    recordHookSignalV3(
      baseInput(
        root,
        "user-prompt-submit",
        parsed({ session_id: nativeSession, turn_id: "native-turn-one" }),
        "codex",
      ),
    );
    for (let index = 0; index < 4; index += 1) {
      recordTool("native-turn-one", `native-one-${index}`);
    }
    recordHookSignalV3(
      baseInput(
        root,
        "stop",
        parsed({ session_id: nativeSession, turn_id: "native-turn-one" }),
        "codex",
      ),
    );
    recordHookSignalV3(
      baseInput(
        root,
        "user-prompt-submit",
        parsed({ session_id: nativeSession, turn_id: "native-turn-two" }),
        "codex",
      ),
    );
    for (let index = 0; index < 2; index += 1) {
      recordTool("native-turn-two", `native-two-${index}`);
    }
    recordHookSignalV3(
      baseInput(
        root,
        "stop",
        parsed({ session_id: nativeSession, turn_id: "native-turn-two" }),
        "codex",
      ),
    );

    const ledger = readLedgerV3(root);
    const events = ledger.events.map(({ event }) => event);
    const requests = events.filter((event) => event.event_type === "tool.requested");
    const toolTerminals = events.filter((event) => event.event_type === "tool.completed");
    const turnTerminals = events.filter((event) => event.event_type === "turn.completed");
    expect(requests).toHaveLength(15);
    expect(toolTerminals).toHaveLength(15);
    // The nine pre-boundary tools onboarded the session mid-flight, which now
    // opens the turn they ran in; the first native prompt closes it.
    expect(turnTerminals).toHaveLength(3);

    for (const terminal of turnTerminals) {
      if (terminal.event_type !== "turn.completed") continue;
      const turnId = (terminal.scope as { turn_id: string }).turn_id;
      const scopedRequests = requests.filter(
        (event) => (event.scope as { turn_id?: string }).turn_id === turnId,
      );
      expect(terminal.payload.tool_call_count).toEqual({
        state: "observed",
        value: scopedRequests.length,
        attestation: "derived",
        confidence: "exact",
      });
    }
    expect(
      turnTerminals.map((terminal) =>
        terminal.event_type === "turn.completed" &&
        terminal.payload.tool_call_count.state === "observed"
          ? terminal.payload.tool_call_count.value
          : undefined,
      ),
    ).toEqual([9, 4, 2]);
    for (const turn of projectLatencyV3(ledger).turns) {
      if (turn.tool_ms.state === "unknown") {
        expect(turn.tool_ms.reasons).not.toContain("tool_terminal_count_mismatch");
      }
    }
  }, 30_000);

  test("keeps one canonical start when Codex repeats a prompt inside an open turn", () => {
    const root = candidateRoot("codex");
    const nativeSession = "codex-repeated-prompt";
    const nativeTurn = "native-turn";
    const recordTool = (toolId: string, opened: string, closed: string) => {
      const payload = parsed({
        session_id: nativeSession,
        turn_id: nativeTurn,
        tool_use_id: toolId,
        tool_name: "Bash",
        tool_input: { command: `private-${toolId}` },
      });
      recordHookSignalV3({
        ...baseInput(root, "pre-tool-use", payload, "codex"),
        monotonic_ns: opened,
      });
      recordHookSignalV3({
        ...baseInput(
          root,
          "post-tool-use",
          parsed({ ...payload, tool_response: `private-response-${toolId}` }),
          "codex",
        ),
        monotonic_ns: closed,
      });
    };

    recordHookSignalV3(
      baseInput(root, "session-start", parsed({ session_id: nativeSession }), "codex"),
    );
    const firstObservedAt = new Date().toISOString();
    const firstStart = recordHookSignalV3({
      ...baseInput(
        root,
        "user-prompt-submit",
        parsed({ session_id: nativeSession, turn_id: nativeTurn, prompt: "private prompt one" }),
        "codex",
      ),
      observed_at: firstObservedAt,
      monotonic_ns: "1000000000",
      hook_name: "UserPromptSubmit",
      hook_duration_ms: 5,
    });
    recordTool("tool-one", "2000000000", "3000000000");
    const secondStart = recordHookSignalV3({
      ...baseInput(
        root,
        "user-prompt-submit",
        parsed({ session_id: nativeSession, turn_id: nativeTurn, prompt: "private prompt two" }),
        "codex",
      ),
      monotonic_ns: "4000000000",
      hook_name: "UserPromptSubmit",
      hook_duration_ms: 6,
    });
    recordTool("tool-two", "5000000000", "6000000000");
    const thirdStart = recordHookSignalV3({
      ...baseInput(
        root,
        "user-prompt-submit",
        parsed({ session_id: nativeSession, turn_id: nativeTurn, prompt: "private prompt three" }),
        "codex",
      ),
      monotonic_ns: "7000000000",
      hook_name: "UserPromptSubmit",
      hook_duration_ms: 7,
    });
    recordTool("tool-three", "8000000000", "9000000000");
    recordHookSignalV3({
      ...baseInput(
        root,
        "stop",
        parsed({ session_id: nativeSession, turn_id: nativeTurn }),
        "codex",
      ),
      monotonic_ns: "10000000000",
    });

    expect(firstStart.state).toBe("recorded");
    expect(secondStart).toEqual({ state: "ignored" });
    expect(thirdStart).toEqual({ state: "ignored" });
    const ledger = readLedgerV3(root);
    const events = ledger.events.map(({ event }) => event);
    const starts = events.filter((event) => event.event_type === "turn.started");
    const requests = events.filter((event) => event.event_type === "tool.requested");
    const toolTerminals = events.filter((event) => event.event_type === "tool.completed");
    const terminal = events.find((event) => event.event_type === "turn.completed");
    expect(starts).toHaveLength(1);
    expect(requests).toHaveLength(3);
    expect(toolTerminals).toHaveLength(3);
    if (starts[0]?.event_type !== "turn.started" || terminal?.event_type !== "turn.completed") {
      throw new Error("turn boundary fixture did not close");
    }
    expect(terminal.payload.span.open_event_id).toBe(starts[0].event_id);
    expect(terminal.payload.span.opened_at).toBe(starts[0].time.observed_at);
    expect(terminal.payload.tool_call_count).toMatchObject({ state: "observed", value: 3 });
    expect(terminal.payload.harness).toMatchObject({
      state: "observed",
      value: {
        hook_time_ms: 18,
        hook_count: 3,
        slowest_hook: "UserPromptSubmit",
        slowest_hook_ms: 7,
      },
    });
    expect(
      new Set(
        [...requests, ...toolTerminals, terminal].map(
          (event) => (event.scope as { turn_id: string }).turn_id,
        ),
      ).size,
    ).toBe(1);
    expect(readHookProducerStateV3(root, "codex", nativeSession)?.turn_ordinal).toBe(1);

    const diagnosticsDir = join(root, ".harnery/ledgers/v3/diagnostics");
    const diagnostics = readdirSync(diagnosticsDir)
      .filter((name) => name.startsWith("duplicate_turn_start_suppressed-"))
      .map((name) => readFileSync(join(diagnosticsDir, name), "utf8"));
    expect(diagnostics).toHaveLength(2);
    expect(diagnostics.join("\n")).not.toContain("private prompt");
    const durable = readFileSync(eventV3Paths(root).active, "utf8");
    expect(`${durable}\n${diagnostics.join("\n")}`).not.toContain("private-tool");
    expect(`${durable}\n${diagnostics.join("\n")}`).not.toContain("private-response");
  }, 30_000);

  // This case deliberately persists 42 tool pairs across recovery boundaries.
  // Allow durable I/O on a shared runner; the assertions prove behavior.
  test("keeps Claude post-stop tools out of the next native turn", () => {
    const root = candidateRoot("claude-code");
    const nativeSession = "claude-post-stop-tools";
    const postStopRequestIds: string[] = [];
    const recordTool = (turnId: string, toolId: string, collect = false) => {
      const payload = parsed({
        session_id: nativeSession,
        turn_id: turnId,
        tool_use_id: toolId,
        tool_name: "Bash",
      });
      const request = recordHookSignalV3(baseInput(root, "pre-tool-use", payload, "claude-code"));
      expect(request.state).toBe("recorded");
      if (collect && request.state === "recorded") {
        postStopRequestIds.push(request.event.event_id);
      }
      expect(
        recordHookSignalV3(baseInput(root, "post-tool-use", payload, "claude-code")).state,
      ).toBe("recorded");
    };

    recordHookSignalV3(
      baseInput(root, "session-start", parsed({ session_id: nativeSession }), "claude-code"),
    );
    recordHookSignalV3(
      baseInput(
        root,
        "user-prompt-submit",
        parsed({ session_id: nativeSession, turn_id: "claude-turn-one" }),
        "claude-code",
      ),
    );
    recordTool("claude-turn-one", "first-turn-tool");

    // The first Stop is lost. A different native prompt must close turn one
    // before opening a fresh canonical span for turn two.
    recordHookSignalV3(
      baseInput(
        root,
        "user-prompt-submit",
        parsed({ session_id: nativeSession, turn_id: "claude-turn-two" }),
        "claude-code",
      ),
    );
    recordTool("claude-turn-two", "second-turn-tool");
    recordHookSignalV3(
      baseInput(
        root,
        "stop",
        parsed({ session_id: nativeSession, turn_id: "claude-turn-two" }),
        "claude-code",
      ),
    );

    for (let index = 0; index < 34; index += 1) {
      recordTool("claude-turn-two", `post-stop-${index}`, true);
    }

    recordHookSignalV3(
      baseInput(
        root,
        "user-prompt-submit",
        parsed({ session_id: nativeSession, turn_id: "claude-turn-three" }),
        "claude-code",
      ),
    );
    for (let index = 0; index < 6; index += 1) {
      recordTool("claude-turn-three", `third-turn-${index}`);
    }
    recordHookSignalV3(
      baseInput(
        root,
        "stop",
        parsed({ session_id: nativeSession, turn_id: "claude-turn-three" }),
        "claude-code",
      ),
    );

    const ledger = readLedgerV3(root);
    const events = ledger.events.map(({ event }) => event);
    const starts = events.filter((event) => event.event_type === "turn.started");
    const turnTerminals = events.filter((event) => event.event_type === "turn.completed");
    const requests = events.filter((event) => event.event_type === "tool.requested");
    const toolTerminals = events.filter((event) => event.event_type === "tool.completed");
    expect(starts).toHaveLength(4);
    expect(turnTerminals).toHaveLength(4);
    expect(requests).toHaveLength(42);
    expect(toolTerminals).toHaveLength(42);

    for (const terminal of turnTerminals) {
      if (terminal.event_type !== "turn.completed") continue;
      const turnId = (terminal.scope as { turn_id: string }).turn_id;
      const start = starts.find(
        (candidate) => (candidate.scope as { turn_id?: string }).turn_id === turnId,
      );
      if (start?.event_type !== "turn.started") throw new Error("turn start missing");
      expect(terminal.payload.span.open_event_id).toBe(start.event_id);
      expect(terminal.payload.span.opened_at).toBe(start.time.observed_at);
    }

    const exactCounts = turnTerminals.map((terminal) =>
      terminal.event_type === "turn.completed" &&
      terminal.payload.tool_call_count.state === "observed"
        ? terminal.payload.tool_call_count.value
        : undefined,
    );
    expect(exactCounts).toEqual([1, 1, 34, 6]);

    const closedNativeTurnId = (starts[1]?.scope as { turn_id: string }).turn_id;
    const recoveryTurnId = (starts[2]?.scope as { turn_id: string }).turn_id;
    const postStopRequests = events.filter((event) => postStopRequestIds.includes(event.event_id));
    expect(postStopRequests).toHaveLength(34);
    expect(
      new Set(postStopRequests.map((event) => (event.scope as { turn_id: string }).turn_id)),
    ).toEqual(new Set([recoveryTurnId]));
    expect(recoveryTurnId).not.toBe(closedNativeTurnId);

    for (const turn of projectLatencyV3(ledger).turns) {
      if (turn.tool_ms.state === "unknown") {
        expect(turn.tool_ms.reasons).not.toContain("tool_terminal_count_mismatch");
      }
    }
  }, 60_000);

  test("keeps different Cursor prompt ids inside one canonical turn", () => {
    const root = candidateRoot("cursor");
    const nativeSession = "cursor-steering-prompts";
    const epochMs = Date.parse("2026-08-19T12:00:00.000Z");
    const at = (monotonicNs: string) =>
      new Date(epochMs + Number(BigInt(monotonicNs) / 1_000_000n)).toISOString();
    const prompt = (turnId: string, monotonicNs: string, body: string) =>
      recordHookSignalV3({
        ...baseInput(
          root,
          "user-prompt-submit",
          parsed({
            conversation_id: nativeSession,
            turn_id: turnId,
            prompt: body,
          }),
          "cursor",
        ),
        observed_at: at(monotonicNs),
        monotonic_ns: monotonicNs,
      });
    const stop = (turnId: string, monotonicNs: string) =>
      recordHookSignalV3({
        ...baseInput(
          root,
          "stop",
          parsed({ conversation_id: nativeSession, turn_id: turnId }),
          "cursor",
        ),
        observed_at: at(monotonicNs),
        monotonic_ns: monotonicNs,
      });

    recordHookSignalV3({
      ...baseInput(root, "session-start", parsed({ conversation_id: nativeSession }), "cursor"),
      observed_at: at("0"),
      monotonic_ns: "0",
    });

    expect(prompt("cursor-turn-one", "1000000000", "private first prompt").state).toBe("recorded");
    expect(prompt("cursor-steering-one", "1239040000000", "private steering prompt one")).toEqual({
      state: "ignored",
    });
    expect(stop("cursor-steering-one", "1800020000000").state).toBe("recorded");

    expect(prompt("cursor-turn-two", "1801021000000", "private second prompt").state).toBe(
      "recorded",
    );
    expect(stop("cursor-turn-two", "1802021000000").state).toBe("recorded");

    expect(prompt("cursor-turn-three", "2000000000000", "private third prompt").state).toBe(
      "recorded",
    );
    expect(
      prompt("cursor-steering-three", "2131120000000", "private steering prompt three"),
    ).toEqual({ state: "ignored" });
    expect(stop("cursor-steering-three", "4690740000000").state).toBe("recorded");

    expect(prompt("cursor-turn-four", "4691000000000", "private fourth prompt").state).toBe(
      "recorded",
    );
    expect(stop("cursor-turn-four", "4692000000000").state).toBe("recorded");

    const ledger = readLedgerV3(root);
    const events = ledger.events.map(({ event }) => event);
    const starts = events.filter((event) => event.event_type === "turn.started");
    const terminals = events.filter((event) => event.event_type === "turn.completed");
    expect(starts).toHaveLength(4);
    expect(terminals).toHaveLength(4);
    expect(
      terminals.map((event) =>
        event.event_type === "turn.completed" && event.payload.span.duration_ms.state === "observed"
          ? event.payload.span.duration_ms.value
          : undefined,
      ),
    ).toEqual([1_799_020, 1_000, 2_690_740, 1_000]);

    for (const terminal of terminals) {
      if (terminal.event_type !== "turn.completed") continue;
      const turnId = (terminal.scope as { turn_id: string }).turn_id;
      const start = starts.find(
        (candidate) => (candidate.scope as { turn_id?: string }).turn_id === turnId,
      );
      if (start?.event_type !== "turn.started") throw new Error("Cursor turn start missing");
      expect(terminal.payload.span.open_event_id).toBe(start.event_id);
      expect(terminal.payload.span.opened_at).toBe(start.time.observed_at);
      expect((terminal.links as { span_id?: string }).span_id).toBe(
        (start.links as { span_id?: string }).span_id,
      );
      if (terminal.payload.span.duration_ms.state !== "observed") {
        throw new Error("Cursor turn duration missing");
      }
      expect(terminal.payload.span.duration_ms.value).toBe(
        Date.parse(terminal.time.observed_at) - Date.parse(start.time.observed_at),
      );
    }

    const latency = projectLatencyV3(ledger);
    expect(latency.turns).toHaveLength(4);
    expect(latency.diagnostics.map(({ code }) => code)).not.toContain("span_outside_turn");
    expect(readHookProducerStateV3(root, "cursor", nativeSession)?.turn_ordinal).toBe(4);

    const diagnosticsDir = join(root, ".harnery/ledgers/v3/diagnostics");
    const diagnostics = readdirSync(diagnosticsDir)
      .filter((name) => name.startsWith("duplicate_turn_start_suppressed-"))
      .map((name) => readFileSync(join(diagnosticsDir, name), "utf8"));
    expect(diagnostics).toHaveLength(2);
    expect(diagnostics.join("\n")).toContain("prompt_while_turn_open");
    expect(diagnostics.join("\n")).not.toContain("private steering prompt");
    expect(readFileSync(eventV3Paths(root).active, "utf8")).not.toContain("private");
  }, 15_000);

  test("carries Cursor response ritual evidence into Stop without retaining the reply", () => {
    const root = candidateRoot("cursor");
    const nativeSession = "cursor-response-ritual";
    const base = (signal: Parameters<typeof recordHookSignalV3>[0]["signal"]) =>
      baseInput(
        root,
        signal,
        parsed({ conversation_id: nativeSession, turn_id: "cursor-generation-one" }),
        "cursor",
      );

    expect(recordHookSignalV3(base("session-start")).state).toBe("recorded");
    expect(recordHookSignalV3(base("user-prompt-submit")).state).toBe("recorded");
    const response = recordHookSignalV3({
      ...base("after-agent-response"),
      turn_ritual: {
        status_box_present: true,
        status_box_present_strict: true,
        session_name_required: false,
        session_name_present: false,
      },
    });
    expect(["observed", "spooled"]).toContain(response.state);
    expect(
      recordHookSignalV3({
        ...base("stop"),
      }).state,
    ).toBe("recorded");

    const terminal = readLedgerV3(root)
      .events.map(({ event }) => event)
      .reverse()
      .find((event) => event.event_type === "turn.completed");
    expect(terminal?.payload).toMatchObject({
      ritual: {
        status_box_present: { state: "observed", value: true },
        status_box_present_strict: { state: "observed", value: true },
      },
    });
    expect(
      readHookProducerStateV3(root, "cursor", nativeSession)?.cursor_response_ritual,
    ).toBeUndefined();
  });

  test("recovers a Cursor Stop followup reply after the human turn already closed", () => {
    const root = candidateRoot("cursor");
    const nativeSession = "cursor-followup-ritual";
    const base = (signal: Parameters<typeof recordHookSignalV3>[0]["signal"]) =>
      baseInput(
        root,
        signal,
        parsed({ conversation_id: nativeSession, turn_id: "cursor-generation-one" }),
        "cursor",
      );
    const ritual = (present: boolean) => ({
      status_box_present: present,
      status_box_present_strict: present,
      session_name_required: false,
      session_name_present: false,
    });

    expect(recordHookSignalV3(base("session-start")).state).toBe("recorded");
    expect(recordHookSignalV3(base("user-prompt-submit")).state).toBe("recorded");
    expect(
      recordHookSignalV3({
        ...base("after-agent-response"),
        turn_ritual: ritual(false),
      }).state,
    ).toBe("observed");
    expect(recordHookSignalV3(base("stop")).state).toBe("recorded");

    const followup = recordHookSignalV3({
      ...base("after-agent-response"),
      turn_ritual: ritual(true),
    });
    expect(["observed", "spooled"]).toContain(followup.state);
    expect(followup.state).not.toBe("ignored");
    expect(recordHookSignalV3(base("stop")).state).toBe("recorded");

    const events = readLedgerV3(root).events.map(({ event }) => event);
    const starts = events.filter((event) => event.event_type === "turn.started");
    const terminals = events.filter((event) => event.event_type === "turn.completed");
    expect(starts).toHaveLength(2);
    expect(starts[1]?.payload).toMatchObject({ stop_remediation: true });
    expect(starts[1]?.payload.continues_turn_id).toBe(
      starts[0] && "turn_id" in starts[0].scope ? starts[0].scope.turn_id : undefined,
    );
    expect(starts[1]?.provenance.source_event).toBe("cursor.recovery");
    expect(terminals).toHaveLength(2);
    expect(terminals[0]?.payload).toMatchObject({
      ritual: { status_box_present_strict: { state: "observed", value: false } },
    });
    expect(terminals[1]?.payload).toMatchObject({
      ritual: { status_box_present_strict: { state: "observed", value: true } },
    });

    const diagnosticsDir = join(root, ".harnery/ledgers/v3/diagnostics");
    const recovered = existsSync(diagnosticsDir)
      ? readdirSync(diagnosticsDir).filter((name) =>
          name.startsWith("cursor_response_ritual_recovered_turn-"),
        )
      : [];
    expect(recovered.length).toBeGreaterThan(0);
    const unbound = existsSync(diagnosticsDir)
      ? readdirSync(diagnosticsDir).filter((name) =>
          name.startsWith("cursor_response_ritual_unbound-"),
        )
      : [];
    expect(unbound).toHaveLength(0);
    expect(
      evaluateStopHook(root, {
        rule: "stop-hook",
        instance_id: "inst_fixture",
        adapter: "cursor",
      }),
    ).toMatchObject({ allow: true, rule: "stop-hook.pure_prose_pass" });
  });

  test("accumulates bounded hook CLI time inside the active turn", () => {
    const root = candidateRoot();
    const nativeSession = "hook-timing-session";
    recordHookSignalV3({
      ...baseInput(root, "session-start", parsed({ session_id: nativeSession })),
      hook_name: "SessionStart",
      hook_duration_ms: 40,
    });
    recordHookSignalV3({
      ...baseInput(
        root,
        "user-prompt-submit",
        parsed({ session_id: nativeSession, turn_id: "turn-timing" }),
      ),
      hook_name: "UserPromptSubmit",
      hook_duration_ms: 12.8,
    });
    recordHookSignalV3({
      ...baseInput(
        root,
        "pre-tool-use",
        parsed({
          session_id: nativeSession,
          turn_id: "turn-timing",
          tool_use_id: "timed-tool",
          tool_name: "Bash",
        }),
      ),
      hook_name: "PreToolUse",
      hook_duration_ms: 30.4,
    });
    recordHookSignalV3({
      ...baseInput(
        root,
        "post-tool-use",
        parsed({
          session_id: nativeSession,
          turn_id: "turn-timing",
          tool_use_id: "timed-tool",
          tool_name: "Bash",
        }),
      ),
      hook_name: "Post Tool Use",
      hook_duration_ms: 5.9,
    });

    expect(readHookProducerStateV3(root, "claude-code", nativeSession)?.turn_harness).toEqual({
      hook_time_ms: 47,
      hook_count: 3,
      slowest_hook: "PreToolUse",
      slowest_hook_ms: 30,
    });

    recordHookSignalV3({
      ...baseInput(root, "stop", parsed({ session_id: nativeSession, turn_id: "turn-timing" })),
      hook_name: "Stop",
      hook_duration_ms: 9.2,
    });
    const terminal = readLedgerV3(root)
      .events.map(({ event }) => event)
      .find((event) => event.event_type === "turn.completed");
    expect(terminal?.event_type === "turn.completed" && terminal.payload.harness).toMatchObject({
      state: "observed",
      value: {
        hook_time_ms: 56,
        hook_count: 4,
        slowest_hook: "PreToolUse",
        slowest_hook_ms: 30,
      },
    });
  });

  test("omits a concurrently reordered event clock without losing raw span timing", () => {
    const root = candidateRoot();
    const nativeSession = "reordered-clock-session";
    recordHookSignalV3(baseInput(root, "session-start", parsed({ session_id: nativeSession })));
    recordHookSignalV3(
      baseInput(root, "user-prompt-submit", parsed({ session_id: nativeSession })),
    );
    recordHookSignalV3({
      ...baseInput(
        root,
        "pre-tool-use",
        parsed({
          session_id: nativeSession,
          tool_use_id: "captured-first",
          tool_name: "Read",
        }),
      ),
      monotonic_ns: "200",
    });
    recordHookSignalV3({
      ...baseInput(
        root,
        "pre-tool-use",
        parsed({
          session_id: nativeSession,
          tool_use_id: "captured-earlier-but-committed-later",
          tool_name: "Grep",
        }),
      ),
      monotonic_ns: "100",
    });

    const ledger = readLedgerV3(root);
    const tools = ledger.events
      .map(({ event }) => event)
      .filter((event) => event.event_type === "tool.requested");
    expect(ledger.complete).toBeTrue();
    expect(tools.map((event) => event.time.monotonic_ns)).toEqual(["200", undefined]);
    expect(
      readHookProducerStateV3(root, "claude-code", nativeSession)?.spans.map(
        (span) => span.opened_monotonic_ns,
      ),
    ).toEqual(["200", "100"]);
  });

  test("replays the exact pending event after a producer crash", () => {
    const root = candidateRoot();
    const input = baseInput(root, "session-start", parsed({ session_id: "retry-session" }));
    expect(() =>
      recordHookSignalV3({
        ...input,
        writerOptions: {
          onStep: (step) => {
            if (step === "ready_published") throw new Error("simulated producer kill");
          },
        },
      }),
    ).toThrow("simulated producer kill");

    const recovered = recordHookSignalV3(input);
    expect(recovered.state).toBe("recorded");
    if (recovered.state === "recorded") expect(recovered.recovered).toBeTrue();
    const events = readLedgerV3(root).events.map(({ event }) => event);
    expect(events).toHaveLength(2);
    expect(events[0]?.event_type).toBe("ledger.genesis");
    expect(events[1]?.event_type).toBe("session.started");
    expect(events[1]?.producer.sequence).toBe(1);
  });

  test("F3 replays a pending hook event stamped with the previous additive digest after an upgrade", () => {
    const root = candidateRoot();
    const input = baseInput(root, "session-start", parsed({ session_id: "upgrade-session" }));
    expect(() =>
      recordHookSignalV3({
        ...input,
        writerOptions: {
          onStep: (step) => {
            if (step === "ready_temp_flushed") throw new Error("simulated producer kill");
          },
        },
      }),
    ).toThrow("simulated producer kill");
    const { older } = adjacentAdditiveDigestsV3();
    expect(restampStoredEventDigestsV3(root, older)).toBe(1);

    const recovered = recordHookSignalV3(input);
    expect(recovered.state).toBe("recorded");
    if (recovered.state === "recorded") {
      expect(recovered.recovered).toBeTrue();
      expect(recovered.durability.state).toBe("committed");
    }
    const read = readLedgerV3(root);
    expect(read).toMatchObject({ complete: true, diagnostics: [] });
    const started = read.events.find(({ event }) => event.event_type === "session.started");
    expect(started?.event.contract.schema_digest).toBe(older);
  });

  test("recovers an approved lifecycle reopen marker until the first real prompt", () => {
    const root = candidateRoot();
    const nativeSession = "lifecycle-reopen-recovery";
    const initial = baseInput(root, "session-start", parsed({ session_id: nativeSession }));
    expect(recordHookSignalV3(initial).state).toBe("recorded");
    const terminal = readHookProducerStateV3(root, "claude-code", nativeSession);
    if (!terminal) throw new Error("expected initial producer state");
    expect(
      recordApprovedSessionEndV3({
        coordRoot: root,
        mode: "candidate",
        instance_id: terminal.instance_id,
        generation_id: terminal.generation_id,
        build_id: "build_fixture",
        platform: "linux",
        reason: "approved_explicit_end",
        outcome: "succeeded",
        coordination_finalized: true,
      }).state,
    ).toBe("recorded");
    const reopen = {
      ...initial,
      session_start_derivation: "approved_lifecycle_reopen" as const,
    };
    expect(() =>
      recordHookSignalV3({
        ...reopen,
        writerOptions: {
          onStep: (step) => {
            if (step === "ready_published") throw new Error("simulated reopen producer kill");
          },
        },
      }),
    ).toThrow("simulated reopen producer kill");
    const crashed = readHookProducerStateV3(root, "claude-code", nativeSession);
    expect(crashed).toMatchObject({
      session_start_derivation: "approved_lifecycle_reopen",
      pending: { event: { event_type: "session.started" } },
    });
    expect(crashed?.current_turn_id).toBeUndefined();

    const recovered = recordHookSignalV3(reopen);
    expect(recovered.state).toBe("recorded");
    if (recovered.state === "recorded") expect(recovered.recovered).toBeTrue();
    const recoveredState = readHookProducerStateV3(root, "claude-code", nativeSession);
    expect(recoveredState).toMatchObject({
      session_start_derivation: "approved_lifecycle_reopen",
    });
    expect(recoveredState?.current_turn_id).toBeUndefined();
    expect(recoveredState?.pending).toBeUndefined();
    expect(
      recordHookSignalV3(
        baseInput(
          root,
          "user-prompt-submit",
          parsed({ session_id: nativeSession, turn_id: "first-real-turn" }),
        ),
      ).state,
    ).toBe("recorded");
    const prompted = readHookProducerStateV3(root, "claude-code", nativeSession);
    expect(prompted).toMatchObject({
      current_turn_id: expect.stringMatching(/^tid_/),
    });
    expect(prompted?.session_start_derivation).toBeUndefined();
  });

  test("records validated current-session healing as derived and never revives terminal state", () => {
    const root = candidateRoot();
    const nativeSession = "validated-current-session-heal";
    const heal = {
      ...baseInput(root, "session-start", parsed({ session_id: nativeSession })),
      session_start_derivation: "validated_current_session_heal" as const,
    };

    const created = recordHookSignalV3(heal);
    expect(created.state).toBe("recorded");
    if (created.state !== "recorded") throw new Error("expected derived session start");
    expect(created.event).toMatchObject({
      event_type: "session.started",
      provenance: {
        source_event: "claude-code.validated-current-session-heal",
        attestation: "derived",
        confidence: "high",
      },
      payload: {
        resume: { state: "unknown", reason: "validated_current_session_heal" },
      },
    });
    const live = readHookProducerStateV3(root, "claude-code", nativeSession);
    expect(live).toMatchObject({
      terminal: false,
      session_start_derivation: "validated_current_session_heal",
    });
    expect(live?.current_turn_id).toBeUndefined();
    expect(recordHookSignalV3(heal).state).toBe("already_started");

    if (!live) throw new Error("expected healed producer state");
    expect(
      recordApprovedSessionEndV3({
        coordRoot: root,
        mode: "candidate",
        instance_id: live.instance_id,
        generation_id: live.generation_id,
        build_id: "build_fixture",
        platform: "linux",
        reason: "approved_explicit_end",
        outcome: "succeeded",
        coordination_finalized: true,
      }).state,
    ).toBe("recorded");
    expect(recordHookSignalV3(heal).state).toBe("missing_session_start");
    expect(
      readLedgerV3(root).events.filter(({ event }) => event.event_type === "session.started"),
    ).toHaveLength(1);
  });

  test("pairs child-agent start and completion without persisting the native child identity", () => {
    const root = candidateRoot();
    const nativeSession = "parent-session";
    const nativeChild = "child-account-secret";
    expect(
      recordHookSignalV3(baseInput(root, "session-start", parsed({ session_id: nativeSession })))
        .state,
    ).toBe("recorded");
    expect(
      recordHookSignalV3(
        baseInput(
          root,
          "sub-agent-start",
          parsed({
            session_id: nativeSession,
            subagent_id: nativeChild,
            raw: { agent_type: "reviewer" },
          }),
        ),
      ).state,
    ).toBe("recorded");
    expect(
      recordHookSignalV3(
        baseInput(
          root,
          "sub-agent-stop",
          parsed({ session_id: nativeSession, subagent_id: nativeChild, exit_status: "ok" }),
        ),
      ).state,
    ).toBe("recorded");

    const events = readLedgerV3(root).events.map(({ event }) => event);
    const delegated = events.find((event) => event.event_type === "agent.delegated");
    const started = events.find((event) => event.event_type === "agent.started");
    const completed = events.find((event) => event.event_type === "agent.completed");
    expect(delegated?.payload.delegation_id).toBe(started?.payload.delegation_id);
    expect(delegated?.payload.child_generation_id).toBe(started?.payload.child_generation_id);
    expect(started?.payload.delegation_id).toBe(completed?.payload.delegation_id);
    expect(started?.payload.child_generation_id).toBe(completed?.payload.child_generation_id);
    expect(readHookProducerStateV3(root, "claude-code", nativeSession)?.delegations).toEqual([]);
    expect(readFileSync(eventV3Paths(root).active, "utf8")).not.toContain(nativeChild);
  });

  describe("a child whose own hook races the parent's start hook", () => {
    const parentSession = "parent-session";
    const childId = "racing-child";
    const childInstance = `inst_${childId}` as const;
    const signal = (
      root: string,
      name: Parameters<typeof baseInput>[1],
      values: Partial<ParsedPayload> = {},
    ) =>
      recordHookSignalV3(
        baseInput(
          root,
          name,
          parsed({
            session_id: parentSession,
            agent_id: childId,
            raw: { agent_type: "worker" },
            ...values,
          }),
        ),
      );
    const childTool = (root: string, tool_use_id: string) => {
      const route = resolveLiveEventLedgerRouteV3(root);
      if (route.state !== "v3") throw new Error("expected V3 route");
      return recordLiveHookSignalV3({
        coordRoot: root,
        route,
        adapter: "claude-code",
        eventName: "pre-tool-use",
        payload: parsed({
          session_id: parentSession,
          agent_id: childId,
          turn_id: "prompt-1",
          tool_name: "Read",
          tool_use_id,
        }),
        instanceId: childId,
        defer_drain: true,
      });
    };
    const openChild = (root: string, started: ReturnType<typeof signal>) => {
      if (started.state !== "recorded" || started.event.event_type !== "agent.started") {
        throw new Error("agent.started was not recorded");
      }
      const input = baseInput(
        root,
        "sub-agent-start",
        parsed({ session_id: parentSession, agent_id: childId }),
      );
      return recordDelegatedChildSessionV3(input, started.event);
    };
    const expectOneEndedChild = (root: string) => {
      reconcileSessionFinalizationV3(root, { archive_observations: [] });
      const events = readLedgerV3(root).events.map(({ event }) => event);
      const starts = events.filter(
        (event) =>
          event.event_type === "session.started" && event.scope.instance_id === childInstance,
      );
      expect(starts).toHaveLength(1);
      const generation = (starts[0]!.scope as { generation_id: string }).generation_id;
      const completed = events.find((event) => event.event_type === "agent.completed");
      expect(completed?.payload.child_generation_id).toBe(generation);
      const ended = events.filter((event) => event.event_type === "session.ended");
      expect(
        ended.map((event) => (event.scope as { generation_id: string }).generation_id),
      ).toEqual([generation]);
      expect(reduceSafetyProjectionV3(readLedgerV3(root)).authority_safe).toBe(true);
    };

    test("adopts the session a child opened before the parent's start hook", () => {
      const root = candidateRoot();
      signal(root, "session-start", { agent_id: undefined });
      expect(childTool(root, "tool-1").state).toBe("recorded");
      const started = signal(root, "sub-agent-start");
      expect(openChild(root, started).state).toBe("already_started");
      // The child's own turn stays open, so its next tool call is still recorded.
      expect(childTool(root, "tool-2").state).toBe("recorded");
      expect(signal(root, "sub-agent-stop").state).toBe("recorded");
      expectOneEndedChild(root);
    }, 30_000);

    test("opens a child under the parent's delegation when its hook runs before the bridge", () => {
      const root = candidateRoot();
      signal(root, "session-start", { agent_id: undefined });
      const started = signal(root, "sub-agent-start");
      expect(childTool(root, "tool-1").state).toBe("recorded");
      expect(openChild(root, started).state).toBe("already_started");
      expect(childTool(root, "tool-2").state).toBe("recorded");
      const childStart = readLedgerV3(root)
        .events.map(({ event }) => event)
        .find(
          (event) =>
            event.event_type === "session.started" && event.scope.instance_id === childInstance,
        );
      expect((childStart?.links as { parent_generation_id?: string }).parent_generation_id).toBe(
        readHookProducerStateV3(root, "claude-code", parentSession)?.generation_id,
      );
      expect(signal(root, "sub-agent-stop").state).toBe("recorded");
      expectOneEndedChild(root);
    }, 30_000);

    test.each([1, 2])("a stop recovers a crash on start write %i", (crashAt) => {
      const root = candidateRoot();
      signal(root, "session-start", { agent_id: undefined });
      expect(childTool(root, "tool-1").state).toBe("recorded");
      let writes = 0;
      expect(() =>
        recordHookSignalV3({
          ...baseInput(
            root,
            "sub-agent-start",
            parsed({ session_id: parentSession, agent_id: childId }),
          ),
          writerOptions: {
            onStep: (step) => {
              if (step === "ready_published" && ++writes === crashAt)
                throw new Error("interrupted start");
            },
          },
        }),
      ).toThrow("interrupted start");
      expect(signal(root, "sub-agent-stop")).toMatchObject({
        state: "recorded",
        event: { event_type: "agent.completed" },
      });
      expectOneEndedChild(root);
      const events = readLedgerV3(root).events.map(({ event }) => event);
      expect(events.filter((event) => event.event_type === "agent.started")).toHaveLength(1);
      expect(events.filter((event) => event.event_type === "agent.delegated")).toHaveLength(1);
    }, 30_000);

    test("ignores a stop from a different parent", () => {
      const root = candidateRoot();
      signal(root, "session-start", { agent_id: undefined });
      expect(childTool(root, "tool-1").state).toBe("recorded");
      signal(root, "session-start", { session_id: "other-parent", agent_id: undefined });
      expect(signal(root, "sub-agent-stop", { session_id: "other-parent" }).state).toBe("ignored");
      expect(
        readLedgerV3(root).events.some(({ event }) => event.event_type === "agent.completed"),
      ).toBeFalse();
    }, 30_000);

    test("ends a live child whose delegation this epoch never saw", () => {
      const root = candidateRoot();
      signal(root, "session-start", { agent_id: undefined });
      expect(childTool(root, "tool-1").state).toBe("recorded");
      expect(signal(root, "sub-agent-stop").state).toBe("recorded");
      expectOneEndedChild(root);
      // A second stop finds no live child and stays quiet.
      expect(signal(root, "sub-agent-stop").state).toBe("ignored");
    }, 30_000);
  });

  test("suppresses a repeated child-agent start from a SendMessage resume", () => {
    const root = candidateRoot();
    const nativeSession = "parent-session";
    const child = parsed({
      session_id: nativeSession,
      subagent_id: "background-child",
      raw: { agent_type: "general-purpose" },
    });
    recordHookSignalV3(baseInput(root, "session-start", parsed({ session_id: nativeSession })));
    expect(recordHookSignalV3(baseInput(root, "sub-agent-start", child)).state).toBe("recorded");
    expect(recordHookSignalV3(baseInput(root, "sub-agent-start", child)).state).toBe("ignored");

    const events = readLedgerV3(root).events.map(({ event }) => event);
    expect(events.filter((event) => event.event_type === "agent.started")).toHaveLength(1);
    const diagnosticsDir = join(root, ".harnery/ledgers/v3/diagnostics");
    expect(
      readdirSync(diagnosticsDir).filter((name) =>
        name.startsWith("duplicate_subagent_start_suppressed-"),
      ),
    ).toHaveLength(1);
    const projection = reduceSafetyProjectionV3(readLedgerV3(root));
    expect(projection.authority_safe).toBe(true);
  });

  test("reduces an exact repeated agent.started as a resume, not a conflict", () => {
    const root = candidateRoot();
    const nativeSession = "parent-session";
    recordHookSignalV3(baseInput(root, "session-start", parsed({ session_id: nativeSession })));
    recordHookSignalV3(
      baseInput(
        root,
        "sub-agent-start",
        parsed({ session_id: nativeSession, subagent_id: "child", raw: { agent_type: "x" } }),
      ),
    );
    const read = readLedgerV3(root);
    const started = read.events.find(({ event }) => event.event_type === "agent.started")!;
    const last = read.events.at(-1)!.position;
    const replay = (childGenerationId: string, offset: number) => ({
      event: {
        ...started.event,
        event_id: `evt_${crypto.randomUUID()}`,
        payload: { ...started.event.payload, child_generation_id: childGenerationId },
      } as typeof started.event,
      position: { segment_ordinal: last.segment_ordinal, byte_offset: last.byte_offset + offset },
    });
    const childGenerationId = (started.event.payload as { child_generation_id: string })
      .child_generation_id;

    const resumed = reduceSafetyProjectionV3({
      ...read,
      events: [...read.events, replay(childGenerationId, 1)],
    });
    expect(resumed.authority_safe).toBe(true);
    expect(resumed.diagnostics.map((item) => item.code)).not.toContain(
      "delegation_duplicate_start",
    );

    const conflicting = reduceSafetyProjectionV3({
      ...read,
      events: [...read.events, replay(`gen_${crypto.randomUUID()}`, 1)],
    });
    expect(conflicting.authority_safe).toBe(false);
    expect(conflicting.diagnostics.map((item) => item.code)).toContain(
      "delegation_duplicate_start",
    );
  });

  test("names the ledger diagnostics that block a still-live generation", () => {
    const root = candidateRoot();
    const nativeSession = "parent-session";
    recordHookSignalV3(baseInput(root, "session-start", parsed({ session_id: nativeSession })));
    recordHookSignalV3(
      baseInput(
        root,
        "sub-agent-start",
        parsed({ session_id: nativeSession, subagent_id: "child", raw: { agent_type: "x" } }),
      ),
    );
    expect(liveAuthorityBlockV3(root, "inst_fixture")).toBeNull();

    const read = readLedgerV3(root);
    const started = read.events.find(({ event }) => event.event_type === "agent.started")!.event;
    const lastSequence = Math.max(...read.events.map(({ event }) => event.producer.sequence));
    const conflictingId = eventIdV3();
    writeEventV3(root, {
      ...started,
      event_id: conflictingId,
      producer: { ...started.producer, sequence: lastSequence + 1 },
      payload: { ...started.payload, child_generation_id: generationIdV3() },
    } as EventV3);

    const block = liveAuthorityBlockV3(root, "inst_fixture");
    expect(block?.scope).toBe("generation");
    expect(block?.diagnostics).toEqual([
      { code: "delegation_duplicate_start", event_id: conflictingId },
    ]);
    const described = describeLiveAuthorityBlockV3(block!);
    expect(described).toContain("is still live");
    expect(described).toContain(`delegation_duplicate_start ×1 (${conflictingId})`);
    expect(liveAuthorityBlockHintV3("harn")).toContain("only reopens an ended generation");
  });

  test("derives operator-input waits and high-confidence semantic progress", () => {
    const root = candidateRoot("codex");
    const nativeSession = "codex-semantic-events";
    recordHookSignalV3(
      baseInput(root, "session-start", parsed({ session_id: nativeSession }), "codex"),
    );
    recordHookSignalV3(
      baseInput(
        root,
        "user-prompt-submit",
        parsed({ session_id: nativeSession, turn_id: "turn-semantic" }),
        "codex",
      ),
    );
    const tool = (tool_use_id: string, tool_name: string) =>
      parsed({ session_id: nativeSession, turn_id: "turn-semantic", tool_use_id, tool_name });
    recordHookSignalV3(
      baseInput(root, "pre-tool-use", tool("ask-1", "request_user_input"), "codex"),
    );
    recordHookSignalV3(
      baseInput(root, "post-tool-use", tool("ask-1", "request_user_input"), "codex"),
    );
    recordHookSignalV3(baseInput(root, "pre-tool-use", tool("write-1", "apply_patch"), "codex"));
    recordHookSignalV3(baseInput(root, "post-tool-use", tool("write-1", "apply_patch"), "codex"));

    const events = readLedgerV3(root).events.map(({ event }) => event);
    const waitStarted = events.find((event) => event.event_type === "wait.started");
    const waitEnded = events.find((event) => event.event_type === "wait.ended");
    expect(waitStarted?.payload.kind).toBe("needs_input");
    expect(waitStarted?.payload.wait_id).toBe(waitEnded?.payload.wait_id);
    const progress = events.find((event) => event.event_type === "progress.observed");
    const writeTerminal = events.find(
      (event) => event.event_type === "tool.completed" && event.payload.tool.name === "apply_patch",
    );
    if (!writeTerminal) throw new Error("write terminal missing");
    expect(progress?.payload.kind).toBe("write");
    expect(progress?.payload.evidence_event_ids).toEqual([writeTerminal.event_id]);
    expect(progress?.provenance).toMatchObject({ attestation: "derived", confidence: "high" });
  });

  test("accepts explicit native typed waits without reading tool input", () => {
    const root = candidateRoot("codex");
    const nativeSession = "codex-typed-waits";
    recordHookSignalV3(
      baseInput(root, "session-start", parsed({ session_id: nativeSession }), "codex"),
    );
    recordHookSignalV3(
      baseInput(
        root,
        "user-prompt-submit",
        parsed({ session_id: nativeSession, turn_id: "turn-waits" }),
        "codex",
      ),
    );
    const kinds = ["rate_limit", "approval", "scheduled"] as const;
    for (const [index, kind] of kinds.entries()) {
      const common = {
        session_id: nativeSession,
        turn_id: "turn-waits",
        tool_use_id: `wait-${index}`,
        tool_name: "native_wait",
      };
      recordHookSignalV3(
        baseInput(
          root,
          "pre-tool-use",
          parsed({
            ...common,
            tool_input: { wait_kind: "must-not-be-read" },
            raw: {
              harnery_wait_kind: kind,
              harnery_wake_at: "2026-08-22T10:00:00.000Z",
              harnery_authority_reference: "decision:fixture",
            },
          }),
          "codex",
        ),
      );
      recordHookSignalV3(baseInput(root, "post-tool-use", parsed(common), "codex"));
    }

    const waits = readLedgerV3(root)
      .events.map(({ event }) => event)
      .filter((event) => event.event_type === "wait.started");
    expect(waits.map((event) => event.payload.kind)).toEqual([...kinds]);
    expect(waits.every((event) => event.payload.wake_at === "2026-08-22T10:00:00.000Z")).toBe(true);
    expect(waits.every((event) => event.payload.authority_reference === "decision:fixture")).toBe(
      true,
    );
  });

  test("maps exact structured tools and explicit native fields to semantic progress", () => {
    const root = candidateRoot("codex");
    const nativeSession = "codex-progress-kinds";
    recordHookSignalV3(
      baseInput(root, "session-start", parsed({ session_id: nativeSession }), "codex"),
    );
    recordHookSignalV3(
      baseInput(
        root,
        "user-prompt-submit",
        parsed({ session_id: nativeSession, turn_id: "turn-progress" }),
        "codex",
      ),
    );
    const cases = [
      ["run_tests", "test"],
      ["build", "artifact"],
      ["publish", "publication"],
      ["deploy", "deploy"],
      ["git_commit", "commit"],
    ] as const;
    for (const [index, [tool_name]] of cases.entries()) {
      const payload = parsed({
        session_id: nativeSession,
        turn_id: "turn-progress",
        tool_use_id: `progress-${index}`,
        tool_name,
      });
      recordHookSignalV3(baseInput(root, "pre-tool-use", payload, "codex"));
      recordHookSignalV3(baseInput(root, "post-tool-use", payload, "codex"));
    }
    const explicitPayload = parsed({
      session_id: nativeSession,
      turn_id: "turn-progress",
      tool_use_id: "progress-explicit",
      tool_name: "adapter_native_action",
      raw: { harnery_progress_kind: "deploy" },
    });
    recordHookSignalV3(baseInput(root, "pre-tool-use", explicitPayload, "codex"));
    recordHookSignalV3(baseInput(root, "post-tool-use", explicitPayload, "codex"));

    const progress = readLedgerV3(root)
      .events.map(({ event }) => event)
      .filter((event) => event.event_type === "progress.observed");
    expect(progress.map((event) => event.payload.kind)).toEqual([
      ...cases.map(([, kind]) => kind),
      "deploy",
    ]);
  }, 15_000);

  test("routes child-process tool hooks through the native session owner", () => {
    const root = candidateRoot();
    const nativeSession = "shared-parent-session";
    const parentInstance = "inst_parent" as const;
    const childInstance = "inst_child" as const;
    expect(
      recordHookSignalV3({
        ...baseInput(root, "session-start", parsed({ session_id: nativeSession })),
        instance_id: parentInstance,
      }).state,
    ).toBe("recorded");
    expect(
      recordHookSignalV3({
        ...baseInput(
          root,
          "user-prompt-submit",
          parsed({ session_id: nativeSession, turn_id: "turn-1", prompt: "delegate" }),
        ),
        instance_id: parentInstance,
      }).state,
    ).toBe("recorded");

    const requested = recordHookSignalV3({
      ...baseInput(
        root,
        "pre-tool-use",
        parsed({ session_id: nativeSession, tool_use_id: "child-tool", tool_name: "Read" }),
      ),
      instance_id: childInstance,
    });
    const completed = recordHookSignalV3({
      ...baseInput(
        root,
        "post-tool-use",
        parsed({
          session_id: nativeSession,
          tool_use_id: "child-tool",
          tool_name: "Read",
          tool_response: "done",
        }),
      ),
      instance_id: childInstance,
    });

    expect([requested.state, completed.state]).toEqual(["recorded", "recorded"]);
    const toolEvents = readLedgerV3(root)
      .events.map(({ event }) => event)
      .filter(
        (event) => event.event_type === "tool.requested" || event.event_type === "tool.completed",
      );
    expect(toolEvents).toHaveLength(2);
    expect(toolEvents.every((event) => event.scope.instance_id === parentInstance)).toBeTrue();
    expect(toolEvents.some((event) => event.scope.instance_id === childInstance)).toBeFalse();
  });

  test("routes identity-less Cursor hooks through their live instance authority", () => {
    const root = candidateRoot("cursor");
    const start = recordHookSignalV3(
      baseInput(
        root,
        "session-start",
        parsed({ conversation_id: "cursor-conversation" }),
        "cursor",
      ),
    );
    const turn = recordHookSignalV3(
      baseInput(root, "user-prompt-submit", parsed({ turn_id: "cursor-turn" }), "cursor"),
    );
    const requested = recordHookSignalV3(
      baseInput(
        root,
        "pre-tool-use",
        parsed({ tool_use_id: "cursor-tool", tool_name: "Read" }),
        "cursor",
      ),
    );
    const completed = recordHookSignalV3(
      baseInput(
        root,
        "post-tool-use",
        parsed({ tool_use_id: "cursor-tool", tool_name: "Read", tool_response: "done" }),
        "cursor",
      ),
    );

    expect([start.state, turn.state, requested.state, completed.state]).toEqual([
      "recorded",
      "recorded",
      "recorded",
      "recorded",
    ]);
    expect(
      readdirSync(join(root, ".harnery/ledgers/v3/private-producers/cursor")).filter((name) =>
        name.endsWith(".json"),
      ),
    ).toHaveLength(1);
    const events = readLedgerV3(root)
      .events.map(({ event }) => event)
      .filter((event) => event.producer.producer_id === "prd_hook");
    expect(
      new Set(events.map((event) => (event.scope as { generation_id: string }).generation_id)).size,
    ).toBe(1);
    expect(events.every((event) => event.scope.instance_id === "inst_fixture")).toBeTrue();
  });

  test("bootstraps Cursor without a recovery warning when its first prompt precedes sessionStart", () => {
    const root = candidateRoot("cursor");
    const nativeSession = "cursor-prompt-first";
    const prompt = recordHookSignalV3(
      baseInput(
        root,
        "user-prompt-submit",
        parsed({
          conversation_id: nativeSession,
          turn_id: "cursor-turn-one",
          prompt: "pick one item",
        }),
        "cursor",
      ),
    );
    const lateStart = recordHookSignalV3(
      baseInput(root, "session-start", parsed({ conversation_id: nativeSession }), "cursor"),
    );

    expect(prompt.state).toBe("recorded");
    expect(lateStart.state).toBe("already_started");
    const events = readLedgerV3(root).events.map(({ event }) => event);
    expect(events.map((event) => event.event_type)).toEqual([
      "ledger.genesis",
      "session.started",
      "turn.started",
    ]);
    const started = events.find((event) => event.event_type === "session.started");
    expect(started?.provenance).toMatchObject({
      attestation: "derived",
      confidence: "high",
    });
    if (started?.event_type !== "session.started") {
      throw new Error("Cursor prompt bootstrap session.started missing");
    }
    expect(started.payload.resume).toEqual({
      state: "unknown",
      reason: "cursor_prompt_bootstrap",
    });
    const diagnostics = join(root, ".harnery/ledgers/v3/diagnostics");
    expect(existsSync(diagnostics) ? readdirSync(diagnostics) : []).toHaveLength(0);
  });

  test("does not turn an unattested Cursor tool channel into an exact zero", () => {
    const root = candidateRoot("cursor");
    const nativeSession = "cursor-unattested-tools";
    recordHookSignalV3(
      baseInput(
        root,
        "user-prompt-submit",
        parsed({ conversation_id: nativeSession, turn_id: "cursor-turn" }),
        "cursor",
      ),
    );
    recordHookSignalV3(
      baseInput(
        root,
        "stop",
        parsed({ conversation_id: nativeSession, turn_id: "cursor-turn" }),
        "cursor",
      ),
    );

    const terminal = readLedgerV3(root)
      .events.map(({ event }) => event)
      .find((event) => event.event_type === "turn.completed");
    expect(terminal?.event_type === "turn.completed" && terminal.payload.tool_call_count).toEqual({
      state: "expected_but_missing",
      capability: "turn_tool_call_count",
      reason: "tool_channel_unattested",
    });
  });

  test("records current Claude and Codex Stop schemas with honest missing telemetry", () => {
    const fixture = JSON.parse(
      readFileSync(
        join(
          import.meta.dir,
          "../../../../../tests/fixtures/adapters/inference/current-stop-hooks.json",
        ),
        "utf8",
      ),
    ) as {
      cases: Array<{
        adapter: "claude-code" | "codex";
        version: string;
        terminal_keys: string[];
        payload: Record<string, unknown>;
      }>;
    };

    for (const item of fixture.cases) {
      expect(Object.keys(item.payload).sort()).toEqual([...item.terminal_keys].sort());
      const terminalPayload = parsePayload(JSON.stringify(item.payload), item.adapter);
      if (!terminalPayload?.session_id) throw new Error("current Stop fixture did not parse");
      const root = candidateRoot(item.adapter);
      const turnId = terminalPayload.turn_id ?? `${item.adapter}-turn`;
      const version = item.version.match(/\d+\.\d+\.\d+(?:[-.][a-zA-Z0-9.]+)?/)?.[0];
      if (!version) throw new Error("current Stop fixture version did not parse");
      const versioned = (
        signal: Parameters<typeof recordHookSignalV3>[0]["signal"],
        payload: ParsedPayload,
      ) => ({ ...baseInput(root, signal, payload, item.adapter), adapterVersion: version });

      expect(
        recordHookSignalV3(
          versioned(
            "session-start",
            parsed({ session_id: terminalPayload.session_id, model: "fixture-model" }),
          ),
        ).state,
      ).toBe("recorded");
      expect(
        recordHookSignalV3(
          versioned(
            "user-prompt-submit",
            parsed({
              session_id: terminalPayload.session_id,
              turn_id: turnId,
              prompt: "PRIVATE_PROMPT_BODY",
            }),
          ),
        ).state,
      ).toBe("recorded");
      expect(recordHookSignalV3(versioned("stop", terminalPayload)).state).toBe("recorded");

      const terminal = readLedgerV3(root)
        .events.map(({ event }) => event)
        .find((event) => event.event_type === "turn.completed");
      expect(terminal?.event_type === "turn.completed" && terminal.payload.inference).toEqual({
        state: "unsupported",
        capability: "inference_timing",
      });
      const context = readLedgerV3(root)
        .events.map(({ event }) => event)
        .find((event) => event.event_type === "context.observed");
      expect(context?.event_type === "context.observed" && context.payload.measurement).toEqual({
        state: "expected_but_missing",
        capability: "context_usage",
        reason:
          item.adapter === "claude-code"
            ? "conditional_signal_not_reported"
            : "promised_signal_not_reported",
      });
      const durable = readFileSync(eventV3Paths(root).active, "utf8");
      expect(durable).not.toContain("PRIVATE_ASSISTANT_BODY");
      expect(durable).not.toContain("PRIVATE_PROMPT_BODY");
      expect(durable).not.toContain("/private/");
    }
  });

  test("retains Claude prompt identity until Stop can attribute transcript usage", () => {
    const root = candidateRoot("claude-code");
    const nativeSession = "claude-runtime-context-session";
    const nativePrompt = "claude-runtime-context-prompt";
    const transcript = join(root, "claude-runtime-context.jsonl");
    writeFileSync(
      transcript,
      `${[
        {
          timestamp: "2026-08-21T20:24:13.000Z",
          type: "user",
          uuid: "user-turn",
          promptId: nativePrompt,
          sessionId: nativeSession,
          message: { role: "user", content: "PRIVATE_CONTEXT_PROMPT" },
        },
        {
          timestamp: "2026-08-21T20:24:14.000Z",
          type: "assistant",
          uuid: "assistant-turn",
          parentUuid: "user-turn",
          sessionId: nativeSession,
          message: {
            model: "claude-opus-fixture",
            content: "PRIVATE_CONTEXT_RESPONSE",
            usage: {
              input_tokens: 10,
              cache_creation_input_tokens: 20,
              cache_read_input_tokens: 30,
            },
          },
        },
      ]
        .map((row) => JSON.stringify(row))
        .join("\n")}\n`,
    );

    recordHookSignalV3(
      baseInput(root, "session-start", parsed({ session_id: nativeSession }), "claude-code"),
    );
    recordHookSignalV3(
      baseInput(
        root,
        "user-prompt-submit",
        parsed({ session_id: nativeSession, turn_id: nativePrompt, prompt: "PRIVATE_PROMPT" }),
        "claude-code",
      ),
    );
    recordHookSignalV3({
      ...baseInput(
        root,
        "stop",
        parsed({ session_id: nativeSession, transcript_path: transcript }),
        "claude-code",
      ),
      adapterVersion: "2.1.233",
    });

    const events = readLedgerV3(root).events.map(({ event }) => event);
    const context = events.find((event) => event.event_type === "context.observed");
    expect(context?.event_type === "context.observed" && context.payload.measurement).toEqual({
      state: "expected_but_missing",
      capability: "context_usage",
      reason: "claude_context_limit_tokens_not_reported",
    });
    expect(context?.provenance).toMatchObject({
      source_event: "claude-code.runtime_context.2.1.233",
      attestation: "derived",
      confidence: "high",
    });
    const telemetryChange = events.find(
      (event) =>
        event.event_type === "session.attestation_changed" &&
        event.payload.reason === "runtime_telemetry_changed",
    );
    expect(
      telemetryChange?.event_type === "session.attestation_changed" &&
        telemetryChange.payload.runtime_attestation.telemetry.context_usage,
    ).toEqual({
      state: "expected_but_missing",
      capability: "context_usage",
      reason: "claude_context_limit_tokens_not_reported",
    });
    expect(
      telemetryChange?.event_type === "session.attestation_changed" &&
        telemetryChange.payload.runtime_attestation.tuning,
    ).toEqual({
      state: "expected_but_missing",
      capability: "effort_selection",
      reason: "not_reported",
    });
    expect(
      readHookProducerStateV3(root, "claude-code", nativeSession)?.current_native_turn_id,
    ).toBe(undefined);
    appendFileSync(
      transcript,
      `${[
        {
          timestamp: "2026-08-21T20:25:13.000Z",
          type: "user",
          uuid: "user-turn-two",
          parentUuid: "assistant-turn",
          promptId: "claude-runtime-context-prompt-two",
          sessionId: nativeSession,
          message: { role: "user", content: "PRIVATE_SECOND_PROMPT" },
        },
        {
          timestamp: "2026-08-21T20:25:14.000Z",
          type: "assistant",
          uuid: "assistant-turn-two",
          parentUuid: "user-turn-two",
          sessionId: nativeSession,
          message: {
            model: "claude-opus-fixture",
            content: "PRIVATE_SECOND_RESPONSE",
            usage: { input_tokens: 70 },
          },
        },
      ]
        .map((row) => JSON.stringify(row))
        .join("\n")}\n`,
    );
    recordHookSignalV3(
      baseInput(
        root,
        "user-prompt-submit",
        parsed({
          session_id: nativeSession,
          turn_id: "claude-runtime-context-prompt-two",
          prompt: "PRIVATE_SECOND_PROMPT",
        }),
        "claude-code",
      ),
    );
    recordHookSignalV3({
      ...baseInput(
        root,
        "stop",
        parsed({ session_id: nativeSession, transcript_path: transcript }),
        "claude-code",
      ),
      adapterVersion: "2.1.233",
    });
    expect(
      readLedgerV3(root).events.filter(
        ({ event }) =>
          event.event_type === "session.attestation_changed" &&
          event.payload.reason === "runtime_telemetry_changed",
      ),
    ).toHaveLength(1);
    const durable = readFileSync(eventV3Paths(root).active, "utf8");
    expect(durable).not.toContain("PRIVATE_CONTEXT_PROMPT");
    expect(durable).not.toContain("PRIVATE_CONTEXT_RESPONSE");
    expect(durable).not.toContain("PRIVATE_SECOND_PROMPT");
    expect(durable).not.toContain("PRIVATE_SECOND_RESPONSE");
    expect(durable).not.toContain(nativePrompt);
    expect(durable).not.toContain(transcript);
  });

  test("records Claude used tokens with an inferred authoritative model limit", () => {
    const root = candidateRoot("claude-code");
    const nativeSession = "claude-authoritative-model-limit";
    const nativePrompt = "claude-authoritative-prompt";
    const transcript = join(root, "claude-authoritative-model.jsonl");
    writeFileSync(
      transcript,
      `${[
        {
          type: "user",
          uuid: "claude-user",
          promptId: nativePrompt,
          sessionId: nativeSession,
          message: { role: "user", content: "PRIVATE_CLAUDE_PROMPT" },
        },
        {
          type: "assistant",
          uuid: "claude-assistant",
          parentUuid: "claude-user",
          sessionId: nativeSession,
          timestamp: "2026-08-23T20:24:14.000Z",
          message: {
            model: "claude-opus-5",
            content: "PRIVATE_CLAUDE_RESPONSE",
            usage: {
              input_tokens: 10,
              cache_creation_input_tokens: 20,
              cache_read_input_tokens: 30,
            },
          },
        },
      ]
        .map((row) => JSON.stringify(row))
        .join("\n")}\n`,
    );
    recordHookSignalV3(
      baseInput(
        root,
        "session-start",
        parsed({ session_id: nativeSession, model: "claude-opus-5" }),
        "claude-code",
      ),
    );
    recordHookSignalV3(
      baseInput(
        root,
        "user-prompt-submit",
        parsed({ session_id: nativeSession, turn_id: nativePrompt }),
        "claude-code",
      ),
    );
    recordHookSignalV3(
      baseInput(
        root,
        "stop",
        parsed({ session_id: nativeSession, transcript_path: transcript }),
        "claude-code",
      ),
    );

    const events = readLedgerV3(root).events.map(({ event }) => event);
    const context = events.find((event) => event.event_type === "context.observed");
    expect(context?.event_type === "context.observed" && context.payload.measurement).toEqual({
      state: "observed",
      value: {
        used_tokens: 60,
        limit_tokens: 1_000_000,
        remaining_tokens: 999_940,
        measured_at: "2026-08-23T20:24:14.000Z",
        method: "claude_transcript_usage_model_capability",
      },
      attestation: "inferred",
      confidence: "high",
    });
    expect(context?.provenance).toMatchObject({
      source_event: "claude.transcript_usage_model_capability.1.0.0",
      attestation: "inferred",
      confidence: "high",
    });
    const durable = readFileSync(eventV3Paths(root).active, "utf8");
    expect(durable).not.toContain("PRIVATE_CLAUDE_PROMPT");
    expect(durable).not.toContain("PRIVATE_CLAUDE_RESPONSE");
    expect(durable).not.toContain(transcript);
  });

  test("records Cursor's first-party context percentage without synthetic token counts", () => {
    const root = candidateRoot("cursor");
    const nativeSession = "cursor-first-party-context";
    const nativeTurn = "cursor-context-turn";
    const observedAt = new Date().toISOString();
    const cursorRoot = join(root, "cursor-workspace-storage");
    const workspace = join(cursorRoot, "workspace-a");
    mkdirSync(workspace, { recursive: true });
    const databasePath = join(workspace, "state.vscdb");
    const database = new Database(databasePath);
    database.run("CREATE TABLE ItemTable (key TEXT PRIMARY KEY, value BLOB)");
    database.run("INSERT INTO ItemTable (key, value) VALUES (?, ?)", [
      "composer.composerData",
      JSON.stringify({
        allComposers: [
          {
            composerId: nativeSession,
            contextUsagePercent: 41.25,
            lastUpdatedAt: Date.parse(observedAt),
          },
        ],
      }),
    ]);
    database.close();
    const input = (
      signal: Parameters<typeof recordHookSignalV3>[0]["signal"],
      payload: ParsedPayload,
    ) => ({
      ...baseInput(root, signal, payload, "cursor"),
      observed_at: observedAt,
      runtimeTelemetryOptions: { cursorRoots: [cursorRoot] },
    });
    recordHookSignalV3(input("session-start", parsed({ conversation_id: nativeSession })));
    recordHookSignalV3(
      input("user-prompt-submit", parsed({ conversation_id: nativeSession, turn_id: nativeTurn })),
    );
    recordHookSignalV3(
      input("stop", parsed({ conversation_id: nativeSession, turn_id: nativeTurn })),
    );

    const events = readLedgerV3(root).events.map(({ event }) => event);
    const contexts = events.filter((event) => event.event_type === "context.observed");
    expect(contexts).toHaveLength(1);
    const context = contexts[0];
    expect(context?.event_type === "context.observed" && context.payload.measurement).toEqual({
      state: "observed",
      value: {
        used_percent: 41.25,
        remaining_percent: 58.75,
        measured_at: observedAt,
        method: "cursor_composer_context_percent",
      },
      attestation: "derived",
      confidence: "high",
    });
    const durable = readFileSync(eventV3Paths(root).active, "utf8");
    expect(durable).not.toContain(databasePath);
    expect(durable).not.toContain(nativeSession);
    expect(durable).not.toContain("limit_tokens");
  });

  test("enriches a completed Codex turn from an attributable bounded rollout sample", () => {
    const root = candidateRoot("codex");
    const nativeSession = "codex-runtime-context-session";
    const nativeTurn = "codex-runtime-context-turn";
    const transcript = join(root, `rollout-fixture-${nativeSession}.jsonl`);
    writeFileSync(
      transcript,
      `${[
        {
          timestamp: "2026-08-21T20:24:00.000Z",
          ordinal: 1,
          type: "event_msg",
          payload: { type: "task_started", turn_id: nativeTurn },
        },
        {
          timestamp: "2026-08-21T20:24:14.000Z",
          ordinal: 2,
          type: "response_item",
          payload: {
            type: "message",
            prompt: "PRIVATE_CONTEXT_PROMPT",
            reasoning: "PRIVATE_CONTEXT_REASONING",
            command: "PRIVATE_CONTEXT_COMMAND",
            result: "PRIVATE_CONTEXT_RESULT",
          },
        },
        {
          timestamp: "2026-08-21T20:24:14.100Z",
          ordinal: 3,
          type: "event_msg",
          payload: {
            type: "token_count",
            info: {
              last_token_usage: { input_tokens: 120_000 },
              model_context_window: 258_400,
            },
          },
        },
        {
          timestamp: "2026-08-21T20:24:15.200Z",
          ordinal: 4,
          type: "event_msg",
          payload: { type: "task_complete", turn_id: nativeTurn },
        },
      ]
        .map((row) => JSON.stringify(row))
        .join("\n")}\n`,
    );

    recordHookSignalV3(
      baseInput(root, "session-start", parsed({ session_id: nativeSession }), "codex"),
    );
    recordHookSignalV3(
      baseInput(
        root,
        "user-prompt-submit",
        parsed({ session_id: nativeSession, turn_id: nativeTurn, prompt: "PRIVATE_PROMPT" }),
        "codex",
      ),
    );
    const stopPayload = parsed({
      session_id: nativeSession,
      turn_id: nativeTurn,
      transcript_path: transcript,
    });
    stopPayload.raw.last_assistant_message = "PRIVATE_ASSISTANT_BODY";
    recordHookSignalV3({
      ...baseInput(root, "stop", stopPayload, "codex"),
      adapterVersion: "0.149.0-alpha.4.1",
    });

    const events = readLedgerV3(root).events.map(({ event }) => event);
    const terminal = events.find((event) => event.event_type === "turn.completed");
    const context = events.find((event) => event.event_type === "context.observed");
    expect(context?.event_type === "context.observed" && context.payload.measurement).toEqual({
      state: "observed",
      value: {
        used_tokens: 120_000,
        limit_tokens: 258_400,
        remaining_tokens: 138_400,
        measured_at: "2026-08-21T20:24:14.100Z",
        method: "codex_transcript_token_count",
      },
      attestation: "derived",
      confidence: "exact",
    });
    expect(context?.provenance).toMatchObject({
      source_event: "codex.rollout_token_count.0.149.0-alpha.4.1",
      attestation: "derived",
      confidence: "exact",
      source_record_id: expect.stringMatching(/^hid_[a-f0-9]{64}$/),
    });
    expect(context?.time.observed_at).toBe(terminal?.time.observed_at);
    const telemetryChange = events.find(
      (event) =>
        event.event_type === "session.attestation_changed" &&
        event.payload.reason === "runtime_telemetry_changed",
    );
    expect(
      telemetryChange?.event_type === "session.attestation_changed" &&
        telemetryChange.payload.runtime_attestation.telemetry.context_usage,
    ).toEqual({
      state: "observed",
      value: {
        support: "derived",
        source: "codex.rollout_token_count",
        completeness: "exact",
      },
      attestation: "derived",
      confidence: "exact",
    });
    expect(telemetryChange).toMatchObject({ links: { caused_by: [context?.event_id] } });
    const projection = projectLatencyV3(readLedgerV3(root)).turns[0];
    expect(projection?.context_percent).toBeCloseTo((120_000 / 258_400) * 100);
    expect(projection?.context_coverage.state).toBe("observed");
    const durable = readFileSync(eventV3Paths(root).active, "utf8");
    for (const sentinel of [
      "PRIVATE_CONTEXT_PROMPT",
      "PRIVATE_CONTEXT_REASONING",
      "PRIVATE_CONTEXT_COMMAND",
      "PRIVATE_CONTEXT_RESULT",
      "PRIVATE_ASSISTANT_BODY",
      transcript,
    ]) {
      expect(durable).not.toContain(sentinel);
    }
  });

  test("discovers and retains a session-safe Codex rollout when Stop omits transcript_path", () => {
    const root = candidateRoot("codex");
    const nativeSession = "01a030b0-0000-7000-8000-000000000001";
    const firstTurn = "codex-context-turn-one";
    const secondTurn = "codex-context-turn-two";
    const linuxRoot = join(root, "linux", ".codex", "sessions");
    const windowsRoot = join(root, "mnt", "c", "Users", "maya", ".codex", "sessions");
    const rolloutDirectory = join(linuxRoot, "2026", "08", "23");
    mkdirSync(rolloutDirectory, { recursive: true });
    const transcript = join(rolloutDirectory, `rollout-fixture-${nativeSession}.jsonl`);
    const rowsForTurn = (turn: string, minute: string, used: number) => [
      {
        timestamp: `2026-08-23T20:${minute}:00.000Z`,
        type: "event_msg",
        payload: { type: "task_started", turn_id: turn },
      },
      {
        timestamp: `2026-08-23T20:${minute}:14.100Z`,
        type: "event_msg",
        payload: {
          type: "token_count",
          info: {
            last_token_usage: { input_tokens: used },
            model_context_window: 258_400,
          },
        },
      },
      {
        timestamp: `2026-08-23T20:${minute}:15.200Z`,
        type: "event_msg",
        payload: { type: "task_complete", turn_id: turn },
      },
    ];
    writeFileSync(
      transcript,
      `${rowsForTurn(firstTurn, "24", 120_000)
        .map((row) => JSON.stringify(row))
        .join("\n")}\n`,
    );
    const runtimeTelemetryOptions = { codexRoots: [linuxRoot, windowsRoot] };

    recordHookSignalV3(
      baseInput(root, "session-start", parsed({ session_id: nativeSession }), "codex"),
    );
    recordHookSignalV3(
      baseInput(
        root,
        "user-prompt-submit",
        parsed({ session_id: nativeSession, turn_id: firstTurn }),
        "codex",
      ),
    );
    recordHookSignalV3({
      ...baseInput(
        root,
        "stop",
        parsed({ session_id: nativeSession, turn_id: firstTurn }),
        "codex",
      ),
      runtimeTelemetryOptions,
    });

    expect(readHookProducerStateV3(root, "codex", nativeSession)?.runtime_transcript_path).toBe(
      transcript,
    );

    // Simulate the next short-lived hook process, then add a duplicate that
    // would make a new recursive discovery ambiguous. Owner-only producer
    // state must keep the second turn on the already verified rollout.
    clearRuntimeTelemetryCachesForTest();
    const duplicateDirectory = join(windowsRoot, "2026", "08", "23");
    mkdirSync(duplicateDirectory, { recursive: true });
    const duplicate = join(duplicateDirectory, `rollout-duplicate-${nativeSession}.jsonl`);
    writeFileSync(duplicate, `${JSON.stringify(rowsForTurn(firstTurn, "24", 200_000)[0])}\n`);
    appendFileSync(
      transcript,
      `${rowsForTurn(secondTurn, "25", 130_000)
        .map((row) => JSON.stringify(row))
        .join("\n")}\n`,
    );
    recordHookSignalV3(
      baseInput(
        root,
        "user-prompt-submit",
        parsed({ session_id: nativeSession, turn_id: secondTurn }),
        "codex",
      ),
    );
    recordHookSignalV3({
      ...baseInput(
        root,
        "stop",
        parsed({ session_id: nativeSession, turn_id: secondTurn }),
        "codex",
      ),
      runtimeTelemetryOptions,
    });

    const contexts = readLedgerV3(root)
      .events.map(({ event }) => event)
      .filter((event) => event.event_type === "context.observed");
    expect(contexts).toHaveLength(2);
    expect(
      contexts.map((event) =>
        event.event_type === "context.observed" ? event.payload.measurement : undefined,
      ),
    ).toMatchObject([
      { state: "observed", value: { used_tokens: 120_000, limit_tokens: 258_400 } },
      { state: "observed", value: { used_tokens: 130_000, limit_tokens: 258_400 } },
    ]);
    const durable = readFileSync(eventV3Paths(root).active, "utf8");
    expect(durable).not.toContain(transcript);
    expect(durable).not.toContain(duplicate);
    clearRuntimeTelemetryCachesForTest();
  });

  test.each([1, 2])("joins a Codex terminal flushed at Stop retry %i", (flushAtRetry) => {
    const root = candidateRoot("codex");
    const nativeSession = "codex-stop-context-flush";
    const nativeTurn = "codex-stop-context-turn";
    const transcript = join(root, `rollout-fixture-${nativeSession}.jsonl`);
    writeFileSync(
      transcript,
      `${JSON.stringify({
        timestamp: "2026-08-21T20:24:00.000Z",
        ordinal: 1,
        type: "event_msg",
        payload: { type: "task_started", turn_id: nativeTurn },
      })}\n`,
    );
    recordHookSignalV3(
      baseInput(root, "session-start", parsed({ session_id: nativeSession }), "codex"),
    );
    recordHookSignalV3(
      baseInput(
        root,
        "user-prompt-submit",
        parsed({ session_id: nativeSession, turn_id: nativeTurn }),
        "codex",
      ),
    );

    const terminalRows = `${[
      {
        timestamp: "2026-08-21T20:24:14.100Z",
        ordinal: 2,
        type: "event_msg",
        payload: {
          type: "token_count",
          info: {
            last_token_usage: { input_tokens: 120_000 },
            model_context_window: 258_400,
          },
        },
      },
      {
        timestamp: "2026-08-21T20:24:15.200Z",
        ordinal: 3,
        type: "event_msg",
        payload: { type: "task_complete", turn_id: nativeTurn },
      },
    ]
      .map((row) => JSON.stringify(row))
      .join("\n")}\n`;
    const { result, delays } = withRecorderWaits(
      () =>
        recordHookSignalV3(
          baseInput(
            root,
            "stop",
            parsed({ session_id: nativeSession, turn_id: nativeTurn, transcript_path: transcript }),
            "codex",
          ),
        ),
      (requested) => {
        if (requested.length === flushAtRetry) appendFileSync(transcript, terminalRows);
      },
    );
    expect(result.state).toBe("recorded");
    expect(delays).toEqual(flushAtRetry === 1 ? [75] : [75, 175]);

    const contexts = readLedgerV3(root)
      .events.map(({ event }) => event)
      .filter((event) => event.event_type === "context.observed");
    expect(contexts).toHaveLength(1);
    expect(
      contexts[0]?.event_type === "context.observed" && contexts[0].payload.measurement,
    ).toMatchObject({
      state: "observed",
      value: { used_tokens: 120_000, limit_tokens: 258_400 },
      attestation: "derived",
      confidence: "exact",
    });
    expect(
      readHookProducerStateV3(root, "codex", nativeSession)?.pending_runtime_contexts,
    ).toBeUndefined();
    const durable = readFileSync(eventV3Paths(root).active, "utf8");
    expect(durable).not.toContain(transcript);
    expect(durable).not.toContain(nativeSession);
    expect(durable).not.toContain(nativeTurn);
  });

  test("keeps a workflow child's pending context readable with hashed run ids", () => {
    const root = candidateRoot("codex");
    const nativeSession = "codex-workflow-child-pending";
    const nativeTurn = "codex-workflow-child-turn";
    const transcript = join(root, `rollout-fixture-${nativeSession}.jsonl`);
    writeFileSync(
      transcript,
      `${JSON.stringify({
        timestamp: "2026-08-21T20:24:00.000Z",
        ordinal: 1,
        type: "event_msg",
        payload: { type: "task_started", turn_id: nativeTurn },
      })}\n`,
    );
    const workflow = {
      run_id: stableScopeId("run", "wf-run-fixture"),
      workflow_id: stableScopeId("wf", "wf-run-fixture"),
    };
    recordHookSignalV3({
      ...baseInput(root, "session-start", parsed({ session_id: nativeSession }), "codex"),
      ...workflow,
    });
    recordHookSignalV3({
      ...baseInput(
        root,
        "user-prompt-submit",
        parsed({ session_id: nativeSession, turn_id: nativeTurn }),
        "codex",
      ),
      ...workflow,
    });
    const { result: stopped } = withRecorderWaits(() =>
      recordHookSignalV3({
        ...baseInput(
          root,
          "stop",
          parsed({ session_id: nativeSession, turn_id: nativeTurn, transcript_path: transcript }),
          "codex",
        ),
        ...workflow,
      }),
    );
    expect(stopped.state).toBe("recorded");
    const pending = readHookProducerStateV3(root, "codex", nativeSession)?.pending_runtime_contexts;
    expect(pending).toHaveLength(1);
    expect(pending?.[0]).toMatchObject(workflow);
    expect(listHookProducerStateRecordsV3(root).length).toBeGreaterThan(0);
  });

  test("refuses to publish a state its own reader would reject and keeps the previous file", () => {
    const root = candidateRoot("codex");
    const nativeSession = "codex-publish-validation";
    expect(
      recordHookSignalV3(
        baseInput(root, "session-start", parsed({ session_id: nativeSession }), "codex"),
      ).state,
    ).toBe("recorded");
    const [record] = listHookProducerStateRecordsV3(root);
    expect(record).toBeDefined();
    const before = readFileSync(record!.path, "utf8");
    const invalid = { ...record!.state, generation_id: "gen_not-a-uuid" as const };

    expect(() => publishHookProducerStateForTestV3(root, record!.path, invalid)).toThrow(
      "V3 producer state is invalid; refusing to publish",
    );
    expect(readFileSync(record!.path, "utf8")).toBe(before);
    expect(readdirSync(dirname(record!.path)).filter((name) => name.includes(".tmp-"))).toEqual([]);
    expect(readHookProducerStateV3(root, "codex", nativeSession)?.generation_id).toBe(
      record!.state.generation_id,
    );
  });

  test("reports why a state could not be saved even when its temp file cannot be removed", () => {
    const root = candidateRoot("codex");
    recordHookSignalV3(
      baseInput(root, "session-start", parsed({ session_id: "codex-save-refused" }), "codex"),
    );
    const [record] = listHookProducerStateRecordsV3(root);
    const before = readFileSync(record!.path, "utf8");
    // A process of its own: the replaced file calls would leak into other tests.
    const script = `
      import { mock } from "bun:test";
      import * as fs from "node:fs";
      const real = { ...fs };
      const refuse = (code) => () => { throw Object.assign(new Error(code), { code }); };
      mock.module("node:fs", () => ({
        ...real,
        renameSync: refuse("ENOSPC"),
        rmSync: refuse("EBUSY"),
        unlinkSync: refuse("EBUSY"),
      }));
      const { publishHookProducerStateForTestV3 } = await import(${JSON.stringify(join(import.meta.dir, "recorder.ts"))});
      const path = ${JSON.stringify(record!.path)};
      try {
        publishHookProducerStateForTestV3(${JSON.stringify(root)}, path, JSON.parse(real.readFileSync(path, "utf8")));
        console.log("saved");
      } catch (error) {
        console.log(error.code);
      }`;
    const child = Bun.spawnSync([process.execPath, "-e", script], { windowsHide: true });
    expect(child.stdout.toString().trim()).toBe("ENOSPC");
    expect(readFileSync(record!.path, "utf8")).toBe(before);
  });

  test("skips one invalid producer state in listings and records a diagnostic naming it", () => {
    const root = candidateRoot("codex");
    const badSession = "codex-listing-invalid";
    const goodSession = "codex-listing-valid";
    recordHookSignalV3(
      baseInput(root, "session-start", parsed({ session_id: badSession }), "codex"),
    );
    const [badRecord] = listHookProducerStateRecordsV3(root);
    expect(badRecord).toBeDefined();
    recordHookSignalV3(
      baseInput(root, "session-start", parsed({ session_id: goodSession }), "codex"),
    );
    expect(listHookProducerStateRecordsV3(root)).toHaveLength(2);
    const good = readHookProducerStateV3(root, "codex", goodSession);
    expect(good).toBeDefined();

    // Make one file fail the reader's validator without touching its mode.
    const corrupted = JSON.parse(readFileSync(badRecord!.path, "utf8")) as Record<string, unknown>;
    corrupted.generation_id = "gen_not-a-uuid";
    writeFileSync(badRecord!.path, `${JSON.stringify(corrupted)}\n`);

    const listed = listHookProducerStateRecordsV3(root, { includeTerminal: true });
    expect(listed.map(({ state }) => state.generation_id)).toEqual([good!.generation_id]);

    const scan = scanHookProducerStateRecordsV3(root);
    const sessionHash = basename(badRecord!.path, ".json") as `hid_${string}`;
    expect(scan.invalid).toEqual([
      {
        path: badRecord!.path,
        adapter: "codex",
        session_hash: sessionHash,
        reason: "V3 producer state is invalid",
        instance_id: badRecord!.state.instance_id,
      },
    ]);

    const diagnosticsDir = join(root, ".harnery/ledgers/v3/diagnostics");
    const diagnostics = readdirSync(diagnosticsDir)
      .filter((name) => name.startsWith("producer_state_invalid_skipped-"))
      .map((name) => JSON.parse(readFileSync(join(diagnosticsDir, name), "utf8")));
    expect(diagnostics.length).toBeGreaterThan(0);
    expect(diagnostics[0]).toMatchObject({
      category: "producer_state_invalid_skipped",
      adapter: "codex",
      session_hash: sessionHash,
      reason: "V3 producer state is invalid",
    });

    // A reader that targets the invalid session still fails closed.
    expect(() => readHookProducerStateV3(root, "codex", badSession)).toThrow(
      "V3 producer state is invalid",
    );
  });

  test("reconciles a Codex terminal written only after Stop returns", () => {
    const root = candidateRoot("codex");
    const nativeSession = "codex-post-stop-context-flush";
    const nativeTurn = "codex-post-stop-context-turn";
    const transcript = join(root, `rollout-fixture-${nativeSession}.jsonl`);
    writeFileSync(
      transcript,
      `${JSON.stringify({
        timestamp: "2026-08-21T20:24:00.000Z",
        ordinal: 1,
        type: "event_msg",
        payload: { type: "task_started", turn_id: nativeTurn },
      })}\n`,
    );
    recordHookSignalV3(
      baseInput(root, "session-start", parsed({ session_id: nativeSession }), "codex"),
    );
    recordHookSignalV3(
      baseInput(
        root,
        "user-prompt-submit",
        parsed({ session_id: nativeSession, turn_id: nativeTurn }),
        "codex",
      ),
    );
    const { result: stopped, delays } = withRecorderWaits(() =>
      recordHookSignalV3(
        baseInput(
          root,
          "stop",
          parsed({ session_id: nativeSession, turn_id: nativeTurn, transcript_path: transcript }),
          "codex",
        ),
      ),
    );
    expect(stopped.state).toBe("recorded");
    expect(delays).toEqual([75, 175]);
    expect(
      readHookProducerStateV3(root, "codex", nativeSession)?.pending_runtime_contexts,
    ).toHaveLength(1);

    appendFileSync(
      transcript,
      `${[
        {
          timestamp: "2026-08-21T20:24:14.100Z",
          ordinal: 2,
          type: "event_msg",
          payload: {
            type: "token_count",
            info: {
              last_token_usage: { input_tokens: 120_000 },
              model_context_window: 258_400,
            },
          },
        },
        {
          timestamp: "2026-08-21T20:24:15.200Z",
          ordinal: 3,
          type: "event_msg",
          payload: { type: "task_complete", turn_id: nativeTurn },
        },
      ]
        .map((row) => JSON.stringify(row))
        .join("\n")}\n`,
    );

    expect(
      reconcilePendingRuntimeContextV3({
        coordRoot: root,
        mode: "candidate",
        nativeSessionId: nativeSession,
        // The live route reconciles under the hook producer that wrote the turn.
        producer_id: "prd_hook",
        build_id: "build_fixture",
        platform: "linux",
      }),
    ).toEqual({ state: "settled" });
    expect(readLedgerV3(root)).toMatchObject({ complete: true, diagnostics: [] });
    const contexts = readLedgerV3(root)
      .events.map(({ event }) => event)
      .filter((event) => event.event_type === "context.observed");
    expect(contexts).toHaveLength(2);
    expect(
      contexts.at(-1)?.event_type === "context.observed" && contexts.at(-1)?.payload.measurement,
    ).toMatchObject({
      state: "observed",
      value: { used_tokens: 120_000, limit_tokens: 258_400 },
      attestation: "derived",
      confidence: "exact",
    });
    expect(
      readHookProducerStateV3(root, "codex", nativeSession)?.pending_runtime_contexts,
    ).toBeUndefined();
    const durable = readFileSync(eventV3Paths(root).active, "utf8");
    expect(durable).not.toContain(transcript);
    expect(durable).not.toContain(nativeSession);
    expect(durable).not.toContain(nativeTurn);
  });

  test("records fresh Codex context during an open turn with bounded cadence and deduplication", () => {
    const root = candidateRoot("codex");
    const nativeSession = "01a030b0-9de1-70f2-bda0-933d26e3c2c0";
    const nativeTurn = "active-context-turn";
    const transcript = join(root, `rollout-${nativeSession}.jsonl`);
    writeFileSync(
      transcript,
      `${[
        {
          timestamp: "2026-08-21T20:24:00.000Z",
          ordinal: 1,
          type: "event_msg",
          payload: { type: "task_started", turn_id: nativeTurn },
        },
        {
          timestamp: "2026-08-21T20:24:14.100Z",
          ordinal: 2,
          type: "event_msg",
          payload: {
            type: "token_count",
            info: {
              last_token_usage: { input_tokens: 120_000 },
              model_context_window: 258_400,
            },
          },
        },
      ]
        .map((row) => JSON.stringify(row))
        .join("\n")}\n`,
    );
    recordHookSignalV3(
      baseInput(root, "session-start", parsed({ session_id: nativeSession }), "codex"),
    );
    recordHookSignalV3(
      baseInput(
        root,
        "user-prompt-submit",
        parsed({ session_id: nativeSession, turn_id: nativeTurn }),
        "codex",
      ),
    );
    const requestTool = (
      toolId: string,
      observedAt: string,
      activeContextProbeIntervalMs?: number,
    ) => {
      const payload = parsed({
        session_id: nativeSession,
        turn_id: nativeTurn,
        transcript_path: transcript,
        tool_use_id: toolId,
        tool_name: "Bash",
      });
      expect(
        recordHookSignalV3({
          ...baseInput(root, "pre-tool-use", payload, "codex"),
          observed_at: observedAt,
        }).state,
      ).toBe("recorded");
      return recordHookSignalV3({
        ...baseInput(root, "post-tool-use", payload, "codex"),
        observed_at: observedAt,
        ...(activeContextProbeIntervalMs !== undefined
          ? { runtimeTelemetryOptions: { activeContextProbeIntervalMs } }
          : {}),
      });
    };

    expect(requestTool("tool-one", "2026-08-21T20:24:15.200Z").state).toBe("recorded");
    let contexts = readLedgerV3(root)
      .events.map(({ event }) => event)
      .filter((event) => event.event_type === "context.observed");
    expect(contexts).toHaveLength(1);
    expect(
      contexts[0]?.event_type === "context.observed" && contexts[0].payload.measurement,
    ).toEqual({
      state: "observed",
      value: {
        used_tokens: 120_000,
        limit_tokens: 258_400,
        remaining_tokens: 138_400,
        measured_at: "2026-08-21T20:24:14.100Z",
        method: "codex_transcript_token_count",
      },
      attestation: "derived",
      confidence: "exact",
    });

    appendFileSync(
      transcript,
      `${JSON.stringify({
        timestamp: "2026-08-21T20:24:16.000Z",
        ordinal: 3,
        type: "event_msg",
        payload: {
          type: "token_count",
          info: {
            last_token_usage: { input_tokens: 140_000 },
            model_context_window: 258_400,
          },
        },
      })}\n`,
    );
    expect(requestTool("tool-two", "2026-08-21T20:24:17.000Z").state).toBe("recorded");
    contexts = readLedgerV3(root)
      .events.map(({ event }) => event)
      .filter((event) => event.event_type === "context.observed");
    expect(contexts).toHaveLength(1);

    expect(requestTool("tool-three", "2026-08-21T20:24:18.000Z", 0).state).toBe("recorded");
    expect(requestTool("tool-four", "2026-08-21T20:24:19.000Z", 0).state).toBe("recorded");
    contexts = readLedgerV3(root)
      .events.map(({ event }) => event)
      .filter((event) => event.event_type === "context.observed");
    expect(contexts).toHaveLength(2);
    expect(
      contexts.at(-1)?.event_type === "context.observed" && contexts.at(-1)?.payload.measurement,
    ).toMatchObject({
      state: "observed",
      value: { used_tokens: 140_000, limit_tokens: 258_400, remaining_tokens: 118_400 },
    });
    appendFileSync(
      transcript,
      `${JSON.stringify({
        timestamp: "2026-08-21T20:24:20.000Z",
        ordinal: 4,
        type: "event_msg",
        payload: { type: "task_complete", turn_id: nativeTurn },
      })}\n`,
    );
    expect(
      recordHookSignalV3({
        ...baseInput(
          root,
          "stop",
          parsed({ session_id: nativeSession, turn_id: nativeTurn, transcript_path: transcript }),
          "codex",
        ),
        observed_at: "2026-08-21T20:24:20.100Z",
      }).state,
    ).toBe("recorded");
    expect(
      readLedgerV3(root)
        .events.map(({ event }) => event)
        .filter((event) => event.event_type === "context.observed"),
    ).toHaveLength(2);
    const durable = readFileSync(eventV3Paths(root).active, "utf8");
    expect(durable).not.toContain(transcript);
    expect(durable).not.toContain(nativeSession);
    expect(durable).not.toContain(nativeTurn);
  });

  test("records fresh turn-matched Claude context during an open turn", () => {
    const root = candidateRoot("claude-code");
    const nativeSession = "claude-active-context-session";
    const nativeTurn = "claude-active-context-turn";
    const transcript = join(root, "claude-active-context.jsonl");
    writeFileSync(
      transcript,
      `${[
        {
          type: "user",
          uuid: "claude-active-user",
          promptId: nativeTurn,
          sessionId: nativeSession,
          message: { role: "user", content: "PRIVATE_CLAUDE_PROMPT" },
        },
        {
          type: "assistant",
          uuid: "claude-active-assistant",
          parentUuid: "claude-active-user",
          sessionId: nativeSession,
          timestamp: "2026-08-21T20:24:14.100Z",
          message: {
            model: "claude-opus-5",
            usage: {
              input_tokens: 68_000,
              cache_creation_input_tokens: 320,
              cache_read_input_tokens: 300,
            },
          },
        },
      ]
        .map((row) => JSON.stringify(row))
        .join("\n")}\n`,
    );
    recordHookSignalV3(
      baseInput(root, "session-start", parsed({ session_id: nativeSession }), "claude-code"),
    );
    recordHookSignalV3(
      baseInput(
        root,
        "user-prompt-submit",
        parsed({ session_id: nativeSession, turn_id: nativeTurn, transcript_path: transcript }),
        "claude-code",
      ),
    );
    const toolPayload = parsed({
      session_id: nativeSession,
      turn_id: nativeTurn,
      transcript_path: transcript,
      tool_use_id: "claude-tool",
      tool_name: "Bash",
    });
    recordHookSignalV3({
      ...baseInput(root, "pre-tool-use", toolPayload, "claude-code"),
      observed_at: "2026-08-21T20:24:15.000Z",
    });
    expect(
      recordHookSignalV3({
        ...baseInput(root, "post-tool-use", toolPayload, "claude-code"),
        observed_at: "2026-08-21T20:24:15.200Z",
      }).state,
    ).toBe("recorded");

    const contexts = readLedgerV3(root)
      .events.map(({ event }) => event)
      .filter((event) => event.event_type === "context.observed");
    expect(contexts).toHaveLength(1);
    expect(
      contexts[0]?.event_type === "context.observed" && contexts[0].payload.measurement,
    ).toEqual({
      state: "observed",
      value: {
        used_tokens: 68_620,
        limit_tokens: 1_000_000,
        remaining_tokens: 931_380,
        measured_at: "2026-08-21T20:24:14.100Z",
        method: "claude_transcript_usage_model_capability",
      },
      attestation: "inferred",
      confidence: "high",
    });
    const durable = readFileSync(eventV3Paths(root).active, "utf8");
    expect(durable).not.toContain(transcript);
    expect(durable).not.toContain(nativeSession);
    expect(durable).not.toContain(nativeTurn);
    expect(durable).not.toContain("PRIVATE_CLAUDE_PROMPT");
  });

  test("reconciles a late Codex terminal on the next hook or session end", () => {
    for (const retrySignal of ["user-prompt-submit", "session-end"] as const) {
      const root = candidateRoot("codex");
      const nativeSession = `codex-unflushed-context-${retrySignal}`;
      const nativeTurn = `codex-unflushed-turn-${retrySignal}`;
      const transcript = join(root, `rollout-fixture-${nativeSession}.jsonl`);
      writeFileSync(
        transcript,
        `${JSON.stringify({
          timestamp: "2026-08-21T20:24:00.000Z",
          ordinal: 1,
          type: "event_msg",
          payload: { type: "task_started", turn_id: nativeTurn },
        })}\n`,
      );
      recordHookSignalV3(
        baseInput(root, "session-start", parsed({ session_id: nativeSession }), "codex"),
      );
      recordHookSignalV3(
        baseInput(
          root,
          "user-prompt-submit",
          parsed({ session_id: nativeSession, turn_id: nativeTurn }),
          "codex",
        ),
      );
      expect(
        recordHookSignalV3(
          baseInput(
            root,
            "stop",
            parsed({ session_id: nativeSession, turn_id: nativeTurn, transcript_path: transcript }),
            "codex",
          ),
        ).state,
      ).toBe("recorded");

      const partial = readLedgerV3(root)
        .events.map(({ event }) => event)
        .find((event) => event.event_type === "context.observed");
      expect(partial?.event_type === "context.observed" && partial.payload.measurement).toEqual({
        state: "expected_but_missing",
        capability: "context_usage",
        reason: "codex_transcript_turn_not_terminal",
      });
      expect(
        readHookProducerStateV3(root, "codex", nativeSession)?.pending_runtime_contexts,
      ).toHaveLength(1);

      appendFileSync(
        transcript,
        `${[
          {
            timestamp: "2026-08-21T20:24:14.100Z",
            ordinal: 2,
            type: "event_msg",
            payload: {
              type: "token_count",
              info: {
                last_token_usage: { input_tokens: 120_000 },
                model_context_window: 258_400,
              },
            },
          },
          {
            timestamp: "2026-08-21T20:24:15.200Z",
            ordinal: 3,
            type: "event_msg",
            payload: { type: "task_complete", turn_id: nativeTurn },
          },
        ]
          .map((row) => JSON.stringify(row))
          .join("\n")}\n`,
      );

      const retryPayload =
        retrySignal === "user-prompt-submit"
          ? parsed({ session_id: nativeSession, turn_id: `${nativeTurn}-next` })
          : parsed({ session_id: nativeSession });
      expect(recordHookSignalV3(baseInput(root, retrySignal, retryPayload, "codex")).state).toBe(
        "recorded",
      );

      const events = readLedgerV3(root).events.map(({ event }) => event);
      const contexts = events.filter((event) => event.event_type === "context.observed");
      expect(contexts).toHaveLength(2);
      const exact = contexts.at(-1);
      expect(exact?.event_type === "context.observed" && exact.payload.measurement).toMatchObject({
        state: "observed",
        value: { used_tokens: 120_000, limit_tokens: 258_400 },
        attestation: "derived",
        confidence: "exact",
      });
      expect(exact?.time.observed_at).not.toBe(partial?.time.observed_at);
      expect(
        readHookProducerStateV3(root, "codex", nativeSession)?.pending_runtime_contexts,
      ).toBeUndefined();
      const producerStatePath = join(
        root,
        ".harnery/ledgers/v3/private-producers/codex",
        readdirSync(join(root, ".harnery/ledgers/v3/private-producers/codex")).find((name) =>
          name.endsWith(".json"),
        )!,
      );
      expect(readFileSync(producerStatePath, "utf8")).not.toContain("pending_runtime_contexts");
      const projection = projectLatencyV3(readLedgerV3(root)).turns.find(
        (turn) => turn.turn_id === (exact?.scope as { turn_id?: string } | undefined)?.turn_id,
      );
      expect(projection?.context_coverage.state).toBe("observed");
      expect(projection?.context_percent).toBeCloseTo((120_000 / 258_400) * 100);
      const durable = readFileSync(eventV3Paths(root).active, "utf8");
      expect(durable).not.toContain(transcript);
      expect(durable).not.toContain(nativeSession);
      expect(durable).not.toContain(nativeTurn);
    }
  }, 10_000);

  test("queues a late Codex terminal when Stop omits transcript and turn paths", () => {
    const root = candidateRoot("codex");
    const nativeSession = "codex-pathless-stop-context";
    const nativeTurn = "codex-pathless-stop-turn";
    const transcript = join(root, `rollout-fixture-${nativeSession}.jsonl`);
    const runtimeTelemetryOptions = { codexRoots: [root] };
    writeFileSync(
      transcript,
      `${JSON.stringify({
        timestamp: "2026-08-21T20:24:00.000Z",
        ordinal: 1,
        type: "event_msg",
        payload: { type: "task_started", turn_id: nativeTurn },
      })}\n`,
    );
    recordHookSignalV3(
      baseInput(root, "session-start", parsed({ session_id: nativeSession }), "codex"),
    );
    recordHookSignalV3(
      baseInput(
        root,
        "user-prompt-submit",
        parsed({ session_id: nativeSession, turn_id: nativeTurn }),
        "codex",
      ),
    );

    expect(
      recordHookSignalV3({
        ...baseInput(root, "stop", parsed({ session_id: nativeSession }), "codex"),
        runtimeTelemetryOptions,
      }).state,
    ).toBe("recorded");
    expect(
      readHookProducerStateV3(root, "codex", nativeSession)?.pending_runtime_contexts,
    ).toMatchObject([{ native_turn_id: nativeTurn, attempts: 0 }]);

    appendFileSync(
      transcript,
      `${[
        {
          timestamp: "2026-08-21T20:24:14.100Z",
          ordinal: 2,
          type: "event_msg",
          payload: {
            type: "token_count",
            info: {
              last_token_usage: { input_tokens: 120_000 },
              model_context_window: 258_400,
            },
          },
        },
        {
          timestamp: "2026-08-21T20:24:15.200Z",
          ordinal: 3,
          type: "event_msg",
          payload: { type: "task_complete", turn_id: nativeTurn },
        },
      ]
        .map((row) => JSON.stringify(row))
        .join("\n")}\n`,
    );
    recordHookSignalV3({
      ...baseInput(
        root,
        "user-prompt-submit",
        parsed({ session_id: nativeSession, turn_id: `${nativeTurn}-next` }),
        "codex",
      ),
      runtimeTelemetryOptions,
    });

    const contexts = readLedgerV3(root)
      .events.map(({ event }) => event)
      .filter((event) => event.event_type === "context.observed");
    expect(contexts).toHaveLength(2);
    expect(
      contexts.at(-1)?.event_type === "context.observed" && contexts.at(-1)?.payload.measurement,
    ).toMatchObject({
      state: "observed",
      value: { used_tokens: 120_000, limit_tokens: 258_400 },
      attestation: "derived",
      confidence: "exact",
    });
    expect(
      readHookProducerStateV3(root, "codex", nativeSession)?.pending_runtime_contexts,
    ).toBeUndefined();
    const durable = readFileSync(eventV3Paths(root).active, "utf8");
    expect(durable).not.toContain(transcript);
    expect(durable).not.toContain(nativeSession);
    expect(durable).not.toContain(nativeTurn);
  });

  test.each([1, 2])("joins a Codex terminal flushed at approved-end retry %i", (flushAtRetry) => {
    const root = candidateRoot("codex");
    const nativeSession = "codex-approved-end-context-flush";
    const nativeTurn = "codex-approved-end-context-turn";
    const transcript = join(root, `rollout-fixture-${nativeSession}.jsonl`);
    writeFileSync(
      transcript,
      `${JSON.stringify({
        timestamp: "2026-08-21T20:24:00.000Z",
        ordinal: 1,
        type: "event_msg",
        payload: { type: "task_started", turn_id: nativeTurn },
      })}\n`,
    );
    recordHookSignalV3(
      baseInput(root, "session-start", parsed({ session_id: nativeSession }), "codex"),
    );
    recordHookSignalV3(
      baseInput(
        root,
        "user-prompt-submit",
        parsed({ session_id: nativeSession, turn_id: nativeTurn }),
        "codex",
      ),
    );
    recordHookSignalV3(
      baseInput(
        root,
        "stop",
        parsed({ session_id: nativeSession, turn_id: nativeTurn, transcript_path: transcript }),
        "codex",
      ),
    );
    const state = readHookProducerStateV3(root, "codex", nativeSession);
    if (!state) throw new Error("producer state missing");

    const terminalRows = `${[
      {
        timestamp: "2026-08-21T20:24:14.100Z",
        ordinal: 2,
        type: "event_msg",
        payload: {
          type: "token_count",
          info: {
            last_token_usage: { input_tokens: 120_000 },
            model_context_window: 258_400,
          },
        },
      },
      {
        timestamp: "2026-08-21T20:24:15.200Z",
        ordinal: 3,
        type: "event_msg",
        payload: { type: "task_complete", turn_id: nativeTurn },
      },
    ]
      .map((row) => JSON.stringify(row))
      .join("\n")}\n`;
    const { result: ended, delays } = withRecorderWaits(
      () =>
        recordApprovedSessionEndV3({
          coordRoot: root,
          mode: "candidate",
          instance_id: state.instance_id,
          generation_id: state.generation_id,
          build_id: "build_fixture",
          platform: "linux",
          reason: "approved_explicit_end",
          outcome: "succeeded",
          coordination_finalized: true,
        }),
      (requested) => {
        if (requested.length === flushAtRetry) appendFileSync(transcript, terminalRows);
      },
    );
    expect(ended.state).toBe("recorded");
    expect(delays).toEqual(flushAtRetry === 1 ? [250] : [250, 250]);

    const ledger = readLedgerV3(root);
    expect(ledger.diagnostics).toEqual([]);
    expect(ledger.complete).toBe(true);
    const events = ledger.events.map(({ event }) => event);
    const hookChain = events.filter((event) => event.producer.boot_id === state.boot_id);
    expect(new Set(hookChain.map((event) => event.producer.producer_id))).toEqual(
      new Set(["prd_hook"]),
    );
    expect(hookChain.map((event) => event.producer.sequence)).toEqual(
      hookChain.map((_, index) => index + 1),
    );
    const contexts = events.filter((event) => event.event_type === "context.observed");
    expect(contexts).toHaveLength(2);
    expect(
      contexts.at(-1)?.event_type === "context.observed" && contexts.at(-1)?.payload.measurement,
    ).toMatchObject({
      state: "observed",
      value: { used_tokens: 120_000, limit_tokens: 258_400 },
    });
    expect(events.at(-1)?.event_type).toBe("session.ended");
    expect(
      readHookProducerStateV3(root, "codex", nativeSession)?.pending_runtime_contexts,
    ).toBeUndefined();
  });

  test("bounds an unresolved Codex context join at approved session end", () => {
    const root = candidateRoot("codex");
    const nativeSession = "codex-approved-end-unresolved-context";
    const nativeTurn = "codex-approved-end-unresolved-turn";
    const transcript = join(root, `rollout-fixture-${nativeSession}.jsonl`);
    writeFileSync(
      transcript,
      `${JSON.stringify({
        timestamp: "2026-08-21T20:24:00.000Z",
        ordinal: 1,
        type: "event_msg",
        payload: { type: "task_started", turn_id: nativeTurn },
      })}\n`,
    );
    recordHookSignalV3(
      baseInput(root, "session-start", parsed({ session_id: nativeSession }), "codex"),
    );
    recordHookSignalV3(
      baseInput(
        root,
        "user-prompt-submit",
        parsed({ session_id: nativeSession, turn_id: nativeTurn }),
        "codex",
      ),
    );
    recordHookSignalV3(
      baseInput(
        root,
        "stop",
        parsed({ session_id: nativeSession, turn_id: nativeTurn, transcript_path: transcript }),
        "codex",
      ),
    );
    const state = readHookProducerStateV3(root, "codex", nativeSession);
    if (!state) throw new Error("producer state missing");

    const { result, delays } = withRecorderWaits(() =>
      recordApprovedSessionEndV3({
        coordRoot: root,
        mode: "candidate",
        instance_id: state.instance_id,
        generation_id: state.generation_id,
        build_id: "build_fixture",
        platform: "linux",
        reason: "approved_explicit_end",
        outcome: "succeeded",
        coordination_finalized: true,
      }),
    );
    expect(result.state).toBe("recorded");
    expect(delays).toEqual([250, 250]);
    expect(
      readHookProducerStateV3(root, "codex", nativeSession)?.pending_runtime_contexts,
    ).toBeUndefined();
    const events = readLedgerV3(root).events.map(({ event }) => event);
    expect(events.filter((event) => event.event_type === "context.observed")).toHaveLength(1);
    expect(events.at(-1)?.event_type).toBe("session.ended");
  });

  test("treats a native Codex session end as the final pending-context attempt", () => {
    const root = candidateRoot("codex");
    const nativeSession = "codex-native-end-unresolved-context";
    const nativeTurn = "codex-native-end-unresolved-turn";
    const transcript = join(root, `rollout-fixture-${nativeSession}.jsonl`);
    writeFileSync(
      transcript,
      `${JSON.stringify({
        timestamp: "2026-08-21T20:24:00.000Z",
        ordinal: 1,
        type: "event_msg",
        payload: { type: "task_started", turn_id: nativeTurn },
      })}\n`,
    );
    recordHookSignalV3(
      baseInput(root, "session-start", parsed({ session_id: nativeSession }), "codex"),
    );
    recordHookSignalV3(
      baseInput(
        root,
        "user-prompt-submit",
        parsed({ session_id: nativeSession, turn_id: nativeTurn }),
        "codex",
      ),
    );
    recordHookSignalV3(
      baseInput(
        root,
        "stop",
        parsed({ session_id: nativeSession, turn_id: nativeTurn, transcript_path: transcript }),
        "codex",
      ),
    );
    expect(
      readHookProducerStateV3(root, "codex", nativeSession)?.pending_runtime_contexts,
    ).toHaveLength(1);

    recordHookSignalV3(
      baseInput(root, "session-end", parsed({ session_id: nativeSession }), "codex"),
    );

    expect(
      readHookProducerStateV3(root, "codex", nativeSession)?.pending_runtime_contexts,
    ).toBeUndefined();
    const events = readLedgerV3(root).events.map(({ event }) => event);
    expect(events.filter((event) => event.event_type === "context.observed")).toHaveLength(1);
    expect(events.some((event) => event.event_type === "session.ended")).toBeTrue();
  });

  test("bounds late Codex context retries when the transcript remains unflushed", () => {
    const root = candidateRoot("codex");
    const nativeSession = "codex-bounded-context-retry";
    const nativeTurn = "codex-bounded-context-turn";
    const transcript = join(root, `rollout-fixture-${nativeSession}.jsonl`);
    writeFileSync(
      transcript,
      `${JSON.stringify({
        timestamp: "2026-08-21T20:24:00.000Z",
        ordinal: 1,
        type: "event_msg",
        payload: { type: "task_started", turn_id: nativeTurn },
      })}\n`,
    );
    for (const [signal, turn] of [
      ["session-start", undefined],
      ["user-prompt-submit", nativeTurn],
    ] as const) {
      recordHookSignalV3(
        baseInput(
          root,
          signal,
          parsed({ session_id: nativeSession, ...(turn ? { turn_id: turn } : {}) }),
          "codex",
        ),
      );
    }
    recordHookSignalV3(
      baseInput(
        root,
        "stop",
        parsed({ session_id: nativeSession, turn_id: nativeTurn, transcript_path: transcript }),
        "codex",
      ),
    );
    recordHookSignalV3(
      baseInput(root, "pre-compact", parsed({ session_id: nativeSession }), "codex"),
    );
    expect(
      readHookProducerStateV3(root, "codex", nativeSession)?.pending_runtime_contexts,
    ).toMatchObject([{ attempts: 1 }]);
    recordHookSignalV3(
      baseInput(root, "post-compact", parsed({ session_id: nativeSession }), "codex"),
    );
    expect(
      readHookProducerStateV3(root, "codex", nativeSession)?.pending_runtime_contexts,
    ).toBeUndefined();
  });

  test("records paired local Cursor tools with an exact terminal count and no bodies", () => {
    const fixture = JSON.parse(
      readFileSync(
        join(
          import.meta.dir,
          "../../../../../tests/fixtures/adapters/cursor/local-tool-hooks.json",
        ),
        "utf8",
      ),
    ) as {
      mode: "local";
      terminal_keys: string[];
      events: Array<{
        signal: Parameters<typeof recordHookSignalV3>[0]["signal"];
        observed_at: string;
        monotonic_ns: string;
        payload: Record<string, unknown>;
      }>;
    };
    const root = candidateRoot("cursor");

    const terminalFixture = fixture.events.find(({ signal }) => signal === "stop");
    expect(Object.keys(terminalFixture?.payload ?? {}).sort()).toEqual(
      [...fixture.terminal_keys].sort(),
    );

    for (const item of fixture.events) {
      const payload = parsePayload(JSON.stringify(item.payload), "cursor");
      if (!payload) throw new Error("Cursor local fixture did not parse");
      expect(payload.cursor_mode).toBe(fixture.mode);
      expect(
        recordHookSignalV3({
          ...baseInput(root, item.signal, payload, "cursor"),
          observed_at: item.observed_at,
          monotonic_ns: item.monotonic_ns,
          runtimeTelemetryOptions: { cursorRoots: [] },
        }).state,
      ).toBe("recorded");
    }

    const ledger = readLedgerV3(root);
    const events = ledger.events.map(({ event }) => event);
    expect(events.filter(({ event_type }) => event_type === "tool.requested")).toHaveLength(1);
    const tool = events.find(({ event_type }) => event_type === "tool.completed");
    expect(tool?.event_type === "tool.completed" && tool.payload.duration_ms).toMatchObject({
      state: "observed",
      value: 15_684,
    });
    const terminal = events.find(({ event_type }) => event_type === "turn.completed");
    expect(
      terminal?.event_type === "turn.completed" && terminal.payload.tool_call_count,
    ).toMatchObject({ state: "observed", value: 1 });
    const context = events.find(({ event_type }) => event_type === "context.observed");
    expect(context?.event_type === "context.observed" && context.payload.measurement).toEqual({
      state: "expected_but_missing",
      capability: "context_usage",
      reason: "cursor_context_database_unavailable",
    });
    const durable = readFileSync(eventV3Paths(root).active, "utf8");
    expect(durable).not.toContain("PRIVATE_PROMPT_BODY");
    expect(durable).not.toContain("PRIVATE_COMMAND_BODY");
    expect(durable).not.toContain("PRIVATE_RESULT_BODY");
  });

  test("marks the evidence-shaped seven-turn Cursor cloud channel unsupported", () => {
    const fixture = JSON.parse(
      readFileSync(
        join(
          import.meta.dir,
          "../../../../../tests/fixtures/adapters/cursor/cloud-private-worker.json",
        ),
        "utf8",
      ),
    ) as {
      mode: "cloud";
      cases: Array<{ conversation_id: string; completed_turn_ms: number[] }>;
    };
    let totalTurns = 0;
    let totalWallMs = 0;

    for (const [caseIndex, fixtureCase] of fixture.cases.entries()) {
      const root = candidateRoot("cursor");
      const baseEpochMs = Date.parse(`2026-08-19T${String(caseIndex).padStart(2, "0")}:00:00.000Z`);
      let elapsedMs = 0;
      for (const [turnIndex, durationMs] of fixtureCase.completed_turn_ms.entries()) {
        const nativeTurn = `cloud-turn-${caseIndex}-${turnIndex}`;
        const prompt = parsePayload(
          JSON.stringify({
            conversation_id: fixtureCase.conversation_id,
            generation_id: nativeTurn,
            hook_event_name: "beforeSubmitPrompt",
            prompt: "PRIVATE_PROMPT_BODY",
          }),
          "cursor",
        );
        const stop = parsePayload(
          JSON.stringify({
            conversation_id: fixtureCase.conversation_id,
            generation_id: nativeTurn,
            hook_event_name: "stop",
            status: "completed",
          }),
          "cursor",
        );
        if (!prompt || !stop) throw new Error("Cursor cloud fixture did not parse");
        expect(prompt.cursor_mode).toBe(fixture.mode);
        const promptNs = BigInt(elapsedMs) * 1_000_000n;
        expect(
          recordHookSignalV3({
            ...baseInput(root, "user-prompt-submit", prompt, "cursor"),
            observed_at: new Date(baseEpochMs + elapsedMs).toISOString(),
            monotonic_ns: promptNs.toString(),
          }).state,
        ).toBe("recorded");
        elapsedMs += durationMs;
        expect(
          recordHookSignalV3({
            ...baseInput(root, "stop", stop, "cursor"),
            observed_at: new Date(baseEpochMs + elapsedMs).toISOString(),
            monotonic_ns: (BigInt(elapsedMs) * 1_000_000n).toString(),
          }).state,
        ).toBe("recorded");
        elapsedMs += 1;
      }

      const ledger = readLedgerV3(root);
      const terminals = ledger.events
        .map(({ event }) => event)
        .filter(({ event_type }) => event_type === "turn.completed");
      expect(terminals).toHaveLength(fixtureCase.completed_turn_ms.length);
      for (const terminal of terminals) {
        expect(
          terminal.event_type === "turn.completed" && terminal.payload.tool_call_count,
        ).toEqual({ state: "unsupported", capability: "turn_tool_call_count" });
      }
      for (const turn of projectLatencyV3(ledger).turns) {
        expect(turn.tool_ms).toEqual({
          state: "unknown",
          known_ms: 0,
          reasons: ["tool_call_count_unsupported"],
        });
      }
      const durable = readFileSync(eventV3Paths(root).active, "utf8");
      expect(durable).not.toContain("PRIVATE_PROMPT_BODY");
      totalTurns += terminals.length;
      totalWallMs += fixtureCase.completed_turn_ms.reduce((sum, value) => sum + value, 0);
    }

    expect(totalTurns).toBe(7);
    expect(totalWallMs).toBe(5_669_140);
  }, 15_000);

  test("deduplicates Cursor generic and shell fallback hooks and counts repeated commands", () => {
    const root = candidateRoot("cursor");
    const nativeSession = "cursor-shell-fallback";
    const command = "harn agents status --end-turn";
    recordHookSignalV3(
      baseInput(root, "session-start", parsed({ conversation_id: nativeSession }), "cursor"),
    );
    recordHookSignalV3(
      baseInput(
        root,
        "user-prompt-submit",
        parsed({ conversation_id: nativeSession, turn_id: "cursor-turn" }),
        "cursor",
      ),
    );
    const shellPayload = parsed({
      conversation_id: nativeSession,
      turn_id: "cursor-turn",
      tool_name: "Shell",
      tool_input: { command },
      raw: { hook_event_name: "beforeShellExecution", command },
    });
    const genericPayload = parsed({
      conversation_id: nativeSession,
      turn_id: "cursor-turn",
      tool_use_id: "cursor-tool-one",
      tool_name: "Shell",
      tool_input: { command },
      raw: { hook_event_name: "preToolUse" },
    });

    expect(recordHookSignalV3(baseInput(root, "pre-tool-use", shellPayload, "cursor")).state).toBe(
      "recorded",
    );
    expect(recordHookSignalV3(baseInput(root, "pre-tool-use", genericPayload, "cursor"))).toEqual({
      state: "ignored",
    });
    expect(
      recordHookSignalV3(
        baseInput(
          root,
          "post-tool-use",
          parsed({
            ...shellPayload,
            tool_response: "ok",
            raw: { hook_event_name: "afterShellExecution", command, output: "ok" },
          }),
          "cursor",
        ),
      ).state,
    ).toBe("recorded");
    expect(
      recordHookSignalV3(
        baseInput(
          root,
          "post-tool-use",
          parsed({ ...genericPayload, tool_response: "ok" }),
          "cursor",
        ),
      ),
    ).toEqual({ state: "ignored" });

    // The same command in the same turn is a new call after the first closes.
    expect(recordHookSignalV3(baseInput(root, "pre-tool-use", shellPayload, "cursor")).state).toBe(
      "recorded",
    );
    expect(
      recordHookSignalV3(
        baseInput(
          root,
          "post-tool-use",
          parsed({ ...shellPayload, tool_response: "ok" }),
          "cursor",
        ),
      ).state,
    ).toBe("recorded");
    recordHookSignalV3(
      baseInput(
        root,
        "stop",
        parsed({ conversation_id: nativeSession, turn_id: "cursor-turn" }),
        "cursor",
      ),
    );

    const events = readLedgerV3(root).events.map(({ event }) => event);
    expect(events.filter((event) => event.event_type === "tool.requested")).toHaveLength(2);
    expect(events.filter((event) => event.event_type === "tool.completed")).toHaveLength(2);
    const stopped = events.find((event) => event.event_type === "turn.completed");
    expect(
      stopped?.event_type === "turn.completed" && stopped.payload.tool_call_count,
    ).toMatchObject({ state: "observed", value: 2 });
  });

  test("records supported native Codex terminal authority", () => {
    const root = candidateRoot("codex");
    const nativeSession = "codex-session";
    expect(
      recordHookSignalV3(
        baseInput(root, "session-start", parsed({ session_id: nativeSession }), "codex"),
      ).state,
    ).toBe("recorded");
    expect(
      recordHookSignalV3(
        baseInput(
          root,
          "session-end",
          parsed({ session_id: nativeSession, clean_exit: true }),
          "codex",
        ),
      ).state,
    ).toBe("recorded");
    expect(readLedgerV3(root).events.map(({ event }) => event.event_type)).toEqual([
      "ledger.genesis",
      "session.started",
      "session.ended",
    ]);
  });

  test("records one approved terminal and prevents resurrection", () => {
    const root = candidateRoot("codex");
    const nativeSession = "codex-approved-end";
    expect(
      recordHookSignalV3(
        baseInput(root, "session-start", parsed({ session_id: nativeSession }), "codex"),
      ).state,
    ).toBe("recorded");
    const state = readHookProducerStateV3(root, "codex", nativeSession);
    expect(state).toBeDefined();
    if (!state) throw new Error("producer state missing");
    const input = {
      coordRoot: root,
      mode: "candidate" as const,
      instance_id: state.instance_id,
      generation_id: state.generation_id,
      build_id: "build_fixture" as const,
      platform: "linux" as const,
      reason: "approved_explicit_end" as const,
      outcome: "succeeded" as const,
      coordination_finalized: true,
    };
    expect(recordApprovedSessionEndV3(input).state).toBe("recorded");
    expect(recordApprovedSessionEndV3(input).state).toBe("already_ended");
    expect(
      recordHookSignalV3(
        baseInput(root, "user-prompt-submit", parsed({ session_id: nativeSession }), "codex"),
      ).state,
    ).not.toBe("recorded");
    const terminal = readLedgerV3(root)
      .events.map(({ event }) => event)
      .filter((event) => event.event_type === "session.ended");
    expect(terminal).toHaveLength(1);
    expect(terminal[0]?.payload).toMatchObject({
      authority: "approved",
      reason: "approved_explicit_end",
    });
  });

  test("queues an explicit end inside a live turn and finalizes after that turn closes", () => {
    const root = candidateRoot("codex");
    const nativeSession = "codex-deferred-end";
    recordHookSignalV3(
      baseInput(root, "session-start", parsed({ session_id: nativeSession }), "codex"),
    );
    recordHookSignalV3(
      baseInput(root, "user-prompt-submit", parsed({ session_id: nativeSession }), "codex"),
    );
    recordHookSignalV3(
      baseInput(
        root,
        "pre-tool-use",
        parsed({ session_id: nativeSession, tool_use_id: "end-command", tool_name: "Bash" }),
        "codex",
      ),
    );
    const state = readHookProducerStateV3(root, "codex", nativeSession);
    if (!state) throw new Error("producer state missing");
    expect(
      requestSessionEndExplicitV3({
        coordRoot: root,
        instance_id: state.instance_id,
        generation_id: state.generation_id,
        outcome: "succeeded",
        coordination_finalized: true,
      }).state,
    ).toBe("queued");
    expect(reconcileSessionFinalizationV3(root, { archive_observations: [] })).toMatchObject({
      finalized: 0,
      pending: 1,
    });
    recordHookSignalV3(
      baseInput(
        root,
        "post-tool-use",
        parsed({ session_id: nativeSession, tool_use_id: "end-command", tool_name: "Bash" }),
        "codex",
      ),
    );
    recordHookSignalV3(baseInput(root, "stop", parsed({ session_id: nativeSession }), "codex"));
    expect(reconcileSessionFinalizationV3(root, { archive_observations: [] })).toMatchObject({
      finalized: 1,
      pending: 0,
      cancelled: 0,
    });
    expect(readHookProducerStateV3(root, "codex", nativeSession)?.terminal).toBeTrue();
    expect(listSessionFinalizationRequestsV3(root)[0]).toMatchObject({
      trigger: "explicit_end",
      status: "completed",
    });
  });

  test("cancels a deferred explicit end when new work starts", () => {
    const root = candidateRoot("codex");
    const nativeSession = "codex-cancel-deferred-end";
    recordHookSignalV3(
      baseInput(root, "session-start", parsed({ session_id: nativeSession }), "codex"),
    );
    recordHookSignalV3(
      baseInput(root, "user-prompt-submit", parsed({ session_id: nativeSession }), "codex"),
    );
    const state = readHookProducerStateV3(root, "codex", nativeSession);
    if (!state) throw new Error("producer state missing");
    expect(
      requestSessionEndExplicitV3({
        coordRoot: root,
        instance_id: state.instance_id,
        generation_id: state.generation_id,
        coordination_finalized: true,
      }).state,
    ).toBe("queued");
    recordHookSignalV3(baseInput(root, "stop", parsed({ session_id: nativeSession }), "codex"));
    recordHookSignalV3(
      baseInput(root, "user-prompt-submit", parsed({ session_id: nativeSession }), "codex"),
    );
    expect(reconcileSessionFinalizationV3(root, { archive_observations: [] })).toMatchObject({
      finalized: 0,
      cancelled: 1,
    });
    expect(readHookProducerStateV3(root, "codex", nativeSession)?.terminal).toBeFalse();
    expect(listSessionFinalizationRequestsV3(root)[0]?.status).toBe("cancelled");
  });

  test("gives verified archive a cancellation grace period before finalizing", () => {
    const root = candidateRoot("codex");
    writeFileSync(
      join(root, ".harnery/config.jsonc"),
      JSON.stringify({ coord: { finalization: { archive_grace_seconds: 60 } } }),
    );
    const nativeSession = "codex-archive-grace";
    expect(
      recordHookSignalV3(
        baseInput(root, "session-start", parsed({ session_id: nativeSession }), "codex"),
      ).state,
    ).toBe("recorded");
    const observedAt = "2026-08-17T12:00:00.000Z";
    const first = reconcileSessionFinalizationV3(root, {
      now: new Date(observedAt),
      archive_observations: [
        {
          adapter: "codex",
          native_session_id: nativeSession,
          archived: true,
          observed_at: observedAt,
        },
      ],
    });
    expect(first).toMatchObject({ observed: 1, finalized: 0, pending: 1 });
    expect(listSessionFinalizationRequestsV3(root)[0]?.status).toBe("pending");
    const second = reconcileSessionFinalizationV3(root, {
      now: new Date("2026-08-17T12:01:01.000Z"),
      archive_observations: [],
    });
    expect(second.finalized).toBe(1);
    const terminal = readLedgerV3(root)
      .events.map(({ event }) => event)
      .find((event) => event.event_type === "session.ended");
    expect(terminal?.payload).toMatchObject({
      authority: "approved",
      reason: "approved_verified_archive",
    });
  });

  test("reads only known Codex archive identities from a private database snapshot", () => {
    const root = candidateRoot("codex");
    const nativeSession = "known-codex-thread";
    expect(
      recordHookSignalV3(
        baseInput(root, "session-start", parsed({ session_id: nativeSession }), "codex"),
      ).state,
    ).toBe("recorded");
    const databasePath = join(root, "codex-state.sqlite");
    const database = new Database(databasePath);
    database.run(
      "CREATE TABLE threads (id TEXT PRIMARY KEY, archived INTEGER NOT NULL, archived_at INTEGER, updated_at_ms INTEGER NOT NULL)",
    );
    database.run("INSERT INTO threads VALUES (?, 1, ?, ?)", [
      nativeSession,
      1_776_668_400,
      1_776_668_400_000,
    ]);
    database.run("INSERT INTO threads VALUES (?, 1, ?, ?)", [
      "unrelated-private-thread",
      1_776_668_401,
      1_776_668_401_000,
    ]);
    database.close();
    expect(readCodexArchiveObservationsV3(root, { databasePath }).observations).toEqual([
      {
        adapter: "codex",
        native_session_id: nativeSession,
        archived: true,
        observed_at: "2026-04-20T07:00:00.000Z",
      },
    ]);
    expect(readFileSync(eventV3Paths(root).active, "utf8")).not.toContain(nativeSession);
  });

  test("keeps host loss provisional until the cascade grace expires", () => {
    const root = candidateRoot("codex");
    writeFileSync(
      join(root, ".harnery/config.jsonc"),
      JSON.stringify({ coord: { finalization: { cascade_grace_seconds: 30 } } }),
    );
    const nativeSession = "host-loss-session";
    recordHookSignalV3(
      baseInput(root, "session-start", parsed({ session_id: nativeSession }), "codex"),
    );
    const state = readHookProducerStateV3(root, "codex", nativeSession);
    if (!state) throw new Error("producer state missing");
    expect(
      observeHostDisappearedV3({
        coordRoot: root,
        instance_id: state.instance_id,
        generation_id: state.generation_id,
        observed_at: "2026-08-17T13:00:00.000Z",
      }).state,
    ).toBe("observed");
    expect(
      reconcileSessionFinalizationV3(root, {
        now: new Date("2026-08-17T13:00:29.000Z"),
        archive_observations: [],
      }).finalized,
    ).toBe(0);
    expect(
      reconcileSessionFinalizationV3(root, {
        now: new Date("2026-08-17T13:00:31.000Z"),
        archive_observations: [],
      }).finalized,
    ).toBe(1);
  });

  test("records exact Cursor pre-compaction context but refuses unsupported completion telemetry", () => {
    const root = candidateRoot("cursor");
    const nativeSession = "cursor-session";
    expect(
      recordHookSignalV3(
        baseInput(root, "session-start", parsed({ session_id: nativeSession }), "cursor"),
      ).state,
    ).toBe("recorded");
    expect(
      recordHookSignalV3(
        baseInput(
          root,
          "user-prompt-submit",
          parsed({ session_id: nativeSession, turn_id: "cursor-turn" }),
          "cursor",
        ),
      ).state,
    ).toBe("recorded");
    expect(
      recordHookSignalV3(
        baseInput(
          root,
          "pre-compact",
          parsed({
            session_id: nativeSession,
            raw: {
              context_tokens: 236_096,
              context_window_size: 256_000,
              context_usage_percent: 92.225,
            },
          }),
          "cursor",
        ),
      ).state,
    ).toBe("recorded");
    const events = readLedgerV3(root).events.map(({ event }) => event);
    const compaction = events.find((event) => event.event_type === "context.compaction_started");
    expect(
      compaction?.event_type === "context.compaction_started" && compaction.payload.before,
    ).toMatchObject({
      state: "observed",
      value: { used_tokens: 236_096, limit_tokens: 256_000, remaining_tokens: 19_904 },
      attestation: "native",
      confidence: "exact",
    });
    const context = events.find((event) => event.event_type === "context.observed");
    expect(context?.event_type === "context.observed" && context.payload.measurement).toMatchObject(
      {
        state: "observed",
        value: { used_tokens: 236_096, limit_tokens: 256_000, remaining_tokens: 19_904 },
        attestation: "native",
        confidence: "exact",
      },
    );
    expect(
      recordHookSignalV3(
        baseInput(
          root,
          "post-compact",
          parsed({ session_id: nativeSession, raw: { post_tokens: 20, context_window_size: 100 } }),
          "cursor",
        ),
      ),
    ).toEqual({ state: "gate_closed", reason: "signal_not_approved:post_compaction" });
  });

  test("records Cursor native percentage telemetry at an active tool boundary", () => {
    const root = candidateRoot("cursor");
    const nativeSession = "cursor-active-context";
    const nativeTurn = "cursor-active-turn";
    recordHookSignalV3(
      baseInput(root, "session-start", parsed({ session_id: nativeSession }), "cursor"),
    );
    recordHookSignalV3(
      baseInput(
        root,
        "user-prompt-submit",
        parsed({ session_id: nativeSession, turn_id: nativeTurn }),
        "cursor",
      ),
    );
    const request = parsed({
      session_id: nativeSession,
      turn_id: nativeTurn,
      tool_use_id: "cursor-context-tool",
      tool_name: "Shell",
    });
    recordHookSignalV3(baseInput(root, "pre-tool-use", request, "cursor"));
    expect(
      recordHookSignalV3({
        ...baseInput(
          root,
          "post-tool-use",
          parsed({
            ...request,
            raw: { context_usage_percent: 41.25 },
          }),
          "cursor",
        ),
        observed_at: "2026-08-21T20:24:15.200Z",
      }).state,
    ).toBe("recorded");

    const contexts = readLedgerV3(root)
      .events.map(({ event }) => event)
      .filter((event) => event.event_type === "context.observed");
    expect(contexts).toHaveLength(1);
    expect(
      contexts[0]?.event_type === "context.observed" && contexts[0].payload.measurement,
    ).toEqual({
      state: "observed",
      value: {
        used_percent: 41.25,
        remaining_percent: 58.75,
        measured_at: "2026-08-21T20:24:15.200Z",
        method: "cursor_hook",
      },
      attestation: "native",
      confidence: "exact",
    });

    for (const signal of ["pre-tool-use", "post-tool-use"] as const) {
      recordHookSignalV3({
        ...baseInput(
          root,
          signal,
          parsed({
            session_id: nativeSession,
            turn_id: nativeTurn,
            tool_use_id: "cursor-context-tool-two",
            tool_name: "Shell",
            raw: { context_usage_percent: 41.25 },
          }),
          "cursor",
        ),
        observed_at: "2026-08-21T20:24:16.200Z",
        runtimeTelemetryOptions: { activeContextProbeIntervalMs: 0 },
      });
    }
    expect(
      readLedgerV3(root)
        .events.map(({ event }) => event)
        .filter((event) => event.event_type === "context.observed"),
    ).toHaveLength(1);
  });

  test("marks a regressing wall clock instead of poisoning the authority", () => {
    const root = candidateRoot();
    const nativeSession = "regressing-clock-session";
    const signals: [Parameters<typeof recordHookSignalV3>[0]["signal"], ParsedPayload, string][] = [
      ["session-start", parsed({ session_id: nativeSession }), "2026-08-19T19:39:00.000Z"],
      [
        "user-prompt-submit",
        parsed({ session_id: nativeSession, turn_id: "regressing-turn" }),
        "2026-08-19T19:39:10.000Z",
      ],
      [
        "pre-tool-use",
        parsed({ session_id: nativeSession, tool_use_id: "tool-one", tool_name: "Read" }),
        "2026-08-19T19:39:30.000Z",
      ],
      [
        "post-tool-use",
        parsed({ session_id: nativeSession, tool_use_id: "tool-one", tool_name: "Read" }),
        "2026-08-19T19:39:36.078Z",
      ],
      // One millisecond behind the tool terminal it was caused by. The reader
      // rejects that only when the row leaves it unmarked.
      [
        "stop",
        parsed({ session_id: nativeSession, turn_id: "regressing-turn" }),
        "2026-08-19T19:39:36.077Z",
      ],
    ];
    for (const [signal, payload, observedAt] of signals) {
      recordHookSignalV3({ ...baseInput(root, signal, payload), observed_at: observedAt });
    }

    const ledger = readLedgerV3(root);
    expect(ledger.diagnostics).toEqual([]);
    expect(ledger.complete).toBe(true);
    const events = ledger.events.map(({ event }) => event);
    const turnTerminal = events.find((event) => event.event_type === "turn.completed");
    const toolTerminal = events.find((event) => event.event_type === "tool.completed");
    expect(turnTerminal?.time.skew).toBe("regressed");
    expect(turnTerminal?.time.observed_at).toBe("2026-08-19T19:39:36.077Z");
    expect(toolTerminal?.time.skew).toBe("unknown");
  });
});

function candidateRoot(
  adapter: Parameters<typeof recordHookSignalV3>[0]["adapter"] = "claude-code",
): string {
  const root = temporaryRoot();
  const keyStore = loadOrCreateFingerprintKeyStoreV3(
    root,
    () => new Date("2026-08-16T17:00:00.000Z"),
  );
  const profile: CandidateProfileV3 = {
    initial_schema_digest: EVENT_V3_SCHEMA_DIGEST,
    contract_source_digest: sha256V3("contract"),
    harnery_commit: "fixture",
    host_repository_commit: "fixture",
    producer_build_ids: ["build_fixture"],
    adapter_capability_profile_digests: [
      `sha256:${adapterCapabilityProfileDigestV3(adapter).slice(4)}`,
    ],
    config_digest: sha256V3("config"),
    canonicalizer_version: "harnery-jcs-nfc-v1",
    fingerprint_version: "hmac-sha256-v1",
    privacy_key_epoch: keyStore.active_epoch_id,
    candidate_created_at: "2026-08-16T18:00:00.000Z",
  };
  const event = buildEventV3("ledger.genesis", {
    producer: {
      producer_id: "prd_cutover",
      boot_id: "boot_cutover",
      sequence: 1,
      component: "recovery",
      build_id: "build_fixture",
      platform: "linux",
    },
    scope: { root_id: "root_fixture", instance_id: "inst_cutover" },
    links: { caused_by: [] },
    provenance: {
      source_event: "cutover.genesis",
      attestation: "operator",
      confidence: "exact",
      attribution: {
        method: "explicit_argument",
        state: "verified",
        subject_instance_id: "inst_cutover",
      },
    },
    payload: {
      genesis_id: "gex_00000000-0000-0000-0000-000000000001",
      genesis_profile_digest: candidateProfileDigestV3(profile),
      contract_digest: profile.contract_source_digest,
      generated_schema_digest: EVENT_V3_SCHEMA_DIGEST,
      canonicalizer: "harnery-jcs-nfc-v1",
      privacy_epoch_id: profile.privacy_key_epoch,
      candidate_created_at: profile.candidate_created_at,
    },
  });
  const manifest: CandidateGenesisManifestV3 = {
    manifest_version: 1,
    kind: "candidate_genesis",
    profile,
    event,
  };
  const path = join(root, EVENT_V3_GENESIS_MANIFEST);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, `${canonicalJsonV3(manifest)}\n`, { mode: 0o600 });
  expect(repairEventV3ControlPair(root).state).toBe("candidate");
  return root;
}

function baseInput(
  root: string,
  signal: Parameters<typeof recordHookSignalV3>[0]["signal"],
  payload: ParsedPayload,
  adapter: Parameters<typeof recordHookSignalV3>[0]["adapter"] = "claude-code",
) {
  return {
    coordRoot: root,
    mode: "candidate" as const,
    signal,
    payload,
    adapter,
    instance_id: "inst_fixture" as const,
    producer_id: "prd_hook" as const,
    build_id: "build_fixture" as const,
    platform: "linux" as const,
    adapterVersion: "1.0.0",
    harnessVersion: "1.0.0",
  };
}

function parsed(values: Partial<ParsedPayload>): ParsedPayload {
  return { raw: {}, ...values };
}

function temporaryRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "harnery-v3-recorder-"));
  roots.push(root);
  return root;
}

describe("event ledger V3 runtime tuning attestation changes", () => {
  test("records a late Antigravity model and same-effort model switches exactly once", () => {
    const root = candidateRoot("antigravity");
    const session_id = "late-model";
    const record = (signal: Parameters<typeof baseInput>[1], values: Partial<ParsedPayload>) =>
      recordHookSignalV3(baseInput(root, signal, parsed({ session_id, ...values }), "antigravity"));
    record("session-start", {});
    record("user-prompt-submit", { turn_id: "turn-1", model: "one-high", effort: "high" });
    expect(readHookProducerStateV3(root, "antigravity", session_id)?.last_attested_model?.id).toBe(
      "one-high",
    );
    for (const model of ["one-high", "two-high", "three"]) {
      const values = {
        model,
        effort: model.endsWith("-high") ? "high" : undefined,
        tool_use_id: model,
        tool_name: "Read",
      };
      record("pre-tool-use", values);
      record("post-tool-use", values);
    }
    const reports = readLedgerV3(root).events.flatMap(({ event }) =>
      event.event_type === "session.attestation_changed" ? [event.payload.runtime_attestation] : [],
    );
    expect(reports.map(({ model }) => model.state === "observed" && model.value.id)).toEqual([
      "one-high",
      "two-high",
      "three",
    ]);
    expect(reports[0]?.model).toMatchObject({ attestation: "native", confidence: "exact" });
    expect(reports[1]?.tuning).toMatchObject({ state: "observed", value: { effort: "high" } });
    expect(reports[2]?.tuning.state).toBe("expected_but_missing");
  });

  test("recovers Claude model and speed at Stop even without an effort change", () => {
    const root = candidateRoot();
    const session_id = "late-model";
    const transcript_path = join(root, "late-model.jsonl");
    writeFileSync(
      transcript_path,
      `${JSON.stringify({
        type: "assistant",
        sessionId: session_id,
        effort: "high",
        message: { model: "claude-fixture", usage: { speed: "standard" }, content: "PRIVATE_BODY" },
      })}\n`,
    );
    recordHookSignalV3(baseInput(root, "session-start", parsed({ session_id, effort: "high" })));
    recordHookSignalV3(
      baseInput(root, "user-prompt-submit", parsed({ session_id, turn_id: "t1" })),
    );
    recordHookSignalV3(
      baseInput(root, "stop", parsed({ session_id, transcript_path, effort: "high" })),
    );
    const state = readHookProducerStateV3(root, "claude-code", session_id);
    expect(state?.last_attested_model?.id).toBe("claude-fixture");
    expect(state?.last_attested_tuning).toEqual({ effort: "high", speed: "standard" });
    expect(readFileSync(eventV3Paths(root).active, "utf8")).not.toContain("PRIVATE_BODY");
  });

  test("emits attestation_changed when CC effort moves, once, with refreshed state", () => {
    const root = candidateRoot();
    const nativeSession = "native-session-tuning";
    recordHookSignalV3(
      baseInput(
        root,
        "session-start",
        parsed({ session_id: nativeSession, model: "claude-fable-5" }),
      ),
    );
    recordHookSignalV3(
      baseInput(root, "user-prompt-submit", parsed({ session_id: nativeSession, turn_id: "t1" })),
    );
    // First observed effort: the session started expected_but_missing, so the
    // first native observation lands as a change.
    recordHookSignalV3(
      baseInput(
        root,
        "pre-tool-use",
        parsed({
          session_id: nativeSession,
          tool_use_id: "call-1",
          tool_name: "Bash",
          effort: "high",
        }),
      ),
    );
    // Same effort again: no second event.
    recordHookSignalV3(
      baseInput(
        root,
        "post-tool-use",
        parsed({
          session_id: nativeSession,
          tool_use_id: "call-1",
          tool_name: "Bash",
          effort: "high",
        }),
      ),
    );
    // Operator moves the slider: one more event.
    recordHookSignalV3(
      baseInput(
        root,
        "pre-tool-use",
        parsed({
          session_id: nativeSession,
          tool_use_id: "call-2",
          tool_name: "Bash",
          effort: "xhigh",
        }),
      ),
    );

    const events = readLedgerV3(root).events.map(({ event }) => event);
    const changes = events.filter((event) => event.event_type === "session.attestation_changed");
    expect(changes.length).toBe(2);
    const started = events.find((event) => event.event_type === "session.started");
    if (started?.event_type !== "session.started") throw new Error("session start missing");
    const [first, second] = changes as [
      Extract<(typeof events)[number], { event_type: "session.attestation_changed" }>,
      Extract<(typeof events)[number], { event_type: "session.attestation_changed" }>,
    ];
    expect(first.payload.prior_attestation_id).toBe(started.attestation_id);
    expect(first.payload.runtime_attestation.tuning).toMatchObject({
      state: "observed",
      value: { effort: "high" },
      attestation: "native",
    });
    expect(second.payload.prior_attestation_id).toBe(first.attestation_id);
    expect(second.payload.runtime_attestation.tuning).toMatchObject({
      state: "observed",
      value: { effort: "xhigh" },
    });
    // The refreshed attestation keeps the session's observed model.
    expect(second.payload.runtime_attestation.model).toMatchObject({
      state: "observed",
      value: { provider: "anthropic", id: "claude-fable-5" },
    });
    // A tuning refresh must preserve effective telemetry evidence verbatim.
    expect(second.payload.runtime_attestation.telemetry).toEqual(
      started.payload.runtime_attestation.telemetry,
    );
    // Later events ride the new attestation id.
    const laterTool = [...events].reverse().find((event) => event.event_type === "tool.requested");
    expect(laterTool?.attestation_id).toBe(second.attestation_id);
  });

  test("probes Codex tuning once per turn on post-tool-use while effort is unknown", () => {
    const root = candidateRoot("codex");
    const nativeSession = "01a02cc5-0000-7000-8000-000000000001";
    const rolloutDir = join(root, "sessions", "2026", "08", "22");
    mkdirSync(rolloutDir, { recursive: true });
    const rolloutPath = join(rolloutDir, `rollout-fixture-${nativeSession}.jsonl`);
    writeFileSync(
      rolloutPath,
      `${JSON.stringify({
        timestamp: "2026-08-23T02:00:00.000Z",
        type: "turn_context",
        payload: { turn_id: "t1", model: "gpt-5.6-sol", effort: "xhigh" },
      })}\n`,
    );
    recordHookSignalV3({
      ...baseInput(root, "session-start", parsed({ session_id: nativeSession }), "codex"),
    });
    recordHookSignalV3(
      baseInput(
        root,
        "user-prompt-submit",
        parsed({ session_id: nativeSession, turn_id: "t1" }),
        "codex",
      ),
    );
    recordHookSignalV3(
      baseInput(
        root,
        "post-tool-use",
        parsed({
          session_id: nativeSession,
          tool_use_id: "c1",
          tool_name: "shell",
          transcript_path: rolloutPath,
        }),
        "codex",
      ),
    );
    const events = readLedgerV3(root).events.map(({ event }) => event);
    const changes = events.filter((event) => event.event_type === "session.attestation_changed");
    expect(changes.length).toBe(1);
    expect(
      (
        changes[0] as Extract<
          (typeof events)[number],
          { event_type: "session.attestation_changed" }
        >
      ).payload.runtime_attestation.tuning,
    ).toMatchObject({ state: "observed", value: { effort: "xhigh" } });
    // A second tool event in the same turn does not re-probe or re-emit.
    recordHookSignalV3(
      baseInput(
        root,
        "post-tool-use",
        parsed({
          session_id: nativeSession,
          tool_use_id: "c2",
          tool_name: "shell",
          transcript_path: rolloutPath,
        }),
        "codex",
      ),
    );
    const after = readLedgerV3(root)
      .events.map(({ event }) => event)
      .filter((event) => event.event_type === "session.attestation_changed");
    expect(after.length).toBe(1);
  });

  test("stays silent when effort never moves and for payloads without effort", () => {
    const root = candidateRoot();
    const nativeSession = "native-session-static";
    recordHookSignalV3(
      baseInput(root, "session-start", parsed({ session_id: nativeSession, effort: "high" })),
    );
    recordHookSignalV3(
      baseInput(root, "user-prompt-submit", parsed({ session_id: nativeSession, turn_id: "t1" })),
    );
    for (const id of ["a", "b"]) {
      recordHookSignalV3(
        baseInput(
          root,
          "pre-tool-use",
          parsed({
            session_id: nativeSession,
            tool_use_id: id,
            tool_name: "Bash",
            effort: "high",
          }),
        ),
      );
    }
    // A no-dial payload (no effort) must not flap the baseline.
    recordHookSignalV3(
      baseInput(
        root,
        "post-tool-use",
        parsed({ session_id: nativeSession, tool_use_id: "b", tool_name: "Bash" }),
      ),
    );
    const events = readLedgerV3(root).events.map(({ event }) => event);
    expect(
      events.filter((event) => event.event_type === "session.attestation_changed").length,
    ).toBe(0);
  });
});

describe("event ledger V3 hook intake spool", () => {
  const LEDGER_ROOT = ".harnery/ledgers/v3";

  function statePathFor(root: string, adapter = "claude-code"): string {
    const directory = join(root, LEDGER_ROOT, "private-producers", adapter);
    const name = readdirSync(directory).find((entry) => entry.endsWith(".json"));
    if (!name) throw new Error("no producer state file");
    return join(directory, name);
  }

  function holdStateLease(root: string, statePath: string) {
    return acquireNoClobberLease({
      path: `${statePath}.lease`,
      scope: "event-v3-hook-producer",
      authoritySha256: createHash("sha256")
        .update(join(root))
        .update("\0")
        .update(statePath)
        .digest("hex"),
      staleAfterMs: 5_000,
    });
  }

  function intakeDir(root: string, adapter = "claude-code"): string {
    return join(root, LEDGER_ROOT, "intake", "hook", adapter);
  }

  function intakeEntryCount(root: string, adapter = "claude-code"): number {
    const directory = intakeDir(root, adapter);
    if (!existsSync(directory)) return 0;
    return readdirSync(directory)
      .map((group) => readdirSync(join(directory, group)).length)
      .reduce((sum, count) => sum + count, 0);
  }

  function diagnosticsFiles(root: string): string[] {
    const directory = join(root, LEDGER_ROOT, "diagnostics");
    return existsSync(directory) ? readdirSync(directory) : [];
  }

  test("queue_only stops at the durable queue, and the session drain records it", () => {
    const root = candidateRoot();
    const nativeSession = "queue-only-session";
    recordHookSignalV3(baseInput(root, "session-start", parsed({ session_id: nativeSession })));
    const ended = () =>
      readLedgerV3(root).events.filter(({ event }) => event.event_type === "session.ended");

    const before = Date.now();
    const queued = recordHookSignalV3({
      ...baseInput(root, "session-end", parsed({ session_id: nativeSession })),
      observed_at: undefined,
      intake: "queue_only",
    });
    const after = Date.now();
    if (queued.state !== "spooled" || !queued.session_hash) throw new Error("not queued");
    expect(intakeEntryCount(root)).toBe(1);
    expect(ended()).toHaveLength(0);

    Bun.sleepSync(20);
    expect(
      drainHookSessionIntakeV3({
        coordRoot: root,
        adapter: "claude-code",
        session_hash: queued.session_hash,
      }),
    ).toBe(true);
    expect(intakeEntryCount(root)).toBe(0);
    expect(ended()).toHaveLength(1);
    // The time the session ended, not the time the worker got to it.
    const observedAt = Date.parse(ended()[0]!.event.time.observed_at);
    expect(observedAt).toBeGreaterThanOrEqual(before);
    expect(observedAt).toBeLessThanOrEqual(after);
  });

  test("a queued signal keeps the workflow run it belongs to", () => {
    const root = candidateRoot();
    const run = {
      run_id: "run_queued" as const,
      workflow_id: "wf_queued" as const,
      workflow_agent_id: "worker-1",
    };
    const payload = parsed({ session_id: "queued-run-session" });
    recordHookSignalV3({ ...baseInput(root, "session-start", payload), ...run });
    const queued = recordHookSignalV3({
      ...baseInput(root, "session-end", payload),
      ...run,
      intake: "queue_only",
    });
    if (queued.state !== "spooled" || !queued.session_hash) throw new Error("not queued");
    drainHookSessionIntakeV3({
      coordRoot: root,
      adapter: "claude-code",
      session_hash: queued.session_hash,
    });
    const ended = readLedgerV3(root).events.find(
      ({ event }) => event.event_type === "session.ended",
    );
    expect(ended?.event.scope).toMatchObject(run);
  });

  test("the session drain waits for an epoch change and never reports a queued signal as recorded", () => {
    const root = candidateRoot();
    const payload = parsed({ session_id: "drain-epoch-session" });
    recordHookSignalV3(baseInput(root, "session-start", payload));
    const queued = recordHookSignalV3({
      ...baseInput(root, "session-end", payload),
      intake: "queue_only",
    });
    if (queued.state !== "spooled" || !queued.session_hash) throw new Error("not queued");
    const drain = (waitMs?: number) =>
      drainHookSessionIntakeV3({
        coordRoot: root,
        adapter: "claude-code",
        session_hash: queued.session_hash!,
        ...(waitMs === undefined ? {} : { wait_ms: waitMs }),
      });

    // A signal carried into a successor that is not activated yet stays queued.
    const group = join(intakeDir(root), queued.session_hash);
    const entry = join(group, readdirSync(group)[0]!);
    const record = readFileSync(entry, "utf8");
    writeFileSync(entry, record.replace('"mode":"candidate"', '"mode":"active"'));
    expect(drain(50)).toBe(false);
    expect(intakeEntryCount(root)).toBe(1);
    writeFileSync(entry, record);

    // While the epoch is being replaced there is no genesis to record into.
    const genesis = join(root, EVENT_V3_GENESIS_MANIFEST);
    renameSync(genesis, `${genesis}.away`);
    const restore = spawn(
      process.execPath,
      [
        "-e",
        "setTimeout(() => require('node:fs').renameSync(process.argv[1], process.argv[2]), 200)",
        `${genesis}.away`,
        genesis,
      ],
      { stdio: "ignore" },
    );
    restore.unref();
    expect(drain()).toBe(true);
    expect(intakeEntryCount(root)).toBe(0);
  });

  test("a queued end replayed after a crash does not end the session twice", () => {
    const root = candidateRoot();
    const payload = parsed({ session_id: "replayed-end-session" });
    recordHookSignalV3(baseInput(root, "session-start", payload));
    const end = () =>
      recordHookSignalV3({ ...baseInput(root, "session-end", payload), intake: "queue_only" });
    const queued = end();
    end();
    if (queued.state !== "spooled" || !queued.session_hash) throw new Error("not queued");
    expect(
      drainHookSessionIntakeV3({
        coordRoot: root,
        adapter: "claude-code",
        session_hash: queued.session_hash,
      }),
    ).toBe(true);
    expect(
      readLedgerV3(root).events.filter(({ event }) => event.event_type === "session.ended"),
    ).toHaveLength(1);
  });

  test("a lease-contended signal spools durably and the next signal drains it in order", () => {
    const root = candidateRoot();
    const nativeSession = "spool-session";
    recordHookSignalV3(baseInput(root, "session-start", parsed({ session_id: nativeSession })));
    const statePath = statePathFor(root);
    const lease = holdStateLease(root, statePath);
    try {
      const contended = recordHookSignalV3(
        baseInput(
          root,
          "user-prompt-submit",
          parsed({ session_id: nativeSession, turn_id: "turn-a", prompt: "queued" }),
        ),
      );
      expect(contended).toEqual({ state: "spooled" });
      expect(intakeEntryCount(root)).toBe(1);
    } finally {
      lease.release();
    }
    const next = recordHookSignalV3(
      baseInput(
        root,
        "pre-tool-use",
        parsed({ session_id: nativeSession, tool_use_id: "call-1", tool_name: "Bash" }),
      ),
    );
    expect(next.state).toBe("recorded");
    expect(intakeEntryCount(root)).toBe(0);
    const ledger = readLedgerV3(root);
    const types = ledger.events.map(({ event }) => event.event_type);
    expect(types).toContain("turn.started");
    const requested = ledger.events.find(({ event }) => event.event_type === "tool.requested");
    const turn = ledger.events.find(({ event }) => event.event_type === "turn.started");
    expect((requested?.event.scope as { turn_id?: string }).turn_id).toBe(
      (turn?.event.scope as { turn_id?: string }).turn_id,
    );
  });

  test("a busy child keeps the parent start and stop queued in order", () => {
    const root = candidateRoot();
    const session_id = "parent";
    const agent_id = "busy-child";
    recordHookSignalV3({
      ...baseInput(
        root,
        "pre-tool-use",
        parsed({ session_id, agent_id, tool_name: "Read", tool_use_id: "first" }),
      ),
      instance_id: "inst_busy-child",
    });
    const path = statePathFor(root);
    recordHookSignalV3(baseInput(root, "session-start", parsed({ session_id })));
    const lease = holdStateLease(root, path);
    try {
      for (const signal of ["sub-agent-start", "sub-agent-stop"] as const) {
        expect(
          recordHookSignalV3(baseInput(root, signal, parsed({ session_id, agent_id }))),
        ).toEqual({ state: "spooled" });
      }
      expect(intakeEntryCount(root)).toBe(2);
    } finally {
      lease.release();
    }
    drainHookIntakeSpoolV3(root);
    expect(intakeEntryCount(root)).toBe(0);
    const child = readHookProducerStateV3(root, "claude-code", agent_id)!;
    const events = readLedgerV3(root).events.map(({ event }) => event);
    const completed = events.filter((event) => event.event_type === "agent.completed");
    expect(completed.map((event) => event.payload.child_generation_id)).toEqual([
      child.generation_id,
    ]);
    expect(events.filter((event) => event.event_type === "turn.started")).toHaveLength(1);
    expect(reduceSafetyProjectionV3(readLedgerV3(root)).authority_safe).toBeTrue();
  }, 30_000);

  test("a queued subagent start opens the exact delegated generation and turn once", () => {
    const root = candidateRoot("codex");
    const session_id = "parent";
    const agent_id = "queued-child";
    recordHookSignalV3(baseInput(root, "session-start", parsed({ session_id }), "codex"));
    const lease = holdStateLease(root, statePathFor(root, "codex"));
    try {
      expect(
        recordHookSignalV3(
          baseInput(root, "sub-agent-start", parsed({ session_id, agent_id }), "codex"),
        ),
      ).toEqual({ state: "spooled" });
    } finally {
      lease.release();
    }
    expect(drainHookIntakeSpoolV3(root).groups_drained).toBe(1);
    expect(drainHookIntakeSpoolV3(root).groups_with_records).toBe(0);
    const parent = readHookProducerStateV3(root, "codex", session_id)!;
    const child = readHookProducerStateV3(root, "codex", agent_id);
    expect(child?.generation_id).toBe(parent.delegations[0]!.child_generation_id);
    expect(child?.current_turn_id).toBeDefined();
    const events = readLedgerV3(root).events.map(({ event }) => event);
    const starts = events.filter((event) => event.event_type === "session.started");
    expect(starts).toHaveLength(2);
    expect(starts[1]?.links).toMatchObject({
      parent_generation_id: parent.generation_id,
      delegation_id: parent.delegations[0]!.delegation_id,
      caused_by: [parent.delegations[0]!.open_event_id],
    });
    expect(events.filter((event) => event.event_type === "turn.started")).toHaveLength(1);
  }, 30_000);

  test("memory-only delivery never writes raw hook payloads to the intake spool", () => {
    const root = candidateRoot("openclaw");
    const nativeSession = "memory-only-session";
    const start = recordHookSignalV3({
      ...baseInput(root, "session-start", parsed({ session_id: nativeSession }), "openclaw"),
      intake: "memory_only",
    });
    expect(start.state).toBe("recorded");
    expect(intakeEntryCount(root, "openclaw")).toBe(0);

    const statePath = statePathFor(root, "openclaw");
    const lease = holdStateLease(root, statePath);
    try {
      const contended = recordHookSignalV3({
        ...baseInput(
          root,
          "user-prompt-submit",
          parsed({
            session_id: nativeSession,
            turn_id: "memory-only-turn",
            prompt: "RAW_MEMORY_ONLY_SECRET",
          }),
          "openclaw",
        ),
        intake: "memory_only",
      });
      expect(contended).toEqual({ state: "busy" });
      expect(intakeEntryCount(root, "openclaw")).toBe(0);
    } finally {
      lease.release();
    }
  });

  test("OpenClaw onboards a message session when the gateway omits session_start", () => {
    const root = candidateRoot("openclaw");
    const nativeSession = "agent:main:slack:channel:fixture";
    const result = recordHookSignalV3({
      ...baseInput(
        root,
        "user-prompt-submit",
        parsed({
          session_id: nativeSession,
          turn_id: "native-run-id",
          prompt: "private prompt",
        }),
        "openclaw",
      ),
      intake: "memory_only",
    });

    expect(result.state).toBe("recorded");
    const rows = readLedgerV3(root).events.map((entry) => entry.event);
    const started = rows.find((event) => event.event_type === "session.started");
    expect(started?.provenance.attestation).toBe("derived");
    if (started?.event_type !== "session.started") throw new Error("derived start missing");
    expect(started.payload.resume).toEqual({
      state: "unknown",
      reason: "mid_flight_onboarding",
    });
    expect(rows.map((event) => event.event_type)).toEqual([
      "ledger.genesis",
      "session.started",
      "turn.started",
    ]);
    expect(JSON.stringify(rows)).not.toContain("private prompt");
    expect(intakeEntryCount(root, "openclaw")).toBe(0);
  });

  test("reconcile-style drain records a marooned final signal with no later hook", () => {
    const root = candidateRoot();
    const nativeSession = "marooned-session";
    recordHookSignalV3(baseInput(root, "session-start", parsed({ session_id: nativeSession })));
    const statePath = statePathFor(root);
    const lease = holdStateLease(root, statePath);
    try {
      const contended = recordHookSignalV3(
        baseInput(
          root,
          "user-prompt-submit",
          parsed({ session_id: nativeSession, turn_id: "turn-final", prompt: "last signal" }),
        ),
      );
      expect(contended).toEqual({ state: "spooled" });
    } finally {
      lease.release();
    }
    const drained = drainHookIntakeSpoolV3(root);
    expect(drained.groups_with_records).toBe(1);
    expect(drained.groups_drained).toBe(1);
    expect(intakeEntryCount(root)).toBe(0);
    const ledger = readLedgerV3(root);
    expect(ledger.events.map(({ event }) => event.event_type)).toContain("turn.started");
  });

  test("an unidentified Cursor post is preserved in diagnostics with content redacted", () => {
    const root = candidateRoot("cursor");
    const nativeSession = "unpairable-session";
    recordHookSignalV3(
      baseInput(root, "session-start", parsed({ session_id: nativeSession }), "cursor"),
    );
    const result = recordHookSignalV3(
      baseInput(
        root,
        "post-tool-use",
        parsed({
          session_id: nativeSession,
          tool_response: { output: "RAW_TOOL_OUTPUT_SECRET" },
        }),
        "cursor",
      ),
    );
    expect(result).toEqual({ state: "unpairable_tool", reason: "missing_tool_use_id" });
    const files = diagnosticsFiles(root).filter((name) => name.startsWith("unpairable_tool-"));
    expect(files.length).toBe(1);
    const contents = readFileSync(join(root, LEDGER_ROOT, "diagnostics", files[0]!), "utf8");
    expect(contents).not.toContain("RAW_TOOL_OUTPUT_SECRET");
    expect(contents).toContain("missing_tool_use_id");
    expect(contents).toContain("sha256");
  });

  test("an unmatched post on a recovery-enabled adapter mints a derived request and pairs the native completion", () => {
    const root = candidateRoot();
    const nativeSession = "recovered-post-session";
    recordHookSignalV3(baseInput(root, "session-start", parsed({ session_id: nativeSession })));
    const result = recordHookSignalV3(
      baseInput(
        root,
        "post-tool-use",
        parsed({
          session_id: nativeSession,
          tool_use_id: "request-lost",
          tool_name: "Bash",
          tool_input: { command: "echo hi" },
          tool_response: { output: "RAW_TOOL_OUTPUT_SECRET" },
        }),
      ),
    );
    expect(result.state).toBe("recorded");
    if (result.state !== "recorded") throw new Error("expected recorded");
    expect(result.event.event_type).toBe("tool.completed");
    expect(result.event.provenance.attestation).toBe("native");

    const rows = readLedgerV3(root).events.map((entry) => entry.event);
    const derivedRequest = rows.find((event) => event.event_type === "tool.requested");
    if (derivedRequest?.event_type !== "tool.requested") {
      throw new Error("derived request missing");
    }
    expect(derivedRequest.provenance.attestation).toBe("derived");
    expect(derivedRequest.provenance.confidence).toBe("high");
    expect(derivedRequest.payload.recovery).toEqual({ reason: "request_not_observed" });
    expect((derivedRequest.links as { span_id: string }).span_id).toBe(
      (result.event.links as { span_id: string }).span_id,
    );
    // The pair closed the span: it lives in closed-span memory, not open spans.
    const state = readHookProducerStateV3(root, "claude-code", nativeSession);
    expect(state?.spans.length).toBe(0);
    expect(state?.closed_spans.length).toBe(1);
  });

  test("late signals for a closed span are suppressed, never re-opened", () => {
    const root = candidateRoot();
    const nativeSession = "late-signal-session";
    const base = { session_id: nativeSession, tool_use_id: "call-1", tool_name: "Read" };
    recordHookSignalV3(baseInput(root, "session-start", parsed({ session_id: nativeSession })));
    recordHookSignalV3(baseInput(root, "pre-tool-use", parsed(base)));
    recordHookSignalV3(baseInput(root, "post-tool-use", parsed(base)));

    const latePost = recordHookSignalV3(baseInput(root, "post-tool-use", parsed(base)));
    expect(latePost).toEqual({ state: "suppressed", reason: "closed_span" });
    const latePre = recordHookSignalV3(baseInput(root, "pre-tool-use", parsed(base)));
    expect(latePre).toEqual({ state: "suppressed", reason: "closed_span" });
    expect(readHookProducerStateV3(root, "claude-code", nativeSession)?.spans.length).toBe(0);
    expect(
      diagnosticsFiles(root).filter((name) => name.startsWith("late_pre_suppressed-")).length,
    ).toBe(1);
    expect(
      diagnosticsFiles(root).filter((name) => name.startsWith("late_post_suppressed-")).length,
    ).toBe(1);
  });

  test("closes permission waits on a matching tool signal and on turn interruption", () => {
    const resolvedRoot = candidateRoot();
    const resolvedSession = "resolved-wait-session";
    recordHookSignalV3(
      baseInput(resolvedRoot, "session-start", parsed({ session_id: resolvedSession })),
    );
    recordHookSignalV3(
      baseInput(
        resolvedRoot,
        "user-prompt-submit",
        parsed({ session_id: resolvedSession, turn_id: "turn-1", prompt: "go" }),
      ),
    );
    recordHookSignalV3(
      baseInput(
        resolvedRoot,
        "permission-request",
        parsed({ session_id: resolvedSession, tool_use_id: "permission-1" }),
      ),
    );
    recordHookSignalV3(
      baseInput(
        resolvedRoot,
        "pre-tool-use",
        parsed({
          session_id: resolvedSession,
          tool_use_id: "permission-1",
          tool_name: "Bash",
        }),
      ),
    );
    const resolved = readLedgerV3(resolvedRoot)
      .events.map(({ event }) => event)
      .filter(
        (event) =>
          event.event_type === "wait.started" ||
          event.event_type === "wait.ended" ||
          event.event_type === "tool.requested",
      );
    expect(resolved.map(({ event_type }) => event_type)).toEqual([
      "wait.started",
      "wait.ended",
      "tool.requested",
    ]);
    const started = resolved[0];
    const ended = resolved[1];
    expect(ended?.payload).toMatchObject({
      wait_id: (started?.payload as { wait_id: string }).wait_id,
      outcome: "succeeded",
      resolution_reference: "pre-tool-use",
    });
    expect(readHookProducerStateV3(resolvedRoot, "claude-code", resolvedSession)?.waits).toEqual(
      [],
    );

    const interruptedRoot = candidateRoot();
    const interruptedSession = "interrupted-wait-session";
    recordHookSignalV3(
      baseInput(interruptedRoot, "session-start", parsed({ session_id: interruptedSession })),
    );
    recordHookSignalV3(
      baseInput(
        interruptedRoot,
        "user-prompt-submit",
        parsed({ session_id: interruptedSession, turn_id: "turn-1", prompt: "go" }),
      ),
    );
    recordHookSignalV3(
      baseInput(
        interruptedRoot,
        "permission-request",
        parsed({ session_id: interruptedSession, tool_use_id: "permission-2" }),
      ),
    );
    recordHookSignalV3(
      baseInput(
        interruptedRoot,
        "stop-failure",
        parsed({ session_id: interruptedSession, turn_id: "turn-1" }),
      ),
    );
    const interrupted = readLedgerV3(interruptedRoot)
      .events.map(({ event }) => event)
      .filter(
        (event) => event.event_type === "wait.ended" || event.event_type === "turn.completed",
      );
    expect(interrupted.map(({ event_type }) => event_type)).toEqual([
      "wait.ended",
      "turn.completed",
    ]);
    expect(interrupted[0]?.payload).toMatchObject({
      outcome: "interrupted",
      resolution_reference: "turn_terminal",
    });
  });

  test("a stop boundary terminalizes the ending turn's stamped spans before turn.completed", () => {
    const root = candidateRoot();
    const nativeSession = "boundary-session";
    recordHookSignalV3({
      ...baseInput(root, "session-start", parsed({ session_id: nativeSession })),
      observed_at: "2026-08-19T21:47:15.000Z",
      monotonic_ns: "987000000000",
    });
    recordHookSignalV3({
      ...baseInput(root, "user-prompt-submit", parsed({ session_id: nativeSession, prompt: "go" })),
      observed_at: "2026-08-19T21:47:16.000Z",
      monotonic_ns: "988000000000",
    });
    recordHookSignalV3({
      ...baseInput(
        root,
        "pre-tool-use",
        parsed({ session_id: nativeSession, tool_use_id: "lost-call", tool_name: "Bash" }),
      ),
      observed_at: "2026-08-19T21:47:16.307Z",
      monotonic_ns: "988307000000",
    });
    recordHookSignalV3({
      ...baseInput(root, "stop", parsed({ session_id: nativeSession })),
      observed_at: "2026-08-19T21:48:27.017Z",
      monotonic_ns: "1059017000000",
    });

    const rows = readLedgerV3(root).events.map((entry) => entry.event);
    const derived = rows.find(
      (event) =>
        event.event_type === "tool.completed" && event.provenance.attestation === "derived",
    );
    if (derived?.event_type !== "tool.completed") {
      throw new Error("derived terminal missing");
    }
    expect(derived.payload.outcome).toBe("unknown");
    expect(derived.payload.recovery?.reason).toBe("completion_not_observed_before_turn_end");
    expect(derived.payload.recovery?.requested_event_id).toBeDefined();
    expect(derived.payload.duration_ms).toEqual({
      state: "unknown",
      reason: "completion_not_observed_before_turn_end",
    });
    expect(derived.payload.recovery?.elapsed_upper_bound_ms).toEqual({
      state: "observed",
      value: 70_710,
      attestation: "derived",
      confidence: "exact",
    });
    expect(derived.payload.span.duration_ms).toEqual(derived.payload.duration_ms);
    const turnCompleted = rows.find((event) => event.event_type === "turn.completed");
    expect(rows.indexOf(derived)).toBeLessThan(rows.indexOf(turnCompleted as never));
    expect(readHookProducerStateV3(root, "claude-code", nativeSession)?.spans.length).toBe(0);
  });

  test("a boundary burst labels long orphan intervals as upper bounds", () => {
    const root = candidateRoot();
    const nativeSession = "boundary-burst-session";
    recordHookSignalV3({
      ...baseInput(root, "session-start", parsed({ session_id: nativeSession })),
      observed_at: "2026-08-19T21:29:59.000Z",
      monotonic_ns: "999000000000",
    });
    recordHookSignalV3({
      ...baseInput(root, "user-prompt-submit", parsed({ session_id: nativeSession, prompt: "go" })),
      observed_at: "2026-08-19T21:30:00.000Z",
      monotonic_ns: "1000000000000",
    });
    for (const [index, observed_at, monotonic_ns] of [
      [1, "2026-08-19T21:30:02.000Z", "1002000000000"],
      [2, "2026-08-19T21:35:02.000Z", "1302000000000"],
      [3, "2026-08-19T21:39:02.000Z", "1542000000000"],
    ] as const) {
      recordHookSignalV3({
        ...baseInput(
          root,
          "pre-tool-use",
          parsed({
            session_id: nativeSession,
            tool_use_id: `lost-call-${index}`,
            tool_name: "Bash",
          }),
        ),
        observed_at,
        monotonic_ns,
      });
    }
    recordHookSignalV3({
      ...baseInput(root, "stop", parsed({ session_id: nativeSession })),
      observed_at: "2026-08-19T21:40:02.000Z",
      monotonic_ns: "1602000000000",
    });

    const recovered = readLedgerV3(root)
      .events.map(({ event }) => event)
      .filter(
        (event) =>
          event.event_type === "tool.completed" &&
          event.payload.recovery?.reason === "completion_not_observed_before_turn_end",
      );
    expect(recovered).toHaveLength(3);
    expect(
      recovered.map((event) =>
        event.event_type === "tool.completed"
          ? event.payload.recovery?.elapsed_upper_bound_ms
          : undefined,
      ),
    ).toEqual([
      { state: "observed", value: 600_000, attestation: "derived", confidence: "exact" },
      { state: "observed", value: 300_000, attestation: "derived", confidence: "exact" },
      { state: "observed", value: 60_000, attestation: "derived", confidence: "exact" },
    ]);
    for (const event of recovered) {
      if (event.event_type !== "tool.completed") throw new Error("recovered terminal missing");
      expect(event.payload.duration_ms).toEqual({
        state: "unknown",
        reason: "completion_not_observed_before_turn_end",
      });
      expect(event.payload.outcome).toBe("unknown");
    }
  });

  test("a lost stop is recovered at the next turn start", () => {
    const root = candidateRoot("codex");
    const nativeSession = "lost-stop-session";
    recordHookSignalV3(
      baseInput(root, "session-start", parsed({ session_id: nativeSession }), "codex"),
    );
    recordHookSignalV3(
      baseInput(
        root,
        "user-prompt-submit",
        parsed({ session_id: nativeSession, turn_id: "turn-1" }),
        "codex",
      ),
    );
    recordHookSignalV3(
      baseInput(
        root,
        "pre-tool-use",
        parsed({
          session_id: nativeSession,
          turn_id: "turn-1",
          tool_use_id: "abandoned",
          tool_name: "shell",
        }),
        "codex",
      ),
    );
    // Stop hook lost; the next prompt starts turn-2.
    recordHookSignalV3(
      baseInput(
        root,
        "user-prompt-submit",
        parsed({ session_id: nativeSession, turn_id: "turn-2" }),
        "codex",
      ),
    );
    const rows = readLedgerV3(root).events.map((entry) => entry.event);
    const derived = rows.find(
      (event) =>
        event.event_type === "tool.completed" && event.provenance.attestation === "derived",
    );
    if (derived?.event_type !== "tool.completed") {
      throw new Error("derived terminal missing");
    }
    expect(derived.payload.recovery?.reason).toBe("completion_not_observed_before_next_turn");
    expect(derived.provenance.confidence).toBe("low");
    expect(readHookProducerStateV3(root, "codex", nativeSession)?.spans.length).toBe(0);
  });

  test("a mid-flight session onboards with a derived session.started; a terminal one never resurrects", () => {
    const root = candidateRoot();
    const nativeSession = "mid-flight-session";
    const result = recordHookSignalV3(
      baseInput(
        root,
        "pre-tool-use",
        parsed({ session_id: nativeSession, tool_use_id: "first-signal", tool_name: "Bash" }),
      ),
    );
    expect(result.state).toBe("recorded");
    const rows = readLedgerV3(root).events.map((entry) => entry.event);
    const started = rows.find((event) => event.event_type === "session.started");
    if (started?.event_type !== "session.started") {
      throw new Error("derived session.started missing");
    }
    expect(started.provenance.attestation).toBe("derived");
    expect(started.payload.resume).toEqual({
      state: "unknown",
      reason: "mid_flight_onboarding",
    });
    // A tool signal proves a turn is executing, so onboarding opens one: the
    // generation is joinable for command telemetry without a new prompt.
    const turnStarted = rows.find((event) => event.event_type === "turn.started");
    expect(turnStarted?.provenance.attestation).toBe("derived");
    expect(turnStarted?.provenance.source_event).toBe("claude-code.recovery");
    expect(rows.map((event) => event.event_type)).toEqual([
      "ledger.genesis",
      "session.started",
      "turn.started",
      "tool.requested",
    ]);

    // Authoritative termination still refuses later signals.
    const state = readHookProducerStateV3(root, "claude-code", nativeSession);
    if (!state) throw new Error("missing state");
    expect(state.current_turn_id).toBeDefined();
    recordHookSignalV3(baseInput(root, "stop", parsed({ session_id: nativeSession })));
    expect(
      recordApprovedSessionEndV3({
        coordRoot: root,
        mode: "candidate",
        instance_id: state.instance_id,
        generation_id: state.generation_id,
        build_id: "build_fixture",
        platform: "linux",
        reason: "approved_explicit_end",
        outcome: "succeeded",
        coordination_finalized: true,
      }).state,
    ).toBe("recorded");
    const afterEnd = recordHookSignalV3(
      baseInput(
        root,
        "pre-tool-use",
        parsed({ session_id: nativeSession, tool_use_id: "zombie", tool_name: "Bash" }),
      ),
    );
    expect(afterEnd.state).toBe("missing_session_start");
  });

  test("an onboarding diagnostic tells a replaced ledger from a start never recorded", () => {
    const reasonFor = (prepare: (root: string) => void): unknown => {
      const root = candidateRoot();
      prepare(root);
      recordHookSignalV3(
        baseInput(root, "user-prompt-submit", parsed({ session_id: "s", prompt: "p" })),
      );
      const directory = join(root, LEDGER_ROOT, "diagnostics");
      const names = readdirSync(directory).filter((n) => n.startsWith("mid_flight_onboarding-"));
      expect(names).toHaveLength(1);
      return JSON.parse(readFileSync(join(directory, names[0]!), "utf8")).reason;
    };
    const archiveState = (root: string, corrupt = false) => {
      recordHookSignalV3(baseInput(root, "session-start", parsed({ session_id: "s" })));
      const live = statePathFor(root);
      const archived = join(
        root,
        ".harnery/ledgers/v3-archives/epoch-20270101000000000/private-producers/claude-code",
        basename(live),
      );
      mkdirSync(dirname(archived), { recursive: true });
      renameSync(live, archived);
      if (corrupt) writeFileSync(archived, "{");
    };
    expect(reasonFor(() => {})).toBe("start_not_recorded");
    expect(reasonFor((root) => archiveState(root))).toBe("ledger_replaced");
    // An unreadable archive still onboards the session, without a reason.
    expect(reasonFor((root) => archiveState(root, true))).toBeUndefined();
    // Three ledgers, each with durable writes, are slow on a busy machine.
  }, 30_000);

  test("onboarding opens a turn for in-turn signals and abstains for the rest", () => {
    // A turn terminal is the sharpest case: before onboarding opened a turn,
    // a session first seen at its Stop had nothing to close, so the signal was
    // ignored and the turn never reached the ledger at all.
    const stopRoot = candidateRoot();
    const stopResult = recordHookSignalV3(
      baseInput(
        stopRoot,
        "stop",
        parsed({ session_id: "onboard-at-stop", turn_id: "native-turn" }),
      ),
    );
    expect(stopResult.state).toBe("recorded");
    const stopTypes = readLedgerV3(stopRoot).events.map(({ event }) => event.event_type);
    expect(stopTypes).toContain("turn.started");
    expect(stopTypes).toContain("turn.completed");
    expect(readLedgerV3(stopRoot)).toMatchObject({ complete: true, diagnostics: [] });

    // A permission wait is only recorded inside a turn, so onboarding has to
    // open one before the wait can be observed.
    const waitRoot = candidateRoot();
    expect(
      recordHookSignalV3(
        baseInput(
          waitRoot,
          "permission-request",
          parsed({ session_id: "onboard-at-permission", tool_name: "Bash" }),
        ),
      ).state,
    ).toBe("recorded");
    const waitTypes = readLedgerV3(waitRoot).events.map(({ event }) => event.event_type);
    expect(waitTypes).toContain("turn.started");
    expect(waitTypes).toContain("wait.started");

    // Compaction can run between turns, so it must not manufacture one.
    const compactRoot = candidateRoot();
    expect(
      recordHookSignalV3(
        baseInput(compactRoot, "post-compact", parsed({ session_id: "onboard-at-compact" })),
      ).state,
    ).toBe("recorded");
    const compactTypes = readLedgerV3(compactRoot).events.map(({ event }) => event.event_type);
    expect(compactTypes).not.toContain("turn.started");
    expect(readLedgerV3(compactRoot)).toMatchObject({ complete: true, diagnostics: [] });
  });

  test("a poison intake record is quarantined and the drain continues", () => {
    const root = candidateRoot();
    const nativeSession = "poison-session";
    recordHookSignalV3(baseInput(root, "session-start", parsed({ session_id: nativeSession })));
    const adapterDir = intakeDir(root);
    const group = readdirSync(adapterDir)[0]!;
    writeFileSync(join(adapterDir, group, "0000000000000-poison.json"), "not json", {
      mode: 0o600,
    });
    const next = recordHookSignalV3(
      baseInput(
        root,
        "user-prompt-submit",
        parsed({ session_id: nativeSession, turn_id: "turn-b", prompt: "after poison" }),
      ),
    );
    expect(next.state).toBe("recorded");
    expect(intakeEntryCount(root)).toBe(0);
    const files = diagnosticsFiles(root).filter((name) => name.startsWith("intake_unreadable-"));
    expect(files.length).toBe(1);
  });
});

describe("pending explicit-end expiry", () => {
  test("a wedged explicit end (turn never closes) is cancelled after the grace period, never terminalized", () => {
    const root = candidateRoot("codex");
    const nativeSession = "codex-wedged-end";
    recordHookSignalV3(
      baseInput(root, "session-start", parsed({ session_id: nativeSession }), "codex"),
    );
    recordHookSignalV3(
      baseInput(
        root,
        "user-prompt-submit",
        parsed({ session_id: nativeSession, turn_id: "turn-w" }),
        "codex",
      ),
    );
    recordHookSignalV3(
      baseInput(
        root,
        "pre-tool-use",
        parsed({
          session_id: nativeSession,
          turn_id: "turn-w",
          tool_use_id: "orphan-call",
          tool_name: "Bash",
        }),
        "codex",
      ),
    );
    // The stop hook is lost: the turn never closes, so salvage stays
    // ineligible (open turn) and the wedge this expiry mechanism targets forms.
    const state = readHookProducerStateV3(root, "codex", nativeSession);
    if (!state) throw new Error("missing producer state");
    const queued = requestSessionEndExplicitV3({
      coordRoot: root,
      instance_id: state.instance_id,
      generation_id: state.generation_id,
      outcome: "succeeded",
      coordination_finalized: true,
    });
    expect(queued.state).toBe("queued");

    // A second explicit end reports the exact blocker instead of a bare refusal.
    const repeated = requestSessionEndExplicitV3({
      coordRoot: root,
      instance_id: state.instance_id,
      generation_id: state.generation_id,
      outcome: "succeeded",
      coordination_finalized: true,
    });
    expect(repeated.state).toBe("already_requested");
    if (repeated.state === "already_requested") {
      expect(repeated.blocker.open_span_ids.length).toBe(1);
      expect(repeated.blocker.current_turn_open).toBeTrue();
    }

    // Inside the grace period the request stays pending.
    expect(reconcileSessionFinalizationV3(root, { archive_observations: [] })).toMatchObject({
      pending: 1,
      cancelled: 0,
    });
    // Past the grace period it is cancelled (a safe, reversible transition) —
    // never terminalized from age alone.
    const future = new Date(Date.now() + 25 * 60 * 60 * 1000);
    const expired = reconcileSessionFinalizationV3(root, {
      archive_observations: [],
      now: future,
    });
    expect(expired.cancelled).toBe(1);
    expect(
      expired.diagnostics.some((d) => d.startsWith("expired_pending_explicit_end:")),
    ).toBeTrue();
    expect(readHookProducerStateV3(root, "codex", nativeSession)?.terminal).toBeFalse();
    expect(listSessionFinalizationRequestsV3(root)[0]).toMatchObject({ status: "cancelled" });
  });

  test("a closed-turn explicit end with approved orphan spans salvages instead of expiring", () => {
    const root = candidateRoot("codex");
    const nativeSession = "codex-salvage-end";
    recordHookSignalV3(
      baseInput(root, "session-start", parsed({ session_id: nativeSession }), "codex"),
    );
    // No turn context: the orphan span stays unstamped, survives the stop
    // boundary sweep (fail closed), and only explicit-end salvage can reach it.
    recordHookSignalV3(
      baseInput(
        root,
        "pre-tool-use",
        parsed({ session_id: nativeSession, tool_use_id: "orphan-call", tool_name: "Bash" }),
        "codex",
      ),
    );
    recordHookSignalV3(baseInput(root, "stop", parsed({ session_id: nativeSession }), "codex"));
    expect(readHookProducerStateV3(root, "codex", nativeSession)?.spans.length).toBe(1);

    const state = readHookProducerStateV3(root, "codex", nativeSession);
    if (!state) throw new Error("missing producer state");
    const queued = requestSessionEndExplicitV3({
      coordRoot: root,
      instance_id: state.instance_id,
      generation_id: state.generation_id,
      outcome: "succeeded",
      coordination_finalized: true,
    });
    expect(queued.state).toBe("queued");

    const reconciled = reconcileSessionFinalizationV3(root, { archive_observations: [] });
    expect(reconciled.finalized).toBe(1);
    expect(reconciled.diagnostics.some((d) => d.startsWith("salvaged_explicit_end:"))).toBeTrue();
    const rows = readLedgerV3(root).events.map(({ event }) => event);
    const salvage = rows.find(
      (event) =>
        event.event_type === "tool.completed" &&
        event.payload.recovery?.reason === "explicit_end_salvage",
    );
    if (salvage?.event_type !== "tool.completed") {
      throw new Error("salvage terminal missing");
    }
    expect(salvage.payload.outcome).toBe("unknown");
    expect(salvage.payload.duration_ms).toEqual({
      state: "unknown",
      reason: "explicit_end_salvage",
    });
    expect(salvage.payload.span.duration_ms).toEqual(salvage.payload.duration_ms);
    expect(salvage.payload.recovery?.elapsed_upper_bound_ms).toEqual({
      state: "unknown",
      reason: "recovery_monotonic_clock_unavailable",
    });
    const ended = rows.find((event) => event.event_type === "session.ended");
    expect(ended).toBeDefined();
    expect(readHookProducerStateV3(root, "codex", nativeSession)?.terminal).toBeTrue();
    expect(listSessionFinalizationRequestsV3(root)[0]).toMatchObject({ status: "completed" });
  });
});
