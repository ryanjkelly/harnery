/**
 * One epoch's event file. The live epoch and the newest closed ones keep it
 * plain; compaction stores older ones compressed under the same rows.
 */

import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  fsyncSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { zstdDecompressSync } from "node:zlib";
import { processMayBeAlive } from "../../../lib/process-alive.ts";
import { removeTempFile } from "../../../lib/replace-file.ts";
import { fsyncParentDirectory } from "../../storage/durable-record.ts";
import { stateFileMode } from "../../storage/modes.ts";
import { acquireNoClobberLease } from "../../storage/no-clobber-lease.ts";

const EVENT_FILE = "active.ndjson";
export const COMPRESSED_EVENT_FILE_SUFFIX_V3 = ".zst";
export const ARCHIVED_EPOCH_LEASE_V3 = "ready-history-import-lease";

/**
 * The file holding an epoch's rows, or undefined when it has none. Compaction
 * publishes the compressed file before it removes the plain one, so both can
 * exist for a moment. The plain one wins: only it can hold a later import.
 */
export function eventFileV3(epochDir: string): string | undefined {
  const plain = join(epochDir, EVENT_FILE);
  if (existsSync(plain)) return plain;
  const compressed = `${plain}${COMPRESSED_EVENT_FILE_SUFFIX_V3}`;
  return existsSync(compressed) ? compressed : undefined;
}

export function isCompressedEventFileV3(path: string): boolean {
  return path.endsWith(COMPRESSED_EVENT_FILE_SUFFIX_V3);
}

/** The rows' bytes, expanded when stored compressed. */
export function readEventFileV3(path: string): Buffer {
  const stored = readFileSync(path);
  return isCompressedEventFileV3(path) ? zstdDecompressSync(stored) : stored;
}

/** Write bytes beside `target`, sync them, let `verify` refuse them, then publish. */
export function publishEventFileV3(
  target: string,
  bytes: Uint8Array,
  verify?: (temporary: string) => void,
): void {
  const temporary = `${target}.tmp-${process.pid}-${randomUUID()}`;
  try {
    const fd = openSync(temporary, "wx", stateFileMode());
    try {
      writeFileSync(fd, bytes);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    verify?.(temporary);
    renameSync(temporary, target);
    fsyncParentDirectory(target);
  } finally {
    removeTempFile(temporary);
  }
}

/** Store a compressed epoch's rows plain again so rows can be appended to them. */
export function expandEventFileV3(epochDir: string): string {
  const plain = join(epochDir, EVENT_FILE);
  const current = eventFileV3(epochDir);
  if (!current || !isCompressedEventFileV3(current)) return plain;
  publishEventFileV3(plain, readEventFileV3(current));
  unlinkSync(current);
  fsyncParentDirectory(current);
  return plain;
}

/**
 * Hold the one lease every rewrite of a closed epoch's event file takes: the
 * ready-history import appends to the file that compaction replaces. Throws
 * when another process holds it.
 */
export function withArchivedEpochLeaseV3<T>(epochDir: string, action: () => T): T {
  const lease = acquireNoClobberLease({
    path: join(epochDir, ARCHIVED_EPOCH_LEASE_V3),
    scope: "event-v3-ready-history-import",
    authoritySha256: createHash("sha256").update(epochDir).digest("hex"),
    staleAfterMs: 5000,
    validateStaleOwner: (owner) => owner.host === hostname() && !processMayBeAlive(owner.pid),
    recoverAbandonedOwnThread: true,
  });
  try {
    return action();
  } finally {
    lease.release();
  }
}
