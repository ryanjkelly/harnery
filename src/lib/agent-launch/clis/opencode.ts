/**
 * OpenCode (`opencode run --format json`). ADR 0284.
 *
 * - The reply streams as NDJSON parts; each line carries `sessionID` and the
 *   answer is the concatenation of `type:"text"` parts.
 * - `--auto` approves permissions that are not explicitly denied, which a
 *   headless child needs because it has no approval channel.
 * - Reasoning is chosen through the model id variant (`provider/model#v`),
 *   so there is no effort flag. There is no vendor sandbox to remove, so no
 *   full-access rendering, and no read-only mode (`none`): both refuse.
 */

import type { CliFacts, CliProfile, CliReply, LaunchRequest, RawRun } from "../types.ts";
import {
  assertEffort,
  assertReadOnlySupported,
  fullAccessArgv,
  processFailure,
  withLimitNotice,
} from "./shared.ts";

export const opencodeFacts: CliFacts = {
  id: "opencode",
  displayName: "OpenCode",
  binary: "opencode",
  installHint: "curl -fsSL https://opencode.ai/install | bash",
  loginHint: "opencode auth login",
  apiKeyEnv: "OPENCODE_API_KEY",
  effortValues: [],
  readOnly: "none",
};

interface OpenCodeStreamPart {
  type?: string;
  sessionID?: string;
  part?: { type?: string; text?: string };
}

/**
 * Parse the NDJSON stream into the final answer text and the session id.
 * Non-JSON lines are skipped, and the text is the ordered concatenation of
 * every `text` part so a multi-part answer is preserved.
 */
export function parseOpenCodeStream(stdout: string): { text: string; sessionId?: string } {
  let sessionId: string | undefined;
  const chunks: string[] = [];
  for (const line of stdout.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let parsed: OpenCodeStreamPart;
    try {
      parsed = JSON.parse(trimmed) as OpenCodeStreamPart;
    } catch {
      continue;
    }
    if (!sessionId && typeof parsed.sessionID === "string" && parsed.sessionID.length > 0) {
      sessionId = parsed.sessionID;
    }
    if (parsed.type === "text" && typeof parsed.part?.text === "string") {
      chunks.push(parsed.part.text);
    }
  }
  return { text: chunks.join("").trim(), sessionId };
}

function buildOpenCodeArgv(req: LaunchRequest): string[] {
  assertEffort(opencodeFacts, req.effort);
  assertReadOnlySupported(opencodeFacts, req);
  fullAccessArgv(opencodeFacts, req);
  const argv = ["opencode", "run", "--format", "json", "--auto"];
  if (req.model) argv.push("--model", req.model);
  if (req.extraArgs) argv.push(...req.extraArgs);
  argv.push(req.prompt);
  return argv;
}

function parseOpenCodeReplyInner(raw: RawRun): CliReply {
  const failed = processFailure(opencodeFacts, raw, "opencode");
  if (failed) return failed;
  const parsed = parseOpenCodeStream(raw.stdout);
  return {
    ok: true,
    text: parsed.text,
    ...(parsed.sessionId !== undefined ? { sessionId: parsed.sessionId } : {}),
  };
}

function parseOpenCodeReply(raw: RawRun): CliReply {
  return withLimitNotice(parseOpenCodeReplyInner(raw), raw, "opencode");
}

export const opencodeProfile: CliProfile = {
  facts: opencodeFacts,
  buildArgv: buildOpenCodeArgv,
  parseReply: parseOpenCodeReply,
};
