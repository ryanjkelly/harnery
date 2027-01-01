import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import type { ParsedPayload } from "../../../hooks/adapter/parse.ts";
import { fsyncParentDirectory } from "../../../storage/durable-record.ts";
import { stateDirMode, stateFileMode, stateModeTooOpen } from "../../../storage/modes.ts";
import { EVENT_ADAPTER_IDS_V3, type EventAdapterIdV3 } from "../adapter-id.ts";
import type { EventV3WriteMode } from "../control.ts";
import { EVENT_V3_LEDGER_RELATIVE_ROOT } from "../writer.ts";
import {
  type DiagnosticContentFingerprint,
  gateProducerDiagnosticV3,
} from "./diagnostic-summaries.ts";
import type { HookSignalV3 } from "./hook.ts";
import type { TurnRitualEvidenceV3 } from "./hook-base.ts";

/**
 * Durable intake spool for hook signals, plus the producer diagnostics spool.
 *
 * A hook process appends its parsed signal here BEFORE reading or validating
 * any producer state, so a lost lease, a crash, or a state-format mismatch can
 * never destroy a delivered signal. Whichever process holds that session's
 * producer-state lease drains the spool in append order and deletes each
 * record only after its outcome is durably published. Intake records hold raw
 * payloads transiently under owner-only permissions; anything that cannot
 * become a ledger event is preserved in the diagnostics spool with raw content
 * fields reduced to byte counts and digests.
 */

const INTAKE_FORMAT = "harnery-v3-hook-intake" as const;
const INTAKE_VERSION = 1 as const;
const PARTIAL_SUFFIX = ".partial";
const PARTIAL_LIVE_MS = 60_000;
const HOOK_SIGNALS: ReadonlySet<string> = new Set([
  "session-start",
  "session-end",
  "user-prompt-submit",
  "after-agent-response",
  "stop",
  "stop-failure",
  "pre-tool-use",
  "post-tool-use",
  "post-tool-use-failure",
  "permission-request",
  "sub-agent-start",
  "sub-agent-stop",
  "pre-compact",
  "post-compact",
]);
const DIAGNOSTIC_METADATA_KEYS = new Set([
  "adapter",
  "signal",
  "mode",
  "state",
  "reason",
  "code",
  "instance_id",
  "producer_id",
  "build_id",
  "platform",
  "bridge",
  "session_hash",
  "event_id",
  "span_id",
  "generation_id",
  "turn_id",
  "tool_name",
  "outcome",
  "sequence",
  "expected",
  "actual",
  "thread_id_present",
  "wslenv_present",
  "wslenv_names",
  "identity_recovery_source",
]);

export interface HookIntakeRecordV3 {
  format: typeof INTAKE_FORMAT;
  format_version: typeof INTAKE_VERSION;
  mode: EventV3WriteMode;
  signal: HookSignalV3;
  payload: ParsedPayload;
  adapter: EventAdapterIdV3;
  instance_id: `inst_${string}`;
  run_id?: `run_${string}`;
  workflow_id?: `wf_${string}`;
  workflow_agent_id?: string;
  producer_id: `prd_${string}`;
  build_id: `build_${string}`;
  platform: "linux" | "windows" | "macos" | "unknown";
  bridge?: "codex-wsl";
  adapterVersion?: string;
  harnessVersion?: string;
  monotonic_ns?: string;
  observed_at?: string;
  hook_name?: string;
  hook_duration_ms?: number;
  stop_remediation?: boolean;
  turn_ritual?: TurnRitualEvidenceV3;
  delegated_child?: {
    generation_id: `gen_${string}`;
    parent_generation_id: `gen_${string}`;
    delegation_id: `del_${string}`;
    caused_by_event_id: `evt_${string}`;
  };
}

export interface HookIntakeGroupV3 {
  adapter: EventAdapterIdV3;
  session_hash: `hid_${string}`;
  directory: string;
}

function intakeRoot(coordRoot: string): string {
  return join(resolve(coordRoot), EVENT_V3_LEDGER_RELATIVE_ROOT, "intake", "hook");
}

function diagnosticsRoot(coordRoot: string): string {
  return join(resolve(coordRoot), EVENT_V3_LEDGER_RELATIVE_ROOT, "diagnostics");
}

export function hookIntakeGroupDirV3(
  coordRoot: string,
  adapter: EventAdapterIdV3,
  sessionHash: `hid_${string}`,
): string {
  return join(intakeRoot(coordRoot), adapter, sessionHash);
}

/** Lexicographically ordered filename that preserves per-process append order. */
function intakeOrderKey(): string {
  return [
    String(Date.now()).padStart(15, "0"),
    process.hrtime.bigint().toString().padStart(20, "0"),
    String(process.pid),
    randomUUID(),
  ].join("-");
}

function ensureOwnerOnlyDirectory(path: string): void {
  mkdirSync(path, { recursive: true, mode: stateDirMode() });
  chmodSync(path, stateDirMode());
}

function writeOwnerOnlyFileDurably(path: string, contents: string): void {
  writeOwnerOnlyFile(path, contents);
  fsyncParentDirectory(path);
}

/** The file's bytes are synced; its name is durable once its directory is. */
function writeOwnerOnlyFile(path: string, contents: string): void {
  let fd: number | undefined;
  try {
    fd = openSync(path, "wx", stateFileMode());
    writeFileSync(fd, contents, "utf8");
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export function appendHookIntakeRecordV3(
  coordRoot: string,
  sessionHash: `hid_${string}`,
  record: HookIntakeRecordV3,
): string {
  const directory = hookIntakeGroupDirV3(coordRoot, record.adapter, sessionHash);
  ensureOwnerOnlyDirectory(join(intakeRoot(coordRoot), record.adapter));
  ensureOwnerOnlyDirectory(directory);
  const path = join(directory, `${intakeOrderKey()}.json`);
  const contents = `${JSON.stringify(record)}\n`;
  try {
    publishIntakeRecord(path, contents);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    // An epoch replacement moved the queue away under this write. The same
    // path now belongs to the successor, which carries queued signals forward.
    ensureOwnerOnlyDirectory(join(intakeRoot(coordRoot), record.adapter));
    ensureOwnerOnlyDirectory(directory);
    rmSync(`${path}${PARTIAL_SUFFIX}`, { force: true });
    if (!existsSync(path)) publishIntakeRecord(path, contents);
  }
  return path;
}

/**
 * Another process may be draining this directory now. Publish by rename so it
 * never reads a half-written record and discards the signal.
 */
function publishIntakeRecord(path: string, contents: string): void {
  const partial = `${path}${PARTIAL_SUFFIX}`;
  writeOwnerOnlyFile(partial, contents);
  renameSync(partial, path);
  fsyncParentDirectory(path);
}

/**
 * Move every hook signal still queued in a just-archived epoch into its
 * successor's queue, keeping file names and therefore append order. The queue
 * holds signals that never became events, so leaving them in the archive would
 * lose them and keep their raw payloads for as long as the archive lives.
 *
 * The epoch replacement calls this under its leases, before the successor has
 * a genesis. No hook can drain the successor until then, so a carried signal
 * always precedes the ones its session sends to the new epoch. The caller
 * confirms both epochs share a privacy key epoch: the session hash in the path
 * is derived from it.
 *
 * A session that already ended keeps only what a queued restart opens. The
 * successor holds no state for it, so any other late signal would reopen it.
 * Those signals stay in the archive, where maintenance removes them.
 */
export function carryHookIntakeV3(archivedEpochDir: string, coordRoot: string): number {
  const from = join(resolve(archivedEpochDir), "intake", "hook");
  if (!existsSync(from)) return 0;
  const to = intakeRoot(coordRoot);
  let carried = 0;
  let leftBehind = false;
  for (const group of intakeGroupsUnder(from)) {
    let names = readdirSync(group.directory)
      .filter((name) => name.endsWith(".json") || livePartial(join(group.directory, name)))
      .sort();
    if (sessionEndedIn(archivedEpochDir, group)) {
      const restart = names.findIndex(
        (name) => readHookIntakeRecordV3(join(group.directory, name))?.signal === "session-start",
      );
      names = restart === -1 ? [] : names.slice(restart);
      leftBehind = true;
    }
    if (names.length === 0) continue;
    const target = hookIntakeGroupDirV3(coordRoot, group.adapter, group.session_hash);
    ensureOwnerOnlyDirectory(join(to, group.adapter));
    ensureOwnerOnlyDirectory(target);
    for (const name of names) {
      try {
        renameSync(join(group.directory, name), join(target, name));
      } catch (error) {
        // Its writer published or removed it between the listing and the move.
        if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
        throw error;
      }
      if (name.endsWith(".json")) carried += 1;
    }
    fsyncParentDirectory(join(target, names[0]!));
  }
  if (!leftBehind) {
    rmSync(join(resolve(archivedEpochDir), "intake"), { recursive: true, force: true });
  }
  return carried;
}

function sessionEndedIn(epochDir: string, group: HookIntakeGroupV3): boolean {
  const state = join(
    resolve(epochDir),
    "private-producers",
    group.adapter,
    `${group.session_hash}.json`,
  );
  try {
    return (JSON.parse(readFileSync(state, "utf8")) as { terminal?: unknown }).terminal === true;
  } catch {
    return false;
  }
}

/** A record some process is still writing, as opposed to one a crash left behind. */
function livePartial(path: string): boolean {
  if (!path.endsWith(PARTIAL_SUFFIX)) return false;
  try {
    return Date.now() - statSync(path).mtimeMs < PARTIAL_LIVE_MS;
  } catch {
    return false;
  }
}

export function listHookIntakeGroupsV3(coordRoot: string): HookIntakeGroupV3[] {
  return intakeGroupsUnder(intakeRoot(coordRoot));
}

function intakeGroupsUnder(root: string): HookIntakeGroupV3[] {
  if (!existsSync(root)) return [];
  const groups: HookIntakeGroupV3[] = [];
  for (const adapter of EVENT_ADAPTER_IDS_V3) {
    const adapterDir = join(root, adapter);
    if (!existsSync(adapterDir)) continue;
    const metadata = lstatSync(adapterDir);
    if (!metadata.isDirectory() || metadata.isSymbolicLink()) {
      throw new Error("V3 intake directory is unsafe");
    }
    for (const name of readdirSync(adapterDir).filter((entry) =>
      /^hid_[a-f0-9]{64}$/.test(entry),
    )) {
      groups.push({
        adapter,
        session_hash: name as `hid_${string}`,
        directory: join(adapterDir, name),
      });
    }
  }
  return groups;
}

/**
 * The queued records' paths in append order. A record can hold megabytes of
 * tool output, so callers that count or walk the queue do not parse it all.
 */
export function listHookIntakePathsV3(directory: string): string[] {
  if (!existsSync(directory)) return [];
  const metadata = lstatSync(directory);
  if (!metadata.isDirectory() || metadata.isSymbolicLink()) {
    throw new Error("V3 intake directory is unsafe");
  }
  return readdirSync(directory)
    .filter((entry) => entry.endsWith(".json"))
    .sort()
    .map((name) => join(directory, name));
}

export function removeIntakeRecordV3(path: string): void {
  // Epoch rotation moves the complete intake tree into the archive, so both
  // the record and its directory can disappear at any point here.
  rmSync(path, { force: true });
  try {
    fsyncParentDirectory(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

/** Undefined when the file is unreadable or fails shape validation. */
export function readHookIntakeRecordV3(path: string): HookIntakeRecordV3 | undefined {
  let parsed: unknown;
  try {
    const metadata = lstatSync(path);
    if (!metadata.isFile() || metadata.isSymbolicLink()) return undefined;
    if (stateModeTooOpen(metadata.mode)) return undefined;
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
  const record = parsed as HookIntakeRecordV3;
  if (
    record.format !== INTAKE_FORMAT ||
    record.format_version !== INTAKE_VERSION ||
    !["candidate", "active"].includes(record.mode) ||
    !HOOK_SIGNALS.has(record.signal) ||
    !record.payload ||
    typeof record.payload !== "object" ||
    !(EVENT_ADAPTER_IDS_V3 as readonly string[]).includes(record.adapter) ||
    !/^inst_[a-zA-Z0-9._-]{1,128}$/.test(record.instance_id) ||
    (record.run_id !== undefined && !/^run_[a-zA-Z0-9._-]{1,128}$/.test(record.run_id)) ||
    (record.workflow_id !== undefined && !/^wf_[a-zA-Z0-9._-]{1,128}$/.test(record.workflow_id)) ||
    (record.workflow_agent_id !== undefined && typeof record.workflow_agent_id !== "string") ||
    !/^prd_[a-zA-Z0-9._-]{1,64}$/.test(record.producer_id) ||
    !/^build_[a-zA-Z0-9._-]{1,127}$/.test(record.build_id) ||
    !["linux", "windows", "macos", "unknown"].includes(record.platform) ||
    (record.bridge !== undefined && record.bridge !== "codex-wsl") ||
    (record.monotonic_ns !== undefined && !/^\d+$/.test(record.monotonic_ns)) ||
    (record.observed_at !== undefined && !Number.isFinite(Date.parse(record.observed_at))) ||
    (record.hook_name !== undefined &&
      !/^[a-zA-Z0-9][a-zA-Z0-9._:/+-]{0,127}$/.test(record.hook_name)) ||
    (record.hook_duration_ms !== undefined &&
      (!Number.isSafeInteger(record.hook_duration_ms) || record.hook_duration_ms < 0)) ||
    (record.stop_remediation !== undefined && typeof record.stop_remediation !== "boolean") ||
    !validDelegatedChild(record.delegated_child) ||
    !validTurnRitual(record.turn_ritual)
  ) {
    return undefined;
  }
  return record;
}

function validDelegatedChild(value: HookIntakeRecordV3["delegated_child"]): boolean {
  if (value === undefined) return true;
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  return (
    /^gen_[0-9a-f-]{36}$/.test(value.generation_id) &&
    /^gen_[0-9a-f-]{36}$/.test(value.parent_generation_id) &&
    /^del_[0-9a-f-]{36}$/.test(value.delegation_id) &&
    /^evt_[0-9a-f-]{36}$/.test(value.caused_by_event_id)
  );
}

function validTurnRitual(value: TurnRitualEvidenceV3 | undefined): boolean {
  if (value === undefined) return true;
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const keys = Object.keys(value)
    .filter((key) => key !== "session_name_unavailable_reason")
    .sort();
  if (
    keys.join(",") !==
    "session_name_present,session_name_required,status_box_present,status_box_present_strict"
  ) {
    return false;
  }
  return (
    keys.every((key) => typeof value[key as keyof TurnRitualEvidenceV3] === "boolean") &&
    (value.session_name_unavailable_reason === undefined ||
      [
        "missing_transcript",
        "transcript_not_ready",
        "transcript_parse_error",
        "observation_error",
      ].includes(value.session_name_unavailable_reason))
  );
}

/**
 * Preserve a signal that could not become a ledger event. Raw content fields
 * are reduced to byte counts and digests so the diagnostics spool never holds
 * prompt, tool input, or tool output bodies (invariant: delivered evidence is
 * never silently destroyed, and never re-exposed either).
 *
 * Identical emissions are bounded per (category, reason, instance) key and
 * UTC day: past the loose-exemplar limit the emission is coalesced into the
 * key's summary file. Returns the path of the durable record either way (the
 * loose file when admitted, the summary file when coalesced); `undefined`
 * means nothing durable was written. The gate is fail-open, so a mitigation
 * failure still produces the loose file.
 */
export function writeProducerDiagnosticV3(
  coordRoot: string,
  category: string,
  record: Record<string, unknown>,
): string | undefined {
  try {
    const safeCategory = category.replace(/[^a-z0-9_-]/gi, "_").slice(0, 64);
    const redacted = redactDiagnosticRecord(record);
    const { content_fingerprint: fingerprint, ...metadata } = redacted;
    const decision = gateProducerDiagnosticV3(coordRoot, {
      category: safeCategory,
      reason: typeof record.reason === "string" ? record.reason : undefined,
      instanceId: typeof record.instance_id === "string" ? record.instance_id : undefined,
      fingerprint: fingerprint as DiagnosticContentFingerprint,
      metadata: metadata as Record<string, string | number | boolean | null>,
    });
    if (!decision.admit) return decision.summary_path;
    const root = diagnosticsRoot(coordRoot);
    ensureOwnerOnlyDirectory(root);
    const path = join(
      root,
      `${safeCategory}-${intakeOrderKey()}${decision.loose_name_suffix}.json`,
    );
    const contents = `${JSON.stringify({
      recorded_at: new Date().toISOString(),
      category: safeCategory,
      ...redacted,
    })}\n`;
    writeOwnerOnlyFileDurably(path, contents);
    return path;
  } catch {
    // Diagnostics are best-effort; they must never break the producer path.
    return undefined;
  }
}

function redactDiagnosticRecord(record: Record<string, unknown>): Record<string, unknown> {
  const metadata: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) {
    if (!DIAGNOSTIC_METADATA_KEYS.has(key)) continue;
    if (
      typeof value === "string" ||
      typeof value === "number" ||
      typeof value === "boolean" ||
      value === null
    ) {
      metadata[key] = value;
    }
  }
  return { ...metadata, content_fingerprint: contentDigest(record) };
}

function contentDigest(value: unknown): { bytes: number; sha256: string } {
  const serialized = typeof value === "string" ? value : (JSON.stringify(value) ?? "");
  return {
    bytes: Buffer.byteLength(serialized, "utf8"),
    sha256: createHash("sha256").update(serialized).digest("hex"),
  };
}
