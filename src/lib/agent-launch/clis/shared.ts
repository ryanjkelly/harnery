/**
 * Helpers the five CLI profiles share: the not-found message, the process
 * outcome checks every reply parser runs before it reads the reply, and the
 * effort check. Pure: no I/O.
 */

import { parseLimitNotice } from "../../usage/notice.ts";
import type { CliFacts, CliReply, LaunchRequest, RawRun } from "../types.ts";
import { isUpstreamFailureText, vendorFailureText } from "./failure.ts";

/** One-line "it's missing, here's the fix" message for a CLI. */
export function notFoundMessage(facts: CliFacts): string {
  return `${facts.binary} CLI not found on PATH; install: ${facts.installHint}  then authenticate: ${facts.loginHint}`;
}

/** Refuse an effort the CLI does not offer, before anything launches. */
export function assertEffort(facts: CliFacts, effort: string | undefined): void {
  if (!effort) return;
  if (facts.effortValues.includes(effort)) return;
  const supported = facts.effortValues.length ? facts.effortValues.join(", ") : "none";
  throw new Error(
    `effort ${JSON.stringify(effort)} is not supported by ${facts.id}; supported values: ${supported}`,
  );
}

/** Refuse a full-access launch on a CLI that has no full-access arguments. */
export function fullAccessArgv(facts: CliFacts, req: LaunchRequest): readonly string[] {
  if (!req.fullAccess) return [];
  if (!facts.fullAccessArgv) {
    throw new Error(
      `${facts.id} declares no full-access mode, so a launch on it cannot run without its sandbox`,
    );
  }
  if (req.readOnly) {
    throw new Error(`${facts.id} was asked for full access and read-only at once`);
  }
  return facts.fullAccessArgv;
}

/** Refuse read-only on a CLI whose read-only kind is `none`. */
export function assertReadOnlySupported(facts: CliFacts, req: LaunchRequest): void {
  if (req.readOnly && facts.readOnly === "none") {
    throw new Error(`${facts.id} has no read-only mode, so it cannot run a read-only launch`);
  }
}

/**
 * The process-outcome checks every parser runs first: a timeout, a missing
 * binary, a non-zero exit. Returns the failure reply, or undefined when the
 * process finished cleanly and the parser should read the reply.
 *
 * `label` names the CLI in the timeout message and `exitLabel` in the exit
 * message; the wording matches what the `harn run` spawners always reported.
 */
export function processFailure(
  facts: CliFacts,
  raw: RawRun,
  label: string,
  exitLabel = label,
): CliReply | undefined {
  if (raw.timedOut) {
    return {
      ok: false,
      text: "",
      error: `${label} timed out after ${raw.durationMs}ms and was killed`,
    };
  }
  // The binary was never there (spawned directly, so it surfaces as ENOENT),
  // or a shell reported 127. Same message; only ENOENT is structural, which
  // the caller can read from `raw.spawnErrno`.
  if (raw.spawnErrno === "ENOENT" || raw.exitCode === 127) {
    return { ok: false, text: "", error: notFoundMessage(facts) };
  }
  if (raw.exitCode !== 0) {
    const failureText = vendorFailureText(raw);
    return {
      ok: false,
      text: "",
      error: `${exitLabel} exited ${raw.exitCode}: ${failureText}`,
      ...(isUpstreamFailureText(failureText) ? { upstream: true } : {}),
    };
  }
  return undefined;
}

/**
 * The last JSON object in a CLI's output. Some CLIs print a notice line (or
 * several) before their JSON envelope, so the whole output is tried first,
 * then each line that opens an object from the end, then the text from the
 * last line that opens an object at column 0 (a pretty-printed envelope).
 */
export function lastJsonObject(text: string): Record<string, unknown> | undefined {
  const tryParse = (s: string): Record<string, unknown> | undefined => {
    try {
      const parsed: unknown = JSON.parse(s);
      return parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : undefined;
    } catch {
      return undefined;
    }
  };
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  const whole = tryParse(trimmed);
  if (whole) return whole;
  const lines = trimmed.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = (lines[i] as string).trim();
    if (!line.startsWith("{")) continue;
    const single = tryParse(line);
    if (single) return single;
    if ((lines[i] as string).startsWith("{")) {
      const block = tryParse(lines.slice(i).join("\n"));
      if (block) return block;
    }
  }
  return undefined;
}

/** An exit-0 answer this long is a real reply, never a usage-limit notice. */
const EXIT_ZERO_NOTICE_MAX_CHARS = 400;

/**
 * Attach a usage-limit notice (`lib/usage`) to a reply. A failed reply gets
 * `limit` whenever its output reads as a usage-limit notice. A CLI that
 * prints the notice and still exits 0 (Codex, Cursor Agent) passes
 * `exitZeroNotices`, and its "successful" reply becomes a failure, because the
 * notice is not an answer.
 */
export function withLimitNotice(
  reply: CliReply,
  raw: RawRun,
  label: string,
  exitZeroNotices = false,
): CliReply {
  if (raw.timedOut || raw.spawnErrno === "ENOENT") return reply;
  if (reply.ok && !exitZeroNotices) return reply;
  let text: string;
  if (reply.ok) {
    const answer = reply.text.trim();
    if (answer.length >= EXIT_ZERO_NOTICE_MAX_CHARS) return reply;
    // When a CLI exited 0 with an answer, skip stderr: transcripts written
    // there can quote limit wording from files the agent read.
    text = answer || raw.stderr;
  } else {
    text = [raw.stderr, raw.stdout, raw.outputFileText, reply.error].filter(Boolean).join("\n");
  }
  const limit = parseLimitNotice(text);
  if (!limit) return reply;
  if (!reply.ok) return { ...reply, limit };
  return { ...reply, ok: false, error: `${label} hit a usage limit: ${limit.summary}`, limit };
}
