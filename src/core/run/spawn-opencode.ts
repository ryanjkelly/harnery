/**
 * opencode spawn adapter: runs one subagent as a headless `opencode run`
 * subprocess with `--format json`.
 *
 * Contract notes (verified 2027-01-01 against opencode v2.3.2: a
 * `--format json` run with a scripted model streams NDJSON parts):
 * - `opencode run --format json --model <provider/model#variant> "<prompt>"`
 *   prints one JSON object per line (NDJSON). Each line carries `sessionID`;
 *   the assistant answer is the concatenation of `type:"text"` parts.
 * - `--title` names the session; the final text is assembled from the stream
 *   rather than a single result envelope (there is no `type:"result"` line).
 * - `run` connects to the shared background service by default; a workflow
 *   child inherits whatever service is discovered, matching interactive runs.
 * - Cost is the sum of the `step_finish` lines: the observed step cost of this
 *   session, kept on a failed run. It is a minimum, because helper sessions,
 *   titles and compaction are not in the stream, and it stays undefined when
 *   OpenCode reports no price. `session export` is the fuller record.
 * - No max-turns equivalent → `maxTurns` accepted and ignored.
 * - A binary older than `opencodeFacts.minimumVersion` is refused before launch:
 *   its tool shells carry no session id, so a worker's coordination commands
 *   could run as another agent. An unreadable version launches as before.
 * - OpenCode selects reasoning through the model id variant, so there is no
 *   effort flag; `effortValues` is empty and a supplied effort is rejected.
 *
 * Arguments and reply parsing come from the OpenCode profile in
 * `lib/agent-launch` (ADR 0284); this module adds the engine's checks and
 * environment.
 */

import {
  opencodeFacts,
  opencodeProfile,
  parseOpenCodeStream,
} from "../../lib/agent-launch/index.ts";
import { checkMinimumVersion, probeCliVersion } from "../../lib/agent-launch/version.ts";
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

/** The refusal for an OpenCode older than the minimum, or undefined when it may launch. */
export function openCodeVersionRefusal(versionLine: string | null): string | undefined {
  if (checkMinimumVersion(opencodeFacts, versionLine) !== "below") return undefined;
  const version = /\d+\.\d+\.\d+\S*/.exec(versionLine ?? "")?.[0];
  return (
    `opencode ${version} is older than ${opencodeFacts.minimumVersion}, the first supported version: ` +
    "its tool shells do not say which session they belong to. " +
    `Upgrade with: opencode upgrade ${opencodeFacts.minimumVersion}`
  );
}

export const openCodeSpawner: Spawner = async (req: SpawnRequest): Promise<SpawnResult> => {
  const t0 = Date.now();
  let invocation: AdapterInvocation;
  try {
    invocation = buildOpenCodeInvocation(req);
  } catch (error) {
    return { ok: false, text: "", durationMs: 0, error: (error as Error).message };
  }

  const env = buildChildEnv(req.runId, {
    subscriptionOnly: req.subscriptionOnly,
    agentId: req.agentId,
  });
  const refusal = openCodeVersionRefusal(
    await probeCliVersion(opencodeFacts.binary, {
      cwd: req.cwd,
      env,
      timeoutMs: req.timeoutMs,
      minimumVersion: opencodeFacts.minimumVersion,
    }),
  );
  if (refusal) {
    // Like a missing binary: this machine's setup, not the worker's work.
    return {
      ok: false,
      text: "",
      durationMs: Date.now() - t0,
      error: refusal,
      class: "environment",
    };
  }

  const r = await exec(invocation.argv, {
    cwd: req.cwd,
    env,
    timeout: req.timeoutMs,
    processGroup: true,
  });
  return normalizeOpenCodeResult({ ...r, durationMs: Date.now() - t0 });
};
