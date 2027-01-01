/**
 * Which session `agents heal` registers from an OpenCode tool shell. The server
 * keeps the environment it was started with, so the command runs under a real
 * process chain of fake agent programs.
 */

import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { readLedgerV3 } from "../../src/core/events/v3/reader.ts";
import { initializeV3Fixture } from "../helpers/event-v3-runtime.ts";
import { removeDir } from "../helpers/remove-dir.ts";
import { runProcess } from "../helpers/run-process.ts";

// Each test starts several real CLI processes that flush to disk, which can pass
// Bun's five-second default on a loaded machine. This is a hang guard only.
setDefaultTimeout(15_000);

const HARN = resolve(import.meta.dir, "../../bin/harn.mjs");
const sandboxes: string[] = [];

afterEach(() => {
  for (const root of sandboxes.splice(0)) removeDir(root);
});

/** Runs `harn agents <args>` below `chain`, with only the given variables set. */
function harnAgents(chain: string[], env: Record<string, string>, args = ["heal"]) {
  const root = mkdtempSync(join(tmpdir(), "harn-heal-opencode-"));
  sandboxes.push(root);
  initializeV3Fixture(root);
  const programs = chain.map((name) => {
    const program = join(root, "bin", name);
    mkdirSync(join(root, "bin"), { recursive: true });
    writeFileSync(program, '#!/bin/sh\n"$@"\nexit $?\n');
    chmodSync(program, 0o755);
    return program;
  });
  const argv = [...programs, process.execPath, HARN, "agents", ...args, "--json"];
  const phase = `harn agents ${args.join(" ")} under ${chain.join(" > ") || "no agent"}`;
  const out = runProcess(phase, argv, {
    cwd: root,
    env: { HOME: root, PATH: process.env.PATH ?? "", HARNERY_COORD_ROOT_OVERRIDE: root, ...env },
  });
  const started = readLedgerV3(root)
    .events.map(({ event }) => event)
    .filter((event) => event.event_type === "session.started");
  return { status: out.status, text: out.stdout + out.stderr, started: started.length };
}

const registered = (adapter: string, session: string) => ({
  rows: [{ instance_id: session, after: { instance_id: session, platform: adapter } }],
  meta: { adapter, bootstrap: "created" },
});

const cursorShell = {
  CURSOR_AGENT: "1",
  CURSOR_SESSION_ID: "sess-cursor",
  CURSOR_CONVERSATION_ID: "sess-cursor",
};
const inherited = { ...cursorShell, CLAUDE_CODE_SESSION_ID: "sess-claude" };
const openCodeShell = { OPENCODE: "1", HARNERY_AGENT_COORD_PLATFORM: "opencode" };

// A script's process name is its file name on Linux only.
describe.skipIf(process.platform !== "linux")("agents heal in an OpenCode tool shell", () => {
  test.each([
    ["claude"],
    ["cursor-agent"],
  ])("a server started from a %s shell registers the OpenCode session", (starter) => {
    const out = harnAgents([starter, "opencode"], {
      ...inherited,
      ...openCodeShell,
      OPENCODE_SESSION_ID: "ses_one",
    });
    expect(JSON.parse(out.text)).toMatchObject(registered("opencode", "ses_one"));
    expect(out.started).toBe(1);
  });

  test("a shell that names no OpenCode session registers nobody", () => {
    const out = harnAgents(["cursor-agent", "opencode"], { ...inherited, ...openCodeShell });
    expect(out.status).toBe(1);
    expect(out.text).toContain("session_identity_missing");
    expect(out.started).toBe(0);
  });

  test("an ordinary command never registers the inherited Cursor session", () => {
    const out = harnAgents(
      ["cursor-agent", "opencode"],
      { ...inherited, ...openCodeShell, OPENCODE_SESSION_ID: "ses_one" },
      ["whoami"],
    );
    expect(out.status).toBe(1);
    expect(out.started).toBe(0);
  });

  test("a chosen session wins over the shell's own and every inherited one", () => {
    const out = harnAgents(["cursor-agent", "opencode"], {
      ...inherited,
      ...openCodeShell,
      OPENCODE_SESSION_ID: "ses_one",
      HARNERY_AGENT_COORD_SESSION_ID: "ses_two",
    });
    expect(JSON.parse(out.text)).toMatchObject(registered("opencode", "ses_two"));
  });

  test("another agent started from an OpenCode shell registers its own session", () => {
    const leftover = { ...openCodeShell, OPENCODE_SESSION_ID: "ses_one" };
    const claude = harnAgents(["opencode", "claude"], {
      ...leftover,
      CLAUDE_CODE_SESSION_ID: "sess-claude",
    });
    expect(JSON.parse(claude.text)).toMatchObject(registered("claude-code", "sess-claude"));
    const cursor = harnAgents(["opencode", "cursor-agent"], { ...leftover, ...cursorShell });
    expect(JSON.parse(cursor.text)).toMatchObject(registered("cursor", "sess-cursor"));
  });
});

describe("agents heal outside OpenCode", () => {
  test("Cursor and Claude Code sessions register as before", () => {
    const cursor = harnAgents([], cursorShell);
    expect(JSON.parse(cursor.text)).toMatchObject(registered("cursor", "sess-cursor"));
    const claude = harnAgents([], { CLAUDE_CODE_SESSION_ID: "sess-claude" });
    expect(JSON.parse(claude.text)).toMatchObject(registered("claude-code", "sess-claude"));
  });

  test("a chosen session is never swapped for the shell's Cursor session", () => {
    const out = harnAgents([], { ...cursorShell, HARNERY_AGENT_COORD_SESSION_ID: "sess-chosen" });
    expect(out.status).toBe(1);
    expect(out.started).toBe(0);
  });
});
