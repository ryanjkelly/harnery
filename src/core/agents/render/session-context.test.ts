import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initializeV3Fixture, seedV3Session } from "../../../../tests/helpers/event-v3-runtime.ts";
import { removeDir } from "../../../../tests/helpers/remove-dir.ts";
import { renderPromptContext } from "./prompt-context.ts";
import { checkWiring, renderSessionContext } from "./session-context.ts";

let root: string;

beforeEach(() => {
  root = join(
    tmpdir(),
    `agent-coord-session-test-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
  );
  initializeV3Fixture(root);
});

afterEach(() => {
  try {
    removeDir(root);
  } catch {
    /* swallow */
  }
});

describe("renderSessionContext", () => {
  test("self-only, no peers → just self-name line", () => {
    const out = renderSessionContext({
      coordRoot: root,
      instanceId: "self",
      sessionId: "self",
      agentName: "Maya",
    });
    expect(out).toContain("You are agent-Maya.");
    expect(out).not.toContain("(Cursor)");
    expect(out).not.toContain("(Codex)");
  });

  test("self-name line asserts authority over an inherited name", () => {
    const out = renderSessionContext({
      coordRoot: root,
      instanceId: "self",
      sessionId: "self",
      agentName: "Maya",
    });
    expect(out).toContain(
      "Any different agent name in earlier context was inherited from another session; this one is authoritative.",
    );
  });

  test("recorded fork lineage names the parent in the authority clause", () => {
    writeFileSync(
      join(root, ".harnery", ".name-history"),
      `${[
        JSON.stringify({
          instance_id: "parent-1",
          name: "Hazel",
          kind: "session",
          source: "pool",
          ts: "2026-01-01T00:00:00Z",
        }),
        JSON.stringify({
          instance_id: "self",
          name: "Maya",
          kind: "session",
          source: "pool",
          forked_from: "parent-1",
          ts: "2026-01-01T00:01:00Z",
        }),
      ].join("\n")}\n`,
    );
    const out = renderSessionContext({
      coordRoot: root,
      instanceId: "self",
      sessionId: "self",
      agentName: "Maya",
    });
    expect(out).toContain("You are agent-Maya.");
    expect(out).toContain("branched from agent-Hazel's session");
    expect(out).not.toContain("was inherited from another session");
  });

  test("a live fork parent is named with its task and files, and ending it is forbidden", () => {
    seedV3Session(root, "parent-1", {
      name: "Xola",
      task: "Checkout redesign",
      claims: ["docs/plans/checkout.md", "src/checkout.ts"],
    });
    writeFileSync(
      join(root, ".harnery", ".name-history"),
      `${[
        JSON.stringify({
          instance_id: "parent-1",
          name: "Xola",
          kind: "session",
          source: "pool",
          ts: "2026-10-06T19:33:00Z",
        }),
        JSON.stringify({
          instance_id: "self",
          name: "Tammy",
          kind: "session",
          source: "pool",
          forked_from: "parent-1",
          fork: true,
          fork_checked: true,
          ts: "2026-10-07T13:36:35Z",
        }),
      ].join("\n")}\n`,
    );
    const out = renderSessionContext({
      coordRoot: root,
      instanceId: "self",
      sessionId: "self",
      agentName: "Tammy",
    });
    expect(out).toContain(
      'forked from agent-Xola, which is still running as a separate session on "Checkout redesign" and holds 2 files',
    );
    expect(out).toContain("belong to agent-Xola, not to you");
    expect(out).toContain("Do not end, release, or finalize that session");
    expect(out).toContain("agent-Xola [your fork parent, live]");
  });

  test("a declared fork with no resolved parent still gets the fork notice", () => {
    writeFileSync(
      join(root, ".harnery", ".name-history"),
      `${JSON.stringify({ instance_id: "self", name: "Tammy", kind: "session", source: "pool", fork: true, ts: "2026-10-07T13:36:35Z" })}\n`,
    );
    const out = renderSessionContext({
      coordRoot: root,
      instanceId: "self",
      sessionId: "self",
      agentName: "Tammy",
    });
    expect(out).toContain("forked from another session, which may still be running");
    expect(out).not.toContain("this one is authoritative");
  });

  test("a parent sees its live fork labeled in the peer table", () => {
    seedV3Session(root, "fork-1", { name: "Tammy" });
    writeFileSync(
      join(root, ".harnery", ".name-history"),
      `${[
        JSON.stringify({
          instance_id: "self",
          name: "Xola",
          kind: "session",
          source: "pool",
          ts: "2026-10-06T19:33:00Z",
        }),
        JSON.stringify({
          instance_id: "fork-1",
          name: "Tammy",
          kind: "session",
          source: "pool",
          forked_from: "self",
          fork: true,
          ts: "2026-10-07T13:36:35Z",
        }),
      ].join("\n")}\n`,
    );
    const out = renderSessionContext({
      coordRoot: root,
      instanceId: "self",
      sessionId: "self",
      agentName: "Xola",
    });
    expect(out).toContain("agent-Tammy [your fork]");
    expect(out).toContain("this one is authoritative");
  });

  test("platformLabel renders adapter suffix on self-name", () => {
    const out = renderSessionContext({
      coordRoot: root,
      instanceId: "self",
      sessionId: "self",
      agentName: "Maya",
      platformLabel: "Cursor",
    });
    expect(out).toContain("You are agent-Maya (Cursor).");
  });

  test("with peer present → renders peer table", () => {
    seedV3Session(root, "peer", {
      name: "Adelaide",
      claims: ["docs/x.md"],
      lifecycle: "blocked",
      lifecycleReason: "waiting for approval",
    });
    const out = renderSessionContext({
      coordRoot: root,
      instanceId: "self",
      sessionId: "self",
      agentName: "Maya",
    });
    expect(out).toContain("agent-Adelaide");
    expect(out).toContain("activity=idle");
    expect(out).toContain("lifecycle=blocked: waiting for approval");
  });
});

describe("checkWiring (portable commit-guard detection)", () => {
  // Initialize a real git repo at `dir` with core.hooksPath pointing at a
  // custom dir, so the test exercises the same `git rev-parse --git-path hooks`
  // resolution the production check uses — with no path-convention assumption.
  function gitInitWithHooks(dir: string, hooksRel: string): string {
    spawnSync("git", ["-C", dir, "init", "-q"], { encoding: "utf8" });
    spawnSync("git", ["-C", dir, "config", "core.hooksPath", hooksRel], { encoding: "utf8" });
    const hooksDir = join(dir, hooksRel);
    mkdirSync(hooksDir, { recursive: true });
    return hooksDir;
  }

  test("pre-commit that invokes the guard → no issue", () => {
    const hooks = gitInitWithHooks(root, "scripts/hooks");
    writeFileSync(
      join(hooks, "pre-commit"),
      "#!/usr/bin/env bash\nagent-coord verdict --rule=commit\n",
    );
    expect(checkWiring(root)).toEqual([]);
  });

  test("pre-commit present but NOT invoking the guard → issue", () => {
    const hooks = gitInitWithHooks(root, "scripts/hooks");
    writeFileSync(join(hooks, "pre-commit"), "#!/usr/bin/env bash\necho hi\n");
    const issues = checkWiring(root);
    expect(issues.length).toBe(1);
    expect(issues[0]).toContain("parent repo");
  });

  test("no pre-commit at the effective hooks dir → issue", () => {
    gitInitWithHooks(root, "scripts/hooks");
    expect(checkWiring(root).length).toBe(1);
  });

  test("detection is path-agnostic: a non-conventional hooksPath still passes", () => {
    // core.hooksPath = .githooks (NOT scripts/hooks). The old check hardcoded
    // scripts/hooks and would have falsely flagged this; the portable check
    // resolves the real dir and only cares that the guard is invoked.
    const hooks = gitInitWithHooks(root, ".githooks");
    writeFileSync(join(hooks, "pre-commit"), "#!/bin/sh\nexec agent-hook pre-commit\n");
    expect(checkWiring(root)).toEqual([]);
  });

  test("default .git/hooks location (no core.hooksPath) is honored", () => {
    spawnSync("git", ["-C", root, "init", "-q"], { encoding: "utf8" });
    const hooksDir = join(root, ".git", "hooks");
    expect(existsSync(hooksDir)).toBe(true);
    writeFileSync(join(hooksDir, "pre-commit"), "#!/bin/sh\nagent-coord verdict\n");
    expect(checkWiring(root)).toEqual([]);
  });

  test("an absolute core.hooksPath is honored on every platform", () => {
    // On Windows git prints a drive path (C:/...), which does not start with "/".
    const hooks = join(root, "shared-hooks");
    spawnSync("git", ["-C", root, "init", "-q"], { encoding: "utf8" });
    spawnSync("git", ["-C", root, "config", "core.hooksPath", hooks.replaceAll("\\", "/")], {
      encoding: "utf8",
    });
    mkdirSync(hooks, { recursive: true });
    writeFileSync(join(hooks, "pre-commit"), "#!/bin/sh\nagent-coord verdict\n");
    expect(checkWiring(root)).toEqual([]);
  });
});

describe("renderSessionContext peer table", () => {
  test("stale and unnamed peers fold into +N more; agent-unknown never prints", () => {
    seedV3Session(root, "named", { name: "Adelaide" });
    seedV3Session(root, "nameless", {});
    const out = renderSessionContext({
      coordRoot: root,
      instanceId: "self",
      sessionId: "self",
      agentName: "Maya",
    });
    expect(out).toContain("agent-Adelaide");
    expect(out).not.toContain("agent-unknown");
    expect(out).not.toContain("agent-nameless");
    expect(out).toMatch(/\+1 more \(.*not yet named\)/);
  });

  test("seeds .last-peer-hash so the immediately following first prompt does not repeat the same peer table", () => {
    seedV3Session(root, "self", { name: "Maya" });
    seedV3Session(root, "named", { name: "Adelaide" });
    const sessionOut = renderSessionContext({
      coordRoot: root,
      instanceId: "self",
      sessionId: "self",
      agentName: "Maya",
    });
    expect(sessionOut).toContain("agent-Adelaide");

    const firstPromptOut = renderPromptContext({
      coordRoot: root,
      instanceId: "self",
      sessionId: "self",
    });
    expect(firstPromptOut).not.toContain("agent-Adelaide");
  });
});
