/**
 * `harn init`: idempotently wire harnery into a project.
 *
 * Two things a fresh consumer otherwise has to know to do by hand (both silent
 * if skipped):
 *   1. Create the `.harnery/` coord root; without it `findCoordRoot` returns
 *      null and every hook no-ops forever.
 *   2. Register the agent-hook entries in the adapter settings file.
 *
 * Wires every adapter in the resolved set (Claude Code `.claude/settings.json`,
 * Cursor `.cursor/hooks.json`, Codex `.codex/hooks.json`, or the OpenCode plugin
 * directory `.opencode/plugins/harnery/`): the per-adapter file path, event list,
 * and hook-entry shape all come from ADAPTER_SPECS. `--adapter` is repeatable (or
 * comma-separated, or `all`); with no flag, init wires every adapter whose CLI is
 * installed on this machine, plus any adapter the project already has wired, else
 * claude-code.
 *
 * `harn init` does both, non-destructively: it merges hook entries into an
 * existing settings file (preserving any other hooks) and skips entries that are
 * already wired, so it's safe to re-run. `--dry-run` previews without writing.
 */

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Command } from "commander";
import type { EmitContext } from "../commander.ts";
import { carryLiveCoordinationStateAcrossEpochV3 } from "../core/agents/live-authority-v3.ts";
import {
  codexWindowsBridgeConfig,
  DEFAULT_BIN_NAME,
  pinnedBinName,
  portableHookCommands,
  stripJsonComments,
} from "../core/config.ts";
import type { EventV3AutomaticEpochReplacementV3 } from "../core/events/v3/bootstrap.ts";
import { canonicalJsonV3 } from "../core/events/v3/canonical.ts";
import { ADAPTER_CAPABILITY_PROFILES_V3 } from "../core/events/v3/capabilities.ts";
import {
  type EventV3ControlState,
  eventV3ControlSchemaRefreshableV3,
  eventV3EpochNewerThanRuntimeV3,
} from "../core/events/v3/control.ts";
import {
  initializeEventLedgerV3,
  readEventV3ControlState,
  sha256V3,
} from "../core/events/v3/index.ts";
import {
  ADAPTER_SPECS,
  type AdapterId,
  type AdapterSpec,
  hookTimeoutFor,
} from "../core/hooks/adapter/events.ts";
import {
  checkOpenCodePlugin,
  installOpenCodePlugin,
} from "../core/hooks/adapter/opencode-plugin.ts";
import {
  agentHookPathForProject,
  applyCursorStopLoopLimit,
  CURSOR_STOP_FOLLOWUP_LOOP_LIMIT,
  commandWiresSubcommand,
  diffWiring,
  expectedCommandWindows,
  groupCommands,
  type HookGroup,
  hookCommand,
  hooksBucketKey,
  isAgentHookCommand,
  makeEntry,
  orderHandlerKeys,
  projectWiringOptions,
  type SettingsFile,
  settingsHooksMap,
  summarizeAdapterWiring,
  type WiringOptions,
} from "../core/hooks/adapter/wiring.ts";
import { detectInstalledAdapters } from "../core/run/adapters.ts";
import { applyIndexerExclusions } from "../lib/indexer-exclusions.ts";
import {
  type ApplyResult,
  applyInstructions,
  checkInstructions,
} from "../lib/instructions/apply.ts";
import { applyGitHooks, checkGitHooks } from "../lib/instructions/git-hooks.ts";
import { HostAddendumError } from "../lib/instructions/host-addendum.ts";

// This file is src/commands/init.ts → harnery package root is two levels up.
const HARNERY_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

interface InitOpts {
  adapter: string[];
  dryRun?: boolean;
  check?: boolean;
  instructionsOnly?: boolean;
  projectRoot?: string;
}

const ADAPTER_IDS = Object.keys(ADAPTER_SPECS) as AdapterId[];

/** Parse explicit `--adapter` values; `all` expands and order is preserved, deduplicated. */
function parseAdapterIds(requested: string[]): { adapters: AdapterId[]; error?: string } {
  const adapters: AdapterId[] = [];
  for (const raw of requested) {
    const ids = raw === "all" ? ADAPTER_IDS : [raw as AdapterId];
    for (const id of ids) {
      if (!(id in ADAPTER_SPECS)) {
        return {
          adapters: [],
          error: `Unknown adapter '${raw}'. Expected: ${ADAPTER_IDS.join(" | ")} | all.`,
        };
      }
      if (!adapters.includes(id)) adapters.push(id);
    }
  }
  return { adapters };
}

/**
 * Which adapters `init` should wire. An explicit `--adapter` wins. Without one:
 * every adapter whose CLI is installed on this machine, plus every adapter the
 * project already has wired (committed wiring stays current on a box whose CLI is
 * absent, e.g. CI). A machine with neither falls back to the historical
 * claude-code default. `installed` is injectable so tests never key on the host's
 * toolchain.
 */
export function resolveInitAdapters(
  projectRoot: string,
  requested: string[],
  installed?: AdapterId[],
): { adapters: AdapterId[]; error?: string } {
  if (requested.length > 0) return parseAdapterIds(requested);
  const detected = installed ?? detectInstalledAdapters();
  const wired = summarizeAdapterWiring(projectRoot).wired;
  const adapters = ADAPTER_IDS.filter((id) => detected.includes(id) || wired.includes(id));
  return { adapters: adapters.length > 0 ? adapters : ["claude-code"] };
}

/** Drift check for one adapter's runtime wiring (settings hooks or the OpenCode plugin). */
function checkAdapterHooks(
  projectRoot: string,
  adapter: AdapterId,
  bin: string,
): { drift: boolean; error: boolean; issues: string[] } {
  const spec = ADAPTER_SPECS[adapter];
  const options = projectWiringOptions(projectRoot);
  const agentHook = agentHookPathForProject(projectRoot, HARNERY_ROOT, options);
  if (spec.installMode === "opencode-plugin") {
    // No hooks map to diff: the plugin directory is the wiring.
    const plugin = checkOpenCodePlugin(projectRoot, { binName: bin, agentHook });
    if (plugin.status === "missing") {
      return {
        drift: true,
        error: false,
        issues: [`${spec.settingsFile}: missing (re-run \`init --adapter opencode\`)`],
      };
    }
    if (plugin.status === "foreign") return { drift: false, error: true, issues: plugin.issues };
    if (plugin.status === "stale") return { drift: true, error: false, issues: plugin.issues };
    return { drift: false, error: false, issues: [] };
  }
  const settingsPath = resolve(projectRoot, spec.settingsFile);
  if (!existsSync(settingsPath)) {
    return { drift: true, error: false, issues: [`${spec.settingsFile}: missing (re-run init)`] };
  }
  const issues: string[] = [];
  let drift = false;
  try {
    const settings = JSON.parse(readFileSync(settingsPath, "utf8")) as SettingsFile;
    const hookDiff = diffWiring(settings, spec, {
      agentHookPath: agentHook,
      adapter,
      ...options,
    });
    drift =
      hookDiff.missing.length > 0 ||
      hookDiff.stale.length > 0 ||
      hookDiff.duplicates.length > 0 ||
      hookDiff.misplaced.length > 0 ||
      hookDiff.orphans.length > 0 ||
      hookDiff.invalidTopLevelKeys.length > 0 ||
      hookDiff.invalidEventKeys.length > 0;
    if (hookDiff.missing.length > 0) {
      issues.push(
        `${spec.settingsFile}: missing hooks (${hookDiff.missing.map((e) => e.settingsKey).join(", ")})`,
      );
    }
    if (hookDiff.stale.length > 0) {
      issues.push(
        `${spec.settingsFile}: stale hook commands (${hookDiff.stale.map((e) => e.settingsKey).join(", ")})`,
      );
    }
    if (hookDiff.duplicates.length > 0) {
      issues.push(
        `${spec.settingsFile}: duplicate hooks (${hookDiff.duplicates.map((e) => e.settingsKey).join(", ")})`,
      );
    }
    if (hookDiff.misplaced.length > 0) {
      issues.push(
        `${spec.settingsFile}: hooks under the wrong event (${hookDiff.misplaced.map((e) => e.subcommand).join(", ")})`,
      );
    }
    if (hookDiff.orphans.length > 0) {
      issues.push(`${spec.settingsFile}: obsolete hooks (${hookDiff.orphans.join(", ")})`);
    }
    if (hookDiff.invalidTopLevelKeys.length > 0) {
      issues.push(
        `${spec.settingsFile}: invalid fields (${hookDiff.invalidTopLevelKeys.join(", ")})`,
      );
    }
    if (hookDiff.invalidEventKeys.length > 0) {
      issues.push(
        `${spec.settingsFile}: unsupported events (${hookDiff.invalidEventKeys.join(", ")})`,
      );
    }
  } catch (error) {
    return {
      drift: false,
      error: true,
      issues: [`${spec.settingsFile}: invalid JSON (${(error as Error).message})`],
    };
  }
  return { drift, error: false, issues };
}

/** Preserve first-seen order while dropping repeats (one pass per adapter repeats lines). */
function dedupe(values: string[]): string[] {
  return [...new Set(values)];
}

export function registerInitCommand(program: Command, emit: EmitContext, binName?: string): void {
  program
    .command("init")
    .description(
      "Bootstrap harnery in this project: create .harnery/, wire the adapter " +
        "hooks, and inject the agent-facing instructions block + skills " +
        "(idempotent; safe to re-run). Use --dry-run to preview, --check to " +
        "report drift without writing (exit 0 fresh / 2 drift / 1 error).",
    )
    .option(
      "--adapter <id>",
      "claude-code | cursor | codex | opencode | antigravity | all; repeatable or comma-separated. " +
        "Default: every adapter installed on this machine plus every adapter already wired, else claude-code",
      (value: string, previous: string[]) =>
        previous.concat(
          value
            .split(",")
            .map((id) => id.trim())
            .filter(Boolean),
        ),
      [] as string[],
    )
    .option("--dry-run", "Show what would change without writing")
    .option("--check", "Report managed-surface drift without writing; exit 0/2/1")
    .option(
      "--instructions-only",
      "Refresh only AGENTS.md regions and Harnery-owned skills; leave runtime wiring untouched",
    )
    .option("--project-root <path>", "Project root (default: git toplevel, else cwd)")
    .action((opts: InitOpts) => {
      const projectRoot = resolve(opts.projectRoot ?? gitTopLevel() ?? process.cwd());
      // A binName already pinned in this project's config.jsonc beats the
      // invoking CLI's name: the pin is a committed, deliberate declaration;
      // the invoking bin is circumstantial (any embedding host's CLI can run
      // init inside any checkout). Without this, re-running init from a host
      // CLI re-stamps the host's name into committed agent-facing surfaces.
      const bin = pinnedBinName(projectRoot) ?? (binName?.trim() ? binName : DEFAULT_BIN_NAME);

      // ── --instructions-only: committed guidance, never runtime wiring ────
      // Some hosts consume Harnery's managed instruction bundle without
      // enabling local adapter hooks or an event ledger. Keep this branch
      // before every coord-root, config, ledger, adapter-settings, and Git-hook
      // operation so its no-runtime-writes contract is structural.
      if (opts.instructionsOnly === true) {
        // Narrow by design: host sync tooling depends on one deterministic
        // guidance layout, so this mode stays single-adapter and never detects.
        const parsed = parseAdapterIds(opts.adapter);
        if (parsed.error) {
          emit.text(parsed.error);
          emit.setExitCode(1);
          return;
        }
        const adapter = parsed.adapters[0] ?? "claude-code";
        if (opts.check === true) {
          const { status, issues } = checkInstructions(projectRoot, { binName: bin, adapter });
          const head =
            status === "fresh"
              ? `${bin} init --instructions-only --check: instructions + skills are current`
              : status === "drift"
                ? `${bin} init --instructions-only --check: drift found (re-run \`init --instructions-only\` to refresh)`
                : `${bin} init --instructions-only --check: error`;
          const lines = issues.length
            ? `\n${issues.map((issue) => `  ✗ ${issue}`).join("\n")}`
            : "";
          emit.text(`${head}${lines}`);
          emit.setExitCode(status === "fresh" ? 0 : status === "drift" ? 2 : 1);
          return;
        }

        const dryRun = opts.dryRun === true;
        let applied: ApplyResult;
        try {
          applied = applyInstructions(projectRoot, { binName: bin, adapter, dryRun });
        } catch (err) {
          if (!(err instanceof HostAddendumError)) throw err;
          emit.text(`${bin} init --instructions-only: ${err.message}`);
          emit.setExitCode(1);
          return;
        }
        emit.text(
          renderInstructionsOnly(projectRoot, bin, dryRun, applied.actions, applied.warnings),
        );
        return;
      }

      const resolved = resolveInitAdapters(projectRoot, opts.adapter);
      if (resolved.error) {
        emit.text(resolved.error);
        emit.setExitCode(1);
        return;
      }
      const adapters = resolved.adapters;

      // ── --check: read-only drift report on every init-managed surface ─────
      if (opts.check === true) {
        const issues: string[] = [];
        let instructionStatus: "fresh" | "drift" | "error" = "fresh";
        let hookCheckError = false;
        let hookDrift = false;
        for (const adapter of adapters) {
          const instructions = checkInstructions(projectRoot, { binName: bin, adapter });
          if (instructions.status === "error") instructionStatus = "error";
          else if (instructions.status === "drift" && instructionStatus !== "error") {
            instructionStatus = "drift";
          }
          issues.push(...instructions.issues);
          const hooks = checkAdapterHooks(projectRoot, adapter, bin);
          hookCheckError = hookCheckError || hooks.error;
          hookDrift = hookDrift || hooks.drift;
          issues.push(...hooks.issues);
        }
        const gitHooks = checkGitHooks(projectRoot);
        if (gitHooks.status !== "fresh") issues.push(...gitHooks.issues);
        const ledger = readEventV3ControlState(projectRoot);
        if (ledger.state !== "active") {
          issues.push(
            // The closed line is matched verbatim by embedding hosts; name the reason only
            // for a ledger that is present and cannot be served.
            `event ledger V3 is ${ledger.state}${ledger.state === "invalid" ? ` (${ledger.reason})` : ""}`,
          );
        }
        const ledgerRuntimeIssues = eventLedgerV3RuntimeIssues(ledger);
        if (ledgerRuntimeIssues.length > 0) {
          issues.push(`event ledger V3 is runtime-stale (${ledgerRuntimeIssues.join(", ")})`);
        }
        const merged =
          instructionStatus === "error" || hookCheckError
            ? "error"
            : hookDrift ||
                instructionStatus === "drift" ||
                gitHooks.status !== "fresh" ||
                ledger.state !== "active" ||
                ledgerRuntimeIssues.length > 0
              ? "drift"
              : "fresh";
        const head =
          merged === "fresh"
            ? `${bin} init --check: hooks + instructions + skills + event ledger V3 are current`
            : merged === "drift"
              ? `${bin} init --check: drift found (re-run \`init\` to refresh)`
              : `${bin} init --check: error`;
        const lines = issues.length
          ? `\n${dedupe(issues)
              .map((i) => `  ✗ ${i}`)
              .join("\n")}`
          : "";
        emit.text(`${head}${lines}`);
        emit.setExitCode(merged === "fresh" ? 0 : merged === "drift" ? 2 : 1);
        return;
      }

      const dryRun = opts.dryRun === true;
      const actions: string[] = [];

      // ── 1. coord root ──────────────────────────────────────────────────────
      const coordDir = resolve(projectRoot, ".harnery");
      if (existsSync(coordDir)) {
        actions.push("· .harnery/ already exists");
      } else if (dryRun) {
        actions.push("+ would create .harnery/ (+ .harnery/.gitignore)");
      } else {
        mkdirSync(coordDir, { recursive: true });
        // Runtime state is machine-local; don't let consumers commit heartbeats.
        writeFileSync(resolve(coordDir, ".gitignore"), "*\n!.gitignore\n");
        actions.push("+ created .harnery/ (+ .harnery/.gitignore)");
      }

      // ── 1a′. editor indexer exclusions ─────────────────────────────────────
      // .harnery/.gitignore keeps git-aware tools out, but Cursor's codebase
      // indexer and the VS Code/Cursor file watcher do not respect gitignore.
      // A busy coord root holds enough ledger events and artifacts to become a
      // boot-time indexing storm, so exclude it from both here.
      actions.push(...applyIndexerExclusions(projectRoot, dryRun));

      // ── 1a″. machine-local config stays out of git ─────────────────────────
      // `.harnery/config.local.jsonc` holds one machine's overrides. A host
      // that un-ignores parts of `.harnery/` (to commit config.jsonc) must
      // still ignore it, or one laptop's tuning ships to everyone.
      {
        const ignored = ensureLocalConfigIgnored(projectRoot, dryRun);
        if (ignored) actions.push(ignored);
      }

      // ── 1b. stamp the host bin name ────────────────────────────────────────
      // The coord binaries (agent-hook/agent-coord) and web UI run as harnery
      // itself, so they can't see a consumer CLI's name; they read it back from
      // config.jsonc. Standalone `harn` is the resolver's default, so only a
      // consumer (bin ≠ "harn") needs the stamp. `bin` already honors an
      // existing pin, so this never overwrites a deliberate config value.
      if (bin !== DEFAULT_BIN_NAME) {
        const configPath = resolve(coordDir, "config.jsonc");
        const stamp = stampBinName(configPath, bin, dryRun);
        if (stamp) actions.push(stamp);
      }

      // ── 1c. workflow billing default ───────────────────────────────────────
      // Every init'd project gets `workflow.subscriptionOnly: true`: workflow
      // children ride the logged-in (subscription) adapter auth, and the pin
      // makes per-token API billing structurally impossible unless the project
      // deliberately flips it. A committed `workflow` key of any shape is a
      // deliberate choice and is never touched.
      {
        const stamp = stampWorkflowDefaults(resolve(coordDir, "config.jsonc"), dryRun);
        if (stamp) actions.push(stamp);
      }

      // ── 1d. universal V3 event ledger ────────────────────────────────────
      const ledgerPresent = readEventV3ControlState(projectRoot);
      const ledgerUnservable = eventLedgerV3UnservableReason(ledgerPresent);
      if (ledgerUnservable) {
        // init never archives an epoch it cannot serve except on the schema
        // verdict the routing boundary refreshes. Report it and continue with
        // the rest of init; replacing takes the approved command.
        actions.push(
          `! event ledger V3 is invalid (${ledgerUnservable}); init leaves it in place. ` +
            (eventV3EpochNewerThanRuntimeV3(ledgerPresent)
              ? "A newer Harnery release probably wrote it, so update this installation. Only if no " +
                `release can read it, replace it with \`${bin} ledger-v3 initialize --force-new-epoch --yes\``
              : `Replace it with \`${bin} ledger-v3 initialize --force-new-epoch --yes\` ` +
                `or recover it with \`${bin} ledger-v3 recover\``),
        );
      } else if (dryRun) {
        const ledger = readEventV3ControlState(projectRoot);
        const runtimeIssues = eventLedgerV3RuntimeIssues(ledger);
        actions.push(
          ledger.state === "active" && runtimeIssues.length === 0
            ? "· event ledger V3 is active"
            : runtimeIssues.length > 0
              ? `+ would refresh event ledger V3 runtime profile (${runtimeIssues.join(", ")})`
              : `+ would initialize event ledger V3 (current state: ${ledger.state})`,
        );
      } else {
        const harneryBuild = gitBuild(HARNERY_ROOT);
        const ledgerBefore = readEventV3ControlState(projectRoot);
        const runtimeIssues = eventLedgerV3RuntimeIssues(ledgerBefore);
        const initialized = initializeEventLedgerV3({
          coordRoot: projectRoot,
          harneryBuild,
          hostBuild: gitBuild(projectRoot),
          configDigest: digestConfig(resolve(coordDir, "config.jsonc")),
          approvalRecordId: "harnery-init-v3-universal",
          // Judged under the bootstrap lease and again under the append lease.
          replacement: initEventLedgerV3Replacement(),
        });
        if (initialized.reopened_sessions?.length) {
          carryLiveCoordinationStateAcrossEpochV3(projectRoot, initialized.reopened_sessions);
        }
        actions.push(
          initialized.archived_epoch
            ? `+ refreshed event ledger V3 runtime profile (${runtimeIssues.join(", ")}); archived the prior epoch intact`
            : initialized.initialized
              ? "+ initialized event ledger V3"
              : "· event ledger V3 already active",
        );
      }

      // ── 2. adapter hooks ───────────────────────────────────────────────────
      for (const adapter of adapters) {
        const spec = ADAPTER_SPECS[adapter];
        const settingsPath = resolve(projectRoot, spec.settingsFile);
        const portableCommands = portableHookCommands(projectRoot);
        const agentHook = agentHookPathForProject(projectRoot, HARNERY_ROOT, { portableCommands });

        if (spec.installMode === "opencode-plugin") {
          // OpenCode has no hooks map. Install the plugin directory instead; the
          // instructions + skills step below still runs (AGENTS.md and
          // .agents/skills are read natively, so no shim or mirror is needed).
          const plugin = installOpenCodePlugin(projectRoot, { binName: bin, agentHook, dryRun });
          if (plugin.error) {
            emit.text(plugin.error);
            emit.setExitCode(1);
            return;
          }
          actions.push(...plugin.actions);
        } else {
          let settings: SettingsFile;
          if (existsSync(settingsPath)) {
            try {
              settings = JSON.parse(readFileSync(settingsPath, "utf8")) as SettingsFile;
            } catch (err) {
              emit.text(
                `✗ ${rel(projectRoot, settingsPath)} exists but isn't valid JSON; refusing to ` +
                  `overwrite. Fix it and re-run.\n  (${(err as Error).message})`,
              );
              emit.setExitCode(1);
              return;
            }
          } else {
            settings = {};
          }
          const bridge = codexWindowsBridgeConfig(projectRoot);
          if (bridge.error && spec.windowsBridgeHooks) {
            actions.push(
              `⚠ ${bridge.error}; writing ${adapter} hooks without the Windows bridge command`,
            );
          }
          const { wired, already, removed, upgraded } = wireHooks(
            settings,
            spec,
            agentHook,
            adapter,
            { windowsBridgeEntryPoint: bridge.entryPoint, portableCommands },
          );

          if (wired === 0 && removed === 0 && upgraded === 0) {
            actions.push(
              `· all ${spec.events.length} ${adapter} hooks already wired in ${rel(projectRoot, settingsPath)}`,
            );
          } else if (dryRun) {
            actions.push(
              `+ would wire ${wired} hook(s), upgrade ${upgraded} stale command(s), and remove ` +
                `${removed} obsolete/duplicate command(s) in ${rel(projectRoot, settingsPath)} (${already} already present)`,
            );
          } else {
            mkdirSync(dirname(settingsPath), { recursive: true });
            writeFileSync(settingsPath, `${JSON.stringify(settings, null, 2)}\n`);
            actions.push(
              `+ wired ${wired} hook(s), upgraded ${upgraded} stale command(s), and removed ` +
                `${removed} obsolete/duplicate command(s) in ${rel(projectRoot, settingsPath)} (${already} already present)`,
            );
          }
          const authorizationReview = codexHookReviewAction(adapter);
          if (authorizationReview) actions.push(authorizationReview);
        }
      }

      // ── 3. agent-facing instructions block + skills ────────────────────────
      // Idempotent per adapter: the AGENTS.md block is adapter-independent, the
      // harn-* skills land in each adapter's directory, and the CLAUDE.md shim and
      // Cursor rule exist only for their own adapter. A misconfigured host addendum
      // aborts here rather than half-writing: the apply step validates the
      // configured source before it touches a file, so a bad path leaves the repo
      // exactly as it found it.
      const warnings: string[] = [];
      for (const adapter of adapters) {
        let applied: ApplyResult;
        try {
          applied = applyInstructions(projectRoot, { binName: bin, adapter, dryRun });
        } catch (err) {
          if (!(err instanceof HostAddendumError)) throw err;
          emit.text(`${bin} init: ${err.message}`);
          emit.setExitCode(1);
          return;
        }
        actions.push(...applied.actions);
        warnings.push(...applied.warnings);
      }

      // ── 4. git-hook managed regions ────────────────────────────────────────
      // Same lifecycle contract as the instructions block: the coordination
      // content of the consumer's git hooks is machine-owned and versioned;
      // everything else in those files belongs to the host.
      const gitHooks = applyGitHooks(projectRoot, { dryRun });
      actions.push(...gitHooks.actions);

      emit.text(
        render(
          projectRoot,
          bin,
          dryRun,
          dedupe(actions),
          dedupe([...warnings, ...gitHooks.warnings]),
        ),
      );
    });
}

function gitBuild(root: string): string {
  const result = spawnSync("git", ["-C", root, "rev-parse", "HEAD"], {
    windowsHide: true,
    encoding: "utf8",
    timeout: 5000,
  });
  const commit = result.status === 0 ? result.stdout.trim() : "";
  return /^[0-9a-f]{40,64}$/.test(commit)
    ? commit
    : createHash("sha256").update(resolve(root)).digest("hex");
}

function digestConfig(path: string): `sha256:${string}` {
  return sha256V3(existsSync(path) ? readFileSync(path) : Buffer.from("{}\n"));
}

/**
 * Runtime contracts bound into an immutable V3 epoch. `init` replaces the
 * epoch only on the verdicts the routing boundary refreshes: a genesis schema
 * from before a breaking change, or a changed adapter capability contract. An
 * epoch on any schema of the runtime's additive group is served as it is, and
 * a new Harnery build alone keeps the current epoch and its live session
 * generations. The schema judgment is the control reader's (ADR 0245); this
 * function compares no digests itself.
 */
export function eventLedgerV3RuntimeIssues(control: EventV3ControlState): string[] {
  if (eventV3ControlSchemaRefreshableV3(control)) return ["schema digest"];
  if (control.state !== "active") return [];
  const issues: string[] = [];
  const profile = control.genesis.profile;
  const expectedCapabilities = Object.values(ADAPTER_CAPABILITY_PROFILES_V3).map((value) =>
    sha256V3(canonicalJsonV3(value)),
  );
  if (
    expectedCapabilities.some(
      (digest) => !profile.adapter_capability_profile_digests.includes(digest),
    )
  ) {
    issues.push("adapter capabilities");
  }
  return issues;
}

/**
 * How `init` replaces an epoch: automatically, and only while the epoch present
 * has a runtime issue `init` refreshes. Never an epoch it cannot serve.
 */
export function initEventLedgerV3Replacement(): EventV3AutomaticEpochReplacementV3 {
  return {
    kind: "automatic",
    cause: "init_refresh",
    replaces: (current) => eventLedgerV3RuntimeIssues(current).length > 0,
  };
}

/**
 * The control reason of an epoch that is present but that `init` must not
 * replace: any invalid state other than the refreshable schema verdict.
 */
export function eventLedgerV3UnservableReason(control: EventV3ControlState): string | undefined {
  if (control.state !== "invalid" || eventV3ControlSchemaRefreshableV3(control)) return undefined;
  return control.reason;
}

export function codexHookReviewAction(adapter: AdapterId): string | null {
  if (adapter !== "codex") return null;
  return (
    "! Codex authorizes hook commands separately. Before starting work, review them in " +
    "the terminal UI with `/hooks` or in Codex Desktop under Settings > Hooks. " +
    "After approval, start a fresh task so SessionStart can run."
  );
}

/**
 * Merge agent-hook entries into a adapter settings object in place, idempotently.
 * Preserves every existing hook; rewrites events already wired to
 * `agent-hook <subcommand>` when their command string is stale (e.g. an older
 * harnery wired a bare relative path). Honors the adapter's entry shape
 * (Claude/Codex nest under an inner `hooks` array; Cursor uses a flat
 * `{ command }`) and ensures the root `version` key when the adapter requires
 * one. Pure (no fs/git) so it's unit-testable.
 *
 * Token-aware matching keeps `stop` from matching `stop-failure`.
 */
export function wireHooks(
  settings: SettingsFile,
  spec: AdapterSpec,
  agentHookPath: string,
  adapter: AdapterId,
  options?: WiringOptions,
): { wired: number; already: number; removed: number; upgraded: number } {
  if (spec.rootVersion !== undefined && settings.version === undefined) {
    settings.version = spec.rootVersion;
  }
  const bucketKey = hooksBucketKey(spec);
  let hooksMap = settingsHooksMap(settings, spec);
  if (!hooksMap) {
    hooksMap = {};
    settings[bucketKey] = hooksMap;
  }
  let wired = 0;
  let already = 0;
  let removed = 0;
  let upgraded = 0;
  for (const { subcommand } of spec.legacyEvents ?? []) {
    for (const settingsKey of Object.keys(hooksMap)) {
      removed += removeCommandsFromKey(hooksMap, settingsKey, (command) =>
        commandWiresSubcommand(command, subcommand),
      );
    }
  }
  for (const { settingsKey, subcommand, grouped } of spec.events) {
    const command = hookCommand(spec, agentHookPath, subcommand, adapter, options);
    const timeout = hookTimeoutFor(spec, subcommand);
    const commandWindows = expectedCommandWindows(
      spec,
      agentHookPath,
      subcommand,
      adapter,
      options,
    );
    const handlerFields = {
      timeout,
      commandWindows,
      windowsBridge: spec.windowsBridgeHooks === true,
      antigravity: spec.entryShape === "antigravity",
      grouped: grouped === true,
    };
    let present = false;
    for (const key of Object.keys(hooksMap)) {
      if (key === settingsKey) continue;
      removed += removeCommandsFromKey(hooksMap, key, (candidate) =>
        commandWiresSubcommand(candidate, subcommand),
      );
    }
    const rawGroups = hooksMap[settingsKey];
    const groups = Array.isArray(rawGroups) ? rawGroups : [];
    const nextGroups: HookGroup[] = [];
    for (const group of groups) {
      const normalized = normalizeEventGroup(group, subcommand, command, handlerFields, present);
      if (normalized.found && !present) present = true;
      upgraded += normalized.upgraded;
      removed += normalized.removed;
      if (normalized.group) nextGroups.push(normalized.group);
    }
    if (nextGroups.length > 0) hooksMap[settingsKey] = nextGroups;
    else delete hooksMap[settingsKey];
    if (present) {
      already++;
      continue;
    }
    const current = Array.isArray(hooksMap[settingsKey]) ? hooksMap[settingsKey] : [];
    current.push(
      makeEntry(
        spec.entryShape,
        command,
        spec.entryShape === "cursor" && subcommand === "stop"
          ? { loop_limit: CURSOR_STOP_FOLLOWUP_LOOP_LIMIT }
          : { timeout, commandWindows, grouped },
      ),
    );
    hooksMap[settingsKey] = current;
    wired++;
  }
  return { wired, already, removed, upgraded };
}

/**
 * The canonical hook command for one event. When the adapter exports a
 * project-dir env var to hook processes (Claude Code's CLAUDE_PROJECT_DIR),
 * anchor the agent-hook path on it: hook processes inherit the session
 * shell's cwd, which follows `cd` away from the project root — a bare
 * relative path silently fails to spawn from there (no events, no image
 * capture, no guards). `:-.` keeps the command working on adapter versions
 * that don't set the var. Only the env expansion is quoted so the
 * `agent-hook <subcommand> ` wiring match stays byte-identical.
 */
function normalizeEventGroup(
  group: HookGroup,
  subcommand: string,
  canonical: string,
  fields: {
    timeout?: number;
    commandWindows?: string;
    windowsBridge: boolean;
    antigravity?: boolean;
    grouped?: boolean;
  },
  alreadyFound: boolean,
): { group: HookGroup | null; found: boolean; upgraded: number; removed: number } {
  let found = false;
  let upgraded = 0;
  let removed = 0;
  if ("command" in group && typeof group.command === "string") {
    if (commandWiresSubcommand(group.command, subcommand)) {
      if (alreadyFound) return { group: null, found: true, upgraded: 0, removed: 1 };
      // Antigravity tool events require a `{ matcher: "*", hooks: [...] }`
      // wrapper; upgrade a flat handler if one drifted in.
      if (fields.antigravity && fields.grouped) {
        return {
          group: makeEntry("antigravity", canonical, { timeout: fields.timeout, grouped: true }),
          found: true,
          upgraded: 1,
          removed: 0,
        };
      }
      found = true;
      if (group.command !== canonical) {
        group.command = canonical;
        upgraded++;
      }
      if (fields.antigravity) {
        if (group.type !== "command") {
          group.type = "command";
          upgraded++;
        }
        if (fields.timeout !== undefined && group.timeout !== fields.timeout) {
          group.timeout = fields.timeout;
          upgraded++;
        }
      }
      if (!fields.antigravity && applyCursorStopLoopLimit(group, subcommand)) upgraded++;
    }
  }
  if ("hooks" in group && Array.isArray(group.hooks)) {
    const kept = [] as typeof group.hooks;
    for (const original of group.hooks) {
      let hook = original;
      if (typeof hook.command !== "string" || !commandWiresSubcommand(hook.command, subcommand)) {
        kept.push(hook);
        continue;
      }
      if (alreadyFound || found) {
        removed++;
        continue;
      }
      found = true;
      let changed = false;
      if (hook.command !== canonical) {
        hook.command = canonical;
        changed = true;
      }
      if (fields.timeout !== undefined && hook.timeout !== fields.timeout) {
        hook.timeout = fields.timeout;
        changed = true;
      }
      if (fields.antigravity && fields.grouped && group.matcher !== "*") {
        group.matcher = "*";
        changed = true;
      }
      // Harnery owns commandWindows on its own handlers for adapters that run
      // it: write the opted-in command, or remove one a project opted out of.
      if (fields.windowsBridge && hook.commandWindows !== fields.commandWindows) {
        if (fields.commandWindows === undefined) delete hook.commandWindows;
        else hook.commandWindows = fields.commandWindows;
        changed = true;
      }
      if (changed) {
        hook = orderHandlerKeys(hook);
        upgraded++;
      }
      kept.push(hook);
    }
    group.hooks = kept;
    if (group.hooks.length === 0) return { group: null, found, upgraded, removed };
  }
  return { group, found, upgraded, removed };
}

/** Remove matching command handlers while preserving unrelated handlers in a mixed group. */
function removeCommandsFromKey(
  hooksMap: Record<string, HookGroup[]>,
  settingsKey: string,
  predicate: (command: string) => boolean,
): number {
  const groups = hooksMap[settingsKey];
  if (!Array.isArray(groups)) return 0;
  let removed = 0;
  const kept: HookGroup[] = [];
  for (const group of groups) {
    if ("command" in group && typeof group.command === "string") {
      if (predicate(group.command)) removed++;
      else kept.push(group);
      continue;
    }
    if ("hooks" in group && Array.isArray(group.hooks)) {
      const handlers = group.hooks.filter((hook) => {
        if (typeof hook.command !== "string" || !predicate(hook.command)) return true;
        removed++;
        return false;
      });
      group.hooks = handlers;
      if (handlers.length > 0) kept.push(group);
      continue;
    }
    kept.push(group);
  }
  if (kept.length === 0) delete hooksMap[settingsKey];
  else hooksMap[settingsKey] = kept;
  return removed;
}

/**
 * Inverse of {@link wireHooks}: strip every harnery-owned hook entry from a
 * settings object in place, idempotently. A hook is "harnery's" when its command
 * contains `agent-hook ` (the trailing space matches `agent-hook <subcommand>`),
 * so any non-harnery hook the consumer added is preserved. Emptied
 * `hooks[settingsKey]` arrays are dropped; an emptied bucket object is dropped
 * entirely. Pure (no fs) so it's unit-testable. Returns the count removed and
 * the count of non-harnery hooks left behind.
 */
export function unwireHooks(
  settings: SettingsFile,
  spec?: Pick<AdapterSpec, "hooksBucketKey">,
): { removed: number; remaining: number } {
  const bucketKey = hooksBucketKey(spec);
  const hooksMap = settingsHooksMap(settings, spec);
  if (!hooksMap) return { removed: 0, remaining: 0 };
  let removed = 0;
  for (const key of Object.keys(hooksMap)) {
    removed += removeCommandsFromKey(hooksMap, key, isAgentHookCommand);
  }
  let remaining = 0;
  for (const groups of Object.values(hooksMap)) {
    if (Array.isArray(groups)) remaining += groups.flatMap(groupCommands).length;
  }
  // drop the now-empty hooks bucket so callers see a clean shape
  const nonEmptyKeys = Object.keys(hooksMap).filter((k) => k !== "enabled");
  if (nonEmptyKeys.length === 0) delete settings[bucketKey];
  return { removed, remaining };
}

/**
 * Idempotently record `binName` in `.harnery/config.jsonc`, preserving any
 * existing JSONC comments and the `files` section. Returns an action line, or
 * null when nothing changed. Three cases:
 *   - file absent → write a minimal commented stub;
 *   - `binName` already present + matching → no-op;
 *   - present-but-different value → comment-safe in-place value swap;
 *   - key absent → splice it in as the first key (comment-safe).
 */
export function stampBinName(configPath: string, binName: string, dryRun: boolean): string | null {
  const rel = (p: string) => relative(dirname(dirname(configPath)), p) || p;
  const quoted = JSON.stringify(binName);

  if (!existsSync(configPath)) {
    if (dryRun) return `+ would stamp binName "${binName}" into ${rel(configPath)}`;
    writeFileSync(
      configPath,
      `{\n  // Host CLI bin name, surfaced in agent-facing prompts + nudges.\n  "binName": ${quoted}\n}\n`,
    );
    return `+ stamped binName "${binName}" into ${rel(configPath)}`;
  }

  let raw: string;
  try {
    raw = readFileSync(configPath, "utf8");
  } catch {
    return null;
  }
  let parsed: { binName?: unknown } & Record<string, unknown>;
  try {
    parsed = (JSON.parse(stripJsonComments(raw)) as typeof parsed) ?? {};
  } catch {
    // Unparseable config: don't clobber it; leave the bin name to env/manual fix.
    return `· ${rel(configPath)} isn't valid JSONC; skipped binName stamp`;
  }

  if (parsed.binName === binName) return null;

  if (typeof parsed.binName === "string") {
    // Existing value differs; swap it in place (keeps comments + layout).
    const next = raw.replace(/("binName"\s*:\s*)"(?:[^"\\]|\\.)*"/, `$1${quoted}`);
    if (dryRun) return `~ would update binName → "${binName}" in ${rel(configPath)}`;
    writeFileSync(configPath, next);
    return `~ updated binName → "${binName}" in ${rel(configPath)}`;
  }

  // No binName key yet; splice it as the first key.
  const keys = Object.keys(parsed);
  let next: string;
  if (keys.length === 0) {
    next = `{\n  "binName": ${quoted}\n}\n`;
  } else {
    // Insert after the first structural `{` (skipping leading ws + comments).
    const at = firstBraceIndex(raw);
    if (at < 0) return `· ${rel(configPath)} has no object literal; skipped binName stamp`;
    next = `${raw.slice(0, at + 1)}\n  "binName": ${quoted},${raw.slice(at + 1)}`;
  }
  if (dryRun) return `+ would add binName "${binName}" to ${rel(configPath)}`;
  writeFileSync(configPath, next);
  return `+ added binName "${binName}" to ${rel(configPath)}`;
}

/** The commented workflow-billing default block init stamps into config.jsonc. */
const WORKFLOW_DEFAULT_BLOCK =
  `  // Workflow children ride the logged-in (subscription) adapter auth; this pin\n` +
  `  // scrubs API-key vars from child envs so runs can never bill per-token rates.\n` +
  `  // Key-only hosts (CI): set false, or HARNERY_WORKFLOW_SUBSCRIPTION_ONLY=0.\n` +
  `  "workflow": { "subscriptionOnly": true }`;

/**
 * Idempotently pin `workflow.subscriptionOnly: true` in `.harnery/config.jsonc`
 * (see `workflowSubscriptionOnly()` in core/config.ts and the `workflow run`
 * billing safeguards). Same comment-preserving discipline as `stampBinName`.
 * A `workflow` key of ANY shape (including `subscriptionOnly: false`) is a
 * deliberate project choice and is left alone.
 */
export function stampWorkflowDefaults(configPath: string, dryRun: boolean): string | null {
  const rel = (p: string) => relative(dirname(dirname(configPath)), p) || p;

  if (!existsSync(configPath)) {
    if (dryRun) return `+ would pin workflow.subscriptionOnly in ${rel(configPath)}`;
    writeFileSync(configPath, `{\n${WORKFLOW_DEFAULT_BLOCK}\n}\n`);
    return `+ pinned workflow.subscriptionOnly: true in ${rel(configPath)}`;
  }

  let raw: string;
  try {
    raw = readFileSync(configPath, "utf8");
  } catch {
    return null;
  }
  let parsed: { workflow?: unknown } & Record<string, unknown>;
  try {
    parsed = (JSON.parse(stripJsonComments(raw)) as typeof parsed) ?? {};
  } catch {
    return `· ${rel(configPath)} isn't valid JSONC; skipped workflow.subscriptionOnly pin`;
  }

  if ("workflow" in parsed) return null; // deliberate config; never touch

  const at = firstBraceIndex(raw);
  if (at < 0) return `· ${rel(configPath)} has no object literal; skipped workflow pin`;
  const keys = Object.keys(parsed);
  const next =
    keys.length === 0
      ? `{\n${WORKFLOW_DEFAULT_BLOCK}\n}\n`
      : `${raw.slice(0, at + 1)}\n${WORKFLOW_DEFAULT_BLOCK},${raw.slice(at + 1)}`;
  if (dryRun) return `+ would pin workflow.subscriptionOnly in ${rel(configPath)}`;
  writeFileSync(configPath, next);
  return `+ pinned workflow.subscriptionOnly: true in ${rel(configPath)}`;
}

/** Index of the first structural `{`, skipping leading whitespace + comments. */
function firstBraceIndex(raw: string): number {
  let i = 0;
  while (i < raw.length) {
    const ch = raw[i];
    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") {
      i++;
    } else if (ch === "/" && raw[i + 1] === "/") {
      while (i < raw.length && raw[i] !== "\n") i++;
    } else if (ch === "/" && raw[i + 1] === "*") {
      i += 2;
      while (i < raw.length && !(raw[i] === "*" && raw[i + 1] === "/")) i++;
      i += 2;
    } else if (ch === "{") {
      return i;
    } else {
      return -1;
    }
  }
  return -1;
}

function render(
  projectRoot: string,
  bin: string,
  dryRun: boolean,
  actions: string[],
  warnings: string[] = [],
): string {
  const head = dryRun ? `${bin} init (dry run): no changes written` : `${bin} init`;
  const warnBlock = warnings.length ? `\n${warnings.map((w) => `  ! ${w}`).join("\n")}` : "";
  const tail = dryRun
    ? "\nRe-run without --dry-run to apply."
    : `\nDone. Start a session and check \`${bin} agents whoami\`.`;
  return `${head}\n  root: ${projectRoot}\n${actions.map((a) => `  ${a}`).join("\n")}${warnBlock}${tail}`;
}

function renderInstructionsOnly(
  projectRoot: string,
  binName: string,
  dryRun: boolean,
  actions: string[],
  warnings: string[] = [],
): string {
  const head = dryRun
    ? `${binName} init --instructions-only (dry run): no changes written`
    : `${binName} init --instructions-only`;
  const warnBlock = warnings.length
    ? `\n${warnings.map((warning) => `  ! ${warning}`).join("\n")}`
    : "";
  const tail = dryRun
    ? "\nRe-run without --dry-run to apply."
    : "\nDone. Adapter hooks, managed Git hooks, configuration, and event ledger state were left unchanged.";
  return `${head}\n  root: ${projectRoot}\n${actions.map((action) => `  ${action}`).join("\n")}${warnBlock}${tail}`;
}

function gitTopLevel(): string | null {
  const r = spawnSync("git", ["rev-parse", "--show-toplevel"], {
    encoding: "utf8",
    windowsHide: true,
  });
  const out = r.status === 0 ? r.stdout.trim() : "";
  return out || null;
}

function rel(root: string, p: string): string {
  const r = relative(root, p);
  return r || p;
}

/**
 * Make sure `.harnery/config.local.jsonc` is git-ignored. Asks git whether the
 * path is ignored (`check-ignore --no-index`, so the file need not exist);
 * when it is not, appends the name to `.harnery/.gitignore`. Returns the
 * action line, or null when nothing was needed or the root is not a git
 * checkout.
 */
export function ensureLocalConfigIgnored(projectRoot: string, dryRun: boolean): string | null {
  const rel = ".harnery/config.local.jsonc";
  const probe = spawnSync("git", ["-C", projectRoot, "check-ignore", "-q", "--no-index", rel], {
    encoding: "utf8",
    windowsHide: true,
    stdio: ["ignore", "ignore", "ignore"],
  });
  // 0 = already ignored; anything but 1 (not ignored) means no usable git here.
  if (probe.status !== 1) return null;
  const gitignore = resolve(projectRoot, ".harnery", ".gitignore");
  if (dryRun) return "+ would add config.local.jsonc to .harnery/.gitignore";
  let body = "";
  try {
    body = existsSync(gitignore) ? readFileSync(gitignore, "utf8") : "";
  } catch {
    return null;
  }
  const sep = body === "" || body.endsWith("\n") ? "" : "\n";
  mkdirSync(dirname(gitignore), { recursive: true });
  writeFileSync(gitignore, `${body}${sep}config.local.jsonc\n`);
  return "+ added config.local.jsonc to .harnery/.gitignore (machine-local overrides)";
}
