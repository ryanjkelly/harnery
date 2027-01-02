/**
 * Tell one run of a process id from the next. A queue ticket or a job record
 * keeps a pid for hours, and the operating system hands dead pids out again:
 * within minutes on a busy Linux machine, and almost at once on Windows. A
 * recorded start time settles whether the live process is still the one that
 * wrote the record.
 *
 * Tokens are opaque and only compared for equality. macOS and the BSDs record
 * the plain `ps` date, which every Harnery that shares a queue directory on
 * such a machine writes the same way. Node on Windows has no cheap reader, so
 * nothing is recorded there and callers fall back to the pid check alone.
 *
 * Toolkit tier: this module must not import src/core (layering check).
 */

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { windowsProcessStartTicks } from "./windows-process.ts";

/** Reads a process start token; null when it cannot be read. */
export type StartTokenReader = (pid: number) => string | null;

let cachedBootId: string | undefined;

function bootId(): string {
  if (cachedBootId === undefined) {
    try {
      cachedBootId = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim().slice(0, 8);
    } catch {
      cachedBootId = "";
    }
  }
  return cachedBootId;
}

/** Fields after the executable name, which may itself hold spaces and parens. */
function procStatFields(pid: number): string[] | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    return stat.slice(stat.lastIndexOf(") ") + 2).split(" ");
  } catch {
    return null;
  }
}

const procfsReader: StartTokenReader = (pid) => {
  const ticks = procStatFields(pid)?.[19];
  return ticks && /^\d+$/.test(ticks) ? `l${bootId()}.${ticks}` : null;
};

/**
 * `ps -o lstart=` with the timezone and locale pinned, so every reader renders
 * the same instant the same way.
 */
const psReader: StartTokenReader = (pid) => {
  try {
    const out = spawnSync("ps", ["-o", "lstart=", "-p", String(pid)], {
      encoding: "utf8",
      timeout: 2_000,
      windowsHide: true,
      env: { ...process.env, TZ: "UTC", LC_ALL: "C" },
    });
    const value = out.status === 0 ? out.stdout.split("\n")[0]?.trim().replace(/\s+/g, " ") : "";
    return value ? value : null;
  } catch {
    return null;
  }
};

const windowsReader: StartTokenReader = (pid) => {
  const result = windowsProcessStartTicks(pid);
  return result.available && result.ticks ? `w${result.ticks}` : null;
};

/** The reader for a platform. One machine always uses the same one. */
export function startTokenReader(
  platform: NodeJS.Platform = process.platform,
  hasProcfs: boolean = existsSync("/proc/self/stat"),
): StartTokenReader {
  if (platform === "win32") return windowsReader;
  return hasProcfs ? procfsReader : psReader;
}

const defaultReader = startTokenReader();

export function startToken(pid: number): string | undefined {
  return defaultReader(pid) ?? undefined;
}

/** Confirmed pairs, so a waiter that polls does not spawn `ps` every time. */
const confirmed = new Map<string, number>();
const CONFIRM_TTL_MS = 30_000;

/**
 * Whether the live process on `pid` is the run that recorded `start`.
 * `unknown` covers a missing record and an unreadable process, and is never
 * proof either way.
 */
export function processRun(
  pid: number,
  start: string | undefined,
  read: StartTokenReader = defaultReader,
  now: number = Date.now(),
): "same" | "different" | "unknown" {
  if (!start) return "unknown";
  const key = `${pid}:${start}`;
  const at = confirmed.get(key);
  if (at !== undefined && now >= at && now - at < CONFIRM_TTL_MS) return "same";
  const current = read(pid);
  if (current === null) return "unknown";
  if (current !== start) {
    confirmed.delete(key);
    return "different";
  }
  if (confirmed.size > 1_000) confirmed.clear();
  confirmed.set(key, now);
  return "same";
}

/**
 * Proof, read at this moment, that `pid` is still the run that recorded
 * `start`. Anything short of proof is false. Use it right before a signal.
 */
export function provenSameRun(pid: number, start: string | undefined): boolean {
  return start !== undefined && defaultReader(pid) === start && !processDefunct(pid);
}

/**
 * A process that has exited but was never collected by its parent. Signal 0
 * still finds it, so a pid check alone would call it running. Linux only.
 */
export function processDefunct(pid: number): boolean {
  if (process.platform !== "linux") return false;
  const state = procStatFields(pid)?.[0];
  return state === "Z" || state === "X";
}
