/**
 * cursor spawn adapter: runs one subagent as a headless `cursor-agent -p`
 * subprocess with `--output-format json`.
 *
 * Contract notes (LIVE-VERIFIED 2026-07-17 against cursor-agent
 * 2026.07.16-899851b: schema-gated triage + text stages round-trip via
 * `--adapter cursor`, session_id parses from the envelope):
 * - `cursor-agent -p "<prompt>" --output-format json` prints a single result
 *   envelope modeled on Claude Code's (`{type: "result", is_error, result,
 *   session_id, …}`).
 * - `--trust` is required: headless runs refuse untrusted workspaces (exit 1,
 *   "Workspace Trust Required") — see the argv comment below.
 * - `--force` is required: print mode has no channel for an operator to approve
 *   shell commands, so Smart Auto can leave a child able to patch files but
 *   unable to test or commit them.
 * - Envelope drift guard: when stdout doesn't parse as JSON but the process
 *   exited 0, the raw stdout is returned as the reply text.
 * - No per-run cost surface → undefined. No max-turns equivalent → `maxTurns`
 *   accepted and ignored (documented in the CLI docs page).
 *
 * Arguments and reply parsing come from the Cursor Agent profile in
 * `lib/agent-launch` (ADR 0284); this module adds the engine's checks and
 * environment.
 */

import { cursorProfile, parseCursorOutput } from "../../lib/agent-launch/index.ts";
import { exec } from "../../lib/exec.ts";
import { builtinAdapterProfile, validateAdapterEffort } from "../adapters/profiles.ts";
import type { AdapterInvocation, AdapterRawResult } from "../adapters/types.ts";
import { buildChildEnv } from "./child-env.ts";
import { resolveFullAccessArgv, resolveSandboxProjection } from "./sandbox-projection.ts";
import { launchRequestFromSpawn, spawnResultFromReply, toRawRun } from "./spawn-failure.ts";
import type { Spawner, SpawnRequest, SpawnResult } from "./types.ts";

export { parseCursorOutput };

export function buildCursorInvocation(req: SpawnRequest): AdapterInvocation {
  validateAdapterEffort("cursor", req.effort);
  if (req.filesystemPolicy) {
    // Declared unrepresentable: refuse rather than drop it silently (ADR 0039).
    resolveSandboxProjection(
      "cursor",
      builtinAdapterProfile("cursor")?.sandboxProjection,
      req.filesystemPolicy,
    );
  }
  // --trust and --force come from the profile: headless cursor-agent refuses
  // untrusted workspaces, and a print-mode child has no approval channel. A
  // qualified launch also turns the Cursor sandbox off (ADR 0192).
  const fullAccess = Boolean(resolveFullAccessArgv("cursor", req));
  return { argv: cursorProfile.buildArgv(launchRequestFromSpawn("cursor", req, fullAccess)) };
}

export function normalizeCursorResult(raw: AdapterRawResult): SpawnResult {
  return spawnResultFromReply(cursorProfile.parseReply(toRawRun(raw)), raw);
}

export const cursorSpawner: Spawner = async (req: SpawnRequest): Promise<SpawnResult> => {
  const t0 = Date.now();
  let invocation: AdapterInvocation;
  try {
    invocation = buildCursorInvocation(req);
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
  return normalizeCursorResult({ ...r, durationMs: Date.now() - t0 });
};
