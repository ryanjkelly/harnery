/**
 * Stray-file scan: every changed or untracked path in a checkout and its
 * initialized submodules, sorted into three groups.
 *
 *   - strays: unchanged for at least the age window and claimed by no live
 *     agent. Nobody is coming back for these.
 *   - recent: changed inside the window. Possibly live work; left alone.
 *   - held: claimed by a live agent session, whose own end-of-turn checks
 *     already cover it.
 *
 * A file an agent writes with a shell command leaves no file claim, so no
 * session is ever told to commit or remove it. This scan surfaces such files.
 * It is read-only: it never stages, commits, reverts, or deletes anything.
 * Age comes from the newest modification time inside the path, so a folder
 * still being written to stays recent.
 */
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, readdirSync, type Stats } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { readLiveCoordinationRow } from "../agents/state/live-coordination-view.ts";
import {
  readCoordinationViewV3,
  requireAuthoritySafeCoordinationViewV3,
} from "../events/v3/coordination-view.ts";

export type StrayKind = "untracked" | "modified" | "deleted" | "added" | "renamed" | "conflict";

export interface ChangedPath {
  /** The two status letters from `git status --porcelain=v1`. */
  status: string;
  /** Path relative to the repository that reported it, with `/` separators. An untracked folder ends in `/`. */
  path: string;
  kind: StrayKind;
}

export interface RepoTarget {
  /** `.` for the checkout itself, or the submodule's directory relative to it. */
  name: string;
  /** Absolute directory of the repository. */
  dir: string;
  /** Prefix that turns a repository-relative path into a root-relative one: `` or `sub/`. */
  prefix: string;
}

export interface StrayEntry extends ChangedPath {
  repo: string;
  /** Path relative to the checkout root, with `/` separators. Every subcommand accepts this form. */
  root_path: string;
  age_hours: number;
  last_changed: string;
  bytes: number;
  files: number;
  /** Name or instance id of the live agent whose claim covers the path, when one does. */
  held_by: string | null;
}

export interface StrayReport {
  min_age_hours: number;
  /** False when the coordination view could not be read safely; no path is then reported as held. */
  claims_verified: boolean;
  strays: StrayEntry[];
  recent: StrayEntry[];
  held: StrayEntry[];
}

/** One live claim: the absolute path it covers and who holds it. */
export interface LiveClaim {
  path: string;
  holder: string;
}

export const DEFAULT_MIN_AGE_HOURS = 48;

/** Upper bound on entries walked inside one untracked folder. */
const WALK_LIMIT = 50_000;

/** Harnery's own state folder is never reported as a stray. */
const STATE_DIR = ".harnery";

export function kindOf(status: string): StrayKind {
  if (status === "??") return "untracked";
  if (status.includes("U") || status === "AA" || status === "DD") return "conflict";
  if (status.includes("R") || status.includes("C")) return "renamed";
  if (status.includes("D")) return "deleted";
  if (status[0] === "A") return "added";
  return "modified";
}

/** Parse `git status --porcelain=v1 -z`. A rename or copy is followed by its original path, which is skipped. */
export function parsePorcelainZ(out: string): ChangedPath[] {
  const fields = out.split("\0");
  const rows: ChangedPath[] = [];
  for (let i = 0; i < fields.length; i++) {
    const entry = fields[i];
    if (!entry || entry.length < 4) continue;
    const status = entry.slice(0, 2);
    if (/[RC]/.test(status)) i++;
    rows.push({ status, path: entry.slice(3), kind: kindOf(status) });
  }
  return rows;
}

export function git(
  dir: string,
  args: readonly string[],
): { status: number; stdout: string; stderr: string } {
  const result = spawnSync("git", [...args], {
    cwd: dir,
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
    windowsHide: true,
  });
  return {
    status: result.status ?? 1,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? (result.error ? String(result.error) : ""),
  };
}

/**
 * Changed and untracked paths in one repository. Submodule entries are left
 * out: each initialized submodule is scanned as its own repository, and a
 * moved submodule pointer is not a stray file.
 */
export function changedPaths(dir: string): ChangedPath[] {
  if (!existsSync(dir)) return [];
  const result = git(dir, [
    "-c",
    "core.quotePath=false",
    "status",
    "--porcelain=v1",
    "-z",
    "--untracked-files=normal",
    "--ignore-submodules=all",
  ]);
  if (result.status !== 0) {
    throw new Error(
      `git status failed in ${dir}: ${result.stderr.trim() || `exit ${result.status}`}`,
    );
  }
  return parsePorcelainZ(result.stdout);
}

export interface Measure {
  newestMs: number;
  bytes: number;
  files: number;
}

function lstatOrNull(path: string): Stats | null {
  try {
    return lstatSync(path);
  } catch {
    return null;
  }
}

/**
 * Newest modification time, total size, and file count under `abs`. Links are
 * measured, never followed. A path that no longer exists (a deleted tracked
 * file) takes the time of its nearest surviving folder, because deleting a
 * file updates the folder that held it.
 */
export function measure(abs: string): Measure {
  const probe = abs.replace(/[\\/]+$/, "");
  if (!lstatOrNull(probe)) {
    let parent = dirname(probe);
    while (!lstatOrNull(parent) && dirname(parent) !== parent) parent = dirname(parent);
    return { newestMs: lstatOrNull(parent)?.mtimeMs ?? 0, bytes: 0, files: 0 };
  }
  const result: Measure = { newestMs: 0, bytes: 0, files: 0 };
  const stack = [probe];
  let seen = 0;
  while (stack.length > 0 && seen < WALK_LIMIT) {
    const current = stack.pop()!;
    seen++;
    const stat = lstatOrNull(current);
    if (!stat) continue;
    if (stat.mtimeMs > result.newestMs) result.newestMs = stat.mtimeMs;
    if (stat.isDirectory()) {
      let names: string[] = [];
      try {
        names = readdirSync(current);
      } catch {
        continue;
      }
      for (const name of names) stack.push(join(current, name));
    } else {
      result.bytes += stat.size;
      result.files++;
    }
  }
  return result;
}

/** True when `a` and `b` are the same path or one contains the other. */
export function pathsOverlap(a: string, b: string): boolean {
  const inside = (parent: string, child: string) => {
    const rel = relative(parent, child);
    return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
  };
  return inside(a, b) || inside(b, a);
}

/** The live holder whose claim covers or sits inside `absPath`, if any. */
export function holderOf(absPath: string, claims: readonly LiveClaim[]): string | null {
  const bare = absPath.replace(/[\\/]+$/, "");
  for (const claim of claims) {
    if (pathsOverlap(bare, claim.path)) return claim.holder;
  }
  return null;
}

/**
 * Every file claim held by a live, authority-eligible agent session, resolved
 * against `coordRoot`. Returns `null` when the coordination view cannot be
 * trusted, so callers can fail closed. A workspace without coordination state
 * has no claims.
 */
export function readLiveClaims(coordRoot: string | null | undefined): LiveClaim[] | null {
  if (!coordRoot || !existsSync(join(coordRoot, STATE_DIR))) return [];
  let view: ReturnType<typeof readCoordinationViewV3>;
  try {
    view = requireAuthoritySafeCoordinationViewV3(readCoordinationViewV3(coordRoot));
  } catch {
    return null;
  }
  const claims: LiveClaim[] = [];
  for (const peer of Object.values(view.instances)) {
    if (!peer.authority_eligible || peer.files_touched.length === 0) continue;
    let holder = peer.instance_id;
    try {
      holder = readLiveCoordinationRow(coordRoot, peer.instance_id)?.name || holder;
    } catch {}
    for (const claim of peer.files_touched) {
      claims.push({ path: resolve(coordRoot, claim), holder });
    }
  }
  return claims;
}

/**
 * The checkout and each named submodule that is initialized. Submodule names
 * are directories relative to `repoRoot`; ones without a `.git` entry are
 * skipped.
 */
export function repoTargets(repoRoot: string, submodules: readonly string[] = []): RepoTarget[] {
  const root = resolve(repoRoot);
  const targets: RepoTarget[] = [{ name: ".", dir: root, prefix: "" }];
  for (const raw of submodules) {
    const name = raw
      .replace(/\\/g, "/")
      .replace(/^\.\/+/, "")
      .replace(/\/+$/, "");
    if (!name || name === ".") continue;
    const dir = join(root, name);
    if (!existsSync(join(dir, ".git"))) continue;
    targets.push({ name, dir, prefix: `${name}/` });
  }
  return targets;
}

export interface ScanOptions {
  minAgeHours?: number;
  now?: Date;
  /** Live claims; `null` means they could not be verified. */
  claims?: readonly LiveClaim[] | null;
}

export function scanStrays(repos: readonly RepoTarget[], options: ScanOptions = {}): StrayReport {
  const minAgeHours = options.minAgeHours ?? DEFAULT_MIN_AGE_HOURS;
  if (!Number.isFinite(minAgeHours) || minAgeHours < 0)
    throw new Error("minimum age must be zero or more hours");
  const nowMs = (options.now ?? new Date()).getTime();
  const claims = options.claims ?? [];
  const report: StrayReport = {
    min_age_hours: minAgeHours,
    claims_verified: options.claims !== null,
    strays: [],
    recent: [],
    held: [],
  };
  const lastChanged = new Map<StrayEntry, number>();

  for (const repo of repos) {
    for (const changed of changedPaths(repo.dir)) {
      const rootPath = repo.prefix + changed.path;
      if (rootPath === `${STATE_DIR}/` || rootPath.startsWith(`${STATE_DIR}/`)) continue;
      const abs = join(repo.dir, changed.path);
      const measured = measure(abs);
      const ageHours = Math.max(0, (nowMs - measured.newestMs) / 3_600_000);
      const entry: StrayEntry = {
        ...changed,
        repo: repo.name,
        root_path: rootPath,
        age_hours: Math.round(ageHours * 10) / 10,
        last_changed: new Date(measured.newestMs).toISOString(),
        bytes: measured.bytes,
        files: measured.files,
        held_by: holderOf(abs, claims ?? []),
      };
      lastChanged.set(entry, measured.newestMs);
      if (entry.held_by) report.held.push(entry);
      else if (ageHours >= minAgeHours) report.strays.push(entry);
      else report.recent.push(entry);
    }
  }
  const oldestFirst = (a: StrayEntry, b: StrayEntry) =>
    (lastChanged.get(a) ?? 0) - (lastChanged.get(b) ?? 0);
  report.strays.sort(oldestFirst);
  report.recent.sort(oldestFirst);
  report.held.sort(oldestFirst);
  return report;
}

/** Normalize a caller-supplied path to the root-relative `/` form the scan prints. */
export function normalizeStrayPath(raw: string): string {
  return raw
    .replace(/\\/g, "/")
    .replace(/^(\.\/)+/, "")
    .replace(/\/+$/, "");
}
