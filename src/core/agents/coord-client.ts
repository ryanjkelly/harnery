/**
 * The coordination helpers.
 *
 * Both surfaces (bash hooks + this TS module) write into the same
 * `.harnery/active/<owner>.json` heartbeat files and `.harnery/pid-map/`
 * ppid map, so a single coord state can be observed and mutated from
 * either side without divergence.
 */

import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve, sep } from "node:path";
import {
  listHookProducerStateRecordsV3,
  readArchivedRuntimeTranscriptPathV3,
  readHookProducerStateV3,
} from "../events/v3/producers/recorder.ts";
import { readNativeParentReference } from "../hooks/adapter/native-parent.ts";

// A downstream consumer vendors this file with its producer and native
// transcript readers. Keep new imports within that dependency set.

const MAX_INSTANCE_ID_LENGTH = 128;

/**
 * Instance IDs become coordination filenames, so only one portable basename
 * alphabet is accepted at every filesystem boundary. UUIDs, test IDs, and
 * legacy hex IDs all fit this contract; separators and dot segments do not.
 */
export function isSafeInstanceId(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_INSTANCE_ID_LENGTH) {
    return false;
  }
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    const alpha = (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
    const digit = code >= 48 && code <= 57;
    if (!alpha && !digit && code !== 45 && code !== 95) return false;
  }
  return true;
}

export function assertSafeInstanceId(value: unknown): asserts value is string {
  if (!isSafeInstanceId(value)) {
    throw new Error("instance_id must be 1-128 ASCII letters, digits, hyphens, or underscores");
  }
}

/**
 * Resolve one direct-child filename beneath a trusted coordination directory.
 *
 * This is a second boundary behind the instance-ID allowlist. Normalizing the
 * candidate and proving its directory prefix prevents traversal even if a new
 * caller constructs a filename from a different untrusted source.
 */
export function resolveContainedFile(directory: string, fileName: string): string {
  const root = resolve(directory);
  const candidate = resolve(root, fileName);
  if (!candidate.startsWith(`${root}${sep}`) || dirname(candidate) !== root) {
    throw new Error("coordination filename must resolve directly beneath its root");
  }
  return candidate;
}

/**
 * Resolve the monorepo root for coord-state purposes.
 *
 * Thin alias for `resolveCoordRoot()`; kept because it is the name the CLI
 * command modules and the vendored downstream consumer already import.
 */
export function monorepoRoot(): string | null {
  return resolveCoordRoot();
}

/**
 * THE coordination-root resolution. Every surface — the hooks, the CLI's reads,
 * and the CLI's canonical emits — resolves through this one function, because a
 * root the two layers disagree about is a root that silently breaks the
 * end-of-turn rules: the hook evaluates `coord.status_observed` from the stream
 * it reads, so an emit into a different V3 ledger root is invisible
 * and rule 1/3 blocks a turn that did run `agents status`, with no sequence of
 * CLI commands able to satisfy it.
 *
 * Precedence:
 *   1. `HARNERY_COORD_ROOT_OVERRIDE` — explicit pin (tests, git hooks, and the
 *      root every coord-helper spawn pins for its child).
 *   2. `CLAUDE_PROJECT_DIR` — the adapter stating which project it opened. Hook
 *      processes inherit the session's *shell* cwd, which follows `cd` into a
 *      subdirectory or submodule that may carry a `.harnery/` of its own (or
 *      none at all), so the adapter's own statement outranks the cwd walk.
 *   3. The candidate root that already holds THIS session's heartbeat.
 *   4. The nearest enclosing `.harnery/`, then a git-derived root.
 *
 * Step 3 is what makes CLI/hook disagreement structurally impossible rather
 * than a coin flip. Choosing either root unconditionally is wrong in one
 * direction each: preferring the git superproject strands a session whose
 * adapter opened the submodule itself (its heartbeat lives in the submodule,
 * so status/set-task wrote events the hook never read), while walking up from
 * cwd alone strands the opposite case, a session opened on the superproject
 * whose shell has cd'd into a submodule that carries its own `.harnery/`
 * (regression-tested in tests/unit/coord-helper-root-pin.test.ts). The session's
 * own heartbeat settles it: whichever root the hook registered this session in
 * is the root the CLI must use, and the adapter-exported session id needed to
 * recognize it is available to a plain tool-call subprocess even though
 * `CLAUDE_PROJECT_DIR` is not.
 */
export function resolveCoordRoot(start: string = process.cwd()): string | null {
  const rootOverride = process.env.HARNERY_COORD_ROOT_OVERRIDE;
  if (rootOverride) return rootOverride;

  const projectDir = process.env.CLAUDE_PROJECT_DIR;
  if (projectDir) {
    const fromProject = nearestCoordRoot(projectDir);
    if (fromProject) return fromProject;
  }

  // Nearest-first, so the fallback at the end keeps the historical cwd-walk
  // behavior for a shell that has no registered session at all.
  const ancestors = ancestorCoordRoots(start);
  for (const candidate of ancestors) {
    if (rootKnowsSession(candidate)) return candidate;
  }

  // Only reached when no enclosing root knows this session: a linked worktree
  // of a submodule has no ancestor relationship with the superproject that
  // registered the session, so ask git for it. Skip the three `git rev-parse`
  // spawns when `ancestors` already found a `.harnery/` and the nearest `.git`
  // is a plain directory (not a gitfile for a worktree/submodule), since git
  // cannot discover any root outside the ancestor chain in that layout.
  const needGitRoots = ancestors.length === 0 || mayBeLinkedWorktreeOrSubmodule(start);
  const gitRoots = needGitRoots ? gitCoordRoots(start).filter((r) => !ancestors.includes(r)) : [];
  for (const candidate of gitRoots) {
    if (rootKnowsSession(candidate)) return candidate;
  }

  if (ancestors.length > 0) return ancestors[0] as string;
  if (gitRoots.length > 0) return gitRoots[0] as string;
  // Nothing carries `.harnery/` yet. Hand back the enclosing checkout so a
  // first run (`harn init`, agent-hook's session.started) has somewhere to
  // create it.
  return gitToplevel(start);
}

/**
 * True when `start` may sit inside a linked worktree or submodule whose
 * superproject is not an ancestor (`.git` is a gitfile, or `GIT_DIR` is set).
 * A plain `.git` directory guarantees `--show-toplevel`, `--git-common-dir`,
 * and `--show-superproject-working-tree` cannot reveal a root outside `start`'s
 * own ancestor chain.
 */
function mayBeLinkedWorktreeOrSubmodule(start: string): boolean {
  if (process.env.GIT_DIR) return true;
  let dir = resolve(start);
  while (true) {
    const dotGit = join(dir, ".git");
    try {
      const st = statSync(dotGit);
      return !st.isDirectory();
    } catch {
      // No `.git` at this level; keep walking up.
    }
    const parent = dirname(dir);
    if (parent === dir) return false;
    dir = parent;
  }
}

/** Nearest enclosing directory carrying `.harnery/`, or null. */
export function nearestCoordRoot(start: string): string | null {
  return ancestorCoordRoots(start)[0] ?? null;
}

/** Every enclosing directory carrying `.harnery/`, nearest first. */
function ancestorCoordRoots(start: string): string[] {
  const found: string[] = [];
  let dir = resolve(start);
  while (true) {
    if (existsSync(join(dir, ".harnery"))) found.push(dir);
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return found;
}

/**
 * Does this root's `.harnery/` already know the process asking?
 *
 * Two discriminators, both genuinely about *this* session: the adapter-exported
 * session id matching live V3 producer state, and a pid-map row on our own ppid
 * chain. Deliberately NOT the single-live-agent fallback that owner resolution
 * ends with — a lone stranger in the wrong root is exactly how `whoami` came to
 * report another agent's name and task as its own.
 */
export function rootKnowsSession(root: string): boolean {
  // A verified ended child must stay in the root that recorded it.
  if (resolveOwnerBySessionEnvDetailed(root)) return true;
  return resolveOwnerByPidmap(root).owner !== null;
}

/**
 * Git-derived candidate roots for `start`, in preference order, filtered to
 * those that actually carry `.harnery/`.
 *
 * Spawns run with `cwd: start` rather than the process cwd so an injected
 * start dir resolves its own repository — without that, a call about some
 * unrelated directory inherits this process's repo and can resolve a root that
 * has nothing to do with the question asked.
 */
function gitCoordRoots(start: string): string[] {
  const roots: string[] = [];
  const push = (value: string | null) => {
    if (value && existsSync(join(value, ".harnery")) && !roots.includes(value)) roots.push(value);
  };

  // Superproject working tree (running from inside a submodule).
  push(gitRevParse(start, "--show-superproject-working-tree"));

  // `--git-common-dir` fallback for submodule worktrees: `git worktree add`
  // inside a submodule produces a worktree whose superproject working tree is
  // empty (the worktree has no submodule relationship of its own), but the
  // common dir points at `<superproject>/.git/modules/<name>/`, so the
  // superproject is recoverable by stripping that suffix.
  const common = gitRevParse(start, "--git-common-dir");
  if (common) {
    const idx = common.indexOf("/.git/modules/");
    if (idx !== -1) push(common.substring(0, idx));
  }

  // Top-level (regular checkout).
  push(gitRevParse(start, "--show-toplevel"));
  return roots;
}

function gitToplevel(start: string): string | null {
  return gitRevParse(start, "--show-toplevel");
}

function gitRevParse(cwd: string, flag: string): string | null {
  const key = `${cwd}\0${flag}`;
  const cached = gitRevParseCache.get(key);
  if (cached !== undefined) return cached;
  let value: string | null = null;
  try {
    // `cwd` must exist or the spawn itself fails; callers pass paths that may
    // not (a project dir from a stale env var), so treat any failure as "no
    // answer" rather than letting it throw.
    const r = spawnSync("git", ["rev-parse", flag], { encoding: "utf8", cwd, windowsHide: true });
    if (r.status === 0) value = r.stdout.trim() || null;
  } catch {
    value = null;
  }
  gitRevParseCache.set(key, value);
  return value;
}

/**
 * Memoized because git spawns are the expensive part of resolution and every
 * CLI command resolves the root many times per invocation. Keyed by (cwd, flag);
 * a repository's identity does not change under a running process.
 */
const gitRevParseCache = new Map<string, string | null>();

/** Parse owner from a pid-map row (`owner` or `owner\tplatform`). */
export function parsePidmapRowOwner(row: string): string {
  const trimmed = row.trim();
  const tab = trimmed.indexOf("\t");
  return tab >= 0 ? trimmed.slice(0, tab) : trimmed;
}

/** Parse platform from a pid-map row; legacy rows default to `claude-code`. */
export function parsePidmapRowPlatform(row: string): string {
  const platform = row.trim().split("\t")[1]?.trim();
  return platform || "claude-code";
}

/** Parse the start token from a pid-map row; rows written before it carry none. */
export function parsePidmapRowStartToken(row: string): string | undefined {
  return row.trim().split("\t")[2]?.trim() || undefined;
}

/**
 * Is the process now holding `pid` the one this row was written for?
 *
 * A pid is a number the OS re-issues, and quickly: a `pid_max` of 99999 against
 * ~100 new processes a second recycles the whole space about every quarter
 * hour. Believing a row past that point resolves this session to whichever
 * agent last held the number — which is what made `whoami` report a stranger's
 * name and files. The start token settles it, since two processes may share a
 * pid but never a pid and a start instant.
 *
 * Deliberately inlined rather than imported from `state/proc-start.ts`: this
 * file is vendored verbatim into a downstream consumer and stays on node
 * builtins only. The token is a wire format shared with that module and with
 * the host's commit guard, so the copies must agree byte for byte; exported so
 * a test can hold this one against `processStartToken` and fail on drift.
 */
export function pidStartToken(pid: number): string | null {
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  const forced = process.env.HARNERY_PID_PROBE;
  const forcedProbe =
    forced === "procfs" || forced === "ps" || forced === "windows" ? forced : undefined;
  // Windows has neither procfs nor `ps`; it reports the creation time in UTC
  // ticks, which needs no locale pinning.
  if (forcedProbe === "windows" || (!forcedProbe && process.platform === "win32")) {
    const native = windowsStartTicksInProcess(pid);
    if (native.available) return native.ticks ? `w${native.ticks}` : null;
    try {
      const out = spawnSync(
        "powershell.exe",
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          `try { (Get-Process -Id ${pid} -ErrorAction Stop).StartTime.ToUniversalTime().Ticks } catch { exit 1 }`,
        ],
        { encoding: "utf8", timeout: 4_000, windowsHide: true },
      );
      const ticks = out.stdout?.trim();
      return out.status === 0 && ticks && /^\d+$/.test(ticks) ? `w${ticks}` : null;
    } catch {
      return null;
    }
  }
  const useProcfs =
    forcedProbe === "procfs" || (forcedProbe !== "ps" && existsSync("/proc/self/stat"));
  // Use one probe method per machine. Falling back to the other on a read failure would
  // answer in the wrong dialect and read as a recycled pid.
  if (useProcfs) {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      const afterComm = stat.slice(stat.lastIndexOf(") ") + 2);
      // Fields after comm, 0-based: 0 is state (field 3), starttime (22) is 19.
      const ticks = afterComm.split(" ")[19];
      if (!ticks || !/^\d+$/.test(ticks)) return null;
      // Ticks count from boot, so they repeat across reboots; the boot id scopes
      // them. Rows written before it carry ticks alone and still compare.
      let boot = "";
      try {
        const raw = readFileSync("/proc/sys/kernel/random/boot_id", "utf8")
          .trim()
          .replace(/-/g, "");
        if (/^[0-9a-f]{8,}$/.test(raw)) boot = `${raw.slice(0, 8)}.`;
      } catch {
        /* unnamed boot: fall back to the tick-only shape */
      }
      return `l${boot}${ticks}`;
    } catch {
      return null;
    }
  }
  try {
    // TZ and locale are pinned because `ps` renders the date through them, and
    // two callers with different environments must not disagree about one
    // process.
    const out = spawnSync("ps", ["-o", "lstart=", "-p", String(pid)], {
      windowsHide: true,
      encoding: "utf8",
      timeout: 2000,
      env: { ...process.env, TZ: "UTC", LC_ALL: "C" },
    });
    if (out.status !== 0) return null;
    const lstart = (out.stdout ?? "").split("\n")[0]?.trim().replace(/\s+/g, " ");
    return lstart ? `p${lstart}` : null;
  } catch {
    return null;
  }
}

function pidWasRecycled(pid: number, row: string): boolean {
  const recorded = parsePidmapRowStartToken(row);
  if (!recorded) return false; // pre-token row: unverifiable, behave as before
  const current = pidStartToken(pid);
  if (!current) return false;
  if (current === recorded) return false;
  // A row predating the boot segment recorded ticks alone; compare it on what
  // it recorded rather than pruning every live row on the first upgraded run.
  if (
    recorded[0] === "l" &&
    current[0] === "l" &&
    recorded.includes(".") !== current.includes(".")
  ) {
    const ticks = (t: string) => (t.includes(".") ? t.slice(t.indexOf(".") + 1) : t.slice(1));
    return ticks(recorded) !== ticks(current);
  }
  return true;
}

function readPidmapRow(pidmapDir: string, pid: number): string | null {
  const candidate = resolve(pidmapDir, String(pid));
  if (!existsSync(candidate)) return null;
  try {
    const row = readFileSync(candidate, "utf8").trim();
    return row || null;
  } catch {
    return null;
  }
}

/**
 * Walk up the ppid chain looking for a pid-map entry. Returns
 * the resolved instance_id or null.
 *
 * Pid-map files are `instance_id` or `instance_id\tplatform` (Cursor Phase 1).
 * Prefer a row whose platform matches `HARNERY_AGENT_COORD_PLATFORM` (default
 * `claude-code`); otherwise return the first owner seen on the walk.
 *
 * Subagents intentionally do not write pid-map entries; a bare Bash-tool
 * ppid-walk from inside an unbridged child therefore resolves to the parent's
 * pid-map entry. Native hook bridges supersede this fallback through the
 * child session environment.
 */
export function resolveOwner(): string | null {
  return resolveOwnerWithSource().owner;
}

/**
 * Like `resolveOwner` but also reports which resolution path matched.
 * Used by `harn agents whoami` to surface the path (`env` / `pidmap`) in
 * the diagnostic output. Operators trying to debug "why doesn't my
 * Codex session see itself?" need to know whether `HARNERY_AGENT_COORD_OWNER`
 * is propagating or the ppid-walk is the load-bearing path.
 */
export function resolveOwnerWithSource(): { owner: string | null; source: OwnerSource } {
  const bridge = process.env.HARNERY_AGENT_COORD_BRIDGE?.trim();
  const envOwner = process.env.HARNERY_AGENT_COORD_OWNER?.trim();
  // A bridge-marked child must prove identity through a live V3 producer. An
  // inherited owner override is only a string, so trusting it here would let a
  // stale or foreign environment bypass the bridge's fail-closed contract.
  if (envOwner && !bridge) {
    return { owner: envOwner, source: "env" };
  }

  const root = monorepoRoot();
  if (!root) return { owner: null, source: "none" };
  return resolveOwnerInRoot(root, { singleton: true });
}

/** Which resolution path named the owner. */
export type OwnerSource =
  | "env"
  | "pidmap"
  | "pidmap_fallback"
  | "session_env"
  | "active_singleton"
  | "none";

/**
 * Owner resolution against ONE given root: the session-env join, then the
 * pid-map walk, then (only when `singleton` is set) the sole live agent.
 */
function resolveOwnerInRoot(
  root: string,
  options: { singleton: boolean },
): { owner: string | null; source: Exclude<OwnerSource, "env"> } {
  const bridge = process.env.HARNERY_AGENT_COORD_BRIDGE?.trim();

  // Every supported adapter exports its native session id into subprocesses.
  // Match it against the live V3 producer state, never a disposable cache.
  if (shouldPreferSessionEnv()) {
    const bySession = resolveOwnerBySessionEnvDetailed(root);
    if (bySession) {
      // Env vars cross process boundaries that session identity does not: a
      // nested different-adapter child inherits its spawner's exported id (a
      // Codex session's CODEX_THREAD_ID survives into a `claude -p` child's
      // shells untouched), and that stale statement joins the spawner's live
      // producer. The nearest token-verified pid-map anchor names the session
      // whose tool environment this process actually runs in, so on a
      // CROSS-adapter conflict the anchor wins — the anchoring adapter never
      // stamps another adapter's variable, so a foreign-adapter id here is
      // inherited context, while the anchor row is re-healed on every tool
      // call. A SAME-adapter conflict keeps the env: the adapter stamps its
      // own variable fresh per tool call, and the row may lag one heal (e.g.
      // a session id change inside one process). Only per-session-process
      // adapters may anchor (claude-code, codex) — Cursor sessions share one
      // terminal process, so a verified Cursor row can belong to a sibling
      // session. Unverified rows keep losing to the env too: without a start
      // token the row is the guess the env ordering was introduced to beat.
      // Never for bridge-marked children: a connector crosses a process-tree
      // boundary, so an anchor in THIS tree is someone else's by definition.
      // Nor inside an OpenCode tool shell: a server started from another
      // agent's shell has that agent's anchor ABOVE it on the chain.
      const anchor = bridge || openCodeToolShell() ? null : nearestVerifiedSessionAnchor(root);
      if (
        anchor &&
        anchor.owner !== bySession.owner &&
        !bySession.adapters.includes(anchor.platform) &&
        (anchor.platform === "claude-code" || anchor.platform === "codex")
      ) {
        return { owner: anchor.owner, source: "pidmap" };
      }
      return { owner: bySession.owner, source: "session_env" };
    }
  }

  // Connector children cross process-tree boundaries where pid ancestry is
  // not logical session identity. Once marked, a missing V3 generation is
  // terminal: never guess through pid-map or singleton fallback.
  if (bridge) return { owner: null, source: "none" };

  // One OpenCode server runs many sessions, so its pid-map row names whichever
  // ran a tool last, and any row above it belongs to whoever started the
  // server. Neither says which session this shell belongs to.
  if (openCodeToolShell()) return { owner: null, source: "none" };

  if (!existsSync(resolve(root, ".harnery", "pid-map"))) return { owner: null, source: "none" };

  const byPidmap = resolveOwnerByPidmap(root);
  if (byPidmap.owner) return byPidmap;

  // Last resort: if exactly one V3 generation is live in this coord root, it's
  // unambiguously us — resolve to it. This is what lets the bare `agents
  // status` / `set-task` the stop hook recommends work without a `--session-id`
  // flag in the common single-agent case. With 0 or 2+ live agents it would be
  // a guess, so we stay null and require the explicit flag.
  const singleton = options.singleton ? resolveSingleActiveOwner(root) : null;
  if (singleton) {
    return { owner: singleton, source: "active_singleton" };
  }

  return { owner: null, source: "none" };
}

/**
 * Like `resolveOwnerWithSource`, but also looks for this session in the other
 * coordination roots that could have registered it, and reports which root
 * answered.
 *
 * `HARNERY_COORD_ROOT_OVERRIDE` lets an agent act on another project's
 * `.harnery/` than the one its own session lives in. That root has never seen
 * the session, so plain resolution there finds nobody (or, worse, guesses the
 * sole live agent of that project). A command that must name the caller to a
 * person, such as a desktop-control prompt, needs the real agent.
 *
 * Order: an explicit owner override; a verified match (session env or pid map)
 * in the current root; a verified match in another candidate root (the
 * adapter's `CLAUDE_PROJECT_DIR`, the roots enclosing `start`, the git-derived
 * roots, then the roots enclosing the current one); the current root's sole
 * live agent; none. Other roots never use the sole-live-agent guess, because a
 * stranger in a project this process does not belong to is not its session.
 */
export function resolveOwnerAcrossRoots(start: string = process.cwd()): {
  owner: string | null;
  /** The root that knows the owner; the current root when none does. */
  root: string | null;
  source: OwnerSource;
} {
  const current = resolveCoordRoot(start);
  const bridge = process.env.HARNERY_AGENT_COORD_BRIDGE?.trim();
  const envOwner = process.env.HARNERY_AGENT_COORD_OWNER?.trim();
  if (envOwner && !bridge) return { owner: envOwner, root: current, source: "env" };
  if (current) {
    const here = resolveOwnerInRoot(current, { singleton: false });
    if (here.owner || here.source === "session_env") return { ...here, root: current };
  }
  for (const candidate of sessionHomeCandidates(current, start)) {
    const there = resolveOwnerInRoot(candidate, { singleton: false });
    if (there.owner || there.source === "session_env") return { ...there, root: candidate };
  }
  if (current && !openCodeToolShell() && existsSync(resolve(current, ".harnery", "pid-map"))) {
    const singleton = resolveSingleActiveOwner(current);
    if (singleton) return { owner: singleton, root: current, source: "active_singleton" };
  }
  return { owner: null, root: current, source: "none" };
}

/** Roots other than `current` that could hold this session, most likely first. */
function sessionHomeCandidates(current: string | null, start: string): string[] {
  const skip = current ? resolve(current) : null;
  const found: string[] = [];
  const push = (value: string | null | undefined) => {
    if (!value) return;
    const normalized = resolve(value);
    if (normalized !== skip && !found.includes(normalized)) found.push(normalized);
  };
  const projectDir = process.env.CLAUDE_PROJECT_DIR;
  if (projectDir) push(nearestCoordRoot(projectDir));
  for (const root of ancestorCoordRoots(start)) push(root);
  for (const root of gitCoordRoots(start)) push(root);
  if (current) for (const root of ancestorCoordRoots(dirname(resolve(current)))) push(root);
  return found;
}

/**
 * The nearest pid-map anchor on our own ppid chain whose start token PROVES the
 * row still describes the process holding that pid, or null when the nearest
 * row is unverified, recycled, or absent.
 *
 * Nearest matters: in a nested-agent tree (session A spawns a headless session
 * B whose shell runs this code), both A's and B's adapter processes are
 * ancestors, and only the innermost one owns this process's tool environment.
 * Exported for unit testing with an injectable root.
 */
export function nearestVerifiedSessionAnchor(
  root: string,
): { owner: string; platform: string } | null {
  const pidmapDir = resolve(root, ".harnery", "pid-map");
  if (!existsSync(pidmapDir)) return null;
  let pid: number | null = process.pid;
  for (let hop = 0; hop < 20; hop++) {
    if (pid === null) break;
    const row = readPidmapRow(pidmapDir, pid);
    if (row) {
      const owner = parsePidmapRowOwner(row);
      if (owner && !pidWasRecycled(pid, row)) {
        // A recycled row is about a dead process's tenure of this pid — walk
        // past it like the owner walk does. A live row without a provable
        // token match is the nearest anchor but not a VERIFIED one: stop and
        // report none, so the session env keeps outranking guesses.
        const token = parsePidmapRowStartToken(row);
        if (!token || !pidStartToken(pid)) return null;
        return { owner, platform: parsePidmapRowPlatform(row) };
      }
    }
    pid = readPpid(pid);
  }
  return null;
}

/**
 * Walk our own ppid chain for a pid-map row in ONE given root.
 *
 * Root-parameterized (rather than resolving the root itself) so root resolution
 * can use it as a discriminator without recursing back into itself.
 */
export function resolveOwnerByPidmap(root: string): {
  owner: string | null;
  source: "pidmap" | "pidmap_fallback" | "none";
} {
  const pidmapDir = resolve(root, ".harnery", "pid-map");
  if (!existsSync(pidmapDir)) return { owner: null, source: "none" };

  const prefer = process.env.HARNERY_AGENT_COORD_PLATFORM?.trim() || "claude-code";
  let fallbackOwner: string | null = null;
  let pid: number | null = process.pid;

  for (let hop = 0; hop < 20; hop++) {
    if (pid === null) break;
    const row = readPidmapRow(pidmapDir, pid);
    if (row && !pidWasRecycled(pid, row)) {
      const rowOwner = parsePidmapRowOwner(row);
      const rowPlat = parsePidmapRowPlatform(row);
      if (rowPlat === prefer) {
        return { owner: rowOwner || null, source: "pidmap" };
      }
      if (!fallbackOwner && rowOwner) fallbackOwner = rowOwner;
    }
    pid = readPpid(pid);
  }
  if (fallbackOwner) {
    return { owner: fallbackOwner, source: "pidmap_fallback" };
  }
  return { owner: null, source: "none" };
}

/**
 * Adapter-exported session-id environment variables, in precedence order. Each
 * supported adapter propagates its session id into the env of the subprocess it
 * spawns for a tool call (Claude Code's Bash tool, Cursor's terminal, Codex's
 * shell). A coord CLI invoked as such a tool can therefore recover its own
 * identity from the env even when the ppid walk misses.
 *
 * Kept inline to avoid a separate environment helper in the vendored client.
 */
const SESSION_ID_ENV_VARS = [
  "HARNERY_AGENT_COORD_SESSION_ID", // explicit override, wins if set
  "CLAUDE_CODE_SESSION_ID",
  "CURSOR_SESSION_ID",
  "CURSOR_CONVERSATION_ID",
  "CODEX_SESSION_ID",
  "CODEX_THREAD_ID",
  // OpenCode 2.3.2 and later sets this in every tool shell. Inside one it is
  // read before the variables above (see `openCodeToolShell`).
  "OPENCODE_SESSION_ID",
  // Antigravity exports the active conversation id into every run_command shell.
  "ANTIGRAVITY_CONVERSATION_ID",
] as const;

type AgentProcess = "claude-code" | "codex" | "cursor" | "opencode" | "antigravity";

const AGENT_PROCESS_NAMES: Readonly<Record<string, AgentProcess>> = {
  claude: "claude-code",
  "claude-code": "claude-code",
  codex: "codex",
  cursor: "cursor",
  "cursor-agent": "cursor",
  opencode: "opencode",
  "opencode-pty": "opencode",
  antigravity: "antigravity",
  agy: "antigravity",
};

/** Which agent CLI a process is, from its name and, where known, its argv[0]. */
function agentProcessName(pid: number, comm: string, exe?: string): AgentProcess | null {
  // Claude Code states its own pid, and can run under a version-numbered name.
  if (process.env.CLAUDE_PID?.trim() === String(pid)) return "claude-code";
  for (const value of [comm, exe]) {
    const name = value
      ?.split(/[\\/]/)
      .pop()
      ?.toLowerCase()
      .replace(/\.exe$/, "");
    if (name && Object.hasOwn(AGENT_PROCESS_NAMES, name)) return AGENT_PROCESS_NAMES[name]!;
  }
  // Installed as `<cli>/versions/<version>...`, where the file is not named for it.
  const versioned = /[\\/](claude|cursor-agent)[\\/]versions[\\/]/.exec(`${comm}\n${exe ?? ""}`);
  return versioned ? AGENT_PROCESS_NAMES[versioned[1]!]! : null;
}

let nearestAgentCache: AgentProcess | null | undefined;

/**
 * The agent CLI nearest above this process, or null when the chain shows none
 * (a detached shell, or Windows, where only parent pids are read here). The
 * answer cannot change while this process lives, so it is read once.
 */
function nearestAgentProcess(): AgentProcess | null {
  if (nearestAgentCache !== undefined) return nearestAgentCache;
  nearestAgentCache = null;
  if (process.platform === "win32") return null;
  let listed: Map<number, { ppid: number; comm: string }> | undefined;
  let pid: number | null = process.ppid;
  for (let hop = 0; hop < 20 && pid !== null && pid > 1; hop++) {
    let comm: string;
    let exe: string | undefined;
    let parent: number | null;
    try {
      comm = readFileSync(`/proc/${pid}/comm`, "utf8").trim();
      exe = readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0")[0] || undefined;
      parent = readPpid(pid);
    } catch {
      // No procfs (macOS, BSD): one `ps` for the whole chain.
      listed ??= listProcesses();
      const row = listed.get(pid);
      if (!row) break;
      comm = row.comm;
      parent = row.ppid;
    }
    const agent = agentProcessName(pid, comm, exe);
    if (agent) {
      nearestAgentCache = agent;
      break;
    }
    pid = parent;
  }
  return nearestAgentCache;
}

function listProcesses(): Map<number, { ppid: number; comm: string }> {
  const rows = new Map<number, { ppid: number; comm: string }>();
  const out = spawnSync("ps", ["-A", "-o", "pid=,ppid=,comm="], {
    encoding: "utf8",
    windowsHide: true,
    timeout: 2000,
  });
  for (const line of (out.stdout ?? "").split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+(.+?)\s*$/.exec(line);
    if (match) rows.set(Number(match[1]), { ppid: Number(match[2]), comm: match[3]! });
  }
  return rows;
}

/**
 * Is this process running in an OpenCode tool shell, and for which session?
 *
 * One OpenCode server hosts many sessions and keeps the environment it was
 * started with. Started from another agent's shell, every shell it opens still
 * carries that agent's session variables, so here only OpenCode's own variable
 * may name the session. `sessionId` is null when the shell is OpenCode's but
 * names no session (OpenCode before 2.3.2): callers must then report nobody,
 * not fall back to an inherited id.
 *
 * The reverse nesting looks the same in the environment: Codex started from an
 * OpenCode shell inherits OpenCode's variables. The process chain tells them
 * apart, since the nearest agent CLI owns the shell. When the chain shows no
 * agent, OpenCode's markers decide, unless the platform variable names another
 * adapter.
 *
 * Null outside an OpenCode shell, and whenever the caller set
 * `HARNERY_AGENT_COORD_SESSION_ID`, which stays the deliberate override.
 */
export function openCodeToolShell(): { sessionId: string | null } | null {
  if (process.env.HARNERY_AGENT_COORD_SESSION_ID?.trim()) return null;
  const sessionId = process.env.OPENCODE_SESSION_ID?.trim() || null;
  const platform = process.env.HARNERY_AGENT_COORD_PLATFORM?.trim();
  const marked = process.env.OPENCODE?.trim() === "1" || platform === "opencode";
  if (!sessionId && !marked) return null;
  const nearest = nearestAgentProcess();
  if (nearest) return nearest === "opencode" ? { sessionId } : null;
  return marked && (!platform || platform === "opencode") ? { sessionId } : null;
}

/**
 * First adapter/bridge-stamped session id from the environment, WITHOUT the
 * live-heartbeat validation resolveOwnerBySessionEnv applies. A fresh session
 * has no heartbeat until its first set-task, so heartbeat-validated resolution
 * returns null there by design; commands that REGISTER a session (set-task)
 * may use this id directly — it carries the same trust as an explicit
 * `--session-id` argument, because the adapter or connector stamped it.
 */
export function sessionIdentityFromEnv(): string | null {
  const first = sessionIdFromEnv();
  // A registration fallback must never turn an ended child's inherited
  // session id back into authority to change its parent's task or claims.
  const thread = process.env.CODEX_THREAD_ID?.trim();
  if (thread && first === process.env.CODEX_SESSION_ID?.trim() && first !== thread) {
    const root = monorepoRoot();
    if (root) return sessionIdsFromEnv(root)?.[0] ?? null;
  }
  return first;
}

// [] means no environment hint. null means a verified terminal child:
// do not try PID, singleton, or raw session-id fallback.
function sessionIdsFromEnv(root?: string): string[] | null {
  const openCode = openCodeToolShell();
  if (openCode) return openCode.sessionId ? [openCode.sessionId] : [];
  for (const key of SESSION_ID_ENV_VARS) {
    const v = process.env[key]?.trim();
    if (!v) continue;
    if (root && key === "CODEX_SESSION_ID") {
      const child = verifiedCodexChildThread(root, v);
      if (child) return child.terminal ? null : [child.thread];
    }
    if (key === "CURSOR_CONVERSATION_ID" && v.startsWith("bc-") && v.length > 3) {
      return [v.slice(3), v];
    }
    return [v];
  }
  return [];
}

// A native Codex child can inherit its parent's CODEX_SESSION_ID while the
// shell carries its own CODEX_THREAD_ID. Only disambiguate those two hints
// with evidence of the exact parent. A completed child still identifies
// whose session it inherited, but cannot authorize a new generation.
function verifiedCodexChildThread(
  root: string,
  session: string,
): { thread: string; terminal: boolean } | null {
  const thread = process.env.CODEX_THREAD_ID?.trim();
  if (!thread || thread === session || process.env.HARNERY_AGENT_COORD_BRIDGE?.trim()) return null;
  if (!adapterCandidatesFromEnv().includes("codex")) return null;
  const child = readHookProducerStateV3(root, "codex", thread);
  if (child && !child.started_event_id) return null;
  if (child && !child.terminal && !child.runtime_transcript_path) {
    // The first shell runs before the post-tool hook caches the rollout.
    // The parent already committed a delegation for this exact generation.
    // A restarted child with the same native ID must not inherit that link.
    const parent = readHookProducerStateV3(root, "codex", session);
    if (
      parent &&
      !parent.terminal &&
      parent.delegations.some(
        (link) => link.open_event_id && link.child_generation_id === child.generation_id,
      )
    ) {
      return { thread, terminal: false };
    }
  }
  // Epoch rotation archives an ended child's record and drops a running
  // child's cached rollout and delegation, so the proof may be in a closed epoch.
  const transcript =
    child?.runtime_transcript_path ?? readArchivedRuntimeTranscriptPathV3(root, "codex", thread);
  if (!transcript) return null;
  // A shell lookup must not scan the user's transcript directories.
  const parent = readNativeParentReference(
    { adapter: "codex", native_session_id: thread },
    { discoverTranscript: () => transcript },
  );
  return parent.state === "observed" && parent.parent_session_id === session
    ? // Without a live record no generation is open, whatever the archive says.
      { thread, terminal: child?.terminal ?? true }
    : null;
}

/** Read the first non-empty adapter session-id env var, or null. */
function sessionIdFromEnv(): string | null {
  return sessionIdsFromEnv()?.[0] ?? null;
}

/**
 * Should the adapter-exported session id be consulted before the ppid walk?
 *
 * Yes, whenever one is exported. The env var is the adapter stating its own
 * identity; the walk is a guess over a namespace the OS recycles. On a box with
 * `pid_max` of 99999 and ~100 pids allocated per second the whole pid space
 * turns over about every quarter hour, so a row written before that can name a
 * pid some unrelated process now holds. Pruning cannot save the walk here:
 * it removes rows whose pid is dead, and a recycled pid is alive. Letting a
 * guess outrank a statement of fact is what made `agents whoami` report another
 * agent's name and file list.
 *
 * This only reorders the two. Session-env resolution still requires a live
 * V3 producer carrying that session id, so when it does not match, the walk runs
 * exactly as before.
 */
function shouldPreferSessionEnv(): boolean {
  return sessionIdFromEnv() !== null;
}

/**
 * Resolve the owner by joining adapter session environment to the live V3
 * hook-producer state. A missing, terminal, or ambiguous generation fails
 * closed. The disposable cache is consulted only to recover the native
 * instance label bound to an already-authoritative canonical instance.
 *
 * Exported for unit testing with an injectable root.
 */
export function resolveOwnerBySessionEnv(root: string): string | null {
  return resolveOwnerBySessionEnvDetailed(root)?.owner ?? null;
}

/**
 * `resolveOwnerBySessionEnv` plus WHICH adapter's producer state the session id
 * joined. The caller uses the adapter to tell a same-adapter conflict (the env
 * var is stamped fresh per tool call and outranks a possibly-lagging pid-map
 * row) from a cross-adapter one (the var is inherited context from an outer
 * session and the verified row wins). An explicit null owner means the
 * adapter is known but the delegated generation has ended.
 */
export function resolveOwnerBySessionEnvDetailed(
  root: string,
): { owner: string | null; adapters: string[] } | null {
  const sessionIds = sessionIdsFromEnv(root);
  if (sessionIds === null) return { owner: null, adapters: ["codex"] };
  if (sessionIds.length === 0) return null;
  const adapters = adapterCandidatesFromEnv();
  const matches = new Map<string, Set<string>>();
  for (const sessionId of sessionIds) {
    for (const adapter of adapters) {
      const state = readHookProducerStateV3(root, adapter, sessionId);
      if (state && !state.terminal) {
        const owner = nativeOwnerForV3Instance(root, state.instance_id);
        const set = matches.get(owner) ?? new Set<string>();
        set.add(adapter);
        matches.set(owner, set);
      }
    }
  }
  if (matches.size !== 1) return null;
  const [owner, adapterSet] = [...matches.entries()][0]!;
  return { owner, adapters: [...adapterSet] };
}

/**
 * Return the native instance label of the sole live V3 generation in this
 * coord root, or null if there are zero or more than one.
 *
 * Exported for unit testing with an injectable root (the caller in
 * `resolveOwnerWithSource` passes `monorepoRoot()`).
 */
export function resolveSingleActiveOwner(root: string): string | null {
  const live = new Set(
    listHookProducerStateRecordsV3(root, { includeTerminal: false }).map(({ state }) =>
      nativeOwnerForV3Instance(root, state.instance_id),
    ),
  );
  return live.size === 1 ? [...live][0]! : null;
}

function adapterCandidatesFromEnv(): Array<
  "claude-code" | "codex" | "cursor" | "opencode" | "antigravity"
> {
  if (openCodeToolShell()) return ["opencode"];
  let value = process.env.HARNERY_AGENT_COORD_PLATFORM?.trim();
  // Another agent started from an OpenCode shell inherits this marker.
  if (value === "opencode" && !process.env.HARNERY_AGENT_COORD_SESSION_ID?.trim()) {
    const nearest = nearestAgentProcess();
    if (nearest && nearest !== "opencode") value = undefined;
  }
  if (
    value === "claude-code" ||
    value === "codex" ||
    value === "cursor" ||
    value === "opencode" ||
    value === "antigravity"
  ) {
    return [value];
  }
  return ["claude-code", "codex", "cursor", "opencode", "antigravity"];
}

function nativeOwnerForV3Instance(root: string, instanceId: string): string {
  const activeDir = resolve(root, ".harnery", "active");
  try {
    for (const file of readdirSync(activeDir)) {
      if (!file.endsWith(".json")) continue;
      const parsed = JSON.parse(readFileSync(resolve(activeDir, file), "utf8")) as Record<
        string,
        unknown
      >;
      if (
        parsed.schema_version === 2 &&
        parsed.v3_instance_id === instanceId &&
        typeof parsed.instance_id === "string"
      ) {
        return parsed.instance_id;
      }
    }
  } catch {
    // The producer state remains authoritative; fall through to the canonical label.
  }
  return instanceId.startsWith("inst_") ? instanceId.slice(5) : instanceId;
}

interface InlineKernel32 {
  ptr: (buffer: ArrayBufferView) => unknown;
  OpenProcess: (access: number, inherit: number, pid: number) => unknown;
  GetProcessTimes: (
    handle: unknown,
    creation: unknown,
    exit: unknown,
    kernel: unknown,
    user: unknown,
  ) => number;
  CreateToolhelp32Snapshot: (flags: number, pid: number) => unknown;
  Process32FirstW: (snapshot: unknown, entry: unknown) => number;
  Process32NextW: (snapshot: unknown, entry: unknown) => number;
  CloseHandle: (handle: unknown) => number;
}

let cachedInlineKernel32: InlineKernel32 | null | undefined;

function loadInlineKernel32(): InlineKernel32 | null {
  if (cachedInlineKernel32 !== undefined) return cachedInlineKernel32;
  if (process.platform !== "win32" || typeof (globalThis as { Bun?: unknown }).Bun !== "object") {
    cachedInlineKernel32 = null;
    return null;
  }
  try {
    const req = createRequire(import.meta.url);
    const modName = "bun:ffi";
    const ffi = req(modName) as {
      dlopen: (
        path: string,
        symbols: Record<string, { args: readonly unknown[]; returns: unknown }>,
      ) => { symbols: Record<string, (...args: unknown[]) => unknown> };
      FFIType: { u32: unknown; i32: unknown; ptr: unknown };
      ptr: (buffer: ArrayBufferView) => unknown;
    };
    const { FFIType } = ffi;
    const lib = ffi.dlopen("kernel32.dll", {
      OpenProcess: { args: [FFIType.u32, FFIType.i32, FFIType.u32], returns: FFIType.ptr },
      GetProcessTimes: {
        args: [FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr],
        returns: FFIType.i32,
      },
      CreateToolhelp32Snapshot: { args: [FFIType.u32, FFIType.u32], returns: FFIType.ptr },
      Process32FirstW: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
      Process32NextW: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
      CloseHandle: { args: [FFIType.ptr], returns: FFIType.i32 },
    });
    cachedInlineKernel32 = {
      ptr: ffi.ptr,
      OpenProcess: lib.symbols.OpenProcess as InlineKernel32["OpenProcess"],
      GetProcessTimes: lib.symbols.GetProcessTimes as InlineKernel32["GetProcessTimes"],
      CreateToolhelp32Snapshot: lib.symbols
        .CreateToolhelp32Snapshot as InlineKernel32["CreateToolhelp32Snapshot"],
      Process32FirstW: lib.symbols.Process32FirstW as InlineKernel32["Process32FirstW"],
      Process32NextW: lib.symbols.Process32NextW as InlineKernel32["Process32NextW"],
      CloseHandle: lib.symbols.CloseHandle as InlineKernel32["CloseHandle"],
    };
  } catch {
    cachedInlineKernel32 = null;
  }
  return cachedInlineKernel32;
}

function windowsStartTicksInProcess(
  pid: number,
): { available: true; ticks: string | null } | { available: false } {
  const k32 = loadInlineKernel32();
  if (!k32) return { available: false };
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 0xffff_ffff) {
    return { available: true, ticks: null };
  }
  const handle = k32.OpenProcess(0x1000, 0, pid);
  if (!handle) return { available: true, ticks: null };
  try {
    const times = new BigUint64Array(4);
    const ok = k32.GetProcessTimes(
      handle,
      k32.ptr(times.subarray(0, 1)),
      k32.ptr(times.subarray(1, 2)),
      k32.ptr(times.subarray(2, 3)),
      k32.ptr(times.subarray(3, 4)),
    );
    if (!ok || times[0] === 0n) return { available: true, ticks: null };
    return { available: true, ticks: String(times[0]! + 504_911_232_000_000_000n) };
  } catch {
    return { available: true, ticks: null };
  } finally {
    try {
      k32.CloseHandle(handle);
    } catch {
      /* best-effort handle cleanup */
    }
  }
}

function windowsParentPidInProcess(targetPid: number): number | null {
  if (targetPid === process.pid && Number.isFinite(process.ppid) && process.ppid > 0) {
    return process.ppid;
  }
  const k32 = loadInlineKernel32();
  if (!k32 || !Number.isSafeInteger(targetPid) || targetPid <= 0) return null;
  const snap = k32.CreateToolhelp32Snapshot(0x0000_0002, 0);
  if (!snap || Number(snap) === 0 || Number(snap) === -1) return null;
  try {
    const is64 = process.arch === "x64" || process.arch === "arm64";
    const structSize = is64 ? 568 : 556;
    const ppidOffset = is64 ? 32 : 24;
    const buf = new Uint8Array(structSize);
    const view = new DataView(buf.buffer);
    view.setUint32(0, structSize, true);
    const bufPtr = k32.ptr(buf);
    let ok = k32.Process32FirstW(snap, bufPtr);
    while (ok) {
      if (view.getUint32(8, true) === targetPid) {
        const ppid = view.getUint32(ppidOffset, true);
        return ppid > 0 ? ppid : null;
      }
      ok = k32.Process32NextW(snap, bufPtr);
    }
  } finally {
    try {
      k32.CloseHandle(snap);
    } catch {
      /* best-effort handle cleanup */
    }
  }
  return null;
}

function readPpid(pid: number): number | null {
  if (pid === process.pid && Number.isFinite(process.ppid) && process.ppid > 0) {
    return process.ppid;
  }
  if (process.platform === "win32") {
    return windowsParentPidInProcess(pid);
  }
  // Linux/WSL fast path: /proc/<pid>/status carries `PPid:`.
  try {
    const status = readFileSync(`/proc/${pid}/status`, "utf8");
    const m = status.match(/^PPid:\s+(\d+)/m);
    if (m) {
      const parsed = Number.parseInt(m[1]!, 10);
      if (Number.isFinite(parsed) && parsed > 0) return parsed;
    }
  } catch {
    // no /proc (macOS/BSD) — fall through to ps
  }
  // Portable fallback: `ps -o ppid= -p <pid>` works on macOS/BSD/Linux.
  try {
    const out = spawnSync("ps", ["-o", "ppid=", "-p", String(pid)], {
      encoding: "utf8",
      windowsHide: true,
    });
    if (out.status === 0) {
      const parsed = Number.parseInt(out.stdout.trim(), 10);
      if (Number.isFinite(parsed) && parsed > 0) return parsed;
    }
  } catch {
    // ps unavailable — give up
  }
  return null;
}
