/**
 * Cursor Agent (`cursor-agent -p --output-format json`). ADR 0284.
 *
 * - The JSON envelope is modeled on Claude Code's (`{type: "result",
 *   is_error, result, session_id}`). When stdout is not JSON but the process
 *   exited 0, the raw stdout is the reply text.
 * - `--trust` is always passed: headless runs refuse untrusted workspaces
 *   (exit 1, "Workspace Trust Required").
 * - `--force` is passed to a writing launch: print mode has no channel for an
 *   operator to approve shell commands. A read-only launch omits it and runs
 *   `--mode ask` instead (`tool-restricted`).
 * - Effort is part of some model ids; there is no separate effort flag.
 * - Images have no native attachment; the prompt names the paths.
 */

import type { CliFacts, CliProfile, CliReply, LaunchRequest, RawRun } from "../types.ts";
import { isUpstreamFailureText } from "./failure.ts";
import { assertEffort, fullAccessArgv, processFailure, withLimitNotice } from "./shared.ts";

export const cursorFacts: CliFacts = {
  id: "cursor",
  displayName: "Cursor Agent",
  binary: "cursor-agent",
  installHint: "curl https://cursor.com/install -fsS | bash",
  loginHint: "cursor-agent login",
  apiKeyEnv: "CURSOR_API_KEY",
  effortValues: [],
  readOnly: "tool-restricted",
  // Checked against 2026.09.26-dd393fe (ADR 0192): `--sandbox disabled`
  // overrides the configured sandbox.
  fullAccessArgv: ["--sandbox", "disabled"],
};

interface CursorEnvelope {
  type?: string;
  is_error?: boolean;
  result?: string;
  session_id?: string;
}

/** Read a cursor-agent result envelope, falling back to the raw text. */
export function parseCursorOutput(stdout: string): {
  text: string;
  sessionId?: string;
  isError: boolean;
} {
  try {
    const envelope = JSON.parse(stdout) as CursorEnvelope;
    return {
      text: String(envelope.result ?? ""),
      sessionId: envelope.session_id,
      isError: Boolean(envelope.is_error),
    };
  } catch {
    return { text: stdout, isError: false };
  }
}

function buildCursorArgv(req: LaunchRequest): string[] {
  assertEffort(cursorFacts, req.effort);
  const argv = ["cursor-agent", "-p", req.prompt, "--output-format", "json", "--trust"];
  if (req.readOnly) argv.push("--mode", "ask");
  else argv.push("--force");
  argv.push(...fullAccessArgv(cursorFacts, req));
  if (req.model) argv.push("--model", req.model);
  if (req.extraArgs) argv.push(...req.extraArgs);
  return argv;
}

function parseCursorReplyInner(raw: RawRun): CliReply {
  const failed = processFailure(cursorFacts, raw, "cursor", "cursor-agent");
  if (failed) return failed;
  const parsed = parseCursorOutput(raw.stdout);
  const ids = parsed.sessionId !== undefined ? { sessionId: parsed.sessionId } : {};
  if (parsed.isError) {
    return {
      ok: false,
      text: parsed.text,
      ...ids,
      error: `cursor-agent reported is_error: ${parsed.text.slice(0, 300)}`,
      ...(isUpstreamFailureText(parsed.text) ? { upstream: true } : {}),
    };
  }
  return { ok: true, text: parsed.text, ...ids };
}

function parseCursorReply(raw: RawRun): CliReply {
  return withLimitNotice(parseCursorReplyInner(raw), raw, "cursor-agent", true);
}

export const cursorProfile: CliProfile = {
  facts: cursorFacts,
  buildArgv: buildCursorArgv,
  parseReply: parseCursorReply,
};
