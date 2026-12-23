import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeDir } from "../../../tests/helpers/remove-dir.ts";
import { applyInstructions, checkInstructions, cursorRuleContent } from "./apply.ts";
import { refreshInstructions, refreshNotice } from "./refresh.ts";
import { buildOwnedSkill, regionBlock, shortHash } from "./splice.ts";
import { contentRevision, renderInstructionsBlock, SKILLS } from "./templates.ts";

const env = {};
const OLD_BLOCK = "## harnery coordination\n\nWording from an older release.";
const SKILL = ".claude/skills/harn-decide/SKILL.md";
let root: string;

const read = (rel: string) => readFileSync(join(root, rel), "utf8");
const write = (rel: string, text: string) => {
  mkdirSync(join(root, rel, ".."), { recursive: true });
  writeFileSync(join(root, rel), text);
};
const git = (...args: string[]) =>
  spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], {
    cwd: root,
    encoding: "utf8",
  });
const commit = () => {
  git("add", "-A");
  git("commit", "-qm", "x", "--no-verify");
};
const description = (id: string) => {
  const line = SKILLS.find((s) => s.id === id)
    ?.render("harn")
    .split("\n")[2] as string;
  return JSON.parse(line.slice("description: ".length)) as string;
};
const oldSkill = (desc = description("harn-decide")) =>
  buildOwnedSkill({
    name: "harn-decide",
    description: desc,
    binName: "harn",
    body: "Old steps.",
  });

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "harnery-refresh-"));
  git("init", "-q");
  mkdirSync(join(root, ".harnery"));
  write(".harnery/.gitignore", "*\n");
  write(
    "AGENTS.md",
    `# My project\n\nMine above.\n\n${regionBlock("instructions", OLD_BLOCK)}\n\nMine below.\n`,
  );
  write("CLAUDE.md", "@AGENTS.md\n");
  write(SKILL, oldSkill());
  commit();
});
afterEach(() => removeDir(root));

describe("refreshInstructions", () => {
  test("updates an older block and skill, and leaves the project's own text alone", () => {
    const r = refreshInstructions(root, { env });
    expect(r.updated.sort()).toEqual([SKILL, "AGENTS.md"].sort());
    const agents = read("AGENTS.md");
    expect(agents.startsWith("# My project\n\nMine above.\n\n<!-- harnery:begin")).toBe(true);
    expect(agents.endsWith("<!-- harnery:end instructions -->\n\nMine below.\n")).toBe(true);
    expect(agents).not.toContain("Wording from an older release");
    expect(read(SKILL)).toBe(SKILLS.find((s) => s.id === "harn-decide")?.render("harn") as string);
    expect(refreshNotice(r)).toContain("AGENTS.md");
    // Never stages, commits, creates an uninstalled skill, or leaves scratch files.
    expect(git("diff", "--cached", "--name-only").stdout).toBe("");
    expect(existsSync(join(root, ".claude/skills/harn-end"))).toBe(false);
    expect(readdirSync(root).filter((f) => f.endsWith(".tmp"))).toEqual([]);
    expect(existsSync(join(root, ".harnery/private/instructions-refresh.lock"))).toBe(false);
  });

  test("the refreshed block names only skills the project has", () => {
    refreshInstructions(root, { env });
    expect(read("AGENTS.md")).toContain("`harn-decide` skill");
    expect(read("AGENTS.md")).not.toContain("`harn-end` skill");
  });

  test("a second run does nothing", () => {
    refreshInstructions(root, { env });
    const before = read("AGENTS.md");
    expect(refreshInstructions(root, { env })).toEqual({ updated: [], skipped: [] });
    expect(read("AGENTS.md")).toBe(before);
    expect(refreshNotice({ updated: [], skipped: [] })).toBe("");
  });

  test("matches what init would write when every default skill is installed", () => {
    applyInstructions(root, { binName: "harn", adapter: "claude-code", dryRun: false });
    const want = read("AGENTS.md");
    write(
      "AGENTS.md",
      want.replace(/<!-- harnery:begin[\s\S]*end instructions -->/, () =>
        regionBlock("instructions", OLD_BLOCK),
      ),
    );
    commit();
    expect(refreshInstructions(root, { env }).updated).toEqual(["AGENTS.md"]);
    expect(read("AGENTS.md")).toBe(want);
    expect(checkInstructions(root, { binName: "harn", adapter: "claude-code" }).status).toBe(
      "fresh",
    );
  });

  test("never downgrades a block or skill from a newer release", () => {
    const newer = "Future text.\n\n<!-- harnery:revision 999 -->";
    write("AGENTS.md", regionBlock("instructions", newer));
    write(
      SKILL,
      buildOwnedSkill({
        name: "harn-decide",
        description: description("harn-decide"),
        binName: "harn",
        body: newer,
      }),
    );
    commit();
    expect(refreshInstructions(root, { env }).updated).toEqual([]);
  });

  test("leaves hand-edited content alone", () => {
    write("AGENTS.md", read("AGENTS.md").replace("older release", "older release, edited"));
    write(SKILL, read(SKILL).replace("Old steps.", "My steps."));
    commit();
    expect(refreshInstructions(root, { env }).updated).toEqual([]);
  });

  test("leaves a skill whose description the project rewrote", () => {
    write(SKILL, oldSkill("Use this one for our billing decisions."));
    commit();
    expect(refreshInstructions(root, { env }).updated).toEqual(["AGENTS.md"]);
    expect(read(SKILL)).toContain("our billing decisions");
  });

  test("leaves files with extra frontmatter or a second block", () => {
    write(SKILL, read(SKILL).replace("---\nname:", "---\nmodel: x\nname:"));
    write("AGENTS.md", `${read("AGENTS.md")}\n${regionBlock("instructions", OLD_BLOCK)}\n`);
    commit();
    expect(refreshInstructions(root, { env }).updated).toEqual([]);
  });

  for (const staged of [false, true]) {
    test(`skips a file with ${staged ? "staged" : "unstaged"} changes`, () => {
      write("AGENTS.md", `${read("AGENTS.md")}\nIn progress.\n`);
      if (staged) git("add", "AGENTS.md");
      const r = refreshInstructions(root, { env });
      expect(r.updated).toEqual([SKILL]);
      expect(r.skipped).toEqual([{ path: "AGENTS.md", reason: "has uncommitted changes" }]);
      expect(read("AGENTS.md")).toContain("Wording from an older release");
    });
  }

  test("waits while a merge or rebase is under way", () => {
    writeFileSync(join(root, ".git", "MERGE_HEAD"), "x\n");
    expect(refreshInstructions(root, { env }).updated).toEqual([]);
    rmSync(join(root, ".git", "MERGE_HEAD"));
    mkdirSync(join(root, ".git", "rebase-merge"));
    expect(refreshInstructions(root, { env }).updated).toEqual([]);
  });

  test("skips claimed files, and everything when claims cannot be read", () => {
    const r = refreshInstructions(root, { env, claimedPaths: () => [join(root, "AGENTS.md")] });
    expect(r.updated).toEqual([SKILL]);
    write(SKILL, oldSkill());
    expect(refreshInstructions(root, { env, claimedPaths: () => null }).updated).toEqual([]);
  });

  test("stays off in CI, inside Git hooks, and when the project turns it off", () => {
    expect(refreshInstructions(root, { env: { CI: "true" } }).updated).toEqual([]);
    expect(refreshInstructions(root, { env: { GIT_INDEX_FILE: "x" } }).updated).toEqual([]);
    write(".harnery/config.jsonc", '{ // comment\n "instructions": { "autoRefresh": false } }');
    expect(refreshInstructions(root, { env }).updated).toEqual([]);
    write(".harnery/config.jsonc", "{ not json");
    expect(refreshInstructions(root, { env }).updated).toEqual([]);
  });

  test("stays off when CLAUDE.md carries its own copy of the block", () => {
    write("CLAUDE.md", read("AGENTS.md"));
    commit();
    expect(refreshInstructions(root, { env }).updated).toEqual([]);
  });

  test("does nothing in a project without a block or without Harnery", () => {
    write("AGENTS.md", "# Mine\n");
    rmSync(join(root, SKILL));
    commit();
    expect(refreshInstructions(root, { env }).updated).toEqual([]);
    expect(read("AGENTS.md")).toBe("# Mine\n");
    rmSync(join(root, ".harnery"), { recursive: true });
    expect(refreshInstructions(root, { env }).updated).toEqual([]);
  });

  test("does not follow a symlinked AGENTS.md", () => {
    write("shared.md", read("AGENTS.md"));
    rmSync(join(root, "AGENTS.md"));
    symlinkSync(join(root, "shared.md"), join(root, "AGENTS.md"));
    commit();
    expect(refreshInstructions(root, { env }).updated).toEqual([SKILL]);
    expect(read("shared.md")).toContain("Wording from an older release");
  });

  test("keeps CRLF line endings, and leaves a file that mixes them", () => {
    git("config", "core.autocrlf", "false");
    const crlf = read("AGENTS.md").replaceAll("\n", "\r\n");
    write("AGENTS.md", crlf);
    commit();
    expect(refreshInstructions(root, { env }).updated).toContain("AGENTS.md");
    expect(read("AGENTS.md").replaceAll("\r\n", "")).not.toContain("\n");
    write("AGENTS.md", crlf.replace("\r\n", "\n"));
    commit();
    expect(refreshInstructions(root, { env }).updated).toEqual([]);
  });

  test("works in a project outside Git", () => {
    rmSync(join(root, ".git"), { recursive: true, force: true });
    expect(refreshInstructions(root, { env }).updated).toContain("AGENTS.md");
  });

  test("respects another refresher's lock and clears an abandoned one", () => {
    const lock = join(root, ".harnery/private/instructions-refresh.lock");
    write(".harnery/private/instructions-refresh.lock", "");
    expect(refreshInstructions(root, { env }).updated).toEqual([]);
    const old = Date.now() / 1000 - 3600;
    utimesSync(lock, old, old);
    expect(refreshInstructions(root, { env }).updated).toContain("AGENTS.md");
  });

  test("updates an older Cursor rule only when its text is ours", () => {
    const rel = ".cursor/rules/harnery-turn-ritual.mdc";
    const fresh = cursorRuleContent(root, "harn");
    const body = "# Harnery turn ritual\n\nOlder steps.";
    const old = `${fresh
      .slice(0, fresh.indexOf("\n\n# Harnery turn ritual"))
      .replace(/v=[0-9a-f]{8}/, `v=${shortHash(body)}`)}\n\n${body}\n`;
    write(rel, old);
    commit();
    expect(refreshInstructions(root, { env }).updated).toContain(rel);
    expect(read(rel)).toBe(fresh);
    write(rel, old.replace("alwaysApply: true", "alwaysApply: false"));
    commit();
    expect(refreshInstructions(root, { env }).updated).toEqual([]);
  });
});

describe("revisions", () => {
  // Changing managed text without raising its revision means projects on an
  // older release never receive it. When one of these fails: raise the revision
  // in templates.ts or apply.ts, then record the new pair here.
  const strip = (s: string) => s.replace(/\n*<!-- harnery:revision \d+ -->/, "");
  const pair = (s: string) => [contentRevision(s), shortHash(strip(s))];

  test("the block's text and revision move together", () => {
    expect(
      pair(renderInstructionsBlock("harn", { decide: true, end: true, computer: true })),
    ).toEqual([1, "5b1779ef"]);
  });

  test("each skill's text and revision move together", () => {
    const body = (s: string) => s.slice(s.indexOf("-->") + 3).trim();
    expect(Object.fromEntries(SKILLS.map((s) => [s.id, pair(body(s.render("harn")))]))).toEqual({
      "harn-computer": [2, "cc2cd264"],
      "harn-decide": [1, "aed56091"],
      "harn-end": [1, "93ad5d54"],
    });
    for (const s of SKILLS) expect(contentRevision(s.render("harn"))).toBe(s.revision);
  });

  test("every current description is one refresh recognises", () => {
    for (const s of SKILLS) {
      const rel = `.agents/skills/${s.id}/SKILL.md`;
      write(
        rel,
        buildOwnedSkill({
          name: s.id,
          description: description(s.id),
          binName: "harn",
          body: "Old.",
        }),
      );
    }
    commit();
    expect(refreshInstructions(root, { env }).updated).toEqual(
      expect.arrayContaining(SKILLS.map((s) => `.agents/skills/${s.id}/SKILL.md`)),
    );
  });
});
