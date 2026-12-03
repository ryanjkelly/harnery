/**
 * Google Antigravity spawn adapter: runs one subagent as a headless `agy -p`
 * subprocess with `--output-format json` and unwraps the result envelope.
 *
 * Verified against live Antigravity CLI docs on 2026-12-03:
 *   - `-p <prompt> --output-format json` prints a single JSON envelope carrying
 *     `conversation_id`, `status`, `response`, `error`, `duration_seconds`,
 *     `num_turns`, and `usage`.
 *   - `--model <m>` and `--effort <low|medium|high|xhigh|max>` select the model
 *     and reasoning level.
 *   - `--dangerously-skip-permissions` removes permission prompts/containment
 *     only when a qualified full-access launch requests it (ADR 0192).
 */

import { exec } from "../../lib/exec.ts";
import { builtinAdapterProfile, validateAdapterEffort } from "../adapters/profiles.ts";
import type { AdapterInvocation, AdapterRawResult } from "../adapters/types.ts";
import { notFoundError } from "./adapters.ts";
import { buildChildEnv } from "./child-env.ts";
import { resolveFullAccessArgv, resolveSandboxProjection } from "./sandbox-projection.ts";
import { isUpstreamFailureText, vendorFailureText } from "./spawn-failure.ts";
import type { Spawner, SpawnRequest, SpawnResult } from "./types.ts";

interface AntigravityEnvelope {
  conversation_id?: string;
  status?: string;
  response?: string;
  error?: string;
  duration_seconds?: number;
  num_turns?: number;
}

export function buildAntigravityInvocation(req: SpawnRequest): AdapterInvocation {
  validateAdapterEffort("antigravity", req.effort);
  if (req.filesystemPolicy) {
    // Declared unrepresentable: refuse rather than drop it silently (ADR 0039).
    resolveSandboxProjection(
      "antigravity",
      builtinAdapterProfile("antigravity")?.sandboxProjection,
      req.filesystemPolicy,
    );
  }
  const argv = ["agy", "-p", req.prompt, "--output-format", "json"];
  const fullAccess = resolveFullAccessArgv("antigravity", req);
  if (fullAccess) argv.push(...fullAccess);
  if (req.model) argv.push("--model", req.model);
  if (req.effort) argv.push("--effort", req.effort);
  return { argv };
}

export function normalizeAntigravityResult(raw: AdapterRawResult): SpawnResult {
  if (raw.timedOut) {
    return {
      ok: false,
      text: "",
      durationMs: raw.durationMs,
      error: `agy timed out after ${raw.durationMs}ms and was killed`,
    };
  }
  if (raw.spawnErrno === "ENOENT") {
    return {
      ok: false,
      text: "",
      durationMs: raw.durationMs,
      error: notFoundError("antigravity"),
      class: "environment",
    };
  }
  if (raw.exitCode === 127) {
    return {
      ok: false,
      text: "",
      durationMs: raw.durationMs,
      error: notFoundError("antigravity"),
    };
  }
  if (raw.exitCode !== 0) {
    const failureText = vendorFailureText(raw);
    return {
      ok: false,
      text: "",
      durationMs: raw.durationMs,
      error: `agy exited ${raw.exitCode}: ${failureText}`,
      ...(isUpstreamFailureText(failureText) ? { class: "upstream" as const } : {}),
    };
  }

  let envelope: AntigravityEnvelope;
  try {
    envelope = JSON.parse(raw.stdout) as AntigravityEnvelope;
  } catch {
    return {
      ok: false,
      text: "",
      durationMs: raw.durationMs,
      error: `result envelope was not JSON: ${raw.stdout.slice(0, 300)}`,
    };
  }

  const failedStatus =
    typeof envelope.status === "string" &&
    envelope.status.length > 0 &&
    envelope.status !== "SUCCESS";
  if (failedStatus || envelope.error) {
    const errMsg = envelope.error || envelope.status || "unknown error";
    const failureText = `${errMsg} ${String(envelope.response ?? "")}`;
    return {
      ok: false,
      text: String(envelope.response ?? ""),
      sessionId: envelope.conversation_id,
      durationMs: raw.durationMs,
      error: `adapter error (${envelope.status ?? "ERROR"}): ${errMsg}`,
      ...(isUpstreamFailureText(failureText) ? { class: "upstream" as const } : {}),
    };
  }

  return {
    ok: true,
    text: String(envelope.response ?? ""),
    sessionId: envelope.conversation_id,
    durationMs: raw.durationMs,
  };
}

export const antigravitySpawner: Spawner = async (req: SpawnRequest): Promise<SpawnResult> => {
  const t0 = Date.now();
  let invocation: AdapterInvocation;
  try {
    invocation = buildAntigravityInvocation(req);
  } catch (error) {
    return { ok: false, text: "", durationMs: 0, error: (error as Error).message };
  }
  const r = await exec(invocation.argv, {
    cwd: req.cwd,
    env: buildChildEnv(req.runId, {
      subscriptionOnly: req.subscriptionOnly,
      agentId: req.agentId,
    }),
    timeout: req.timeoutMs,
    processGroup: true,
  });
  return normalizeAntigravityResult({ ...r, durationMs: Date.now() - t0 });
};
