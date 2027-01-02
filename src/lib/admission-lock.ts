/**
 * The short lock around taking a slot. Looking whether a slot is free and
 * taking it must be one step, or two jobs that looked at the same moment both
 * start. It is held for milliseconds, and a process that dies with it blocks
 * nobody.
 *
 * Breaking a dead owner's lock by deleting a file is itself a race: the file
 * can already be the next owner's. So nothing is deleted to take the lock.
 * Each turn is a new file with the next number, created only if it does not
 * exist yet. The highest number is the current turn. It is over once the file
 * has a `.free` twin or its owner is gone.
 *
 *   <dir>/00000041.free   ended
 *   <dir>/00000042        the current owner: { pid, start, at }
 *
 * Toolkit tier: this module must not import src/core (layering check).
 */

import { randomUUID } from "node:crypto";
import {
  linkSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { processMayBeAlive } from "./process-alive.ts";
import { processDefunct, processRun, startToken } from "./process-identity.ts";
import { removeTempFile } from "./replace-file.ts";

/** Ended turns kept, so a number is not reused while a slow peer still has it in mind. */
const KEEP_TURNS = 16;
/** An owner whose start time cannot be checked, or a file without an owner, blocks no longer than this. */
const UNVERIFIED_MS = 60_000;
const RELEASE_RETRY_MS = 250;

interface Turns {
  /** The highest number seen; 0 before the first turn. */
  last: number;
  free: boolean;
}

const fileName = (turn: number): string => String(turn).padStart(8, "0");

function readTurns(dir: string): Turns {
  let last = 0;
  const free = new Set<number>();
  for (const name of readdirSync(dir)) {
    const [, digits, ended] = /^(\d{8,})(\.free)?$/.exec(name) ?? [];
    if (!digits) continue;
    const turn = Number(digits);
    last = Math.max(last, turn);
    if (ended) free.add(turn);
  }
  return { last, free: last === 0 || free.has(last) };
}

function ownerGone(path: string): boolean {
  let owner: { pid?: unknown; start?: unknown; at?: unknown } | undefined;
  try {
    owner = JSON.parse(readFileSync(path, "utf8")) as typeof owner;
  } catch {
    // Ended meanwhile, or never finished where hard links are missing.
  }
  let age = Date.now() - (typeof owner?.at === "number" ? owner.at : Number.NaN);
  if (!(age >= 0)) {
    // No time in it, or one that is still to come: the file has its own.
    try {
      age = Date.now() - statSync(path).mtimeMs;
    } catch {
      return false;
    }
  }
  if (typeof owner?.pid !== "number") return age > UNVERIFIED_MS;
  if (!processMayBeAlive(owner.pid) || processDefunct(owner.pid)) return true;
  const run = processRun(owner.pid, typeof owner.start === "string" ? owner.start : undefined);
  return run === "different" || (run === "unknown" && age > UNVERIFIED_MS);
}

/** Create `path` with its content in one step; false when it already exists. */
function createWhole(path: string, body: string): boolean {
  const temp = `${path}.${randomUUID().slice(0, 8)}.tmp`;
  try {
    writeFileSync(temp, body);
    linkSync(temp, path);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EEXIST") return false;
    if (code !== "EPERM" && code !== "ENOTSUP" && code !== "EOPNOTSUPP" && code !== "ENOSYS") {
      throw error;
    }
  } finally {
    removeTempFile(temp);
  }
  // A file system without hard links: the name alone still decides who wins.
  try {
    writeFileSync(path, body, { flag: "wx" });
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw error;
  }
}

/** End a turn. Windows can refuse for a moment while a peer reads the file. */
function endTurn(dir: string, turn: number): void {
  try {
    renameSync(join(dir, fileName(turn)), join(dir, `${fileName(turn)}.free`));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    // Waiting here would only delay the caller. Should this process end first,
    // its turn ends with it.
    setTimeout(() => endTurn(dir, turn), RELEASE_RETRY_MS).unref();
  }
}

/** Take the lock if nobody has it. Returns what gives it back, or undefined. Tests inject `look`. */
export function tryAdmissionLock(dir: string, look = readTurns): (() => void) | undefined {
  mkdirSync(dir, { recursive: true });
  const before = look(dir);
  if (!before.free && !ownerGone(join(dir, fileName(before.last)))) return undefined;
  const mine = before.last + 1;
  const start = startToken(process.pid);
  const body = JSON.stringify({ pid: process.pid, ...(start ? { start } : {}), at: Date.now() });
  if (!createWhole(join(dir, fileName(mine)), body)) return undefined;
  // The number can be an old one, when this process was paused since it looked.
  let after: Turns;
  try {
    after = look(dir);
  } catch (error) {
    // Nobody will hear of this turn, so nobody else would end it.
    endTurn(dir, mine);
    throw error;
  }
  if (after.last !== mine || after.free) {
    removeTempFile(join(dir, fileName(mine)));
    return undefined;
  }
  return () => {
    endTurn(dir, mine);
    try {
      for (const name of readdirSync(dir)) {
        if (Number.parseInt(name, 10) <= mine - KEEP_TURNS) unlinkSync(join(dir, name));
      }
    } catch {
      // the next turn cleans up
    }
  };
}
