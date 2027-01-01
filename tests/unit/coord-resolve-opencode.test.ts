/**
 * Who a command is when it runs in an OpenCode tool shell. OpenCode's server
 * keeps the environment it was started with, so these cases run the resolver
 * under a real process chain of fake `codex` and `opencode` programs.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { initializeV3Fixture, seedV3Session } from "../helpers/event-v3-runtime.ts";
import { removeDir } from "../helpers/remove-dir.ts";

const CLIENT = resolve(import.meta.dir, "../../src/core/agents/coord-client.ts");
const PIDMAP = resolve(import.meta.dir, "../../src/core/agents/state/pidmap.ts");

/** Reads `{ rows, cases }`, plants pid-map rows on named ancestors, answers each case. */
const DRIVER = `
import { readFileSync } from "node:fs";
import { resolveOwnerAcrossRoots, resolveOwnerWithSource, sessionIdentityFromEnv } from ${JSON.stringify(CLIENT)};
import { writePidmapRow } from ${JSON.stringify(PIDMAP)};
const { root, rows, cases } = JSON.parse(process.argv[2]);
for (let pid = process.ppid; pid > 1; ) {
  const comm = readFileSync("/proc/" + pid + "/comm", "utf8").trim();
  if (rows[comm]) writePidmapRow(root, pid, rows[comm], comm);
  pid = Number(/^PPid:\\s+(\\d+)/m.exec(readFileSync("/proc/" + pid + "/status", "utf8"))[1]);
}
const answers = cases.map((env) => {
  Object.assign(process.env, env);
  const answer = {
    ...resolveOwnerWithSource(),
    across: resolveOwnerAcrossRoots(root).owner,
    registers: sessionIdentityFromEnv(),
  };
  for (const key of Object.keys(env)) delete process.env[key];
  return answer;
});
console.log(JSON.stringify(answers));
`;

interface Answer {
  owner: string | null;
  source: string;
  across: string | null;
  registers: string | null;
}

// A script's process name is its file name on Linux only.
describe.skipIf(process.platform !== "linux")("identity in an OpenCode tool shell", () => {
  let root: string;
  let bin: string;

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "harn-opencode-shell-"));
    bin = join(root, "bin");
    mkdirSync(bin);
    initializeV3Fixture(root);
    mkdirSync(join(root, ".harnery", "pid-map"), { recursive: true });
    for (const name of ["codex", "opencode"]) {
      writeFileSync(join(bin, name), '#!/bin/sh\n"$@"\nexit $?\n');
      chmodSync(join(bin, name), 0o755);
    }
    writeFileSync(join(bin, "driver.ts"), DRIVER);
    seedV3Session(root, "agent-codex", { sessionId: "thread-codex", adapter: "codex" });
    seedV3Session(root, "agent-claude", { sessionId: "sess-claude", adapter: "claude-code" });
    seedV3Session(root, "agent-one", { sessionId: "ses_one", adapter: "opencode" });
    seedV3Session(root, "agent-two", { sessionId: "ses_two", adapter: "opencode" });
  });

  afterAll(() => removeDir(root));

  function ask(
    chain: Array<"codex" | "opencode">,
    cases: Array<Record<string, string>>,
    rows: Record<string, string> = {},
  ): Answer[] {
    const argv = [
      ...chain.map((name) => join(bin, name)),
      process.execPath,
      join(bin, "driver.ts"),
      JSON.stringify({ root, rows, cases }),
    ];
    const out = spawnSync(argv[0]!, argv.slice(1), {
      cwd: root,
      encoding: "utf8",
      env: { HOME: root, PATH: process.env.PATH ?? "", HARNERY_COORD_ROOT_OVERRIDE: root },
    });
    if (out.status !== 0) throw new Error(out.stderr);
    return JSON.parse(out.stdout) as Answer[];
  }

  const inherited = {
    CODEX_THREAD_ID: "thread-codex",
    CODEX_SESSION_ID: "thread-codex",
    CLAUDE_CODE_SESSION_ID: "sess-claude",
  };
  const is = (owner: string, session: string): Answer => ({
    owner,
    source: "session_env",
    across: owner,
    registers: session,
  });
  const nobody = (registers: string | null): Answer => ({
    owner: null,
    source: "none",
    across: null,
    registers,
  });

  test("the same command in two sessions of one server resolves each session", () => {
    const shell = { ...inherited, OPENCODE: "1" };
    // The server's own row names whichever session ran a tool last.
    const rows = { codex: "agent-codex", opencode: "agent-two" };
    expect(
      ask(
        ["codex", "opencode"],
        [
          { ...shell, OPENCODE_SESSION_ID: "ses_one" },
          { ...shell, OPENCODE_SESSION_ID: "ses_two" },
          { ...shell, OPENCODE_SESSION_ID: "ses_one", HARNERY_AGENT_COORD_PLATFORM: "codex" },
        ],
        rows,
      ),
    ).toEqual([is("agent-one", "ses_one"), is("agent-two", "ses_two"), is("agent-one", "ses_one")]);
  });

  test("the starting agent's verified pid-map row does not win without a row for the server", () => {
    expect(
      ask(["codex", "opencode"], [{ ...inherited, OPENCODE: "1", OPENCODE_SESSION_ID: "ses_one" }], {
        codex: "agent-codex",
      }),
    ).toEqual([is("agent-one", "ses_one")]);
  });

  test("an unregistered or unnamed OpenCode session is nobody, never another session", () => {
    const rows = { codex: "agent-codex", opencode: "agent-two" };
    expect(
      ask(
        ["codex", "opencode"],
        [
          { ...inherited, OPENCODE: "1", OPENCODE_SESSION_ID: "ses_new" },
          // Before 2.3.2: marked by the plugin, but the shell names no session.
          { ...inherited, HARNERY_AGENT_COORD_PLATFORM: "opencode" },
        ],
        rows,
      ),
    ).toEqual([nobody("ses_new"), nobody(null)]);
  });

  test("deliberate Harnery overrides still win", () => {
    const shell = { ...inherited, OPENCODE: "1", OPENCODE_SESSION_ID: "ses_one" };
    const [session, owner] = ask(
      ["codex", "opencode"],
      [
        { ...shell, HARNERY_AGENT_COORD_SESSION_ID: "ses_two" },
        { ...shell, HARNERY_AGENT_COORD_OWNER: "agent-chosen" },
      ],
    );
    expect(session).toEqual(is("agent-two", "ses_two"));
    expect(owner).toMatchObject({ owner: "agent-chosen", source: "env", across: "agent-chosen" });
  });

  test("Codex started from an OpenCode shell stays Codex", () => {
    expect(
      ask(
        ["opencode", "codex"],
        [
          {
            CODEX_THREAD_ID: "thread-codex",
            OPENCODE: "1",
            OPENCODE_SESSION_ID: "ses_one",
            HARNERY_AGENT_COORD_PLATFORM: "opencode",
          },
        ],
        { codex: "agent-codex", opencode: "agent-one" },
      ),
    ).toEqual([is("agent-codex", "thread-codex")]);
  });
});
