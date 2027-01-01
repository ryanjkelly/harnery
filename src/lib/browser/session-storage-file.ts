import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { removeTempFile } from "../replace-file.ts";
import { createPrivateWindowsPath } from "../windows-private-file.ts";

/**
 * sessionStorage carried between separate browse runs, keyed by origin.
 *
 * Chromium never writes sessionStorage to a persistent profile, so a page
 * that keeps its state there (a chat widget's session, a wizard's step)
 * starts over on every browse run even with `--profile`. A real visitor keeps
 * that state while moving between pages in one tab; this file lets a series
 * of runs do the same.
 */
export type SessionStorageState = Record<string, Record<string, string>>;

function isEntries(value: unknown): value is Record<string, string> {
  return (
    Boolean(value) &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.values(value as Record<string, unknown>).every((entry) => typeof entry === "string")
  );
}

/** Read a state file; a missing or malformed file is an empty state. */
export function readSessionStorageFile(path: string): SessionStorageState {
  if (!existsSync(path)) return {};
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const state: SessionStorageState = {};
    for (const [origin, entries] of Object.entries(parsed as Record<string, unknown>)) {
      if (isEntries(entries)) state[origin] = { ...entries };
    }
    return state;
  } catch {
    return {};
  }
}

/** Replace one origin's entries and write the file owner-only, atomically. */
export function writeSessionStorageOrigin(
  path: string,
  origin: string,
  entries: Record<string, string>,
): void {
  const state = readSessionStorageFile(path);
  state[origin] = { ...entries };
  const contents = `${JSON.stringify(state, null, 2)}\n`;
  if (process.platform === "win32") {
    const parent = dirname(path);
    if (!existsSync(parent)) createPrivateWindowsPath(parent);
    const temp = `${path}.${randomUUID()}.tmp`;
    createPrivateWindowsPath(temp, Buffer.from(contents));
    try {
      renameSync(temp, path);
    } catch (error) {
      removeTempFile(temp);
      throw error;
    }
    return;
  }
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, contents, { mode: 0o600 });
  chmodSync(temp, 0o600);
  renameSync(temp, path);
}

/**
 * An init script that restores the saved entries for the document's origin
 * before any page script runs. It never overwrites a key the page already
 * holds, and it does nothing on an origin the file has no entries for.
 */
export function sessionStorageInitScript(state: SessionStorageState): string {
  return `(() => {
  try {
    const saved = ${JSON.stringify(state)}[location.origin];
    if (!saved) return;
    for (const [key, value] of Object.entries(saved)) {
      if (window.sessionStorage.getItem(key) === null) window.sessionStorage.setItem(key, value);
    }
  } catch {}
})();`;
}

/** The expression that reads the current document's origin and sessionStorage. */
export const SESSION_STORAGE_SNAPSHOT_EXPRESSION = `(() => {
  const entries = {};
  for (let i = 0; i < window.sessionStorage.length; i += 1) {
    const key = window.sessionStorage.key(i);
    if (key !== null) entries[key] = window.sessionStorage.getItem(key) ?? "";
  }
  return { origin: location.origin, entries };
})()`;
