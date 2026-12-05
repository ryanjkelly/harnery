/**
 * Google Antigravity spawn adapter: runs one subagent as a headless `agy -p`
 * subprocess with `--output-format json` and unwraps the result envelope.
 *
 * Verified against live Antigravity CLI docs on 2026-12-03:
 *   - `-p <prompt> --output-format json` prints a JSON envelope carrying
 *     `conversation_id`, `status`, `response`, `error`, `duration_seconds`,
 *     `num_turns`, and `usage`, sometimes after a notice line; the parser
 *     reads the last JSON object.
 *   - `--model <m>` and `--effort <low|medium|high|xhigh|max>` select the model
 *     and reasoning level; a model id that already ends in an effort takes no
 *     `--effort` (checked live against agy 1.5.25 on 2026-12-05).
 *   - `--dangerously-skip-permissions` removes permission prompts/containment
 *     only when a qualified full-access launch requests it (ADR 0192).
 *
 * Arguments and reply parsing come from the Antigravity profile in
 * `lib/agent-launch` (ADR 0284); this module adds the engine's checks and
 * environment.
 */

import { antigravityProfile } from "../../lib/agent-launch/index.ts";
import { exec } from "../../lib/exec.ts";
import { builtinAdapterProfile, validateAdapterEffort } from "../adapters/profiles.ts";
import type { AdapterInvocation, AdapterRawResult } from "../adapters/types.ts";
import { buildChildEnv } from "./child-env.ts";
import { resolveFullAccessArgv, resolveSandboxProjection } from "./sandbox-projection.ts";
import { launchRequestFromSpawn, spawnResultFromReply, toRawRun } from "./spawn-failure.ts";
import type { Spawner, SpawnRequest, SpawnResult } from "./types.ts";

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
  // The profile drops `--effort` when the model id already ends in it and
  // refuses a conflicting pair (ADR 0284, checked live against agy 1.5.25).
  const fullAccess = Boolean(resolveFullAccessArgv("antigravity", req));
  return {
    argv: antigravityProfile.buildArgv(launchRequestFromSpawn("antigravity", req, fullAccess)),
  };
}

export function normalizeAntigravityResult(raw: AdapterRawResult): SpawnResult {
  return spawnResultFromReply(antigravityProfile.parseReply(toRawRun(raw)), raw);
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
