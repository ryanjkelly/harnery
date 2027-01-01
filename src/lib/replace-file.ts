/**
 * Rename a finished temp file over its destination.
 *
 * Windows refuses to replace a file another process has open and fails with
 * EPERM, EACCES or EBUSY. Readers and scanners close it within milliseconds,
 * so the rename is retried there for a short time. Other platforms allow the
 * replacement, so any error is thrown at once.
 *
 * Dependency-free on purpose: toolkit and coordination code both use it.
 */
import { renameSync, rmSync } from "node:fs";

const REPLACE_WAIT_MS = 2_000;
const REPLACE_POLL_MS = 5;

/** The calls and platform a replacement uses. Tests substitute them to
 * exercise the Windows branch on any host without waiting. */
export interface ReplaceFileSeam {
  rename: (from: string, to: string) => void;
  platform: NodeJS.Platform;
  now: () => number;
  sleep: (ms: number) => void;
}

const realReplaceFileSeam: ReplaceFileSeam = {
  rename: renameSync,
  platform: process.platform,
  now: Date.now,
  sleep: (ms) => {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  },
};

function isTransientReplaceError(error: unknown, platform: NodeJS.Platform): boolean {
  if (platform !== "win32") return false;
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === "EPERM" || code === "EACCES" || code === "EBUSY";
}

/** Remove a temp file left by a failed write. Never throws: a failed cleanup
 * must not hide the error that made it necessary. */
export function removeTempFile(temp: string): void {
  try {
    rmSync(temp, { force: true });
  } catch {
    // The caller is already reporting the error that matters.
  }
}

/** `removeTempFile` for a staging directory. */
export function removeTempDir(temp: string): void {
  try {
    rmSync(temp, { recursive: true, force: true });
  } catch {
    // The caller is already reporting the error that matters.
  }
}

/** Run a save that can succeed with `temp` still on disk, then remove it. A
 * failed save keeps its own error. After a successful one a failed removal is
 * thrown, because nothing else would report the leftover copy. */
export function withTempFile<T>(temp: string, save: () => T): T {
  return withTemp(temp, save, false);
}

/** `withTempFile` for a staging directory. */
export function withTempDir<T>(temp: string, save: () => T): T {
  return withTemp(temp, save, true);
}

function withTemp<T>(temp: string, save: () => T, recursive: boolean): T {
  let result: T;
  try {
    result = save();
  } catch (error) {
    if (recursive) removeTempDir(temp);
    else removeTempFile(temp);
    throw error;
  }
  rmSync(temp, { recursive, force: true });
  return result;
}

/** Move `temp` over `path`. When that fails for good, `temp` is removed and
 * the rename error is thrown. */
export function replaceFile(
  temp: string,
  path: string,
  seam: ReplaceFileSeam = realReplaceFileSeam,
): void {
  const deadline = seam.now() + REPLACE_WAIT_MS;
  for (;;) {
    try {
      seam.rename(temp, path);
      return;
    } catch (error) {
      if (isTransientReplaceError(error, seam.platform) && seam.now() < deadline) {
        seam.sleep(REPLACE_POLL_MS);
        continue;
      }
      removeTempFile(temp);
      throw error;
    }
  }
}
