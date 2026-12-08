/**
 * Start npm-installed CLIs on Windows without a shell.
 *
 * npm installs `codex`, `cursor-agent`, `bun` and often `claude` on Windows as
 * `.cmd` launchers (cmd-shim). Node and Bun refuse to spawn a `.cmd` or `.bat`
 * file without a shell (EINVAL since the 2024 batch-file argument fix), and
 * running one through `cmd.exe` would expose prompt text to cmd's quoting
 * rules. An npm launcher either runs a native `.exe`/`.com` binary directly
 * (`"%dp0%\<binary>.exe" %*`) or runs an interpreter (`%_prog%`, typically
 * Node) on a script beside it (`"%_prog%" "%dp0%\<script>" %*`). This module
 * reads that target from the launcher and runs it directly. A launcher in
 * another format is reported as unlaunchable instead of failing with a bare
 * EINVAL.
 *
 * Off Windows, and for `.exe`/`.com` targets, the command is returned unchanged.
 */

import { existsSync, readFileSync, statSync } from "node:fs";
import { delimiter, dirname, extname, isAbsolute, join, resolve } from "node:path";

/** The script an npm cmd-shim runs: `"%_prog%"  "%dp0%\<relative script>" %*`. */
const NPM_SHIM_SCRIPT = /"%_prog%"\s+"%dp0%\\([^"\r\n]+)"\s+%\*/i;
/** The interpreter named in cmd-shim's ELSE branch: `SET "_prog=node"`. */
const NPM_SHIM_PROG = /SET\s+"_prog=([^"\r\n%]+)"/i;
/** The native binary an npm cmd-shim runs directly: `"%dp0%\<relative>.exe"   %*`. */
const NPM_SHIM_NATIVE = /^\s*"%dp0%\\([^"\r\n]+)"\s+%\*\s*$/im;

const MAX_SHIM_DEPTH = 3;

export type WindowsLaunch = { file: string; args: string[] } | { error: string };

export type NpmShimTarget =
  | { kind: "native"; file: string }
  | { kind: "script"; prog: string; script: string };

export function windowsLaunch(
  file: string,
  args: string[],
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): WindowsLaunch {
  return resolveWindowsLaunch(file, args, env, platform, 0);
}

function resolveWindowsLaunch(
  file: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  depth: number,
): WindowsLaunch {
  if (platform !== "win32") return { file, args };
  const extension = extname(file).toLowerCase();
  if (isNativeExecutable(extension)) return { file, args };
  const target = isBatch(extension) ? file : findOnPath(file, env);
  // Not found, or a native executable: spawn as before (a missing binary still
  // reports ENOENT to the caller).
  if (!target || !isBatch(extname(target).toLowerCase())) return { file, args };
  if (depth >= MAX_SHIM_DEPTH) {
    return {
      error: `${target} is a batch launcher that cannot be started without a shell; install a native executable or put its script's runtime on PATH`,
    };
  }
  const shim = npmShimTarget(target);
  if (!shim) {
    return {
      error: `${target} is a batch launcher that cannot be started without a shell; install a native executable or put its script's runtime on PATH`,
    };
  }
  if (shim.kind === "native") {
    return { file: shim.file, args };
  }
  const scriptArgs = [shim.script, ...args];
  if (!/[\\/]/.test(shim.prog)) {
    const exeName = isNativeExecutable(extname(shim.prog).toLowerCase())
      ? shim.prog
      : `${shim.prog}.exe`;
    const bundled = join(dirname(target), exeName);
    if (isFile(bundled)) return { file: bundled, args: scriptArgs };
  }
  const resolvedProg = findOnPath(shim.prog, env);
  if (resolvedProg) {
    if (isBatch(extname(resolvedProg).toLowerCase())) {
      return resolveWindowsLaunch(resolvedProg, scriptArgs, env, platform, depth + 1);
    }
    return { file: resolvedProg, args: scriptArgs };
  }
  if (shim.prog.toLowerCase() === "node") {
    return { file: process.execPath, args: scriptArgs };
  }
  return { file: shim.prog, args: scriptArgs };
}

/** The native binary or interpreted script an npm cmd-shim runs, or null for any other launcher. */
export function npmShimTarget(launcher: string): NpmShimTarget | null {
  let text: string;
  try {
    text = readFileSync(launcher, "utf8");
  } catch {
    return null;
  }
  const scriptMatch = NPM_SHIM_SCRIPT.exec(text);
  if (scriptMatch?.[1]) {
    const script = resolve(dirname(launcher), scriptMatch[1]);
    if (!isNativeExecutable(extname(script).toLowerCase()) && isFile(script)) {
      const prog = NPM_SHIM_PROG.exec(text)?.[1]?.trim() || "node";
      return { kind: "script", prog, script };
    }
    return null;
  }
  const nativeMatch = NPM_SHIM_NATIVE.exec(text);
  if (nativeMatch?.[1]) {
    const exe = resolve(dirname(launcher), nativeMatch[1]);
    if (isNativeExecutable(extname(exe).toLowerCase()) && isFile(exe)) {
      return { kind: "native", file: exe };
    }
  }
  return null;
}

/** The absolute script path an npm cmd-shim runs, or null for any other launcher. */
export function npmShimScript(launcher: string): string | null {
  const target = npmShimTarget(launcher);
  return target?.kind === "script" ? target.script : null;
}

function isNativeExecutable(extension: string): boolean {
  return extension === ".exe" || extension === ".com";
}

function isBatch(extension: string): boolean {
  return extension === ".cmd" || extension === ".bat";
}

/** Lookups keyed by PATH, PATHEXT and name: hooks run git many times per turn. */
const lookups = new Map<string, string | undefined>();

function findOnPath(name: string, env: NodeJS.ProcessEnv): string | undefined {
  if (isAbsolute(name) || /[\\/]/.test(name)) return undefined;
  const path = env.PATH ?? env.Path ?? "";
  const pathext = env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD";
  const key = `${path}\0${pathext}\0${name}`;
  if (lookups.has(key)) return lookups.get(key);
  let found: string | undefined;
  search: for (const dir of path.split(delimiter).filter(Boolean)) {
    for (const extension of pathext.split(";").filter(Boolean)) {
      const candidate = join(dir, name + extension.toLowerCase());
      if (isFile(candidate)) {
        found = candidate;
        break search;
      }
    }
  }
  // Remember hits only, so a CLI installed while a long process runs is found.
  if (found) lookups.set(key, found);
  return found;
}

function isFile(path: string): boolean {
  try {
    return existsSync(path) && statSync(path).isFile();
  } catch {
    return false;
  }
}
