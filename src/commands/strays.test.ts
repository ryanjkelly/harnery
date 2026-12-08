import { afterEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Command } from "commander";
import { initializeV3Fixture, seedV3Session } from "../../tests/helpers/event-v3-runtime.ts";
import { removeDir } from "../../tests/helpers/remove-dir.ts";
import type { EmitContext } from "../commander.ts";
import { registerStraysCommand } from "./strays.ts";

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

function repo(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "harnery-strays-cli-")));
  roots.push(root);
  git(root, "init", "-q");
  git(root, "config", "core.autocrlf", "false");
  writeFileSync(join(root, "tracked.txt"), "original\n");
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "init");
  return root;
}

function capture() {
  const data: unknown[] = [];
  const errors: unknown[] = [];
  const texts: string[] = [];
  let code = 0;
  const emit: EmitContext = {
    config() {},
    file() {},
    log() {},
    rows() {},
    data(value) {
      data.push(value);
    },
    text(value) {
      texts.push(value);
    },
    error(value) {
      errors.push(value);
    },
    setExitCode(value) {
      code = value;
    },
  };
  return { emit, data, errors, texts, code: () => code };
}

async function runCli(root: string, args: string[]) {
  const output = capture();
  const program = new Command();
  program.exitOverride();
  registerStraysCommand(program, output.emit, { repoRoot: root });
  await program.parseAsync(["strays", ...args], { from: "user" });
  return output;
}

test("registers list, discard, restore and holds subcommands", () => {
  const program = new Command();
  registerStraysCommand(program, capture().emit, {});
  const strays = program.commands.find((command) => command.name() === "strays");
  expect(strays?.commands.map((command) => command.name()).sort()).toEqual([
    "discard",
    "holds",
    "list",
    "restore",
  ]);
  const discard = strays?.commands.find((command) => command.name() === "discard");
  expect(discard?.helpInformation()).toContain("--yes");
});

test("list applies the age window and --all shows everything", async () => {
  const root = repo();
  writeFileSync(join(root, "old.txt"), "old");
  writeFileSync(join(root, "new.txt"), "new");
  const old = new Date(Date.now() - 72 * 3_600_000);
  utimesSync(join(root, "old.txt"), old, old);

  const windowed = await runCli(root, ["list", "--json"]);
  const report = windowed.data[0] as {
    strays: Array<{ root_path: string }>;
    recent: Array<{ root_path: string }>;
  };
  expect(report.strays.map((entry) => entry.root_path)).toEqual(["old.txt"]);
  expect(report.recent.map((entry) => entry.root_path)).toEqual(["new.txt"]);

  const all = await runCli(root, ["list", "--all", "--json"]);
  expect((all.data[0] as { strays: unknown[] }).strays).toHaveLength(2);

  const text = await runCli(root, ["list", "--min-age-hours", "0"]);
  expect(text.texts.join("\n")).toContain("strays discard");
  expect(text.code()).toBe(0);
});

test("list and discard respect a live agent's claim", async () => {
  const root = repo();
  initializeV3Fixture(root);
  writeFileSync(join(root, "claimed.txt"), "peer work");
  writeFileSync(join(root, "loose.txt"), "loose");
  seedV3Session(root, "peer", { name: "Peer", claims: ["claimed.txt"] });

  const listed = await runCli(root, ["list", "--all", "--json"]);
  const report = listed.data[0] as {
    claims_verified: boolean;
    strays: Array<{ root_path: string }>;
    held: Array<{ root_path: string; held_by: string }>;
  };
  expect(report.claims_verified).toBe(true);
  expect(report.strays.map((entry) => entry.root_path)).toEqual(["loose.txt"]);
  expect(report.held.map((entry) => entry.root_path)).toEqual(["claimed.txt"]);

  const refused = await runCli(root, ["discard", "--yes", "claimed.txt", "loose.txt"]);
  expect(refused.code()).toBe(1);
  expect(JSON.stringify(refused.errors)).toContain("claimed by live agent");
  expect(existsSync(join(root, "claimed.txt"))).toBe(true);
  expect(existsSync(join(root, "loose.txt"))).toBe(true);
});

test("discard previews by default, applies with --yes, and restore round-trips", async () => {
  const root = repo();
  writeFileSync(join(root, "tracked.txt"), "edited\n");
  writeFileSync(join(root, "scratch.txt"), "scratch");

  const preview = await runCli(root, ["discard", "tracked.txt", "scratch.txt"]);
  expect(preview.code()).toBe(0);
  expect(preview.texts.join("\n")).toContain("Preview only");
  expect(readFileSync(join(root, "tracked.txt"), "utf8")).toBe("edited\n");
  expect(existsSync(join(root, "scratch.txt"))).toBe(true);

  const applied = await runCli(root, ["discard", "--yes", "--json", "tracked.txt", "scratch.txt"]);
  expect(applied.errors).toEqual([]);
  const result = applied.data[0] as { applied: boolean; hold_id: string; path: string };
  expect(result.applied).toBe(true);
  expect(readFileSync(join(root, "tracked.txt"), "utf8")).toBe("original\n");
  expect(existsSync(join(root, "scratch.txt"))).toBe(false);
  expect(existsSync(join(result.path, "manifest.json"))).toBe(true);

  const holds = await runCli(root, ["holds", "--json"]);
  expect((holds.data[0] as { holds: Array<{ hold_id: string }> }).holds[0]?.hold_id).toBe(
    result.hold_id,
  );

  const restorePreview = await runCli(root, ["restore", result.hold_id]);
  expect(restorePreview.texts.join("\n")).toContain("Would restore 2 path(s)");
  expect(existsSync(join(root, "scratch.txt"))).toBe(false);

  const restored = await runCli(root, ["restore", result.hold_id, "--yes", "--json"]);
  expect(restored.code()).toBe(0);
  expect((restored.data[0] as { applied: boolean }).applied).toBe(true);
  expect(readFileSync(join(root, "tracked.txt"), "utf8")).toBe("edited\n");
  expect(readFileSync(join(root, "scratch.txt"), "utf8")).toBe("scratch");
});

test("restore with --yes exits non-zero on a conflict and changes nothing", async () => {
  const root = repo();
  writeFileSync(join(root, "scratch.txt"), "scratch");
  const applied = await runCli(root, ["discard", "--yes", "--json", "scratch.txt"]);
  const holdId = (applied.data[0] as { hold_id: string }).hold_id;
  writeFileSync(join(root, "scratch.txt"), "replacement");

  const refused = await runCli(root, ["restore", holdId, "--yes"]);
  expect(refused.code()).toBe(1);
  expect(refused.texts.join("\n")).toContain("--force");
  expect(readFileSync(join(root, "scratch.txt"), "utf8")).toBe("replacement");

  const forced = await runCli(root, ["restore", holdId, "--yes", "--force"]);
  expect(forced.code()).toBe(0);
  expect(readFileSync(join(root, "scratch.txt"), "utf8")).toBe("scratch");
});

test("an unknown path is refused with nothing changed", async () => {
  const root = repo();
  writeFileSync(join(root, "scratch.txt"), "scratch");
  const output = await runCli(root, ["discard", "--yes", "scratch.txt", "missing.txt"]);
  expect(output.code()).toBe(1);
  expect(JSON.stringify(output.errors)).toContain("missing.txt");
  expect(existsSync(join(root, "scratch.txt"))).toBe(true);
});
