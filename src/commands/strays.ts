import type { Command } from "commander";
import type { EmitContext, HarneryProgramContext } from "../commander.ts";
import { monorepoRoot, resolveOwner } from "../core/agents/index.ts";
import { readLiveCoordinationRow } from "../core/agents/state/live-coordination-view.ts";
import type { ArtifactActor } from "../core/artifacts/index.ts";
import { resolveBinName } from "../core/config.ts";
import {
  applyDiscard,
  createStrayHold,
  DEFAULT_MIN_AGE_HOURS,
  HOLD_RETENTION_DAYS,
  listStrayHolds,
  planDiscard,
  readLiveClaims,
  repoTargets,
  resolveHoldDir,
  restoreHold,
  type StrayEntry,
  scanStrays,
} from "../core/strays/index.ts";

interface Roots {
  repoRoot: string;
  coordRoot: string;
  bin: string;
}

export function registerStraysCommand(
  program: Command,
  emit: EmitContext,
  context?: HarneryProgramContext,
): void {
  const root = program
    .command("strays")
    .description(
      "Find changed or untracked files no live agent claims; discard them reversibly or restore a discard",
    );

  root
    .command("list")
    .description("List unclaimed changed and untracked files older than the age window (read-only)")
    .option(
      "--min-age-hours <n>",
      `Report paths unchanged for at least this many hours (default ${DEFAULT_MIN_AGE_HOURS})`,
    )
    .option("--all", "Report every unclaimed changed or untracked path, whatever its age")
    .option("--json", "Emit the full report as JSON")
    .action((opts: { minAgeHours?: string; all?: boolean; json?: boolean }) =>
      run(emit, "strays_list_failed", () => {
        const roots = resolveRoots(context);
        const minAgeHours = opts.all
          ? 0
          : opts.minAgeHours === undefined
            ? DEFAULT_MIN_AGE_HOURS
            : parseHours(opts.minAgeHours);
        const claims = readLiveClaims(roots.coordRoot);
        const report = scanStrays(repoTargets(roots.repoRoot, context?.submodules), {
          minAgeHours,
          claims,
        });
        if (opts.json) {
          emit.config({ format: "json" });
          emit.data(report);
          return;
        }
        const lines: string[] = [];
        if (!report.claims_verified)
          lines.push(
            "Warning: live claims could not be verified; no path is shown as held. Discard stays refused until they can be.",
          );
        lines.push(
          report.strays.length
            ? `${report.strays.length} stray path(s) unchanged for ${minAgeHours}h or more and claimed by no live agent:`
            : `No stray paths unchanged for ${minAgeHours}h or more.`,
          ...report.strays.map(formatEntry),
        );
        if (report.recent.length)
          lines.push(`${report.recent.length} more changed within ${minAgeHours}h (left alone).`);
        if (report.held.length)
          lines.push(`${report.held.length} claimed by a live agent (left alone).`);
        if (report.strays.length)
          lines.push(
            `Commit what belongs, or preview a reversible discard with \`${roots.bin} strays discard <paths...>\`. Nothing here is committed automatically.`,
          );
        emit.text(lines.join("\n"));
      }),
    );

  root
    .command("discard <paths...>")
    .description(
      "Preview, or with --yes apply, a reversible discard: copy each path into a stray-hold artifact, then revert or remove it",
    )
    .option("--yes", "Apply the discard; without it this is a preview")
    .option("--reason <text>", "Why these paths are being discarded", "unclaimed stray files")
    .option("--json", "Emit the plan or result as JSON")
    .action((paths: string[], opts: { yes?: boolean; reason: string; json?: boolean }) =>
      run(emit, "strays_discard_refused", () => {
        const roots = resolveRoots(context);
        const claims = readLiveClaims(roots.coordRoot);
        if (claims === null)
          throw new Error(
            "live claims could not be verified, so no path can be discarded safely; retry once the coordination ledger is healthy",
          );
        const repos = repoTargets(roots.repoRoot, context?.submodules);
        const report = scanStrays(repos, { minAgeHours: 0, claims });
        const plan = planDiscard(paths, [...report.strays, ...report.held], repos);
        if (plan.refused.length) {
          const detail = plan.refused.map((row) => `  ${row.path}: ${row.reason}`).join("\n");
          throw new Error(
            `refused ${plan.refused.length} path(s); nothing was changed:\n${detail}`,
          );
        }
        if (!plan.items.length) throw new Error("no paths to discard");
        if (!opts.yes) {
          if (opts.json) {
            emit.config({ format: "json" });
            emit.data({ applied: false, items: plan.items, refused: plan.refused });
            return;
          }
          emit.text(
            [
              `Would hold and discard ${plan.items.length} path(s):`,
              ...plan.items.map(
                (item) =>
                  `  ${item.root_path}  (${item.kind}; ${item.in_head ? "revert to HEAD" : "remove"})`,
              ),
              `Preview only. Add --yes to copy them into a ${HOLD_RETENTION_DAYS}-day stray-hold artifact and discard them.`,
            ].join("\n"),
          );
          return;
        }
        const hold = createStrayHold(roots.repoRoot, {
          reason: opts.reason,
          actor: currentActor(roots.coordRoot),
        });
        const manifest = applyDiscard(plan, repos, hold.path, {
          holdId: hold.holdId,
          reason: opts.reason,
        });
        if (opts.json) {
          emit.config({ format: "json" });
          emit.data({ applied: true, hold_id: hold.holdId, path: hold.path, manifest });
          return;
        }
        emit.text(
          [
            `Discarded ${manifest.items.length} path(s) into hold ${hold.holdId}:`,
            ...manifest.items.map((item) => `  ${item.root_path}`),
            `Copies are kept for ${HOLD_RETENTION_DAYS} days in ${hold.path}.`,
            `Undo with \`${roots.bin} strays restore ${hold.holdId} --yes\`.`,
          ].join("\n"),
        );
      }),
    );

  root
    .command("restore <hold-id>")
    .description(
      "Preview, or with --yes apply, putting a discarded hold back; refuses to overwrite changed paths unless --force",
    )
    .option("--yes", "Apply the restore; without it this is a preview")
    .option("--force", "Overwrite paths that changed since the discard")
    .option("--json", "Emit the plan or result as JSON")
    .action((holdId: string, opts: { yes?: boolean; force?: boolean; json?: boolean }) =>
      run(emit, "strays_restore_refused", () => {
        const roots = resolveRoots(context);
        const holdDir = resolveHoldDir(roots.repoRoot, holdId);
        const repos = repoTargets(roots.repoRoot, context?.submodules);
        const result = restoreHold(holdDir, repos, { apply: !!opts.yes, force: opts.force });
        const stopped = result.steps.some((step) => step.blocked || (step.conflict && !opts.force));
        if (opts.json) {
          emit.config({ format: "json" });
          emit.data(result);
        } else {
          const lines = [
            `${result.applied ? "Restored" : "Would restore"} ${result.steps.length} path(s) from hold ${result.hold_id}:`,
            ...result.steps.map((step) => {
              const note = step.blocked ?? step.conflict;
              return `  ${step.root_path}  (${step.action})${note ? `: ${note}` : ""}`;
            }),
          ];
          if (stopped)
            lines.push(
              result.steps.some((step) => step.blocked)
                ? "Nothing was restored: a blocked path cannot be restored."
                : "Nothing was restored: add --force to overwrite the changed paths.",
            );
          else if (!result.applied) lines.push("Preview only. Add --yes to restore.");
          emit.text(lines.join("\n"));
        }
        if (opts.yes && !result.applied) emit.setExitCode(1);
      }),
    );

  root
    .command("holds")
    .description("List stray-file holds still kept in the artifact store")
    .option("--json", "Emit the holds as JSON")
    .action((opts: { json?: boolean }) =>
      run(emit, "strays_holds_failed", () => {
        const roots = resolveRoots(context);
        const holds = listStrayHolds(roots.repoRoot);
        if (opts.json) {
          emit.config({ format: "json" });
          emit.data({ holds });
          return;
        }
        emit.text(
          holds.length
            ? holds
                .map((hold) =>
                  `${hold.hold_id}  ${hold.state}  ${hold.items} path(s)  expires ${hold.expires_at ?? "?"}  ${hold.reason ?? ""}`.trimEnd(),
                )
                .join("\n")
            : "No stray-file holds.",
        );
      }),
    );
}

function run(emit: EmitContext, code: string, action: () => void): void {
  try {
    action();
  } catch (error) {
    emit.error({ code, message: error instanceof Error ? error.message : String(error) });
    emit.setExitCode(1);
  }
}

function resolveRoots(context?: HarneryProgramContext): Roots {
  const repoRoot = context?.repoRoot ?? monorepoRoot();
  if (!repoRoot) throw new Error("not inside a Git repository");
  const coordRoot = context?.resolveCoordRoot?.() ?? repoRoot;
  let bin = "harn";
  try {
    bin = resolveBinName(coordRoot);
  } catch {}
  return { repoRoot, coordRoot, bin };
}

function currentActor(coordRoot: string): ArtifactActor | undefined {
  const instanceId = resolveOwner();
  if (!instanceId) return undefined;
  let row: ReturnType<typeof readLiveCoordinationRow> = null;
  try {
    row = readLiveCoordinationRow(coordRoot, instanceId);
  } catch {}
  return { instance_id: instanceId, session_id: row?.session_id, name: row?.name };
}

function parseHours(value: string): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0 || parsed > 24 * 3650)
    throw new Error("--min-age-hours must be a number from 0 to 87600");
  return parsed;
}

function formatEntry(entry: StrayEntry): string {
  const size =
    entry.files > 1 ? `${entry.files} files, ${entry.bytes} bytes` : `${entry.bytes} bytes`;
  return `  ${entry.root_path}  ${entry.kind}  ${entry.age_hours}h  ${size}`;
}
