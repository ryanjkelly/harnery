import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";

import {
  containsFencedPlainStatus,
  textHasPlainStatusHead,
} from "../../agents/render/status-plain.ts";
import { toolResponseMintedSessionName } from "../../agents/session-name-display.ts";

export const ASSISTANT_STATUS_BOX_PREFIX = "┌─ agent-";

/**
 * Scan a CC-style JSONL transcript for the `┌─ agent-` status-box prefix in
 * the most-recent assistant turn. Used by `turn.completed` events to populate
 * `status_box_present`.
 *
 * Cheap by default: caps the read at 256KB tailed from the file, since the
 * status box (if present) is always near the end of the most-recent turn.
 * Phase 2 doesn't try to fight the flush race: if the last assistant block
 * hasn't been written yet at Stop-hook time, status_box_present is `false`
 * and Phase 5 verdict path catches the race via a single retry.
 */
export function scanStatusBoxPresent(transcriptPath: string | undefined): boolean {
  const readablePath = resolveTranscriptPath(transcriptPath);
  if (!readablePath) return false;
  const text = tailText(readablePath);
  if (text === undefined) return false;
  // The box is rendered as a text content block by the assistant; we look
  // for the prefix on any line of the trailing window. The plain style's
  // first line is the equivalent loose signal (ADR 0259).
  return text.includes("┌─ agent-") || textHasPlainStatusHead(text);
}

/**
 * Scan a CC-style JSONL transcript for a needle in ASSISTANT message text
 * blocks only. Used by `turn.completed` to detect the suggested session name in the
 * reply.
 *
 * The row filter is load-bearing: the transcript tail also carries the needle
 * inside `tool_result` rows (the `agents set-task` JSON output) and hook
 * context rows, so a raw `includes()` over the tail — the way the status-box
 * scan works — would false-pass the moment set-task runs. Verified empirically
 * 2026-08-09 against a live transcript.
 *
 * Same 256KB tail window as the other scans; the window's first line may be a
 * truncated JSON row, which the per-line parse guard skips.
 */
export function scanAssistantTextIncludes(
  transcriptPath: string | undefined,
  needle: string,
): boolean {
  if (!needle) return false;
  const readablePath = resolveTranscriptPath(transcriptPath);
  if (!readablePath) return false;
  const text = tailText(readablePath);
  if (!text) return false;
  for (const line of text.split("\n")) {
    // Cheap gate before parsing: most lines don't contain the needle at all.
    if (!line.includes(needle)) continue;
    try {
      const row = JSON.parse(line) as {
        type?: unknown;
        content?: unknown;
        message?: { content?: unknown };
      };
      // Antigravity transcripts record assistant output as `PLANNER_RESPONSE`
      // with a top-level string `content` field.
      if (row.type === "PLANNER_RESPONSE") {
        if (typeof row.content === "string" && row.content.includes(needle)) return true;
        continue;
      }
      if (row.type !== "assistant") continue;
      const content = row.message?.content;
      if (typeof content === "string") {
        if (content.includes(needle)) return true;
        continue;
      }
      if (!Array.isArray(content)) continue;
      for (const block of content) {
        if (typeof block !== "object" || block === null) continue;
        const b = block as { type?: unknown; text?: unknown };
        if (b.type === "text" && typeof b.text === "string" && b.text.includes(needle)) {
          return true;
        }
      }
    } catch {
      // Truncated/partial line (tail-window start or flush race); skip it.
    }
  }
  return false;
}

/**
 * A completed adapter reply is authoritative, including an explicitly empty
 * reply. The transcript fallback includes assistant text only after the newest
 * operator prompt. Tool results and synthetic user rows do not start a turn.
 */
export function scanAssistantStatusBoxPresent(
  transcriptPath: string | undefined,
  lastAssistantMessage: string | undefined,
): boolean {
  if (typeof lastAssistantMessage === "string") {
    return containsFencedStatusBox(lastAssistantMessage);
  }
  const readablePath = resolveTranscriptPath(transcriptPath);
  if (!readablePath) return false;
  const text = tailText(readablePath);
  if (!text) return false;

  let reply = "";
  let previousMessageId: unknown;
  for (const line of text.split("\n")) {
    const row = parseTranscriptRow(line);
    if (!row) continue;
    if (isOperatorPromptRow(row)) {
      reply = "";
      previousMessageId = undefined;
      continue;
    }
    const assistantText = assistantTextFromRow(row);
    if (!assistantText) continue;
    const messageId = objectValue(row.message)?.id;
    const sameMessage = typeof messageId === "string" && messageId === previousMessageId;
    const separator =
      reply && !sameMessage && !reply.endsWith("\n") && !assistantText.startsWith("\n") ? "\n" : "";
    reply += separator + assistantText;
    previousMessageId = messageId;
  }
  // If the prompt fell outside the tail window, every remaining row is still
  // usable current-turn evidence. Do not turn a long turn into a fail-open.
  return containsFencedStatusBox(reply);
}

/**
 * Match line structure, not copied padding or terminal-specific display widths.
 * Either end-of-turn style counts: the box, or the plain style (ADR 0259),
 * each with its own structural check.
 */
function containsFencedStatusBox(text: string): boolean {
  return containsFencedBox(text) || containsFencedPlainStatus(text);
}

function containsFencedBox(text: string): boolean {
  let fence: { marker: string; length: number } | undefined;
  let box: "none" | "header" | "content" | "complete" = "none";
  for (const line of text.split(/\r?\n/)) {
    const fenceLine = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (!fence) {
      if (fenceLine && (fenceLine[1]![0] !== "`" || !fenceLine[2]!.includes("`"))) {
        fence = { marker: fenceLine[1]![0]!, length: fenceLine[1]!.length };
        box = "none";
      }
      continue;
    }
    if (
      fenceLine &&
      fenceLine[1]![0] === fence.marker &&
      fenceLine[1]!.length >= fence.length &&
      fenceLine[2]!.trim().length === 0
    ) {
      if (box === "complete") return true;
      fence = undefined;
      box = "none";
      continue;
    }
    if (box === "complete") continue;
    const value = line.trimStart();
    if (value.startsWith(ASSISTANT_STATUS_BOX_PREFIX)) {
      box = "header";
    } else if ((box === "header" || box === "content") && value.startsWith("│")) {
      box = "content";
    } else if (box === "content" && value.startsWith("└")) {
      box = "complete";
    } else {
      box = "none";
    }
  }
  return false;
}

function isOperatorPromptRow(row: Record<string, unknown>): boolean {
  if (row.type === "USER_INPUT") return true;
  if (row.type === "event_msg") {
    return objectValue(row.payload)?.type === "user_message";
  }
  if (row.type === "response_item") {
    const payload = objectValue(row.payload);
    return payload?.type === "message" && payload.role === "user";
  }
  if (row.type !== "user") return false;
  if (
    row.isMeta === true ||
    row.isCompactSummary === true ||
    row.isVisibleInTranscriptOnly === true ||
    row.promptSource === "system" ||
    row.turnOrigin === "task_notification" ||
    objectValue(row.origin)?.kind === "task-notification" ||
    row.toolUseResult !== undefined ||
    row.sourceToolAssistantUUID !== undefined
  ) {
    return false;
  }
  const content = objectValue(row.message)?.content;
  if (
    Array.isArray(content) &&
    content.some((block) => objectValue(block)?.type === "tool_result")
  ) {
    return false;
  }
  const prompt = textFromContent(content).trimStart();
  // Older notification rows lack origin metadata but keep this native wrapper.
  if (prompt.startsWith("<task-notification>")) return false;
  return typeof content === "string" || (Array.isArray(content) && content.length > 0);
}

/** A handoff older than this no longer defers Stop, so a lost notification cannot disable the ritual. */
export const BACKGROUND_HANDOFF_MAX_AGE_MS = 30 * 60 * 1000;

/**
 * Claude Code interleaves request-capture rows of several hundred KB each, so
 * the 256KB status-box window can lose a handoff written a minute earlier.
 */
const BACKGROUND_HANDOFF_TAIL_BYTES = 8 * 1024 * 1024;

/**
 * Claude Code background tasks it moved off the foreground on its own (to
 * deliver a mid-command user message) that have not yet posted a
 * `<task-notification>`. Only the structured `toolUseResult` fields written by
 * Claude Code open a handoff; the agent cannot forge them through tool output.
 * Any later notification text naming the task closes it, so a spoofed
 * notification can only make Stop stricter. A command the agent chose to
 * background (`run_in_background`) or a Monitor opens nothing.
 */
export function scanPendingBackgroundHandoffs(
  transcriptPath: string | undefined,
  nowMs: number = Date.now(),
): string[] {
  const readablePath = resolveTranscriptPath(transcriptPath);
  if (!readablePath) return [];
  let size: number;
  try {
    size = statSync(readablePath).size;
  } catch {
    return [];
  }
  const text = readRange(readablePath, Math.max(0, size - BACKGROUND_HANDOFF_TAIL_BYTES), size);
  if (!text) return [];
  const opened = new Map<string, number>();
  for (const line of text.split("\n")) {
    // Request-capture rows echo the same text; the row-type check below keeps
    // only Claude Code's own top-level tool-result rows.
    if (line.includes("backgroundedToDeliverMessage")) {
      const row = parseTranscriptRow(line);
      const result = row?.toolUseResult as
        | { backgroundTaskId?: unknown; backgroundedToDeliverMessage?: unknown }
        | undefined;
      if (
        row?.type === "user" &&
        result?.backgroundedToDeliverMessage === true &&
        typeof result.backgroundTaskId === "string" &&
        result.backgroundTaskId
      ) {
        opened.set(result.backgroundTaskId, Date.parse(String(row.timestamp)));
      }
    }
    if (line.includes("task-notification")) {
      for (const match of line.matchAll(/<task-id>([^<]+)<\/task-id>/g)) {
        opened.delete(match[1]!);
      }
    }
  }
  return [...opened]
    .filter(([, at]) => Number.isFinite(at) && nowMs - at <= BACKGROUND_HANDOFF_MAX_AGE_MS)
    .map(([id]) => id);
}

/** Most recent user-visible assistant text across Claude Code and Codex JSONL. */
export function scanLatestAssistantText(transcriptPath: string | undefined): string | undefined {
  const readablePath = resolveTranscriptPath(transcriptPath);
  if (!readablePath) return undefined;
  const text = tailText(readablePath);
  if (!text) return undefined;
  const lines = text.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const row = parseTranscriptRow(lines[i]);
    if (!row) continue;
    const assistantText = assistantTextFromRow(row);
    // Claude Code appends the current tool_use-only assistant row before
    // PreToolUse fires. Skip rows with no user-visible text so the immediately
    // preceding fenced block remains discoverable.
    if (assistantText !== null && assistantText.trim().length > 0) return assistantText;
  }
  return undefined;
}

/**
 * Verify that the first assistant message after the set-task result begins
 * with the exact session-name block. This is the Stop-time fallback for a
 * correctly displayed name followed by no further tool call. A name printed
 * after later work does not pass.
 */
export function scanSessionNameDisplayedImmediately(
  transcriptPath: string | undefined,
  name: string,
  startsWithBlock: (text: string, expectedName: string) => boolean,
): boolean {
  return (
    inspectSessionNameDisplayImmediately(transcriptPath, name, startsWithBlock).state === "present"
  );
}

export type SessionNameDisplayInspection =
  | { state: "present" }
  | { state: "absent" }
  | {
      state: "unavailable";
      reason: "missing_transcript" | "transcript_not_ready" | "transcript_parse_error";
    };

/**
 * Inspect the ordered post-mint reply without conflating a malformed display
 * with an unreadable transcript. PreToolUse can enforce the former, while the
 * latter must remain an honest unsupported observation instead of deadlocking
 * every tool behind evidence the adapter has not persisted yet.
 */
export function inspectSessionNameDisplayImmediately(
  transcriptPath: string | undefined,
  name: string,
  startsWithBlock: (text: string, expectedName: string) => boolean,
): SessionNameDisplayInspection {
  if (!name) return { state: "absent" };
  const readablePath = resolveTranscriptPath(transcriptPath);
  if (!readablePath) return { state: "unavailable", reason: "missing_transcript" };
  const text = tailText(readablePath);
  if (!text) return { state: "unavailable", reason: "transcript_not_ready" };
  let sawMintResult = false;
  let awaitingReply = false;
  let sawParseError = false;
  let missedReplyAtToolBoundary = false;
  for (const line of text.split("\n")) {
    const row = parseTranscriptRow(line);
    if (!row) {
      if (line.trim()) {
        sawParseError = true;
        // A corrupt row inside the evidence window could be the display.
        // Never turn lost evidence into a negative observation.
        if (awaitingReply) return { state: "unavailable", reason: "transcript_parse_error" };
      }
      continue;
    }
    if (toolResponseMintedSessionName(row, name)) {
      sawMintResult = true;
      awaitingReply = true;
      missedReplyAtToolBoundary = false;
      continue;
    }
    if (!awaitingReply) continue;
    const assistantText = assistantTextFromRow(row);
    if (!assistantText?.trim() && rowContainsAssistantToolCall(row)) {
      missedReplyAtToolBoundary = true;
    }
    // Claude Code streams thinking, text, and tool_use as separate rows with
    // the same message id. Only visible text can satisfy or violate the
    // display contract; an empty extraction is not a mismatching reply.
    if (assistantText !== null && assistantText.trim().length > 0) {
      if (startsWithBlock(assistantText, name)) return { state: "present" };
      awaitingReply = false;
    }
  }
  // Some adapter transcripts persist assistant messages and tool requests but
  // omit tool-result rows entirely. A readable file with no mint result cannot
  // establish the ordered verification boundary, so it is unavailable evidence
  // rather than proof that the agent displayed the title incorrectly. Only a
  // transcript that contains the mint followed by a non-matching assistant
  // reply can safely deny the next tool.
  if (!sawMintResult || awaitingReply || missedReplyAtToolBoundary) {
    return {
      state: "unavailable",
      reason: !sawMintResult && sawParseError ? "transcript_parse_error" : "transcript_not_ready",
    };
  }
  return { state: "absent" };
}

function rowContainsAssistantToolCall(row: Record<string, unknown>): boolean {
  if (row.type === "assistant") {
    const content = objectValue(row.message)?.content;
    return (
      Array.isArray(content) && content.some((block) => objectValue(block)?.type === "tool_use")
    );
  }
  if (row.type === "PLANNER_RESPONSE") {
    return Array.isArray(row.tool_calls) && row.tool_calls.length > 0;
  }
  if (row.type === "response_item") {
    const type = objectValue(row.payload)?.type;
    return type === "function_call" || type === "custom_tool_call";
  }
  return false;
}

/**
 * Resolve a transcript path at the adapter boundary. Windows-native Codex can
 * send `C:\...` while the managed hook executes inside WSL, where the same
 * file is mounted at `/mnt/c/...`.
 */
export function transcriptPathCandidates(transcriptPath: string | undefined): string[] {
  if (!transcriptPath) return [];
  const candidates = [transcriptPath];
  const windowsDrive = /^([A-Za-z]):[\\/](.*)$/.exec(transcriptPath);
  if (windowsDrive) {
    candidates.push(
      `/mnt/${windowsDrive[1]!.toLowerCase()}/${windowsDrive[2]!.replaceAll("\\", "/")}`,
    );
  }
  return [...new Set(candidates)];
}

function resolveTranscriptPath(transcriptPath: string | undefined): string | undefined {
  return transcriptPathCandidates(transcriptPath).find((candidate) => existsSync(candidate));
}

function parseTranscriptRow(line: string | undefined): Record<string, unknown> | null {
  if (!line?.trim()) return null;
  try {
    const row = JSON.parse(line) as unknown;
    return typeof row === "object" && row !== null ? (row as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** null means this row is not an assistant message; an empty string is one with no text. */
function assistantTextFromRow(row: Record<string, unknown>): string | null {
  if (row.type === "assistant") {
    const message = objectValue(row.message);
    return textFromContent(message?.content);
  }

  if (row.type === "PLANNER_RESPONSE") {
    return typeof row.content === "string" ? row.content : "";
  }

  if (row.type === "response_item") {
    const payload = objectValue(row.payload);
    if (payload?.type !== "message" || payload.role !== "assistant") return null;
    return textFromContent(payload.content);
  }

  if (row.type === "event_msg") {
    const payload = objectValue(row.payload);
    if (payload?.type !== "agent_message") return null;
    return typeof payload.message === "string" ? payload.message : "";
  }

  return null;
}

function objectValue(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : null;
}

function textFromContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    const value = objectValue(block);
    if (!value) continue;
    if ((value.type === "text" || value.type === "output_text") && typeof value.text === "string") {
      parts.push(value.text);
    }
  }
  return parts.join("\n");
}

/** Runtime identity read from one transcript row: the model plus the tuning
 * values that row reported alongside it. */
export interface TranscriptRuntimeScan {
  model: string;
  /** CC stamps the effective effort level on each assistant row; absent when
   * the model has no effort dial (verified: haiku rows omit it entirely). */
  effort?: string;
  /** CC reports the response speed tier inside `message.usage`. */
  speed?: string;
}

/**
 * Resolve the agent's runtime identity from a CC-style JSONL transcript by
 * reading the most-recent assistant row. Claude Code's SessionStart payload
 * omits `model` and `effort` (Codex + Cursor supply model directly), so this
 * is the fallback that lets `session.started` / `turn.completed` populate
 * model and tuning once the transcript has at least one assistant turn.
 *
 * Model, effort, and speed are read from the SAME row, never independently:
 * effort varies with model inside one transcript (a mid-session model swap
 * changes both), so pairing the newest model with a separately scanned newest
 * effort can mislabel the session.
 *
 * Tail-reads the same 256KB window as the status-box scan and walks lines from
 * the end, returning the first row with a real model id. Synthetic
 * placeholders (`<synthetic>`) and empty values are skipped. Returns undefined
 * when the transcript is missing/empty (e.g. a fresh session's first
 * SessionStart).
 */
export function scanTranscriptRuntime(
  transcriptPath: string | undefined,
): TranscriptRuntimeScan | undefined {
  const readablePath = resolveTranscriptPath(transcriptPath);
  if (!readablePath) return undefined;
  const text = tailText(readablePath);
  if (!text) return undefined;
  const lines = text.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]?.trim();
    if (!line?.includes('"model"')) continue;
    try {
      const obj = JSON.parse(line) as {
        effort?: unknown;
        message?: { model?: unknown; usage?: { speed?: unknown } };
        model?: unknown;
      };
      const model = obj.message?.model ?? obj.model;
      if (typeof model === "string" && model.length > 0 && !model.startsWith("<")) {
        const effort = obj.effort;
        const speed = obj.message?.usage?.speed;
        return {
          model,
          ...(typeof effort === "string" && effort.length > 0 ? { effort } : {}),
          ...(typeof speed === "string" && speed.length > 0 ? { speed } : {}),
        };
      }
    } catch {
      // Partial/truncated first line of the tail window; skip it.
    }
  }
  return undefined;
}

const SESSION_FILE_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.jsonl$/i;
/** Skip absurdly large transcripts rather than buffering them. */
const FORK_SCAN_MAX_BYTES = 128 * 1024 * 1024;
/** How many message uuids to sample across the fork's copied prefix. */
const FORK_SAMPLE_SIZE = 24;

/** Tail window scanned for inherited rows; a fork's own rows are few when the
 * scan runs (session start or the first tool call), so the copied history ends
 * well inside it. */
const INHERITED_TAIL_BYTES = 4 * 1024 * 1024;
const INHERITED_HEAD_BYTES = 64 * 1024;
const SESSION_ID_FIELD_RE =
  /"sessionId":"([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})"/gi;

/**
 * Detect inherited history from row session ids: the session whose rows were
 * copied into this transcript, or undefined when every row is this session's.
 *
 * Empirical basis (verified 2026-10-07, Claude Code 2.1.283): the desktop
 * app's "Fork from here" copies the parent's rows into the fork's transcript
 * WITHOUT rewriting their `sessionId`, so the fork's file opens with thousands
 * of rows stamped with the parent's id. The CLI `--fork-session` path rewrites
 * the ids instead and is covered by {@link detectForkParent}.
 *
 * When the history is itself several generations deep, the LAST foreign row is
 * the nearest ancestor, so the tail is scanned first. Whether the foreign
 * session is a fork parent or a dead predecessor (a continuation) is the
 * caller's call. Fail-soft: never throws, undefined on any read problem.
 */
export function detectInheritedSessionParent(
  transcriptPath: string | undefined,
  sessionId: string,
): string | undefined {
  try {
    const readablePath = resolveTranscriptPath(transcriptPath);
    if (!readablePath || !sessionId) return undefined;
    const size = statSync(readablePath).size;
    const fromTail = lastForeignSessionId(
      readRange(readablePath, Math.max(0, size - INHERITED_TAIL_BYTES), size),
      sessionId,
    );
    if (fromTail || size <= INHERITED_TAIL_BYTES) return fromTail;
    return lastForeignSessionId(
      readRange(readablePath, 0, Math.min(size, INHERITED_HEAD_BYTES)),
      sessionId,
    );
  } catch {
    return undefined;
  }
}

function lastForeignSessionId(text: string | undefined, sessionId: string): string | undefined {
  if (!text) return undefined;
  const own = sessionId.toLowerCase();
  const lines = text.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!;
    if (!line.includes('"sessionId":"')) continue;
    let foreign = false;
    for (const m of line.matchAll(SESSION_ID_FIELD_RE)) {
      if (m[1]!.toLowerCase() !== own) foreign = true;
    }
    if (!foreign) continue;
    // Confirm on the parsed row: a nested object can carry another session's
    // id, but only the row's own top-level field says whose row it is. A
    // partial line at a window edge fails to parse and is skipped.
    try {
      const row = JSON.parse(line) as { sessionId?: unknown };
      if (typeof row.sessionId === "string" && row.sessionId.toLowerCase() !== own) {
        return row.sessionId;
      }
    } catch {
      /* torn line */
    }
  }
  return undefined;
}

function readRange(path: string, start: number, end: number): string | undefined {
  try {
    const fs = require("node:fs") as typeof import("node:fs");
    const fd = fs.openSync(path, "r");
    try {
      const buf = Buffer.alloc(Math.max(0, end - start));
      fs.readSync(fd, buf, 0, buf.length, start);
      return buf.toString("utf8");
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return undefined;
  }
}

/**
 * Detect the parent session of a forked CC conversation from its transcript.
 *
 * Empirical basis (verified 2026-08-05 against `claude --resume <id>
 * --fork-session`): the fork copies the parent's rows into a new
 * `<new-session-id>.jsonl`, rewriting every row's `sessionId` to the new id
 * but PRESERVING each copied message row's `uuid`. So a sibling transcript in
 * the same project directory that contains the fork's message uuids is an
 * ancestor of the fork.
 *
 * Ancestor vs. parent: a grandparent (when the parent was itself a fork)
 * shares the fork's early uuids too, but only the true parent contains the
 * whole copied prefix. At detection time the fork's transcript is almost
 * entirely copied prefix, so uuids sampled across the whole file separate the
 * two: score candidates by containment, highest wins.
 *
 * Sibling forks force a second rule: a PRIOR fork of the same parent also
 * contains the whole copied prefix, so it ties the true parent on score. The
 * sibling additionally carries its own post-fork turns, which the parent
 * lacks, so among tied scores the MINIMAL container (fewest message rows)
 * wins. A wrong pick under this rule stays within the ancestry (grandparent
 * at worst); a recency tie-break can name a non-ancestor sibling (observed
 * 2026-08-05 with two probes forked off one parent).
 *
 * Fail-soft by design: any read error, an unflushed transcript, or no
 * qualifying sibling returns undefined, which downgrades the caller to the
 * no-lineage behavior. Never throws.
 */
export function detectForkParent(
  transcriptPath: string | undefined,
  sessionId: string,
): string | undefined {
  try {
    if (!sessionId) return undefined;
    const readablePath = resolveTranscriptPath(transcriptPath);
    if (!readablePath) return undefined;
    if (statSync(readablePath).size > FORK_SCAN_MAX_BYTES) return undefined;
    const own = readFileSync(readablePath, "utf8");
    const uuids = messageUuids(own);
    if (uuids.length === 0) return undefined;
    const sample = sampleEvenly(uuids, FORK_SAMPLE_SIZE);

    const dir = dirname(readablePath);
    const ownFile = basename(readablePath);
    let best: { id: string; score: number; rows: number; mtimeMs: number } | null = null;
    for (const file of readdirSync(dir)) {
      if (file === ownFile || !SESSION_FILE_RE.test(file)) continue;
      const candidateId = file.slice(0, -".jsonl".length);
      if (candidateId === sessionId) continue;
      const path = join(dir, file);
      let stat: ReturnType<typeof statSync>;
      try {
        stat = statSync(path);
      } catch {
        continue;
      }
      if (stat.size > FORK_SCAN_MAX_BYTES) continue;
      let text: string;
      try {
        text = readFileSync(path, "utf8");
      } catch {
        continue;
      }
      // Cheap gate before scoring: an ancestor must contain the fork's first
      // copied message uuid (the copy always starts at the beginning).
      if (!text.includes(sample[0]!)) continue;
      let score = 0;
      for (const u of sample) if (text.includes(u)) score++;
      if (score < Math.max(1, Math.ceil(sample.length / 2))) continue;
      const rows = messageUuids(text).length;
      const wins =
        !best ||
        score > best.score ||
        (score === best.score &&
          (rows < best.rows || (rows === best.rows && stat.mtimeMs < best.mtimeMs)));
      if (wins) best = { id: candidateId, score, rows, mtimeMs: stat.mtimeMs };
    }
    return best?.id;
  } catch {
    return undefined;
  }
}

/** Message-row uuids (user/assistant rows only), in file order. */
function messageUuids(text: string): string[] {
  const out: string[] = [];
  for (const line of text.split("\n")) {
    if (!line.includes('"uuid"')) continue;
    try {
      const row = JSON.parse(line) as { type?: unknown; uuid?: unknown };
      if (row.type !== "user" && row.type !== "assistant") continue;
      if (typeof row.uuid === "string" && row.uuid.length > 0) out.push(row.uuid);
    } catch {
      // Truncated/partial line (flush race); skip it.
    }
  }
  return out;
}

/** Up to <n> items spread evenly across the list, always including the first. */
function sampleEvenly(items: string[], n: number): string[] {
  if (items.length <= n) return items;
  const out: string[] = [];
  const step = items.length / n;
  for (let i = 0; i < n; i++) out.push(items[Math.floor(i * step)]!);
  return out;
}

/** Tail-read up to 256KB from the end of a file as UTF-8, or undefined on error. */
function tailText(path: string): string | undefined {
  try {
    const size = statSync(path).size;
    const start = Math.max(0, size - 256 * 1024);
    const fd = require("node:fs").openSync(path, "r");
    const buf = Buffer.alloc(size - start);
    require("node:fs").readSync(fd, buf, 0, buf.length, start);
    require("node:fs").closeSync(fd);
    return buf.toString("utf8");
  } catch {
    return undefined;
  }
}
