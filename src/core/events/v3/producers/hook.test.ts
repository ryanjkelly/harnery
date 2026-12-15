import { describe, expect, test } from "bun:test";
import type { ParsedPayload } from "../../../hooks/adapter/parse.ts";
import type { EventV3Base } from "../base-contract.ts";
import type { SpanSummaryV3 } from "../contract.ts";
import { attestationIdV3, generationIdV3, spanIdV3 } from "../ids.ts";
import { emptyHarnessTimingV3, recordHarnessTimingV3 } from "../turn-telemetry.ts";
import { type HookProducerContextV3, normalizeHookEventV3, upgradeHookEventV3 } from "./hook.ts";
import { normalizeHookEventV3Base } from "./hook-base.ts";

describe("event ledger V3 hook producer", () => {
  test("uses V3-owned privacy normalization under the V3 contract", () => {
    const event = normalizeHookEventV3(
      "session-start",
      parsed({ session_id: "native-session-secret", model: "claude-sonnet-4-5" }),
      producerContext(),
    );

    expect(event?.event_type).toBe("session.started");
    expect((event?.contract as { major: number } | undefined)?.major).toBe(3);
    expect(JSON.stringify(event)).not.toContain("native-session-secret");
  });

  test("attests runtime tuning across payload, derived, read, and missing sources", () => {
    const started = (payload: ParsedPayload, extra: Partial<HookProducerContextV3> = {}) => {
      const event = normalizeHookEventV3("session-start", payload, {
        ...producerContext(),
        ...extra,
      });
      return (
        event?.payload as {
          runtime_attestation: { tuning: Record<string, unknown> };
        }
      ).runtime_attestation.tuning;
    };

    // Native payload field (CC tool hooks / Stop).
    expect(started(parsed({ session_id: "s", model: "claude-fable-5", effort: "high" }))).toEqual({
      state: "observed",
      value: { effort: "high" },
      attestation: "native",
      confidence: "exact",
    });

    // Nothing reported yet (CC SessionStart): stays expected, not unsupported.
    expect(started(parsed({ session_id: "s", source: "startup" }))).toEqual({
      state: "expected_but_missing",
      capability: "effort_selection",
      reason: "not_reported",
    });

    // Cursor parameterized model id: derived effort + speed.
    expect(
      started(parsed({ session_id: "s", model: "cursor-grok-4.6-high-fast" }), {
        adapter: "cursor",
      }),
    ).toEqual({
      state: "observed",
      value: { effort: "high", speed: "fast" },
      attestation: "derived",
      confidence: "high",
    });

    // Recorder-read transcript observation (Codex turn_context) outranks everything.
    expect(
      started(parsed({ session_id: "s", effort: "low" }), {
        adapter: "codex",
        runtime_tuning: { effort: "xhigh", attestation: "native" },
      }),
    ).toEqual({
      state: "observed",
      value: { effort: "xhigh" },
      attestation: "native",
      confidence: "exact",
    });

    // A read that proved the model has no dial attests unsupported.
    expect(
      started(parsed({ session_id: "s" }), { runtime_tuning: { attestation: "native" } }),
    ).toEqual({ state: "unsupported", capability: "effort_selection" });

    // CC speed rides the read alongside effort.
    expect(
      started(parsed({ session_id: "s" }), {
        runtime_tuning: { effort: "high", speed: "standard", attestation: "native" },
      }),
    ).toEqual({
      state: "observed",
      value: { effort: "high", speed: "standard" },
      attestation: "native",
      confidence: "exact",
    });
  });

  test("attests effective telemetry separately from the static capability profile", () => {
    const started = normalizeHookEventV3(
      "session-start",
      parsed({ session_id: "native-session", model: "claude-fable-5" }),
      producerContext(),
    );
    if (started?.event_type !== "session.started") throw new Error("session start missing");

    expect(started.payload.runtime_attestation.telemetry).toEqual({
      context_usage: {
        state: "expected_but_missing",
        capability: "context_usage",
        reason: "context_source_not_ready",
      },
      wait_spans: {
        state: "observed",
        value: {
          support: "native",
          source: "claude-code.permission_hooks",
          completeness: "lower_bound",
        },
        attestation: "native",
        confidence: "exact",
      },
      wait_completeness: { state: "unsupported", capability: "wait_turn_completeness" },
      response_latency: {
        state: "observed",
        value: {
          support: "derived",
          source: "canonical.event_clocks",
          completeness: "exact",
        },
        attestation: "derived",
        confidence: "exact",
      },
      inference_timing: { state: "unsupported", capability: "provider_inference_timing" },
    });

    const cursorCloud = normalizeHookEventV3(
      "session-start",
      parsed({ session_id: "cursor-session" }),
      { ...producerContext(), adapter: "cursor", cursor_mode: "cloud" },
    );
    if (cursorCloud?.event_type !== "session.started") {
      throw new Error("Cursor session start missing");
    }
    expect(cursorCloud.payload.runtime_attestation.telemetry).toMatchObject({
      context_usage: { state: "unsupported", capability: "context_usage" },
      wait_spans: { state: "unsupported", capability: "wait_span_delivery" },
    });
  });

  test("requires and emits a self-contained tool terminal", () => {
    const spanId = spanIdV3();
    const span = terminalSpan(spanId);
    const event = normalizeHookEventV3(
      "post-tool-use",
      parsed({
        session_id: "native-session",
        turn_id: "native-turn",
        tool_name: "Read",
        tool_use_id: "native-tool-call",
        tool_response: "private output",
      }),
      { ...producerContext(), span_id: spanId, terminal_span: span },
    );

    expect(event?.event_type).toBe("tool.completed");
    expect(event?.payload).toMatchObject({ span });
    expect(
      normalizeHookEventV3(
        "post-tool-use",
        parsed({ tool_name: "Read", tool_use_id: "native-tool-call" }),
        { ...producerContext(), span_id: spanId },
      ),
    ).toBeNull();
  });

  test("classifies shell misses conservatively and never repeats a diagnostic", () => {
    const failure = (command: string, error: unknown, extra: Partial<ParsedPayload> = {}) => {
      const spanId = spanIdV3();
      const event = normalizeHookEventV3(
        "post-tool-use-failure",
        parsed({
          tool_name: "Bash",
          tool_use_id: "native-tool-call",
          tool_input: { command },
          ...extra,
          raw: { error, ...extra.raw },
        }),
        { ...producerContext(), span_id: spanId, terminal_span: terminalSpan(spanId) },
      );
      if (event?.event_type !== "tool.completed") throw new Error("Missing tool completion");
      expect(event.payload.outcome).toBe("failed");
      expect(JSON.stringify(event)).not.toContain("private-token");
      return event.payload.error;
    };
    const miss = { class: "search_no_match", code: "exit_1" };
    const unknown = { class: "diagnostic_unrecognized" };
    const exitOne = { class: "exit_status_only", code: "exit_1" };
    const details = { ...unknown, code: "exit_1" };
    for (const command of [
      "rg private-token",
      "# intent: find\ngrep -q private-token",
      "git grep x",
    ]) {
      expect(failure(command, "Exit code 1")).toEqual(miss);
    }
    for (const command of [
      "toolkit search private-token",
      "rg x | false",
      "rg x && false",
      "rg x; false",
      "rg x\nfalse",
      "rg x 2>/dev/null",
      "rg $(false)",
      "rg `false`",
    ]) {
      expect(failure(command, "Exit code 1")).toEqual(exitOne);
    }
    expect(failure("rg x", "Exit code 1\nprivate-token")).toEqual(details);
    expect(failure("rg x", "Exit code 2")).toEqual({ ...exitOne, code: "exit_2" });
    expect(failure("run", "Exit code 144")).toEqual({ ...exitOne, code: "exit_144" });
    for (const value of ["0", "256", "1private-token", "private-token", "-1", "01"]) {
      expect(failure("run", `Exit code ${value}`)).toEqual(unknown);
    }
    const trace =
      "Exit code 1\n" +
      "private-token".repeat(800) +
      '\nTraceback (most recent call last):\n  File "private-token", line 3, in <module>\nKeyError: private-token';
    expect(failure("cd project\npython3 script.py", trace)).toEqual({
      class: "python_key_error",
      code: "exit_1",
    });
    expect(failure("producer | python3 script.py", trace)).toEqual({
      class: "python_key_error",
      code: "exit_1",
    });
    expect(failure("producer | python3 script.py", trace, { raw: { exit_code: 2 } })).toEqual(
      unknown,
    );
    expect(failure("cat log", trace)).toEqual(details);
    expect(failure("python script.py", `${trace}\ndifferent failure`)).toEqual(details);
    expect(failure("python script.py", "Exit code 1\nKeyError: private-token")).toEqual(details);
    expect(failure("rg x", undefined, { raw: { exit_code: 1 } })).toEqual(miss);
    expect(
      failure("rg x", "Exit code 1", {
        raw: {
          hook_event_name: "PostToolUseFailure",
          session_id: "private-token",
          tool_input: { message: "permission denied" },
          status: "failed",
          is_interrupt: false,
          duration_ms: 24,
        },
      }),
    ).toEqual(miss);
    expect(failure("rg x", undefined, { raw: { exitCode: 1, stderr: "private-token" } })).toEqual(
      details,
    );
    expect(failure("rg x", "Exit code 1", { raw: { exit_code: 2 } })).toEqual(unknown);
    expect(failure("rg x", "Exit code 1", { tool_response: { stderr: "private-token" } })).toEqual(
      details,
    );
    expect(failure("rg x", "Exit code 1", { tool_name: "Read" })).toEqual(unknown);
    expect(failure("rg x", { code: "private-token" })).toEqual(unknown);
    expect(failure("rg x", { code: "EACCES", message: "private-token" })).toEqual({
      class: "permission_denied",
    });
    expect(
      failure("rg x", undefined, {
        tool_response: { error: { code: "ENOENT", path: "private-token" } },
      }),
    ).toEqual({
      class: "file_not_found",
    });
    expect(
      failure("private-token", "Exit code 127\nbash: private-token: command not found"),
    ).toEqual({
      class: "command_not_found",
      code: "exit_127",
    });
    expect(failure("run", undefined)).toEqual({ class: "diagnostic_absent" });
    expect(failure("rg x", "Exit code 1", { raw: { failure_type: "timeout" } })).toEqual({
      class: "request_timeout",
      code: "exit_1",
    });
    expect(
      failure("rg x", "Exit code 1", {
        tool_response: { exitCode: 2, stderr: "private-token" },
      }),
    ).toEqual(unknown);
    expect(
      failure("rg x", undefined, {
        tool_response: { exit_code: 1, stderr: "permission denied" },
      }),
    ).toEqual({ class: "permission_denied", code: "exit_1" });
    expect(
      failure("echo private-token", "Exit code 1", {
        raw: { stdout: "ENOENT: no such file or directory" },
        tool_response: { output: "permission denied" },
      }),
    ).toEqual(details);
    expect(failure("rg x", "Exit code 1", { tool_response: "permission denied" })).toEqual(details);
    expect(failure("rg x", "Exit code 1", { raw: { error_code: "private-token" } })).toEqual(
      details,
    );
    expect(failure("rg x", undefined, { tool_response: { exit_code: 1 } })).toEqual(exitOne);
  });

  test("classifies explicit failure channels across adapters without lifting arguments or normal output", () => {
    const failure = (
      extra: Partial<ParsedPayload>,
      adapter: HookProducerContextV3["adapter"] = "claude-code",
    ) => {
      const spanId = spanIdV3();
      const event = normalizeHookEventV3(
        "post-tool-use-failure",
        parsed({
          tool_name: "Read",
          tool_use_id: "native-tool-call",
          tool_input: { message: "permission denied", path: "private-token" },
          ...extra,
        }),
        { ...producerContext(), adapter, span_id: spanId, terminal_span: terminalSpan(spanId) },
      );
      if (event?.event_type !== "tool.completed") throw new Error("Missing tool completion");
      expect(JSON.stringify(event)).not.toContain("private-token");
      return event.payload.error;
    };
    expect(failure({ raw: { error: "file does not exist" } })).toEqual({ class: "file_not_found" });
    expect(failure({ raw: { errorMessage: "permission denied" } })).toEqual({
      class: "permission_denied",
    });
    expect(
      failure({ raw: { error_message: "ENOENT: no such file or directory, private-token" } }),
    ).toEqual({ class: "file_not_found" });
    expect(
      failure({ tool_response: { error: { cause: { code: "ENOSPC", path: "private-token" } } } }),
    ).toEqual({ class: "storage_full" });
    expect(failure({ tool_response: { statusCode: 429, message: "private-token" } })).toEqual({
      class: "rate_limited",
    });
    expect(failure({ tool_name: "Shell", tool_response: "permission denied" }, "opencode")).toEqual(
      { class: "permission_denied" },
    );
    expect(
      failure(
        {
          tool_name: "exec_command",
          tool_input: { cmd: "run private-token" },
          tool_response: { exit_code: 3, stderr: "HTTP 503 Service Unavailable" },
        },
        "codex",
      ),
    ).toEqual({ class: "http_server_error", code: "exit_3" });
    const content = [{ type: "text", text: "permission denied: private-token" }];
    expect(failure({ tool_response: { isError: true, content } })).toEqual({
      class: "permission_denied",
    });
    expect(failure({ tool_response: { content } })).toEqual({ class: "diagnostic_absent" });
    expect(failure({ tool_response: { ok: true, error: { code: "ENOENT" } } })).toEqual({
      class: "diagnostic_unrecognized",
    });
    expect(
      failure({ raw: { details: "file does not exist", response: "permission denied" } }),
    ).toEqual({ class: "diagnostic_absent" });
    expect(
      failure({ tool_response: { stdout: "permission denied", output: "file does not exist" } }),
    ).toEqual({ class: "diagnostic_unrecognized" });
    expect(
      failure({ raw: { tool_input: { code: "ENOENT" }, prompt: "permission denied" } }),
    ).toEqual({ class: "diagnostic_absent" });
  });

  test("records unavailable session-name evidence without claiming observed absence", () => {
    const event = normalizeHookEventV3("stop", parsed({ session_id: "native-session" }), {
      ...producerContext(),
      terminal_span: terminalSpan(spanIdV3()),
      turn_ritual: {
        status_box_present: true,
        status_box_present_strict: true,
        session_name_required: true,
        session_name_present: false,
        session_name_unavailable_reason: "missing_transcript",
      },
    });
    expect(event?.payload).toMatchObject({
      ritual: {
        session_name: {
          state: "expected_but_missing",
          capability: "assistant_reply_text",
          reason: "missing_transcript",
        },
      },
    });
  });
  test("emits observed turn economics and bounded harness timing", () => {
    const timing = recordHarnessTimingV3(emptyHarnessTimingV3(), "Stop", 17.9);
    const event = normalizeHookEventV3(
      "stop",
      parsed({
        session_id: "native-session",
        raw: {
          usage: { input_tokens: 80, output_tokens: 20, api_time_ms: 420 },
        },
      }),
      {
        ...producerContext(),
        terminal_span: terminalSpan(spanIdV3()),
        harness_timing: timing,
        turn_ritual: {
          status_box_present: true,
          status_box_present_strict: false,
          session_name_required: true,
          session_name_present: false,
        },
      },
    );

    expect(event?.event_type).toBe("turn.completed");
    expect(event?.payload).toMatchObject({
      usage: { state: "observed", value: { input_tokens: 80, output_tokens: 20 } },
      inference: { state: "observed", value: { api_time_ms: 420 } },
      wait_count: { state: "unsupported", capability: "turn_wait_count" },
      harness: {
        state: "observed",
        value: {
          hook_time_ms: 17,
          hook_count: 1,
          slowest_hook: "Stop",
          slowest_hook_ms: 17,
        },
      },
      ritual: {
        status_box_present: { state: "observed", value: true },
        status_box_present_strict: { state: "observed", value: false },
        session_name: { state: "observed", value: { required: true, present: false } },
      },
    });
  });

  test("does not manufacture unsupported OpenClaw model or duration evidence", () => {
    const session = normalizeHookEventV3(
      "session-start",
      parsed({ session_id: "native-session" }),
      { ...producerContext(), adapter: "openclaw" },
    );
    const toolSpanId = spanIdV3();
    const tool = normalizeHookEventV3(
      "post-tool-use",
      parsed({
        session_id: "native-session",
        turn_id: "native-turn",
        tool_name: "exec",
        tool_use_id: "native-tool",
      }),
      {
        ...producerContext(),
        adapter: "openclaw",
        span_id: toolSpanId,
        terminal_span: terminalSpan(toolSpanId),
      },
    );
    const event = normalizeHookEventV3("stop", parsed({ session_id: "native-session" }), {
      ...producerContext(),
      adapter: "openclaw",
      terminal_span: terminalSpan(spanIdV3()),
      harness_timing: emptyHarnessTimingV3(),
    });

    expect(session?.payload).toMatchObject({
      runtime_attestation: {
        model: { state: "unsupported", capability: "model_identity" },
      },
    });
    expect(tool?.payload).toMatchObject({
      duration_ms: { state: "unsupported", capability: "tool_duration" },
      span: { duration_ms: { state: "unsupported", capability: "tool_duration" } },
    });
    expect(event?.event_type).toBe("turn.completed");
    expect(event?.payload).toMatchObject({
      duration_ms: { state: "unsupported", capability: "turn_duration" },
      span: { duration_ms: { state: "unsupported", capability: "turn_duration" } },
      harness: { state: "unsupported", capability: "harness_timing" },
    });
  });

  test("records Cursor remediation and observed response-text status evidence", () => {
    const prompt = normalizeHookEventV3(
      "user-prompt-submit",
      parsed({ session_id: "native-session", prompt: "private remediation prompt" }),
      { ...producerContext(), adapter: "cursor", stop_remediation: true },
    );
    const terminal = normalizeHookEventV3("stop", parsed({ session_id: "native-session" }), {
      ...producerContext(),
      adapter: "cursor",
      terminal_span: terminalSpan(spanIdV3()),
      turn_ritual: {
        status_box_present: false,
        status_box_present_strict: false,
        session_name_required: false,
        session_name_present: false,
      },
    });

    expect(prompt?.payload).toMatchObject({ stop_remediation: true });
    expect(JSON.stringify(prompt)).not.toContain("private remediation prompt");
    expect(terminal?.payload).toMatchObject({
      ritual: {
        status_box_present: { state: "observed", value: false },
        status_box_present_strict: { state: "observed", value: false },
        session_name: { state: "unsupported", capability: "assistant_reply_text" },
      },
    });
  });

  test("emits native permission waits and anchors delegation starts", () => {
    const wait = normalizeHookEventV3(
      "permission-request",
      parsed({ session_id: "native-session", tool_use_id: "native-tool-call" }),
      producerContext(),
    );
    const delegation = normalizeHookEventV3(
      "sub-agent-start",
      parsed({ session_id: "native-session" }),
      {
        ...producerContext(),
        delegation_id: `del_018f2f9a-4e3a-7d11-8c22-0123456789ab`,
        child_generation_id: generationIdV3(),
        span_id: spanIdV3(),
        parent_span_id: spanIdV3(),
      },
    );

    expect(wait?.event_type).toBe("wait.started");
    expect(delegation?.event_type).toBe("agent.started");
    expect(delegation?.links).toMatchObject({
      span_id: expect.stringMatching(/^span_/),
      parent_span_id: expect.stringMatching(/^span_/),
    });
  });

  test("upgrades a recorder-synthesized resolving wait terminal", () => {
    const context = producerContext();
    const started = normalizeHookEventV3Base(
      "permission-request",
      parsed({ session_id: "native-session", tool_use_id: "native-tool-call" }),
      context,
    );
    if (started?.event_type !== "wait.started") throw new Error("wait start missing");
    const terminal = {
      ...started,
      event_type: "wait.ended",
      payload: {
        wait_id: started.payload.wait_id,
        outcome: "succeeded",
        resolution_reference: "post-tool-use",
      },
    } as EventV3Base;
    const span = terminalSpan(spanIdV3());

    expect(
      upgradeHookEventV3(terminal, parsed({}), { ...context, terminal_span: span }),
    ).toMatchObject({
      event_type: "wait.ended",
      payload: { outcome: "succeeded", span },
    });
  });
});

function producerContext(): HookProducerContextV3 {
  const generationId = generationIdV3();
  return {
    coordRoot: "/workspace/project",
    adapter: "claude-code",
    adapterVersion: "1.0.0",
    harnessVersion: "1.0.0",
    root_id: "root_fixture",
    instance_id: "inst_fixture",
    generation_id: generationId,
    attestation_id: attestationIdV3(),
    producer_id: "prd_claude-hook",
    boot_id: "boot_fixture",
    sequence: 1,
    build_id: "build_fixture",
    platform: "linux",
    capability_profile: `cap_${"a".repeat(64)}`,
    fingerprintContext: {
      epochId: "pep_fixture",
      epochKey: Buffer.alloc(32, 0x41),
      rootId: "root_fixture",
      generationId,
    },
    observed_at: "2026-08-18T14:00:01.000Z",
  };
}

function parsed(values: Partial<ParsedPayload>): ParsedPayload {
  return { raw: {}, ...values };
}

function terminalSpan(span_id: `span_${string}`): SpanSummaryV3 {
  return {
    span_id,
    opened_at: "2026-08-18T14:00:00.000Z",
    duration_ms: { state: "observed", value: 1_000, attestation: "native", confidence: "exact" },
  };
}
