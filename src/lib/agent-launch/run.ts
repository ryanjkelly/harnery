/**
 * The one process runner for agent CLI children. ADR 0284.
 *
 * Runs argv over `lib/exec` in its own process group with stdin closed, so a
 * timeout stops the CLI and everything it started (SIGTERM, a grace period,
 * then SIGKILL, with an out-of-process watchdog). Output comes back raw for a
 * CLI profile's reply parser. It never throws: a missing binary, a non-zero
 * exit, a timeout or an output overrun all come back as a `RawRun`.
 */

import { readFileSync } from "node:fs";
import { exec } from "../exec.ts";
import type { RawRun } from "./types.ts";

/** Combined stdout and stderr past this kills the group. */
export const DEFAULT_MAX_OUTPUT_BYTES = 32 * 1024 * 1024;

export interface RunAgentOptions {
  cwd: string;
  /** The complete child environment, normally from `buildAgentEnv`. */
  env: Record<string, string>;
  timeoutMs: number;
  /** Default `DEFAULT_MAX_OUTPUT_BYTES`. */
  maxOutputBytes?: number;
  /** Time between the timeout's SIGTERM and the SIGKILL. `lib/exec` default (5 s) when absent. */
  graceMs?: number;
  /** How long to read pipes a surviving descendant still holds after exit. `lib/exec` default (2 s) when absent. */
  drainMs?: number;
  /** A file the CLI writes its final message to; read back into `outputFileText` when present. */
  outputFile?: string;
}

function readOutputFile(path: string | undefined): { outputFileText?: string } {
  if (!path) return {};
  try {
    return { outputFileText: readFileSync(path, "utf8") };
  } catch {
    return {};
  }
}

/** Start `argv` (argv[0] is the binary) and return its raw outcome. */
export async function runAgent(argv: readonly string[], opts: RunAgentOptions): Promise<RawRun> {
  const started = Date.now();
  if (argv.length === 0 || !argv[0]) {
    return {
      stdout: "",
      stderr: "runAgent: empty argv",
      exitCode: null,
      timedOut: false,
      durationMs: 0,
      spawnErrno: "EINVAL",
    };
  }
  try {
    const result = await exec([...argv], {
      cwd: opts.cwd,
      env: opts.env,
      timeout: opts.timeoutMs,
      raw: true,
      maxOutputBytes: opts.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES,
      processGroup: {
        ...(opts.graceMs !== undefined ? { graceMs: opts.graceMs } : {}),
        ...(opts.drainMs !== undefined ? { drainMs: opts.drainMs } : {}),
      },
    });
    const ended = result.signal !== undefined || result.spawnErrno !== undefined;
    return {
      stdout: result.stdout,
      stderr: result.stderr,
      exitCode: ended ? null : result.exitCode,
      timedOut: result.timedOut === true,
      durationMs: Date.now() - started,
      ...(result.spawnErrno ? { spawnErrno: result.spawnErrno } : {}),
      ...(result.signal ? { signal: result.signal } : {}),
      ...(result.outputLimitExceeded ? { outputLimitExceeded: true } : {}),
      ...readOutputFile(opts.outputFile),
    };
  } catch (error) {
    const err = error as NodeJS.ErrnoException;
    return {
      stdout: "",
      stderr: err.message ?? String(error),
      exitCode: null,
      timedOut: false,
      durationMs: Date.now() - started,
      spawnErrno: err.code ?? "EINVAL",
    };
  }
}
