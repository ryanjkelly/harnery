/**
 * Harnery config reader: the settings the coord/hook layer consults when it
 * can't see the consumer CLI's own process.
 *
 * Three layers, merged field by field, later layers winning:
 *   1. `~/.config/harnery/config.jsonc`: user-global base (optional)
 *   2. `<project-root>/.harnery/config.jsonc`: committed project settings
 *   3. `<project-root>/.harnery/config.local.jsonc`: this machine only, never
 *      committed (optional). It lets one machine lower a value the project
 *      sets, such as an admission capacity tuned for a larger box.
 *
 * Readers that guard committed output or a trust boundary (`pinnedBinName`,
 * hook command shapes, finalization roots, worker full access, storage
 * sharing, prompt providers, auto-update, doctor policy, dashboard start commands,
 * docket sharing, the presence publish check) read the project file
 * alone through `readProjectConfig`, so neither a user file nor a local file
 * can change them. `readAdmissionConfig` reads project plus local.
 *
 * Fields owned here: `binName` (host CLI name for agent-facing strings),
 * `timeZone` (zone for human-facing times and journal stamps),
 * `hooksSetupHint`, `hooks`, `agents`, `instructions`, `tools`, `workflow`, `skills`, `presence`, plus the tunable
 * `coord` (heartbeat freshness), `logs` (structured-log storage budgets),
 * `artifacts` (working-file retention),
 * `backup` (restic repo/password/prune policy), `computer` (opt-in desktop control), `autoUpdate` (activity-fired
 * project self-update), and `web` (dashboard port) sections. The `files` deny/override section
 * is parsed separately by `web/lib/files.ts`.
 *
 * Env vars and CLI flags override any config value per invocation (each accessor
 * documents its own precedence). Dependency-free (no jsonc npm dep) so it runs on
 * both Bun and Node, and so the ADR-009 vendored copies stay portable.
 */

import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import {
  CORNERS,
  type Corner,
  DEFAULT_PLACEMENT,
  type WindowPlacement,
} from "../lib/computer/placement.ts";
import { coordEnv } from "../lib/env.ts";
import { DEFAULT_WEB_PORT } from "../lib/local-file-url.ts";
import { AUTOUPDATE_DEFAULTS, type AutoUpdateConfig } from "./autoupdate/types.ts";
import { resolveEventLedgerRotateActiveBytesV3 } from "./events/v3/rotation-config.ts";
import {
  type EffectiveHelperLimit,
  effectiveHelperLimit,
  type HelperLimit,
  parseStoredHelperLimit,
} from "./helper-limit.ts";
import {
  type PromptContextConfig,
  parsePromptContextConfig,
} from "./hooks/prompt-context/contract.ts";
import { findCoordRoot } from "./hooks/resolve/coord-root.ts";
import { type Preferences, readPreferences } from "./preferences.ts";
import { SCHEDULE_READER_IDS, type ScheduleReaderId } from "./schedule/types.ts";

export { DEFAULT_WEB_PORT } from "../lib/local-file-url.ts";
export { DEFAULT_EVENT_LEDGER_ROTATE_ACTIVE_BYTES } from "./events/v3/rotation-config.ts";

/** The standalone CLI's bin name: the resolution floor when nothing else is set. */
export const DEFAULT_BIN_NAME = "harn";

/** Heartbeat-freshness default (seconds): the sweep window when nothing overrides it. */
export const DEFAULT_FRESHNESS_SECS = 600;

/** Keep a fresh host reminder bounded to one short prompt-context line. */
export const MAX_HOST_PROMPT_REMINDER_CHARS = 500;

export interface SessionFinalizationConfig {
  archiveGraceSeconds: number;
  idleObserveSeconds: number;
  idleFinalizeSeconds: number;
  cascadeGraceSeconds: number;
  reconcileIntervalSeconds: number;
}

export const DEFAULT_SESSION_FINALIZATION_CONFIG: SessionFinalizationConfig = {
  archiveGraceSeconds: 600,
  idleObserveSeconds: 3 * 24 * 60 * 60,
  idleFinalizeSeconds: 7 * 24 * 60 * 60,
  cascadeGraceSeconds: 60 * 60,
  reconcileIntervalSeconds: 15 * 60,
};

export type AgentFinalizationDisposition = "git" | "output";

export interface AgentFinalizationRoot {
  path: string;
  disposition: AgentFinalizationDisposition;
}

interface HarneryConfig {
  /** The reader selects its subscription only from the machine-local layer. */
  semantic?: { claudeConfigDir?: string; fallbackReaders?: string[] };
  /** Host CLI bin name, stamped by `harn init` for a consumer (e.g. "acme"). */
  binName?: string;
  /**
   * IANA time zone for human-facing times and new journal timestamps
   * (e.g. "Europe/Berlin"). Read via `resolveTimeZone()`; unset → system zone.
   */
  timeZone?: unknown;
  /**
   * Host-specific command that (re)installs the project's git hooks, surfaced
   * verbatim in the "commit guard not wired" nudge. Optional: harnery doesn't
   * own git-hook installation (each host wires its own pre-commit to invoke
   * `agent-coord verdict`), and the path/command is host-specific, so the host
   * declares it here (e.g. "scripts/setup-hooks.sh"). Unset → a generic hint.
   */
  hooksSetupHint?: string;
  /** Optional host prompt-context extension. Project config only. */
  hooks?: {
    promptContext?: unknown;
    /** Project-only opt-in; read via `codexWindowsBridgeConfig()`. */
    codexWindowsBridge?: unknown;
    /** Project-only opt-in; read via `portableHookCommands()`. */
    portableCommands?: unknown;
  };
  /**
   * Agent-ritual policy owned by the host project. Git finalization is opt-in:
   * standalone Harnery and embedding hosts keep the ordinary status ritual
   * unless the project deliberately requires the guarded check.
   */
  agents?: {
    requireGitFinalization?: boolean;
    finalizationRoots?: AgentFinalizationRoot[];
    /** Project-only; read via `agentsGitSyncCommand()`. */
    gitSyncCommand?: unknown;
    /** Project-only opt-in; read via `agentsGitSyncOnEndTurn()`. */
    gitSyncOnEndTurn?: unknown;
    /** Project-only, `"allow"` or `"deny"`; read via `agentsWorktreePolicy()`. */
    worktrees?: unknown;
    /** End-of-turn status style, `"box"` or `"plain"`; read via `resolveStatusStyle()`. */
    statusStyle?: unknown;
  };
  /** Dashboard start policy; serving deny/allow rules remain in the web layer. */
  files?: {
    /** Project-only executable authority; read via `readViewerStartConfig()`. */
    start_command?: unknown;
    /** User < project < local wait bound; does not grant executable authority. */
    start_timeout_seconds?: unknown;
  };
  /** Project-only consent to publish decision text; read via `docketShareEnabled()`. */
  decision?: { share?: unknown };
  /** Project-only consent to publish agent messages and journal entries; read via `feedShareEnabled()`. */
  feed?: { share?: unknown };
  /** Admission resource defaults and the heavy-command guard. Project config only. */
  admission?: unknown;
  /** Host-owned agent instruction settings. */
  instructions?: {
    hostAddendumFile?: unknown;
    promptReminder?: unknown;
    /** `false` stops the session-start refresh of Harnery-owned instructions. */
    autoRefresh?: unknown;
  };
  /**
   * Managed-tool provisioning consent. `{ ripgrep: { autoInstall: true } }`
   * lets `grep` download the pinned, checksum-verified ripgrep into the
   * harnery tools dir on first miss. Committed by a host repo once; absent →
   * a missing rg only produces a rate-limited install hint.
   */
  tools?: { ripgrep?: { autoInstall?: boolean } };
  /** `harn doctor` policy. Project config only; read via `doctorEnvironmentFindings()`. */
  doctor?: { environmentFindings?: unknown };
  /**
   * Workflow-engine defaults. `{ subscriptionOnly: true }` pins every
   * `workflow run` in this repo to subscription billing (API-key vars are
   * scrubbed from child envs) without anyone having to remember the flag.
   */
  workflow?: { subscriptionOnly?: boolean; workerFullAccess?: unknown };
  /**
   * Cross-machine presence (ADR 0016). `{ enabled: false }` opts a repo out of
   * the git-refs transport (publishing `refs/harnery/presence/<machine>` to
   * origin + fetching peers'). Default is ON when an origin remote exists —
   * the zero-config story — and every operation is fail-silent.
   *
   * `relay` (optional) is the live upgrade: a wss:// URL of a presence relay
   * (the reference public one is wss://relay.harnery.com; self-hosters run
   * `harn relay serve` or deploy relay/worker/ to their own Cloudflare
   * account). When set, hooks keep a per-machine daemon connected to the
   * relay for seconds-latency presence; the git-refs transport stays on as
   * the floor. Unset → git-refs only.
   *
   * `publishCheck` (project only, ADR 0286) is a host-supplied argv that must
   * accept every outbound presence, mail, docket and feed payload before it
   * is published; read via `readPublishCheckConfig()`.
   *
   * `allowPublicOrigin` (project only, ADR 0314) shares presence even when
   * anyone can read the origin, or when Harnery cannot tell.
   */
  presence?: {
    enabled?: boolean;
    relay?: string;
    remote_detail?: unknown;
    publishCheck?: unknown;
    publishCheckTimeoutMs?: unknown;
    allowPublicOrigin?: unknown;
  };
  /**
   * Coord-layer tunables. `freshness_seconds` is the heartbeat age above which
   * the sweeper prunes an agent (default 600). Read via `coordFreshnessSeconds()`.
   */
  coord?: {
    freshness_seconds?: number;
    run_quality?: unknown;
    finalization?: {
      archive_grace_seconds?: number;
      idle_observe_seconds?: number;
      idle_finalize_seconds?: number;
      cascade_grace_seconds?: number;
      reconcile_interval_seconds?: number;
    };
  };
  /** Strictly validated structured-log storage overrides. */
  logs?: { storage?: unknown };
  /**
   * Universal event-ledger V3 tunables. `rotate_active_bytes` is the active
   * segment size at which the epoch is archived and replaced automatically
   * (default 32 MiB; `0` disables rotation). Read via
   * `eventLedgerRotateActiveBytes()`.
   */
  events?: {
    rotate_active_bytes?: number;
    archive_max_bytes?: number;
    archive_max_age_days?: number;
    archive_keep_min?: number;
    archive_auto_clean?: boolean;
  };
  /**
   * Who can use this project's `.harnery/` state. `private` (the default) keeps every state
   * directory 0700 and every state file 0600, owned by whoever wrote it. `group` makes them 0770 and
   * 0660 so several Unix users who share the project directory's group can coordinate in one
   * project. It never grants access to other users. The project directory must be setgid to that
   * group so new state inherits it. Read via `storageSharing()`.
   */
  storage?: {
    sharing?: "private" | "group";
  };
  /**
   * Managed working-artifact defaults. `default_retention_days` is the
   * create-time TTL when the caller does not pass `artifacts create --days`.
   */
  /** Local server registry (`servers` command, `harnery/core/servers`). */
  servers?: {
    /** Inclusive port range per server type, e.g. `"preview": [3100, 3199]`. */
    port_ranges?: Record<string, unknown>;
    idle_hours?: number;
    owner_stale_hours?: number;
  };
  artifacts?: {
    default_retention_days?: number;
    auto_clean?: boolean;
    max_bytes?: number;
    max_unit_bytes?: number;
    idle_grace_hours?: number;
    hold_days?: number;
    max_held_bytes?: number;
    min_free_bytes?: number;
  };
  /**
   * Page review packs. `auto_clean` lets `qa-run` and `review-pack create`
   * delete expired packs in the artifact store before they start. Read via
   * `reviewPackAutoCleanEnabled()`; ships off.
   */
  review_pack?: {
    auto_clean?: boolean;
  };
  /**
   * `harn backup` (restic) defaults. Read via `backupConfig()`.
   */
  backup?: {
    repo?: string;
    password_file?: string;
    include?: string[];
    exclude?: string[];
    max_bytes?: number;
    schedule?: {
      if_stale?: string;
      tags?: string[];
    };
    keep_daily?: number;
    keep_weekly?: number;
    keep_monthly?: number;
  };
  /** Standalone dashboard defaults. */
  web?: { port?: number; bind?: string };
  /**
   * The project's default helper limit, keyed by adapter id: the most
   * expensive model and highest effort a helper agent may use. A person's own
   * choice, kept outside the project, wins in both directions. Read via
   * `resolveHelperLimit()`.
   */
  helpers?: Record<string, { max_model?: string; max_effort?: string }>;
  /**
   * Opt-in desktop control (`computer` command, ADRs 0228 and 0230). Inert
   * unless `mode` (or the older `enabled: true`) turns it on. Project config
   * only; a person's own mode lives in `computer.json`. Read via
   * `readComputerConfig()`.
   */
  computer?: {
    mode?: ComputerMode;
    enabled?: boolean;
    /** Default desktop driver for `computer call`, `tools` and `describe` (ADR 0231). */
    driver?: string;
    grant_minutes?: number;
    idle_seconds?: number;
    wait_seconds?: number;
    /**
     * How long the person's keyboard and mouse must have been quiet before a
     * foreground action is sent, in seconds (ADR 0248). 0 turns the wait off.
     */
    foreground_quiet_seconds?: number;
    /** How long `computer call` waits for that quiet period before refusing, in seconds. */
    foreground_wait_seconds?: number;
    /**
     * Whether each person may let agents sign in to websites for them, in
     * their own browser through their password manager's extension. Off
     * unless true; even then each person turns it on for themselves
     * (`computer sign-in on`).
     */
    sign_in?: boolean;
    /**
     * Whether each person may let agents attach to their running browser and
     * work in its tabs through the driver's browser tools (ADR 0249). Off
     * unless true; even then each person turns it on for themselves
     * (`computer browser-attach on`).
     */
    browser_attach?: boolean;
    /**
     * Where an agent's own windows go (ADR 0251): the project default, under
     * each person's own choice from `computer.json`.
     */
    agent_window?: AgentWindowSettings;
  };
  /**
   * Activity-fired project self-update (ADR 0229). Inert unless `enabled` is
   * true. Project config only; read via `readAutoUpdateConfig()`.
   */
  autoUpdate?: {
    enabled?: boolean;
    checkMinutes?: number;
    steps?: unknown;
    dailySteps?: unknown;
    watch?: unknown;
    timeoutMinutes?: number;
    cleanup?: boolean;
  };
  /**
   * Schedule list settings. `disabledReaders` names readers the operator
   * switched off (every reader runs by default). Any layer may switch one
   * off; read via `scheduleConfig()`.
   */
  schedule?: {
    disabledReaders?: unknown;
  };
  [k: string]: unknown;
}

/** Strip `//` and `/* *​/` comments from JSONC, ignoring comment-like runs inside strings. */
export function stripJsonComments(input: string): string {
  let out = "";
  let i = 0;
  let inString = false;
  while (i < input.length) {
    const ch = input[i];
    if (inString) {
      out += ch;
      if (ch === "\\" && i + 1 < input.length) {
        out += input[i + 1];
        i += 2;
        continue;
      }
      if (ch === '"') inString = false;
      i++;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      i++;
      continue;
    }
    if (ch === "/" && input[i + 1] === "/") {
      while (i < input.length && input[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && input[i + 1] === "*") {
      i += 2;
      while (i < input.length && !(input[i] === "*" && input[i + 1] === "/")) i++;
      i += 2;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

/**
 * The user-global config file, the lower-precedence base under the project file.
 * Honors `XDG_CONFIG_HOME` (falling back to `~/.config`) per the XDG base-dir spec.
 */
function userConfigPath(): string {
  const xdg = process.env.XDG_CONFIG_HOME;
  const base = xdg?.trim() ? xdg : join(homedir(), ".config");
  return join(base, "harnery", "config.jsonc");
}

/** The machine-local override file for `root`: never committed, top precedence. */
export function localConfigPath(root: string): string {
  return join(root, ".harnery", "config.local.jsonc");
}

/**
 * How recently a file may have changed before its stat signature is distrusted.
 * Two writes inside one filesystem timestamp tick (often under a millisecond
 * apart on Windows) can leave the same mtime, ctime and size, so a cache keyed
 * on them would keep the first content. Git treats such "racily clean" entries
 * the same way. Two seconds also covers filesystems with coarse timestamps.
 */
const RACY_SIGNATURE_MS = 2_000;
let racySignatures = 0;

/** Stat signature, or null when the file can't be stat'd (missing). */
function statSignature(p: string): string | null {
  try {
    const stat = statSync(p);
    return `${stat.mtimeMs}:${stat.ctimeMs}:${stat.size}`;
  } catch {
    return null;
  }
}

/**
 * Like `statSignature`, but a file changed within `RACY_SIGNATURE_MS` gets a
 * signature no cache entry can match, so its content is read again.
 */
function cacheSignature(p: string): string | null {
  try {
    const stat = statSync(p);
    if (Math.abs(Date.now() - stat.mtimeMs) < RACY_SIGNATURE_MS) {
      return `racy:${++racySignatures}`;
    }
    return `${stat.mtimeMs}:${stat.ctimeMs}:${stat.size}`;
  } catch {
    return null;
  }
}

// Cache raw layers too: project-only and validated per-layer readers must not
// reparse files or inherit values across their authority boundary.
const configFileCache = new Map<string, { signature: string | null; cfg: HarneryConfig }>();

/** Parse one JSONC config file, cached by stat signature; missing/unparseable → `{}`. */
function parseConfigFile(p: string): HarneryConfig {
  const signature = cacheSignature(p);
  const cached = configFileCache.get(p);
  if (cached && cached.signature === signature) return cached.cfg;
  let cfg: HarneryConfig = {};
  try {
    const parsed = JSON.parse(stripJsonComments(readFileSync(p, "utf8"))) as HarneryConfig | null;
    if (parsed && typeof parsed === "object") cfg = parsed;
  } catch {
    /* missing or unparseable → defaults (files-section resolver fails loud; the rest is non-critical) */
  }
  // A dashboard process may inspect many projects; keep the raw-layer cache bounded.
  if (configFileCache.size >= 64) configFileCache.delete(configFileCache.keys().next().value!);
  configFileCache.set(p, { signature, cfg });
  return cfg;
}

export interface CoordRunQualityConfigSource {
  value: unknown;
  invalid: boolean;
  /** Stable digest seed that contains no config values when parsing failed. */
  digest_seed: unknown;
}

export interface LogStorageConfigLayerSource {
  layer: "user" | "project";
  value: unknown;
  invalid: boolean;
  /** Stable file signature for bounded diagnostics without retaining values. */
  signature: string | null;
}

export interface LogStorageConfigSource {
  layers: readonly [LogStorageConfigLayerSource, LogStorageConfigLayerSource];
}

/**
 * Raw user and project `logs.storage` layers with their origin intact.
 *
 * Storage retention validates these as one fail-closed unit. It cannot use the
 * ordinary merged reader because commands must explain whether each effective
 * scalar came from a user class, user family, project class, or project family.
 */
export function logStorageConfigSource(root: string): LogStorageConfigSource {
  const projectPath = join(root, ".harnery", "config.jsonc");
  const user = parseConfigLayer(userConfigPath());
  const project = parseConfigLayer(projectPath);
  // Storage retention explains each value's origin across exactly two layers,
  // so it does not read the machine-local file.
  const layer = (source: ReturnType<typeof parseConfigLayer>): LogStorageConfigLayerSource => ({
    layer: source.path_kind === "user" ? "user" : "project",
    value: source.config.logs?.storage,
    invalid: source.invalid,
    signature: source.signature,
  });
  return {
    layers: [layer(user), layer(project)],
  };
}

/**
 * Effective user-plus-project `coord.run_quality` value with parse diagnostics.
 * The ordinary config reader stays fail-soft; this one lets the guard visibly
 * disable itself rather than silently substituting defaults for malformed JSONC.
 */
export function coordRunQualityConfigSource(root: string): CoordRunQualityConfigSource {
  const projectPath = join(root, ".harnery", "config.jsonc");
  const userPath = userConfigPath();
  const layers = [userPath, projectPath, localConfigPath(root)].map((path) =>
    parseConfigLayer(path),
  );
  const invalid = layers.filter((layer) => layer.invalid);
  if (invalid.length > 0) {
    return {
      value: undefined,
      invalid: true,
      digest_seed: invalid.map((layer) => ({
        path_kind: layer.path_kind,
        signature: layer.signature,
      })),
    };
  }
  const merged = mergeConfig(mergeConfig(layers[0]!.config, layers[1]!.config), layers[2]!.config);
  return {
    value: merged.coord?.run_quality,
    invalid: false,
    digest_seed: merged.coord?.run_quality,
  };
}

function parseConfigLayer(path: string): {
  config: HarneryConfig;
  invalid: boolean;
  path_kind: "user" | "project" | "local";
  signature: string | null;
} {
  const pathKind =
    path === userConfigPath() ? "user" : path.endsWith("config.local.jsonc") ? "local" : "project";
  const signature = statSignature(path);
  if (signature === null) return { config: {}, invalid: false, path_kind: pathKind, signature };
  try {
    const value = JSON.parse(stripJsonComments(readFileSync(path, "utf8"))) as unknown;
    if (isPlainObject(value)) {
      return { config: value as HarneryConfig, invalid: false, path_kind: pathKind, signature };
    }
  } catch {
    // The guard reports one bounded health event for this file signature.
  }
  return { config: {}, invalid: true, path_kind: pathKind, signature };
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/**
 * Deep-merge `override` onto `base` (override wins), recursing into plain
 * objects only so a project that sets just `web.port` doesn't wipe a
 * user-global `web.bind`. Arrays + scalars replace wholesale.
 */
function mergeConfig(base: HarneryConfig, override: HarneryConfig): HarneryConfig {
  const out: Record<string, unknown> = { ...base };
  for (const [k, v] of Object.entries(override)) {
    const prev = out[k];
    out[k] = isPlainObject(prev) && isPlainObject(v) ? mergeConfig(prev, v) : v;
  }
  return out as HarneryConfig;
}

// Stat-signature-keyed per-process cache (all three layers): a stat is cheap, a parse on every render isn't.
let cache: {
  root: string;
  userPath: string;
  projSignature: string | null;
  userSignature: string | null;
  localSignature: string | null;
  cfg: HarneryConfig;
} | null = null;

/**
 * The effective config for `root`: user-global (`~/.config/harnery/config.jsonc`)
 * as the base, the project file (`<root>/.harnery/config.jsonc`) on top, and
 * the machine-local file (`<root>/.harnery/config.local.jsonc`) on top of
 * that. Later layers win field by field.
 */
function readConfig(root: string): HarneryConfig {
  const projPath = join(root, ".harnery", "config.jsonc");
  const userPath = userConfigPath();
  const localPath = localConfigPath(root);
  const projSignature = cacheSignature(projPath);
  const userSignature = cacheSignature(userPath);
  const localSignature = cacheSignature(localPath);
  if (
    cache &&
    cache.root === root &&
    cache.userPath === userPath &&
    cache.projSignature === projSignature &&
    cache.userSignature === userSignature &&
    cache.localSignature === localSignature
  ) {
    return cache.cfg;
  }
  const user = userSignature === null ? {} : parseConfigFile(userPath);
  const project = projSignature === null ? {} : parseConfigFile(projPath);
  const local = localSignature === null ? {} : parseConfigFile(localPath);
  const cfg = mergeConfig(mergeConfig(user, project), local);
  cache = { root, userPath, projSignature, userSignature, localSignature, cfg };
  return cfg;
}

/**
 * The machine-local override file alone, or `{}` when it is absent or
 * unparseable. `harn doctor` uses it to name the keys a machine overrides.
 */
export function readLocalConfig(root: string): HarneryConfig {
  return parseConfigFile(localConfigPath(root));
}

/** Whether a machine-local override file exists for `root`, even an unparseable one. */
export function localConfigExists(root: string): boolean {
  return statSignature(localConfigPath(root)) !== null;
}

/**
 * Project plus machine-local, without the user-global base. For settings that
 * describe the machine a project runs on (admission slots): the project sets
 * the default and one machine may lower it, but a user-global file written for
 * another project must not reach in.
 */
function readProjectAndLocalConfig(root: string): HarneryConfig {
  return mergeConfig(readProjectConfig(root), readLocalConfig(root));
}

/**
 * The PROJECT config file only: no user-global or machine-local merge.
 * `pinnedBinName` uses this so neither a user-global nor a local `binName` can
 * masquerade as a deliberate project pin (the pin guards committed, public
 * surfaces; see `pinnedBinName`). Every other trust-boundary or
 * committed-output reader uses it for the same reason.
 */
function readProjectConfig(root: string): HarneryConfig {
  return parseConfigFile(join(root, ".harnery", "config.jsonc"));
}

/**
 * Resolve the host CLI's bin name for user-facing strings. Precedence:
 *   1. `HARNERY_BIN` env (explicit per-process override)
 *   2. `.harnery/config.jsonc` `binName` (stamped by `harn init`)
 *   3. `"harn"` (standalone default)
 *
 * `coordRoot` is resolved via `findCoordRoot()` when not passed.
 */
export function resolveBinName(coordRoot?: string | null): string {
  const env = coordEnv("BIN");
  if (env?.trim()) return env.trim();
  const root = coordRoot ?? findCoordRoot();
  if (root) {
    const binName = readConfig(root).binName;
    if (typeof binName === "string" && binName.trim()) return binName.trim();
  }
  return DEFAULT_BIN_NAME;
}

/**
 * The binName explicitly pinned in `<projectRoot>/.harnery/config.jsonc`, or
 * null when absent. Unlike `resolveBinName()` this ignores `HARNERY_BIN` and
 * never falls back to the default — it answers "did someone deliberately pin
 * a name for THIS project?". `init` uses it so a re-run from a different host
 * CLI can't silently re-stamp its own name over a committed pin (the harnery
 * repo itself pins `"harn"` while living embedded in a host monorepo whose
 * CLI would otherwise stamp the host's name into public, committed surfaces).
 */
export function pinnedBinName(projectRoot: string): string | null {
  const binName = readProjectConfig(projectRoot).binName;
  return typeof binName === "string" && binName.trim() ? binName.trim() : null;
}

/** The last-resort zone when neither settings nor the system name one. */
export const DEFAULT_TIME_ZONE = "UTC";

/** Where `resolveTimeZone()` found its answer. */
export type TimeZoneSource = "env" | "local" | "project" | "user" | "system" | "default";

/** An explicit setting that names no zone this runtime knows. */
export interface InvalidTimeZoneSetting {
  source: "env" | "local" | "project" | "user";
  value: string;
}

export interface TimeZoneResolution {
  /** Canonical IANA name (or "UTC") the runtime will use. */
  zone: string;
  source: TimeZoneSource;
  /** Explicit settings skipped because they were invalid, highest precedence first. */
  invalid: InvalidTimeZoneSetting[];
}

/**
 * The canonical name for `zone`, or null when this runtime's Intl data does
 * not know it. Canonicalizing means `europe/berlin` resolves to
 * `Europe/Berlin`, so every writer stamps the same spelling.
 */
export function canonicalTimeZone(zone: string): string | null {
  const trimmed = zone.trim();
  if (!trimmed) return null;
  try {
    return new Intl.DateTimeFormat("en-US", { timeZone: trimmed }).resolvedOptions().timeZone;
  } catch {
    return null;
  }
}

function systemTimeZone(): string | null {
  try {
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    return typeof zone === "string" ? canonicalTimeZone(zone) : null;
  } catch {
    return null;
  }
}

/**
 * Resolve the time zone with its source and any skipped invalid settings.
 * Precedence:
 *   1. `HARNERY_TIME_ZONE` env
 *   2. machine-local `.harnery/config.local.jsonc` `timeZone`
 *   3. project `.harnery/config.jsonc` `timeZone`
 *   4. user-global `~/.config/harnery/config.jsonc` `timeZone`
 *   5. the system zone (Intl)
 *   6. `"UTC"`
 *
 * An invalid explicit setting falls through to the next source; the caller
 * decides whether that is a warning (runtime) or an error (`doctor`).
 */
export function inspectTimeZone(coordRoot?: string | null): TimeZoneResolution {
  const invalid: InvalidTimeZoneSetting[] = [];
  const consider = (
    source: InvalidTimeZoneSetting["source"],
    value: unknown,
  ): TimeZoneResolution | null => {
    if (value === undefined || value === null) return null;
    if (typeof value === "string" && !value.trim()) return null;
    const zone = typeof value === "string" ? canonicalTimeZone(value) : null;
    if (zone) return { zone, source, invalid };
    invalid.push({ source, value: typeof value === "string" ? value : JSON.stringify(value) });
    return null;
  };
  const fromEnv = consider("env", coordEnv("TIME_ZONE"));
  if (fromEnv) return fromEnv;
  const root = coordRoot ?? findCoordRoot();
  if (root) {
    const fromLocal = consider("local", readLocalConfig(root).timeZone);
    if (fromLocal) return fromLocal;
    const fromProject = consider("project", readProjectConfig(root).timeZone);
    if (fromProject) return fromProject;
  }
  const userPath = userConfigPath();
  if (statSignature(userPath) !== null) {
    const fromUser = consider("user", parseConfigFile(userPath).timeZone);
    if (fromUser) return fromUser;
  }
  const system = systemTimeZone();
  if (system) return { zone: system, source: "system", invalid };
  return { zone: DEFAULT_TIME_ZONE, source: "default", invalid };
}

const warnedTimeZoneSettings = new Set<string>();

/**
 * The time zone for human-facing times and new journal timestamps. Never
 * throws: an invalid explicit setting is skipped with one stderr warning per
 * process, because hooks and status output must not fail over a typo.
 * `harn doctor` reports the same setting as a failure.
 */
export function resolveTimeZone(coordRoot?: string | null): string {
  const resolution = inspectTimeZone(coordRoot);
  for (const bad of resolution.invalid) {
    const key = `${bad.source}:${bad.value}`;
    if (warnedTimeZoneSettings.has(key)) continue;
    warnedTimeZoneSettings.add(key);
    try {
      process.stderr.write(
        `harnery: ignoring invalid time zone ${JSON.stringify(bad.value)} from ${timeZoneSourceLabel(bad.source)}; ` +
          `using ${resolution.zone} (${timeZoneSourceLabel(resolution.source)})\n`,
      );
    } catch {
      // A closed stderr must not turn a warning into a failure.
    }
  }
  return resolution.zone;
}

/** Plain-language name of a time zone source, for warnings and doctor output. */
export function timeZoneSourceLabel(source: TimeZoneSource): string {
  switch (source) {
    case "env":
      return "HARNERY_TIME_ZONE";
    case "local":
      return "local .harnery/config.local.jsonc timeZone";
    case "project":
      return "project .harnery/config.jsonc timeZone";
    case "user":
      return "user config timeZone";
    case "system":
      return "system zone";
    default:
      return "default";
  }
}

/**
 * The host's git-hook (re)install command, for the "commit guard not wired"
 * nudge. Returns the configured `hooksSetupHint` (e.g. "scripts/setup-hooks.sh")
 * or null when unset — callers fall back to a generic, host-agnostic message.
 * `coordRoot` is resolved via `findCoordRoot()` when not passed.
 */
export function resolveHooksSetupHint(coordRoot?: string | null): string | null {
  const root = coordRoot ?? findCoordRoot();
  if (!root) return null;
  const hint = readConfig(root).hooksSetupHint;
  return typeof hint === "string" && hint.trim() ? hint.trim() : null;
}

/**
 * One project-owned reminder that a supported prompt hook can place immediately
 * before a model response. The value is deliberately project-only: host policy
 * must not follow the user-global config into unrelated repositories. It is
 * emitted directly from config and never copied into coordination state.
 *
 * The reminder must be one non-empty line of at most 500 characters. Invalid
 * values fail closed to no reminder so a malformed optional setting cannot
 * break the prompt hook.
 */
/** A plain Windows command name, so it is safe to splice into a PowerShell hook command. */
const CODEX_WINDOWS_BRIDGE_ENTRY_POINT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export interface CodexWindowsBridgeConfig {
  /** Command name Windows-native Codex hooks hand off to, or null when not opted in. */
  entryPoint: string | null;
  /** Why the configured value was ignored, when it was. */
  error: string | null;
}

/**
 * Per-project opt-in that routes Windows-native Codex hooks through a resident
 * WSL bridge (ADR 0197). Read from the project config only: the value is
 * written into the committed `.codex/hooks.json`, so a user-level setting
 * would make `init` output differ between machines. An invalid value is
 * ignored and reported rather than spliced into a shell command.
 */
export function codexWindowsBridgeConfig(projectRoot: string): CodexWindowsBridgeConfig {
  const raw = readProjectConfig(projectRoot).hooks?.codexWindowsBridge;
  if (raw === undefined) return { entryPoint: null, error: null };
  const entryPoint = isPlainObject(raw) ? raw.entryPoint : undefined;
  if (typeof entryPoint !== "string") {
    return {
      entryPoint: null,
      error: "hooks.codexWindowsBridge.entryPoint must be a command name",
    };
  }
  if (!CODEX_WINDOWS_BRIDGE_ENTRY_POINT.test(entryPoint)) {
    return {
      entryPoint: null,
      error: `hooks.codexWindowsBridge.entryPoint ${JSON.stringify(entryPoint)} is not a plain command name`,
    };
  }
  return { entryPoint, error: null };
}

/**
 * Per-project opt-in that makes `init` write the same adapter hook commands on
 * every OS: `agent-hook` from PATH, plus a native Codex `commandWindows`. A
 * project that commits its settings files and is cloned on Windows and POSIX
 * needs it, because the default form depends on the OS that ran `init`. Read
 * from the project config only, for the same reason as the Windows bridge.
 * Anything but `true` keeps the default.
 */
export function portableHookCommands(projectRoot: string): boolean {
  return readProjectConfig(projectRoot).hooks?.portableCommands === true;
}

export function hostPromptReminder(coordRoot?: string | null): string | null {
  const root = coordRoot ?? findCoordRoot();
  if (!root) return null;
  const value = readProjectConfig(root).instructions?.promptReminder;
  if (typeof value !== "string") return null;
  const reminder = value.trim();
  if (!reminder || reminder.length > MAX_HOST_PROMPT_REMINDER_CHARS || /[\r\n]/.test(reminder)) {
    return null;
  }
  return reminder;
}

/**
 * Project-owned prompt-context provider settings. The user-global config is
 * ignored because one project's executable and data policy must not become a
 * default for another project. Invalid values fail closed to `null`; callers
 * treat that the same as a disabled provider and keep the prompt hook usable.
 */
export function hostPromptContextConfig(coordRoot?: string | null): PromptContextConfig | null {
  const root = coordRoot ?? findCoordRoot();
  if (!root) return null;
  return parsePromptContextConfig(readProjectConfig(root).hooks?.promptContext);
}

/**
 * Whether the host requires the guarded Git check at the end of tool-using
 * turns. Default false: Harnery exposes `agents status --end-turn` as a capability
 * but does not impose a commit-and-push policy on embedding projects.
 *
 * `.harnery/config.jsonc`:
 * `{ "agents": { "requireGitFinalization": true } }`
 *
 * `HARNERY_AGENTS_REQUIRE_GIT_FINALIZATION=1|0` overrides per process.
 */
export function agentsRequireGitFinalization(coordRoot?: string | null): boolean {
  const env = coordEnv("AGENTS_REQUIRE_GIT_FINALIZATION");
  if (env === "1") return true;
  if (env === "0") return false;
  const root = coordRoot ?? findCoordRoot();
  if (!root) return false;
  return readConfig(root).agents?.requireGitFinalization === true;
}

/**
 * Extra roots whose guarded writes have an explicit end-turn disposition.
 *
 * This trust boundary comes only from the project config. A user-global config
 * may tune ordinary behavior, but it cannot grant one project filesystem
 * authority outside its coordination root. Paths may be absolute or relative
 * to the coordination root. A leading `~/` expands to the current user's home,
 * and `{uid}` expands to the numeric process user ID (the entry is skipped on
 * Windows). Unknown tokens stay literal. Invalid entries are ignored here and
 * fail closed when the finalization policy validates them.
 */
export function agentsFinalizationRoots(coordRoot?: string | null): AgentFinalizationRoot[] {
  return inspectFinalizationRoots(coordRoot).roots;
}

/** Expand project-owned roots and report unknown tokens without granting them meaning. */
export function inspectFinalizationRoots(coordRoot?: string | null): {
  roots: AgentFinalizationRoot[];
  unknownTokens: string[];
} {
  const root = coordRoot ?? findCoordRoot();
  const roots: AgentFinalizationRoot[] = [];
  const unknownTokens = new Set<string>();
  if (!root) return { roots, unknownTokens: [] };
  const entries = readProjectConfig(root).agents?.finalizationRoots;
  if (!Array.isArray(entries)) return { roots, unknownTokens: [] };
  for (const entry of entries) {
    if (!entry || typeof entry !== "object") continue;
    let path = typeof entry.path === "string" ? entry.path.trim() : "";
    const disposition = entry.disposition;
    if (!path || (disposition !== "git" && disposition !== "output")) continue;
    for (const [token] of path.matchAll(/\{[^{}]*\}/g)) {
      if (token !== "{uid}") unknownTokens.add(token);
    }
    if (path.includes("{uid}")) {
      if (process.platform === "win32" || typeof process.getuid !== "function") continue;
      path = path.replaceAll("{uid}", String(process.getuid()));
    }
    if (path.startsWith("~/")) path = join(homedir(), path.slice(2));
    roots.push({ path, disposition });
  }
  return { roots, unknownTokens: [...unknownTokens] };
}

/**
 * The host's safe command for catching a checkout up with its upstream and
 * reconciling submodules, named in end-turn remediation when the shared
 * checkout is behind. Project config only, because agents are told to run it:
 * a user-global file cannot put a command into another project's prompts.
 *
 * `.harnery/config.jsonc`: `{ "agents": { "gitSyncCommand": "<command>" } }`
 */
export function agentsGitSyncCommand(coordRoot?: string | null): string | null {
  const root = coordRoot ?? findCoordRoot();
  if (!root) return null;
  const value = readProjectConfig(root).agents?.gitSyncCommand;
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed && !/[\r\n`]/.test(trimmed) ? trimmed : null;
}

/**
 * Project-only consent to automatic end-turn catch-up (ADR 0256).
 * Neither user-global nor machine-local config may enable command execution.
 * `HARNERY_AGENTS_GIT_SYNC_ON_END_TURN=1|0` overrides per process; the caller
 * still requires a project-owned `gitSyncCommand` before running anything.
 */
export function agentsGitSyncOnEndTurn(coordRoot: string): boolean {
  const env = coordEnv("AGENTS_GIT_SYNC_ON_END_TURN");
  if (env === "0") return false;
  if (env === "1") return true;
  return readProjectConfig(coordRoot).agents?.gitSyncOnEndTurn === true;
}

/**
 * Whether agent tool calls may create a Git worktree (ADR 0307). Default
 * `"allow"`: a project opts in to `"deny"`. Read only from the project file, because
 * how work reaches the main branch is a team decision.
 *
 * `.harnery/config.jsonc`: `{ "agents": { "worktrees": "deny" } }`
 *
 * `HARNERY_AGENTS_WORKTREES=allow|deny` overrides per process.
 */
export function agentsWorktreePolicy(coordRoot: string): "allow" | "deny" {
  const env = coordEnv("AGENTS_WORKTREES");
  if (env === "allow" || env === "deny") return env;
  return readProjectConfig(coordRoot).agents?.worktrees === "deny" ? "deny" : "allow";
}

export type StatusStyle = "box" | "plain";

export const STATUS_STYLES: readonly StatusStyle[] = ["box", "plain"];

export function parseStatusStyle(value: unknown): StatusStyle | null {
  return value === "box" || value === "plain" ? value : null;
}

/** Env, then valid local, project, user values; invalid values fall through (ADR 0259). */
export function resolveStatusStyle(root: string | null | undefined): StatusStyle {
  const env = parseStatusStyle(coordEnv("STATUS_STYLE")?.trim());
  if (env) return env;
  if (root) {
    const local = parseStatusStyle(readLocalConfig(root).agents?.statusStyle);
    if (local) return local;
    const project = parseStatusStyle(readProjectConfig(root).agents?.statusStyle);
    if (project) return project;
  }
  return parseStatusStyle(parseConfigFile(userConfigPath()).agents?.statusStyle) ?? "box";
}

/** Default bound on how long `files url` waits for a started dashboard. */
export const DEFAULT_VIEWER_START_TIMEOUT_SECONDS = 600;

export interface ViewerStartConfig {
  /** argv of the start command; run with the coord root as working directory. */
  command: string[];
  timeoutMs: number;
}

export class ViewerStartConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ViewerStartConfigError";
  }
}

/**
 * Project-only dashboard start command; timeout uses user < project < local.
 * Unreviewed files cannot name an executable, but may tune its wait bound.
 * Missing command returns null; an invalid effective value throws so a typo
 * is reported instead of silently disabling the start.
 */
export function readViewerStartConfig(coordRoot: string): ViewerStartConfig | null {
  const command = readProjectConfig(coordRoot).files?.start_command;
  if (command === undefined || command === null) return null;
  if (
    !Array.isArray(command) ||
    command.length === 0 ||
    !command.every((part) => typeof part === "string" && part.length > 0)
  ) {
    throw new ViewerStartConfigError(
      "files.start_command must be a non-empty array of non-empty strings",
    );
  }
  let timeout: unknown;
  for (const layer of [
    parseConfigFile(userConfigPath()),
    readProjectConfig(coordRoot),
    readLocalConfig(coordRoot),
  ]) {
    if (isPlainObject(layer.files) && layer.files.start_timeout_seconds !== undefined) {
      timeout = layer.files.start_timeout_seconds;
    }
  }
  let seconds = DEFAULT_VIEWER_START_TIMEOUT_SECONDS;
  if (timeout !== undefined) {
    if (!Number.isInteger(timeout) || (timeout as number) < 1 || (timeout as number) > 86_400) {
      throw new ViewerStartConfigError(
        "files.start_timeout_seconds must be an integer from 1 through 86400",
      );
    }
    seconds = timeout as number;
  }
  return { command: [...command] as string[], timeoutMs: seconds * 1000 };
}

/** The status command automatic prompts and Stop remediation should request. */
export function endOfTurnStatusCommand(coordRoot?: string | null): string {
  const root = coordRoot ?? findCoordRoot();
  const suffix = agentsRequireGitFinalization(root) ? " --end-turn" : "";
  return `${resolveBinName(root)} agents status${suffix}`;
}

/**
 * Whether the host project consented to automatic ripgrep provisioning:
 * `.harnery/config.jsonc` `{ "tools": { "ripgrep": { "autoInstall": true } } }`.
 * A repo commits that once and every clone self-heals on first `grep`; without
 * it, a missing rg only produces a rate-limited hint (`doctor --fix` installs
 * explicitly). `HARNERY_TOOLS_AUTOINSTALL=1|0` overrides per process.
 * `coordRoot` is resolved via `findCoordRoot()` when not passed.
 */
export function ripgrepAutoInstall(coordRoot?: string | null): boolean {
  const env = coordEnv("TOOLS_AUTOINSTALL");
  if (env === "1") return true;
  if (env === "0") return false;
  const root = coordRoot ?? findCoordRoot();
  if (!root) return false;
  return readConfig(root).tools?.ripgrep?.autoInstall === true;
}

/** How `harn doctor` treats a failing check whose scope is `environment`. */
export type DoctorEnvironmentFindings = "fail" | "report";

/**
 * Project opt-in for `harn doctor`: `"report"` keeps failing environment
 * checks in the report but exits 0 when nothing else fails. Read from the
 * project config only, so one machine's user file cannot relax every
 * project's doctor. Unset or invalid → `"fail"`; an invalid value is
 * returned in `error` so doctor can say it was ignored.
 */
export function doctorEnvironmentFindings(coordRoot?: string | null): {
  mode: DoctorEnvironmentFindings;
  error: string | null;
} {
  const root = coordRoot === undefined ? findCoordRoot() : coordRoot;
  if (!root) return { mode: "fail", error: null };
  const raw = readProjectConfig(root).doctor?.environmentFindings;
  if (raw === undefined) return { mode: "fail", error: null };
  if (raw === "fail" || raw === "report") return { mode: raw, error: null };
  return {
    mode: "fail",
    error: `doctor.environmentFindings ${JSON.stringify(raw)} is not "fail" or "report"`,
  };
}

/** Wait at the front of the queue while Linux memory pressure is high (PSI `full avg10`). */
export interface AdmissionPressureConfig {
  psi_full_avg10: number;
  max_wait_seconds: number;
}

/** Wait at the front of the queue while far more tasks want a processor than there are. */
export interface AdmissionCpuConfig {
  runnable_per_cpu: number;
  max_wait_seconds: number;
  release_per_cpu?: number;
  sustained_seconds?: number;
  settle_seconds?: number;
  rest_seconds?: number;
}

/** Per-resource defaults for `admission run`; command-line flags win. */
export interface AdmissionResourceConfig {
  capacity?: number;
  timeout_minutes?: number;
  defer_on_pressure?: AdmissionPressureConfig;
  defer_on_cpu?: AdmissionCpuConfig;
}

export interface AdmissionProjectConfig {
  resources: Record<string, AdmissionResourceConfig>;
  /** Present when the agent hook should wrap shell commands in a slot. */
  guard?: {
    /** Resource for heavy checks: type checks, full test suites, builds. */
    resource?: string;
    programs?: AdmissionGuardProgram[];
  };
}

/** A program the agent hook queues by the file name of its executable. */
export interface AdmissionGuardProgram {
  program: string;
  resource: string;
  /** Queue only a launch with at least one of these arguments. */
  args_any?: string[];
  /** Never queue a launch with one of these arguments. */
  args_none?: string[];
}

/**
 * Entries of `guard.programs`. One that is malformed, or whose resource is not
 * declared under `resources`, is dropped whole: ignoring only a bad filter
 * would queue launches the project meant to leave alone, and dropping the
 * resource on one machine has to switch its programs off there too.
 */
function readGuardPrograms(
  value: unknown,
  resources: Record<string, AdmissionResourceConfig>,
): AdmissionGuardProgram[] {
  if (!Array.isArray(value)) return [];
  const flags = (raw: unknown): boolean =>
    raw === undefined ||
    (Array.isArray(raw) && raw.length > 0 && raw.every((flag) => typeof flag === "string" && flag));
  return value.flatMap((raw) => {
    if (!raw || typeof raw !== "object") return [];
    const { program, resource, args_any, args_none } = raw as Record<string, unknown>;
    if (typeof program !== "string" || !program || /[\\/\s]/.test(program)) return [];
    if (typeof resource !== "string" || !Object.hasOwn(resources, resource)) return [];
    if (!flags(args_any) || !flags(args_none)) return [];
    return [
      {
        program,
        resource,
        ...(args_any ? { args_any: args_any as string[] } : {}),
        ...(args_none ? { args_none: args_none as string[] } : {}),
      },
    ];
  });
}

/** A number of seconds from 0 to `max`, where 0 is a meaningful setting; else undefined. */
function boundedSeconds(value: unknown, max: number): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= max
    ? value
    : undefined;
}

function positiveNumber(value: unknown, max: number): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 && value <= max
    ? value
    : undefined;
}

/**
 * `defer_on_cpu`, or nothing when a required value is missing or unusable. A
 * limit of 1 or less would hold jobs back on a machine that is merely busy, so
 * it is refused.
 */
function readCpuHold(value: unknown): Pick<AdmissionResourceConfig, "defer_on_cpu"> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const raw = value as Record<string, unknown>;
  const limit = positiveNumber(raw.runnable_per_cpu, 1_000);
  const maxWait = positiveNumber(raw.max_wait_seconds, 86_400);
  if (limit === undefined || limit <= 1 || maxWait === undefined) return {};
  const release = positiveNumber(raw.release_per_cpu, limit);
  const sustained = boundedSeconds(raw.sustained_seconds, 600);
  const settle = boundedSeconds(raw.settle_seconds, 600);
  const rest = boundedSeconds(raw.rest_seconds, 86_400);
  return {
    defer_on_cpu: {
      runnable_per_cpu: limit,
      max_wait_seconds: maxWait,
      ...(release !== undefined ? { release_per_cpu: release } : {}),
      ...(sustained !== undefined ? { sustained_seconds: sustained } : {}),
      ...(settle !== undefined ? { settle_seconds: settle } : {}),
      ...(rest !== undefined ? { rest_seconds: rest } : {}),
    },
  };
}

/**
 * Admission settings from `.harnery/config.jsonc`:
 *
 * ```jsonc
 * "admission": {
 *   "resources": {
 *     "build": {
 *       "capacity": 2,
 *       "timeout_minutes": 30,
 *       "defer_on_pressure": { "psi_full_avg10": 40, "max_wait_seconds": 300 },
 *       "defer_on_cpu": { "runnable_per_cpu": 1.75, "max_wait_seconds": 300 }
 *     }
 *   },
 *   "guard": {
 *     "resource": "build",
 *     "programs": [{ "program": "encoder", "resource": "build", "args_any": ["--batch"] }]
 *   }
 * }
 * ```
 *
 * Read from the project file with the machine-local file merged on top, so a
 * smaller machine can lower a capacity or drop a pressure rule the project
 * set for a larger one. The user-global file is ignored: one project's slot
 * policy must not leak into another. Malformed values are dropped one by one
 * rather than rejecting the whole block. Undefined when neither file declares
 * admission settings.
 */
export function readAdmissionConfig(coordRoot?: string | null): AdmissionProjectConfig | undefined {
  const root = coordRoot ?? findCoordRoot();
  if (!root) return undefined;
  const raw = readProjectAndLocalConfig(root).admission;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const record = raw as { resources?: unknown; guard?: unknown };
  const resources: Record<string, AdmissionResourceConfig> = {};
  if (
    record.resources &&
    typeof record.resources === "object" &&
    !Array.isArray(record.resources)
  ) {
    for (const [name, value] of Object.entries(record.resources as Record<string, unknown>)) {
      if (!value || typeof value !== "object" || Array.isArray(value)) continue;
      const entry = value as Record<string, unknown>;
      const capacity = positiveNumber(entry.capacity, 32);
      const timeout = positiveNumber(entry.timeout_minutes, 1440);
      const pressure = entry.defer_on_pressure as Record<string, unknown> | undefined;
      const threshold = positiveNumber(pressure?.psi_full_avg10, 100);
      const maxWait = positiveNumber(pressure?.max_wait_seconds, 86_400);
      resources[name] = {
        ...(capacity !== undefined && Number.isInteger(capacity) ? { capacity } : {}),
        ...(timeout !== undefined && Number.isInteger(timeout) ? { timeout_minutes: timeout } : {}),
        ...(threshold !== undefined && maxWait !== undefined
          ? { defer_on_pressure: { psi_full_avg10: threshold, max_wait_seconds: maxWait } }
          : {}),
        ...readCpuHold(entry.defer_on_cpu),
      };
    }
  }
  const guard = record.guard as { resource?: unknown; programs?: unknown } | undefined;
  const checks = typeof guard?.resource === "string" ? guard.resource : "";
  const programs = readGuardPrograms(guard?.programs, resources);
  return {
    resources,
    ...(checks || programs.length
      ? {
          guard: {
            ...(checks ? { resource: checks } : {}),
            ...(programs.length ? { programs } : {}),
          },
        }
      : {}),
  };
}

/** Effective `computer` settings; unset tunables fall back to the command's defaults. */
/**
 * How much approval desktop control needs (ADR 0230), from strictest to
 * loosest. `ask-each-task` approves one stated purpose for a bounded time;
 * `ask-once-per-session` approves one agent session; `on` needs no approval.
 */
export type ComputerMode = "off" | "ask-each-task" | "ask-once-per-session" | "on";

export const COMPUTER_MODES: readonly ComputerMode[] = [
  "off",
  "ask-each-task",
  "ask-once-per-session",
  "on",
];

export function isComputerMode(value: unknown): value is ComputerMode {
  return typeof value === "string" && (COMPUTER_MODES as readonly string[]).includes(value);
}

/** True when `a` asks for less approval than `b`. */
export function computerModeLooser(a: ComputerMode, b: ComputerMode): boolean {
  return COMPUTER_MODES.indexOf(a) > COMPUTER_MODES.indexOf(b);
}

/** Where the effective mode came from. */
export type ComputerModeSource = "project" | "user-project" | "user-default";

/** Effective `computer` settings; unset tunables fall back to the command's defaults. */
export interface ComputerProjectConfig {
  /** The effective mode is not `off`. */
  enabled: boolean;
  /** Effective mode: the person's own choice where the project allows desktop control, else the project's. */
  mode: ComputerMode;
  /** The project's committed mode. Committed surfaces (skills, instructions) follow this, never a personal choice. */
  project_mode: ComputerMode;
  /** The project's mode is not `off`. */
  project_enabled: boolean;
  mode_source: ComputerModeSource;
  /** Why the project's `computer` section was treated as `off`, when it was malformed. */
  config_error?: string;
  /** Desktop lease idle expiry in seconds. */
  idle_seconds?: number;
  /** How long `computer call` waits for another agent's lease, in seconds. */
  wait_seconds?: number;
  /** Quiet period required before a foreground action, in seconds; 0 turns the wait off. */
  foreground_quiet_seconds?: number;
  /** How long `computer call` waits for that quiet period before refusing, in seconds. */
  foreground_wait_seconds?: number;
  /** How long an `ask-each-task` approval lasts at most, in minutes. */
  grant_minutes?: number;
  /** Default desktop driver id from `computer.driver` (ADR 0231); the command validates it. */
  driver?: string;
  /**
   * Agents may sign in to websites for this person: the project allows it
   * (`computer.sign_in`), desktop control is not `off`, and the person turned
   * it on. Off by default.
   */
  sign_in: boolean;
  /** The project lets each person turn agent sign-in on for themselves. */
  project_sign_in: boolean;
  /** Where the person's sign-in choice came from; `default` means they made none (off). */
  sign_in_source: SignInSource;
  /**
   * The person's saved sign-in choice before the project's and the desktop's
   * gates. It can be true while `sign_in` is false (their desktop mode is
   * off), and then takes effect again when desktop control comes back.
   */
  person_sign_in: boolean;
  /**
   * Agents may attach to this person's running browser and act in its tabs
   * (ADR 0249): the project allows it (`computer.browser_attach`), desktop
   * control is not `off`, and the person turned it on. Off by default.
   */
  browser_attach: boolean;
  /** The project lets each person turn browser attach on for themselves. */
  project_browser_attach: boolean;
  /** Where the person's browser-attach choice came from; `default` means they made none (off). */
  browser_attach_source: SignInSource;
  /** The person's saved browser-attach choice before the project's and the desktop's gates. */
  person_browser_attach: boolean;
  /**
   * Where an agent's own windows go (ADR 0251): the default placement, then
   * the project's `computer.agent_window`, then the person's own choice.
   */
  agent_window: WindowPlacement & { move_apps: boolean };
  /** `user` when the person set any field, else `project` when the project did, else `default`. */
  agent_window_source: AgentWindowSource;
}

/**
 * One layer of agent-window settings (ADR 0251), as the project or the person
 * writes them. Every field is optional; absent width and height mean the
 * smallest size the program allows.
 */
export interface AgentWindowSettings {
  display?: string;
  corner?: Corner;
  width?: number;
  height?: number;
  margin?: number;
  /** Also move the windows of programs an agent launches (default true). */
  move_apps?: boolean;
}

export type AgentWindowSource = "default" | "project" | "user";

/** A patch to the person's agent-window choice; null removes that field. */
export type AgentWindowPatch = {
  [K in keyof AgentWindowSettings]?: AgentWindowSettings[K] | null;
};

const AGENT_WINDOW_MAX_SIZE = 20_000;
const AGENT_WINDOW_MAX_MARGIN = 2_000;

function boundedInteger(value: unknown, min: number, max: number): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max
    ? value
    : undefined;
}

/**
 * The valid fields of an `agent_window` object; a bad field is dropped and
 * the rest kept. Undefined when nothing valid is left.
 */
export function parseAgentWindowSettings(value: unknown): AgentWindowSettings | undefined {
  if (!isPlainObject(value)) return undefined;
  const out: AgentWindowSettings = {};
  if (typeof value.display === "string" && value.display.trim()) out.display = value.display.trim();
  if (typeof value.corner === "string" && (CORNERS as readonly string[]).includes(value.corner))
    out.corner = value.corner as Corner;
  const width = boundedInteger(value.width, 1, AGENT_WINDOW_MAX_SIZE);
  if (width !== undefined) out.width = width;
  const height = boundedInteger(value.height, 1, AGENT_WINDOW_MAX_SIZE);
  if (height !== undefined) out.height = height;
  const margin = boundedInteger(value.margin, 0, AGENT_WINDOW_MAX_MARGIN);
  if (margin !== undefined) out.margin = margin;
  if (typeof value.move_apps === "boolean") out.move_apps = value.move_apps;
  return Object.keys(out).length > 0 ? out : undefined;
}

/** Default placement, then the project's fields, then the person's on top. */
function resolveAgentWindow(
  project: AgentWindowSettings | undefined,
  person: AgentWindowSettings | undefined,
): Pick<ComputerProjectConfig, "agent_window" | "agent_window_source"> {
  const agent_window: WindowPlacement & { move_apps: boolean } = {
    ...DEFAULT_PLACEMENT,
    move_apps: true,
  };
  for (const layer of [project, person]) {
    if (!layer) continue;
    for (const [key, value] of Object.entries(layer)) {
      if (value !== undefined) (agent_window as unknown as Record<string, unknown>)[key] = value;
    }
  }
  return {
    agent_window,
    agent_window_source: person ? "user" : project ? "project" : "default",
  };
}

/** Where a person's own on/off choice (agent sign-in, browser attach) came from. */
export type SignInSource = "default" | "user-project" | "user-default";

/** One person's own desktop-control choices, kept outside every project. */
export interface ComputerPreferences {
  /** Mode for every project that allows desktop control. */
  mode?: ComputerMode;
  /** Mode for one project, keyed by its absolute root. Wins over `mode`. */
  projects?: Record<string, ComputerMode>;
  /** Agent sign-in for every project that allows it. */
  sign_in?: boolean;
  /** Agent sign-in for one project, keyed by its absolute root. Wins over `sign_in`. */
  sign_in_projects?: Record<string, boolean>;
  /** Browser attach for every project that allows it. */
  browser_attach?: boolean;
  /** Browser attach for one project, keyed by its absolute root. Wins over `browser_attach`. */
  browser_attach_projects?: Record<string, boolean>;
  /**
   * Where an agent's own windows go (ADR 0251), over the project's default.
   * One choice for every project, because the displays belong to the machine.
   */
  agent_window?: AgentWindowSettings;
}

export interface ResolvedHelperLimit extends EffectiveHelperLimit {
  /** Adapter id the limit is for. */
  tool: string;
  /** The person's own choice; absent when they made none, empty for "no limit". */
  user?: HelperLimit;
  /** The project's committed default, or null when it sets none. */
  project_default: HelperLimit | null;
}

/**
 * The helper limit in effect for one adapter: the person's choice from
 * `preferences.json`, else the project's `helpers` default, else none. Every
 * enforcement point and the command read the limit through this one function.
 */
export function resolveHelperLimit(
  tool: string,
  options: { coordRoot?: string | null; preferences?: Preferences } = {},
): ResolvedHelperLimit {
  const prefs = options.preferences ?? readPreferences();
  const root = options.coordRoot === undefined ? findCoordRoot() : options.coordRoot;
  let projectDefault: HelperLimit | null = null;
  if (root) {
    const section = readProjectConfig(root).helpers;
    if (section && typeof section === "object" && !Array.isArray(section)) {
      const parsed = parseStoredHelperLimit((section as Record<string, unknown>)[tool]);
      if (parsed && (parsed.max_model !== undefined || parsed.max_effort !== undefined)) {
        projectDefault = parsed;
      }
    }
  }
  const user = prefs.helpers?.[tool];
  return {
    tool,
    ...effectiveHelperLimit({ user, projectDefault }),
    ...(user !== undefined ? { user } : {}),
    project_default: projectDefault,
  };
}

/** True when `HARNERY_HELPER_LIMIT_SKIP=1` turns enforcement off for this process. */
export function helperLimitSkipped(): boolean {
  return coordEnv("HELPER_LIMIT_SKIP") === "1";
}

/** `~/.config/harnery/computer.json` (honors `XDG_CONFIG_HOME`). */
export function computerPreferencesPath(): string {
  return join(dirname(userConfigPath()), "computer.json");
}

/** The person's desktop-control choices; missing or malformed entries are ignored. */
export function readComputerPreferences(path = computerPreferencesPath()): ComputerPreferences {
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return {};
  }
  if (!isPlainObject(value)) return {};
  const out: ComputerPreferences = {};
  if (isComputerMode(value.mode)) out.mode = value.mode;
  if (isPlainObject(value.projects)) {
    const projects: Record<string, ComputerMode> = {};
    for (const [root, mode] of Object.entries(value.projects)) {
      if (isComputerMode(mode)) projects[root] = mode;
    }
    if (Object.keys(projects).length > 0) out.projects = projects;
  }
  if (typeof value.sign_in === "boolean") out.sign_in = value.sign_in;
  const signIn = booleanMap(value.sign_in_projects);
  if (signIn) out.sign_in_projects = signIn;
  if (typeof value.browser_attach === "boolean") out.browser_attach = value.browser_attach;
  const attach = booleanMap(value.browser_attach_projects);
  if (attach) out.browser_attach_projects = attach;
  const agentWindow = parseAgentWindowSettings(value.agent_window);
  if (agentWindow) out.agent_window = agentWindow;
  return out;
}

/**
 * Change the person's agent-window choice (ADR 0251): each field in `patch`
 * is set, a null field is removed, and `patch` null clears the whole choice.
 * Invalid fields are dropped.
 */
export function writeAgentWindowPreference(
  patch: AgentWindowPatch | null,
  path = computerPreferencesPath(),
): ComputerPreferences {
  const prefs = readComputerPreferences(path);
  if (patch === null) {
    delete prefs.agent_window;
  } else {
    const merged: Record<string, unknown> = { ...(prefs.agent_window ?? {}) };
    for (const [key, value] of Object.entries(patch)) {
      if (value === null) delete merged[key];
      else if (value !== undefined) merged[key] = value;
    }
    const parsed = parseAgentWindowSettings(merged);
    if (parsed) prefs.agent_window = parsed;
    else delete prefs.agent_window;
  }
  savePreferences(prefs, path);
  return prefs;
}

/** The boolean entries of a `{ root: boolean }` map, or undefined when none. */
function booleanMap(value: unknown): Record<string, boolean> | undefined {
  if (!isPlainObject(value)) return undefined;
  const out: Record<string, boolean> = {};
  for (const [root, on] of Object.entries(value)) {
    if (typeof on === "boolean") out[root] = on;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function savePreferences(prefs: ComputerPreferences, path: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(prefs, null, 2)}\n`);
  renameSync(tmp, path);
}

/**
 * Save the person's agent sign-in choice for one project (`root`) or for
 * every project (`root` null). `on` null clears that choice.
 */
export function writeSignInPreference(
  root: string | null,
  on: boolean | null,
  path = computerPreferencesPath(),
): ComputerPreferences {
  const prefs = readComputerPreferences(path);
  if (root === null) {
    if (on === null) delete prefs.sign_in;
    else prefs.sign_in = on;
  } else {
    const projects = { ...(prefs.sign_in_projects ?? {}) };
    if (on === null) delete projects[root];
    else projects[root] = on;
    if (Object.keys(projects).length > 0) prefs.sign_in_projects = projects;
    else delete prefs.sign_in_projects;
  }
  savePreferences(prefs, path);
  return prefs;
}

/**
 * Save the person's browser-attach choice for one project (`root`) or for
 * every project (`root` null). `on` null clears that choice.
 */
export function writeBrowserAttachPreference(
  root: string | null,
  on: boolean | null,
  path = computerPreferencesPath(),
): ComputerPreferences {
  const prefs = readComputerPreferences(path);
  if (root === null) {
    if (on === null) delete prefs.browser_attach;
    else prefs.browser_attach = on;
  } else {
    const projects = { ...(prefs.browser_attach_projects ?? {}) };
    if (on === null) delete projects[root];
    else projects[root] = on;
    if (Object.keys(projects).length > 0) prefs.browser_attach_projects = projects;
    else delete prefs.browser_attach_projects;
  }
  savePreferences(prefs, path);
  return prefs;
}

/**
 * Save the person's choice for one project (`root`) or for every project
 * (`root` null). `mode` null clears that choice.
 */
export function writeComputerPreference(
  root: string | null,
  mode: ComputerMode | null,
  path = computerPreferencesPath(),
): ComputerPreferences {
  const prefs = readComputerPreferences(path);
  if (root === null) {
    if (mode === null) delete prefs.mode;
    else prefs.mode = mode;
  } else {
    const projects = { ...(prefs.projects ?? {}) };
    if (mode === null) delete projects[root];
    else projects[root] = mode;
    if (Object.keys(projects).length > 0) prefs.projects = projects;
    else delete prefs.projects;
  }
  savePreferences(prefs, path);
  return prefs;
}

/**
 * The project's committed mode from its `computer` section. `mode` wins;
 * `enabled: true` without `mode` means `on`. A malformed or contradictory
 * section counts as `off` and says why, so a typo never turns control on.
 */
function projectComputerMode(record: Record<string, unknown>): {
  mode: ComputerMode;
  error?: string;
} {
  const hasMode = record.mode !== undefined;
  if (hasMode && !isComputerMode(record.mode)) {
    return {
      mode: "off",
      error: `computer.mode must be one of ${COMPUTER_MODES.join(", ")}; got ${JSON.stringify(record.mode)}`,
    };
  }
  if (hasMode) {
    const mode = record.mode as ComputerMode;
    if (record.enabled === false && mode !== "off") {
      return {
        mode: "off",
        error: `computer.enabled is false but computer.mode is "${mode}"; remove one of them`,
      };
    }
    return { mode };
  }
  return { mode: record.enabled === true ? "on" : "off" };
}

/**
 * Desktop-control settings from `.harnery/config.jsonc`:
 *
 * ```jsonc
 * "computer": { "mode": "ask-each-task", "grant_minutes": 20, "idle_seconds": 120, "wait_seconds": 30 }
 * ```
 *
 * `foreground_quiet_seconds` and `foreground_wait_seconds` tune the wait before
 * a foreground action (ADR 0248).
 *
 * The project decides whether desktop control exists at all and sets the
 * default mode. Where it is not `off`, each person may choose their own mode
 * (`computer mode`), stored in `computer.json` beside the user config, never
 * in the project. A personal choice can never turn on a project that is `off`.
 * Malformed tunables are dropped one by one.
 */
export function readComputerConfig(
  coordRoot?: string | null,
  prefs: ComputerPreferences = readComputerPreferences(),
): ComputerProjectConfig {
  const root = coordRoot ?? findCoordRoot();
  const raw = root ? readProjectConfig(root).computer : undefined;
  const record =
    raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null;
  // Window placement is about the machine's displays, not desktop control's
  // gates, so it resolves the same whether or not control is on.
  const agentWindow = resolveAgentWindow(
    parseAgentWindowSettings(record?.agent_window),
    prefs.agent_window,
  );
  const off: ComputerProjectConfig = {
    enabled: false,
    mode: "off",
    project_mode: "off",
    project_enabled: false,
    mode_source: "project",
    sign_in: false,
    project_sign_in: false,
    sign_in_source: "default",
    person_sign_in: false,
    browser_attach: false,
    project_browser_attach: false,
    browser_attach_source: "default",
    person_browser_attach: false,
    ...agentWindow,
  };
  if (!root || !record) return off;
  const project = projectComputerMode(record);
  let mode = project.mode;
  let source: ComputerModeSource = "project";
  if (project.mode !== "off") {
    const personal = prefs.projects?.[root];
    if (personal) {
      mode = personal;
      source = "user-project";
    } else if (prefs.mode) {
      mode = prefs.mode;
      source = "user-default";
    }
  }
  const idle = positiveNumber(record.idle_seconds, 86_400);
  const wait = record.wait_seconds;
  const waitOk = typeof wait === "number" && Number.isFinite(wait) && wait >= 0 && wait <= 3600;
  const foregroundQuiet = boundedSeconds(record.foreground_quiet_seconds, 600);
  const foregroundWait = boundedSeconds(record.foreground_wait_seconds, 3600);
  const grantMinutes = positiveNumber(record.grant_minutes, 24 * 60);
  // Signing in for the person drives their browser, so it needs desktop
  // control; it is never on unless both the project and the person say so.
  const projectSignIn = project.mode !== "off" && record.sign_in === true;
  const personalSignIn = prefs.sign_in_projects?.[root];
  const signInSource: SignInSource =
    personalSignIn !== undefined
      ? "user-project"
      : prefs.sign_in !== undefined
        ? "user-default"
        : "default";
  const personSignIn = personalSignIn ?? prefs.sign_in ?? false;
  // Browser attach follows the same two gates: the project allows it and the
  // person turned it on, and desktop control is not off.
  const projectAttach = project.mode !== "off" && record.browser_attach === true;
  const personalAttach = prefs.browser_attach_projects?.[root];
  const attachSource: SignInSource =
    personalAttach !== undefined
      ? "user-project"
      : prefs.browser_attach !== undefined
        ? "user-default"
        : "default";
  const personAttach = personalAttach ?? prefs.browser_attach ?? false;
  return {
    enabled: mode !== "off",
    mode,
    project_mode: project.mode,
    project_enabled: project.mode !== "off",
    mode_source: source,
    sign_in: projectSignIn && mode !== "off" && personSignIn,
    project_sign_in: projectSignIn,
    sign_in_source: signInSource,
    person_sign_in: personSignIn,
    browser_attach: projectAttach && mode !== "off" && personAttach,
    project_browser_attach: projectAttach,
    browser_attach_source: attachSource,
    person_browser_attach: personAttach,
    ...agentWindow,
    ...(project.error ? { config_error: project.error } : {}),
    ...(idle !== undefined ? { idle_seconds: idle } : {}),
    ...(waitOk ? { wait_seconds: wait } : {}),
    ...(foregroundQuiet !== undefined ? { foreground_quiet_seconds: foregroundQuiet } : {}),
    ...(foregroundWait !== undefined ? { foreground_wait_seconds: foregroundWait } : {}),
    ...(grantMinutes !== undefined ? { grant_minutes: grantMinutes } : {}),
    ...(typeof record.driver === "string" && record.driver.trim()
      ? { driver: record.driver.trim() }
      : {}),
  };
}

function clampInteger(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.round(value)));
}

/** Keep each argv that is a non-empty array of non-empty strings; drop the rest. */
function argvList(value: unknown): string[][] {
  if (!Array.isArray(value)) return [];
  const out: string[][] = [];
  for (const entry of value) {
    if (!Array.isArray(entry) || entry.length === 0) continue;
    if (!entry.every((part) => typeof part === "string" && part.length > 0)) continue;
    out.push([...(entry as string[])]);
  }
  return out;
}

/**
 * Project self-update settings from `.harnery/config.jsonc` (ADR 0229):
 *
 * ```jsonc
 * "autoUpdate": {
 *   "enabled": true,
 *   "steps": [["bin/pull-all"]],
 *   "dailySteps": [["bin/doctor", "--quiet"]],
 *   "watch": ["~/.local/share/example/hooks.json"],
 *   "checkMinutes": 15,
 *   "timeoutMinutes": 20,
 *   "cleanup": true
 * }
 * ```
 *
 * Project config only: running commands on activity is a per-project
 * decision, so a user-global value never turns it on. Null when the project
 * has no `autoUpdate` section. Malformed values are dropped one by one;
 * `enabled` is true only when the project sets it to exactly `true`.
 */
export function readAutoUpdateConfig(coordRoot: string): AutoUpdateConfig | null {
  const raw = readProjectConfig(coordRoot).autoUpdate;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const watch = Array.isArray(record.watch)
    ? record.watch.filter((p): p is string => typeof p === "string" && p.trim().length > 0)
    : [];
  return {
    enabled: record.enabled === true,
    checkMinutes: clampInteger(record.checkMinutes, 1, 1440, AUTOUPDATE_DEFAULTS.checkMinutes),
    steps: argvList(record.steps),
    dailySteps: argvList(record.dailySteps),
    watch,
    timeoutMinutes: clampInteger(record.timeoutMinutes, 1, 240, AUTOUPDATE_DEFAULTS.timeoutMinutes),
    cleanup: record.cleanup !== false,
  };
}

/** Which config layer switched a schedule reader off. */
export type ScheduleConfigLayer = "user" | "project" | "local";

/** Effective schedule settings (see `scheduleConfig`). */
export interface ScheduleConfig {
  /** Readers switched off in any layer, deduplicated, in `SCHEDULE_READER_IDS` order. */
  disabledReaders: ScheduleReaderId[];
  /** For each switched-off reader, the layers that switched it off. */
  disabledIn: Partial<Record<ScheduleReaderId, ScheduleConfigLayer[]>>;
}

function listedScheduleReaders(cfg: HarneryConfig): ScheduleReaderId[] {
  const raw = cfg.schedule;
  const listed =
    isPlainObject(raw) && Array.isArray(raw.disabledReaders) ? raw.disabledReaders : [];
  return SCHEDULE_READER_IDS.filter((id) => listed.includes(id));
}

/**
 * Schedule settings. Every reader runs by default, so Harnery finds every
 * schedule it can. An operator switches a reader off by listing it:
 *
 * ```jsonc
 * "schedule": { "disabledReaders": ["t3-code"] }
 * ```
 *
 * The lists from the user-global, project and machine-local files are joined,
 * not overridden: switching a reader off in any layer keeps it off, and no
 * layer can turn back on a reader another layer switched off. Unknown ids and
 * non-strings are dropped. Ruled by Ryan 2026-11-23 (ADR 0277).
 */
export function scheduleConfig(coordRoot: string): ScheduleConfig {
  const layers: Array<[ScheduleConfigLayer, HarneryConfig]> = [
    ["user", parseConfigFile(userConfigPath())],
    ["project", readProjectConfig(coordRoot)],
    ["local", readLocalConfig(coordRoot)],
  ];
  const disabledIn: Partial<Record<ScheduleReaderId, ScheduleConfigLayer[]>> = {};
  for (const [layer, cfg] of layers) {
    for (const id of listedScheduleReaders(cfg)) {
      disabledIn[id] = [...(disabledIn[id] ?? []), layer];
    }
  }
  const disabledReaders = SCHEDULE_READER_IDS.filter((id) => disabledIn[id] !== undefined);
  return { disabledReaders, disabledIn };
}

/**
 * Whether this repo pins workflow runs to subscription billing:
 * `.harnery/config.jsonc` `{ "workflow": { "subscriptionOnly": true } }`.
 * The `workflow run --subscription-only` flag turns it on per invocation;
 * `HARNERY_WORKFLOW_SUBSCRIPTION_ONLY=1|0` overrides per process (the `0`
 * escape hatch exists for a key-only CI job inside a pinned repo).
 * `coordRoot` is resolved via `findCoordRoot()` when not passed.
 */
export function workflowSubscriptionOnly(coordRoot?: string | null): boolean {
  const env = coordEnv("WORKFLOW_SUBSCRIPTION_ONLY");
  if (env === "1") return true;
  if (env === "0") return false;
  const root = coordRoot ?? findCoordRoot();
  if (!root) return false;
  return readConfig(root).workflow?.subscriptionOnly === true;
}

/**
 * The host's raw worker full-access policy (ADR 0192), validated by
 * `parseWorkerFullAccessPolicy` in the workflow layer, which knows each
 * adapter's effort scale.
 *
 * `.harnery/config.jsonc`:
 * `{ "workflow": { "workerFullAccess": { "enabled": true, "floors": { ... } } } }`
 *
 * This is a trust boundary, so it comes only from the project config, like
 * `agents.finalizationRoots`: a user-global file cannot remove the sandbox from
 * one project's workers. `HARNERY_WORKFLOW_WORKER_FULL_ACCESS=0` turns it off
 * for one process. There is deliberately no `=1`: an environment variable can
 * withdraw the grant but never supply it.
 */
export function workflowWorkerFullAccessConfig(coordRoot?: string | null): unknown {
  if (coordEnv("WORKFLOW_WORKER_FULL_ACCESS") === "0") return { enabled: false };
  const root = coordRoot ?? findCoordRoot();
  if (!root) return undefined;
  return readProjectConfig(root).workflow?.workerFullAccess;
}

/**
 * How this project's `.harnery/` state is shared: `private` or `group`. `HARNERY_STORAGE_SHARING`
 * overrides per process; an unrecognized value falls back to `private`, the safer reading.
 */
export function storageSharing(coordRoot?: string | null): "private" | "group" {
  const env = coordEnv("STORAGE_SHARING");
  if (env === "group" || env === "private") return env;
  const root = coordRoot ?? findCoordRoot();
  if (!root) return "private";
  // Project file only: a user-global "group" would loosen every project that user touches.
  return readProjectConfig(root).storage?.sharing === "group" ? "group" : "private";
}

/**
 * Whether cross-machine presence (ADR 0016) is enabled for this repo.
 * Default ON. Publishing additionally needs an origin remote that strangers
 * cannot read (ADR 0314), and fails silent everywhere. Opt out via
 * `.harnery/config.jsonc` `{ "presence": { "enabled": false } }`;
 * `HARNERY_PRESENCE=1|0` overrides per process.
 */
export function presenceEnabled(coordRoot?: string | null): boolean {
  const env = coordEnv("PRESENCE");
  if (env === "1") return true;
  if (env === "0") return false;
  const root = coordRoot ?? findCoordRoot();
  if (!root) return false;
  return readConfig(root).presence?.enabled !== false;
}

/**
 * Project-only consent to share presence although anyone may be able to read
 * the origin (ADR 0314). No env override and no user-global or machine-local
 * value: making activity public is a decision the project reviews. Only a
 * literal `true` counts.
 */
export function presenceAllowsPublicOrigin(coordRoot: string): boolean {
  return readProjectConfig(coordRoot).presence?.allowPublicOrigin === true;
}

/**
 * Project-only consent to publish docket text (ADR 0255). Unreviewed user or
 * machine-local files cannot enable sharing. `HARNERY_DOCKET_SHARE=1|0`
 * overrides per process, but presence must still be enabled.
 */
export function docketShareEnabled(coordRoot: string): boolean {
  try {
    if (!presenceEnabled(coordRoot)) return false;
    const env = coordEnv("DOCKET_SHARE");
    if (env === "1") return true;
    if (env === "0") return false;
    return readProjectConfig(coordRoot).decision?.share === true;
  } catch {
    return false;
  }
}

/**
 * Project-only consent to publish the agent feed (ADR 0274): recent agent
 * messages and journal entries. Unreviewed user or machine-local files cannot
 * enable sharing. `HARNERY_FEED_SHARE=1|0` overrides per process, but presence
 * must still be enabled.
 */
export function feedShareEnabled(coordRoot: string): boolean {
  try {
    if (!presenceEnabled(coordRoot)) return false;
    const env = coordEnv("FEED_SHARE");
    if (env === "1") return true;
    if (env === "0") return false;
    return readProjectConfig(coordRoot).feed?.share === true;
  } catch {
    return false;
  }
}

/** Default wait for the presence publish check. */
export const DEFAULT_PUBLISH_CHECK_TIMEOUT_MS = 5_000;
/** Bounds the presence publish check's wait is clamped to. */
export const PUBLISH_CHECK_TIMEOUT_BOUNDS_MS = { min: 500, max: 15_000 } as const;

export interface PublishCheckConfig {
  /** argv of the check; run with the coord root as working directory. */
  command: string[];
  timeoutMs: number;
}

export class PublishCheckConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PublishCheckConfigError";
  }
}

/**
 * The project's presence publish check (ADR 0286): an argv that inspects each
 * outbound presence, mail, docket and feed payload before it leaves the
 * machine. Project file only, with no env override: it is a trust boundary,
 * so an unreviewed user-global or machine-local file can neither name the
 * executable nor remove it. Absent returns null. A present but invalid value
 * throws, so the guard can fail closed instead of silently disabling itself.
 * `publishCheckTimeoutMs` takes a positive integer, clamped to 500..15000;
 * anything else uses the 5000 ms default.
 */
export function readPublishCheckConfig(coordRoot: string): PublishCheckConfig | null {
  const presence = readProjectConfig(coordRoot).presence;
  if (!isPlainObject(presence)) return null;
  const command = presence.publishCheck;
  if (command === undefined || command === null) return null;
  if (
    !Array.isArray(command) ||
    command.length === 0 ||
    !command.every((part) => typeof part === "string" && part.length > 0)
  ) {
    throw new PublishCheckConfigError(
      "presence.publishCheck must be a non-empty array of non-empty strings",
    );
  }
  const raw = presence.publishCheckTimeoutMs;
  const timeoutMs =
    Number.isInteger(raw) && (raw as number) > 0
      ? Math.min(
          PUBLISH_CHECK_TIMEOUT_BOUNDS_MS.max,
          Math.max(PUBLISH_CHECK_TIMEOUT_BOUNDS_MS.min, raw as number),
        )
      : DEFAULT_PUBLISH_CHECK_TIMEOUT_MS;
  return { command: [...command] as string[], timeoutMs };
}

/** How much of another machine's sessions reaches agent context. */
export type PresenceRemoteDetail = "full" | "summary" | "off";

/**
 * How much detail agent context shows about sessions on other machines.
 * `full` (default) lists each remote session with its task and held files,
 * capped overall. `summary` prints one line per machine with a session count
 * and no task titles or file paths. `off` omits remote sessions entirely.
 *
 * `.harnery/config.jsonc` (or `config.local.jsonc` for one machine):
 * `{ "presence": { "remote_detail": "summary" } }`.
 * `HARNERY_PRESENCE_REMOTE_DETAIL` overrides per process. An unrecognized
 * value falls back to `full`.
 */
export function presenceRemoteDetail(coordRoot?: string | null): PresenceRemoteDetail {
  const parse = (v: unknown): PresenceRemoteDetail | null =>
    v === "full" || v === "summary" || v === "off" ? v : null;
  const env = parse(coordEnv("PRESENCE_REMOTE_DETAIL")?.trim());
  if (env) return env;
  const root = coordRoot ?? findCoordRoot();
  if (!root) return "full";
  return parse(readConfig(root).presence?.remote_detail) ?? "full";
}

/**
 * The presence relay URL for this repo, or null when the relay transport is
 * not configured (git-refs only). `HARNERY_PRESENCE_RELAY` overrides per
 * process (empty string or "0" disables). Requires `presenceEnabled()` to be
 * true — a disabled presence section disables the relay too.
 */
export function presenceRelayUrl(coordRoot?: string | null): string | null {
  const root = coordRoot ?? findCoordRoot();
  if (!presenceEnabled(root)) return null;
  const env = coordEnv("PRESENCE_RELAY");
  if (env !== undefined && env !== null) {
    const t = env.trim();
    return t && t !== "0" ? t : null;
  }
  if (!root) return null;
  const relay = readConfig(root).presence?.relay;
  return typeof relay === "string" && relay.trim() ? relay.trim() : null;
}

/** A positive integer from `v`, else `fallback`. Floors non-integer numbers. */
function posIntOr(v: unknown, fallback: number): number {
  const n = typeof v === "number" ? v : Number.NaN;
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

/**
 * The heartbeat-freshness window (seconds): the age above which the sweeper
 * prunes an agent, and the cutoff the `agents` surface uses to fold stale peers.
 * Precedence:
 *   1. `HARNERY_AGENT_COORD_FRESHNESS` env
 *   2. `.harnery/config.jsonc` `coord.freshness_seconds`
 *   3. `600` (10 minutes)
 * `coordRoot` is resolved via `findCoordRoot()` when not passed.
 */
export function coordFreshnessSeconds(coordRoot?: string | null): number {
  const env = coordEnv("AGENT_COORD_FRESHNESS");
  if (env !== undefined) {
    const n = Number.parseInt(env, 10);
    if (Number.isFinite(n) && n > 0) return n;
  }
  const root = coordRoot ?? findCoordRoot();
  if (root) return posIntOr(readConfig(root).coord?.freshness_seconds, DEFAULT_FRESHNESS_SECS);
  return DEFAULT_FRESHNESS_SECS;
}

/**
 * Active-segment byte size at which the V3 event ledger rotates to a fresh
 * epoch. Every reader validates the complete epoch, so an unbounded active
 * segment makes each cold read (one per hook process) scale with all history.
 * Precedence:
 *   1. `HARNERY_EVENT_V3_ROTATE_ACTIVE_BYTES` env
 *   2. `.harnery/config.jsonc` `events.rotate_active_bytes`
 *   3. 33554432 (32 MiB)
 * `0` (or a negative value) disables automatic rotation.
 */
export function eventLedgerRotateActiveBytes(coordRoot?: string | null): number {
  const root = coordRoot ?? findCoordRoot();
  return resolveEventLedgerRotateActiveBytesV3(root);
}

const DEFAULT_EVENT_ARCHIVE_MAX_BYTES = 1024 * 1024 * 1024;
const DEFAULT_EVENT_ARCHIVE_MAX_AGE_DAYS = 7;
const DEFAULT_EVENT_ARCHIVE_KEEP_MIN = 2;

export interface EventLedgerArchivePolicy {
  maxBytes: number;
  maxAgeDays: number;
  keepMin: number;
  autoClean: boolean;
}

/** Bounded retention for closed V3 epochs under `ledgers/v3-archives`. */
export function eventLedgerArchivePolicy(coordRoot?: string | null): EventLedgerArchivePolicy {
  const root = coordRoot ?? findCoordRoot();
  const configured = root ? readConfig(root).events : undefined;
  return {
    maxBytes: integerSetting(
      coordEnv("EVENT_V3_ARCHIVE_MAX_BYTES"),
      configured?.archive_max_bytes,
      64 * 1024 * 1024,
      1024 * 1024 * 1024 * 1024,
      DEFAULT_EVENT_ARCHIVE_MAX_BYTES,
    ),
    maxAgeDays: integerSetting(
      coordEnv("EVENT_V3_ARCHIVE_MAX_AGE_DAYS"),
      configured?.archive_max_age_days,
      1,
      3650,
      DEFAULT_EVENT_ARCHIVE_MAX_AGE_DAYS,
    ),
    keepMin: integerSetting(
      coordEnv("EVENT_V3_ARCHIVE_KEEP_MIN"),
      configured?.archive_keep_min,
      1,
      1000,
      DEFAULT_EVENT_ARCHIVE_KEEP_MIN,
    ),
    autoClean: booleanSetting(
      coordEnv("EVENT_V3_ARCHIVE_AUTO_CLEAN"),
      configured?.archive_auto_clean,
      true,
    ),
  };
}

function parseWebPort(value: unknown, source: string): number {
  const port = typeof value === "number" ? value : Number(value);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    throw new RangeError(`${source} must be an integer from 1024 through 65535`);
  }
  return port;
}

/**
 * Resolve the standalone dashboard port.
 *
 * Precedence: explicit `--port` flag, `HARNERY_WEB_PORT`, merged
 * `.harnery/config.jsonc` `web.port`, then the mnemonic built-in default 4276.
 */
export function resolveWebPort(explicitPort?: string, coordRoot?: string | null): number {
  if (explicitPort !== undefined && explicitPort.trim() !== "") {
    return parseWebPort(explicitPort, "--port");
  }
  const envPort = coordEnv("WEB_PORT");
  if (envPort !== undefined && envPort.trim() !== "") {
    return parseWebPort(envPort, "HARNERY_WEB_PORT");
  }
  const root = coordRoot ?? findCoordRoot();
  const configuredPort = root ? readConfig(root).web?.port : undefined;
  if (configuredPort !== undefined) {
    return parseWebPort(configuredPort, "web.port");
  }
  return DEFAULT_WEB_PORT;
}

/** The configured inclusive port range for one server type, or null. */
export function serverPortRange(type: string, coordRoot?: string | null): [number, number] | null {
  const root = coordRoot ?? findCoordRoot();
  const value = root ? readConfig(root).servers?.port_ranges?.[type] : undefined;
  if (!Array.isArray(value) || value.length !== 2) return null;
  const [low, high] = value as unknown[];
  const valid = (n: unknown): n is number =>
    Number.isInteger(n) && (n as number) > 0 && (n as number) < 65536;
  return valid(low) && valid(high) && low <= high ? [low, high] : null;
}

/** Every configured server port range, keyed by type (invalid entries dropped). */
export function serverPortRanges(coordRoot?: string | null): Record<string, [number, number]> {
  const root = coordRoot ?? findCoordRoot();
  const ranges = root ? readConfig(root).servers?.port_ranges : undefined;
  const out: Record<string, [number, number]> = {};
  for (const type of Object.keys(ranges ?? {})) {
    const range = serverPortRange(type, root);
    if (range) out[type] = range;
  }
  return out;
}

/** Configured `servers gc` windows; undefined fields use the built-in defaults. */
export function serverGcConfig(coordRoot?: string | null): {
  idle_hours?: number;
  owner_stale_hours?: number;
} {
  const root = coordRoot ?? findCoordRoot();
  const configured = root ? readConfig(root).servers : undefined;
  const positive = (n: unknown): n is number =>
    typeof n === "number" && Number.isFinite(n) && n > 0;
  return {
    ...(positive(configured?.idle_hours) ? { idle_hours: configured.idle_hours } : {}),
    ...(positive(configured?.owner_stale_hours)
      ? { owner_stale_hours: configured.owner_stale_hours }
      : {}),
  };
}

/** Policy for converging independent termination signals on one finalizer. */
export function sessionFinalizationConfig(coordRoot?: string | null): SessionFinalizationConfig {
  const root = coordRoot ?? findCoordRoot();
  const configured = root ? readConfig(root).coord?.finalization : undefined;
  const defaults = DEFAULT_SESSION_FINALIZATION_CONFIG;
  const archiveGraceSeconds = posIntOr(
    configured?.archive_grace_seconds,
    defaults.archiveGraceSeconds,
  );
  const idleObserveSeconds = posIntOr(
    configured?.idle_observe_seconds,
    defaults.idleObserveSeconds,
  );
  const idleFinalizeSeconds = Math.max(
    idleObserveSeconds,
    posIntOr(configured?.idle_finalize_seconds, defaults.idleFinalizeSeconds),
  );
  return {
    archiveGraceSeconds,
    idleObserveSeconds,
    idleFinalizeSeconds,
    cascadeGraceSeconds: posIntOr(configured?.cascade_grace_seconds, defaults.cascadeGraceSeconds),
    reconcileIntervalSeconds: posIntOr(
      configured?.reconcile_interval_seconds,
      defaults.reconcileIntervalSeconds,
    ),
  };
}

/**
 * Default retention for a newly-created working artifact. Precedence:
 * `HARNERY_ARTIFACT_RETENTION_DAYS` -> project/user config
 * `artifacts.default_retention_days` -> 3 days.
 */
export function artifactDefaultRetentionDays(coordRoot?: string | null): number {
  const env = coordEnv("ARTIFACT_RETENTION_DAYS");
  if (env !== undefined) {
    const n = Number(env);
    if (Number.isFinite(n) && n > 0 && n <= 3650) return n;
  }
  const root = coordRoot ?? findCoordRoot();
  if (!root) return 3;
  const configured = readConfig(root).artifacts?.default_retention_days;
  return typeof configured === "number" &&
    Number.isFinite(configured) &&
    configured > 0 &&
    configured <= 3650
    ? configured
    : 3;
}

const DEFAULT_ARTIFACT_MAX_BYTES = 20 * 1024 * 1024 * 1024;
const DEFAULT_ARTIFACT_MAX_UNIT_BYTES = 1024 * 1024 * 1024;

/** Soft repository budget for managed working artifacts. */
export function artifactMaxBytes(coordRoot?: string | null): number {
  const root = coordRoot ?? findCoordRoot();
  return integerSetting(
    coordEnv("ARTIFACT_MAX_BYTES"),
    root ? readConfig(root).artifacts?.max_bytes : undefined,
    64 * 1024 * 1024,
    1024 * 1024 * 1024 * 1024,
    DEFAULT_ARTIFACT_MAX_BYTES,
  );
}

/** Size at which one bundle requires an explicit `artifacts create --big` acknowledgement. */
export function artifactMaxUnitBytes(coordRoot?: string | null): number {
  const root = coordRoot ?? findCoordRoot();
  return integerSetting(
    coordEnv("ARTIFACT_MAX_UNIT_BYTES"),
    root ? readConfig(root).artifacts?.max_unit_bytes : undefined,
    16 * 1024 * 1024,
    1024 * 1024 * 1024 * 1024,
    DEFAULT_ARTIFACT_MAX_UNIT_BYTES,
  );
}

/**
 * How long an unexpired workspace must sit idle before a size rule (the
 * per-bundle ceiling or the repository budget) may delete it. Idle means no
 * change inside the workspace and no heartbeat from its owner. An agent waiting
 * on a human reply looks idle, so a short window deletes work someone is still
 * reviewing. Precedence: `HARNERY_ARTIFACT_IDLE_GRACE_HOURS` ->
 * `artifacts.idle_grace_hours` -> 24. Expiry never waits for this grace.
 */
export function artifactIdleGraceHours(coordRoot?: string | null): number {
  const root = coordRoot ?? findCoordRoot();
  return integerSetting(
    coordEnv("ARTIFACT_IDLE_GRACE_HOURS"),
    root ? readConfig(root).artifacts?.idle_grace_hours : undefined,
    1,
    24 * 365,
    24,
  );
}

/**
 * Default lifetime of an artifact hold. A hold that is not renewed lapses after
 * this many days and the workspace returns to ordinary retention. Precedence:
 * `HARNERY_ARTIFACT_HOLD_DAYS` -> `artifacts.hold_days` -> 14.
 */
export function artifactHoldDays(coordRoot?: string | null): number {
  const root = coordRoot ?? findCoordRoot();
  return integerSetting(
    coordEnv("ARTIFACT_HOLD_DAYS"),
    root ? readConfig(root).artifacts?.hold_days : undefined,
    1,
    365,
    14,
  );
}

/**
 * Advisory budget for held artifact bytes. Exceeding it produces warnings
 * only: holds record owner intent, so cleanup never deletes held work.
 * Precedence: `HARNERY_ARTIFACT_MAX_HELD_BYTES` -> `artifacts.max_held_bytes`
 * -> 20 GiB.
 */
export function artifactMaxHeldBytes(coordRoot?: string | null): number {
  const root = coordRoot ?? findCoordRoot();
  return integerSetting(
    coordEnv("ARTIFACT_MAX_HELD_BYTES"),
    root ? readConfig(root).artifacts?.max_held_bytes : undefined,
    64 * 1024 * 1024,
    1024 * 1024 * 1024 * 1024,
    DEFAULT_ARTIFACT_MAX_BYTES,
  );
}

/**
 * Free-disk floor for the artifact store. Below it, artifact commands warn and
 * `artifacts create --big` refuses unless `--allow-low-disk` is passed.
 * Precedence: `HARNERY_ARTIFACT_MIN_FREE_BYTES` -> `artifacts.min_free_bytes`
 * -> 20 GiB. Zero disables the floor.
 */
export function artifactMinFreeBytes(coordRoot?: string | null): number {
  const root = coordRoot ?? findCoordRoot();
  return integerSetting(
    coordEnv("ARTIFACT_MIN_FREE_BYTES"),
    root ? readConfig(root).artifacts?.min_free_bytes : undefined,
    0,
    1024 * 1024 * 1024 * 1024 * 1024,
    20 * 1024 * 1024 * 1024,
  );
}

/**
 * Whether opportunistic cleanup of expired artifact workspaces runs.
 * Precedence: `HARNERY_ARTIFACT_AUTO_CLEAN` (0/false disables) ->
 * `artifacts.auto_clean` -> enabled. The sweep deletes the same
 * `managed-expired`, `managed-oversize`, and `managed-over-budget` entries as
 * `artifacts clean --yes`, through the same guarded classifier.
 */
export function artifactAutoCleanEnabled(coordRoot?: string | null): boolean {
  const env = coordEnv("ARTIFACT_AUTO_CLEAN");
  if (env !== undefined) return !(env === "0" || env.toLowerCase() === "false");
  const root = coordRoot ?? findCoordRoot();
  if (!root) return true;
  return readConfig(root).artifacts?.auto_clean !== false;
}

/**
 * Whether `qa-run` and `review-pack create` sweep expired page review packs
 * out of the artifact store before starting. Precedence:
 * `HARNERY_REVIEW_PACK_AUTO_CLEAN` (1/true enables, 0/false disables) ->
 * `review_pack.auto_clean` -> disabled. The sweep deletes only packs whose
 * manifest says `managed: true` with `retention.expires_at` in the past.
 */
export function reviewPackAutoCleanEnabled(coordRoot?: string | null): boolean {
  const env = coordEnv("REVIEW_PACK_AUTO_CLEAN");
  if (env !== undefined) return env === "1" || env.toLowerCase() === "true";
  const root = coordRoot ?? findCoordRoot();
  if (!root) return false;
  return readConfig(root).review_pack?.auto_clean === true;
}

/**
 * Sweep cadence in hours. Env-only (`HARNERY_ARTIFACT_AUTO_CLEAN_INTERVAL_HOURS`,
 * mainly for tests). Session starts and new artifact work share the hourly
 * throttle so minute-scale retention is useful within long sessions.
 */
export function artifactAutoCleanIntervalHours(): number {
  const env = coordEnv("ARTIFACT_AUTO_CLEAN_INTERVAL_HOURS");
  if (env !== undefined) {
    const n = Number(env);
    if (Number.isFinite(n) && n > 0 && n <= 24 * 365) return n;
  }
  return 1;
}

function integerSetting(
  envValue: string | undefined,
  configured: unknown,
  minimum: number,
  maximum: number,
  fallback: number,
): number {
  for (const value of [envValue, configured]) {
    const parsed = typeof value === "number" ? value : Number(value);
    if (Number.isSafeInteger(parsed) && parsed >= minimum && parsed <= maximum) return parsed;
  }
  return fallback;
}

function booleanSetting(
  envValue: string | undefined,
  configured: unknown,
  fallback: boolean,
): boolean {
  if (envValue !== undefined) {
    if (envValue === "1" || envValue.toLowerCase() === "true") return true;
    if (envValue === "0" || envValue.toLowerCase() === "false") return false;
  }
  return typeof configured === "boolean" ? configured : fallback;
}

/** Resolved `harn backup` defaults (restic repo/password + prune policy). */
export interface BackupConfig {
  repo: string;
  passwordFile: string;
  include: readonly string[];
  exclude: readonly string[];
  maxBytes: number;
  schedule: { ifStale: string; tags: readonly string[] } | null;
  keepDaily: number;
  keepWeekly: number;
  keepMonthly: number;
}

/**
 * `harn backup` (restic) defaults. Per field, precedence is env → config → built-in:
 *   repo:          `HARNERY_RESTIC_REPO` → `backup.repo` → `~/.cache/harnery/restic-repo`
 *   passwordFile:  `HARNERY_RESTIC_PASSWORD_FILE` → `backup.password_file` → `~/.config/harnery/restic-password`
 *   include/exclude/maxBytes/schedule: `backup.*` → catalog defaults / 50 MiB / disabled
 *   keepDaily/Weekly/Monthly: `backup.keep_*` → 7 / 4 / 6
 * `coordRoot` is resolved via `findCoordRoot()` when not passed.
 */
export function backupConfig(coordRoot?: string | null): BackupConfig {
  const home = homedir();
  const root = coordRoot ?? findCoordRoot();
  const b = root ? (readConfig(root).backup ?? {}) : {};
  const cfgStr = (v: unknown): string | undefined =>
    typeof v === "string" && v.trim() ? v.trim() : undefined;
  const repo =
    coordEnv("RESTIC_REPO") ?? cfgStr(b.repo) ?? join(home, ".cache", "harnery", "restic-repo");
  const envPasswordFile = coordEnv("RESTIC_PASSWORD_FILE");
  const configuredPasswordFile = cfgStr(b.password_file);
  const passwordFile = envPasswordFile
    ? envPasswordFile
    : configuredPasswordFile
      ? root && !isAbsolute(configuredPasswordFile)
        ? resolve(root, configuredPasswordFile)
        : configuredPasswordFile
      : join(home, ".config", "harnery", "restic-password");
  const stringList = (value: unknown): readonly string[] =>
    Array.isArray(value)
      ? value.filter(
          (entry): entry is string => typeof entry === "string" && entry.trim().length > 0,
        )
      : [];
  const schedule = isPlainObject(b.schedule)
    ? (() => {
        const ifStale = cfgStr(b.schedule?.if_stale);
        return ifStale
          ? { ifStale, tags: stringList(b.schedule?.tags).map((tag) => tag.trim()) }
          : null;
      })()
    : null;
  return {
    repo,
    passwordFile,
    include: stringList(b.include).map((entry) => entry.trim()),
    exclude: stringList(b.exclude).map((entry) => entry.trim()),
    maxBytes: posIntOr(b.max_bytes, 50 * 1_024 * 1_024),
    schedule,
    keepDaily: posIntOr(b.keep_daily, 7),
    keepWeekly: posIntOr(b.keep_weekly, 4),
    keepMonthly: posIntOr(b.keep_monthly, 6),
  };
}
