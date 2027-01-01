import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { hostname } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { processMayBeAlive } from "../../../lib/process-alive.ts";
import { fsyncParentDirectory } from "../../storage/durable-record.ts";
import { stateDirMode, stateFileMode } from "../../storage/modes.ts";
import { acquireNoClobberLease, readOwner } from "../../storage/no-clobber-lease.ts";
import { currentThreadId } from "../../storage/thread-identity.ts";
import { eventV3ArchivesRoot } from "./archive-retention.ts";
import { canonicalJsonV3, sha256V3 } from "./canonical.ts";
import {
  ADAPTER_CAPABILITY_PROFILES_V3,
  approvedCapabilityProfileDigestsV3,
} from "./capabilities.ts";
import {
  type ActivationManifestV3,
  buildActivationManifestV3,
  buildCandidateGenesisManifestV3,
  type CandidateGenesisManifestV3,
  EVENT_V3_ACTIVATION_MANIFEST,
  EVENT_V3_GENESIS_MANIFEST,
  type EventV3ControlState,
  eventV3ControlSchemaRefreshableV3,
  eventV3EpochNewerThanRuntimeV3,
  liveGenesisIdV3,
  readEventV3ControlState,
} from "./control.ts";
import { repairEventV3ControlPair } from "./control-writer.ts";
import { loadOrCreateFingerprintKeyStoreV3 } from "./fingerprint-keys.ts";
import { EVENT_V3_SCHEMA_DIGEST } from "./generated.ts";
import { carryHookIntakeV3, writeProducerDiagnosticV3 } from "./producers/intake.ts";
import {
  type ReanchorArchivedHookProducersV3Input,
  type ReopenedSessionV3,
  reanchorArchivedHookProducersV3,
} from "./producers/recorder.ts";
import { EVENT_V3_LEDGER_RELATIVE_ROOT } from "./reader.ts";
import { carryReadyEventHistoryV3 } from "./ready-history.ts";
import { resolveEventLedgerRotateActiveBytesV3 } from "./rotation-config.ts";
import { currentHarneryRuntimeBuild, liveEventV3BuildId, livePlatformV3 } from "./runtime-build.ts";
import { eventV3PrivateLeasePathsV3 } from "./thread-leases.ts";
import {
  commitEventHeldLeasesV3,
  drainReadyEventsHeldLeaseV3,
  withEventV3LedgerLease,
  withEventV3PublicationLease,
} from "./writer.ts";

export interface InitializeEventLedgerV3Input {
  coordRoot: string;
  harneryBuild: string;
  hostBuild: string;
  configDigest: `sha256:${string}`;
  approvalRecordId: string;
  /**
   * Why this initializer may replace the epoch that is present. Unset, it
   * replaces only an epoch whose genesis precedes a breaking schema change (or
   * an unbound ledger directory), on the same terms as an automatic cutover.
   */
  replacement?: EventV3EpochReplacementV3;
  /**
   * Activate a candidate epoch that was already created for this root.
   *
   * Unset, this activates a candidate that carries this initializer's producer
   * identity and refuses every other one. Creation and activation are one
   * locked step here, so such a candidate is the residue of a crash or a
   * failed activation, never work in progress; a candidate from another
   * producer is a deliberate cutover state. Set it explicitly to force either
   * answer.
   */
  resumeCandidate?: boolean;
  now?: () => Date;
  /** Sessions an automatic replacement reopens; every live one unless narrowed. */
  reanchor?: ReanchorArchivedHookProducersV3Input["scope"];
  /** Observe the replacement steps; tests use it to interleave another writer. */
  onStep?: (step: EventV3EpochReplacementStepV3) => void;
}

/**
 * A point in an epoch replacement. `replacement_decided` comes after the
 * decision under the bootstrap lease and before the publication and append
 * leases are taken, the window in which another writer may still append.
 * `epoch_archived` and `genesis_published` come under those leases, before the
 * new epoch holds its genesis event.
 */
export type EventV3EpochReplacementStepV3 =
  | "replacement_decided"
  | "epoch_archived"
  | "genesis_published";

/** Why an initializer may replace the epoch present. */
export type EventV3EpochReplacementV3 =
  | EventV3AutomaticEpochReplacementV3
  | EventV3ApprovedEpochReplacementV3;

/**
 * A replacement no operator approved for this epoch: a runtime refresh, a size
 * rotation, or `init` refreshing a runtime profile. `replaces` names the
 * control states the caller decided to replace. It is asked under the
 * bootstrap lease and again under the publication and append leases, the last
 * point before any epoch bytes move, from a control read that sees every row
 * appended until then. An automatic replacement never archives an epoch this
 * runtime cannot serve, an unknown schema above all, other than one whose
 * genesis precedes a breaking change: it refuses with nothing archived,
 * nothing published and the control pair unchanged.
 */
export interface EventV3AutomaticEpochReplacementV3 {
  kind: "automatic";
  cause: "runtime_refresh" | "size_rotation" | "init_refresh";
  replaces: (control: EventV3ControlState) => boolean;
}

/**
 * An operator's explicit, approved command: `ledger-v3 initialize
 * --force-new-epoch --yes` or `ledger-v3 recover`. The only replacement that
 * may archive an epoch this runtime cannot serve. `replaces`, when given, must
 * still hold under the publication and append leases.
 */
export interface EventV3ApprovedEpochReplacementV3 {
  kind: "approved";
  command: "initialize_force_new_epoch" | "recover";
  replaces?: (control: EventV3ControlState) => boolean;
}

/** The refusal of a replacement the epoch present no longer permits. */
export class EventV3EpochNotReplacedError extends Error {
  constructor(
    readonly reason: string,
    readonly control: EventV3ControlState,
  ) {
    super(`event_v3_epoch_not_replaced:${reason}`);
    this.name = "EventV3EpochNotReplacedError";
  }
}

export interface InitializeEventLedgerV3Result {
  state: "active";
  initialized: boolean;
  archived_epoch?: string;
  /** Live sessions an automatic replacement moved into the new epoch. */
  reopened_sessions?: ReopenedSessionV3[];
  control: Extract<EventV3ControlState, { state: "active" }>;
}

export interface RefreshIncompatibleEventLedgerV3Result {
  state: "current" | "refreshed";
  archived_epoch?: string;
  reopened_sessions?: ReopenedSessionV3[];
  control: Extract<EventV3ControlState, { state: "active" }>;
}

/**
 * The control producer every epoch created by this initializer carries.
 *
 * It separates a stranded epoch from a deliberate one. A candidate minted here
 * was always meant to be activated in the same locked step, so finishing it is
 * a repair. A candidate published by any other producer (an operator cutover or
 * rollback rehearsal) is a state someone chose, and automatic activation would
 * overrule them.
 */
const BOOTSTRAP_CONTROL_PRODUCER_ID = "prd_harnery-init" as const;

const BOOTSTRAP_LEASE_RETRIES = 12;
const BOOTSTRAP_LEASE_RETRY_MS = 25;
const BOOTSTRAP_LEASE_STALE_MS = 10_000;
const bootstrapSleepCell = new Int32Array(new SharedArrayBuffer(4));

/**
 * Ensure programmatic Harnery entry points have the same universal V3
 * boundary as `harn init`. Only a genuinely absent control pair is created.
 * An epoch a crashed or failed replacement left half made is finished, as the
 * live route does, for producers that never resolve that route. A deliberate
 * candidate and damaged or incompatible state still fail closed.
 */
export function ensureEventLedgerV3(
  coordRoot: string,
  approvalRecordId = "harnery-runtime-v3-universal",
): Extract<EventV3ControlState, { state: "active" }> {
  const root = resolve(coordRoot);
  let current = readEventV3ControlState(root);
  if (current.state === "repairable") current = repairEventV3ControlPair(root);
  if (current.state === "candidate") {
    current = repairStrandedEventLedgerV3Candidate(root).control;
  }
  if (current.state === "active") return current;
  if (current.state !== "closed") {
    throw new Error(`event_v3_control_unavailable:${current.state}`);
  }
  const configPath = join(root, ".harnery", "config.jsonc");
  return initializeEventLedgerV3({
    coordRoot: root,
    harneryBuild: repositoryBuild(rootOfHarnery()),
    hostBuild: repositoryBuild(root),
    configDigest: sha256V3(existsSync(configPath) ? readFileSync(configPath) : Buffer.from("{}\n")),
    approvalRecordId,
  }).control;
}

/**
 * Ensure a root has one current V3 epoch. An incompatible or explicitly
 * replaced epoch is moved intact to the V3 archive before the new control
 * pair is published. No historical ledger bytes are rewritten or deleted.
 */
export function initializeEventLedgerV3(
  input: InitializeEventLedgerV3Input,
): InitializeEventLedgerV3Result {
  return withBootstrapLease(input.coordRoot, () => initializeEventLedgerV3Locked(input));
}

/**
 * Replace only a runtime-incompatible epoch that the current code can name
 * exactly. Corruption and ambiguous control failures remain closed for the
 * explicit recovery command.
 */
export function refreshIncompatibleEventLedgerV3(
  coordRoot: string,
  options: Pick<InitializeEventLedgerV3Input, "onStep"> = {},
): RefreshIncompatibleEventLedgerV3Result {
  const root = resolve(coordRoot);
  return withBootstrapLease(root, () => {
    const current = readEventV3ControlState(root);
    if (current.state === "active" && runtimeCapabilityProfileCurrent(current)) {
      return { state: "current", control: current };
    }
    if (!runtimeRefreshable(current)) {
      throw new Error(`event_v3_runtime_refresh_refused:${controlStateLabel(current)}`);
    }
    const configPath = join(root, ".harnery", "config.jsonc");
    let initialized: InitializeEventLedgerV3Result;
    try {
      initialized = initializeEventLedgerV3Locked({
        coordRoot: root,
        harneryBuild: currentHarneryRuntimeBuild(),
        hostBuild: repositoryBuild(root),
        configDigest: sha256V3(
          existsSync(configPath) ? readFileSync(configPath) : Buffer.from("{}\n"),
        ),
        approvalRecordId: "harnery-runtime-v3-auto-refresh",
        replacement: { kind: "automatic", cause: "runtime_refresh", replaces: runtimeRefreshable },
        ...(options.onStep ? { onStep: options.onStep } : {}),
      });
    } catch (error) {
      if (error instanceof EventV3EpochNotReplacedError) {
        throw new Error(`event_v3_runtime_refresh_refused:${controlStateLabel(error.control)}`);
      }
      throw error;
    }
    return {
      state: "refreshed",
      ...(initialized.archived_epoch ? { archived_epoch: initialized.archived_epoch } : {}),
      ...(initialized.reopened_sessions
        ? { reopened_sessions: initialized.reopened_sessions }
        : {}),
      control: initialized.control,
    };
  });
}

const SETTLE_POLL_MS = 25;

/**
 * Read the control state, waiting up to `waitMs` while another live holder of
 * the bootstrap lease replaces the epoch. The files move one at a time, so a
 * read that overlaps them can find no epoch, half of one, or the activation of
 * the old epoch beside the ledger of the new one. The same state with nobody
 * replacing it is a real fault and is returned as it is.
 */
export function readSettledEventV3ControlStateV3(
  coordRoot: string,
  waitMs: number,
): EventV3ControlState {
  const root = resolve(coordRoot);
  let control = readEventV3ControlState(root);
  const deadline = Date.now() + waitMs;
  while (mayBeHalfReplaced(control)) {
    // A replacement that overlaps the read holds the lease at one end of it,
    // or has finished in between and left another genesis.
    const genesisId = liveGenesisIdV3(root);
    const replacing = bootstrapLeaseHeldElsewhere(root);
    control = readEventV3ControlState(root);
    if (!replacing && !bootstrapLeaseHeldElsewhere(root) && liveGenesisIdV3(root) === genesisId) {
      return control;
    }
    if (Date.now() >= deadline) return control;
    if (mayBeHalfReplaced(control)) Atomics.wait(bootstrapSleepCell, 0, 0, SETTLE_POLL_MS);
  }
  return control;
}

/** False for a state that no moment of a replacement can look like, or that a refresh handles. */
function mayBeHalfReplaced(control: EventV3ControlState): boolean {
  if (control.state === "active") return false;
  if (control.state === "candidate") return strandedBootstrapCandidate(control);
  return !eventV3ControlSchemaRefreshableV3(control) && !eventV3EpochNewerThanRuntimeV3(control);
}

/** Whether a live holder other than this thread, which cannot wait for itself, has the lease. */
function bootstrapLeaseHeldElsewhere(root: string): boolean {
  try {
    const { owner } = readOwner(join(eventV3PrivateLeasePathsV3(root).bootstrap, "current"));
    if (owner.host !== hostname()) return Date.parse(owner.expires_at) > Date.now();
    if (owner.pid === process.pid) return (owner.thread_id ?? 0) !== currentThreadId;
    return processMayBeAlive(owner.pid);
  } catch (error) {
    // No lease, or an unreadable record. Windows refuses a read while the
    // holder removes the record, which means a holder was there.
    const code = (error as NodeJS.ErrnoException).code;
    return code === "EPERM" || code === "EACCES" || code === "EBUSY";
  }
}

export interface RepairStrandedEventLedgerV3CandidateResult {
  state: "repaired" | "not_stranded" | "unavailable";
  reason?: string;
  control: EventV3ControlState;
}

/** The approval record every automatic stranded-candidate repair is bound to. */
export const EVENT_V3_STRANDED_CANDIDATE_APPROVAL_RECORD_ID =
  "harnery-runtime-v3-stranded-candidate" as const;

/**
 * Complete an epoch that was created but never activated.
 *
 * This initializer creates a candidate and activates it inside one lease, so a
 * candidate carrying its producer identity is residue: some process published
 * the genesis and died or failed before publishing the activation, and every
 * hook afterwards served that half-built epoch with a candidate-only write
 * gate. Finishing it is a repair, not a decision, and it is exactly as safe as
 * the creation it completes: the same lease serializes it, the activation is
 * derived from the immutable candidate packet, and no ledger row is edited or
 * synthesized.
 *
 * A candidate from any other producer is a deliberate cutover state and is
 * left untouched. A live bootstrap lease makes this a no-op rather than a
 * failure, so the next boundary retries.
 */
export function repairStrandedEventLedgerV3Candidate(
  coordRoot: string,
): RepairStrandedEventLedgerV3CandidateResult {
  const root = resolve(coordRoot);
  const observed = readEventV3ControlState(root);
  const deliberateCandidate = observed.state === "candidate";
  if (!strandedBootstrapCandidate(observed)) {
    return {
      state: "not_stranded",
      control: observed,
      ...(deliberateCandidate ? { reason: "candidate_not_bootstrap_created" } : {}),
    };
  }
  try {
    return withBootstrapLease(root, () => {
      const current = readEventV3ControlState(root);
      if (!strandedBootstrapCandidate(current)) return { state: "not_stranded", control: current };
      const activated = activateCandidateEpoch(
        root,
        current.genesis,
        EVENT_V3_STRANDED_CANDIDATE_APPROVAL_RECORD_ID,
      );
      return { state: "repaired", control: activated.control };
    });
  } catch (error) {
    return {
      state: "unavailable",
      reason: error instanceof Error ? error.message : String(error),
      control: observed,
    };
  }
}

function strandedBootstrapCandidate(
  control: EventV3ControlState,
): control is Extract<EventV3ControlState, { state: "candidate" }> {
  return (
    control.state === "candidate" &&
    control.genesis.event.producer.producer_id === BOOTSTRAP_CONTROL_PRODUCER_ID
  );
}

export interface RotateOversizedEventLedgerV3Result {
  state: "rotated" | "not_oversized" | "not_active" | "disabled" | "refused";
  /** Why a rotation decided on this epoch was refused under the append lease. */
  reason?: string;
  active_bytes: number;
  threshold_bytes: number;
  archived_epoch?: string;
  reopened_sessions?: ReopenedSessionV3[];
  control?: Extract<EventV3ControlState, { state: "active" }>;
}

/**
 * Archive a valid oversized epoch intact and start a fresh one.
 *
 * Every canonical read validates the complete epoch, and hook producers are
 * one-shot processes, so an unbounded active segment makes every hook's cold
 * read scale with all history. Rotation bounds that cost: the replaced epoch
 * (events, spool, producer states, manifests) moves whole into the V3
 * archive, live sessions re-onboard into the new epoch on their next signal,
 * and the writer's epoch fence keeps in-flight producers of the old epoch
 * from ever committing into the new one. A candidate epoch rotates on the same
 * terms as an active one: its control pair is valid, every reader still
 * validates all of its history, and refusing to bound it is how a stranded
 * epoch grew to 100 MB. Integrity failures stay closed for the explicit
 * recovery command. The threshold comes from the isolated Event V3 config
 * resolver unless the caller pins one; a non-positive threshold disables
 * rotation.
 */
export function rotateOversizedEventLedgerV3(
  coordRoot: string,
  options: {
    thresholdBytes?: number;
    /** Sessions reopened at the boundary; every live one unless narrowed. */
    reanchor?: ReanchorArchivedHookProducersV3Input["scope"];
    /** Build of a bundled caller, which has no Harnery checkout or manifest to read. */
    harneryBuild?: string;
  } & Pick<InitializeEventLedgerV3Input, "onStep"> = {},
): RotateOversizedEventLedgerV3Result {
  const root = resolve(coordRoot);
  const threshold = options.thresholdBytes ?? resolveEventLedgerRotateActiveBytesV3(root);
  const activePath = join(root, EVENT_V3_LEDGER_RELATIVE_ROOT, "active.ndjson");
  const measure = () => {
    try {
      return statSync(activePath).size;
    } catch {
      return 0;
    }
  };
  if (threshold <= 0) {
    return { state: "disabled", active_bytes: measure(), threshold_bytes: threshold };
  }
  if (measure() < threshold) {
    return { state: "not_oversized", active_bytes: measure(), threshold_bytes: threshold };
  }
  return withBootstrapLease(root, () => {
    const activeBytes = measure();
    if (activeBytes < threshold) {
      return { state: "not_oversized", active_bytes: activeBytes, threshold_bytes: threshold };
    }
    const current = readEventV3ControlState(root);
    if (current.state !== "active" && current.state !== "candidate") {
      return { state: "not_active", active_bytes: activeBytes, threshold_bytes: threshold };
    }
    const configPath = join(root, ".harnery", "config.jsonc");
    const harneryBuild = options.harneryBuild ?? currentHarneryRuntimeBuild();
    let initialized: InitializeEventLedgerV3Result;
    try {
      initialized = initializeEventLedgerV3Locked({
        coordRoot: root,
        harneryBuild,
        hostBuild: repositoryBuild(root),
        configDigest: sha256V3(
          existsSync(configPath) ? readFileSync(configPath) : Buffer.from("{}\n"),
        ),
        approvalRecordId: "harnery-runtime-v3-size-rotation",
        replacement: {
          kind: "automatic",
          cause: "size_rotation",
          replaces: (control) => control.state === "active" || control.state === "candidate",
        },
        ...(options.reanchor ? { reanchor: options.reanchor } : {}),
        ...(options.onStep ? { onStep: options.onStep } : {}),
      });
    } catch (error) {
      if (!(error instanceof EventV3EpochNotReplacedError)) throw error;
      return {
        state: "refused",
        reason: error.reason,
        active_bytes: activeBytes,
        threshold_bytes: threshold,
      };
    }
    return {
      state: "rotated",
      active_bytes: activeBytes,
      threshold_bytes: threshold,
      ...(initialized.archived_epoch ? { archived_epoch: initialized.archived_epoch } : {}),
      ...(initialized.reopened_sessions
        ? { reopened_sessions: initialized.reopened_sessions }
        : {}),
      control: initialized.control,
    };
  });
}

function initializeEventLedgerV3Locked(
  input: InitializeEventLedgerV3Input,
): InitializeEventLedgerV3Result {
  const root = resolve(input.coordRoot);
  let current = readEventV3ControlState(root);
  const resumeCandidate = input.resumeCandidate ?? strandedBootstrapCandidate(current);
  if (resumeCandidate && current.state === "repairable") {
    current = repairEventV3ControlPair(root);
  }
  const replacement = input.replacement;
  const approved = replacement?.kind === "approved";
  // An epoch is present but cannot be served. Only the schema verdict the
  // routing boundary refreshes may replace it without an approved command;
  // every other reason (an unknown schema, a damaged ledger) needs the approved
  // replace or recover command, so no automatic path archives what it cannot read.
  if (!approved && automaticallyUnreplaceable(current)) {
    throw new EventV3EpochNotReplacedError(current.reason, current);
  }
  if (approved && replacement.replaces && !replacement.replaces(current)) {
    throw new EventV3EpochNotReplacedError(epochChangedReason(current), current);
  }
  const forceNewEpoch = approved || replacement?.replaces(current) === true;
  if (!forceNewEpoch && current.state === "active") {
    return { state: "active", initialized: false, control: current };
  }
  if (!forceNewEpoch && resumeCandidate && current.state === "candidate") {
    return activateCandidateEpoch(root, current.genesis, input.approvalRecordId);
  }
  if (!forceNewEpoch && current.state === "candidate") {
    throw new Error("event_v3_candidate_requires_explicit_activation_or_epoch_replacement");
  }
  // What must still hold under the publication and append leases. Another
  // writer may append until then, and the bootstrap lease does not exclude it.
  const decided = current;
  const refusal = (control: EventV3ControlState): string | undefined => {
    if (approved) {
      return replacement.replaces && !replacement.replaces(control)
        ? epochChangedReason(control)
        : undefined;
    }
    if (automaticallyUnreplaceable(control)) return control.reason;
    const stillDecided =
      sameEpoch(decided, control) &&
      (forceNewEpoch
        ? replacement?.replaces(control) === true
        : sameControlVerdict(decided, control));
    return stillDecided ? undefined : epochChangedReason(control);
  };

  const now = input.now ?? (() => new Date());
  const createdAt = now().toISOString();
  const keys = loadOrCreateFingerprintKeyStoreV3(root, now);
  const harneryBuild = safeBuild(input.harneryBuild);
  const hostBuild = safeBuild(input.hostBuild);
  const producerId = BOOTSTRAP_CONTROL_PRODUCER_ID;
  const bootId =
    `boot_${createHash("sha256").update(`${root}\0${createdAt}`).digest("hex")}` as const;
  const buildId = liveEventV3BuildId(harneryBuild);
  const rootId = `root_${createHash("sha256").update(root).digest("hex")}` as const;
  const instanceId =
    `inst_init_${createHash("sha256").update(`${root}\0${createdAt}`).digest("hex")}` as const;
  const candidate = buildCandidateGenesisManifestV3({
    profile: {
      initial_schema_digest: EVENT_V3_SCHEMA_DIGEST,
      contract_source_digest: EVENT_V3_SCHEMA_DIGEST,
      harnery_commit: harneryBuild,
      host_repository_commit: hostBuild,
      producer_build_ids: [buildId],
      adapter_capability_profile_digests: approvedCapabilityProfileDigestsV3(),
      config_digest: input.configDigest,
      canonicalizer_version: "harnery-jcs-nfc-v1",
      fingerprint_version: "hmac-sha256-v1",
      privacy_key_epoch: keys.active_epoch_id,
      candidate_created_at: createdAt,
    },
    root_id: rootId,
    instance_id: instanceId,
    producer: {
      producer_id: producerId,
      boot_id: bootId,
      sequence: 1,
      build_id: buildId,
      platform: livePlatformV3(),
    },
  });
  // Mint the complete control pair before any epoch bytes move. Every approval
  // and validation failure then happens while the current epoch is still
  // whole, so it can never leave a replaced epoch stranded in candidate state.
  const activation = buildActivationManifestV3(activationInput(candidate, input.approvalRecordId));

  input.onStep?.("replacement_decided");
  // The leases are held until the new epoch's genesis event is committed. Were
  // they released sooner, another writer could append the first row.
  const archivedEpoch = withEventV3PublicationLease(root, () =>
    withEventV3LedgerLease(root, {}, () => {
      const archived = archiveCurrentEpochHeldLeases(root, createdAt, refusal, {
        carryQueue: !(approved && replacement.command === "recover"),
        privacyKeyEpoch: keys.active_epoch_id,
      });
      input.onStep?.("epoch_archived");
      publishControlFile(join(root, EVENT_V3_GENESIS_MANIFEST), candidate);
      input.onStep?.("genesis_published");
      commitEventHeldLeasesV3(root, candidate.event);
      return archived;
    }),
  );
  let activated: InitializeEventLedgerV3Result;
  try {
    activated = completeCandidateActivation(root, activation);
  } catch (error) {
    // The epoch has already been replaced, so returning here would strand it.
    // Retry the completion inside the same lease and, failing that, name the
    // stranded epoch rather than reporting a successful initialization.
    activated = completeStrandedCandidateActivation(root, activation, error);
  }
  if (!archivedEpoch) return activated;
  return {
    ...activated,
    archived_epoch: archivedEpoch,
    // No operator chose this boundary, so it may not end anyone's session. An
    // approved replacement leaves them behind, as its documentation says.
    ...(approved
      ? {}
      : {
          reopened_sessions: reopenArchivedSessions(
            root,
            archivedEpoch,
            activated.control.state,
            buildId,
            input.reanchor,
          ),
        }),
  };
}

/**
 * Move the live sessions of a replaced epoch into the new one before control
 * returns. The new epoch is already serving, so a failure here leaves those
 * sessions to their next signal and never undoes the replacement.
 */
function reopenArchivedSessions(
  root: string,
  archivedEpoch: string,
  mode: "active",
  buildId: `build_${string}`,
  scope: ReanchorArchivedHookProducersV3Input["scope"],
): ReopenedSessionV3[] {
  try {
    return reanchorArchivedHookProducersV3({
      coordRoot: root,
      archivedEpoch,
      mode,
      build_id: buildId,
      platform: livePlatformV3(),
      scope,
    }).reopened;
  } catch (error) {
    writeProducerDiagnosticV3(root, "epoch_reanchor_failed", {
      error: error instanceof Error ? error.message : String(error),
    });
    return [];
  }
}

function completeStrandedCandidateActivation(
  root: string,
  activation: ActivationManifestV3,
  cause: unknown,
): InitializeEventLedgerV3Result {
  try {
    return completeCandidateActivation(root, activation);
  } catch {
    throw new Error(
      `event_v3_epoch_stranded_before_activation:${cause instanceof Error ? cause.message : String(cause)}`,
    );
  }
}

/** An invalid state no automatic path replaces: anything but the refreshable schema verdict. */
function automaticallyUnreplaceable(
  control: EventV3ControlState,
): control is Extract<EventV3ControlState, { state: "invalid" }> {
  return control.state === "invalid" && !eventV3ControlSchemaRefreshableV3(control);
}

/** The states a runtime refresh replaces: a breaking schema change or a stale capability profile. */
function runtimeRefreshable(control: EventV3ControlState): boolean {
  return (
    eventV3ControlSchemaRefreshableV3(control) ||
    ((control.state === "candidate" || control.state === "active") &&
      !runtimeCapabilityProfileCurrent(control))
  );
}

/** Same state and same reason. */
function sameControlVerdict(decided: EventV3ControlState, control: EventV3ControlState): boolean {
  return (
    decided.state === control.state &&
    ("reason" in decided ? decided.reason : undefined) ===
      ("reason" in control ? control.reason : undefined)
  );
}

/** False only when both states name a control pair and the pairs differ. */
function sameEpoch(decided: EventV3ControlState, control: EventV3ControlState): boolean {
  if (!("genesis" in decided) || !("genesis" in control)) return true;
  return decided.genesis.event.event_id === control.genesis.event.event_id;
}

function epochChangedReason(control: EventV3ControlState): string {
  return `epoch_changed_before_replacement:${controlStateLabel(control)}`;
}

function controlStateLabel(control: EventV3ControlState): string {
  return "reason" in control ? `${control.state}:${control.reason}` : control.state;
}

function runtimeCapabilityProfileCurrent(
  control: Extract<EventV3ControlState, { state: "candidate" | "active" }>,
): boolean {
  const expected = Object.values(ADAPTER_CAPABILITY_PROFILES_V3).map((profile) =>
    sha256V3(canonicalJsonV3(profile)),
  );
  const approved = control.genesis.profile.adapter_capability_profile_digests;
  const expectedDigests = new Set<string>(expected);
  return control.state === "candidate"
    ? approved.some((digest) => expectedDigests.has(digest))
    : expected.every((digest) => approved.includes(digest));
}

function withBootstrapLease<T>(coordRoot: string, operation: () => T): T {
  const root = resolve(coordRoot);
  const authority = createHash("sha256").update(root).digest("hex");
  let lease: ReturnType<typeof acquireNoClobberLease> | undefined;
  for (let attempt = 0; attempt < BOOTSTRAP_LEASE_RETRIES; attempt += 1) {
    try {
      lease = acquireNoClobberLease({
        path: eventV3PrivateLeasePathsV3(root).bootstrap,
        scope: "event-v3-bootstrap",
        authoritySha256: authority,
        staleAfterMs: BOOTSTRAP_LEASE_STALE_MS,
        validateStaleOwner: (owner) => owner.host === hostname() && !processMayBeAlive(owner.pid),
        recoverAbandonedOwnThread: true,
      });
      break;
    } catch (error) {
      if (attempt === BOOTSTRAP_LEASE_RETRIES - 1) throw error;
      Atomics.wait(bootstrapSleepCell, 0, 0, BOOTSTRAP_LEASE_RETRY_MS);
    }
  }
  if (!lease) throw new Error("event_v3_bootstrap_lease_busy");
  try {
    return operation();
  } finally {
    lease.release();
  }
}

function activateCandidateEpoch(
  root: string,
  candidate: CandidateGenesisManifestV3,
  approvalRecordId: string,
): InitializeEventLedgerV3Result {
  return completeCandidateActivation(
    root,
    buildActivationManifestV3(activationInput(candidate, approvalRecordId)),
  );
}

/** The activation packet one exact candidate deserves, derived and pure. */
function activationInput(candidate: CandidateGenesisManifestV3, approvalRecordId: string) {
  const producer = candidate.event.producer;
  return {
    candidate,
    approval_record_id: approvalRecordId,
    activation_approved_at: candidate.profile.candidate_created_at,
    producer: {
      producer_id: producer.producer_id as `prd_${string}`,
      boot_id: producer.boot_id as `boot_${string}`,
      sequence: producer.sequence + 1,
      build_id: producer.build_id as `build_${string}`,
      platform: producer.platform,
      ...(producer.bridge ? { bridge: producer.bridge } : {}),
    },
  };
}

/**
 * Bring a published candidate to active: append the pre-minted genesis event
 * if a crash left it missing, publish the activation manifest, then append its
 * pre-minted event. Every step is idempotent, so the caller may retry it, and
 * anything short of `active` throws with the state that blocked it.
 */
function completeCandidateActivation(
  root: string,
  activation: ActivationManifestV3,
): InitializeEventLedgerV3Result {
  const candidateState = repairEventV3ControlPair(root);
  if (candidateState.state !== "candidate") {
    throw new Error(`event_v3_candidate_initialization_failed:${candidateState.state}`);
  }
  publishControlFile(join(root, EVENT_V3_ACTIVATION_MANIFEST), activation);
  const active = repairEventV3ControlPair(root);
  if (active.state !== "active") {
    throw new Error(`event_v3_activation_failed:${active.state}`);
  }
  return { state: "active", initialized: true, control: active };
}

/**
 * Move the current epoch whole into the archive. The caller holds the
 * publication and append leases. `refusal` judges the control state read under
 * those leases, before any epoch bytes move: that read sees every row appended
 * until the leases were taken, from a witness only when it names the current
 * storage exactly and otherwise from a canonical read. A refusal leaves the
 * epoch, its queue and its control pair exactly as they were.
 *
 * `carryQueue` is off for a recovery: the ledger that failed cannot judge its
 * queued rows, and the recovery receipt binds the archive to the digest taken
 * before the move, so the queue is archived as it is. The same holds for hook
 * signals still in the intake queue.
 */
function archiveCurrentEpochHeldLeases(
  root: string,
  createdAt: string,
  refusal: (control: EventV3ControlState) => string | undefined,
  options: { carryQueue: boolean; privacyKeyEpoch: string },
): string | undefined {
  const current = join(root, EVENT_V3_LEDGER_RELATIVE_ROOT);
  if (!existsSync(current)) return undefined;
  const control = readEventV3ControlState(root);
  const refused = refusal(control);
  if (refused !== undefined) throw new EventV3EpochNotReplacedError(refused, control);
  if (control.state === "active" || control.state === "candidate") {
    drainReadyEventsHeldLeaseV3(root);
  }
  // An incompatible runtime cannot promote through the current authority.
  // Validate the original schema explicitly and carry its ready bytes into
  // its own historical file. A failed validation leaves this epoch in place.
  if (options.carryQueue) carryReadyEventHistoryV3(current);
  const archives = eventV3ArchivesRoot(root);
  mkdirSync(archives, { recursive: true, mode: stateDirMode() });
  const stamp = createdAt.replace(/[^0-9]/g, "");
  let target = join(archives, `epoch-${stamp}`);
  let suffix = 0;
  while (existsSync(target)) target = join(archives, `epoch-${stamp}-${++suffix}`);
  renameSync(current, target);
  fsyncParentDirectory(target);
  // Hook signals no producer has turned into events yet belong to the next
  // epoch. Their paths name sessions by a keyed hash, so they stay behind when
  // the key changed; archive maintenance removes them from there.
  if (
    options.carryQueue &&
    "genesis" in control &&
    control.genesis.profile.privacy_key_epoch === options.privacyKeyEpoch
  ) {
    carryHookIntakeV3(target, root);
  }
  return target;
}

function publishControlFile(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true, mode: stateDirMode() });
  const temp = `${path}.tmp.${process.pid}`;
  // A prior failed publish by this same pid would otherwise make every retry
  // fail on the exclusive create, which is exactly how one transient error
  // turns into a permanently stranded epoch.
  if (existsSync(temp)) unlinkSync(temp);
  const fd = openSync(temp, "wx", stateFileMode());
  try {
    writeFileSync(fd, `${canonicalJsonV3(value)}\n`, "utf8");
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  chmodSync(temp, stateFileMode());
  renameSync(temp, path);
  fsyncParentDirectory(path);
}

function safeBuild(value: string): string {
  const normalized = value.normalize("NFC").trim();
  if (/^[a-zA-Z0-9._-]{1,120}$/.test(normalized)) return normalized;
  return createHash("sha256")
    .update(normalized || "unknown")
    .digest("hex");
}

function rootOfHarnery(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
}

function repositoryBuild(root: string): string {
  const result = spawnSync("git", ["-C", root, "rev-parse", "HEAD"], {
    windowsHide: true,
    encoding: "utf8",
    timeout: 5000,
  });
  const commit = result.status === 0 ? result.stdout.trim() : "";
  if (/^[0-9a-f]{40,64}$/.test(commit)) return commit;
  return createHash("sha256").update(resolve(root)).digest("hex");
}
