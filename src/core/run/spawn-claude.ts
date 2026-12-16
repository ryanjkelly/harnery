/**
 * claude-code spawn adapter: runs one subagent as a headless `claude -p`
 * subprocess with `--output-format json` and unwraps the result envelope.
 *
 * Two hard-won rules from the Phase 1 spike, both load-bearing:
 *
 * 1. **Scrub inherited `CLAUDE*` env vars — delete, don't blank.** A workflow
 *    launched from inside a Claude Code session inherits session env that makes
 *    the nested CLI exit 1 with empty output. Setting a var to "" still reads
 *    as set; only deletion works.
 * 2. **Mark the child as a workflow child instead of disabling hooks.** With
 *    the host repo's hooks active, the coordination Stop hook blocks a headless
 *    child for skipping the end-of-turn ritual (observed: num_turns burned on
 *    re-prompts → error_max_turns). `--settings '{"disableAllHooks":true}'`
 *    fixes that but also kills the coord capture that makes workflow children
 *    visible to peers — the point of running them under harnery. So the child
 *    gets HARNERY_WORKFLOW_CHILD=1 and the stop-hook rule exempts it
 *    (stop-hook.ts), keeping heartbeats + events on.
 * 3. **No MCP servers or claude.ai connectors unless the spawn asks.** A
 *    headless child otherwise loads every connector on the account (about 130
 *    tool schemas) into every turn. `req.mcp` defaults to `"none"` (strict
 *    empty MCP config plus ENABLE_CLAUDEAI_MCP_SERVERS=false); `"inherit"` or
 *    a server map is the per-spawn opt-in. Project settings, hooks, and
 *    CLAUDE.md still load: workflow children need them, so this adapter never
 *    passes `--setting-sources ""`.
 *
 * Arguments and reply parsing come from the Claude Code profile in
 * `lib/agent-launch` (ADR 0284); this module adds the engine's checks and
 * environment.
 */

import { claudeMcpLaunch, claudeProfile } from "../../lib/agent-launch/index.ts";
import { exec } from "../../lib/exec.ts";
import { builtinAdapterProfile, validateAdapterEffort } from "../adapters/profiles.ts";
import type { AdapterInvocation, AdapterRawResult } from "../adapters/types.ts";
import { buildChildEnv } from "./child-env.ts";
import { resolveFullAccessArgv, resolveSandboxProjection } from "./sandbox-projection.ts";
import { launchRequestFromSpawn, spawnResultFromReply, toRawRun } from "./spawn-failure.ts";
import type { Spawner, SpawnRequest, SpawnResult } from "./types.ts";

export function buildClaudeInvocation(req: SpawnRequest): AdapterInvocation {
  validateAdapterEffort("claude-code", req.effort);
  if (req.filesystemPolicy) {
    // Declared unrepresentable: refuse rather than drop it silently (ADR 0039).
    resolveSandboxProjection(
      "claude-code",
      builtinAdapterProfile("claude-code")?.sandboxProjection,
      req.filesystemPolicy,
    );
  }
  // A qualified launch removes the permission prompt and the Bash sandbox
  // (ADR 0192); an ordinary one leaves Claude Code's own settings in charge.
  const fullAccess = Boolean(resolveFullAccessArgv("claude-code", req));
  return { argv: claudeProfile.buildArgv(launchRequestFromSpawn("claude-code", req, fullAccess)) };
}

export function normalizeClaudeResult(raw: AdapterRawResult): SpawnResult {
  return spawnResultFromReply(claudeProfile.parseReply(toRawRun(raw)), raw);
}

export const claudeCodeSpawner: Spawner = async (req: SpawnRequest): Promise<SpawnResult> => {
  const t0 = Date.now();
  let invocation: AdapterInvocation;
  try {
    invocation = buildClaudeInvocation(req);
  } catch (error) {
    return { ok: false, text: "", durationMs: 0, error: (error as Error).message };
  }
  const r = await exec(invocation.argv, {
    cwd: req.cwd,
    env: {
      ...buildChildEnv(req.runId, {
        subscriptionOnly: req.subscriptionOnly,
        agentId: req.agentId,
        ...(req.childEnv ? { allowList: req.childEnv } : {}),
        ...(req.envSource ? { source: req.envSource } : {}),
        ...(req.extraEnv ? { set: req.extraEnv } : {}),
      }),
      ...claudeMcpLaunch(req.mcp).env,
    },
    timeout: req.timeoutMs,
    processGroup: true,
  });
  return normalizeClaudeResult({ ...r, durationMs: Date.now() - t0 });
};
