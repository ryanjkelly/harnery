import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initializeV3Fixture, seedV3Session } from "../../../../tests/helpers/event-v3-runtime.ts";
import { removeDir } from "../../../../tests/helpers/remove-dir.ts";
import type { T3OpenCodeThreadLookup, T3ThreadTitleLookup } from "../../hooks/effects/t3-store.ts";
import {
  failedTitleAttempt,
  pendingTitleRequest,
  postToolTitleDecision,
} from "../../hooks/session-title-gate.ts";
import type { Heartbeat } from "../state/heartbeat-reader.ts";
import {
  stampSessionNameSeen,
  stampSessionTitleApplied,
  stampSessionTitleFallback,
} from "../state/heartbeat-writer.ts";
import { readLiveCoordinationRow } from "../state/live-coordination-view.ts";
import { upgradeTitleSurfaceAtPrompt } from "./prompt-upgrade.ts";
import { t3OpenCodeServerName } from "./surfaces/t3-code.ts";

const SESSION = "ses_upgrade1";
const THREAD = "11111111-2222-3333-4444-555555555555";
const TITLE = "Agent Maya - existing work";

let root: string;
let asked: string[];

beforeEach(() => {
  root = join(tmpdir(), `harnery-upgrade-${process.pid}-${crypto.randomUUID()}`);
  initializeV3Fixture(root);
  seedV3Session(root, SESSION, { name: "Maya" });
  asked = [];
});

afterEach(() => removeDir(root));

function seed(extra: Partial<Heartbeat> = {}): void {
  const path = join(root, ".harnery", "active", `${SESSION}.json`);
  const row = {
    ...JSON.parse(readFileSync(path, "utf8")),
    suggested_session_name: TITLE,
    session_title_surface: "name-block",
    ...extra,
  };
  writeFileSync(path, JSON.stringify(row), "utf8");
}

function live() {
  const row = readLiveCoordinationRow(root, SESSION);
  if (!row) throw new Error("expected a live row");
  return row;
}

function prompt(
  thread: T3OpenCodeThreadLookup = { state: "found", threadId: THREAD },
  title: T3ThreadTitleLookup = { state: "placeholder" },
  adapter: "opencode" | "codex" = "opencode",
) {
  return upgradeTitleSurfaceAtPrompt(root, adapter, live(), {
    openCodeThread: (id) => {
      asked.push(id);
      return thread;
    },
    threadTitle: () => title,
  });
}

describe("prompt-time title surface upgrade", () => {
  test("moves a pending name-block session in a placeholder thread to T3 Code, once", () => {
    seed();
    const row = prompt();
    expect(row).toMatchObject({
      session_title_surface: "t3-code",
      session_title_client_thread: THREAD,
      suggested_session_name: TITLE,
    });
    expect(live()).toMatchObject({
      session_title_surface: "t3-code",
      session_title_client_thread: THREAD,
    });
    expect(asked).toEqual([SESSION]);
    prompt();
    expect(asked).toHaveLength(1);
  });

  test("the upgraded request is confirmed by the rename, and its failure owes the name block", () => {
    seed();
    prompt();
    const row = live();
    const request = pendingTitleRequest("opencode", {}, row);
    if (!request) throw new Error("expected a pending title");
    expect(request.surface.id).toBe("t3-code");
    const input = { action: "rename", title: TITLE };
    const call = {
      toolName: "mcp__t3-code__t3_thread_update",
      toolInput: input,
      toolServer: t3OpenCodeServerName(THREAD),
    };
    expect(
      postToolTitleDecision(request, row, { ...call, toolResponse: JSON.stringify(input) }, false),
    ).toMatchObject({ kind: "applied", title: TITLE });
    expect(failedTitleAttempt(request, row, { ...call, toolResponse: "refused" })).toMatchObject({
      kind: "fallback",
      first: true,
    });
    stampSessionTitleFallback(root, SESSION, TITLE);
    expect(pendingTitleRequest("opencode", {}, live())?.surface.id).toBe("name-block");
    prompt();
    expect(asked).toHaveLength(1);
  });

  test("a tool hook never starts the upgrade", () => {
    for (const session_title_surface of ["name-block", undefined]) {
      seed({ session_title_surface });
      expect(pendingTitleRequest("opencode", {}, live())?.surface.id).toBe("name-block");
    }
  });

  test("leaves a renamed thread's title alone and records the answer", () => {
    seed();
    const row = prompt(undefined, { state: "renamed", title: "My own title" });
    expect(row.session_title_surface).toBe("name-block");
    expect(live().session_title_applied_for).toBeUndefined();
    expect(live().session_title_fallback_for).toBe(TITLE);
    prompt();
    expect(asked).toHaveLength(1);
  });

  const final: Array<[string, T3OpenCodeThreadLookup, T3ThreadTitleLookup?]> = [
    ["delegated", { state: "found", threadId: "thread:delegated-task:abc" }],
    ["subagent", { state: "found", threadId: "thread:subagent:abc" }],
    ["ambiguous", { state: "ambiguous" }],
    ["unhosted", { state: "not-found" }],
    ["unmarked", { state: "found", threadId: THREAD }, { state: "unknown" }],
  ];
  for (const [name, thread, title] of final) {
    test(`keeps the name block for an ${name} thread without asking again`, () => {
      seed();
      expect(prompt(thread, title).session_title_surface).toBe("name-block");
      expect(live().session_title_fallback_for).toBe(TITLE);
      prompt(thread, title);
      expect(asked).toHaveLength(1);
    });
  }

  test("an unreadable store changes nothing, so the next prompt tries again", () => {
    seed();
    const failed = { state: "unavailable", reason: "query-failed", detail: "locked" } as const;
    const before = live();
    expect(prompt(failed)).toEqual(before);
    expect(prompt(undefined, failed)).toEqual(before);
    expect(live().session_title_fallback_for).toBeUndefined();
    expect(prompt().session_title_surface).toBe("t3-code");
    expect(asked).toHaveLength(3);
  });

  test("asks T3 nothing for a session outside the exception", () => {
    const outside: Array<Partial<Heartbeat>> = [
      { suggested_session_name: undefined },
      { session_name_seen_for: TITLE },
      { suggested_session_name: `[DONE] ${TITLE}` },
      { session_title_applied_for: TITLE },
      { session_title_fallback_for: "Agent Maya - earlier" },
      { session_title_surface: "t3-code" },
      { kind: "subagent" },
    ];
    for (const extra of outside) {
      seed({ session_name_seen_for: undefined, kind: "session", ...extra });
      const before = live();
      expect(prompt()).toEqual(before);
    }
    seed();
    expect(prompt(undefined, undefined, "codex").session_title_surface).toBe("name-block");
    expect(asked).toEqual([]);
  });

  describe("a session named while the store was unreadable", () => {
    const unset = { session_title_surface: undefined };

    test("takes the T3 Code surface on a placeholder thread", () => {
      seed(unset);
      expect(prompt()).toMatchObject({
        session_title_surface: "t3-code",
        session_title_client_thread: THREAD,
      });
    });

    test("keeps a hand-written title and owes nothing", () => {
      seed(unset);
      const row = prompt(undefined, { state: "renamed", title: "My own title" });
      expect(row.session_title_applied_for).toBe("My own title");
      expect(row.session_name_seen_for).toBe(row.suggested_session_name);
      expect(pendingTitleRequest("opencode", {}, live())).toBeNull();
      expect(live().session_title_applied_for).toBe("My own title");
    });

    test("owes only its agent name on an earlier session's title", () => {
      seed(unset);
      prompt(undefined, { state: "renamed", title: "Agent Orion - first job" });
      expect(pendingTitleRequest("opencode", {}, live())).toMatchObject({
        owed: "Agent Maya - first job",
        surface: { id: "t3-code" },
        ctx: { appliedTitle: "Agent Orion - first job", clientThreadId: THREAD },
      });
    });
  });

  test("writers used elsewhere still close the upgraded request", () => {
    seed();
    prompt();
    stampSessionTitleApplied(root, SESSION, TITLE, "t3-code");
    stampSessionNameSeen(root, SESSION, TITLE);
    expect(pendingTitleRequest("opencode", {}, live())).toBeNull();
  });
});
