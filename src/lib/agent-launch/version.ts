/**
 * CLI version facts: read a version out of a `--version` line, compare it with
 * a profile's `minimumVersion`, and probe an installed binary once per process.
 */

import { statSync } from "node:fs";
import { whichBin } from "../which.ts";
import { runAgent } from "./run.ts";
import type { CliFacts } from "./types.ts";

export interface CliVersion {
  major: number;
  minor: number;
  patch: number;
  prerelease: boolean;
}

/** The first `x.y.z` in a version line (`opencode v2.3.2`), or null. */
export function parseCliVersion(text: string | null | undefined): CliVersion | null {
  const match = /(?:^|[^\d.])(\d+)\.(\d+)\.(\d+)(-[0-9A-Za-z])?/.exec(text ?? "");
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] !== undefined,
  };
}

/**
 * Where a version line stands against a CLI's minimum. `unknown` when the line
 * has no version or the CLI declares no minimum: callers must not read it as
 * either answer. A prerelease of the minimum itself is below it.
 */
export function checkMinimumVersion(
  facts: Pick<CliFacts, "minimumVersion">,
  versionLine: string | null | undefined,
): "ok" | "below" | "unknown" {
  const minimum = parseCliVersion(facts.minimumVersion);
  const actual = parseCliVersion(versionLine);
  if (!minimum || !actual) return "unknown";
  for (const part of ["major", "minor", "patch"] as const) {
    if (actual[part] !== minimum[part]) return actual[part] > minimum[part] ? "ok" : "below";
  }
  return actual.prerelease && !minimum.prerelease ? "below" : "ok";
}

const PROBE_TIMEOUT_MS = 10_000;
const probes = new Map<string, Promise<string | null>>();

/**
 * The first line of `<binary> --version`, or null when it cannot be read. An
 * answer is kept for the life of the process, keyed to the executable's path,
 * size and modification time, so a fan-out asks once. One below
 * `minimumVersion` is shared only while the probe runs: a shim, or a release
 * binary with a fixed timestamp, can look the same after an upgrade.
 */
export function probeCliVersion(
  binary: string,
  opts: { cwd: string; env: Record<string, string>; timeoutMs?: number; minimumVersion?: string },
): Promise<string | null> {
  const path = whichBin(binary);
  if (!path) return Promise.resolve(null);
  let key = path;
  try {
    const stat = statSync(path);
    key = `${path}\0${stat.size}\0${stat.mtimeMs}`;
  } catch {
    return Promise.resolve(null);
  }
  const known = probes.get(key);
  if (known) return known;
  const probe = runAgent([path, "--version"], {
    cwd: opts.cwd,
    env: opts.env,
    timeoutMs: Math.min(opts.timeoutMs ?? PROBE_TIMEOUT_MS, PROBE_TIMEOUT_MS),
    graceMs: 500,
  }).then((raw) => {
    const line =
      raw.exitCode === 0 ? (raw.stdout.trim() || raw.stderr.trim()).split("\n")[0]?.trim() : "";
    if (!line || checkMinimumVersion(opts, line) === "below") probes.delete(key);
    return line || null;
  });
  probes.set(key, probe);
  return probe;
}
