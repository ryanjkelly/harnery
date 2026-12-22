/**
 * The fs side of ADR 0008: apply / remove / check harnery's machine-owned
 * agent-facing content in a consumer repo. `init` calls `applyInstructions`,
 * `deinit` calls `removeInstructions`, and `init --check` calls
 * `checkInstructions`. The pure splice mechanics live in `splice.ts` and the
 * rendered content in `templates.ts`; this module only sequences the reads,
 * writes, and deletes so init/deinit stay thin and this stays integration-
 * testable against a temp dir.
 *
 * Three files, one dir:
 *   - `AGENTS.md` — the always-on orientation block (a managed region; the
 *     consumer owns the rest of the file).
 *   - `CLAUDE.md` — claude-code only; Claude Code reads CLAUDE.md, not AGENTS.md,
 *     so a fresh consumer gets a CLAUDE.md whose managed region imports
 *     `@AGENTS.md`. A CLAUDE.md that already imports AGENTS.md or already carries
 *     the block (a host that generates CLAUDE.md from AGENTS.md) is left alone.
 *   - `.cursor/rules/harnery-turn-ritual.mdc` — cursor only; an Always Apply
 *     rule that asks for the end-of-turn status in reply text.
 *   - `<adapter-skill-dir>/<skill>/SKILL.md` — fully-owned files, honoring
 *     `skills.exclude` in `.harnery/config.jsonc`. Claude Code uses
 *     `.claude/skills/`; Cursor and Codex use `.agents/skills/`.
 */

import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import {
  endOfTurnStatusCommand,
  readComputerConfig,
  stripJsonComments,
} from "../../core/config.ts";
import { readHostAddendum } from "./host-addendum.ts";
import {
  checkOwnedSkill,
  checkRegion,
  isOwnedFile,
  type ManagedStatus,
  removeRegion,
  shortHash,
  spliceRegion,
} from "./splice.ts";
import {
  type BlockSkills,
  HOST_ADDENDUM_REGION,
  IMPORT_REGION,
  INSTRUCTIONS_REGION,
  renderInstructionsBlock,
  revisionLine,
  SKILLS,
  type SkillTemplate,
} from "./templates.ts";

const AGENTS_FILE = "AGENTS.md";
const CLAUDE_FILE = "CLAUDE.md";
export const CURSOR_RULE_FILE = join(".cursor", "rules", "harnery-turn-ritual.mdc");
const ADAPTER_SKILLS_DIR: Readonly<Record<string, string>> = {
  "claude-code": join(".claude", "skills"),
  cursor: join(".agents", "skills"),
  codex: join(".agents", "skills"),
  // OpenCode and Antigravity natively discover .agents/skills; no mirror needed.
  opencode: join(".agents", "skills"),
  antigravity: join(".agents", "skills"),
};

/** Every directory Harnery writes skills into, once each. */
export const ADAPTER_SKILL_DIRS: readonly string[] = [
  ...new Set(Object.values(ADAPTER_SKILLS_DIR)),
];

/** Revision of the Cursor turn-ritual rule; raise it whenever its text changes (ADR 0306). */
export const CURSOR_RULE_REVISION = 1;

function adapterSkillsDir(adapter: string): string | null {
  return ADAPTER_SKILLS_DIR[adapter] ?? null;
}

/**
 * Every adapter's skill dir, the active adapter's first. Retired skills are
 * pruned from all of them: a project initialised under one adapter and later
 * re-initialised under another (or one whose host mirrors skills across
 * adapter dirs) otherwise keeps the old generated folder forever.
 */
function pruneSkillsDirs(active: string): string[] {
  return [active, ...new Set(Object.values(ADAPTER_SKILLS_DIR))].filter(
    (dir, i, all) => all.indexOf(dir) === i,
  );
}

/** " in <dir>" for a skill dir other than the active adapter's, else "". */
function otherDirSuffix(dir: string, active: string): string {
  return dir === active ? "" : ` in ${dir.split("\\").join("/")}`;
}

/** CLAUDE.md import-shim body: points Claude Code (which reads CLAUDE.md, not AGENTS.md) at AGENTS.md. */
function importBody(): string {
  return "This project's agent instructions live in AGENTS.md.\n@AGENTS.md";
}

/** The body harnery expects for a skill's file (everything after the ownership marker). */
function skillBody(render: (bin: string) => string, binName: string): string {
  const content = render(binName);
  return content.slice(content.indexOf("-->") + 3).trim();
}

function cursorRuleBody(projectRoot: string, binName: string): string {
  const statusCommand = endOfTurnStatusCommand(projectRoot);
  return [
    "# Harnery turn ritual",
    "",
    "On every turn that uses tools:",
    "",
    `1. Run \`${binName} agents set-task "<short focus>"\` during the turn, even when the focus is unchanged.`,
    `2. Make \`${statusCommand}\` your final tool call.`,
    "3. Write your whole answer after that call, and append that command's stdout verbatim in a fenced code block at the bottom of the same reply. Never end on the status block alone: some surfaces show only the last message.",
    "",
    "If a step is missing, the Stop hook runs the status check or carries your task forward itself. It sends one follow-up only when owned work is not committed and pushed, or when the session has never declared a task.",
    "",
    revisionLine(CURSOR_RULE_REVISION),
  ].join("\n");
}

export function cursorRuleContent(projectRoot: string, binName: string): string {
  const body = cursorRuleBody(projectRoot, binName);
  const marker =
    `<!-- harnery:generated cursor-turn-ritual v=${shortHash(body)}; machine-owned; ` +
    `regenerated by \`${binName} init\`, removed by \`${binName} deinit\`. ` +
    "Edit the harnery template, not this file. -->";
  return [
    "---",
    "description: Harnery end-of-turn coordination ritual",
    "alwaysApply: true",
    "---",
    marker,
    "",
    body,
    "",
  ].join("\n");
}

/** Read `skills.exclude` from `.harnery/config.jsonc` (absent/unparseable → none). */
export function readSkillsExclude(projectRoot: string): Set<string> {
  const p = join(projectRoot, ".harnery", "config.jsonc");
  try {
    const cfg = JSON.parse(stripJsonComments(readFileSync(p, "utf8"))) as {
      skills?: { exclude?: unknown };
    } | null;
    const ex = cfg?.skills?.exclude;
    if (Array.isArray(ex)) return new Set(ex.filter((x): x is string => typeof x === "string"));
  } catch {
    /* absent / unparseable → no exclusions */
  }
  return new Set();
}

/**
 * Which shipped skills exist for this project, so the block references only the
 * ones actually present for every supported adapter, unless excluded. Kept in
 * one place so `applyInstructions` and `checkInstructions` render byte-identical
 * blocks.
 */
function blockSkills(projectRoot: string, adapter: string): BlockSkills {
  const supported = adapterSkillsDir(adapter) !== null;
  const exclude = readSkillsExclude(projectRoot);
  const skills: BlockSkills = {
    decide: supported && !exclude.has("harn-decide"),
    end: supported && !exclude.has("harn-end"),
  };
  // Only an enabled project's block mentions the opt-in skill, so every other
  // project's block stays byte-identical.
  if (
    supported &&
    !exclude.has("harn-computer") &&
    readComputerConfig(projectRoot).project_enabled
  ) {
    skills.computer = true;
  }
  return skills;
}

/** False for an opt-in skill whose config gate is off in this project. */
function skillOptedIn(projectRoot: string, skill: SkillTemplate): boolean {
  if (skill.optIn === "computer") return readComputerConfig(projectRoot).project_enabled;
  return true;
}

/** Delete an owned skill file and its now-empty harn-* dir (adapter root stays). */
function removeOwnedSkillFile(skillPath: string): void {
  rmSync(skillPath);
  const dir = dirname(skillPath);
  try {
    if (readdirSync(dir).length === 0) rmdirSync(dir);
  } catch {
    /* dir not empty or gone → leave it */
  }
}

/**
 * Generated skill folders whose skill Harnery no longer ships: a direct child
 * of the adapter skill dir whose `SKILL.md` carries the ownership marker under
 * its own folder name, where that name is not in {@link SKILLS}. The marker is
 * the only test, so a hand-written skill (no marker) is never returned.
 */
function retiredOwnedSkills(projectRoot: string, skillsDir: string): string[] {
  const root = join(projectRoot, skillsDir);
  const shipped = new Set(SKILLS.map((skill) => skill.relPath.split("/")[0]));
  let names: string[];
  try {
    names = readdirSync(root, { withFileTypes: true })
      .filter((e) => e.isDirectory() && !shipped.has(e.name))
      .map((e) => e.name)
      .sort();
  } catch {
    return [];
  }
  return names.filter((name) => {
    try {
      const m = OWNED_SKILL_NAME_RE.exec(readFileSync(join(root, name, "SKILL.md"), "utf8"));
      return m !== null && m[1] === name;
    } catch {
      return false;
    }
  });
}

const OWNED_SKILL_NAME_RE = /<!--\s*harnery:generated\s+(\S+)\s+v=[0-9a-f]*[\s\S]*?-->/;

interface ApplyOpts {
  binName: string;
  adapter: string;
  dryRun: boolean;
}

export interface ApplyResult {
  actions: string[];
  warnings: string[];
}

/**
 * Inject / refresh the instructions block, the CLAUDE.md import shim (claude-code),
 * and the adapter-native shipped skills. Idempotent: a re-run on current content
 * writes nothing. `dryRun` reports without touching the fs.
 */
export function applyInstructions(projectRoot: string, opts: ApplyOpts): ApplyResult {
  const actions: string[] = [];
  const warnings: string[] = [];
  const claudeCode = opts.adapter === "claude-code";
  const skillsDir = adapterSkillsDir(opts.adapter);
  // dry-run narrates the future ("would create"); a real run narrates the past.
  const verbed = (base: string, past: string) => (opts.dryRun ? `would ${base}` : past);

  // Resolve the host addendum before touching a single file, so a bad path
  // aborts the whole run instead of leaving AGENTS.md half-updated.
  const addendum = readHostAddendum(projectRoot);

  const parentScope = parentScopeWarning(projectRoot);
  if (parentScope) warnings.push(parentScope);

  // ── AGENTS.md orientation block ─────────────────────────────────────────
  const agentsPath = join(projectRoot, AGENTS_FILE);
  const agentsExisted = existsSync(agentsPath);
  const agentsBefore = agentsExisted ? readFileSync(agentsPath, "utf8") : "";
  const body = renderInstructionsBlock(opts.binName, blockSkills(projectRoot, opts.adapter));
  const spliced = spliceRegion(agentsBefore, INSTRUCTIONS_REGION, body);
  if (!spliced.changed) {
    actions.push(`· ${AGENTS_FILE} instructions block already current`);
  } else if (!agentsExisted) {
    actions.push(`+ ${verbed("create", "created")} ${AGENTS_FILE} with the instructions block`);
  } else if (!spliced.had) {
    actions.push(`+ ${verbed("inject", "injected")} the instructions block into ${AGENTS_FILE}`);
  } else {
    actions.push(`~ ${verbed("update", "updated")} the instructions block in ${AGENTS_FILE}`);
  }

  // ── host addendum (a second region, content the host owns) ──────────────
  // Harnery places and versions it; what it says is none of harnery's business.
  // No configured source means any region left behind belongs to a config entry
  // that has since been deleted, so init takes it back out.
  let agentsAfter = spliced.text;
  if (addendum.configured) {
    const withAddendum = spliceRegion(agentsAfter, HOST_ADDENDUM_REGION, addendum.body);
    agentsAfter = withAddendum.text;
    if (!withAddendum.changed) {
      actions.push(`· ${AGENTS_FILE} host addendum already current (${addendum.relPath})`);
    } else if (!withAddendum.had) {
      actions.push(
        `+ ${verbed("splice", "spliced")} the host addendum into ${AGENTS_FILE} (${addendum.relPath})`,
      );
    } else {
      actions.push(
        `~ ${verbed("update", "updated")} the host addendum in ${AGENTS_FILE} (${addendum.relPath})`,
      );
    }
  } else {
    const dropped = removeRegion(agentsAfter, HOST_ADDENDUM_REGION);
    if (dropped.removed) {
      agentsAfter = dropped.text;
      actions.push(
        `+ ${verbed("remove", "removed")} the host addendum from ${AGENTS_FILE} (no longer configured)`,
      );
    }
  }

  if (!opts.dryRun && agentsAfter !== agentsBefore) writeFileSync(agentsPath, agentsAfter);

  // ── CLAUDE.md import shim (claude-code only) ────────────────────────────
  if (claudeCode) {
    const claudePath = join(projectRoot, CLAUDE_FILE);
    if (!existsSync(claudePath)) {
      const shim = spliceRegion("", IMPORT_REGION, importBody());
      if (!opts.dryRun) writeFileSync(claudePath, shim.text);
      actions.push(`+ ${verbed("create", "created")} ${CLAUDE_FILE} importing @AGENTS.md`);
    } else {
      const claude = readFileSync(claudePath, "utf8");
      const sees =
        claude.includes("@AGENTS.md") ||
        claude.includes(`harnery:begin ${IMPORT_REGION}`) ||
        claude.includes(`harnery:begin ${INSTRUCTIONS_REGION}`);
      if (sees) {
        actions.push(`· ${CLAUDE_FILE} already reaches AGENTS.md (left untouched)`);
      } else {
        warnings.push(
          `${CLAUDE_FILE} exists but neither imports @AGENTS.md nor carries the block; left ` +
            `untouched. For Claude Code to see the orientation, add \`@AGENTS.md\` to ${CLAUDE_FILE} ` +
            `(or generate ${CLAUDE_FILE} from ${AGENTS_FILE}).`,
        );
      }
    }
  }

  // ── Cursor Always Apply rule ────────────────────────────────────────────
  if (opts.adapter === "cursor") {
    const rulePath = join(projectRoot, CURSOR_RULE_FILE);
    const content = cursorRuleContent(projectRoot, opts.binName);
    const before = existsSync(rulePath) ? readFileSync(rulePath, "utf8") : null;
    if (before === content) {
      actions.push(`· ${CURSOR_RULE_FILE} already current`);
    } else if (before !== null && !isOwnedFile(before)) {
      warnings.push(`left ${CURSOR_RULE_FILE} (hand-edited; no harnery ownership marker)`);
    } else {
      if (!opts.dryRun) {
        mkdirSync(dirname(rulePath), { recursive: true });
        writeFileSync(rulePath, content);
      }
      const fresh = before === null;
      actions.push(
        `${fresh ? "+" : "~"} ${verbed(fresh ? "write" : "update", fresh ? "wrote" : "updated")} ${CURSOR_RULE_FILE}`,
      );
    }
  }

  // ── shipped skills ───────────────────────────────────────────────────────
  if (skillsDir) {
    const exclude = readSkillsExclude(projectRoot);
    for (const skill of SKILLS) {
      if (exclude.has(skill.id)) {
        actions.push(`· skipped skill ${skill.id} (skills.exclude)`);
        continue;
      }
      const skillPath = join(projectRoot, skillsDir, skill.relPath);
      if (!skillOptedIn(projectRoot, skill)) {
        // Turning the gate off takes back a skill an earlier init wrote.
        if (existsSync(skillPath) && isOwnedFile(readFileSync(skillPath, "utf8"))) {
          if (!opts.dryRun) removeOwnedSkillFile(skillPath);
          actions.push(
            `+ ${verbed("remove", "removed")} skill ${skill.id} (${skill.optIn}.enabled is off)`,
          );
        }
        continue;
      }
      const content = skill.render(opts.binName);
      const before = existsSync(skillPath) ? readFileSync(skillPath, "utf8") : null;
      if (before === content) {
        actions.push(`· skill ${skill.id} already current`);
        continue;
      }
      if (!opts.dryRun) {
        mkdirSync(dirname(skillPath), { recursive: true });
        writeFileSync(skillPath, content);
      }
      const fresh = before === null;
      actions.push(
        `${fresh ? "+" : "~"} ${verbed(fresh ? "write" : "update", fresh ? "wrote" : "updated")} skill ${skill.id}`,
      );
    }

    // A skill Harnery stopped shipping leaves its generated folder behind in
    // projects initialised earlier; take it back out.
    for (const dir of pruneSkillsDirs(skillsDir)) {
      for (const name of retiredOwnedSkills(projectRoot, dir)) {
        if (!opts.dryRun) removeOwnedSkillFile(join(projectRoot, dir, name, "SKILL.md"));
        actions.push(
          `+ ${verbed("remove", "removed")} skill ${name}${otherDirSuffix(dir, skillsDir)} (no longer shipped)`,
        );
      }
    }
  }

  return { actions, warnings };
}

/** True when `dir` is inside a real Git work tree (an empty `.git` folder does not count). */
function insideGitWorkTree(dir: string): boolean {
  const r = spawnSync("git", ["-C", dir, "rev-parse", "--is-inside-work-tree"], {
    windowsHide: true,
    encoding: "utf8",
  });
  return r.status === 0 && r.stdout.trim() === "true";
}

const PARENT_SCAN_SKIP = new Set(["node_modules"]);

/**
 * Warn when instructions are being installed in a folder that is not a Git
 * work tree but holds projects carrying their own Harnery instructions block.
 * Harnesses that read instruction files from parent folders (Claude Code walks
 * up for CLAUDE.md) would load this block on top of each project's own, and
 * with the wrong command name when a project pins a different one. Installing
 * in a non-Git folder stays supported; this only names the overlap.
 */
export function parentScopeWarning(projectRoot: string): string | null {
  if (insideGitWorkTree(projectRoot)) return null;
  let entries: string[];
  try {
    entries = readdirSync(projectRoot, { withFileTypes: true })
      .filter((e) => e.isDirectory() && !e.name.startsWith(".") && !PARENT_SCAN_SKIP.has(e.name))
      .map((e) => e.name)
      .sort();
  } catch {
    return null;
  }
  const marker = `harnery:begin ${INSTRUCTIONS_REGION}`;
  const children = entries.filter((name) => {
    try {
      return readFileSync(join(projectRoot, name, AGENTS_FILE), "utf8").includes(marker);
    } catch {
      return false;
    }
  });
  if (children.length === 0) return null;
  const listed =
    children.slice(0, 5).join(", ") + (children.length > 5 ? `, +${children.length - 5} more` : "");
  return (
    `${projectRoot} is not a Git work tree and contains ${children.length} project(s) with their own ` +
    `Harnery instructions (${listed}). Harnesses that read parent folders, such as Claude Code, will load ` +
    `this block on top of theirs. Run init inside each project instead, or pass --project-root <project>.`
  );
}

interface RemoveOpts {
  adapter: string;
  dryRun: boolean;
}

/**
 * Reverse {@link applyInstructions}: strip the AGENTS.md block, the CLAUDE.md
 * import shim, and delete the shipped skill files (only ones harnery generated).
 * A file that becomes empty once our region is gone is deleted (init created it);
 * a hand-edited skill (no ownership marker) is left with a warning.
 */
export function removeInstructions(projectRoot: string, opts: RemoveOpts): ApplyResult {
  const actions: string[] = [];
  const warnings: string[] = [];
  const claudeCode = opts.adapter === "claude-code";
  const skillsDir = adapterSkillsDir(opts.adapter);

  // ── AGENTS.md block + host addendum ─────────────────────────────────────
  const agentsPath = join(projectRoot, AGENTS_FILE);
  if (existsSync(agentsPath)) {
    // Both regions are harnery-placed, so deinit leaves neither behind. The
    // addendum's *source file* is the host's and stays where it is.
    const addendumGone = removeRegion(readFileSync(agentsPath, "utf8"), HOST_ADDENDUM_REGION);
    if (addendumGone.removed) {
      actions.push(
        `+ ${opts.dryRun ? "would remove" : "removed"} the host addendum from ${AGENTS_FILE}`,
      );
    }
    const { text, removed } = removeRegion(addendumGone.text, INSTRUCTIONS_REGION);
    if (removed) {
      actions.push(
        `+ ${opts.dryRun ? "would remove" : "removed"} the instructions block from ${AGENTS_FILE}`,
      );
    } else if (!addendumGone.removed) {
      actions.push(`· no instructions block in ${AGENTS_FILE}`);
    }
    if (removed || addendumGone.removed) {
      if (text === "") {
        if (!opts.dryRun) rmSync(agentsPath);
        actions.push(
          `+ ${opts.dryRun ? "would remove" : "removed"} ${AGENTS_FILE} (nothing left but ours)`,
        );
      } else if (!opts.dryRun) {
        writeFileSync(agentsPath, text);
      }
    }
  }

  // ── CLAUDE.md import shim (claude-code) ─────────────────────────────────
  if (claudeCode) {
    const claudePath = join(projectRoot, CLAUDE_FILE);
    if (existsSync(claudePath)) {
      const { text, removed } = removeRegion(readFileSync(claudePath, "utf8"), IMPORT_REGION);
      if (removed) {
        if (text === "") {
          if (!opts.dryRun) rmSync(claudePath);
          actions.push(
            `+ ${opts.dryRun ? "would remove" : "removed"} ${CLAUDE_FILE} (was shim-only)`,
          );
        } else {
          if (!opts.dryRun) writeFileSync(claudePath, text);
          actions.push(
            `+ ${opts.dryRun ? "would remove" : "removed"} the import shim from ${CLAUDE_FILE}`,
          );
        }
      }
    }
  }

  if (opts.adapter === "cursor") {
    const rulePath = join(projectRoot, CURSOR_RULE_FILE);
    if (existsSync(rulePath)) {
      if (!isOwnedFile(readFileSync(rulePath, "utf8"))) {
        warnings.push(`left ${CURSOR_RULE_FILE} (hand-edited; no harnery ownership marker)`);
      } else {
        if (!opts.dryRun) rmSync(rulePath);
        actions.push(`+ ${opts.dryRun ? "would delete" : "deleted"} ${CURSOR_RULE_FILE}`);
      }
    }
  }

  // ── shipped skills ───────────────────────────────────────────────────────
  if (skillsDir) {
    for (const skill of SKILLS) {
      const skillPath = join(projectRoot, skillsDir, skill.relPath);
      if (!existsSync(skillPath)) continue;
      if (!isOwnedFile(readFileSync(skillPath, "utf8"))) {
        warnings.push(`left ${skill.relPath} (hand-edited; no harnery ownership marker)`);
        continue;
      }
      if (!opts.dryRun) removeOwnedSkillFile(skillPath);
      actions.push(`+ ${opts.dryRun ? "would delete" : "deleted"} skill ${skill.id}`);
    }
  }

  return { actions, warnings };
}

export interface CheckResult {
  status: "fresh" | "drift" | "error";
  issues: string[];
}

/**
 * Read-only drift report for `init --check`: the AGENTS.md block and each
 * shipped skill for the selected adapter. Fresh → exit 0; stale / missing / hand-edit
 * → drift (exit 2); an unreadable file → error (exit 1). Mirrors the wiki-theme
 * `--check-only` contract the first host wires into pre-commit.
 */
export function checkInstructions(
  projectRoot: string,
  opts: { binName: string; adapter: string },
): CheckResult {
  const issues: string[] = [];
  let errored = false;

  const note = (label: string, status: ManagedStatus) => {
    if (status === "missing") issues.push(`${label}: missing`);
    else if (status === "stale") issues.push(`${label}: stale (re-run init)`);
  };

  try {
    const agentsPath = join(projectRoot, AGENTS_FILE);
    const content = existsSync(agentsPath) ? readFileSync(agentsPath, "utf8") : "";
    note(
      `${AGENTS_FILE} block`,
      checkRegion(
        content,
        INSTRUCTIONS_REGION,
        renderInstructionsBlock(opts.binName, blockSkills(projectRoot, opts.adapter)),
      ),
    );

    // A configured addendum is checked against its source; an unconfigured one
    // still sitting in the file is drift too, since init would take it out.
    const addendum = readHostAddendum(projectRoot);
    if (addendum.configured) {
      note(
        `${AGENTS_FILE} host addendum (${addendum.relPath})`,
        checkRegion(content, HOST_ADDENDUM_REGION, addendum.body),
      );
    } else if (checkRegion(content, HOST_ADDENDUM_REGION, "") !== "missing") {
      issues.push(`${AGENTS_FILE} host addendum: present but no longer configured (re-run init)`);
    }

    const skillsDir = adapterSkillsDir(opts.adapter);
    if (skillsDir) {
      const exclude = readSkillsExclude(projectRoot);
      for (const skill of SKILLS) {
        if (exclude.has(skill.id)) continue;
        const skillPath = join(projectRoot, skillsDir, skill.relPath);
        const c = existsSync(skillPath) ? readFileSync(skillPath, "utf8") : "";
        if (!skillOptedIn(projectRoot, skill)) {
          if (isOwnedFile(c)) {
            issues.push(
              `skill ${skill.id}: present but the project has ${skill.optIn} off (re-run init)`,
            );
          }
          continue;
        }
        note(`skill ${skill.id}`, checkOwnedSkill(c, skillBody(skill.render, opts.binName)));
      }
      for (const dir of pruneSkillsDirs(skillsDir)) {
        for (const name of retiredOwnedSkills(projectRoot, dir)) {
          issues.push(
            `skill ${name}${otherDirSuffix(dir, skillsDir)}: no longer shipped (re-run init)`,
          );
        }
      }
    }

    if (opts.adapter === "cursor") {
      const rulePath = join(projectRoot, CURSOR_RULE_FILE);
      const content = existsSync(rulePath) ? readFileSync(rulePath, "utf8") : "";
      note(
        `${CURSOR_RULE_FILE} rule`,
        checkOwnedSkill(content, cursorRuleBody(projectRoot, opts.binName)),
      );
    }
  } catch (err) {
    errored = true;
    issues.push(`error reading instructions state: ${(err as Error).message}`);
  }

  if (errored) return { status: "error", issues };
  return { status: issues.length === 0 ? "fresh" : "drift", issues };
}
