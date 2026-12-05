/**
 * Google Antigravity (`agy -p --output-format json`). ADR 0284.
 *
 * - The reply is one JSON envelope (`conversation_id`, `status`, `response`,
 *   `error`, `denied_actions`, `usage`), sometimes after a plain notice line
 *   (observed 2026-12-05: an `error:` line ahead of the JSON). The parser
 *   takes the last JSON object in stdout, then in stderr.
 * - Effort: model ids already carry one (`gemini-4-neon-xhigh`). Checked live
 *   against agy 1.5.25 on 2026-12-05: `--model <base> --effort <e>` and a full
 *   id alone both work, and a full id with a different `--effort` is
 *   rejected. So `--effort` is passed only when the id carries no effort, an
 *   equal pair drops the flag, and a conflicting pair is refused here.
 * - Read-only is `tool-restricted`: `--sandbox` plus a per-call settings
 *   layer in Default agent mode that allows file reads and denies file
 *   writes and shell commands (headless `agy -p` otherwise starts in Auto
 *   mode, which writes without asking; checked live 2026-12-04).
 * - `--dangerously-skip-permissions` only for a qualified full-access launch
 *   (ADR 0192).
 */

import type { CliFacts, CliProfile, CliReply, LaunchRequest, RawRun } from "../types.ts";
import { isUpstreamFailureText } from "./failure.ts";
import {
  assertEffort,
  fullAccessArgv,
  lastJsonObject,
  processFailure,
  withLimitNotice,
} from "./shared.ts";

export const antigravityFacts: CliFacts = {
  id: "antigravity",
  displayName: "Google Antigravity",
  binary: "agy",
  installHint: "https://antigravity.google/docs/install",
  loginHint: "run `agy` and complete sign-in",
  apiKeyEnv: "GEMINI_API_KEY",
  effortValues: ["low", "medium", "high", "xhigh", "max"],
  effortInModelId: true,
  readOnly: "tool-restricted",
  fullAccessArgv: ["--dangerously-skip-permissions"],
};

/** Antigravity's read-only settings layer, passed per call and never saved. */
export const ANTIGRAVITY_READ_ONLY_SETTINGS = {
  agentMode: "",
  permissions: { allow: ["read_file(*)"], deny: ["write_file(*)", "command(*)"] },
} as const;

/** The effort a model id already ends in (`-xhigh`), if any. */
export function antigravityModelEffort(model: string | undefined): string | undefined {
  if (!model) return undefined;
  return antigravityFacts.effortValues.find((effort) => model.endsWith(`-${effort}`));
}

/**
 * The `--effort` value to pass, given the model id. Throws on a conflicting
 * pair, which agy itself would reject after launching.
 */
export function antigravityEffortArg(
  model: string | undefined,
  effort: string | undefined,
): string | undefined {
  const inModel = antigravityModelEffort(model);
  if (!inModel) return effort;
  if (!effort || effort === inModel) return undefined;
  throw new Error(
    `antigravity model ${JSON.stringify(model)} already carries effort ${JSON.stringify(inModel)}; ` +
      `effort ${JSON.stringify(effort)} conflicts with it (drop the effort, or name the base model)`,
  );
}

function buildAntigravityArgv(req: LaunchRequest): string[] {
  assertEffort(antigravityFacts, req.effort);
  const effort = antigravityEffortArg(req.model, req.effort);
  const argv = ["agy", "-p", req.prompt, "--output-format", "json"];
  if (req.jsonSchema) argv.push("--json-schema", JSON.stringify(req.jsonSchema));
  argv.push(...fullAccessArgv(antigravityFacts, req));
  if (req.model) argv.push("--model", req.model);
  if (effort) argv.push("--effort", effort);
  if (req.readOnly) {
    argv.push("--sandbox", "--settings", JSON.stringify(ANTIGRAVITY_READ_ONLY_SETTINGS));
  }
  if (req.lean) argv.push("--disable-slash-commands");
  if (req.extraArgs) argv.push(...req.extraArgs);
  return argv;
}

interface AntigravityEnvelope {
  conversation_id?: unknown;
  status?: unknown;
  response?: unknown;
  error?: unknown;
  denied_actions?: unknown;
}

function deniedActionNames(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((entry) => {
      if (typeof entry === "string") return entry;
      const action = (entry as { action?: unknown } | null)?.action;
      return typeof action === "string" ? action : undefined;
    })
    .filter((name): name is string => !!name);
}

function parseAntigravityReplyInner(raw: RawRun): CliReply {
  const failed = processFailure(antigravityFacts, raw, "agy");
  if (failed) return failed;

  const envelope = (lastJsonObject(raw.stdout) ?? lastJsonObject(raw.stderr)) as
    | AntigravityEnvelope
    | undefined;
  if (!envelope) {
    return {
      ok: false,
      text: "",
      error: `result envelope was not JSON: ${raw.stdout.slice(0, 300)}`,
    };
  }

  const text = typeof envelope.response === "string" ? envelope.response : "";
  const sessionId =
    typeof envelope.conversation_id === "string" ? { sessionId: envelope.conversation_id } : {};
  const denied = deniedActionNames(envelope.denied_actions);
  const deniedActions = denied.length ? { deniedActions: denied } : {};
  const status = typeof envelope.status === "string" ? envelope.status : undefined;
  const error = typeof envelope.error === "string" && envelope.error ? envelope.error : undefined;
  const failedStatus = !!status && status !== "SUCCESS";

  if (failedStatus || error) {
    const errMsg = error || status || "unknown error";
    return {
      ok: false,
      text,
      ...sessionId,
      ...deniedActions,
      error: `adapter error (${status ?? "ERROR"}): ${errMsg}`,
      ...(isUpstreamFailureText(`${errMsg} ${text}`) ? { upstream: true } : {}),
    };
  }
  if (!text.trim() && denied.length) {
    return {
      ok: false,
      text,
      ...sessionId,
      ...deniedActions,
      error: `agy stopped on a refused tool (${denied.join(", ")})`,
    };
  }
  return { ok: true, text, ...sessionId, ...deniedActions };
}

function parseAntigravityReply(raw: RawRun): CliReply {
  return withLimitNotice(parseAntigravityReplyInner(raw), raw, "agy");
}

export const antigravityProfile: CliProfile = {
  facts: antigravityFacts,
  buildArgv: buildAntigravityArgv,
  parseReply: parseAntigravityReply,
};
