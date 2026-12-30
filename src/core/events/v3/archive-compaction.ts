/**
 * Compact closed Event Ledger V3 epochs in place: store the event file
 * compressed and drop raw hook payloads no reader will ever consume.
 *
 * Only complete closed epochs qualify, never the newest ones retention
 * protects, and never one that closed within the last day. A recovery binds its
 * archive to the digest of every file in it, so a recovered epoch stays as it
 * is, and nothing is compacted while a recovery is unfinished. Each step publishes its result before it removes the
 * source, so a crash leaves an epoch readable and the next run finishes it.
 */

import {
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  rmSync,
  unlinkSync,
  utimesSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { constants, zstdCompressSync, zstdDecompressSync } from "node:zlib";
import { fsyncParentDirectory } from "../../storage/durable-record.ts";
import type { EventV3ArchiveEntry } from "./archive-retention.ts";
import {
  ARCHIVED_EPOCH_LEASE_V3,
  COMPRESSED_EVENT_FILE_SUFFIX_V3,
  publishEventFileV3,
  withArchivedEpochLeaseV3,
} from "./event-file.ts";
import { eventV3RecoveryRecordsRoot, listEventV3RecoveryReceipts } from "./recovery-record.ts";

const SETTLE_MS = 24 * 60 * 60 * 1000;

export interface EventV3ArchiveCompactionEntry {
  name: string;
  action: "would-compact" | "compacted" | "failed";
  /** Bytes of the event file, before and after compression. */
  event_bytes: number;
  compressed_bytes: number | null;
  /** Hook payloads that were still queued when the epoch closed. */
  stranded_intake_files: number;
  stranded_intake_bytes: number;
  error?: string;
}

export interface EventV3ArchiveCompactionResult {
  /** Set when nothing was considered: recovery owns the archives, or its records are unreadable. */
  blocked?: "recovery_pending" | "recovery_unreadable";
  entries: EventV3ArchiveCompactionEntry[];
}

/**
 * Compact every eligible epoch among `archives`, the retention inventory of
 * this root. Without `yes`, only report.
 */
export function compactEventV3Archives(
  repoRoot: string,
  archives: readonly EventV3ArchiveEntry[],
  opts: { yes?: boolean; now?: Date } = {},
): EventV3ArchiveCompactionResult {
  if (recoveryPending(repoRoot)) return { blocked: "recovery_pending", entries: [] };
  const now = opts.now ?? new Date();
  let recovered: Set<string>;
  try {
    recovered = new Set(
      listEventV3RecoveryReceipts(repoRoot).map((receipt) => receipt.archive_directory),
    );
  } catch {
    return { blocked: "recovery_unreadable", entries: [] };
  }
  const entries: EventV3ArchiveCompactionEntry[] = [];
  for (const archive of archives) {
    if (recovered.has(archive.name) || !settled(archive, now)) continue;
    const plan = planEpoch(archive);
    if (!plan) continue;
    if (!opts.yes) {
      entries.push(plan);
      continue;
    }
    try {
      entries.push(compactEpoch(archive.path, plan));
    } catch (error) {
      entries.push({
        ...plan,
        action: "failed",
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return { entries };
}

function recoveryPending(repoRoot: string): boolean {
  const records = eventV3RecoveryRecordsRoot(resolve(repoRoot));
  return existsSync(records) && readdirSync(records).some((name) => name.endsWith(".ready.json"));
}

function settled(archive: EventV3ArchiveEntry, now: Date): boolean {
  // An over-budget epoch may fit once compacted. An expired one is about to go.
  if (archive.classification !== "retained" && archive.classification !== "over-budget") {
    return false;
  }
  if (!archive.last_modified_at) return false;
  return now.getTime() - Date.parse(archive.last_modified_at) >= SETTLE_MS;
}

function planEpoch(archive: EventV3ArchiveEntry): EventV3ArchiveCompactionEntry | undefined {
  const events = join(archive.path, "active.ndjson");
  const eventBytes = existsSync(events) ? lstatSync(events).size : 0;
  const intake = treeSize(join(archive.path, "intake"));
  if (eventBytes === 0 && intake.files === 0) return undefined;
  return {
    name: archive.name,
    action: "would-compact",
    event_bytes: eventBytes,
    compressed_bytes: null,
    stranded_intake_files: intake.files,
    stranded_intake_bytes: intake.bytes,
  };
}

function compactEpoch(
  epoch: string,
  plan: EventV3ArchiveCompactionEntry,
): EventV3ArchiveCompactionEntry {
  // Retention ages an epoch by its newest modification time. Keep it, or
  // compaction would restart the clock.
  const directoryTimes = lstatSync(epoch);
  let compressedBytes: number | null = null;
  try {
    withArchivedEpochLeaseV3(epoch, () => {
      if (plan.event_bytes > 0) compressedBytes = compressEventFile(join(epoch, "active.ndjson"));
      if (plan.stranded_intake_files > 0) {
        rmSync(join(epoch, "intake"), { recursive: true, force: true });
      }
    });
  } finally {
    // A released lease leaves its directory behind.
    for (const directory of [join(epoch, ARCHIVED_EPOCH_LEASE_V3), epoch]) {
      if (existsSync(directory)) {
        utimesSync(directory, directoryTimes.atime, directoryTimes.mtime);
      }
    }
  }
  return { ...plan, action: "compacted", compressed_bytes: compressedBytes };
}

function compressEventFile(path: string): number {
  const source = lstatSync(path);
  if (!source.isFile() || source.isSymbolicLink()) throw new Error("event file is not regular");
  const bytes = readFileSync(path);
  const target = `${path}${COMPRESSED_EVENT_FILE_SUFFIX_V3}`;
  const compressed = zstdCompressSync(bytes, {
    params: { [constants.ZSTD_c_checksumFlag]: 1 },
  });
  publishEventFileV3(target, compressed, (temporary) => {
    // Check the bytes on disk, not the buffer they came from.
    if (!zstdDecompressSync(readFileSync(temporary)).equals(bytes)) {
      throw new Error("compressed events do not match their source");
    }
    const current = lstatSync(path);
    if (current.size !== source.size || current.mtimeMs !== source.mtimeMs) {
      throw new Error("event file changed during compression");
    }
    utimesSync(temporary, source.atime, source.mtime);
  });
  unlinkSync(path);
  fsyncParentDirectory(path);
  return compressed.length;
}

function treeSize(root: string): { files: number; bytes: number } {
  const total = { files: 0, bytes: 0 };
  if (!existsSync(root)) return total;
  for (const entry of readdirSync(root, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    total.files += 1;
    total.bytes += lstatSync(join(entry.parentPath, entry.name)).size;
  }
  return total;
}
