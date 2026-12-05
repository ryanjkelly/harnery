/**
 * Failure-text extraction and reply adaptation for the spawners. The pure
 * text rules and the reply parsers live in the toolkit layer beside the CLI
 * profiles (ADR 0284); this module keeps the core's import path and turns a
 * profile's `CliReply` into the engine's `SpawnResult`.
 */

import type { CliReply, LaunchRequest, RawRun } from "../../lib/agent-launch/types.ts";
import type { AdapterRawResult } from "../adapters/types.ts";
import type { SpawnRequest, SpawnResult } from "./types.ts";

export { isUpstreamFailureText, vendorFailureText } from "../../lib/agent-launch/clis/failure.ts";

/** An adapter's raw subprocess result in the profile parsers' shape. */
export function toRawRun(raw: AdapterRawResult): RawRun {
  return {
    stdout: raw.stdout,
    stderr: raw.stderr,
    exitCode: raw.exitCode,
    timedOut: raw.timedOut ?? false,
    durationMs: raw.durationMs,
    ...(raw.spawnErrno !== undefined ? { spawnErrno: raw.spawnErrno } : {}),
    ...(raw.resultFileText !== undefined ? { outputFileText: raw.resultFileText } : {}),
  };
}

/**
 * A profile's reply as the engine's result. A missing binary that surfaced as
 * ENOENT is the one structural environment signal (uncharged, not retried);
 * a bare 127 stays a charged work failure.
 */
export function spawnResultFromReply(reply: CliReply, raw: AdapterRawResult): SpawnResult {
  const failureClass =
    reply.ok || raw.timedOut
      ? undefined
      : raw.spawnErrno === "ENOENT"
        ? ("environment" as const)
        : reply.upstream
          ? ("upstream" as const)
          : undefined;
  return {
    ok: reply.ok,
    text: reply.text,
    ...(reply.sessionId !== undefined ? { sessionId: reply.sessionId } : {}),
    ...(reply.costUsd !== undefined ? { costUsd: reply.costUsd } : {}),
    durationMs: raw.durationMs,
    ...(reply.error !== undefined ? { error: reply.error } : {}),
    ...(failureClass ? { class: failureClass } : {}),
  };
}

/** The launch-request fields every spawner shares. */
export function launchRequestFromSpawn(
  cli: LaunchRequest["cli"],
  req: SpawnRequest,
  fullAccess: boolean,
): LaunchRequest {
  return {
    cli,
    prompt: req.prompt,
    cwd: req.cwd,
    timeoutMs: req.timeoutMs,
    maxTurns: req.maxTurns,
    ...(req.model ? { model: req.model } : {}),
    ...(req.effort ? { effort: req.effort } : {}),
    ...(req.mcp !== undefined ? { mcp: req.mcp } : {}),
    ...(fullAccess ? { fullAccess: true } : {}),
  };
}
