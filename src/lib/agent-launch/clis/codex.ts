/**
 * Codex (`codex exec`). ADR 0284.
 *
 * - The final assistant message is written to `--output-last-message <file>`
 *   (`LaunchRequest.outputFile`, required), which is far more drift-tolerant
 *   than parsing the `--json` event stream. The runner reads it back into
 *   `RawRun.outputFileText`.
 * - `--skip-git-repo-check` keeps non-repository folders working.
 * - Read-only is the vendor's own sandbox (`os-sandbox`): `--sandbox
 *   read-only`. Without it the child runs `--sandbox workspace-write`, and a
 *   qualified full-access launch renders `--sandbox danger-full-access`
 *   (ADR 0192). Extra writable roots render to
 *   `sandbox_workspace_write.writable_roots`.
 * - Images attach natively with `-i <path>`.
 * - No per-run cost or session id in this mode, and no turn ceiling.
 */

import type { CliFacts, CliProfile, CliReply, LaunchRequest, RawRun } from "../types.ts";
import { assertEffort, fullAccessArgv, processFailure, withLimitNotice } from "./shared.ts";

export const codexFacts: CliFacts = {
  id: "codex",
  displayName: "Codex",
  binary: "codex",
  installHint: "npm install -g @openai/codex",
  loginHint: "codex login",
  apiKeyEnv: "OPENAI_API_KEY",
  effortValues: ["none", "minimal", "low", "medium", "high", "xhigh"],
  readOnly: "os-sandbox",
  // Verified against codex-cli 0.144.5: `--sandbox <mode>`.
  sandboxModes: { "read-only": "read-only", "workspace-write": "workspace-write" },
  // Checked against codex-cli 0.155.1 (ADR 0192): `--sandbox` accepts
  // danger-full-access, and `codex exec` never prompts for approval.
  fullAccessArgv: ["--sandbox", "danger-full-access"],
};

function buildCodexArgv(req: LaunchRequest): string[] {
  assertEffort(codexFacts, req.effort);
  if (!req.outputFile) throw new Error("codex adapter requires a final-message result file");
  const argv = [
    "codex",
    "exec",
    req.prompt,
    "--output-last-message",
    req.outputFile,
    "--skip-git-repo-check",
  ];
  const fullAccess = fullAccessArgv(codexFacts, req);
  if (fullAccess.length) {
    argv.push(...fullAccess);
  } else {
    const mode = req.readOnly ? "read-only" : "workspace-write";
    argv.push("--sandbox", codexFacts.sandboxModes?.[mode] ?? mode);
    if (req.writableRoots && req.writableRoots.length > 0) {
      argv.push(
        "-c",
        `sandbox_workspace_write.writable_roots=${JSON.stringify(req.writableRoots)}`,
      );
    }
  }
  if (req.projectDocs === false) {
    if (!req.readOnly || fullAccess.length) {
      throw new Error("omitting project instructions requires a read-only Codex launch");
    }
    argv.push("-c", "project_doc_max_bytes=0");
  }
  if (req.lean) argv.push("--ephemeral", "--ignore-user-config", "--ignore-rules");
  for (const image of req.images ?? []) argv.push("-i", image);
  if (req.model) argv.push("--model", req.model);
  if (req.effort) argv.push("-c", `model_reasoning_effort=${JSON.stringify(req.effort)}`);
  if (req.extraArgs) argv.push(...req.extraArgs);
  return argv;
}

function parseCodexReplyInner(raw: RawRun): CliReply {
  const failed = processFailure(codexFacts, raw, "codex");
  if (failed) return failed;
  return { ok: true, text: (raw.outputFileText ?? raw.stdout).trim() };
}

function parseCodexReply(raw: RawRun): CliReply {
  return withLimitNotice(parseCodexReplyInner(raw), raw, "codex", true);
}

export const codexProfile: CliProfile = {
  facts: codexFacts,
  buildArgv: buildCodexArgv,
  parseReply: parseCodexReply,
};
