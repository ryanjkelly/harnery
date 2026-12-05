/**
 * opencode spawn adapter: runs one subagent as a headless `opencode run`
 * subprocess with `--format json`.
 *
 * Contract notes (verified 2026-09-20 against opencode v2.0.11: a
 * `--format json` run streams NDJSON parts and a `PONG` probe round-trips):
 * - `opencode run --format json --model <provider/model#variant> "<prompt>"`
 *   prints one JSON object per line (NDJSON). Each line carries `sessionID`;
 *   the assistant answer is the concatenation of `type:"text"` parts.
 * - `--title` names the session; the final text is assembled from the stream
 *   rather than a single result envelope (there is no `type:"result"` line).
 * - `run` connects to the shared background service by default; a workflow
 *   child inherits whatever service is discovered, matching interactive runs.
 * - No per-run cost surface in the stream (cost lives in `session export`) →
 *   left undefined. No max-turns equivalent → `maxTurns` accepted and ignored.
 * - OpenCode selects reasoning through the model id variant, so there is no
 *   effort flag; `effortValues` is empty and a supplied effort is rejected.
 *
 * Arguments and reply parsing come from the OpenCode profile in
 * `lib/agent-launch` (ADR 0284); this module adds the engine's checks and
 * environment.
 */

import { opencodeProfile, parseOpenCodeStream } from "../../lib/agent-launch/index.ts";
import { exec } from "../../lib/exec.ts";
import { builtinAdapterProfile, validateAdapterEffort } from "../adapters/profiles.ts";
import type { AdapterInvocation, AdapterRawResult } from "../adapters/types.ts";
import { buildChildEnv } from "./child-env.ts";
import { resolveFullAccessArgv, resolveSandboxProjection } from "./sandbox-projection.ts";
import { launchRequestFromSpawn, spawnResultFromReply, toRawRun } from "./spawn-failure.ts";
import type { Spawner, SpawnRequest, SpawnResult } from "./types.ts";

export { parseOpenCodeStream };

export function buildOpenCodeInvocation(req: SpawnRequest): AdapterInvocation {
  validateAdapterEffort("opencode", req.effort);
  if (req.filesystemPolicy) {
    // Declared unrepresentable: refuse rather than drop it silently (ADR 0039).
    resolveSandboxProjection(
      "opencode",
      builtinAdapterProfile("opencode")?.sandboxProjection,
      req.filesystemPolicy,
    );
  }
  // OpenCode declares no full-access rendering, so this refuses a full-access
  // request instead of launching it as an ordinary one (ADR 0192).
  const fullAccess = Boolean(resolveFullAccessArgv("opencode", req));
  return { argv: opencodeProfile.buildArgv(launchRequestFromSpawn("opencode", req, fullAccess)) };
}

export function normalizeOpenCodeResult(raw: AdapterRawResult): SpawnResult {
  return spawnResultFromReply(opencodeProfile.parseReply(toRawRun(raw)), raw);
}

export const openCodeSpawner: Spawner = async (req: SpawnRequest): Promise<SpawnResult> => {
  const t0 = Date.now();
  let invocation: AdapterInvocation;
  try {
    invocation = buildOpenCodeInvocation(req);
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
  return normalizeOpenCodeResult({ ...r, durationMs: Date.now() - t0 });
};
