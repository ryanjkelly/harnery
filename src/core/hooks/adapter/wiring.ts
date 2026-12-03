/**
 * Read-only adapter-hook wiring inspection — the inverse of `harn init`'s
 * writer (commands/init.ts `wireHooks`). Compares what `init` would wire
 * (ADAPTER_SPECS) against what's actually present in a project's adapter
 * settings file, so `harn doctor` and the SessionStart nudge can tell an agent
 * when a harnery upgrade changed the hook set but the project hasn't been
 * re-wired yet.
 *
 * The shared types + matcher live here (not in init.ts) so the writer, the
 * doctor check, and the session-start renderer all agree on what "wired" means
 * — there's exactly one definition of the `agent-hook <subcommand>` match.
 */

import { existsSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, join, posix, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { codexWindowsBridgeConfig, portableHookCommands, resolveBinName } from "../../config.ts";
import {
  ADAPTER_SPECS,
  type AdapterId,
  type AdapterSpec,
  type HookEntryShape,
  type HookEvent,
} from "./events.ts";
import { checkOpenCodePlugin, isOwnedOpenCodePlugin } from "./opencode-plugin.ts";

/** One Claude Code or Codex command handler. */
export interface ClaudeHookHandler {
  type: string;
  command: string;
  /** Codex: run instead of `command` on Windows. */
  commandWindows?: string;
  timeout?: number;
}

/** Claude Code + Codex entry: `{ hooks: [{ type, command, commandWindows?, timeout? }] }`. */
export interface ClaudeHookGroup {
  matcher?: string;
  hooks: ClaudeHookHandler[];
}
/** Cursor or Antigravity flat entry: `{ command, type?, timeout?, loop_limit? }`. */
export interface CursorHookGroup {
  command: string;
  type?: string;
  matcher?: string;
  timeout?: number;
  /** Cursor Stop followup cap. Harnery pins 2; Cursor's own default is 5. */
  loop_limit?: number;
}
export type HookGroup = ClaudeHookGroup | CursorHookGroup;

/** Bound Cursor Stop `followup_message` retries so a missed ritual cannot loop 5 times. */
export const CURSOR_STOP_FOLLOWUP_LOOP_LIMIT = 2;

export interface SettingsFile {
  version?: number;
  description?: string;
  hooks?: Record<string, HookGroup[]>;
  [k: string]: unknown;
}

/** Top-level key in a settings file that holds the adapter's event map (`hooks` or `harnery`). */
export function hooksBucketKey(spec?: Pick<AdapterSpec, "hooksBucketKey">): string {
  return spec?.hooksBucketKey ?? "hooks";
}

/** Read an adapter's event map from a settings object, or undefined when absent/non-object. */
export function settingsHooksMap(
  settings: SettingsFile,
  spec?: Pick<AdapterSpec, "hooksBucketKey">,
): Record<string, HookGroup[]> | undefined {
  const bucket = settings[hooksBucketKey(spec)];
  if (!bucket || typeof bucket !== "object" || Array.isArray(bucket)) return undefined;
  return bucket as Record<string, HookGroup[]>;
}

/** Build a hook entry in the adapter's shape. */
export function makeEntry(
  shape: HookEntryShape,
  command: string,
  extras?: { loop_limit?: number; timeout?: number; commandWindows?: string; grouped?: boolean },
): HookGroup {
  if (shape === "antigravity") {
    const handler = orderHandlerKeys({
      type: "command",
      command,
      timeout: extras?.timeout,
    });
    return extras?.grouped ? { matcher: "*", hooks: [handler] } : handler;
  }
  if (shape !== "cursor") {
    return {
      hooks: [
        orderHandlerKeys({
          type: "command",
          command,
          commandWindows: extras?.commandWindows,
          timeout: extras?.timeout,
        }),
      ],
    };
  }
  return extras?.loop_limit !== undefined
    ? { command, loop_limit: extras.loop_limit }
    : { command };
}

/**
 * Rebuild a handler with Harnery's fields first in a fixed order, dropping
 * undefined ones and keeping any other fields after them.
 */
export function orderHandlerKeys(handler: ClaudeHookHandler): ClaudeHookHandler {
  const { type, command, commandWindows, timeout, ...rest } = handler;
  return {
    type,
    command,
    ...(commandWindows !== undefined ? { commandWindows } : {}),
    ...(timeout !== undefined ? { timeout } : {}),
    ...rest,
  };
}

/**
 * The Windows command for an opted-in project (ADR 0197). It hands the hook to
 * the bridge entry point when that is on PATH and the working directory is a
 * WSL UNC path, and otherwise runs the usual command. `ProviderPath` drops the
 * provider prefix that `Path` carries. The trailing `exit $LASTEXITCODE` is
 * required: without it PowerShell reports any non-zero exit from inside the
 * `if` block as 1, which would turn a hook's blocking exit 2 into a failure.
 */
export function hookCommandWindows(
  spec: AdapterSpec,
  agentHookPath: string,
  subcommand: string,
  adapter: AdapterId,
  entryPoint: string,
): string {
  const direct = hookCommand(spec, agentHookPath, subcommand, adapter);
  return (
    `if ((Get-Command ${entryPoint} -ErrorAction Ignore) -and $PWD.ProviderPath -like '\\\\wsl*') ` +
    `{ ${entryPoint} ${subcommand} --adapter ${adapter} } else { ${direct} }; exit $LASTEXITCODE`
  );
}

/** Project-level choices that change what init writes. */
export interface WiringOptions {
  /** Bridge entry point from `hooks.codexWindowsBridge`, or null when not opted in. */
  windowsBridgeEntryPoint?: string | null;
  /**
   * `hooks.portableCommands`: write the same `agent-hook` commands from PATH on
   * every OS, plus a native Codex `commandWindows`, so one committed settings
   * file is current everywhere.
   */
  portableCommands?: boolean;
  /** The OS to write for. Defaults to the host; tests inject it. */
  platform?: NodeJS.Platform;
}

/** The wiring options a project's committed config selects. */
export function projectWiringOptions(projectRoot: string): WiringOptions {
  return {
    windowsBridgeEntryPoint: codexWindowsBridgeConfig(projectRoot).entryPoint,
    portableCommands: portableHookCommands(projectRoot),
  };
}

/** The `commandWindows` init writes for one event, or undefined for none. */
export function expectedCommandWindows(
  spec: AdapterSpec,
  agentHookPath: string,
  subcommand: string,
  adapter: AdapterId,
  options?: WiringOptions,
): string | undefined {
  if (!spec.windowsBridgeHooks) return undefined;
  if (!options?.windowsBridgeEntryPoint) {
    return (options?.platform ?? process.platform) === "win32" || options?.portableCommands
      ? nativeHookCommand(agentHookPath, subcommand, adapter)
      : undefined;
  }
  return hookCommandWindows(
    spec,
    agentHookPath,
    subcommand,
    adapter,
    options.windowsBridgeEntryPoint,
  );
}

/** The `timeout` init writes on one event's Harnery hook, or undefined for none. */
export function hookTimeoutFor(spec: AdapterSpec, subcommand: string): number | undefined {
  if (!spec.hookTimeouts) return undefined;
  return spec.hookTimeouts.bySubcommand?.[subcommand] ?? spec.hookTimeouts.default;
}

/** Pin Cursor Stop followups to Harnery's loop cap. Returns true when the entry changed. */
export function applyCursorStopLoopLimit(group: HookGroup, subcommand: string): boolean {
  if (subcommand !== "stop") return false;
  if (!("command" in group) || typeof group.command !== "string") return false;
  if (group.loop_limit === CURSOR_STOP_FOLLOWUP_LOOP_LIMIT) return false;
  group.loop_limit = CURSOR_STOP_FOLLOWUP_LOOP_LIMIT;
  return true;
}

/** Pull every command string out of a hook entry, regardless of shape. */
export function groupCommands(group: HookGroup): string[] {
  if ("command" in group && typeof group.command === "string") return [group.command];
  if ("hooks" in group && Array.isArray(group.hooks)) {
    return group.hooks.map((h) => h.command).filter((c): c is string => typeof c === "string");
  }
  return [];
}

/**
 * Whether a hook command string wires the given agent-hook subcommand. The
 * token boundary keeps `stop` from matching `stop-failure`, while accepting a
 * minimal command that ends immediately after the subcommand.
 */
export function commandWiresSubcommand(command: string, subcommand: string): boolean {
  const escaped = subcommand.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?:^|[\\/\\s])agent-hook\\s+${escaped}(?:\\s|$)`).test(command);
}

/** Pull the agent-hook subcommand out of a command string, or null if none. */
function commandSubcommand(command: string): string | null {
  const m = command.match(/(?:^|[/\s])agent-hook\s+([a-z][a-z-]*)(?:\s|$)/);
  return m ? m[1]! : null;
}

/** Whether a command invokes Harnery's agent-hook binary at all. */
export function isAgentHookCommand(command: string): boolean {
  return commandSubcommand(command) !== null;
}

/** The canonical command installed for one adapter event. */
export function hookCommand(
  spec: AdapterSpec,
  agentHookPath: string,
  subcommand: string,
  adapter: AdapterId,
  options?: WiringOptions,
): string {
  const effectivePath = effectiveHookPath(spec, agentHookPath);
  if ((options?.platform ?? process.platform) === "win32") {
    return nativeHookCommand(effectivePath, subcommand, adapter);
  }
  if (effectivePath === "agent-hook") {
    return `agent-hook ${subcommand} --adapter ${adapter}`;
  }
  const anchor = spec.projectDirEnv ? `"\${${spec.projectDirEnv}:-.}"/` : "";
  return `bash ${anchor}${effectivePath} ${subcommand} --adapter ${adapter}`;
}

function effectiveHookPath(spec: AdapterSpec, agentHookPath: string): string {
  if (agentHookPath === "agent-hook" || spec.hookCwd !== "settings-dir") {
    return agentHookPath;
  }
  const normalizedHook = agentHookPath.replaceAll("\\", "/");
  if (posix.isAbsolute(normalizedHook)) return normalizedHook;
  const settingsDir = posix.dirname(spec.settingsFile.replaceAll("\\", "/"));
  if (!settingsDir || settingsDir === ".") return normalizedHook;
  return posix.relative(settingsDir, normalizedHook);
}

function nativeHookCommand(agentHookPath: string, subcommand: string, adapter: AdapterId): string {
  if (agentHookPath === "agent-hook") return `agent-hook ${subcommand} --adapter ${adapter}`;
  const runner = join(dirname(agentHookPath), "run.mjs").replaceAll("\\", "/");
  return `node "${runner}" agent-hook ${subcommand} --adapter ${adapter}`;
}

/**
 * Pick a committed hook target that survives cloning the consumer elsewhere.
 * Projects that contain Harnery can use its repo-relative launcher. Standalone
 * consumers use the package's installed `agent-hook` executable from PATH
 * instead of recording a relative path back into one developer's package tree.
 */
export function agentHookPathForProject(
  projectRoot: string,
  packageRoot: string,
  options?: WiringOptions,
): string {
  // Native npm shims run the linked source checkout without Bash, and do not
  // depend on a hook's working directory after an agent changes directories.
  // A project that commits one settings file for every OS asks for the same.
  if ((options?.platform ?? process.platform) === "win32" || options?.portableCommands) {
    return "agent-hook";
  }
  const hook = join(packageRoot, "bin", "agent-hook");
  const candidate = relative(projectRoot, hook);
  if (candidate === ".." || candidate.startsWith(`..${sep}`) || isAbsolute(candidate)) {
    return "agent-hook";
  }
  return candidate;
}

export interface WiringDiff {
  /** Spec events not wired in the settings file. */
  missing: HookEvent[];
  /** Spec events already wired. */
  present: HookEvent[];
  /**
   * agent-hook subcommands wired in the file that are NOT in the current spec
   * (e.g. an event renamed/removed by an upgrade). Re-init removes these, so
   * they are surfaced separately from missing hooks.
   */
  orphans: string[];
  /** Spec events wired more than once under their correct event key. */
  duplicates: HookEvent[];
  /** Spec events wired under an event key other than the canonical one. */
  misplaced: HookEvent[];
  /** Spec events whose correct-key command, `commandWindows`, or `timeout` differs from what init writes. */
  stale: HookEvent[];
  /** Settings fields rejected by a adapter with a strict top-level schema. */
  invalidTopLevelKeys: string[];
  /** Hook event names rejected by a adapter with a strict event schema. */
  invalidEventKeys: string[];
}

/**
 * Pure diff of one settings object against one adapter spec. Read-only inverse
 * of `wireHooks`; no fs, so it's unit-testable.
 */
export function diffWiring(
  settings: SettingsFile,
  spec: AdapterSpec,
  expected?: { agentHookPath: string; adapter: AdapterId } & WiringOptions,
): WiringDiff {
  const missing: HookEvent[] = [];
  const present: HookEvent[] = [];
  const duplicates: HookEvent[] = [];
  const misplaced: HookEvent[] = [];
  const stale: HookEvent[] = [];
  const hooks = settingsHooksMap(settings, spec) ?? {};

  for (const event of spec.events) {
    const rawGroups = hooks[event.settingsKey];
    const groups = Array.isArray(rawGroups) ? rawGroups : [];
    const commands = groups
      .flatMap(groupCommands)
      .filter((c) => commandWiresSubcommand(c, event.subcommand));
    (commands.length > 0 ? present : missing).push(event);
    if (commands.length > 1) duplicates.push(event);
    if (expected && commands.length > 0) {
      const canonical = hookCommand(
        spec,
        expected.agentHookPath,
        event.subcommand,
        expected.adapter,
        expected,
      );
      const timeout = hookTimeoutFor(spec, event.subcommand);
      const commandWindows = expectedCommandWindows(
        spec,
        expected.agentHookPath,
        event.subcommand,
        expected.adapter,
        expected,
      );
      const handlerDrift = groups.some((group) => {
        if ("hooks" in group && Array.isArray(group.hooks)) {
          const matcherDrift =
            spec.entryShape === "antigravity" &&
            event.grouped === true &&
            group.matcher !== "*" &&
            group.hooks.some(
              (hook) =>
                typeof hook.command === "string" &&
                commandWiresSubcommand(hook.command, event.subcommand),
            );
          return (
            matcherDrift ||
            group.hooks.some(
              (hook) =>
                typeof hook.command === "string" &&
                commandWiresSubcommand(hook.command, event.subcommand) &&
                ((timeout !== undefined && hook.timeout !== timeout) ||
                  (spec.windowsBridgeHooks === true && hook.commandWindows !== commandWindows)),
            )
          );
        }
        if (
          spec.entryShape === "antigravity" &&
          "command" in group &&
          typeof group.command === "string" &&
          commandWiresSubcommand(group.command, event.subcommand)
        ) {
          return (
            event.grouped === true ||
            (timeout !== undefined && group.timeout !== timeout) ||
            group.type !== "command"
          );
        }
        return false;
      });
      if (handlerDrift || commands.some((command) => command !== canonical)) stale.push(event);
    }
    const wrongKey = Object.entries(hooks).some(
      ([key, otherGroups]) =>
        key !== event.settingsKey &&
        Array.isArray(otherGroups) &&
        otherGroups.some((group) =>
          groupCommands(group).some((command) => commandWiresSubcommand(command, event.subcommand)),
        ),
    );
    if (wrongKey) misplaced.push(event);
  }

  const specSubcommands = new Set(spec.events.map((e) => e.subcommand));
  const orphans = new Set<string>();
  for (const groups of Object.values(hooks)) {
    if (!Array.isArray(groups)) continue;
    for (const g of groups) {
      for (const c of groupCommands(g)) {
        const sub = commandSubcommand(c);
        if (sub && !specSubcommands.has(sub)) orphans.add(sub);
      }
    }
  }

  const invalidTopLevelKeys = spec.allowedTopLevelKeys
    ? Object.keys(settings)
        .filter((key) => !spec.allowedTopLevelKeys!.includes(key))
        .sort()
    : [];
  const invalidEventKeys = spec.allowedEventKeys
    ? Object.keys(hooks)
        .filter((key) => !spec.allowedEventKeys!.includes(key))
        .sort()
    : [];

  return {
    missing,
    present,
    orphans: [...orphans].sort(),
    duplicates,
    misplaced,
    stale,
    invalidTopLevelKeys,
    invalidEventKeys,
  };
}

export interface AdapterWiringStatus {
  adapter: AdapterId;
  /** Settings file path, relative to the project root. */
  settingsFile: string;
  missing: HookEvent[];
  orphans: string[];
  duplicates: HookEvent[];
  misplaced: HookEvent[];
  stale: HookEvent[];
  invalidTopLevelKeys: string[];
  invalidEventKeys: string[];
  parseError?: string;
  /**
   * `opencode-plugin` install mode only: why the installed plugin differs from
   * what init writes now (stale source, missing/stale `harnery.json`, or a
   * foreign file at the harnery path). Hook-map fields stay empty for it.
   */
  pluginIssues?: string[];
}

function emptyWiringStatus(adapter: AdapterId, settingsFile: string): AdapterWiringStatus {
  return {
    adapter,
    settingsFile,
    missing: [],
    orphans: [],
    duplicates: [],
    misplaced: [],
    stale: [],
    invalidTopLevelKeys: [],
    invalidEventKeys: [],
  };
}

/**
 * Plugin-mode drift: the installed entry exists but is not what init would
 * write now. Absent entry → not opted in → null (mirrors the hook-map rule).
 * Without a resolvable package root the launcher cannot be compared, so only
 * the source freshness is judged.
 */
function pluginDrift(
  projectRoot: string,
  id: AdapterId,
  spec: AdapterSpec,
): AdapterWiringStatus | null {
  if (!existsSync(resolve(projectRoot, spec.settingsFile))) return null;
  const packageRoot = harneryPackageRoot();
  const check = checkOpenCodePlugin(projectRoot, {
    binName: resolveBinName(projectRoot),
    agentHook: packageRoot
      ? agentHookPathForProject(projectRoot, packageRoot, projectWiringOptions(projectRoot))
      : "agent-hook",
  });
  if (check.status === "fresh") return null;
  if (check.status === "missing") return null;
  return { ...emptyWiringStatus(id, spec.settingsFile), pluginIssues: check.issues };
}

/**
 * Inspect every adapter whose settings file exists under `projectRoot` and
 * return only those with *drift*. Read-only; never writes.
 *
 * Drift is reported only for a adapter the project has **already opted into** —
 * i.e. at least one harnery hook is already wired. A settings file with zero
 * harnery hooks just means this adapter isn't harnery-wired here (a bare
 * `.claude/settings.json` is a generic Claude Code file); that's `harn init`'s
 * job to surface on first run, not drift to nag about every session. A adapter
 * with no settings file at all, or an unparseable one, is skipped.
 */
export function loadAdapterWiring(projectRoot: string): AdapterWiringStatus[] {
  const out: AdapterWiringStatus[] = [];
  for (const [id, spec] of Object.entries(ADAPTER_SPECS) as [AdapterId, AdapterSpec][]) {
    if (spec.installMode === "opencode-plugin") {
      const drift = pluginDrift(projectRoot, id, spec);
      if (drift) out.push(drift);
      continue;
    }
    const settingsPath = resolve(projectRoot, spec.settingsFile);
    if (!existsSync(settingsPath)) continue;
    let settings: SettingsFile;
    try {
      settings = JSON.parse(readFileSync(settingsPath, "utf8")) as SettingsFile;
    } catch (error) {
      out.push({
        ...emptyWiringStatus(id, spec.settingsFile),
        parseError: (error as Error).message,
      });
      continue;
    }
    const packageRoot = harneryPackageRoot();
    const options = projectWiringOptions(projectRoot);
    const diff = diffWiring(
      settings,
      spec,
      packageRoot
        ? {
            agentHookPath: agentHookPathForProject(projectRoot, packageRoot, options),
            adapter: id,
            ...options,
          }
        : undefined,
    );
    if (diff.present.length === 0) continue; // not opted in → not drift
    if (
      diff.missing.length === 0 &&
      diff.orphans.length === 0 &&
      diff.duplicates.length === 0 &&
      diff.misplaced.length === 0 &&
      diff.stale.length === 0 &&
      diff.invalidTopLevelKeys.length === 0 &&
      diff.invalidEventKeys.length === 0
    ) {
      continue; // current
    }
    out.push({
      adapter: id,
      settingsFile: spec.settingsFile,
      missing: diff.missing,
      orphans: diff.orphans,
      duplicates: diff.duplicates,
      misplaced: diff.misplaced,
      stale: diff.stale,
      invalidTopLevelKeys: diff.invalidTopLevelKeys,
      invalidEventKeys: diff.invalidEventKeys,
    });
  }
  return out;
}

export interface AdapterWiringSummary {
  /** Adapters carrying at least one harnery hook. */
  wired: AdapterId[];
  /**
   * Adapters carrying none: no settings file at all, or a settings file with
   * none of ours in it. An unparseable file lands in neither list, since
   * `loadAdapterWiring` already reports that as drift.
   */
  unwired: AdapterId[];
}

/**
 * Classify every known adapter as wired or unwired, without judging whether an
 * unwired one is a problem.
 *
 * `loadAdapterWiring` stays deliberately silent about an adapter with zero
 * harnery hooks, because a bare settings file is not an opt-out signal and
 * nagging about it would false-warn every session. That silence is right in
 * isolation and wrong once you also know the adapter's CLI is installed: then
 * an agent can start a session here and register nothing. Splitting the fact
 * from the judgement lets a caller holding both (doctor) tell "not used here"
 * from "never wired" without changing what counts as drift.
 */
export function summarizeAdapterWiring(projectRoot: string): AdapterWiringSummary {
  const wired: AdapterId[] = [];
  const unwired: AdapterId[] = [];
  for (const [id, spec] of Object.entries(ADAPTER_SPECS) as [AdapterId, AdapterSpec][]) {
    const settingsPath = resolve(projectRoot, spec.settingsFile);
    if (!existsSync(settingsPath)) {
      unwired.push(id);
      continue;
    }
    if (spec.installMode === "opencode-plugin") {
      // The entry counts as wired only when harnery owns it; a foreign file at
      // that path is drift (surfaced by loadAdapterWiring), not a wiring.
      let content: string;
      try {
        content = readFileSync(settingsPath, "utf8");
      } catch {
        continue;
      }
      (isOwnedOpenCodePlugin(content) ? wired : unwired).push(id);
      continue;
    }
    let settings: SettingsFile;
    try {
      settings = JSON.parse(readFileSync(settingsPath, "utf8")) as SettingsFile;
    } catch {
      continue; // unparseable → already surfaced by loadAdapterWiring
    }
    (diffWiring(settings, spec).present.length > 0 ? wired : unwired).push(id);
  }
  return { wired, unwired };
}

/**
 * Resolve the harnery package version for context in nudges/checks. Walks up
 * from this module to the package root (works under Bun from `src/` and Node
 * from `dist/`). Returns "" if unresolved — callers omit it from the message.
 */
export function harneryVersion(): string {
  const root = harneryPackageRoot();
  if (!root) return "";
  try {
    const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
    if (pkg.name === "harnery" && typeof pkg.version === "string") return pkg.version;
  } catch {
    /* unreadable package metadata */
  }
  return "";
}

/** Resolve the package root from either src/ (Bun) or dist/ (Node). */
export function harneryPackageRoot(): string | null {
  try {
    let dir = dirname(fileURLToPath(import.meta.url));
    for (let i = 0; i < 8; i++) {
      try {
        const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
        if (pkg.name === "harnery") return dir;
      } catch {
        /* no package.json here, or not ours; keep walking up */
      }
      const parent = dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  } catch {
    /* import.meta.url unavailable or fs error */
  }
  return null;
}
