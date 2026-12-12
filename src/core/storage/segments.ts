import { isUtf8 } from "node:buffer";
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  fdatasyncSync,
  constants as fsConstants,
  fstatSync,
  fsyncSync,
  ftruncateSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  type Stats,
  unlinkSync,
  writeSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative } from "node:path";
import { gzipSync } from "node:zlib";
import { processMayBeAlive } from "../../lib/process-alive.ts";
import { createPrivateWindowsPath } from "../../lib/windows-private-file.ts";
import type { HarneryRegisteredStorageFamily } from "./contract.ts";
import { fsyncDirectory } from "./durable-record.ts";
import { parseLogRecord } from "./jsonl.ts";
import type { HarneryLogMetricsDelta } from "./metrics.ts";
import { mergeMetricsSidecar } from "./metrics.ts";
import { PERSONAL_FILE_MODE, stateDirMode, stateFileMode } from "./modes.ts";

export interface HarneryLogSegmentV1 {
  sequence: number;
  file: string;
  bytes: number;
  records: number;
  first_emitted_at?: string;
  last_emitted_at?: string;
  sealed_at: string;
  sha256: string;
}

export interface HarneryLogManifestV1 {
  schema: "harnery.log-manifest/v1";
  family_id: string;
  policy_version: string;
  /** Highest lifetime sequence intentionally expired by retention. */
  pruned_through_sequence?: number;
  next_sequence: number;
  segments: readonly HarneryLogSegmentV1[];
}

export interface PruneSealedLogSegmentOptions {
  directory: string;
  family: HarneryRegisteredStorageFamily;
  sequence: number;
  file: string;
  expected_bytes: number;
  /** Digest of the compressed file at the exact target path. */
  expected_file_sha256: string;
  /** Digest of the uncompressed JSONL recorded by the manifest. */
  expected_content_sha256: string;
  /** Semantic fingerprint of the exact manifest state frozen at planning. */
  expected_manifest_fingerprint: string;
  /** Semantic fingerprint of the reduced manifest committed by this action. */
  result_manifest_fingerprint: string;
  lease_timeout_ms?: number;
  lease_retry_ms?: number;
  lease_stale_ms?: number;
  /** Fault-injection seam after the manifest commit and before unlink. */
  after_manifest_commit?: () => void;
}

export interface SegmentAppendOptions {
  directory: string;
  family: HarneryRegisteredStorageFamily;
  max_segment_bytes?: number;
  max_open_age_ms?: number;
  minimum_day_segment_bytes?: number;
  lease_timeout_ms?: number;
  lease_retry_ms?: number;
  lease_stale_ms?: number;
  /** Fault-injection seam; production callers use the default syscall. */
  write_sync?: SegmentWriteSync;
}

export type SegmentWriteSync = (
  fd: number,
  buffer: Buffer,
  offset: number,
  length: number,
) => number;

export interface SegmentAppendResult {
  appended_records: number;
  appended_bytes: number;
  rotated: boolean;
  synced: boolean;
}

interface ResolvedSegmentOptions {
  directory: string;
  family: HarneryRegisteredStorageFamily;
  max_segment_bytes: number;
  max_open_age_ms: number;
  minimum_day_segment_bytes: number;
  lease_timeout_ms: number;
  lease_retry_ms: number;
  lease_stale_ms: number;
  write_sync: SegmentWriteSync;
}

export class HarneryLogLeaseError extends Error {
  constructor(
    readonly reason: "timeout" | "wrong_type" | "invalid_owner",
    message: string,
  ) {
    super(message);
    this.name = "HarneryLogLeaseError";
  }
}

export function familyLogDirectory(family: HarneryRegisteredStorageFamily): string {
  const root = family.resolved_roots.find(
    (candidate) => candidate.match === "provider-partition" && candidate.ownership !== "external",
  );
  if (!root?.partition) throw new Error(`family ${family.id} has no writable log partition`);
  return join(root.path, root.partition);
}

export class FileSegmentSink {
  readonly #options: ResolvedSegmentOptions;

  constructor(options: SegmentAppendOptions) {
    this.#options = {
      ...options,
      max_segment_bytes:
        options.max_segment_bytes ??
        options.family.policy.rotation.max_segment_bytes.limit ??
        10 * 1024 * 1024,
      max_open_age_ms:
        options.max_open_age_ms ?? options.family.policy.rotation.max_open_age.limit ?? 86_400_000,
      minimum_day_segment_bytes: options.minimum_day_segment_bytes ?? 256 * 1024,
      lease_timeout_ms:
        options.lease_timeout_ms ?? options.family.lease_policy?.acquisition_timeout_ms ?? 2_000,
      lease_retry_ms: options.lease_retry_ms ?? options.family.lease_policy?.retry_backoff_ms ?? 10,
      lease_stale_ms:
        options.lease_stale_ms ?? options.family.lease_policy?.stale_owner_ms ?? 30_000,
      write_sync: options.write_sync ?? nativeWriteSync,
    };
  }

  async append(
    records: readonly Buffer[],
    metrics: HarneryLogMetricsDelta = {},
    durable = false,
    now?: Date,
  ): Promise<SegmentAppendResult> {
    const requestedAt = now ?? new Date();
    if (records.length === 0)
      return { appended_records: 0, appended_bytes: 0, rotated: false, synced: false };
    return withFamilyLease(this.#options.directory, this.#options, async () => {
      const directory = ensurePrivateDirectory(this.#options.directory);
      const active = join(this.#options.directory, "active.jsonl");
      const rotated =
        existsSync(active) && shouldRotate(active, records, this.#options, requestedAt);
      rejectExistingSymlink(active);
      const fd = openSync(
        active,
        fsConstants.O_RDWR | fsConstants.O_APPEND | fsConstants.O_CREAT | noFollowFlag(),
        stateFileMode(),
      );
      let bytes = 0;
      try {
        assertOpenFileIdentity(active, fd, directory);
        ensureCompleteTail(fd, active, directory, this.#options);
        if (rotated) {
          sealActive(active, this.#options, now ?? new Date());
          assertOpenFileIdentity(active, fd, directory);
        }
        for (const record of records) {
          writeAllSync(fd, record, this.#options.write_sync);
          bytes += record.byteLength;
        }
        if (durable) fdatasyncSync(fd);
        assertOpenFileIdentity(active, fd, directory);
      } finally {
        closeSync(fd);
      }
      mergeMetricsSidecar(
        join(this.#options.directory, "metrics.json"),
        {
          ...metrics,
          appended: (metrics.appended ?? 0) + records.length,
          bytes_appended: (metrics.bytes_appended ?? 0) + bytes,
          rotations: (metrics.rotations ?? 0) + (rotated ? 1 : 0),
          synced: (metrics.synced ?? 0) + (durable ? records.length : 0),
        },
        requestedAt,
      );
      return { appended_records: records.length, appended_bytes: bytes, rotated, synced: durable };
    });
  }
}

export function readSegmentManifest(
  directory: string,
  family?: HarneryRegisteredStorageFamily,
): HarneryLogManifestV1 {
  const path = join(directory, "manifest.json");
  if (!existsSync(path)) {
    if (!family) throw new Error(`missing log manifest: ${path}`);
    return emptyManifest(family);
  }
  const value = JSON.parse(
    readRegularFile(path, 4 * 1024 * 1024).toString("utf8"),
  ) as HarneryLogManifestV1;
  if (value.schema !== "harnery.log-manifest/v1" || !Array.isArray(value.segments)) {
    throw new Error(`invalid log manifest: ${path}`);
  }
  if (
    family &&
    (value.family_id !== family.id || value.policy_version !== family.policy.policy_version)
  ) {
    throw new Error(`log manifest identity mismatch: ${path}`);
  }
  const prunedThrough = value.pruned_through_sequence ?? 0;
  if (
    !Number.isSafeInteger(prunedThrough) ||
    prunedThrough < 0 ||
    !Number.isSafeInteger(value.next_sequence) ||
    value.next_sequence < 1 ||
    prunedThrough >= value.next_sequence ||
    value.segments.some(
      (segment, index) =>
        segment.sequence !== prunedThrough + index + 1 ||
        !/^segments\/[0-9]{8}-[0-9]{8}\.jsonl\.gz$/.test(segment.file) ||
        !Number.isSafeInteger(segment.bytes) ||
        segment.bytes <= 0 ||
        !Number.isFinite(Date.parse(segment.sealed_at)) ||
        (index > 0 &&
          Date.parse(segment.sealed_at) < Date.parse(value.segments[index - 1]!.sealed_at)) ||
        !/^[a-f0-9]{64}$/.test(segment.sha256),
    ) ||
    value.next_sequence !== prunedThrough + value.segments.length + 1
  ) {
    throw new Error(`invalid log manifest sequence: ${path}`);
  }
  return value;
}

export function logManifestFingerprint(manifest: HarneryLogManifestV1): string {
  return createHash("sha256").update(JSON.stringify(manifest)).digest("hex");
}

/**
 * Expire exactly the oldest retained segment. The manifest is authoritative,
 * so it commits before unlink. Replays cover all four crash states without
 * ever accepting an absent source from an old manifest.
 */
export async function pruneSealedLogSegment(
  options: PruneSealedLogSegmentOptions,
): Promise<"applied" | "already_applied"> {
  if (!Number.isSafeInteger(options.sequence) || options.sequence < 1) {
    throw new Error("invalid log retention sequence");
  }
  if (!/^segments\/[0-9]{8}-[0-9]{8}\.jsonl\.gz$/.test(options.file)) {
    throw new Error("invalid log retention segment path");
  }
  if (!Number.isSafeInteger(options.expected_bytes) || options.expected_bytes <= 0) {
    throw new Error("invalid log retention segment bytes");
  }
  if (
    !/^[a-f0-9]{64}$/.test(options.expected_file_sha256) ||
    !/^[a-f0-9]{64}$/.test(options.expected_content_sha256) ||
    !/^[a-f0-9]{64}$/.test(options.expected_manifest_fingerprint) ||
    !/^[a-f0-9]{64}$/.test(options.result_manifest_fingerprint)
  ) {
    throw new Error("invalid log retention segment digest");
  }
  const policy = {
    lease_timeout_ms:
      options.lease_timeout_ms ?? options.family.lease_policy?.acquisition_timeout_ms ?? 2_000,
    lease_retry_ms: options.lease_retry_ms ?? options.family.lease_policy?.retry_backoff_ms ?? 10,
    lease_stale_ms: options.lease_stale_ms ?? options.family.lease_policy?.stale_owner_ms ?? 30_000,
  };
  return withFamilyLease(options.directory, policy, () => {
    const manifest = readSegmentManifest(options.directory, options.family);
    const currentManifestFingerprint = logManifestFingerprint(manifest);
    const prunedThrough = manifest.pruned_through_sequence ?? 0;
    const target = containedSegmentPath(options.directory, options.file);
    if (options.sequence <= prunedThrough) {
      if (currentManifestFingerprint !== options.result_manifest_fingerprint) {
        throw new Error("log retention manifest changed after the planned prune");
      }
      if (!pathExists(target)) return "already_applied";
      assertExactSegment(target, options.expected_bytes, options.expected_file_sha256);
      unlinkSync(target);
      return "applied";
    }
    if (options.sequence !== prunedThrough + 1) {
      throw new Error("log retention segment is not the oldest retained sequence");
    }
    if (currentManifestFingerprint !== options.expected_manifest_fingerprint) {
      throw new Error("log retention manifest changed after planning");
    }
    const entry = manifest.segments[0];
    if (
      !entry ||
      entry.sequence !== options.sequence ||
      entry.file !== options.file ||
      entry.sha256 !== options.expected_content_sha256
    ) {
      throw new Error("log retention segment does not match the current manifest");
    }
    if (!pathExists(target)) {
      throw new Error("log retention source is absent while the manifest still references it");
    }
    assertExactSegment(target, options.expected_bytes, options.expected_file_sha256);
    const next: HarneryLogManifestV1 = {
      ...manifest,
      pruned_through_sequence: options.sequence,
      segments: manifest.segments.slice(1),
    };
    if (logManifestFingerprint(next) !== options.result_manifest_fingerprint) {
      throw new Error("log retention predicted manifest does not match apply state");
    }
    atomicJson(join(options.directory, "manifest.json"), next);
    options.after_manifest_commit?.();
    assertExactSegment(target, options.expected_bytes, options.expected_file_sha256);
    unlinkSync(target);
    return "applied";
  });
}

export async function withFamilyLease<T>(
  directory: string,
  policy: { lease_timeout_ms: number; lease_retry_ms: number; lease_stale_ms: number },
  operation: () => Promise<T> | T,
): Promise<T> {
  ensurePrivateDirectory(directory);
  const lease = join(directory, ".append-lease");
  const started = Date.now();
  let owner: LeaseOwner | undefined;
  while (true) {
    try {
      owner = claimLease(lease);
      break;
    } catch (error) {
      if (leaseHasWrongType(lease)) {
        throw new HarneryLogLeaseError("wrong_type", `log lease is not a directory: ${lease}`);
      }
      if (removeEmptyLease(lease)) continue;
      if (recoverStaleLease(lease, policy.lease_stale_ms)) continue;
      if (Date.now() - started >= policy.lease_timeout_ms) {
        throw new HarneryLogLeaseError(
          "timeout",
          leaseHasValidOwner(lease)
            ? `timed out acquiring log lease: ${lease}`
            : `timed out acquiring log lease with no valid owner; an interrupted writer left it, and it is never recovered automatically: ${lease}`,
        );
      }
      await new Promise((resolve) => setTimeout(resolve, policy.lease_retry_ms));
      void error;
    }
  }
  try {
    return await operation();
  } finally {
    if (owner) releaseOwnedLease(lease, owner);
  }
}

/**
 * Publish a complete lease in one rename. The owner record is written and synced
 * in a private claim directory first, so a writer stopped at any point leaves
 * either no lease or one with an owner. A held lease always has an owner record,
 * here and in the earlier create-then-write protocol, so a rename that replaces
 * an empty lease directory never takes a held lease. A lease with any entry makes
 * the rename fail, and the caller waits or recovers as before.
 */
function claimLease(lease: string): LeaseOwner {
  const owner: LeaseOwner = {
    owner_id: randomUUID(),
    pid: process.pid,
    acquired_at: new Date().toISOString(),
  };
  const content = `${JSON.stringify(owner)}\n`;
  const claim = `${lease}.claim-${process.pid}-${owner.owner_id}`;
  try {
    mkdirSync(claim, { mode: stateDirMode() });
    writeNewFile(join(claim, "owner.json"), Buffer.from(content));
    // POSIX rename refuses to put a directory over a file, but Windows replaces a regular file
    // or symlink at the target, which would silently consume a wrong-type lease instead of
    // failing closed. Check first. Mutual exclusion does not rest on this check: every holder
    // publishes a directory, and Windows rename never replaces a directory.
    if (leaseHasWrongType(lease)) throw new Error(`log lease is not a directory: ${lease}`);
    renameSync(claim, lease);
  } finally {
    rmSync(claim, { recursive: true, force: true });
  }
  try {
    captureDirectoryIdentity(lease);
    if (readRegularFile(join(lease, "owner.json"), 4_096).toString("utf8") !== content) {
      throw new Error(`log lease owner changed during claim: ${lease}`);
    }
  } catch (error) {
    releaseOwnedLease(lease, owner);
    throw error;
  }
  return owner;
}

function shouldRotate(
  active: string,
  incoming: readonly Buffer[],
  options: ResolvedSegmentOptions,
  now: Date,
): boolean {
  const stat = regularFileStat(active);
  const incomingBytes = incoming.reduce((sum, record) => sum + record.byteLength, 0);
  if (stat.size + incomingBytes > options.max_segment_bytes) return stat.size > 0;
  const age = now.getTime() - stat.mtimeMs;
  if (age >= options.max_open_age_ms) return stat.size > 0;
  const opened = new Date(stat.mtimeMs);
  return (
    opened.toDateString() !== now.toDateString() && stat.size >= options.minimum_day_segment_bytes
  );
}

function maximumActiveBytes(options: ResolvedSegmentOptions): number {
  return Math.max(
    options.max_segment_bytes,
    options.family.policy.records.max_record_bytes.limit ?? 1024 * 1024,
  );
}

function sealActive(active: string, options: ResolvedSegmentOptions, now: Date): void {
  const family = options.family;
  const directory = dirname(active);
  const manifest = readSegmentManifest(directory, family);
  const content = readRegularFile(active, maximumActiveBytes(options));
  if (content.byteLength === 0) return;
  const lines = validateCompleteLogJsonl(content, active, family);
  const sequence = manifest.next_sequence;
  const name = `${now.toISOString().slice(0, 10).replaceAll("-", "")}-${String(sequence).padStart(8, "0")}.jsonl.gz`;
  const target = join(directory, "segments", name);
  mkdirSync(dirname(target), { recursive: true, mode: stateDirMode() });
  const temporary = `${target}.tmp-${process.pid}-${randomUUID()}`;
  const compressed = gzipSync(content);
  writeNewFile(temporary, compressed);
  rejectExistingSymlink(target);
  renameSync(temporary, target);
  assertRegularPath(target, captureDirectoryIdentity(dirname(target)));
  const timestamps = lines
    .map((record) => record.emitted_at)
    .filter((value): value is string => Boolean(value));
  const next: HarneryLogManifestV1 = {
    ...manifest,
    next_sequence: sequence + 1,
    segments: [
      ...manifest.segments,
      {
        sequence,
        file: join("segments", basename(target)).replaceAll("\\", "/"),
        bytes: content.byteLength,
        records: lines.length,
        ...(timestamps[0] ? { first_emitted_at: timestamps[0] } : {}),
        ...(timestamps.at(-1) ? { last_emitted_at: timestamps.at(-1) } : {}),
        sealed_at: now.toISOString(),
        sha256: createHash("sha256").update(content).digest("hex"),
      },
    ],
  };
  const sealedManifest = join(directory, "manifests", `${String(sequence).padStart(8, "0")}.json`);
  mkdirSync(dirname(sealedManifest), { recursive: true, mode: stateDirMode() });
  writeNewFile(sealedManifest, Buffer.from(`${JSON.stringify(next)}\n`));
  atomicJson(join(directory, "manifest.json"), next);
  truncateRegularFile(active);
}

function emptyManifest(family: HarneryRegisteredStorageFamily): HarneryLogManifestV1 {
  return {
    schema: "harnery.log-manifest/v1",
    family_id: family.id,
    policy_version: family.policy.policy_version,
    next_sequence: 1,
    segments: [],
  };
}

function containedSegmentPath(directory: string, relativePath: string): string {
  const path = join(directory, ...relativePath.split("/"));
  const parent = captureDirectoryIdentity(dirname(path));
  const fromRoot = relative(realpathSync(directory), parent.real_path);
  if (fromRoot.startsWith("..") || isAbsolute(fromRoot)) {
    throw new Error("log retention segment escapes its family directory");
  }
  return path;
}

function assertExactSegment(path: string, expectedBytes: number, expectedSha256: string): void {
  const stat = regularFileStat(path);
  if (stat.nlink !== 1) throw new Error(`log retention rejects hard-linked segment: ${path}`);
  if (stat.size !== expectedBytes) throw new Error(`log retention segment size changed: ${path}`);
  const bytes = readRegularFile(path, expectedBytes);
  if (createHash("sha256").update(bytes).digest("hex") !== expectedSha256) {
    throw new Error(`log retention segment digest changed: ${path}`);
  }
}

function atomicJson(path: string, value: unknown): void {
  const temporary = `${path}.tmp-${process.pid}-${randomUUID()}`;
  writeNewFile(temporary, Buffer.from(`${JSON.stringify(value)}\n`));
  rejectExistingSymlink(path);
  renameSync(temporary, path);
  assertRegularPath(path, captureDirectoryIdentity(dirname(path)));
}

interface LeaseOwner {
  owner_id: string;
  pid: number;
  acquired_at: string;
}

function leaseHasValidOwner(lease: string): boolean {
  try {
    const owner = JSON.parse(
      readRegularFile(join(lease, "owner.json"), 4_096).toString("utf8"),
    ) as LeaseOwner;
    return (
      typeof owner?.owner_id === "string" &&
      owner.owner_id.length > 0 &&
      Number.isSafeInteger(owner.pid) &&
      Number.isFinite(Date.parse(owner.acquired_at))
    );
  } catch {
    return false;
  }
}

function recoverStaleLease(lease: string, maximumAgeMs: number): boolean {
  let identity: DirectoryIdentity;
  let raw: string;
  try {
    identity = captureDirectoryIdentity(lease);
    raw = readRegularFile(join(lease, "owner.json"), 4_096).toString("utf8");
  } catch {
    return false;
  }
  let owner: LeaseOwner;
  try {
    owner = JSON.parse(raw) as LeaseOwner;
  } catch {
    return false;
  }
  if (
    typeof owner.owner_id !== "string" ||
    owner.owner_id.length === 0 ||
    !Number.isSafeInteger(owner.pid) ||
    !Number.isFinite(Date.parse(owner.acquired_at)) ||
    Date.now() - Date.parse(owner.acquired_at) < maximumAgeMs ||
    processMayBeAlive(owner.pid)
  ) {
    return false;
  }
  try {
    assertDirectoryIdentity(identity);
    if (readRegularFile(join(lease, "owner.json"), 4_096).toString("utf8") !== raw) return false;
    retireLease(lease, randomUUID());
    return true;
  } catch {
    return false;
  }
}

/**
 * Windows refuses to rename a directory while any file inside it is open, so the release
 * rename fails with EPERM whenever a waiting writer is reading `owner.json` to check for a
 * stale owner. Swallowing that error left the lease held by a live process, which no one may
 * recover, so every later writer timed out. Retry those sharing errors briefly, and surface a
 * release that still fails rather than leak the lease silently.
 */
function releaseOwnedLease(lease: string, owner: LeaseOwner): void {
  const deadline = Date.now() + LEASE_RELEASE_RETRY_MS;
  while (true) {
    let current: LeaseOwner;
    try {
      current = JSON.parse(
        readRegularFile(join(lease, "owner.json"), 4_096).toString("utf8"),
      ) as LeaseOwner;
    } catch {
      // A missing or replaced lease does not belong to this operation.
      return;
    }
    if (current.owner_id !== owner.owner_id) return;
    try {
      retireLease(lease, owner.owner_id);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT") return;
      if (!isWindowsSharingError(code) || Date.now() >= deadline) throw error;
      Atomics.wait(leaseSleepCell, 0, 0, 1);
    }
  }
}

const LEASE_RELEASE_RETRY_MS = 5_000;
const leaseSleepCell = new Int32Array(new SharedArrayBuffer(4));

function isWindowsSharingError(code: string | undefined): boolean {
  return (
    process.platform === "win32" && (code === "EPERM" || code === "EACCES" || code === "EBUSY")
  );
}

/**
 * POSIX rename replaces an empty directory, so a claim takes over an empty lease left by an
 * interrupted create-then-write writer. Windows rename never replaces a directory, so that
 * lease would block every writer forever. rmdir removes a directory only while it is empty, and
 * a held lease always has an owner record, so this is the same takeover as the POSIX rename.
 */
function removeEmptyLease(lease: string): boolean {
  try {
    const stat = lstatSync(lease);
    if (stat.isSymbolicLink() || !stat.isDirectory()) return false;
    rmdirSync(lease);
    return true;
  } catch {
    return false;
  }
}

/**
 * Move a lease aside before deleting it. Its path goes from held to absent in
 * one rename and is never an empty directory that a concurrent claim could
 * replace while a recursive removal is still running.
 */
function retireLease(lease: string, tag: string): void {
  const retired = `${lease}.retired-${process.pid}-${tag}`;
  renameSync(lease, retired);
  rmSync(retired, { recursive: true, force: true });
}

interface DirectoryIdentity {
  path: string;
  real_path: string;
  dev: number;
  ino: number;
}

function ensurePrivateDirectory(path: string): DirectoryIdentity {
  mkdirSync(path, { recursive: true, mode: stateDirMode() });
  return captureDirectoryIdentity(path);
}

function captureDirectoryIdentity(path: string): DirectoryIdentity {
  const stat = lstatSync(path);
  if (stat.isSymbolicLink()) throw new Error(`log storage rejects symlink: ${path}`);
  if (!stat.isDirectory()) throw new Error(`log storage path is not a directory: ${path}`);
  return { path, real_path: realpathSync(path), dev: stat.dev, ino: stat.ino };
}

function assertDirectoryIdentity(identity: DirectoryIdentity): void {
  const current = lstatSync(identity.path);
  if (
    current.isSymbolicLink() ||
    !current.isDirectory() ||
    current.dev !== identity.dev ||
    current.ino !== identity.ino ||
    realpathSync(identity.path) !== identity.real_path
  ) {
    throw new Error(`log storage directory identity changed: ${identity.path}`);
  }
}

function rejectExistingSymlink(path: string): void {
  try {
    if (lstatSync(path).isSymbolicLink()) throw new Error(`log storage rejects symlink: ${path}`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

function assertOpenFileIdentity(path: string, fd: number, parent: DirectoryIdentity): void {
  assertDirectoryIdentity(parent);
  const opened = fstatSync(fd);
  const current = lstatSync(path);
  if (
    !opened.isFile() ||
    current.isSymbolicLink() ||
    !current.isFile() ||
    opened.dev !== current.dev ||
    opened.ino !== current.ino
  ) {
    throw new Error(`log storage path identity changed: ${path}`);
  }
  const fromParent = relative(parent.real_path, realpathSync(path));
  if (fromParent.startsWith("..") || isAbsolute(fromParent)) {
    throw new Error(`log storage path escapes parent boundary: ${path}`);
  }
}

function assertRegularPath(path: string, parent: DirectoryIdentity): void {
  const fd = openSync(path, fsConstants.O_RDONLY | noFollowFlag());
  try {
    assertOpenFileIdentity(path, fd, parent);
  } finally {
    closeSync(fd);
  }
}

function regularFileStat(path: string) {
  const parent = captureDirectoryIdentity(dirname(path));
  rejectExistingSymlink(path);
  const fd = openSync(path, fsConstants.O_RDONLY | noFollowFlag());
  try {
    assertOpenFileIdentity(path, fd, parent);
    return fstatSync(fd);
  } finally {
    closeSync(fd);
  }
}

function readRegularFile(path: string, maximumBytes: number): Buffer {
  const parent = captureDirectoryIdentity(dirname(path));
  rejectExistingSymlink(path);
  const fd = openSync(path, fsConstants.O_RDONLY | noFollowFlag());
  try {
    assertOpenFileIdentity(path, fd, parent);
    const stat = fstatSync(fd);
    if (stat.size > maximumBytes) throw new Error(`log storage file exceeds bound: ${path}`);
    const content = readFileSync(fd);
    assertOpenFileIdentity(path, fd, parent);
    return content;
  } finally {
    closeSync(fd);
  }
}

function writeNewFile(path: string, content: Buffer, mode = stateFileMode()): void {
  const parent = captureDirectoryIdentity(dirname(path));
  const fd = openSync(
    path,
    fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | noFollowFlag(),
    mode,
  );
  try {
    assertOpenFileIdentity(path, fd, parent);
    writeAllSync(fd, content, nativeWriteSync);
    fsyncSync(fd);
    assertOpenFileIdentity(path, fd, parent);
  } finally {
    closeSync(fd);
  }
}

function truncateRegularFile(path: string, recovery?: { end: number; original: Stats }): void {
  const parent = captureDirectoryIdentity(dirname(path));
  rejectExistingSymlink(path);
  // On Windows O_TRUNC without O_CREAT fails, and an O_APPEND handle cannot
  // resize the file. Open for writing and verify the handle before truncating.
  const fd = openSync(path, fsConstants.O_WRONLY | noFollowFlag());
  try {
    assertOpenFileIdentity(path, fd, parent);
    if (recovery) {
      const { original } = recovery;
      const current = fstatSync(fd);
      if (
        current.dev !== original.dev ||
        current.ino !== original.ino ||
        current.nlink !== 1 ||
        current.size !== original.size ||
        current.ctimeMs !== original.ctimeMs
      ) {
        throw new Error(`log storage changed during recovery: ${path}`);
      }
    }
    ftruncateSync(fd, recovery?.end ?? 0);
    fdatasyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/**
 * A power loss can leave a zero-filled extent after the last persisted record.
 * Only a known-good prefix followed exclusively by NULs is recoverable. Keep
 * the original, including the padding, out of the query and retention streams.
 * Called with the family lease held, before either rotation or append.
 */
function ensureCompleteTail(
  fd: number,
  path: string,
  directory: DirectoryIdentity,
  options: ResolvedSegmentOptions,
): void {
  const stat = fstatSync(fd);
  if (stat.size === 0) return;
  const last = Buffer.allocUnsafe(1);
  const read = readSync(fd, last, 0, 1, stat.size - 1);
  if (read === 1 && last[0] === 10) return;
  const { family } = options;
  if (
    read !== 1 ||
    last[0] !== 0 ||
    stat.nlink !== 1 ||
    family.format !== "jsonl" ||
    family.durability !== "best-effort" ||
    family.policy.failure_behavior !== "best-effort" ||
    (family.storage_class !== "debug-log" && family.storage_class !== "operational-log")
  ) {
    throw new Error(`log storage has a partial JSONL record: ${path}`);
  }
  const original = readRegularFile(path, maximumActiveBytes(options));
  if (original.length !== stat.size)
    throw new Error(`log storage changed during recovery: ${path}`);
  const end = original.indexOf(0);
  if (end <= 0 || !isUtf8(original) || original.subarray(end).some((byte) => byte !== 0)) {
    throw new Error(`log storage has a partial JSONL record: ${path}`);
  }
  validateCompleteLogJsonl(original.subarray(0, end), path, family);
  const backup = `${path}.quarantine-${randomUUID()}`;
  if (process.platform === "win32") {
    // Windows needs an owner-only ACL at creation and a file flush. There is no
    // directory fsync through node:fs on that platform.
    createPrivateWindowsPath(backup, original);
  } else {
    writeNewFile(backup, original, PERSONAL_FILE_MODE);
    fsyncDirectory(directory.path);
  }
  if (!readRegularFile(backup, original.length).equals(original)) {
    throw new Error(`log quarantine failed verification: ${backup}`);
  }
  assertOpenFileIdentity(path, fd, directory);
  truncateRegularFile(path, { end, original: stat });
  mergeMetricsSidecar(
    join(directory.path, "metrics.json"),
    { failures: { recovered_nul_tail: 1 } },
    new Date(),
  );
}

function validateCompleteLogJsonl(
  content: Buffer,
  path: string,
  family: HarneryRegisteredStorageFamily,
) {
  if (content.at(-1) !== 10) throw new Error(`log storage has a partial JSONL record: ${path}`);
  const rawLines = content.toString("utf8").split("\n");
  rawLines.pop();
  return rawLines.map((line) => {
    if (!line) throw new Error(`log storage has a malformed JSONL record: ${path}`);
    const record = parseLogRecord(line);
    if (record.family_id !== family.id || record.policy_version !== family.policy.policy_version) {
      throw new Error(`log storage record identity mismatch: ${path}`);
    }
    return record;
  });
}

function writeAllSync(fd: number, buffer: Buffer, writer: SegmentWriteSync): void {
  let offset = 0;
  while (offset < buffer.byteLength) {
    const written = writer(fd, buffer, offset, buffer.byteLength - offset);
    if (!Number.isSafeInteger(written) || written <= 0 || written > buffer.byteLength - offset) {
      throw new Error("log storage write made no forward progress");
    }
    offset += written;
  }
}

function nativeWriteSync(fd: number, buffer: Buffer, offset: number, length: number): number {
  return writeSync(fd, buffer, offset, length);
}

/** One lstat, so a lease released between checks reads as absent, not as a wrong type. */
function leaseHasWrongType(path: string): boolean {
  try {
    const stat = lstatSync(path);
    return stat.isSymbolicLink() || !stat.isDirectory();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

function pathExists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

function noFollowFlag(): number {
  return fsConstants.O_NOFOLLOW ?? 0;
}
