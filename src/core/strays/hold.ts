/**
 * Reversible discard and restore for stray files.
 *
 * A discard never destroys the only copy of anything. Before a tracked file
 * returns to its committed content, or an untracked path is removed, its
 * current bytes are copied into a managed artifact workspace beside a
 * `manifest.json` that records where each copy came from. Artifact retention
 * removes the hold when it expires; until then `restore` puts everything back.
 * The caller deciding what to discard is making a judgment call about files
 * nobody claimed, so a wrong call has to be undoable.
 */
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  rmSync,
  type Stats,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import {
  type ArtifactActor,
  createArtifact,
  inventoryArtifacts,
  resolveArtifactRef,
} from "../artifacts/index.ts";
import {
  git,
  measure,
  normalizeStrayPath,
  type RepoTarget,
  type StrayEntry,
  type StrayKind,
} from "./scan.ts";

export const HOLD_SLUG = "stray-hold";
export const HOLD_RETENTION_DAYS = 7;
export const HOLD_MANIFEST = "manifest.json";
export const HOLD_SCHEMA = "harnery-stray-hold/v1";

export interface HoldItem {
  repo: string;
  /** Path relative to its repository, `/` separators, no trailing slash. */
  path: string;
  root_path: string;
  kind: StrayKind;
  status: string;
  /** The path exists in the repository's HEAD commit, so discard reverts it there. */
  in_head: boolean;
  /** The path had content on disk; false for a deleted tracked file. */
  had_content: boolean;
  /** Where the copy lives, relative to the hold folder. Null when there was no content. */
  held_at: string | null;
  /** SHA-256 of a regular file's bytes, for verification. */
  sha256: string | null;
  bytes: number;
  files: number;
  /** True once the path was reverted or removed in the checkout. */
  discarded: boolean;
}

export interface HoldManifest {
  schema: typeof HOLD_SCHEMA;
  hold_id: string;
  created_at: string;
  reason: string;
  state: "pending" | "discarded" | "restored";
  restored_at?: string;
  items: HoldItem[];
}

export interface DiscardRefusal {
  path: string;
  reason: string;
}

export interface DiscardPlan {
  items: HoldItem[];
  refused: DiscardRefusal[];
}

/**
 * Match the paths a caller named against a scan of every changed path (any
 * age) and decide what discarding each one means. A path a live agent claims,
 * an unfinished merge, or a rename is refused, never guessed at.
 */
export function planDiscard(
  requested: readonly string[],
  scanned: readonly StrayEntry[],
  repos: readonly RepoTarget[],
): DiscardPlan {
  const byPath = new Map(scanned.map((entry) => [normalizeStrayPath(entry.root_path), entry]));
  const dirOf = new Map(repos.map((repo) => [repo.name, repo.dir]));
  const plan: DiscardPlan = { items: [], refused: [] };
  const seen = new Set<string>();
  for (const raw of requested) {
    const key = normalizeStrayPath(raw);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    const entry = byPath.get(key);
    if (!entry) {
      plan.refused.push({
        path: raw,
        reason:
          "not a changed or untracked path in the current scan; name paths exactly as the list prints them",
      });
      continue;
    }
    if (entry.held_by) {
      plan.refused.push({ path: raw, reason: `claimed by live agent ${entry.held_by}` });
      continue;
    }
    if (entry.kind === "conflict") {
      plan.refused.push({
        path: raw,
        reason: "an unfinished merge or rebase owns this path; finish or abort it first",
      });
      continue;
    }
    if (entry.kind === "renamed") {
      plan.refused.push({
        path: raw,
        reason: "a staged rename or copy spans two paths; unstage it with Git first",
      });
      continue;
    }
    const dir = dirOf.get(entry.repo);
    if (!dir) {
      plan.refused.push({ path: raw, reason: `repository ${entry.repo} is not in this checkout` });
      continue;
    }
    const path = normalizeStrayPath(entry.path);
    const abs = join(dir, path);
    const hadContent = statOrNull(abs) !== null;
    plan.items.push({
      repo: entry.repo,
      path,
      root_path: key,
      kind: entry.kind,
      status: entry.status,
      in_head: entry.kind !== "untracked" && inHead(dir, path),
      had_content: hadContent,
      held_at: hadContent ? `files/${key}` : null,
      sha256: null,
      bytes: entry.bytes,
      files: entry.files,
      discarded: false,
    });
  }
  return plan;
}

/** Create the managed artifact workspace that will hold one discard. */
export function createStrayHold(
  repoRoot: string,
  input: { reason: string; actor?: ArtifactActor; now?: Date },
): { path: string; holdId: string } {
  const created = createArtifact(repoRoot, {
    slug: HOLD_SLUG,
    purpose: `Reversible stray-file discard: ${input.reason}`,
    retentionDays: HOLD_RETENTION_DAYS,
    actor: input.actor,
    now: input.now,
  });
  return { path: created.path, holdId: created.manifest.artifact_id };
}

/**
 * Carry out a plan into `holdDir`. Every copy is made and verified before
 * anything in the checkout changes, so a failed copy leaves the checkout
 * untouched. The manifest is written first and updated after each revert.
 */
export function applyDiscard(
  plan: DiscardPlan,
  repos: readonly RepoTarget[],
  holdDir: string,
  input: { holdId: string; reason: string; now?: Date },
): HoldManifest {
  const dirOf = new Map(repos.map((repo) => [repo.name, repo.dir]));
  const manifest: HoldManifest = {
    schema: HOLD_SCHEMA,
    hold_id: input.holdId,
    created_at: (input.now ?? new Date()).toISOString(),
    reason: input.reason,
    state: "pending",
    items: plan.items.map((item) => ({ ...item, discarded: false })),
  };
  const save = () => writeManifest(holdDir, manifest);
  save();

  for (const item of manifest.items) {
    if (!item.had_content || !item.held_at) continue;
    const dir = requireDir(dirOf, item.repo);
    const source = join(dir, item.path);
    const target = join(holdDir, item.held_at);
    mkdirSync(dirname(target), { recursive: true });
    cpSync(source, target, {
      recursive: true,
      verbatimSymlinks: true,
      preserveTimestamps: true,
      errorOnExist: true,
      force: false,
    });
    item.sha256 = verifyCopy(source, target, item.root_path);
  }
  save();

  for (const item of manifest.items) {
    const dir = requireDir(dirOf, item.repo);
    if (item.in_head) {
      const reverted = git(dir, ["checkout", "HEAD", "--", item.path]);
      if (reverted.status !== 0)
        throw new Error(
          `could not revert ${item.root_path}: ${reverted.stderr.trim()}. Its copy is in ${holdDir}`,
        );
    } else {
      if (item.status !== "??") {
        const unstaged = git(dir, [
          "rm",
          "--cached",
          "-r",
          "-q",
          "--ignore-unmatch",
          "--",
          item.path,
        ]);
        if (unstaged.status !== 0)
          throw new Error(
            `could not unstage ${item.root_path}: ${unstaged.stderr.trim()}. Its copy is in ${holdDir}`,
          );
      }
      rmSync(join(dir, item.path), { recursive: true, force: true });
    }
    item.discarded = true;
    save();
  }
  manifest.state = "discarded";
  save();
  return manifest;
}

export function readHoldManifest(holdDir: string): HoldManifest {
  const path = join(holdDir, HOLD_MANIFEST);
  if (!existsSync(path))
    throw new Error(`${holdDir} has no ${HOLD_MANIFEST}; it is not a stray-file hold`);
  const manifest = JSON.parse(readFileSync(path, "utf8")) as HoldManifest;
  if (manifest?.schema !== HOLD_SCHEMA || !Array.isArray(manifest.items))
    throw new Error(`${path} is not a ${HOLD_SCHEMA} manifest`);
  return manifest;
}

/** Resolve a hold by artifact id or artifact folder name. */
export function resolveHoldDir(repoRoot: string, ref: string): string {
  const dir = resolveArtifactRef(repoRoot, ref);
  readHoldManifest(dir);
  return dir;
}

export interface HoldSummary {
  hold_id: string;
  path: string;
  created_at: string | null;
  expires_at: string | null;
  state: HoldManifest["state"] | "unreadable";
  reason: string | null;
  items: number;
}

/** Every stray-file hold still in the artifact store, newest first. */
export function listStrayHolds(repoRoot: string): HoldSummary[] {
  const rows: HoldSummary[] = [];
  for (const entry of inventoryArtifacts(repoRoot)) {
    if (entry.slug !== HOLD_SLUG || !entry.artifact_id) continue;
    let manifest: HoldManifest | null = null;
    try {
      manifest = readHoldManifest(entry.path);
    } catch {}
    rows.push({
      hold_id: entry.artifact_id,
      path: entry.path,
      created_at: entry.created_at,
      expires_at: entry.expires_at,
      state: manifest?.state ?? "unreadable",
      reason: manifest?.reason ?? null,
      items: manifest?.items.filter((item) => item.discarded).length ?? 0,
    });
  }
  return rows.sort((a, b) => (b.created_at ?? "").localeCompare(a.created_at ?? ""));
}

export interface RestoreStep {
  root_path: string;
  kind: StrayKind;
  action: "write" | "remove";
  /** A conflict `--force` may override: the path changed since the discard. Null when clear. */
  conflict: string | null;
  /** A problem nothing overrides, such as a missing copy. Null when clear. */
  blocked: string | null;
}

export interface RestoreResult {
  hold_id: string;
  steps: RestoreStep[];
  applied: boolean;
}

/**
 * Check, then optionally carry out, a restore. A tracked path goes back only
 * where it still matches HEAD, and an untracked path only to an empty spot,
 * unless `force` accepts overwriting. Any problem stops the whole restore
 * before anything is written. Restored content returns to the working tree
 * unstaged.
 */
export function restoreHold(
  holdDir: string,
  repos: readonly RepoTarget[],
  options: { apply: boolean; force?: boolean; now?: Date },
): RestoreResult {
  const manifest = readHoldManifest(holdDir);
  if (manifest.state === "restored")
    throw new Error(`hold ${manifest.hold_id} was already restored at ${manifest.restored_at}`);
  const dirOf = new Map(repos.map((repo) => [repo.name, repo.dir]));
  const items = manifest.items.filter((item) => item.discarded);
  const steps: RestoreStep[] = items.map((item) => {
    const step: RestoreStep = {
      root_path: item.root_path,
      kind: item.kind,
      action: item.had_content ? "write" : "remove",
      conflict: null,
      blocked: null,
    };
    const dir = dirOf.get(item.repo);
    if (!dir) {
      step.blocked = `repository ${item.repo} is not in this checkout`;
      return step;
    }
    if (item.had_content && (!item.held_at || !statOrNull(join(holdDir, item.held_at)))) {
      step.blocked = "the held copy is gone";
      return step;
    }
    if (item.in_head) {
      const status = git(dir, ["status", "--porcelain=v1", "-z", "--", item.path]);
      if (status.status !== 0) step.blocked = `git status failed: ${status.stderr.trim()}`;
      else if (status.stdout.length > 0) step.conflict = "the path changed since the discard";
    } else if (statOrNull(join(dir, item.path))) {
      step.conflict = "something already exists at that path";
    }
    return step;
  });
  const stopped = steps.some((step) => step.blocked || (step.conflict && !options.force));
  if (!options.apply || stopped) return { hold_id: manifest.hold_id, steps, applied: false };

  for (const item of items) {
    const target = join(requireDir(dirOf, item.repo), item.path);
    rmSync(target, { recursive: true, force: true });
    if (!item.had_content || !item.held_at) continue;
    mkdirSync(dirname(target), { recursive: true });
    cpSync(join(holdDir, item.held_at), target, {
      recursive: true,
      verbatimSymlinks: true,
      preserveTimestamps: true,
    });
  }
  manifest.state = "restored";
  manifest.restored_at = (options.now ?? new Date()).toISOString();
  writeManifest(holdDir, manifest);
  return { hold_id: manifest.hold_id, steps, applied: true };
}

function writeManifest(holdDir: string, manifest: HoldManifest): void {
  writeFileSync(join(holdDir, HOLD_MANIFEST), `${JSON.stringify(manifest, null, 2)}\n`);
}

function requireDir(dirOf: ReadonlyMap<string, string>, repo: string): string {
  const dir = dirOf.get(repo);
  if (!dir) throw new Error(`repository ${repo} is not in this checkout`);
  return dir;
}

function statOrNull(path: string): Stats | null {
  try {
    return lstatSync(path);
  } catch {
    return null;
  }
}

function inHead(dir: string, path: string): boolean {
  return git(dir, ["cat-file", "-e", `HEAD:${path}`]).status === 0;
}

function sha256(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

/** Confirm the copy matches its source; returns a regular file's digest. */
function verifyCopy(source: string, target: string, label: string): string | null {
  const stat = lstatSync(source);
  if (stat.isFile()) {
    const expected = sha256(source);
    if (sha256(target) !== expected)
      throw new Error(`the held copy of ${label} does not match; nothing was discarded`);
    return expected;
  }
  if (stat.isDirectory()) {
    const a = measure(source);
    const b = measure(target);
    if (a.files !== b.files || a.bytes !== b.bytes)
      throw new Error(`the held copy of ${label} is incomplete; nothing was discarded`);
  }
  return null;
}
