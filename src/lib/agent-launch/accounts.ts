/**
 * Account selection as a launch option. ADR 0284, Decision 6.
 *
 * An account (the directory its sign-in lives in) becomes the environment a
 * child CLI starts with:
 *
 * - Claude Code: `CLAUDE_CONFIG_DIR=<home>`.
 * - Codex: `CODEX_HOME=<home>`.
 * - Cursor and OpenCode: nothing; one account per machine.
 * - Antigravity: `agy` has no locator variable, so the child gets a private
 *   temporary `HOME` holding a copy of that account's sign-in token. The copy
 *   lives under `$XDG_RUNTIME_DIR/harnery-agy` (a per-user tmpfs) when that is
 *   writable, else `<tmpdir>/harnery-agy-<uid>`, in a `0700` folder; the token
 *   is written `0600` in one exclusive step; `cleanup()` removes it after the
 *   run, and copies a crashed run left behind are swept at the next launch.
 *
 * Checked live on 2026-12-05 with `agy` 1.5.25: `agy` refreshes the access
 * token inside the copy and leaves the refresh token unchanged, so the
 * original sign-in keeps working after the copy is deleted. The original
 * store is only ever read.
 *
 * A swapped `HOME` also hides the user's git, ssh and package-manager
 * configuration, so the Antigravity copy is offered only to read-only launches
 * without a shell. Toolkit tier: `node:*` only, never the coordination core.
 */

import { randomUUID } from "node:crypto";
import {
  accessSync,
  chmodSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createPrivateWindowsPath, createPrivateWindowsTree } from "../windows-private-file.ts";
import type { AgentCli } from "./types.ts";

type EnvSource = Readonly<Record<string, string | undefined>>;

/** Copies older than this are swept at the next Antigravity launch. */
export const STALE_AGENT_HOME_MS = 6 * 60 * 60 * 1000;

const TOKEN_FILE = "antigravity-oauth-token";

export interface AccountLaunchOptions {
  /** The launch is read-only. Antigravity requires `true`. */
  readOnly?: boolean;
  /** The launch may run shell commands. Antigravity requires this to be unset or `false`. */
  shell?: boolean;
  /** Where `XDG_RUNTIME_DIR` is read from. Defaults to `process.env`. */
  env?: EnvSource;
  /** Age past which leftover copies are swept. Defaults to six hours. */
  maxAgeMs?: number;
}

export interface AccountLaunch {
  /** Variables to merge into the child's environment (`BuildAgentEnvOptions.account`). */
  env: Record<string, string>;
  /** Remove anything the launch created. Safe to call more than once. */
  cleanup(): void;
}

/** The folder that holds every temporary Antigravity home for this user. */
export function agentHomeBase(env: EnvSource = process.env): string {
  const runtime = env.XDG_RUNTIME_DIR;
  if (runtime) {
    try {
      if (statSync(runtime).isDirectory()) {
        accessSync(runtime, constants.W_OK);
        return join(runtime, "harnery-agy");
      }
    } catch {
      // missing or not writable: fall back to the temporary folder
    }
  }
  return join(tmpdir(), `harnery-agy-${process.getuid?.() ?? "user"}`);
}

/** Create the base folder `0700`, refusing one that is a symlink or someone else's. */
function ensureBase(base: string): void {
  if (process.platform === "win32") {
    createPrivateWindowsPath(base);
    return;
  }
  mkdirSync(base, { recursive: true, mode: 0o700 });
  const st = lstatSync(base);
  const uid = process.getuid?.();
  if (st.isSymbolicLink() || !st.isDirectory() || (uid !== undefined && st.uid !== uid)) {
    throw new Error(
      `refusing temporary agent home folder ${base}: not a directory owned by this user`,
    );
  }
  chmodSync(base, 0o700);
}

/**
 * Copy a sign-in token in one exclusive write, readable only by the user.
 * Throws when `dst` already exists, so a copy is never written over another file.
 */
export function copySignInToken(src: string, dst: string): void {
  const bytes = readFileSync(src);
  if (process.platform === "win32") {
    createPrivateWindowsPath(dst, bytes);
    return;
  }
  writeFileSync(dst, bytes, { mode: 0o600, flag: "wx" });
}

/** The account's token: a T3 Code profile (`<home>/antigravity-acp`) or a standalone `agy` home. */
function antigravityTokenSource(home: string): string {
  const candidates = [
    join(home, "antigravity-acp", TOKEN_FILE),
    join(home, ".gemini", "antigravity-cli", TOKEN_FILE),
  ];
  const found = candidates.find((p) => existsSync(p));
  if (!found) throw new Error(`no Antigravity sign-in under ${home}`);
  return found;
}

function newestMtimeMs(dir: string): number {
  let newest = 0;
  for (const p of [dir, join(dir, ".gemini", "antigravity-cli", TOKEN_FILE)]) {
    try {
      newest = Math.max(newest, lstatSync(p).mtimeMs);
    } catch {
      // absent
    }
  }
  return newest;
}

/**
 * Remove temporary Antigravity homes older than `maxAgeMs` (by the newer of
 * the folder's and its token's modification times). Best effort; returns the
 * folders removed.
 */
export function sweepStaleAgentHomes(
  opts: { maxAgeMs?: number; now?: number; env?: EnvSource } = {},
): string[] {
  const base = agentHomeBase(opts.env);
  const cutoff = (opts.now ?? Date.now()) - (opts.maxAgeMs ?? STALE_AGENT_HOME_MS);
  const removed: string[] = [];
  let names: string[];
  try {
    names = readdirSync(base);
  } catch {
    return removed;
  }
  for (const name of names) {
    const dir = join(base, name);
    const mtime = newestMtimeMs(dir);
    if (!mtime || mtime >= cutoff) continue;
    try {
      rmSync(dir, { recursive: true, force: true });
      removed.push(dir);
    } catch {
      // another launch may be removing it
    }
  }
  return removed;
}

/** Turn an account into the environment a child CLI starts with. */
export function accountLaunchEnv(
  tool: AgentCli,
  account: { home: string },
  opts: AccountLaunchOptions = {},
): AccountLaunch {
  const noop = () => {};
  if (tool === "claude-code") return { env: { CLAUDE_CONFIG_DIR: account.home }, cleanup: noop };
  if (tool === "codex") return { env: { CODEX_HOME: account.home }, cleanup: noop };
  if (tool !== "antigravity") return { env: {}, cleanup: noop };

  if (opts.readOnly !== true || opts.shell === true) {
    throw new Error(
      "an Antigravity account other than the default needs a read-only launch without a shell " +
        "(its temporary HOME hides git, ssh and package-manager configuration)",
    );
  }
  const src = antigravityTokenSource(account.home);
  const base = agentHomeBase(opts.env);
  ensureBase(base);
  sweepStaleAgentHomes({ maxAgeMs: opts.maxAgeMs, env: opts.env });
  const folders = [".gemini", "antigravity-cli"];
  const home =
    process.platform === "win32"
      ? join(base, `run-${randomUUID()}`)
      : mkdtempSync(join(base, "run-"));
  // Arm cleanup only after exclusive creation. A collision must never adopt another run.
  if (process.platform === "win32") createPrivateWindowsTree(home, folders);
  const remove = () => {
    try {
      rmSync(home, { recursive: true, force: true });
    } catch {
      // best effort; the next launch sweeps it
    }
  };
  try {
    const dst = join(home, ...folders, TOKEN_FILE);
    if (process.platform !== "win32") mkdirSync(dirname(dst), { recursive: true, mode: 0o700 });
    copySignInToken(src, dst);
  } catch (err) {
    remove();
    throw err;
  }
  // On a Mac agy keeps its sign-in in the Keychain, which macOS looks for under
  // HOME. Without this, every run opens a "Keychain Not Found" window and waits.
  return { env: { HOME: home, AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "true" }, cleanup: remove };
}
