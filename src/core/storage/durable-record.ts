import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  linkSync,
  mkdirSync,
  openSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import { withTempFile } from "../../lib/replace-file.ts";
import { stateDirMode, stateFileMode } from "./modes.ts";

const JSON_LIMIT = 512 * 1024;

export function stableDigest(value: unknown): string {
  return createHash("sha256").update(canonicalJson(value)).digest("hex");
}

export function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalize(value));
}

export function fileSha256(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

export function writeImmutableJson(path: string, value: unknown): boolean {
  const body = `${JSON.stringify(value, null, 2)}\n`;
  if (Buffer.byteLength(body) > JSON_LIMIT) {
    throw new Error(`immutable record exceeds ${JSON_LIMIT} bytes`);
  }
  mkdirSync(dirname(path), { recursive: true, mode: stateDirMode() });
  const temporary = `${path}.tmp-${process.pid}-${randomUUID()}`;
  return withTempFile(temporary, () => {
    let fd: number | undefined;
    try {
      fd = openSync(temporary, "wx", stateFileMode());
      writeFileSync(fd, body, "utf8");
      fsyncSync(fd);
      closeSync(fd);
      fd = undefined;
      try {
        linkSync(temporary, path);
        chmodSync(path, stateFileMode());
        fsyncParentDirectory(path);
        return true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        const existing = readFileSync(path, "utf8");
        if (existing !== body) throw new Error(`immutable record already exists at ${path}`);
        return false;
      }
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  });
}

export function fsyncParentDirectory(path: string): void {
  fsyncDirectory(dirname(path));
}

/** Flush directory entries where the runtime supports it; file fsync remains mandatory. */
export function fsyncDirectory(directory: string): void {
  const fd = openSync(directory, "r");
  try {
    fsyncSync(fd);
  } catch (error) {
    // Windows does not expose directory FlushFileBuffers through node:fs.
    // Keep atomic links/renames and file flushes, but do not claim POSIX
    // directory-entry durability on that platform. Other errors still fail.
    if (
      process.platform !== "win32" ||
      !["EPERM", "EINVAL", "ENOTSUP"].includes((error as NodeJS.ErrnoException).code ?? "")
    ) {
      throw error;
    }
  } finally {
    closeSync(fd);
  }
}

export function readJsonRecord<T>(path: string, label: string): T {
  if (!existsSync(path)) throw new Error(`${label} does not exist at ${path}`);
  const size = statSync(path).size;
  if (size <= 0 || size > JSON_LIMIT) throw new Error(`${label} has invalid size ${size}`);
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch (error) {
    throw new Error(`cannot parse ${label} at ${path}: ${(error as Error).message}`);
  }
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .filter(([, item]) => item !== undefined)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, item]) => [key, canonicalize(item)]),
    );
  }
  return value;
}
