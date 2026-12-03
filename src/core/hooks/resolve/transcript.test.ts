import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeDir } from "../../../../tests/helpers/remove-dir.ts";
import { assistantTextStartsWithSessionNameBlock } from "../../agents/session-name-display.ts";
import {
  detectForkParent,
  detectInheritedSessionParent,
  inspectSessionNameDisplayImmediately,
  scanAssistantStatusBoxPresent,
  scanAssistantTextIncludes,
  scanLatestAssistantText,
  scanPendingBackgroundHandoffs,
  scanSessionNameDisplayedImmediately,
  scanTranscriptRuntime,
  transcriptPathCandidates,
} from "./transcript.ts";

describe("scanAssistantTextIncludes", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "harn-transcript-"));
  });
  afterEach(() => {
    removeDir(dir);
  });

  function writeTranscript(lines: (object | string)[]): string {
    const p = join(dir, "transcript.jsonl");
    writeFileSync(
      p,
      `${lines.map((l) => (typeof l === "string" ? l : JSON.stringify(l))).join("\n")}\n`,
    );
    return p;
  }

  const NAME = "Agent Maya - Auth refactor";

  test("matches the needle in an assistant text block", () => {
    const p = writeTranscript([
      {
        type: "assistant",
        message: { content: [{ type: "text", text: `\`\`\`\n${NAME}\n\`\`\`` }] },
      },
    ]);
    expect(scanAssistantTextIncludes(p, NAME)).toBe(true);
  });

  test("matches Antigravity PLANNER_RESPONSE content and resets turns on USER_INPUT", () => {
    const p = writeTranscript([
      { type: "USER_INPUT", content: "first prompt" },
      {
        type: "PLANNER_RESPONSE",
        content: `\`\`\`\n${NAME}\n\`\`\`\n\n\`\`\`text\n┌─ agent-Maya ─┐\n│ task fixture │\n└──────────────┘\n\`\`\``,
      },
    ]);
    expect(scanAssistantTextIncludes(p, NAME)).toBe(true);
    expect(scanAssistantStatusBoxPresent(p, undefined)).toBe(true);

    const nextTurn = writeTranscript([
      { type: "USER_INPUT", content: "first prompt" },
      {
        type: "PLANNER_RESPONSE",
        content: "```text\n┌─ agent-Maya ─┐\n│ task fixture │\n└──────────────┘\n```",
      },
      { type: "USER_INPUT", content: "second prompt" },
      { type: "PLANNER_RESPONSE", content: "All done without a status box." },
    ]);
    expect(scanAssistantStatusBoxPresent(nextTurn, undefined)).toBe(false);
  });

  test("matches a plain-string assistant content", () => {
    const p = writeTranscript([{ type: "assistant", message: { content: `top\n${NAME}\nrest` } }]);
    expect(scanAssistantTextIncludes(p, NAME)).toBe(true);
  });

  test("does NOT match the needle inside a tool_result row", () => {
    // Load-bearing: the set-task JSON output lands in a tool_result row of the
    // same tail window, so a raw includes() would false-pass the moment
    // set-task runs (verified against a live CC transcript, 2026-08-09).
    const p = writeTranscript([
      {
        type: "user",
        message: {
          content: [
            {
              type: "tool_result",
              content: `{"first_of_session":true,"suggested_session_name":"${NAME}"}`,
            },
          ],
        },
      },
    ]);
    expect(scanAssistantTextIncludes(p, NAME)).toBe(false);
  });

  test("does NOT match inside non-text assistant blocks (tool_use input)", () => {
    const p = writeTranscript([
      {
        type: "assistant",
        message: {
          content: [{ type: "tool_use", input: { command: `echo "${NAME}"` } }],
        },
      },
    ]);
    expect(scanAssistantTextIncludes(p, NAME)).toBe(false);
  });

  test("survives a truncated first line (tail-window start)", () => {
    const p = writeTranscript([
      `"message":{"content":[{"type":"text","text":"${NAME}"}]}}`, // torn row
      { type: "assistant", message: { content: [{ type: "text", text: NAME }] } },
    ]);
    expect(scanAssistantTextIncludes(p, NAME)).toBe(true);
  });

  test("returns false for missing path or empty needle", () => {
    expect(scanAssistantTextIncludes(undefined, NAME)).toBe(false);
    expect(scanAssistantTextIncludes(join(dir, "nope.jsonl"), NAME)).toBe(false);
    const p = writeTranscript([
      { type: "assistant", message: { content: [{ type: "text", text: NAME }] } },
    ]);
    expect(scanAssistantTextIncludes(p, "")).toBe(false);
  });

  test("the shared strict status-box helper accepts assistant text and rejects tool results", () => {
    const toolResultOnly = writeTranscript([
      {
        type: "user",
        message: {
          content: [{ type: "tool_result", content: "┌─ agent-Maya status" }],
        },
      },
    ]);
    expect(scanAssistantStatusBoxPresent(toolResultOnly, undefined)).toBe(false);
    expect(
      scanAssistantStatusBoxPresent(
        toolResultOnly,
        "```\n┌─ agent-Maya ─┐\n│ task fixture │\n└──────────────┘\n```",
      ),
    ).toBe(true);
  });
});

describe("current-turn status-box detection", () => {
  let dir: string;
  const BOX = "```text\n┌─ agent-Maya ─┐\n│ task fixture │\n└──────────────┘\n```";
  const assistant = (text: string, id?: string) => ({
    type: "assistant",
    message: { ...(id ? { id } : {}), role: "assistant", content: [{ type: "text", text }] },
  });
  const prompt = (content: unknown) => ({ type: "user", message: { role: "user", content } });

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "harn-status-transcript-"));
  });
  afterEach(() => {
    removeDir(dir);
  });

  function write(rows: (object | string)[]): string {
    const path = join(dir, "transcript.jsonl");
    writeFileSync(
      path,
      `${rows.map((row) => (typeof row === "string" ? row : JSON.stringify(row))).join("\n")}\n`,
    );
    return path;
  }

  test("the supplied completed reply overrides transcript evidence, including an empty reply", () => {
    const path = write([prompt("Earlier prompt"), assistant(BOX)]);
    expect(scanAssistantStatusBoxPresent(path, "Current reply without a box.")).toBe(false);
    expect(scanAssistantStatusBoxPresent(path, "")).toBe(false);
    expect(scanAssistantStatusBoxPresent(undefined, BOX)).toBe(true);
  });

  test("a pasted plain status is accepted with the same structural strictness", () => {
    const plain =
      "◇ Maya · working on: fixture · still in progress\nNo other agents are active · 9:41 AM CDT";
    expect(scanAssistantStatusBoxPresent(undefined, `Done.\n\n\`\`\`\n${plain}\n\`\`\``)).toBe(
      true,
    );
    expect(scanAssistantStatusBoxPresent(undefined, plain)).toBe(false);
    const toolResultOnly = write([
      prompt("Prompt"),
      {
        type: "user",
        message: { role: "user", content: [{ type: "tool_result", content: plain }] },
      },
    ]);
    expect(scanAssistantStatusBoxPresent(toolResultOnly, undefined)).toBe(false);
    const pasted = write([prompt("Prompt"), assistant(`\`\`\`text\n${plain}\n\`\`\``)]);
    expect(scanAssistantStatusBoxPresent(pasted, undefined)).toBe(true);
  });

  test("a new string or text-block operator prompt discards the earlier box", () => {
    for (const content of ["Next prompt", [{ type: "text", text: "Next prompt" }]]) {
      const path = write([
        prompt("Earlier prompt"),
        assistant(BOX),
        prompt(content),
        assistant("Current reply without a box."),
      ]);
      expect(scanAssistantStatusBoxPresent(path, undefined)).toBe(false);
    }
  });

  test("an image-only operator prompt also starts a new turn", () => {
    const path = write([
      prompt("Earlier prompt"),
      assistant(BOX),
      prompt([{ type: "image", source: { type: "base64", media_type: "image/png", data: "" } }]),
      assistant("Current reply without a box."),
    ]);
    expect(scanAssistantStatusBoxPresent(path, undefined)).toBe(false);
  });

  test("native synthetic-user shapes preserve the original turn's evidence", () => {
    // Row types, flags, origin labels, and block types were checked against
    // native transcripts. Message bodies and identifiers are synthetic.
    const syntheticRows = [
      {
        ...prompt([{ type: "tool_result", tool_use_id: "tool_fixture", content: "Done" }]),
        sourceToolAssistantUUID: "assistant-fixture",
        toolUseResult: { stdout: "Done" },
      },
      { ...prompt([{ type: "text", text: "Hook context" }]), isMeta: true, turnCompanion: true },
      { ...prompt("Stop hook feedback:\nContinue the turn."), isMeta: true },
      {
        ...prompt("Compacted context"),
        isCompactSummary: true,
        isVisibleInTranscriptOnly: true,
      },
      {
        ...prompt("<task-notification>\n<task-id>fixture</task-id>\n</task-notification>"),
        origin: { kind: "task-notification", producer: "fixture", runId: "fixture" },
        promptSource: "system",
        turnOrigin: "task_notification",
        queueSkipAttachments: true,
      },
    ];
    for (const row of syntheticRows) {
      const path = write([
        prompt("Current prompt"),
        assistant(BOX),
        row,
        assistant("Continuation."),
      ]);
      expect(scanAssistantStatusBoxPresent(path, undefined)).toBe(true);
    }
  });

  test("legacy tool results and task notifications do not create operator boundaries", () => {
    const path = write([
      prompt("Current prompt"),
      assistant(BOX),
      prompt([{ type: "tool_result", content: "Output" }]),
      prompt("<task-notification>Completed</task-notification>"),
      assistant("Continuation."),
    ]);
    expect(scanAssistantStatusBoxPresent(path, undefined)).toBe(true);
  });

  test("tool results, thinking, and tool arguments cannot supply a box", () => {
    const path = write([
      prompt("Current prompt"),
      prompt([{ type: "tool_result", content: BOX }]),
      {
        type: "assistant",
        message: {
          content: [
            { type: "thinking", thinking: BOX },
            { type: "tool_use", name: "Bash", input: { command: BOX } },
          ],
        },
      },
    ]);
    expect(scanAssistantStatusBoxPresent(path, undefined)).toBe(false);
  });

  test("a tail with no prompt row remains current-turn evidence", () => {
    expect(scanAssistantStatusBoxPresent(write([assistant(BOX)]), undefined)).toBe(true);
    expect(scanAssistantStatusBoxPresent(write([assistant("No box here.")]), undefined)).toBe(
      false,
    );
  });

  test("joins split assistant text from one message and successive assistant messages", () => {
    const halfway = BOX.indexOf("nt-Maya");
    const sameMessage = write([
      prompt("Current prompt"),
      assistant(BOX.slice(0, halfway), "streamed-message"),
      assistant(BOX.slice(halfway), "streamed-message"),
    ]);
    expect(scanAssistantStatusBoxPresent(sameMessage, undefined)).toBe(true);
    const lineBreak = BOX.indexOf("│");
    const successiveMessages = write([
      prompt("Current prompt"),
      assistant(BOX.slice(0, lineBreak), "first-message"),
      assistant(BOX.slice(lineBreak), "second-message"),
    ]);
    expect(scanAssistantStatusBoxPresent(successiveMessages, undefined)).toBe(true);
  });

  test("requires a complete fenced line structure rather than a quoted marker", () => {
    for (const text of [
      "The detector searches for ┌─ agent- in a reply.",
      "```\n┌─ agent-Maya status\n```",
      "┌─ agent-Maya ─┐\n│ task fixture │\n└──────────────┘",
      "```\n┌─ agent-Maya ─┐\n│ task fixture │\n```",
      "```\n┌─ agent-Maya ─┐\n│ task fixture │\n└──────────────┘",
      "```\n┌─ agent-Maya ─┐\n└──────────────┘\n```",
      "```invalid`info\n┌─ agent-Maya ─┐\n│ task fixture │\n└──────────────┘\n```",
    ]) {
      expect(scanAssistantStatusBoxPresent(undefined, text)).toBe(false);
    }
  });

  test("does not enforce names, copied padding, or display widths", () => {
    const text = "```\n┌─ agent-Renamed ─┐\n│ task 审查 │\n└──┘\n```";
    expect(scanAssistantStatusBoxPresent(undefined, text)).toBe(true);
  });

  test("handles CRLF and matching Markdown fence lengths", () => {
    expect(scanAssistantStatusBoxPresent(undefined, BOX.replaceAll("\n", "\r\n"))).toBe(true);
    expect(scanAssistantStatusBoxPresent(undefined, BOX.replaceAll("```", "~~~"))).toBe(true);
    expect(scanAssistantStatusBoxPresent(undefined, BOX.replace("```text", "````text"))).toBe(
      false,
    );
    expect(scanAssistantStatusBoxPresent(undefined, BOX.replaceAll("```", "````"))).toBe(true);
  });

  test("survives a UTF-8 tail boundary without treating a torn JSON row as evidence", () => {
    const path = write([
      prompt("The prompt will be outside the tail window."),
      { type: "progress", payload: "🌲".repeat(100_000) },
      assistant(BOX),
    ]);
    expect(scanAssistantStatusBoxPresent(path, undefined)).toBe(true);
  });

  test("a partially flushed current reply cannot borrow a previous turn's box", () => {
    const path = write([
      prompt("Earlier prompt"),
      assistant(BOX),
      prompt("Current prompt"),
      '{"type":"assistant","message":{"content":[{"type":"text","text":"```\\n┌─ agent-',
    ]);
    expect(scanAssistantStatusBoxPresent(path, undefined)).toBe(false);
  });

  test("recognizes Codex operator prompt boundaries in transcript fallback", () => {
    for (const row of [
      { type: "event_msg", payload: { type: "user_message", message: "Current prompt" } },
      {
        type: "response_item",
        payload: {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "Prompt" }],
        },
      },
    ]) {
      const path = write([assistant(BOX), row, assistant("Current reply without a box.")]);
      expect(scanAssistantStatusBoxPresent(path, undefined)).toBe(false);
    }
  });

  test("missing, unreadable, or empty transcripts do not supply a box", () => {
    expect(scanAssistantStatusBoxPresent(undefined, undefined)).toBe(false);
    expect(scanAssistantStatusBoxPresent(join(dir, "missing.jsonl"), undefined)).toBe(false);
    expect(scanAssistantStatusBoxPresent(write([]), undefined)).toBe(false);
  });
});

describe("ordered session-name transcript scans", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "harn-transcript-name-"));
  });
  afterEach(() => {
    removeDir(dir);
  });

  const NAME = "Agent Maya - Auth refactor";
  const BLOCK = `\`\`\`\n${NAME}\n\`\`\``;

  test("maps a Windows Codex rollout path to its WSL mount candidate", () => {
    expect(
      transcriptPathCandidates(
        "C:\\Users\\maya\\.codex\\sessions\\2026\\08\\20\\rollout-session.jsonl",
      ),
    ).toEqual([
      "C:\\Users\\maya\\.codex\\sessions\\2026\\08\\20\\rollout-session.jsonl",
      "/mnt/c/Users/maya/.codex/sessions/2026/08/20/rollout-session.jsonl",
    ]);
  });

  function writeTranscript(lines: object[]): string {
    const p = join(dir, "transcript.jsonl");
    writeFileSync(p, `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`);
    return p;
  }

  test("accepts desktop streamed thinking before the first visible name text", () => {
    const p = writeTranscript([
      {
        type: "user",
        message: {
          content: [
            {
              type: "tool_result",
              content: JSON.stringify({ first_of_session: true, suggested_session_name: NAME }),
            },
          ],
        },
      },
      {
        type: "assistant",
        message: {
          id: "desktop-message",
          content: [{ type: "thinking", thinking: "fixture reasoning" }],
        },
      },
      {
        type: "assistant",
        message: { id: "desktop-message", content: [{ type: "text", text: BLOCK }] },
      },
      {
        type: "assistant",
        message: {
          id: "desktop-message",
          content: [{ type: "tool_use", name: "Bash", input: { command: "cat README.md" } }],
        },
      },
    ]);
    expect(
      inspectSessionNameDisplayImmediately(p, NAME, assistantTextStartsWithSessionNameBlock),
    ).toEqual({ state: "present" });
  });

  test("accepts thinking and text in one desktop content array", () => {
    const p = writeTranscript([
      {
        type: "user",
        message: {
          content: [
            {
              type: "tool_result",
              content: JSON.stringify({ session_name_retry: true, suggested_session_name: NAME }),
            },
          ],
        },
      },
      {
        type: "assistant",
        message: {
          content: [
            { type: "thinking", thinking: "fixture reasoning" },
            { type: "text", text: BLOCK },
          ],
        },
      },
    ]);
    expect(
      inspectSessionNameDisplayImmediately(p, NAME, assistantTextStartsWithSessionNameBlock),
    ).toEqual({ state: "present" });
  });

  test("does not mistake thinking or tool-only rows for visible display evidence", () => {
    const p = writeTranscript([
      {
        type: "user",
        message: {
          content: [
            {
              type: "tool_result",
              content: JSON.stringify({ first_of_session: true, suggested_session_name: NAME }),
            },
          ],
        },
      },
      {
        type: "assistant",
        message: { content: [{ type: "thinking", thinking: "fixture reasoning" }] },
      },
      { type: "assistant", message: { content: [{ type: "tool_use", name: "Read" }] } },
    ]);
    expect(
      inspectSessionNameDisplayImmediately(p, NAME, assistantTextStartsWithSessionNameBlock),
    ).toEqual({ state: "unavailable", reason: "transcript_not_ready" });
  });

  test("later prose cannot turn a missing tool-boundary reply into observed absence", () => {
    const mint = {
      type: "user",
      message: {
        content: [
          {
            type: "tool_result",
            content: JSON.stringify({ first_of_session: true, suggested_session_name: NAME }),
          },
        ],
      },
    };
    const rows = [
      mint,
      {
        type: "assistant",
        message: { content: [{ type: "thinking", thinking: "fixture reasoning" }] },
      },
      { type: "assistant", message: { content: [{ type: "tool_use", name: "Bash" }] } },
      {
        type: "assistant",
        message: { content: [{ type: "text", text: "The README read passed." }] },
      },
    ];
    expect(
      inspectSessionNameDisplayImmediately(
        writeTranscript(rows),
        NAME,
        assistantTextStartsWithSessionNameBlock,
      ),
    ).toEqual({ state: "unavailable", reason: "transcript_not_ready" });
    expect(
      inspectSessionNameDisplayImmediately(
        writeTranscript([
          ...rows,
          mint,
          { type: "assistant", message: { content: [{ type: "text", text: BLOCK }] } },
        ]),
        NAME,
        assistantTextStartsWithSessionNameBlock,
      ),
    ).toEqual({ state: "present" });
    expect(
      inspectSessionNameDisplayImmediately(
        writeTranscript([
          ...rows,
          mint,
          { type: "assistant", message: { content: [{ type: "text", text: "Wrong opening." }] } },
        ]),
        NAME,
        assistantTextStartsWithSessionNameBlock,
      ),
    ).toEqual({ state: "absent" });
  });
  test("fails open when a corrupt row may hide the first visible reply", () => {
    const p = writeTranscript([
      {
        type: "user",
        message: {
          content: [
            {
              type: "tool_result",
              content: JSON.stringify({ first_of_session: true, suggested_session_name: NAME }),
            },
          ],
        },
      },
    ]);
    writeFileSync(
      p,
      readFileSync(p, "utf8") +
        "{broken\n" +
        JSON.stringify({
          type: "assistant",
          message: { content: [{ type: "text", text: "Continuing." }] },
        }) +
        "\n",
    );
    expect(
      inspectSessionNameDisplayImmediately(p, NAME, assistantTextStartsWithSessionNameBlock),
    ).toEqual({ state: "unavailable", reason: "transcript_parse_error" });
    writeFileSync(p, "{broken\n");
    expect(
      inspectSessionNameDisplayImmediately(p, NAME, assistantTextStartsWithSessionNameBlock),
    ).toEqual({ state: "unavailable", reason: "transcript_parse_error" });
  });
  test("reads the latest Claude Code and Codex assistant text", () => {
    const claude = writeTranscript([
      { type: "assistant", message: { content: [{ type: "text", text: "earlier" }] } },
      { type: "assistant", message: { content: [{ type: "text", text: BLOCK }] } },
    ]);
    expect(scanLatestAssistantText(claude)).toBe(BLOCK);

    const codex = writeTranscript([
      {
        type: "response_item",
        payload: {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: BLOCK }],
        },
      },
    ]);
    expect(scanLatestAssistantText(codex)).toBe(BLOCK);
  });

  test("skips Claude Code's current tool-use-only row and finds the preceding block", () => {
    const p = writeTranscript([
      { type: "assistant", message: { content: [{ type: "text", text: BLOCK }] } },
      {
        type: "assistant",
        message: { content: [{ type: "tool_use", input: { command: "harn agents status" } }] },
      },
    ]);
    expect(scanLatestAssistantText(p)).toBe(BLOCK);
  });

  test("accepts the exact first assistant block after a Claude Code mint result", () => {
    const p = writeTranscript([
      {
        type: "user",
        message: {
          content: [
            {
              type: "tool_result",
              content: JSON.stringify({
                first_of_session: true,
                suggested_session_name: NAME,
              }),
            },
          ],
        },
      },
      { type: "assistant", message: { content: [{ type: "text", text: BLOCK }] } },
    ]);
    expect(
      scanSessionNameDisplayedImmediately(p, NAME, assistantTextStartsWithSessionNameBlock),
    ).toBe(true);
  });

  test("accepts the block after a Claude Code mint result the shell cut short", () => {
    const minted = JSON.stringify({
      name: "agent-Maya",
      suggested_session_name: NAME,
      session_name_retry: true,
      agent_name: "Maya",
    });
    const p = writeTranscript([
      {
        type: "user",
        message: {
          content: [{ type: "tool_result", content: minted.slice(0, minted.length - 10) }],
        },
      },
      { type: "assistant", message: { content: [{ type: "text", text: BLOCK }] } },
    ]);
    expect(
      scanSessionNameDisplayedImmediately(p, NAME, assistantTextStartsWithSessionNameBlock),
    ).toBe(true);
  });

  test("accepts the exact first assistant block after a Codex mint result", () => {
    const p = writeTranscript([
      {
        type: "response_item",
        payload: {
          type: "custom_tool_call_output",
          output: [
            {
              type: "input_text",
              text: JSON.stringify({ first_of_session: true, suggested_session_name: NAME }),
            },
          ],
        },
      },
      {
        type: "response_item",
        payload: {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: BLOCK }],
        },
      },
    ]);
    expect(
      scanSessionNameDisplayedImmediately(p, NAME, assistantTextStartsWithSessionNameBlock),
    ).toBe(true);
  });

  test("keeps a recorded Codex display valid after later commentary and a new turn", () => {
    const p = writeTranscript([
      {
        type: "response_item",
        payload: {
          type: "custom_tool_call_output",
          output: [
            {
              type: "input_text",
              text: JSON.stringify({ first_of_session: true, suggested_session_name: NAME }),
            },
          ],
        },
      },
      { type: "event_msg", payload: { type: "agent_message", message: BLOCK } },
      {
        type: "response_item",
        payload: {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: BLOCK }],
        },
      },
      {
        type: "response_item",
        payload: {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "Continuing with the repository review." }],
        },
      },
      { type: "event_msg", payload: { type: "user_message", message: "Continue." } },
    ]);
    expect(
      inspectSessionNameDisplayImmediately(p, NAME, assistantTextStartsWithSessionNameBlock),
    ).toEqual({ state: "present" });
  });

  test("distinguishes malformed display evidence from an unavailable transcript", () => {
    const malformed = writeTranscript([
      {
        type: "response_item",
        payload: {
          type: "custom_tool_call_output",
          output: [
            {
              type: "input_text",
              text: JSON.stringify({ first_of_session: true, suggested_session_name: NAME }),
            },
          ],
        },
      },
      {
        type: "response_item",
        payload: {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: `Starting now.\n${BLOCK}` }],
        },
      },
    ]);
    expect(
      inspectSessionNameDisplayImmediately(
        malformed,
        NAME,
        assistantTextStartsWithSessionNameBlock,
      ),
    ).toEqual({ state: "absent" });
    expect(
      inspectSessionNameDisplayImmediately(
        join(dir, "missing.jsonl"),
        NAME,
        assistantTextStartsWithSessionNameBlock,
      ),
    ).toEqual({ state: "unavailable", reason: "missing_transcript" });
  });

  test("treats an assistant-only transcript with no mint result as unavailable", () => {
    const p = writeTranscript([
      {
        role: "assistant",
        message: {
          content: [
            { type: "text", text: BLOCK },
            {
              type: "tool_use",
              name: "Read",
              input: { path: "README.md" },
            },
          ],
        },
      },
    ]);
    expect(
      inspectSessionNameDisplayImmediately(p, NAME, assistantTextStartsWithSessionNameBlock),
    ).toEqual({ state: "unavailable", reason: "transcript_not_ready" });
  });

  test("accepts an exact display after an explicit pending-name retry", () => {
    const p = writeTranscript([
      {
        type: "response_item",
        payload: {
          type: "custom_tool_call_output",
          output: [
            {
              type: "input_text",
              text: JSON.stringify({ first_of_session: true, suggested_session_name: NAME }),
            },
          ],
        },
      },
      {
        type: "response_item",
        payload: {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: `Starting now.\n${BLOCK}` }],
        },
      },
      {
        type: "response_item",
        payload: {
          type: "custom_tool_call_output",
          output: [
            {
              type: "input_text",
              text: JSON.stringify({
                first_of_session: false,
                session_name_retry: true,
                suggested_session_name: NAME,
              }),
            },
          ],
        },
      },
      {
        type: "response_item",
        payload: {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: BLOCK }],
        },
      },
    ]);
    expect(
      inspectSessionNameDisplayImmediately(p, NAME, assistantTextStartsWithSessionNameBlock),
    ).toEqual({ state: "present" });
  });

  test("rejects an end-of-task block when substantive assistant text came first", () => {
    const p = writeTranscript([
      {
        type: "user",
        message: {
          content: [
            {
              type: "tool_result",
              content: JSON.stringify({ first_of_session: true, suggested_session_name: NAME }),
            },
          ],
        },
      },
      { type: "assistant", message: { content: [{ type: "text", text: "Working on it." }] } },
      { type: "assistant", message: { content: [{ type: "text", text: BLOCK }] } },
    ]);
    expect(
      scanSessionNameDisplayedImmediately(p, NAME, assistantTextStartsWithSessionNameBlock),
    ).toBe(false);
  });
});

describe("scanTranscriptRuntime", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "harn-transcript-"));
  });
  afterEach(() => {
    removeDir(dir);
  });

  function writeTranscript(lines: object[]): string {
    const p = join(dir, "transcript.jsonl");
    writeFileSync(p, `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`);
    return p;
  }

  test("reads message.model from the most-recent assistant turn", () => {
    const p = writeTranscript([
      { type: "user", message: { role: "user" } },
      { type: "assistant", message: { role: "assistant", model: "claude-opus-4-8" } },
    ]);
    expect(scanTranscriptRuntime(p)?.model).toBe("claude-opus-4-8");
  });

  test("walks from the end and returns the latest model", () => {
    const p = writeTranscript([
      { type: "assistant", message: { model: "claude-sonnet-4-6" } },
      { type: "assistant", message: { model: "claude-opus-4-8" } },
    ]);
    expect(scanTranscriptRuntime(p)?.model).toBe("claude-opus-4-8");
  });

  test("falls back to a top-level model field", () => {
    const p = writeTranscript([{ type: "assistant", model: "gpt-5.5" }]);
    expect(scanTranscriptRuntime(p)?.model).toBe("gpt-5.5");
  });

  test("skips synthetic placeholders", () => {
    const p = writeTranscript([
      { type: "assistant", message: { model: "claude-opus-4-8" } },
      { type: "assistant", message: { model: "<synthetic>" } },
    ]);
    expect(scanTranscriptRuntime(p)?.model).toBe("claude-opus-4-8");
  });

  test("returns undefined for missing / undefined / model-less transcripts", () => {
    expect(scanTranscriptRuntime(undefined)).toBeUndefined();
    expect(scanTranscriptRuntime(join(dir, "nope.jsonl"))).toBeUndefined();
    const p = writeTranscript([{ type: "user", message: { role: "user" } }]);
    expect(scanTranscriptRuntime(p)).toBeUndefined();
  });

  test("returns effort and speed from the same row as the model", () => {
    const p = writeTranscript([
      {
        type: "assistant",
        effort: "high",
        message: { model: "claude-opus-5", usage: { speed: "standard" } },
      },
    ]);
    expect(scanTranscriptRuntime(p)).toEqual({
      model: "claude-opus-5",
      effort: "high",
      speed: "standard",
    });
  });

  test("omits effort for a model with no effort dial", () => {
    const p = writeTranscript([
      {
        type: "assistant",
        message: { model: "claude-haiku-4-5-20251001", usage: { speed: "standard" } },
      },
    ]);
    expect(scanTranscriptRuntime(p)).toEqual({
      model: "claude-haiku-4-5-20251001",
      speed: "standard",
    });
  });

  test("pairs tuning with the newest row across a mid-session model swap", () => {
    // The swap is the hazard: pairing the newest model with a separately
    // scanned newest effort would blend two rows.
    const p = writeTranscript([
      {
        type: "assistant",
        effort: "low",
        message: { model: "claude-sonnet-5", usage: { speed: "standard" } },
      },
      {
        type: "assistant",
        effort: "high",
        message: { model: "claude-fable-5", usage: { speed: "fast" } },
      },
    ]);
    expect(scanTranscriptRuntime(p)).toEqual({
      model: "claude-fable-5",
      effort: "high",
      speed: "fast",
    });
  });

  test("skips a synthetic row entirely rather than mixing its tuning in", () => {
    const p = writeTranscript([
      {
        type: "assistant",
        effort: "high",
        message: { model: "claude-opus-5", usage: { speed: "standard" } },
      },
      { type: "assistant", effort: "low", message: { model: "<synthetic>" } },
    ]);
    expect(scanTranscriptRuntime(p)).toEqual({
      model: "claude-opus-5",
      effort: "high",
      speed: "standard",
    });
  });
});

describe("detectForkParent", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "harn-fork-"));
  });
  afterEach(() => {
    removeDir(dir);
  });

  const P = "11111111-1111-4111-8111-111111111111";
  const G = "22222222-2222-4222-8222-222222222222";
  const F = "33333333-3333-4333-8333-333333333333";

  function msg(uuid: string, sessionId: string, type: "user" | "assistant" = "user"): object {
    return { type, uuid, sessionId, message: { role: type } };
  }
  function writeSession(id: string, rows: object[]): string {
    const p = join(dir, `${id}.jsonl`);
    writeFileSync(p, `${rows.map((r) => JSON.stringify(r)).join("\n")}\n`);
    return p;
  }
  const u = (n: number) => `aaaaaaaa-0000-4000-8000-${String(n).padStart(12, "0")}`;

  test("finds the parent whose uuids the fork copied (sessionId rewritten)", () => {
    writeSession(P, [msg(u(1), P), msg(u(2), P, "assistant"), msg(u(3), P)]);
    // Fork: same uuids, rewritten sessionId, plus adapter preamble noise.
    const fork = writeSession(F, [
      { type: "ai-title", sessionId: F },
      msg(u(1), F),
      msg(u(2), F, "assistant"),
      msg(u(3), F),
    ]);
    expect(detectForkParent(fork, F)).toBe(P);
  });

  test("prefers the true parent over a grandparent (deeper overlap wins)", () => {
    // Grandparent holds rows 1-2; parent forked from it and grew to 1-6;
    // fork copied all six from the parent.
    writeSession(G, [msg(u(1), G), msg(u(2), G)]);
    writeSession(
      P,
      [1, 2, 3, 4, 5, 6].map((n) => msg(u(n), P)),
    );
    const fork = writeSession(
      F,
      [1, 2, 3, 4, 5, 6].map((n) => msg(u(n), F)),
    );
    expect(detectForkParent(fork, F)).toBe(P);
  });

  test("prefers the true parent over a sibling fork (minimal container wins)", () => {
    // Sibling forked earlier from the same parent and grew its own turns;
    // both contain the fork's whole copied prefix (score tie).
    writeSession(
      P,
      [1, 2, 3].map((n) => msg(u(n), P)),
    );
    writeSession(G, [...[1, 2, 3].map((n) => msg(u(n), G)), msg(u(7), G), msg(u(8), G)]);
    const fork = writeSession(
      F,
      [1, 2, 3].map((n) => msg(u(n), F)),
    );
    expect(detectForkParent(fork, F)).toBe(P);
  });

  test("returns undefined for a fresh un-forked session (no sibling overlap)", () => {
    writeSession(P, [msg(u(1), P)]);
    const fresh = writeSession(F, [msg(u(9), F)]);
    expect(detectForkParent(fresh, F)).toBeUndefined();
  });

  test("returns undefined when the transcript has no message rows yet", () => {
    const empty = writeSession(F, [{ type: "ai-title", sessionId: F }]);
    expect(detectForkParent(empty, F)).toBeUndefined();
  });

  test("ignores non-session-shaped siblings and never throws on garbage", () => {
    writeFileSync(join(dir, "notes.jsonl"), "not json\n");
    writeFileSync(join(dir, `${P}.jsonl`), "{truncated\n");
    const fork = writeSession(F, [msg(u(1), F)]);
    expect(detectForkParent(fork, F)).toBeUndefined();
    expect(detectForkParent(undefined, F)).toBeUndefined();
    expect(detectForkParent(join(dir, "missing.jsonl"), F)).toBeUndefined();
  });
});

describe("detectInheritedSessionParent", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "harn-inherit-"));
  });
  afterEach(() => {
    removeDir(dir);
  });

  const G = "22222222-2222-4222-8222-222222222222";
  const P = "11111111-1111-4111-8111-111111111111";
  const F = "33333333-3333-4333-8333-333333333333";
  function write(rows: object[]): string {
    const p = join(dir, `${F}.jsonl`);
    writeFileSync(p, `${rows.map((r) => JSON.stringify(r)).join("\n")}\n`);
    return p;
  }

  test("names the session whose rows a desktop fork copied unchanged", () => {
    const p = write([
      { type: "bridge-session", sessionId: P },
      { type: "user", uuid: "u1", sessionId: P },
      { type: "assistant", uuid: "u2", sessionId: P },
      { type: "custom-title", sessionId: F },
      { type: "user", uuid: "u3", sessionId: F },
    ]);
    expect(detectInheritedSessionParent(p, F)).toBe(P);
  });

  test("picks the nearest generation when history is several forks deep", () => {
    const p = write([
      { type: "user", uuid: "u1", sessionId: G },
      { type: "user", uuid: "u2", sessionId: P },
      { type: "user", uuid: "u3", sessionId: F },
    ]);
    expect(detectInheritedSessionParent(p, F)).toBe(P);
  });

  test("ignores another session's id nested inside this session's own row", () => {
    const p = write([
      { type: "user", uuid: "u1", sessionId: F, toolUseResult: { sessionId: P } },
      { type: "assistant", uuid: "u2", sessionId: F },
    ]);
    expect(detectInheritedSessionParent(p, F)).toBeUndefined();
  });

  test("fails open on a missing file, garbage, or an undefined path", () => {
    writeFileSync(join(dir, `${F}.jsonl`), `{"sessionId":"${P}", torn\n`);
    expect(detectInheritedSessionParent(join(dir, `${F}.jsonl`), F)).toBeUndefined();
    expect(detectInheritedSessionParent(join(dir, "missing.jsonl"), F)).toBeUndefined();
    expect(detectInheritedSessionParent(undefined, F)).toBeUndefined();
  });
});

describe("scanPendingBackgroundHandoffs", () => {
  let dir: string;
  const NOW = Date.parse("2026-10-27T14:25:00.000Z");

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "harn-transcript-"));
  });
  afterEach(() => {
    removeDir(dir);
  });

  function write(rows: object[]): string {
    const p = join(dir, "transcript.jsonl");
    writeFileSync(p, `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`);
    return p;
  }

  function handoff(id: string, timestamp = "2026-10-27T14:23:46.000Z"): object {
    return {
      type: "user",
      timestamp,
      message: {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "toolu_1",
            content: `Command was moved to the background (ID: ${id}).`,
          },
        ],
      },
      toolUseResult: { stdout: "", backgroundTaskId: id, backgroundedToDeliverMessage: true },
    };
  }

  function notification(id: string): object {
    return {
      type: "queue-operation",
      operation: "enqueue",
      timestamp: "2026-10-27T14:25:05.000Z",
      content: `<task-notification>\n<task-id>${id}</task-id>\n<status>completed</status>\n</task-notification>`,
    };
  }

  test("reports a handoff Claude Code made until its notification arrives", () => {
    expect(scanPendingBackgroundHandoffs(write([handoff("b9ngyx6a3")]), NOW)).toEqual([
      "b9ngyx6a3",
    ]);
    expect(
      scanPendingBackgroundHandoffs(write([handoff("b9ngyx6a3"), notification("b9ngyx6a3")]), NOW),
    ).toEqual([]);
  });

  test("ignores agent-chosen background runs and forged tool output", () => {
    const chosen = {
      type: "user",
      timestamp: "2026-10-27T14:23:46.000Z",
      toolUseResult: { backgroundTaskId: "chosen1", backgroundedToDeliverMessage: false },
    };
    const forged = {
      type: "user",
      timestamp: "2026-10-27T14:23:46.000Z",
      toolUseResult: { stdout: '{"backgroundTaskId":"x","backgroundedToDeliverMessage":true}' },
    };
    const assistant = { ...handoff("asst1"), type: "assistant" };
    expect(scanPendingBackgroundHandoffs(write([chosen, forged, assistant]), NOW)).toEqual([]);
  });

  test("finds a handoff behind large request-capture rows", () => {
    const blob = { type: "api-request-blob", body: "x".repeat(600 * 1024) };
    expect(scanPendingBackgroundHandoffs(write([handoff("big1"), blob, blob]), NOW)).toEqual([
      "big1",
    ]);
  });

  test("a handoff older than the age bound no longer defers", () => {
    expect(
      scanPendingBackgroundHandoffs(write([handoff("old1", "2026-10-27T13:00:00.000Z")]), NOW),
    ).toEqual([]);
  });

  test("returns nothing for a missing transcript", () => {
    expect(scanPendingBackgroundHandoffs(undefined, NOW)).toEqual([]);
    expect(scanPendingBackgroundHandoffs(join(dir, "missing.jsonl"), NOW)).toEqual([]);
  });
});
