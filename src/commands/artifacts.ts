import type { Command } from "commander";
import type { EmitContext, HarneryProgramContext } from "../commander.ts";
import { monorepoRoot, resolveOwner } from "../core/agents/index.ts";
import { readLiveCoordinationRow } from "../core/agents/state/live-coordination-view.ts";
import {
  type ArtifactActor,
  type ArtifactDeliveryManifest,
  adoptUnmanagedArtifactFiles,
  allowBigArtifact,
  artifactCapabilities,
  artifactQuickUsage,
  artifactReviewGuidance,
  artifactsRoot,
  artifactUsageReport,
  assertArtifactDiskFloor,
  autoCleanArtifacts,
  cleanArtifacts,
  createArtifact,
  discardArtifact,
  holdArtifact,
  inventoryArtifacts,
  migrateArtifacts,
  parseArtifactDeliverySpec,
  readArtifactDeletions,
  releaseArtifact,
  removeArtifact,
  renderArtifactDeliveryCard,
  renewArtifact,
  repairArtifactActivity,
  resolveArtifactDeliveryManifest,
  showArtifact,
  unholdArtifact,
  writeArtifactDeliveryManifest,
} from "../core/artifacts/index.ts";
import {
  artifactDefaultRetentionDays,
  artifactIdleGraceHours,
  artifactMaxUnitBytes,
  coordFreshnessSeconds,
  resolveBinName,
  reviewPackAutoCleanEnabled,
} from "../core/config.ts";
import { deleteExpiredPacks } from "../lib/browser/page-review-pack.ts";

export function registerArtifactsCommand(
  program: Command,
  emit: EmitContext,
  context?: HarneryProgramContext,
): void {
  const root = program
    .command("artifacts")
    .alias("artifact")
    .description("Manage repository-local working artifacts under .harnery/artifacts/");

  root
    .command("create <slug>")
    .description("Create one managed artifact workspace and print its path.")
    .requiredOption("--purpose <text>", "What the files are for")
    .option("--days <n>", "Retention in days (default from artifacts.default_retention_days)")
    .option("--minutes <n>", "Retention in minutes; cannot be combined with --days")
    .option("--json", "Output as JSON")
    .option("--big", "Acknowledge that this workspace may exceed the per-bundle size ceiling")
    .option(
      "--allow-low-disk",
      "Create a --big workspace even though free disk is below artifacts.min_free_bytes",
    )
    .option("--hold <id>", "Create the workspace with this hold already present")
    .option("--hold-reason <text>", "Why the initial hold is required")
    .option(
      "--hold-persistent",
      "Make the initial hold persistent: it never lapses and counts toward the held budget. Only for a hold that mirrors an external lease, such as an open checkout with unsynchronized work",
    )
    .option("--actor <instance-id>", "Stable owner identity for the initial hold")
    .action(
      (
        slug: string,
        opts: {
          purpose: string;
          days?: string;
          minutes?: string;
          big?: boolean;
          allowLowDisk?: boolean;
          hold?: string;
          holdReason?: string;
          holdPersistent?: boolean;
          actor?: string;
          json?: boolean;
        },
      ) => {
        run(emit, () => {
          if (opts.json) emit.config({ format: "json" });
          const repoRoot = requireRepoRoot(context);
          if (opts.days !== undefined && opts.minutes !== undefined)
            throw new Error("choose either --days or --minutes");
          const actor = opts.actor ? { instance_id: opts.actor } : currentActor(repoRoot);
          if (!!opts.hold !== !!opts.holdReason)
            throw new Error("--hold and --hold-reason must be used together");
          if (opts.holdPersistent && !opts.hold)
            throw new Error("--hold-persistent requires --hold");
          const retentionDays = opts.days
            ? parseDays(opts.days)
            : artifactDefaultRetentionDays(repoRoot);
          const retentionMinutes =
            opts.minutes === undefined ? undefined : parseMinutes(opts.minutes);
          try {
            autoCleanArtifacts(repoRoot);
          } catch (error) {
            emit.log(
              `artifact cleanup skipped: ${error instanceof Error ? error.message : String(error)}`,
              "warn",
            );
          }
          if (opts.big && !opts.allowLowDisk) assertArtifactDiskFloor(repoRoot);
          const created = createArtifact(repoRoot, {
            slug,
            purpose: opts.purpose,
            retentionDays,
            retentionMinutes,
            actor,
            big: opts.big,
            holds: opts.hold
              ? [
                  {
                    id: opts.hold,
                    reason: opts.holdReason!,
                    ...(opts.holdPersistent ? { persistent: true } : {}),
                  },
                ]
              : [],
          });
          emit.data({
            path: created.path,
            artifact_id: created.manifest.artifact_id,
            expires_at: created.manifest.retention.expires_at,
            owner_instance_id: actor?.instance_id ?? null,
            holds: created.manifest.holds,
            ...usageFields(emit, repoRoot),
            ...(opts.big
              ? {}
              : {
                  size_ceiling_bytes: artifactMaxUnitBytes(repoRoot),
                  size_note: `Cleanup deletes this workspace before it expires if it grows past ${artifactMaxUnitBytes(repoRoot)} bytes on disk and then sits idle for ${artifactIdleGraceHours(repoRoot)}h. Create it with --big, or run ${resolveBinName(repoRoot)} artifacts allow-big later, if it will grow that large.`,
                }),
            after_review: artifactReviewGuidance(repoRoot, created.manifest.artifact_id),
          });
        });
      },
    );

  root
    .command("adopt-unmanaged")
    .description("Preview loose direct-child files, or move them into one managed workspace.")
    .option(
      "--purpose <text>",
      "Why the adopted files are being retained",
      "Adopt legacy loose artifact files",
    )
    .option("--days <n>", "Retention in days (default from artifacts.default_retention_days)")
    .option("--big", "Acknowledge an adopted bundle above the per-bundle size ceiling")
    .option("--yes", "Move the exact previewed regular files into a managed workspace")
    .action((opts: { purpose: string; days?: string; big?: boolean; yes?: boolean }) => {
      run(emit, () => {
        const repoRoot = requireRepoRoot(context);
        emit.data(
          adoptUnmanagedArtifactFiles(repoRoot, {
            yes: opts.yes,
            big: opts.big,
            purpose: opts.purpose,
            retentionDays: opts.days
              ? parseDays(opts.days)
              : artifactDefaultRetentionDays(repoRoot),
            actor: currentActor(repoRoot),
          }),
        );
      });
    });

  root
    .command("list")
    .description("Inventory artifact workspaces with their cleanup classification (newest first).")
    .option("--json", "Output as JSON")
    .option("--mine", "Only workspaces owned by the current agent session")
    .option(
      "--min-bytes <n>",
      "Only workspaces whose allocated disk use is at least n bytes; unknown sizes stay listed",
    )
    .option(
      "--classification <type>",
      "Only workspaces with this cleanup classification (e.g. managed-current, managed-held, managed-expired, unmanaged)",
    )
    .option(
      "--slug <text>",
      "Only workspaces whose slug or directory name contains this text (case-insensitive)",
    )
    .option("--limit <n>", "Maximum rows to return (default 50; 0 = all)")
    .option(
      "--deletions",
      "Include the last 7 days of recent_deletions records (omitted by default; count stays in meta)",
    )
    .option("--actor <instance-id>", "Owner identity for --mine; defaults to the current agent")
    .action(
      (opts: {
        mine?: boolean;
        minBytes?: string;
        classification?: string;
        slug?: string;
        limit?: string;
        deletions?: boolean;
        actor?: string;
        json?: boolean;
      }) => {
        run(emit, () => {
          if (opts.json) emit.config({ format: "json" });
          const repoRoot = requireRepoRoot(context);
          const minBytes = opts.minBytes === undefined ? undefined : parseMinBytes(opts.minBytes);
          const limit = parseListLimit(opts.limit, 50);
          let owner: string | undefined;
          if (opts.mine) {
            owner = opts.actor ?? currentActor(repoRoot)?.instance_id;
            if (!owner) throw new Error("--mine needs a resolvable agent session; none was found");
          }
          const slugNeedle = opts.slug?.trim().toLowerCase() || undefined;
          const classification = opts.classification?.trim() || undefined;
          const allRows = inventoryArtifacts(repoRoot, {
            freshnessSeconds: coordFreshnessSeconds(repoRoot),
          });
          const matched = allRows
            .filter(
              (row) =>
                (owner === undefined || row.owner_instance_id === owner) &&
                (minBytes === undefined || row.bytes === null || row.bytes >= minBytes) &&
                (classification === undefined || row.classification === classification) &&
                (slugNeedle === undefined ||
                  (row.slug ?? "").toLowerCase().includes(slugNeedle) ||
                  row.name.toLowerCase().includes(slugNeedle)),
            )
            .sort((left, right) => {
              const leftTs = Date.parse(left.last_modified_at ?? left.created_at ?? "");
              const rightTs = Date.parse(right.last_modified_at ?? right.created_at ?? "");
              const leftValid = Number.isFinite(leftTs);
              const rightValid = Number.isFinite(rightTs);
              if (leftValid && rightValid && rightTs !== leftTs) return rightTs - leftTs;
              if (leftValid !== rightValid) return rightValid ? 1 : -1;
              return right.name.localeCompare(left.name);
            });
          const rows = limit !== null && matched.length > limit ? matched.slice(0, limit) : matched;
          const recentDeletions = readArtifactDeletions(repoRoot, {
            since: new Date(Date.now() - 7 * 24 * 60 * 60 * 1000),
          });
          const filtered =
            opts.mine === true ||
            minBytes !== undefined ||
            classification !== undefined ||
            slugNeedle !== undefined;
          emit.data({
            rows,
            // Totals and budget warnings always describe the whole inventory.
            meta: {
              ...inventoryMeta(emit, repoRoot, allRows),
              matched: matched.length,
              shown: rows.length,
              limit,
              truncated: rows.length < matched.length,
              recent_deletions_count: recentDeletions.length,
              ...(filtered
                ? {
                    filters: {
                      owner_instance_id: owner ?? null,
                      min_bytes: minBytes ?? null,
                      ...(classification !== undefined ? { classification } : {}),
                      ...(opts.slug?.trim() ? { slug: opts.slug.trim() } : {}),
                    },
                  }
                : {}),
            },
            ...(opts.deletions ? { recent_deletions: recentDeletions } : {}),
          });
        });
      },
    );

  root
    .command("show <ref>")
    .description("Show one artifact by id, directory name, or direct-child path.")
    .option("--json", "Output as JSON")
    .action((ref: string, opts: { json?: boolean }) => {
      run(emit, () => {
        if (opts.json) emit.config({ format: "json" });
        const repoRoot = requireRepoRoot(context);
        try {
          emit.data(
            showArtifact(repoRoot, ref, {
              freshnessSeconds: coordFreshnessSeconds(repoRoot),
            }),
          );
        } catch (error) {
          const deleted = readArtifactDeletions(repoRoot)
            .reverse()
            .find((record) => [record.artifact_id, record.name].includes(ref));
          if (!deleted) throw error;
          throw new Error(
            `artifact "${ref}" was deleted by cleanup at ${deleted.deleted_at} as ${deleted.classification}: ${deleted.reason}`,
          );
        }
      });
    });

  root
    .command("delivery-card <ref>")
    .description("Discover or curate a reproducible Markdown delivery card for one artifact.")
    .option("--title <text>", "Card heading")
    .option("--url <label=url>", "Add a web destination; repeatable", collect, [])
    .option(
      "--path <label=path>",
      "Add an artifact-relative file or directory; repeatable",
      collect,
      [],
    )
    .action((ref: string, opts: { title?: string; url: string[]; path: string[] }) => {
      run(emit, () => {
        const repoRoot = requireRepoRoot(context);
        const suppliedItems = [
          ...opts.url.map((spec) => parseArtifactDeliverySpec("url", spec)),
          ...opts.path.map((spec) => parseArtifactDeliverySpec("path", spec)),
        ];
        let manifest: ArtifactDeliveryManifest;
        if (suppliedItems.length > 0) {
          manifest = writeArtifactDeliveryManifest(repoRoot, ref, {
            title: opts.title ?? "Delivery",
            items: suppliedItems,
          });
        } else {
          manifest = resolveArtifactDeliveryManifest(repoRoot, ref);
          if (opts.title !== undefined) {
            manifest = writeArtifactDeliveryManifest(repoRoot, ref, {
              title: opts.title,
              items: manifest.items,
            });
          }
        }
        const card = renderArtifactDeliveryCard(repoRoot, ref, manifest);
        emit.text(card.markdown);
        for (const warning of card.warnings) {
          process.stderr.write(
            `WARN: This link will not open on the operator's phone. ${warning}\n`,
          );
        }
      });
    });

  root
    .command("renew <ref>")
    .description("Set a new retention window. Renewal does not mark the artifact active.")
    .option("--days <n>", "Days from now; choose either --days or --minutes")
    .option("--minutes <n>", "Minutes from now; choose either --days or --minutes")
    .requiredOption("--reason <text>", "Why the extra retention is needed")
    .action((ref: string, opts: { days?: string; minutes?: string; reason: string }) => {
      run(emit, () => {
        const repoRoot = requireRepoRoot(context);
        if ((opts.days === undefined) === (opts.minutes === undefined))
          throw new Error("choose exactly one of --days or --minutes");
        const duration =
          opts.minutes === undefined
            ? parseDays(opts.days!)
            : { minutes: parseMinutes(opts.minutes) };
        const manifest = renewArtifact(repoRoot, ref, duration, opts.reason, {
          actor: currentActor(repoRoot),
        });
        emit.data(manifest);
      });
    });

  root
    .command("allow-big <ref>")
    .description(
      "Exempt an existing workspace from the per-bundle size ceiling, as create --big would; expiry still applies.",
    )
    .action((ref: string) => {
      run(emit, () => {
        const repoRoot = requireRepoRoot(context);
        emit.data(allowBigArtifact(repoRoot, ref, { actor: currentActor(repoRoot) }));
      });
    });

  root
    .command("release <ref>")
    .description("Release active-owner protection without shortening retention.")
    .action((ref: string) => {
      run(emit, () => {
        const repoRoot = requireRepoRoot(context);
        const manifest = releaseArtifact(repoRoot, ref, { actor: currentActor(repoRoot) });
        emit.data({
          ...manifest,
          after_review: artifactReviewGuidance(repoRoot, manifest.artifact_id),
        });
      });
    });

  root
    .command("discard <ref>")
    .description("Retire reviewed, disposable files after a grace period; deletes nothing now.")
    .option("--minutes <n>", "Grace period in minutes; never extends an earlier expiry", "60")
    .requiredOption("--reason <text>", "Why these reviewed files are no longer needed")
    .action((ref: string, opts: { minutes: string; reason: string }) => {
      run(emit, () => {
        const repoRoot = requireRepoRoot(context);
        const manifest = discardArtifact(repoRoot, ref, opts.reason, {
          minutes: parseMinutes(opts.minutes),
          actor: currentActor(repoRoot),
        });
        emit.data({ manifest, entry: showArtifact(repoRoot, ref).entry, deleted: false });
      });
    });

  root
    .command("remove <ref>")
    .description("Preview immediate removal of one owned artifact; --yes permanently deletes it.")
    .requiredOption("--reason <text>", "Why these reviewed files are no longer needed")
    .option("--yes", "Permanently delete this one workspace after safety checks")
    .option(
      "--actor <instance-id>",
      "Stable owner identity a tool created the workspace under; defaults to the current agent",
    )
    .action((ref: string, opts: { reason: string; yes?: boolean; actor?: string }) => {
      run(emit, () => {
        const repoRoot = requireRepoRoot(context);
        const actor = opts.actor ? { instance_id: opts.actor } : currentActor(repoRoot);
        emit.data(removeArtifact(repoRoot, ref, opts.reason, { yes: opts.yes, actor }));
      });
    });

  root
    .command("capabilities")
    .description("Report artifact schema and hold capabilities for embedding clients.")
    .option("--json", "Emit the capability document as JSON")
    .action(() => emit.data(artifactCapabilities()));

  root
    .command("migrate")
    .description("Preview the explicit v1 to v2 manifest migration, preserving preimages.")
    .option("--yes", "Apply the migration to valid v1 manifests")
    .action((opts: { yes?: boolean }) =>
      run(emit, () => emit.data({ rows: migrateArtifacts(requireRepoRoot(context), opts) })),
    );

  root
    .command("repair-activity")
    .description("Preview retention corrections for unchanged, preimage-backed v1 migrations.")
    .option(
      "--yes",
      "Record verified activity corrections with preimage receipts; deletes no files",
    )
    .action((opts: { yes?: boolean }) =>
      run(emit, () => emit.data({ rows: repairArtifactActivity(requireRepoRoot(context), opts) })),
    );

  root
    .command("hold <ref>")
    .description(
      "Protect an artifact from cleanup until the hold lapses or its owner removes it; repeating the same id and reason renews it.",
    )
    .requiredOption("--id <id>", "Unique hold id within this artifact")
    .requiredOption("--reason <text>", "Why cleanup must retain these files")
    .option("--actor <instance-id>", "Stable hold owner; defaults to the current agent")
    .option("--days <n>", "Hold lifetime in days, 1 to 365 (default from artifacts.hold_days)")
    .option("--minutes <n>", "Hold lifetime in minutes; cannot be combined with --days")
    .option(
      "--persistent",
      "Never lapse; counts toward the held budget. Only for a hold that mirrors an external lease, such as an open checkout with unsynchronized work",
    )
    .action(
      (
        ref: string,
        opts: {
          id: string;
          reason: string;
          actor?: string;
          days?: string;
          minutes?: string;
          persistent?: boolean;
        },
      ) =>
        run(emit, () => {
          const repoRoot = requireRepoRoot(context);
          if (opts.days !== undefined && opts.minutes !== undefined)
            throw new Error("choose either --days or --minutes");
          if (opts.persistent && (opts.days !== undefined || opts.minutes !== undefined))
            throw new Error("--persistent cannot be combined with --days or --minutes");
          const manifest = holdArtifact(repoRoot, ref, {
            id: opts.id,
            reason: opts.reason,
            actor: requireHoldActor(repoRoot, opts.actor),
            ...(opts.days !== undefined ? { days: parseHoldDays(opts.days) } : {}),
            ...(opts.minutes !== undefined ? { minutes: parseHoldMinutes(opts.minutes) } : {}),
            ...(opts.persistent ? { persistent: true } : {}),
          });
          emit.data({ ...manifest, ...usageFields(emit, repoRoot) });
        }),
    );

  root
    .command("unhold <ref>")
    .description("Remove one exact hold belonging to the supplied owner.")
    .requiredOption("--id <id>", "Exact hold id to remove")
    .option("--actor <instance-id>", "Stable hold owner; defaults to the current agent")
    .action((ref: string, opts: { id: string; actor?: string }) =>
      run(emit, () => {
        const repoRoot = requireRepoRoot(context);
        emit.data(
          unholdArtifact(repoRoot, ref, opts.id, { actor: requireHoldActor(repoRoot, opts.actor) }),
        );
      }),
    );

  root
    .command("clean")
    .description("Preview expired artifact deletion; pass --yes to delete.")
    .option("--yes", "Permanently delete entries classified managed-expired")
    .action((opts: { yes?: boolean }) => {
      run(emit, () => {
        const repoRoot = requireRepoRoot(context);
        const rows = cleanArtifacts(repoRoot, {
          yes: opts.yes,
          freshnessSeconds: coordFreshnessSeconds(repoRoot),
        });
        const reviewPacks = reviewPackAutoCleanEnabled(repoRoot)
          ? deleteExpiredPacks({ roots: [artifactsRoot(repoRoot)], dryRun: !opts.yes })
          : undefined;
        emit.data({
          rows,
          meta: inventoryMeta(emit, repoRoot, rows),
          ...(reviewPacks ? { review_packs: reviewPacks } : {}),
        });
      });
    });
}

function requireHoldActor(repoRoot: string, explicit?: string): ArtifactActor {
  const actor = explicit ? { instance_id: explicit } : currentActor(repoRoot);
  if (!actor) throw new Error("hold operations require --actor or a current agent identity");
  return actor;
}

function currentActor(repoRoot: string): ArtifactActor | undefined {
  const instanceId = resolveOwner();
  if (!instanceId) return undefined;
  const hb = readLiveCoordinationRow(repoRoot, instanceId);
  return {
    instance_id: instanceId,
    session_id: hb?.session_id,
    name: hb?.name,
  };
}

function requireRepoRoot(context?: HarneryProgramContext): string {
  const root = context?.repoRoot ?? monorepoRoot();
  if (!root) throw new Error("not inside a Git repository");
  return root;
}

function parseDays(value: string): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0 || parsed > 3650) {
    throw new Error("--days must be between 1 and 3650");
  }
  return parsed;
}

function parseMinBytes(value: string): number {
  const parsed = Number(value);
  if (!/^\d+$/.test(value.trim()) || !Number.isSafeInteger(parsed)) {
    throw new Error("--min-bytes must be a non-negative whole number of bytes");
  }
  return parsed;
}

function parseMinutes(value: string): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 5256000)
    throw new Error("--minutes must be between 1 and 5256000");
  return parsed;
}

function parseHoldDays(value: string): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0 || parsed > 365)
    throw new Error("--days must be between 1 and 365 for a hold");
  return parsed;
}

function parseHoldMinutes(value: string): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 525600)
    throw new Error("--minutes must be between 1 and 525600 for a hold");
  return parsed;
}

/** Cheap usage for create and hold: cached held bytes plus live free disk. */
function usageFields(
  emit: EmitContext,
  repoRoot: string,
): { usage: ReturnType<typeof artifactQuickUsage>["usage"]; warnings: string[] } {
  const quick = artifactQuickUsage(repoRoot);
  for (const warning of quick.warnings) emit.log(warning, "warn");
  return { usage: quick.usage, warnings: quick.warnings };
}

/** Summary plus held budget and free disk for a full inventory; warnings also go to stderr. */
function inventoryMeta(
  emit: EmitContext,
  repoRoot: string,
  rows: Parameters<typeof artifactUsageReport>[1],
): Record<string, unknown> {
  const report = artifactUsageReport(repoRoot, rows);
  for (const warning of report.warnings) emit.log(warning, "warn");
  return { ...summarize(rows), ...report };
}

function parseListLimit(raw: string | undefined, fallback: number): number | null {
  if (raw === undefined) return fallback;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error("--limit must be a non-negative integer (0 for all)");
  }
  const parsed = Number.parseInt(trimmed, 10);
  return parsed === 0 ? null : parsed;
}

function collect(value: string, previous: string[]): string[] {
  return [...previous, value];
}

function summarize(
  rows: {
    classification: string;
    action: string;
    bytes?: number | null;
    apparent_bytes?: number | null;
    warning?: string | null;
  }[],
): Record<string, unknown> {
  const classifications: Record<string, number> = {};
  for (const row of rows) {
    classifications[row.classification] = (classifications[row.classification] ?? 0) + 1;
  }
  const bytes = rows.reduce((sum, row) => sum + (row.bytes ?? 0), 0);
  return {
    total: rows.length,
    // Disk use. `apparent_bytes` is the sum of file lengths; a large gap
    // between the two means sparse or hard-linked files.
    bytes,
    apparent_bytes: rows.reduce((sum, row) => sum + (row.apparent_bytes ?? 0), 0),
    // Rows carrying a per-row `warning`; `warnings` holds store-level sentences.
    row_warnings: rows.filter((row) => row.warning).length,
    classifications,
    would_delete: rows.filter((row) => row.action === "would-delete").length,
    deleted: rows.filter((row) => row.action === "deleted").length,
    would_delete_bytes: rows.reduce(
      (sum, row) => sum + (row.action === "would-delete" ? (row.bytes ?? 0) : 0),
      0,
    ),
  };
}

function run(emit: EmitContext, fn: () => void): void {
  try {
    fn();
  } catch (error) {
    emit.error({
      code: "artifact_failed",
      message: error instanceof Error ? error.message : String(error),
    });
    emit.setExitCode(1);
  }
}
