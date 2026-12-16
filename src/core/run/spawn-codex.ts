/**
 * codex spawn adapter: runs one subagent as a headless `codex exec`
 * subprocess.
 *
 * Contract notes (LIVE-VERIFIED 2026-07-16 against codex-cli 0.144.5: flags
 * present, schema-gated triage + text stages round-trip via `--adapter codex`):
 * - `codex exec "<prompt>"` is the non-interactive mode.
 * - The final assistant message is captured via `--output-last-message <file>`
 *   (a temp file), which is far more drift-tolerant than parsing the
 *   experimental `--json` JSONL event stream.
 * - `--skip-git-repo-check` keeps non-repo cwds working; `--sandbox
 *   workspace-write` matches workflow-stage expectations (children may edit).
 *   A launch the engine qualified for full access renders `--sandbox
 *   danger-full-access` instead (ADR 0192).
 * - No per-run cost or session-id surface in this mode → both left undefined.
 * - No max-turns equivalent → `maxTurns` is accepted and ignored (documented
 *   in the CLI docs page).
 *
 * Arguments and reply parsing come from the Codex profile in
 * `lib/agent-launch` (ADR 0284); this module adds the engine's checks, the
 * sandbox projection and the environment.
 */

import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { codexProfile } from "../../lib/agent-launch/index.ts";
import { exec } from "../../lib/exec.ts";
import { builtinAdapterProfile, validateAdapterEffort } from "../adapters/profiles.ts";
import type { AdapterInvocation, AdapterRawResult } from "../adapters/types.ts";
import { buildChildEnv } from "./child-env.ts";
import { resolveFullAccessArgv, resolveSandboxProjection } from "./sandbox-projection.ts";
import { launchRequestFromSpawn, spawnResultFromReply, toRawRun } from "./spawn-failure.ts";
import type { Spawner, SpawnRequest, SpawnResult } from "./types.ts";

export function buildCodexInvocation(req: SpawnRequest, resultFile?: string): AdapterInvocation {
  validateAdapterEffort("codex", req.effort);
  if (!resultFile) throw new Error("codex adapter requires a final-message result file");
  const fullAccess = Boolean(resolveFullAccessArgv("codex", req));
  // Default stays workspace-write so an unprojected request is unchanged.
  const projection =
    !fullAccess && req.filesystemPolicy
      ? resolveSandboxProjection(
          "codex",
          builtinAdapterProfile("codex")?.sandboxProjection,
          req.filesystemPolicy,
        )
      : undefined;
  const argv = codexProfile.buildArgv({
    ...launchRequestFromSpawn("codex", req, fullAccess),
    outputFile: resultFile,
    ...(req.projectDocs === false ? { projectDocs: req.projectDocs } : {}),
    ...(projection?.nativeMode === "read-only" ? { readOnly: true } : {}),
    ...(projection && projection.writableRoots.length > 0
      ? { writableRoots: projection.writableRoots }
      : {}),
  });
  return { argv, resultFile };
}

export function normalizeCodexResult(raw: AdapterRawResult): SpawnResult {
  return spawnResultFromReply(codexProfile.parseReply(toRawRun(raw)), raw);
}

export const codexSpawner: Spawner = async (req: SpawnRequest): Promise<SpawnResult> => {
  const t0 = Date.now();
  const outFile = join(
    tmpdir(),
    `harnery-codex-${process.pid}-${randomBytes(4).toString("hex")}.txt`,
  );

  try {
    let invocation: AdapterInvocation;
    try {
      invocation = buildCodexInvocation(req, outFile);
    } catch (error) {
      return { ok: false, text: "", durationMs: 0, error: (error as Error).message };
    }
    const r = await exec(invocation.argv, {
      cwd: req.cwd,
      env: buildChildEnv(req.runId, {
        subscriptionOnly: req.subscriptionOnly,
        agentId: req.agentId,
        ...(req.childEnv ? { allowList: req.childEnv } : {}),
        ...(req.envSource ? { source: req.envSource } : {}),
        ...(req.extraEnv ? { set: req.extraEnv } : {}),
      }),
      timeout: req.timeoutMs,
      processGroup: true,
    });
    return normalizeCodexResult({
      ...r,
      durationMs: Date.now() - t0,
      resultFileText: existsSync(outFile) ? readFileSync(outFile, "utf8") : undefined,
    });
  } finally {
    rmSync(outFile, { force: true });
  }
};
