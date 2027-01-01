import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initializeV3Fixture, seedV3Session } from "../../../../tests/helpers/event-v3-runtime.ts";
import { removeDir } from "../../../../tests/helpers/remove-dir.ts";
import {
  recordLiveHookSignalV3,
  resolveLiveEventLedgerRouteV3,
} from "../../events/v3/live-routing.ts";
import { t3CodeSurface } from "../session-title/surfaces/t3-code.ts";
import { readLiveCoordinationRows } from "../state/live-coordination-view.ts";
import { markTurnRitualBounced, renderPeerTable, renderPromptContext } from "./prompt-context.ts";

let root: string;

beforeEach(() => {
  root = join(tmpdir(), `harnery-prompt-v3-${process.pid}-${crypto.randomUUID()}`);
  initializeV3Fixture(root);
  writeFileSync(
    join(root, ".harnery", "config.jsonc"),
    `{ "agents": { "requireGitFinalization": false } }`,
    "utf8",
  );
  seedV3Session(root, "self", { name: "Maya", task: "current focus" });
});

afterEach(() => removeDir(root));

describe("renderPromptContext on the V3 coordination projection", () => {
  test("no peers and a current task produce no extra context", () => {
    expect(render()).toBe("");
  });

  test("the Codex footer remains fresh and uses the host's configured finalization command", () => {
    const first = render({ statusFooterNudge: true });
    const second = render({ statusFooterNudge: true });
    for (const output of [first, second]) {
      expect(output).toContain("complete the user's request first");
      expect(output).toContain("harn agents status");
      expect(output).not.toContain("status --end-turn");
    }

    writeFileSync(
      join(root, ".harnery", "config.jsonc"),
      `{ "agents": { "requireGitFinalization": true } }`,
      "utf8",
    );
    expect(render({ statusFooterNudge: true })).toContain("harn agents status --end-turn");
  });

  test("the host prompt reminder stays fresh without entering deduplication state", () => {
    const reminder = "Use the project voice without dropping uncertainty.";
    writeFileSync(
      join(root, ".harnery", "config.jsonc"),
      JSON.stringify({ instructions: { promptReminder: reminder } }),
      "utf8",
    );
    seedV3Session(root, "peer", { name: "Adelaide", claims: ["docs/x.md"] });

    expect(render({ hostPromptReminder: true })).toContain(reminder);
    expect(render({ hostPromptReminder: true })).toBe(reminder);

    const runtimeFiles = readdirSync(join(root, ".harnery"))
      .filter((name) => name !== "config.jsonc")
      .filter((name) => existsSync(join(root, ".harnery", name)))
      .filter((name) => name.startsWith(".last-"));
    const runtimeText = runtimeFiles
      .map((name) => readFileSync(join(root, ".harnery", name), "utf8"))
      .join("\n");
    expect(runtimeText).not.toContain(reminder);
  });

  test("the turn ritual is adapter-specific", () => {
    const claude = render({ turnRitualNudge: "claude-code" });
    expect(claude).toContain("Turn ritual:");
    expect(claude).toContain("paste its output verbatim in a fenced code block");
    // The answer and the status share the final message, so surfaces that fold
    // earlier messages still show the answer.
    expect(claude).toContain("Write your whole answer after that call");
    // A missing status is healed, not refused (ADR 0266).
    expect(claude).not.toContain("bounced");
    expect(claude).toContain("not committed and pushed");
    expect(claude).toContain("never declared a task");

    markTurnRitualBounced(root, "self");
    const cursor = render({ turnRitualNudge: "cursor" });
    expect(cursor).toContain("Turn ritual:");
    expect(cursor).toContain("paste its output verbatim in a fenced code block");
  });

  test("OpenCode gets the turn ritual on every prompt and is told nothing enforces it", () => {
    const first = render({ turnRitualNudge: "opencode" });
    expect(first).toContain("Turn ritual:");
    expect(first).toContain("paste its output verbatim");
    expect(first).toContain("OpenCode cannot hold a turn open");
    expect(first).not.toContain("Stop hook");
    expect(render({ turnRitualNudge: "opencode" })).toBe(first);
    markTurnRitualBounced(root, "self");
    expect(render({ turnRitualNudge: "opencode" })).toContain(
      "Your previous turn ended with a closing step missing.",
    );
    expect(render({ turnRitualNudge: "opencode" })).toBe(first);
  });

  test("the reminder names the step the last turn missed", () => {
    markTurnRitualBounced(root, "self", ["stop-hook.git_not_finalized"]);
    expect(render({ turnRitualNudge: "opencode" })).toStartWith(
      "Your previous turn ended with a closing step missing: your work was not committed and pushed. Turn ritual:",
    );
    markTurnRitualBounced(root, "self", ["stop-hook.rule_1_3", "stop-hook.rule_2_3"]);
    expect(render({ turnRitualNudge: "opencode" })).toContain(
      "missing: the closing status check did not pass; the final reply did not show the status output. ",
    );
    markTurnRitualBounced(root, "self", ["stop-hook.rule_3_3"]);
    expect(render({ turnRitualNudge: "claude-code" })).toStartWith(
      "The Stop hook refused your previous turn: the turn never ran `set-task`. Turn ritual:",
    );
    // A rule this version has no words for still brings the reminder back.
    markTurnRitualBounced(root, "self", ["stop-hook.some_later_rule"]);
    expect(render({ turnRitualNudge: "opencode" })).toStartWith(
      "Your previous turn ended with a closing step missing. Turn ritual:",
    );
  });

  test("the turn ritual asks for a caption only where a wall is published", () => {
    expect(render({ turnRitualNudge: "opencode" })).not.toContain("--broadcast-title");
    mkdirSync(join(root, ".harnery", "private"), { recursive: true });
    writeFileSync(join(root, ".harnery", "private", "codec-broadcast.json"), "{}", "utf8");
    expect(render({ turnRitualNudge: "opencode" })).toContain("--broadcast-title");
  });

  test("the turn ritual reminder appears only when it is news", () => {
    expect(render({ turnRitualNudge: "claude-code" })).toContain("Turn ritual:");
    expect(render({ turnRitualNudge: "claude-code" })).toBe("");
    expect(render({ turnRitualNudge: "claude-code" })).toBe("");

    markTurnRitualBounced(root, "self");
    const afterBounce = render({ turnRitualNudge: "claude-code" });
    expect(afterBounce).toContain("The Stop hook refused your previous turn");
    expect(afterBounce).toContain("Turn ritual:");
    expect(render({ turnRitualNudge: "claude-code" })).toBe("");

    // A compaction advances the context generation and drops the old reminder.
    const dir = join(
      root,
      ".harnery",
      "context",
      createHash("sha256").update("self").digest("hex").slice(0, 24),
    );
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "state.json"), JSON.stringify({ generation: 2 }), "utf8");
    expect(render({ turnRitualNudge: "claude-code" })).toContain("Turn ritual:");
    expect(render({ turnRitualNudge: "claude-code" })).toBe("");
  });

  test("peer changes refresh the semantic hash from canonical V3 claims", () => {
    seedV3Session(root, "peer", {
      name: "Adelaide",
      task: "review docs",
      claims: ["docs/x.md"],
    });
    const first = render();
    expect(first).toContain("agent-Adelaide");
    expect(first).toContain("docs/x.md");
    expect(render()).toBe("");
    expect(existsSync(join(root, ".harnery", ".last-peer-hash.self"))).toBe(true);
  });

  test("a peer that only changes activity does not reprint the table", () => {
    seedV3Session(root, "peer", { name: "Adelaide", claims: ["docs/x.md"] });
    expect(render()).toContain("agent-Adelaide");
    const before = peerActivity("peer");
    const route = resolveLiveEventLedgerRouteV3(root);
    if (route.state !== "v3") throw new Error("expected V3 route");
    recordLiveHookSignalV3({
      coordRoot: root,
      route,
      eventName: "user-prompt-submit",
      adapter: "codex",
      instanceId: "peer",
      payload: { session_id: "peer", turn_id: "peer-turn-1", raw: {} },
    });
    expect(peerActivity("peer")).not.toBe(before);
    expect(render()).toBe("");

    // A new claim is news and reprints.
    seedV3Session(root, "peer", { name: "Adelaide", claims: ["docs/y.md"] });
    expect(render()).toContain("docs/y.md");
    // A peer arriving is news and reprints.
    seedV3Session(root, "peer2", { name: "Bruno" });
    expect(render()).toContain("agent-Bruno");
    // A lifecycle change is news and reprints.
    seedV3Session(root, "peer2", { name: "Bruno", lifecycle: "done" });
    expect(render()).toContain("lifecycle=done");
  });

  test("an empty task produces one deduplicated focus nudge", () => {
    seedV3Session(root, "unset", { name: "Nora" });
    const opts = {
      coordRoot: root,
      instanceId: "unset",
      sessionId: "unset",
      taskNudge: true,
    };
    expect(renderPromptContext(opts)).toContain("set-task");
    expect(renderPromptContext(opts)).toBe("");
  });

  test("session-name nudges cover unminted, pending, shown, and re-minted states", () => {
    const cachePath = join(root, ".harnery", "active", "self.json");
    const updateSelf = (fields: Record<string, unknown>) => {
      const row = JSON.parse(readFileSync(cachePath, "utf8")) as Record<string, unknown>;
      for (const [key, value] of Object.entries(fields)) {
        if (value === undefined) delete row[key];
        else row[key] = value;
      }
      writeFileSync(cachePath, JSON.stringify(row), "utf8");
    };

    updateSelf({ suggested_session_name: undefined, session_name_seen_for: undefined });
    const unminted = render({ sessionNameNudge: true });
    expect(unminted).toContain("has no name yet");
    expect(render({ sessionNameNudge: true })).toContain("has no name yet");

    const name = "Agent Maya - Current focus";
    updateSelf({ suggested_session_name: name });
    const pending = render({ sessionNameNudge: true });
    expect(pending).toContain("still pending display");
    expect(pending).toContain(`\`\`\`\n${name}\n\`\`\``);
    expect(render({ sessionNameNudge: true })).toBe("");
    updateSelf({ task: "A different current focus", task_updated_at: new Date().toISOString() });
    expect(render({ sessionNameNudge: true })).toBe("");

    updateSelf({ session_name_seen_for: name });
    expect(render({ sessionNameNudge: true })).toBe("");

    const reminted = "[DONE] Agent Maya - Current focus";
    updateSelf({ suggested_session_name: reminted });
    expect(render({ sessionNameNudge: true })).toContain(reminted);
  });

  test("the name block keeps today's exact wording", () => {
    updateSelfRow({ suggested_session_name: undefined, session_name_seen_for: undefined });
    expect(render({ sessionNameNudge: true })).toBe(
      'This session has no name yet: run `harn agents set-task "<2-5 word session topic>"` as your first tool call. ' +
        "When it returns `first_of_session: true`, send its `suggested_session_name` as the exact fenced block requested by the PostToolUse instruction before any prose or another tool call. " +
        "Then continue with the task; that `set-task` also satisfies this turn's focus declaration.",
    );
    const name = "Agent Maya - Current focus";
    updateSelfRow({ suggested_session_name: name, session_title_surface: "name-block" });
    expect(render({ sessionNameNudge: true })).toBe(
      `This session name is still pending display. Before any prose or another tool call, send this exact block as your next assistant text:\n\n\`\`\`\n${name}\n\`\`\``,
    );
  });

  test("a T3 Code session is nudged toward the thread rename", () => {
    const thread = "0f8c5c3e-6a3b-4c1e-9d43-2f0a7b9e1c55";
    const env = { T3CODE_THREAD_ID: thread };
    updateSelfRow({ suggested_session_name: undefined, session_name_seen_for: undefined });
    const unminted = render({ sessionNameNudge: true, env });
    expect(unminted).toContain("has no name yet");
    expect(unminted).toContain(
      "follow the title instruction in that command's result before any prose or another tool call.",
    );
    expect(unminted).not.toContain("exact fenced block");
    // A delegated child thread keeps the name block.
    expect(
      render({ sessionNameNudge: true, env: { T3CODE_THREAD_ID: "thread:delegated-task:x" } }),
    ).toContain("exact fenced block");

    const name = "Agent Maya - Current focus";
    updateSelfRow({
      suggested_session_name: name,
      session_title_surface: "t3-code",
      session_title_client_thread: thread,
    });
    // The stored surface applies even when the hook process lacks the env.
    const pending = render({ sessionNameNudge: true });
    expect(pending).toBe(
      t3CodeSurface.reminder(name, { adapter: "codex", env: {}, clientThreadId: thread }),
    );

    // After the rename failed, the name block is owed for that title.
    clearNudgeHash();
    updateSelfRow({ session_title_fallback_for: name });
    expect(render({ sessionNameNudge: true })).toContain("still pending display");
  });

  test("a pending title is asked for again when it moves to another surface", () => {
    const name = "Agent Maya - Current focus";
    updateSelfRow({
      suggested_session_name: name,
      session_name_seen_for: undefined,
      session_title_surface: "name-block",
    });
    expect(render({ sessionNameNudge: true })).toContain("send this exact block");
    expect(render({ sessionNameNudge: true })).toBe("");

    const thread = "0f8c5c3e-6a3b-4c1e-9d43-2f0a7b9e1c55";
    updateSelfRow({
      session_title_surface: "t3-code",
      session_title_client_thread: thread,
    });
    expect(render({ sessionNameNudge: true })).toBe(
      t3CodeSurface.reminder(name, { adapter: "codex", env: {}, clientThreadId: thread }),
    );
    expect(render({ sessionNameNudge: true })).toBe("");
  });

  test("the peer hash retains no rendered identities", () => {
    seedV3Session(root, "peer", { name: "Adelaide", claims: ["docs/x.md"] });
    render();
    const hash = readFileSync(join(root, ".harnery", ".last-peer-hash.self"), "utf8");
    expect(hash).toMatch(/^[0-9a-f]{16}$/);
    expect(hash).not.toContain("Adelaide");
  });
});

function updateSelfRow(fields: Record<string, unknown>): void {
  const cachePath = join(root, ".harnery", "active", "self.json");
  const row = JSON.parse(readFileSync(cachePath, "utf8")) as Record<string, unknown>;
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined) delete row[key];
    else row[key] = value;
  }
  writeFileSync(cachePath, JSON.stringify(row), "utf8");
}

function clearNudgeHash(): void {
  rmSync(join(root, ".harnery", ".last-task-nudge-hash.self"), { force: true });
}

function peerActivity(id: string): string | undefined {
  return readLiveCoordinationRows(root).find((row) => row.instance_id === id)?.activity;
}

function render(extra: Record<string, unknown> = {}): string {
  return renderPromptContext({
    coordRoot: root,
    instanceId: "self",
    sessionId: "self",
    // Never inherit a client thread id from the developer's own shell.
    env: {},
    ...extra,
  });
}

describe("renderPeerTable", () => {
  const nowMs = Date.parse("2026-10-31T15:00:00Z");
  const iso = (agoSec: number) => new Date(nowMs - agoSec * 1000).toISOString();
  const peer = (id: string, agoSec: number, extra: Record<string, unknown> = {}) => ({
    instance_id: id,
    name: `P${id}`,
    session_id: `s-${id}`,
    kind: "session",
    started_at: iso(agoSec + 60),
    last_heartbeat: iso(agoSec),
    activity: "working" as const,
    task_state: "active" as const,
    ...extra,
  });
  const table = (peers: ReturnType<typeof peer>[]) =>
    renderPeerTable({ peers, remote: [], mySessionId: "me", nowMs, freshnessSeconds: 600 });

  test("peers past the freshness window are counted, not listed", () => {
    const peers = [
      ...Array.from({ length: 8 }, (_, i) => peer(`live${i}`, 30)),
      ...Array.from({ length: 30 }, (_, i) => peer(`old${i}`, 3600)),
    ];
    const out = table(peers).table;
    expect(out.match(/^ {2}- agent-/gm)).toHaveLength(8);
    expect(out).not.toContain("Pold");
    expect(out).toContain("+30 more (30 with no recent heartbeat)");
  });

  test("no live peers prints nothing, and a peer going stale changes the key", () => {
    expect(table([peer("a", 3600)]).table).toBe("");
    const fresh = table([peer("a", 30), peer("b", 30)]).hash;
    expect(table([peer("a", 30), peer("b", 3600)]).hash).not.toBe(fresh);
  });

  test("activity and task changes keep the key; claims and lifecycle change it", () => {
    const base = table([peer("a", 30)]).hash;
    expect(table([peer("a", 30, { activity: "idle", task: "other" })]).hash).toBe(base);
    expect(table([peer("a", 30, { files_touched: ["x.ts"] })]).hash).not.toBe(base);
    expect(table([peer("a", 30, { task_state: "done" })]).hash).not.toBe(base);
  });

  test("unnamed and duplicate names render as one full, distinct name", () => {
    const out = table([
      peer("01a171dc-b571-72c3-b4b7-5d5a9612a322", 30, { name: undefined }),
      peer("01a171dc-b969-7fc2-8407-a0a559c7b9f9", 30, { name: undefined }),
      peer("wf-2026-10-25T07-00-48-619Z-7c0c84-a4", 30, { name: undefined }),
      peer("one", 30, { name: "Amelia" }),
      peer("two", 30, { name: "Amelia" }),
    ]).table;
    expect(out).toContain("agent-01a171dc-b571-72c3-b4b7-5d5a9612a322 ");
    expect(out).toContain("agent-01a171dc-b969-7fc2-8407-a0a559c7b9f9 ");
    expect(out).toContain("agent-wf-2026-10-25T07-00-48-619Z-7c0c84-a4 ");
    expect(out).toContain("agent-Amelia (one)");
    expect(out).toContain("agent-Amelia (two)");
  });
});

describe("renderPeerTable remote detail", () => {
  const nowMs = Date.parse("2026-10-31T15:00:00Z");
  const iso = (agoSec: number) => new Date(nowMs - agoSec * 1000).toISOString();
  const local = [
    {
      instance_id: "l1",
      name: "Lena",
      session_id: "s-l1",
      kind: "session",
      started_at: iso(120),
      last_heartbeat: iso(30),
      activity: "working" as const,
      task_state: "active" as const,
    },
  ];
  const agent = (id: string, task: string, files: string[] = []) => ({
    instance_id: id,
    name: `R${id}`,
    activity: "working" as const,
    task_state: "active" as const,
    task,
    files_touched: files,
    started_at: iso(300),
    last_heartbeat: iso(10),
  });
  const machine = (name: string, agents: ReturnType<typeof agent>[]) => ({
    machine: name,
    published_at: iso(10),
    age_secs: 10,
    agents,
  });
  const render = (
    remote: ReturnType<typeof machine>[],
    remoteDetail?: "full" | "summary" | "off",
  ) =>
    renderPeerTable({
      peers: local,
      remote,
      ...(remoteDetail ? { remoteDetail } : {}),
      mySessionId: "me",
      nowMs,
      freshnessSeconds: 600,
    });

  test("full mode caps remote rows across machines with a +N more tail", () => {
    const remote = [
      machine(
        "alpha",
        Array.from({ length: 7 }, (_, i) => agent(`a${i}`, `alpha task ${i}`)),
      ),
      machine(
        "beta",
        Array.from({ length: 7 }, (_, i) => agent(`b${i}`, `beta task ${i}`)),
      ),
    ];
    const out = render(remote).table;
    const section = out.slice(out.indexOf("Sessions on other machines"));
    expect(section.match(/^ {2}- agent-/gm)).toHaveLength(10);
    expect(section).toContain("+4 more");
    expect(section).toContain('"alpha task 0"');
  });

  test("summary mode prints one count line per machine, no tasks or files", () => {
    const remote = [
      machine("alpha", [agent("a1", "secret plan", ["src/private.ts"]), agent("a2", "x")]),
      machine("beta", [agent("b1", "other")]),
    ];
    const out = render(remote, "summary").table;
    expect(out).toContain("  - @alpha: 2 sessions");
    expect(out).toContain("  - @beta: 1 session");
    expect(out).not.toContain("secret plan");
    expect(out).not.toContain("src/private.ts");
    expect(out).not.toContain("agent-Ra1");
  });

  test("summary key ignores remote task and file changes but follows counts", () => {
    const base = render([machine("alpha", [agent("a1", "one", ["a.ts"])])], "summary").hash;
    const changed = render([machine("alpha", [agent("a1", "two", ["b.ts"])])], "summary").hash;
    expect(changed).toBe(base);
    const grown = render(
      [machine("alpha", [agent("a1", "one"), agent("a2", "two")])],
      "summary",
    ).hash;
    expect(grown).not.toBe(base);
    // In full mode a claim change is news.
    expect(render([machine("alpha", [agent("a1", "one", ["b.ts"])])]).hash).not.toBe(
      render([machine("alpha", [agent("a1", "one", ["a.ts"])])]).hash,
    );
  });

  test("off mode omits the section and its key", () => {
    const out = render([machine("alpha", [agent("a1", "secret")])], "off");
    expect(out.table).not.toContain("other machines");
    expect(out.hash).toBe(render([], "off").hash);
  });

  test("foldNameless counts unnamed sessions in the tail instead of listing them", () => {
    const unnamed = { ...local[0]!, instance_id: "n1", name: undefined, session_id: "s-n1" };
    const out = renderPeerTable({
      peers: [...local, unnamed],
      remote: [],
      mySessionId: "me",
      nowMs,
      freshnessSeconds: 600,
      foldNameless: true,
    }).table;
    expect(out).not.toContain("agent-n1");
    expect(out).not.toContain("agent-unknown");
    expect(out).toContain("+1 more (1 not yet named)");
  });
});
