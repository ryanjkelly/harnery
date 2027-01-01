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
export const broadcastTitleDirectory = (root: string) =>
  join(root, ".harnery", "private", "codec-captions");

/** Whether this checkout publishes a wall. Only decides if agents are asked for
 * a caption; the publisher validates the file itself before sending. */
export function broadcastConfigured(root: string): boolean {
  return existsSync(join(root, ".harnery", "private", "codec-broadcast.json"));
}

/** What to tell an agent whose card has no caption, or whose caption was
 * written for the task it just replaced. */
export function broadcastTitleNote(
  root: string,
  id: string,
  task: string | undefined,
  bin: string,
  taskChanged: boolean,
): string | undefined {
  if (!task || !broadcastConfigured(root)) return;
  const caption = readBroadcastTitle(root, id, task);
  const how =
    `Run \`${bin} agents set-task "<same task>" --broadcast-title "<what you are doing, in plain words>"\`. ` +
    "The whole audience can read it, so leave out private details; for private work use a general caption.";
  if (!caption)
    return `People watching the live wall cannot tell what you are doing: you have no caption. ${how} It stays until you replace it.`;
  if (caption.earlier && taskChanged)
    return `The live wall still shows the caption from your previous task: "${caption.title}". If it no longer fits, replace it. ${how}`;
  return;
}

export function validBroadcastTitle(title: unknown): title is string {
  return (
    typeof title === "string" &&
    title.trim().length > 0 &&
    /^[^\p{C}\p{Zl}\p{Zp}]{1,96}$/u.test(title)
  );
}

// One caption per session, kept until the agent replaces it or clears its task.
// The task hash only says whether the caption was written for the current task;
// private task text never becomes a caption itself.
export function writeBroadcastTitle(
  root: string,
  id: string,
  task: string | undefined,
  title: string,
): void {
  const dir = broadcastTitleDirectory(root);
  const path = join(dir, hash(id) + ".json");
  if (!title) {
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
  writeFileSync(tmp, JSON.stringify({ taskHash: hash(task ?? ""), title }), {
    mode: stateFileMode(),
    flag: "wx",
  });
  renameSync(tmp, path);
}

export interface StoredBroadcastTitle {
  title: string;
  /** The task text has changed since the agent wrote this caption. */
  earlier: boolean;
}

export function readBroadcastTitle(
  root: string,
  id: string,
  task: string | undefined,
): StoredBroadcastTitle | undefined {
  try {
    const path = join(broadcastTitleDirectory(root), `${hash(id)}.json`);
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.size > 1024 || stateModeTooOpen(stat.mode)) return;
    const { taskHash, title } = JSON.parse(readFileSync(path, "utf8"));
    if (validBroadcastTitle(title)) return { title, earlier: taskHash !== hash(task ?? "") };
  } catch {
    // No caption for this session.
  }
  return;
}
