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
 * - Each finished step prints a `step_finish` line with that step's cost. The
 *   sum is the observed step cost of this session, not a billed total: helper
 *   sessions, titles and compaction are not in the stream.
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
  // 2.3.2 sets OPENCODE_SESSION_ID in every tool shell. Older versions do not,
  // so a command run there cannot prove which session it belongs to.
  minimumVersion: "2.3.2",
  apiKeyEnv: "OPENCODE_API_KEY",
  effortValues: [],
  readOnly: "none",
};

interface OpenCodeStreamPart {
  type?: string;
  sessionID?: string;
  part?: { id?: string; messageID?: string; type?: string; text?: string; cost?: unknown };
}

/**
 * Parse the NDJSON stream into the final answer text, the session id and the
 * observed step cost. Non-JSON lines are skipped, and the text is the ordered
 * concatenation of every `text` part so a multi-part answer is preserved.
 *
 * Each step has its own assistant message, and a step can be printed twice
 * (from the live event and again when the run reconciles), so a step counts
 * once per session and message, at the largest cost seen. OpenCode prints 0
 * both for a free model and for one with no known price, so a run whose steps
 * are all 0 leaves `costUsd` absent: unknown, not free.
 */
export function parseOpenCodeStream(stdout: string): {
  text: string;
  sessionId?: string;
  costUsd?: number;
} {
  let sessionId: string | undefined;
  const chunks: string[] = [];
  const stepCosts = new Map<string, number>();
  for (const [index, line] of stdout.split("\n").entries()) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let parsed: OpenCodeStreamPart | null;
    try {
      parsed = JSON.parse(trimmed) as OpenCodeStreamPart | null;
    } catch {
      continue;
    }
    if (!parsed || typeof parsed !== "object") continue;
    if (!sessionId && typeof parsed.sessionID === "string" && parsed.sessionID.length > 0) {
      sessionId = parsed.sessionID;
    }
    if (parsed.type === "text" && typeof parsed.part?.text === "string") {
      chunks.push(parsed.part.text);
    }
    if (parsed.type === "step_finish") {
      const cost = parsed.part?.cost;
      if (typeof cost !== "number" || !Number.isFinite(cost) || cost < 0) continue;
      const step = parsed.part?.messageID ?? parsed.part?.id ?? `line ${index}`;
      const key = `${parsed.sessionID ?? ""}\0${step}`;
      stepCosts.set(key, Math.max(stepCosts.get(key) ?? 0, cost));
    }
  }
  let costUsd = 0;
  for (const cost of stepCosts.values()) costUsd += cost;
  return {
    text: chunks.join("").trim(),
    sessionId,
    ...(costUsd > 0 ? { costUsd } : {}),
  };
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
  const parsed = parseOpenCodeStream(raw.stdout);
  const cost = parsed.costUsd !== undefined ? { costUsd: parsed.costUsd } : {};
  const failed = processFailure(opencodeFacts, raw, "opencode");
  // A run that failed or timed out still spent what its finished steps report.
  if (failed) return { ...failed, ...cost };
  return {
    ok: true,
    text: parsed.text,
    ...(parsed.sessionId !== undefined ? { sessionId: parsed.sessionId } : {}),
    ...cost,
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
