import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { matchWriteIntent, parseWriteIntents } from "./attribution";
import { buildFilePatch } from "./patch";
import { isExcludedPath, isSecretPath, normalizeRelPath } from "./rules";
import { RepoChangeWatcher } from "./watcher";

describe("rules", () => {
  test("secret-looking paths are excluded", () => {
    for (const p of [
      ".env",
      "app/.env.local",
      "config/prod.env",
      ".credentials/vendor.env",
      "keys/server.pem",
      "home/.ssh/id_ed25519",
      "creds/service-account-prod.json",
      "docs/client_secret.json",
    ]) {
      expect(isSecretPath(p)).toBe(true);
      expect(isExcludedPath(p)).toBe(true);
    }
    expect(isSecretPath("src/environment.ts")).toBe(false);
  });

  test("build and tool directories are excluded", () => {
    expect(isExcludedPath("web/node_modules/x/index.js")).toBe(true);
    expect(isExcludedPath(".harnery/ledgers/v3/active.ndjson")).toBe(true);
    expect(isExcludedPath("web/.next/server/app.js")).toBe(true);
    expect(isExcludedPath("src/build.ts")).toBe(false);
  });

  test("client paths are normalized and cannot escape the root", () => {
    expect(normalizeRelPath("a/b.ts")).toBe("a/b.ts");
    expect(normalizeRelPath("a//b.ts")).toBe("a/b.ts");
    expect(normalizeRelPath("../etc/passwd")).toBeNull();
    expect(normalizeRelPath("/etc/passwd")).toBeNull();
    expect(normalizeRelPath("a/./b")).toBeNull();
    expect(normalizeRelPath("")).toBeNull();
  });
});

describe("buildFilePatch", () => {
  test("counts and renders a unified diff", () => {
    const patch = buildFilePatch("a\nb\nc\n", "a\nB\nc\nd\n");
    expect(patch.added).toBe(2);
    expect(patch.removed).toBe(1);
    expect(patch.hunks).toHaveLength(1);
    expect(patch.hunks[0].lines.map((line) => `${line.op}${line.text}`)).toEqual([
      " a",
      "-b",
      "+B",
      " c",
      "+d",
    ]);
  });

  test("added and deleted files", () => {
    expect(buildFilePatch(null, "x\ny\n").added).toBe(2);
    expect(buildFilePatch("x\n", null).removed).toBe(1);
  });

  test("truncates rendered lines but keeps whole-diff counts", () => {
    const after = `${Array.from({ length: 50 }, (_, i) => `line ${i}`).join("\n")}\n`;
    const patch = buildFilePatch(null, after, { lineLimit: 10 });
    expect(patch.added).toBe(50);
    expect(patch.truncated).toBe(true);
    expect(patch.omittedLines).toBe(40);
    expect(patch.hunks[0].lines).toHaveLength(10);
  });
});

describe("attribution", () => {
  const root = "/work/project";
  const line = (display: string, at: string, instance = "inst_abc", access = "write") =>
    JSON.stringify({
      event_type: "tool.requested",
      payload: { targets: [{ access, display, kind: "workspace_path" }], tool: { name: "Edit" } },
      scope: { instance_id: instance },
      time: { recorded_at: at },
    });

  test("parses write targets and relativizes absolute paths", () => {
    const text = [
      line("src/a.ts", "2026-01-01T00:00:00.000Z"),
      line("/work/project/src/b.ts", "2026-01-01T00:00:01.000Z"),
      line("/elsewhere/c.ts", "2026-01-01T00:00:02.000Z"),
      line("src/read.ts", "2026-01-01T00:00:03.000Z", "inst_abc", "read"),
      "{not json",
    ].join("\n");
    const intents = parseWriteIntents(text, root);
    expect(intents.map((intent) => intent.path)).toEqual(["src/a.ts", "src/b.ts"]);
    expect(intents[0].tool).toBe("Edit");
  });

  test("matches the newest intent inside the window", () => {
    const intents = parseWriteIntents(
      [
        line("src/a.ts", "2026-01-01T00:00:00.000Z", "inst_old"),
        line("src/a.ts", "2026-01-01T00:00:20.000Z", "inst_new"),
      ].join("\n"),
      root,
    );
    const at = Date.parse("2026-01-01T00:00:21.000Z");
    expect(matchWriteIntent(intents, "src/a.ts", at)?.instanceId).toBe("inst_new");
    expect(matchWriteIntent(intents, "src/other.ts", at)).toBeNull();
    expect(matchWriteIntent(intents, "src/a.ts", at + 120_000)).toBeNull();
  });
});

describe("RepoChangeWatcher", () => {
  const dirs: string[] = [];
  const watchers: RepoChangeWatcher[] = [];

  afterEach(() => {
    for (const watcher of watchers.splice(0)) watcher.close();
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  function gitInit(dir: string): void {
    const run = (...args: string[]) =>
      execFileSync("git", ["-C", dir, ...args], { stdio: "ignore" });
    run("init", "-q");
    run("config", "user.email", "test@example.com");
    run("config", "user.name", "Test");
    run("config", "commit.gpgsign", "false");
  }

  function makeRepo(): string {
    const dir = mkdtempSync(path.join(tmpdir(), "repo-changes-"));
    dirs.push(dir);
    gitInit(dir);
    mkdirSync(path.join(dir, "src"));
    writeFileSync(path.join(dir, ".gitignore"), "ignored/\n*.log\n");
    writeFileSync(path.join(dir, "src", "app.ts"), "one\ntwo\nthree\n");
    writeFileSync(path.join(dir, "src", "dirty.ts"), "base\n");
    execFileSync("git", ["-C", dir, "add", "."], { stdio: "ignore" });
    execFileSync("git", ["-C", dir, "commit", "-q", "-m", "init"], { stdio: "ignore" });
    // Modified before the watcher starts: its first card must show only the new save.
    writeFileSync(path.join(dir, "src", "dirty.ts"), "base\nearlier edit\n");
    return dir;
  }

  async function startWatcher(dir: string, ledger = ""): Promise<RepoChangeWatcher> {
    const watcher = new RepoChangeWatcher(dir, {
      debounceMs: 40,
      readLedgerTail: () => ledger,
      resolveName: (id) => (id === "inst_agent1" ? "agent-Test" : undefined),
    });
    watchers.push(watcher);
    await watcher.start();
    expect(watcher.getStatus().state).toBe("watching");
    return watcher;
  }

  async function settle(watcher: RepoChangeWatcher): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, 120));
    await watcher.idle();
  }

  test("reports a save as a diff against the last content seen", async () => {
    const dir = makeRepo();
    const watcher = await startWatcher(dir);
    writeFileSync(path.join(dir, "src", "app.ts"), "one\nTWO\nthree\n");
    await settle(watcher);
    writeFileSync(path.join(dir, "src", "app.ts"), "one\nTWO\nthree\nfour\n");
    await settle(watcher);
    const changes = watcher.snapshot();
    expect(changes).toHaveLength(2);
    expect(changes[0]).toMatchObject({ path: "src/app.ts", kind: "modified" });
    expect(changes[0].patch).toMatchObject({ added: 1, removed: 1 });
    expect(changes[1].patch).toMatchObject({ added: 1, removed: 0 });
    expect(changes[1].seq).toBeGreaterThan(changes[0].seq);
  });

  test("a file dirty at start diffs from its content at start", async () => {
    const dir = makeRepo();
    const watcher = await startWatcher(dir);
    writeFileSync(path.join(dir, "src", "dirty.ts"), "base\nearlier edit\nnew line\n");
    await settle(watcher);
    const [change] = watcher.snapshot();
    expect(change.patch).toMatchObject({ added: 1, removed: 0 });
    expect(change.patch.hunks[0].lines.filter((l) => l.op === "+").map((l) => l.text)).toEqual([
      "new line",
    ]);
    const full = await watcher.fullDiff("src/dirty.ts");
    expect("patch" in full && full.patch.added).toBe(2);
  });

  test("new files, new folders and deletions are reported; ignored and secret files are not", async () => {
    const dir = makeRepo();
    const watcher = await startWatcher(dir);
    mkdirSync(path.join(dir, "ignored"));
    writeFileSync(path.join(dir, "ignored", "x.ts"), "hidden\n");
    writeFileSync(path.join(dir, "debug.log"), "noise\n");
    writeFileSync(path.join(dir, ".env"), "TOKEN=abc\n");
    writeFileSync(path.join(dir, "src", "new.ts"), "hello\n");
    mkdirSync(path.join(dir, "src", "nested"));
    await settle(watcher);
    writeFileSync(path.join(dir, "src", "nested", "deep.ts"), "deep\n");
    await settle(watcher);
    unlinkSync(path.join(dir, "src", "app.ts"));
    await settle(watcher);
    const summary = watcher.snapshot().map((change) => `${change.kind}:${change.path}`);
    expect(summary).toEqual(["added:src/new.ts", "added:src/nested/deep.ts", "deleted:src/app.ts"]);
    expect(await watcher.fullDiff(".env")).toMatchObject({ status: 403 });
    expect(await watcher.fullDiff("ignored/x.ts")).toMatchObject({ status: 403 });
    expect(await watcher.fullDiff("../outside")).toMatchObject({ status: 400 });
  });

  test("credits the agent whose write tool named the file", async () => {
    const dir = makeRepo();
    const ledger = JSON.stringify({
      event_type: "tool.requested",
      payload: { targets: [{ access: "write", display: "src/app.ts" }], tool: { name: "Edit" } },
      scope: { instance_id: "inst_agent1" },
      time: { recorded_at: new Date().toISOString() },
    });
    const watcher = await startWatcher(dir, ledger);
    writeFileSync(path.join(dir, "src", "app.ts"), "changed\n");
    await settle(watcher);
    expect(watcher.snapshot()[0].agent).toEqual({
      name: "agent-Test",
      instanceId: "inst_agent1",
      tool: "Edit",
    });
  });

  test("subscribers receive each change", async () => {
    const dir = makeRepo();
    const watcher = await startWatcher(dir);
    const seen: string[] = [];
    const stop = watcher.subscribe((change) => seen.push(change.path));
    writeFileSync(path.join(dir, "src", "app.ts"), "x\n");
    await settle(watcher);
    stop();
    expect(seen).toEqual(["src/app.ts"]);
  });
});
