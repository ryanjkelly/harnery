import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeDir } from "../../../tests/helpers/remove-dir.ts";
import {
  applyDiscard,
  createStrayHold,
  HOLD_SLUG,
  kindOf,
  listStrayHolds,
  parsePorcelainZ,
  planDiscard,
  readHoldManifest,
  repoTargets,
  restoreHold,
  scanStrays,
} from "./index.ts";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) removeDir(root);
});

function git(dir: string, ...args: string[]): string {
  const result = spawnSync(
    "git",
    ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", ...args],
    { cwd: dir, encoding: "utf8", windowsHide: true },
  );
  if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout;
}

/** A committed repository with `tracked.txt` and `keep/notes.md`. */
function repo(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "harnery-strays-")));
  roots.push(root);
  git(root, "init", "-q");
  git(root, "config", "core.autocrlf", "false");
  writeFileSync(join(root, "tracked.txt"), "original\n");
  mkdirSync(join(root, "keep"));
  writeFileSync(join(root, "keep", "notes.md"), "notes\n");
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "init");
  return root;
}

function age(path: string, hours: number, now = Date.now()): void {
  const when = new Date(now - hours * 3_600_000);
  utimesSync(path, when, when);
}

describe("porcelain parsing", () => {
  test("classifies status letters and skips rename origins", () => {
    const rows = parsePorcelainZ(
      [
        "?? new file.txt",
        " M tracked.txt",
        "R  moved.txt",
        "old.txt",
        " D gone.txt",
        "A  added.txt",
        "UU both.txt",
        "",
      ].join("\0"),
    );
    expect(rows.map((row) => [row.path, row.kind])).toEqual([
      ["new file.txt", "untracked"],
      ["tracked.txt", "modified"],
      ["moved.txt", "renamed"],
      ["gone.txt", "deleted"],
      ["added.txt", "added"],
      ["both.txt", "conflict"],
    ]);
    expect(kindOf("AM")).toBe("added");
    expect(kindOf("MM")).toBe("modified");
  });
});

describe("scanStrays", () => {
  test("finds untracked and modified files and sorts them by age", () => {
    const root = repo();
    const now = Date.now();
    writeFileSync(join(root, "tracked.txt"), "edited\n");
    writeFileSync(join(root, "old dump.json"), "{}");
    writeFileSync(join(root, "fresh.log"), "x");
    mkdirSync(join(root, "build"));
    writeFileSync(join(root, "build", "out.js"), "1");
    age(join(root, "tracked.txt"), 72, now);
    age(join(root, "old dump.json"), 100, now);
    age(join(root, "fresh.log"), 1, now);
    age(join(root, "build", "out.js"), 60, now);
    age(join(root, "build"), 60, now);

    const report = scanStrays(repoTargets(root), { minAgeHours: 48, now: new Date(now) });
    expect(report.claims_verified).toBe(true);
    expect(report.strays.map((entry) => entry.root_path)).toEqual([
      "old dump.json",
      "tracked.txt",
      "build/",
    ]);
    expect(report.strays.map((entry) => entry.kind)).toEqual([
      "untracked",
      "modified",
      "untracked",
    ]);
    expect(report.recent.map((entry) => entry.root_path)).toEqual(["fresh.log"]);
    expect(report.strays[2]?.files).toBe(1);

    const all = scanStrays(repoTargets(root), { minAgeHours: 0, now: new Date(now) });
    expect(all.strays).toHaveLength(4);
    expect(all.recent).toHaveLength(0);
  });

  test("a folder with one recently changed file stays recent", () => {
    const root = repo();
    const now = Date.now();
    mkdirSync(join(root, "out"));
    writeFileSync(join(root, "out", "a.txt"), "a");
    writeFileSync(join(root, "out", "b.txt"), "b");
    age(join(root, "out", "a.txt"), 100, now);
    age(join(root, "out"), 100, now);
    const report = scanStrays(repoTargets(root), { now: new Date(now) });
    expect(report.strays).toHaveLength(0);
    expect(report.recent.map((entry) => entry.root_path)).toEqual(["out/"]);
  });

  test("paths claimed by a live agent are held, never strays", () => {
    const root = repo();
    writeFileSync(join(root, "claimed.txt"), "mine");
    mkdirSync(join(root, "dir"));
    writeFileSync(join(root, "dir", "inner.txt"), "inner");
    writeFileSync(join(root, "loose.txt"), "loose");
    const report = scanStrays(repoTargets(root), {
      minAgeHours: 0,
      claims: [
        { path: join(root, "claimed.txt"), holder: "Peer" },
        { path: join(root, "dir", "inner.txt"), holder: "Other" },
      ],
    });
    expect(report.held.map((entry) => [entry.root_path, entry.held_by]).sort()).toEqual([
      ["claimed.txt", "Peer"],
      ["dir/", "Other"],
    ]);
    expect(report.strays.map((entry) => entry.root_path)).toEqual(["loose.txt"]);
  });

  test("unverified claims are reported and hide nothing", () => {
    const root = repo();
    writeFileSync(join(root, "x.txt"), "x");
    const report = scanStrays(repoTargets(root), { minAgeHours: 0, claims: null });
    expect(report.claims_verified).toBe(false);
    expect(report.strays).toHaveLength(1);
  });

  test("ignores Harnery's own state folder and scans initialized submodules", () => {
    const root = repo();
    mkdirSync(join(root, ".harnery", "artifacts"), { recursive: true });
    writeFileSync(join(root, ".harnery", "artifacts", "x"), "x");
    const sub = join(root, "vendor-sub");
    mkdirSync(sub);
    git(sub, "init", "-q");
    git(sub, "config", "core.autocrlf", "false");
    writeFileSync(join(sub, "a.txt"), "a");
    git(sub, "add", "-A");
    git(sub, "commit", "-q", "-m", "sub");
    writeFileSync(join(sub, "stray.txt"), "s");

    const targets = repoTargets(root, ["vendor-sub", "missing-sub"]);
    expect(targets.map((target) => target.name)).toEqual([".", "vendor-sub"]);
    const report = scanStrays(targets, { minAgeHours: 0 });
    const paths = report.strays.map((entry) => entry.root_path);
    expect(paths).toContain("vendor-sub/stray.txt");
    expect(paths.some((path) => path.startsWith(".harnery"))).toBe(false);
  });

  test("scanning is read-only", () => {
    const root = repo();
    writeFileSync(join(root, "tracked.txt"), "edited\n");
    writeFileSync(join(root, "new.txt"), "new");
    const before = git(root, "status", "--porcelain");
    const head = git(root, "rev-parse", "HEAD");
    scanStrays(repoTargets(root), { minAgeHours: 0 });
    expect(git(root, "status", "--porcelain")).toBe(before);
    expect(git(root, "rev-parse", "HEAD")).toBe(head);
  });
});

describe("discard and restore", () => {
  function setup() {
    const root = repo();
    writeFileSync(join(root, "tracked.txt"), "edited\n");
    writeFileSync(join(root, "scratch.txt"), "scratch bytes");
    mkdirSync(join(root, "dump", "deep"), { recursive: true });
    writeFileSync(join(root, "dump", "deep", "data.bin"), Buffer.from([0, 1, 2, 255]));
    writeFileSync(join(root, "staged-new.txt"), "staged");
    git(root, "add", "staged-new.txt");
    const repos = repoTargets(root);
    const report = scanStrays(repos, { minAgeHours: 0 });
    return { root, repos, scanned: [...report.strays, ...report.held] };
  }

  test("plans without touching disk and refuses unknown or claimed paths", () => {
    const { root, repos } = setup();
    const report = scanStrays(repos, {
      minAgeHours: 0,
      claims: [{ path: join(root, "scratch.txt"), holder: "Peer" }],
    });
    const plan = planDiscard(
      ["tracked.txt", "./scratch.txt", "nope.txt"],
      [...report.strays, ...report.held],
      repos,
    );
    expect(plan.items.map((item) => item.root_path)).toEqual(["tracked.txt"]);
    expect(plan.items[0]?.in_head).toBe(true);
    expect(plan.refused.map((row) => row.path)).toEqual(["./scratch.txt", "nope.txt"]);
    expect(plan.refused[0]?.reason).toContain("Peer");
    expect(readFileSync(join(root, "tracked.txt"), "utf8")).toBe("edited\n");
  });

  test("discard copies bytes into a hold, then restore round-trips", () => {
    const { root, repos, scanned } = setup();
    const plan = planDiscard(
      ["tracked.txt", "scratch.txt", "dump/", "staged-new.txt"],
      scanned,
      repos,
    );
    expect(plan.refused).toEqual([]);
    const hold = createStrayHold(root, { reason: "test" });
    expect(hold.path).toContain(HOLD_SLUG);
    const manifest = applyDiscard(plan, repos, hold.path, { holdId: hold.holdId, reason: "test" });

    expect(manifest.state).toBe("discarded");
    expect(manifest.items.every((item) => item.discarded)).toBe(true);
    expect(readFileSync(join(root, "tracked.txt"), "utf8")).toBe("original\n");
    expect(existsSync(join(root, "scratch.txt"))).toBe(false);
    expect(existsSync(join(root, "dump"))).toBe(false);
    expect(existsSync(join(root, "staged-new.txt"))).toBe(false);
    expect(git(root, "status", "--porcelain", "--", ".", ":!.harnery")).toBe("");
    expect(readFileSync(join(hold.path, "files", "tracked.txt"), "utf8")).toBe("edited\n");
    expect(readFileSync(join(hold.path, "files", "dump", "deep", "data.bin"))).toEqual(
      Buffer.from([0, 1, 2, 255]),
    );
    expect(readHoldManifest(hold.path).hold_id).toBe(hold.holdId);
    expect(listStrayHolds(root).map((row) => [row.hold_id, row.state, row.items])).toEqual([
      [hold.holdId, "discarded", 4],
    ]);

    const preview = restoreHold(hold.path, repos, { apply: false });
    expect(preview.applied).toBe(false);
    expect(preview.steps.every((step) => !step.conflict && !step.blocked)).toBe(true);
    expect(existsSync(join(root, "scratch.txt"))).toBe(false);

    const restored = restoreHold(hold.path, repos, { apply: true });
    expect(restored.applied).toBe(true);
    expect(readFileSync(join(root, "tracked.txt"), "utf8")).toBe("edited\n");
    expect(readFileSync(join(root, "scratch.txt"), "utf8")).toBe("scratch bytes");
    expect(readFileSync(join(root, "dump", "deep", "data.bin"))).toEqual(
      Buffer.from([0, 1, 2, 255]),
    );
    expect(readFileSync(join(root, "staged-new.txt"), "utf8")).toBe("staged");
    expect(readHoldManifest(hold.path).state).toBe("restored");
    expect(() => restoreHold(hold.path, repos, { apply: true })).toThrow("already restored");
  });

  test("a deleted tracked file is brought back, and restore deletes it again", () => {
    const root = repo();
    const repos = repoTargets(root);
    rmSync(join(root, "keep", "notes.md"));
    const report = scanStrays(repos, { minAgeHours: 0 });
    const plan = planDiscard(["keep/notes.md"], report.strays, repos);
    expect(plan.items[0]?.kind).toBe("deleted");
    expect(plan.items[0]?.had_content).toBe(false);
    const hold = createStrayHold(root, { reason: "deleted" });
    applyDiscard(plan, repos, hold.path, { holdId: hold.holdId, reason: "deleted" });
    expect(readFileSync(join(root, "keep", "notes.md"), "utf8")).toBe("notes\n");
    const restored = restoreHold(hold.path, repos, { apply: true });
    expect(restored.steps[0]?.action).toBe("remove");
    expect(existsSync(join(root, "keep", "notes.md"))).toBe(false);
  });

  test("restore refuses to overwrite a changed path unless forced", () => {
    const { root, repos, scanned } = setup();
    const plan = planDiscard(["tracked.txt", "scratch.txt"], scanned, repos);
    const hold = createStrayHold(root, { reason: "conflict" });
    applyDiscard(plan, repos, hold.path, { holdId: hold.holdId, reason: "conflict" });
    writeFileSync(join(root, "tracked.txt"), "someone else\n");
    writeFileSync(join(root, "scratch.txt"), "new owner");

    const refused = restoreHold(hold.path, repos, { apply: true });
    expect(refused.applied).toBe(false);
    expect(refused.steps.map((step) => step.conflict !== null)).toEqual([true, true]);
    expect(readFileSync(join(root, "tracked.txt"), "utf8")).toBe("someone else\n");

    const forced = restoreHold(hold.path, repos, { apply: true, force: true });
    expect(forced.applied).toBe(true);
    expect(readFileSync(join(root, "tracked.txt"), "utf8")).toBe("edited\n");
    expect(readFileSync(join(root, "scratch.txt"), "utf8")).toBe("scratch bytes");
  });
});
