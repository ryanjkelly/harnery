/**
 * Automatic refresh of Harnery-owned instructions after an upgrade (ADR 0306).
 *
 * `init` is still the only thing that installs instructions. This module only
 * moves content a previous Harnery release wrote to the current release's
 * wording, from the session-start hook, so a project gets new guidance without
 * anyone re-running `init`.
 *
 * Every managed file carries an integer revision inside its hashed body. A file
 * is rewritten only when all of these hold:
 *   - it exists, is a regular file, and has exactly one Harnery marker;
 *   - its content still matches its own hash (nobody edited it);
 *   - its revision is lower than this release's (so two teammates on different
 *     releases never rewrite each other's copy back and forth);
 *   - Git shows no pending change to it, no merge or rebase is under way, and
 *     no live agent has claimed it.
 * Nothing is created, deleted, staged or committed, and the project's own
 * addendum is never touched.
 */

import { spawnSync } from "node:child_process";
import {
  chmodSync,
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { readComputerConfig, resolveBinName, stripJsonComments } from "../../core/config.ts";
import { withTempFile } from "../replace-file.ts";
import { ADAPTER_SKILL_DIRS, CURSOR_RULE_FILE, cursorRuleContent } from "./apply.ts";
import { regionBlock, shortHash } from "./splice.ts";
import {
  type BlockSkills,
  contentRevision,
  INSTRUCTIONS_REGION,
  renderInstructionsBlock,
  SKILLS,
} from "./templates.ts";

const AGENTS_FILE = "AGENTS.md";
const CLAUDE_FILE = "CLAUDE.md";
const LOCK_STALE_MS = 60_000;

/**
 * Hashes of every skill description Harnery has shipped. The marker hash covers
 * only a skill's body, so this is what tells a shipped description from one a
 * project rewrote.
 */
const SHIPPED_DESCRIPTIONS: Readonly<Record<string, readonly string[]>> = {
  "harn-decide": ["785de2bd", "9079bf83", "d0a4cb13"],
  "harn-end": ["535a6a3c", "c4143910", "00bb2049"],
  "harn-computer": [
    "b95610f4",
    "c2bfd2f1",
    "6c541764",
    "5e9287a3",
    "6495e330",
    "d7b13135",
    "8271dcfe",
  ],
};

const SKILL_RE =
  /^---\nname: (\S+)\ndescription: (".*")\n---\n<!-- harnery:generated (\S+) v=([0-9a-f]{8});[^\n]*-->\n\n([\s\S]*)\n$/;
const RULE_RE =
  /^---\ndescription: Harnery end-of-turn coordination ritual\nalwaysApply: true\n---\n<!-- harnery:generated cursor-turn-ritual v=([0-9a-f]{8});[^\n]*-->\n\n([\s\S]*)\n$/;

export interface RefreshOptions {
  /** Paths live agents have claimed, absolute. Null means unknown: do nothing. */
  claimedPaths?: () => readonly string[] | null;
  env?: NodeJS.ProcessEnv;
}

export interface RefreshResult {
  /** Project-relative paths rewritten. */
  updated: string[];
  /** Why an outdated file was left alone, for the debug log. */
  skipped: Array<{ path: string; reason: string }>;
}

interface Candidate {
  rel: string;
  before: string;
  after: string;
}

/** `instructions.autoRefresh` in the project config; on unless exactly `false`. */
export function autoRefreshEnabled(projectRoot: string): boolean {
  try {
    const cfg = JSON.parse(
      stripJsonComments(readFileSync(join(projectRoot, ".harnery", "config.jsonc"), "utf8")),
    ) as { instructions?: { autoRefresh?: unknown } } | null;
    return cfg?.instructions?.autoRefresh !== false;
  } catch (err) {
    // No config is a normal project. A config that does not parse might say
    // "off", so it counts as off.
    return (err as NodeJS.ErrnoException).code === "ENOENT";
  }
}

function readRegular(path: string): string | null {
  try {
    return lstatSync(path).isFile() ? readFileSync(path, "utf8") : null;
  } catch {
    return null;
  }
}

/** Work in LF and restore CRLF on write; a file mixing both is left alone. */
function withLf(content: string, edit: (lf: string) => string | null): string | null {
  const crlf = content.includes("\r\n");
  const lf = crlf ? content.replaceAll("\r\n", "\n") : content;
  if (crlf && lf.replaceAll("\n", "\r\n") !== content) return null;
  const next = edit(lf);
  return next === null ? null : crlf ? next.replaceAll("\n", "\r\n") : next;
}

function count(content: string, needle: string): number {
  return content.split(needle).length - 1;
}

/** The AGENTS.md text with the current block, or null when it must stay as is. */
function nextAgents(root: string, content: string, bin: string): string | null {
  return withLf(content, (lf) => {
    const begin = `<!-- harnery:begin ${INSTRUCTIONS_REGION}`;
    const end = `<!-- harnery:end ${INSTRUCTIONS_REGION} -->`;
    if (count(lf, begin) !== 1 || count(lf, end) !== 1) return null;
    const start = lf.indexOf(begin);
    const stop = lf.indexOf(end);
    if (stop < start) return null;
    const old = lf.slice(start, stop + end.length);
    const m = /^<!-- harnery:begin \S+ v=([0-9a-f]{8}) -->\n([\s\S]*)\n<!-- harnery:end/.exec(old);
    if (!m || m[1] !== shortHash(m[2] as string)) return null;
    const present = (id: string) =>
      ADAPTER_SKILL_DIRS.some((dir) => existsSync(join(root, dir, id, "SKILL.md")));
    // Point only at skills this project has. Refresh never adds one.
    const skills: BlockSkills = { decide: present("harn-decide"), end: present("harn-end") };
    if (present("harn-computer") && readComputerConfig(root).project_enabled)
      skills.computer = true;
    const body = renderInstructionsBlock(bin, skills);
    if (contentRevision(m[2] as string) >= contentRevision(body)) return null;
    return (
      lf.slice(0, start) + regionBlock(INSTRUCTIONS_REGION, body) + lf.slice(stop + end.length)
    );
  });
}

function nextSkill(id: string, content: string, fresh: string): string | null {
  return withLf(content, (lf) => {
    const m = SKILL_RE.exec(lf);
    if (!m || m[1] !== id || m[3] !== id || count(lf, "harnery:generated") !== 1) return null;
    const body = m[5] as string;
    if (m[4] !== shortHash(body)) return null;
    let description: string;
    try {
      description = JSON.parse(m[2] as string) as string;
    } catch {
      return null;
    }
    if (!SHIPPED_DESCRIPTIONS[id]?.includes(shortHash(description))) return null;
    return contentRevision(body) < contentRevision(fresh) ? fresh : null;
  });
}

function nextRule(content: string, fresh: string): string | null {
  return withLf(content, (lf) => {
    const m = RULE_RE.exec(lf);
    if (!m || m[1] !== shortHash(m[2] as string)) return null;
    return contentRevision(m[2] as string) < contentRevision(fresh) ? fresh : null;
  });
}

function findCandidates(root: string, bin: string): Candidate[] {
  const out: Candidate[] = [];
  const consider = (rel: string, next: (content: string) => string | null) => {
    const before = readRegular(join(root, rel));
    if (before === null) return;
    const after = next(before);
    if (after !== null && after !== before) out.push({ rel, before, after });
  };
  for (const dir of ADAPTER_SKILL_DIRS) {
    for (const skill of SKILLS) {
      consider(join(dir, skill.relPath), (c) => nextSkill(skill.id, c, skill.render(bin)));
    }
  }
  consider(CURSOR_RULE_FILE, (c) => nextRule(c, cursorRuleContent(root, bin)));
  consider(AGENTS_FILE, (c) => nextAgents(root, c, bin));
  return out;
}

type GitState = { kind: "none" } | { kind: "busy"; reason: string } | { kind: "ok" };

function git(root: string, args: string[]) {
  return spawnSync("git", ["-C", root, ...args], {
    encoding: "utf8",
    windowsHide: true,
    timeout: 5_000,
  });
}

function gitState(root: string): GitState {
  const r = git(root, ["rev-parse", "--absolute-git-dir"]);
  if (r.error || r.status === null) return { kind: "busy", reason: "git did not answer" };
  if (r.status !== 0) {
    // A project outside Git is supported; a checkout Git refuses to read is not.
    return /not a git repository/i.test(r.stderr)
      ? { kind: "none" }
      : { kind: "busy", reason: "git could not read the checkout" };
  }
  const dir = r.stdout.trim();
  for (const name of [
    "MERGE_HEAD",
    "CHERRY_PICK_HEAD",
    "REVERT_HEAD",
    "BISECT_LOG",
    "rebase-merge",
    "rebase-apply",
    "index.lock",
  ]) {
    if (existsSync(join(dir, name))) return { kind: "busy", reason: `git has ${name}` };
  }
  return { kind: "ok" };
}

/** True when Git reports any staged, unstaged or untracked state for the path. */
function hasPendingChange(root: string, rel: string): boolean {
  const r = git(root, ["status", "--porcelain", "--ignored=no", "--", rel]);
  return r.status !== 0 || r.stdout.trim() !== "";
}

/** One refresher per project at a time. Null when another holds the lock. */
function takeLock(root: string): (() => void) | null {
  const path = join(root, ".harnery", "private", "instructions-refresh.lock");
  mkdirSync(dirname(path), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      closeSync(openSync(path, "wx"));
      return () => rmSync(path, { force: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      let age: number;
      try {
        age = Date.now() - statSync(path).mtimeMs;
      } catch {
        continue;
      }
      if (age < LOCK_STALE_MS) return null;
      rmSync(path, { force: true });
    }
  }
  return null;
}

/** Replace the file only if it still holds what was checked. */
function replaceUnchanged(path: string, before: string, after: string): boolean {
  const tmp = `${path}.harnery-${process.pid}.tmp`;
  return withTempFile(tmp, () => {
    writeFileSync(tmp, after, { flag: "wx" });
    chmodSync(tmp, statSync(path).mode & 0o777);
    if (readRegular(path) !== before) return false;
    renameSync(tmp, path);
    return true;
  });
}

/**
 * Bring outdated Harnery-owned instructions up to this release. When nothing is
 * outdated, which is nearly every session, this reads a few small files and
 * runs no Git. Throws only on unexpected I/O errors; the hook logs and moves on.
 */
export function refreshInstructions(
  projectRoot: string,
  options: RefreshOptions = {},
): RefreshResult {
  const result: RefreshResult = { updated: [], skipped: [] };
  const env = options.env ?? process.env;
  // Automation and Git hooks must not find new changes in the tree they check.
  if (env.CI && env.CI !== "false" && env.CI !== "0") return result;
  if (env.GIT_INDEX_FILE || env.GIT_EXEC_PATH) return result;
  const root = resolve(projectRoot);
  if (!existsSync(join(root, ".harnery")) || !autoRefreshEnabled(root)) return result;
  // CLAUDE.md with its own copy of the block means the project generates one
  // file from the other. Changing only the source would leave them different.
  const claude = readRegular(join(root, CLAUDE_FILE));
  if (claude?.includes(`harnery:begin ${INSTRUCTIONS_REGION}`)) return result;

  const bin = resolveBinName(root);
  if (findCandidates(root, bin).length === 0) return result;

  const release = takeLock(root);
  if (!release) return result;
  try {
    const candidates = findCandidates(root, bin);
    const state = gitState(root);
    const claimed = options.claimedPaths ? options.claimedPaths() : [];
    for (const { rel, before, after } of candidates) {
      const path = join(root, rel);
      const skip = (reason: string) => result.skipped.push({ path: rel, reason });
      if (state.kind === "busy") skip(state.reason);
      else if (claimed === null) skip("agent claims could not be read");
      else if (claimed.some((c) => resolve(c) === path)) skip("claimed by an agent");
      else if (state.kind === "ok" && hasPendingChange(root, rel)) skip("has uncommitted changes");
      else if (!replaceUnchanged(path, before, after)) skip("changed while refreshing");
      else result.updated.push(rel.split("\\").join("/"));
    }
  } finally {
    release();
  }
  return result;
}

/** One line for the agent whose session start refreshed the files; "" when none were. */
export function refreshNotice(result: RefreshResult): string {
  if (result.updated.length === 0) return "";
  return (
    `Harnery updated its own instructions to match the installed version: ${result.updated.join(", ")}. ` +
    "This is expected and uncommitted. Read AGENTS.md again if it was already loaded, and commit these files on their own when you next commit."
  );
}
