import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { stateDirMode, stateFileMode, stateModeTooOpen } from "../storage/modes.ts";

const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const directory = (root: string) => join(root, ".harnery", "private", "codec-captions");

/** Whether this checkout publishes a wall. Only decides if agents are asked for
 * a caption; the publisher validates the file itself before sending. */
export function broadcastConfigured(root: string): boolean {
  return existsSync(join(root, ".harnery", "private", "codec-broadcast.json"));
}

/** What to tell an agent whose current task reaches the wall without words. */
export function missingBroadcastTitleNote(
  root: string,
  id: string,
  task: string | undefined,
  bin: string,
): string | undefined {
  if (!task || !broadcastConfigured(root) || readBroadcastTitle(root, id, task)) return;
  return (
    "People watching the live wall cannot tell what you are doing: this task has no caption. " +
    `Run \`${bin} agents set-task "<same task>" --broadcast-title "<what you are doing, in plain words>"\`. ` +
    "The whole audience can read it, so leave out private details; for private work use a general caption. " +
    "It stays until the task text changes."
  );
}

export function validBroadcastTitle(title: unknown): title is string {
  return (
    typeof title === "string" &&
    title.trim().length > 0 &&
    /^[^\p{C}\p{Zl}\p{Zp}]{1,96}$/u.test(title)
  );
}

// Bind to one session and assignment. A private task can invalidate a caption
// without ever becoming a caption itself.
export function writeBroadcastTitle(
  root: string,
  id: string,
  task: string | undefined,
  title: string,
): void {
  const dir = directory(root);
  const path = join(dir, hash(id) + ".json");
  if (!task || !title) {
    try {
      unlinkSync(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    return;
  }
  if (!validBroadcastTitle(title)) throw new Error("Invalid broadcast title");
  mkdirSync(dir, { recursive: true, mode: stateDirMode() });
  const tmp = join(dir, randomUUID());
  writeFileSync(tmp, JSON.stringify({ taskHash: hash(task), title }), {
    mode: stateFileMode(),
    flag: "wx",
  });
  renameSync(tmp, path);
}

export function readBroadcastTitle(
  root: string,
  id: string,
  task: string | undefined,
): string | undefined {
  if (!task) return;
  try {
    const path = join(directory(root), hash(id) + ".json");
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.size > 1024 || stateModeTooOpen(stat.mode)) return;
    const value = JSON.parse(readFileSync(path, "utf8"));
    if (value.taskHash === hash(task) && validBroadcastTitle(value.title)) return value.title;
  } catch {
    // No explicit caption for this assignment.
  }
  return;
}
