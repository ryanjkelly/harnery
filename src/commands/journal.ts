import { existsSync, readdirSync, readFileSync, statSync, unlinkSync, watch } from "node:fs";
import { resolve as resolvePath } from "node:path";
import type { Command } from "commander";
import type { EmitContext } from "../commander.ts";
import { monorepoRoot } from "../core/agents/index.ts";
import { readLiveCoordinationRow } from "../core/agents/state/live-coordination-view.ts";
import { resolveBinName } from "../core/config.ts";
import {
  appendEntry,
  archiveJournal,
  currentOwnerOrThrow,
  JOURNAL_CATEGORIES,
  type JournalCategory,
  type JournalDoc,
  journalDir,
  journalPath,
  lintJournal,
  listArchives,
  loadJournal,
  normalizeJournalPeerName,
  parseJournal,
  pruneArchives,
  resolveOwnerByName,
  sweepOrphanJournals,
} from "../core/journal/index.ts";
import {
  hasRetiredJournalStamps,
  type JournalMigrationReport,
  migrateJournals,
} from "../core/journal/migrate.ts";

/**
 * `harn journal`: per-agent markdown journal at `.harnery/journal/<instance_id>.md`.
 * Used both for self-notes (surviving compaction) and peer coordination (other
 * agents pull-read it on demand). SessionEnd hook archives; SessionStart
 * janitor surfaces the most-recent archive as a recovery cue.
 */
let emit: EmitContext;

export function registerJournalCommand(program: Command, emitParam: EmitContext): void {
  emit = emitParam;
  const root = program
    .command("journal")
    .description(
      "Per-agent markdown journal: append-only timestamped entries. " +
        "Survives in-session compaction, archived at session end, pruned after 7 days.",
    );

  // ── add ───────────────────────────────────────────────────────────────
  root
    .command("add <category> <text...>")
    .description(`Append an entry to my journal. Category: ${JOURNAL_CATEGORIES.join(" | ")}`)
    .action((category: string, text: string[]) => {
      const cat = validateCategory(category);
      const body = text.join(" ");
      if (!body.trim()) {
        emit.error({ code: "empty_body", message: "journal add: body is empty" });
        process.exit(1);
      }
      try {
        const owner = currentOwnerOrThrow();
        const doc = appendEntry(owner, cat, body);
        emit.data({
          instance_id: owner,
          name: doc.header.name,
          category: cat,
          entries: doc.entries.length,
          bytes: doc.bytes,
          path: doc.path,
        });
      } catch (err) {
        emit.error({ code: "add_failed", message: (err as Error).message });
        process.exit(1);
      }
    });

  // ── read ──────────────────────────────────────────────────────────────
  root
    .command("read")
    .description(
      "Render a journal to stdout. No --name: my own. With --name: a peer's (falls back to their latest archive if ended).",
    )
    .option(
      "--name <name>",
      "Read the named peer's journal (case-insensitive; agent- prefix optional)",
    )
    .option("--owner <id>", "Read by instance_id directly")
    .option("--archive <basename>", "Read an archive file (e.g. <owner>-<ts>.md)")
    .option(
      "--archived",
      "Read the latest archive for --name or --owner instead of the active file",
    )
    .option("--limit <n>", "Cap entries rendered (newest first)", "50")
    .action(
      (opts: {
        name?: string;
        owner?: string;
        archive?: string;
        archived?: boolean;
        limit: string;
      }) => {
        try {
          runRead(opts);
        } catch (err) {
          emit.error({ code: "read_failed", message: (err as Error).message });
          process.exit(1);
        }
      },
    );

  // ── list ──────────────────────────────────────────────────────────────
  root
    .command("list")
    .description("Summarize active journals or archived journals (newest first)")
    .option("--archives", "List archive files instead of active journals")
    .option("--name <name>", "Filter to one agent name (case-insensitive; agent- prefix optional)")
    .option(
      "--limit <n>",
      "Maximum rows to return (default 30 for --archives, all for active; 0 = all)",
    )
    .action((opts: { archives?: boolean; name?: string; limit?: string }) => {
      try {
        const nameFilter = opts.name ? normalizeJournalPeerName(opts.name).toLowerCase() : null;
        const limit = parseNonNegativeLimit(opts.limit, opts.archives ? 30 : null);
        if (opts.archives) {
          const allItems = listArchives()
            .map((a) => {
              const doc = parseSafe(a.path);
              const lastEntry = doc?.entries[0];
              const ageMin = Math.floor((Date.now() - a.mtimeMs) / 60000);
              return {
                basename: a.basename,
                name: doc?.header.name ?? "unknown",
                entries: doc?.entries.length ?? 0,
                bytes: a.bytes,
                archived_min_ago: ageMin,
                last_category: lastEntry?.category ?? null,
                last_ts: lastEntry?.ts_display ?? null,
              };
            })
            .filter(
              (row) =>
                !nameFilter || normalizeJournalPeerName(row.name).toLowerCase() === nameFilter,
            );
          const total = allItems.length;
          const rows =
            limit !== null && allItems.length > limit ? allItems.slice(0, limit) : allItems;
          emit.data({
            rows,
            meta: {
              total,
              shown: rows.length,
              limit,
              truncated: rows.length < total,
              ...(nameFilter ? { name: normalizeJournalPeerName(opts.name!) } : {}),
            },
          });
          return;
        }
        const dir = journalDir();
        const rows: Array<{
          instance_id: string;
          name: string;
          entries: number;
          bytes: number;
          last_category: string | null;
          last_ts: string | null;
          last_ts_iso: string | null;
        }> = [];
        for (const f of readdirSync(dir)) {
          if (!f.endsWith(".md")) continue;
          const instanceId = f.replace(/\.md$/, "");
          const doc = loadJournal(instanceId);
          if (!doc) continue;
          if (
            nameFilter &&
            normalizeJournalPeerName(doc.header.name).toLowerCase() !== nameFilter
          ) {
            continue;
          }
          rows.push({
            instance_id: instanceId,
            name: doc.header.name,
            entries: doc.entries.length,
            bytes: doc.bytes,
            last_category: doc.entries[0]?.category ?? null,
            last_ts: doc.entries[0]?.ts_display ?? null,
            last_ts_iso: doc.entries[0]?.ts_iso ?? null,
          });
        }
        const instant = (row: (typeof rows)[number]) =>
          row.last_ts_iso ? Date.parse(row.last_ts_iso) : Number.NEGATIVE_INFINITY;
        rows.sort((a, b) => instant(b) - instant(a));
        const total = rows.length;
        const shownRows = limit !== null && rows.length > limit ? rows.slice(0, limit) : rows;
        emit.data({
          rows: shownRows,
          meta: {
            total,
            shown: shownRows.length,
            limit,
            truncated: shownRows.length < total,
            ...(nameFilter ? { name: normalizeJournalPeerName(opts.name!) } : {}),
          },
        });
      } catch (err) {
        emit.error({ code: "list_failed", message: (err as Error).message });
        process.exit(1);
      }
    });

  // ── search ────────────────────────────────────────────────────────────
  root
    .command("search <query...>")
    .description(
      "Case-insensitive substring search across active and archived journals (newest first)",
    )
    .option("--name <name>", "Filter to one agent name (case-insensitive; agent- prefix optional)")
    .option("--category <category>", `Filter to one category: ${JOURNAL_CATEGORIES.join(" | ")}`)
    .option("--active-only", "Search only active journals")
    .option("--archives-only", "Search only archived journals")
    .option("--limit <n>", "Maximum matching entries to return (default 25; 0 = all)")
    .action(
      (
        query: string[],
        opts: {
          name?: string;
          category?: string;
          activeOnly?: boolean;
          archivesOnly?: boolean;
          limit?: string;
        },
      ) => {
        try {
          if (opts.activeOnly && opts.archivesOnly) {
            emit.error({
              code: "conflicting_flags",
              message: "--active-only and --archives-only cannot be used together",
            });
            process.exit(1);
          }
          const q = query.join(" ").trim();
          if (!q) {
            emit.error({ code: "empty_query", message: "journal search: query is empty" });
            process.exit(1);
          }
          const catFilter = opts.category ? validateCategory(opts.category) : null;
          const nameFilter = opts.name ? normalizeJournalPeerName(opts.name).toLowerCase() : null;
          const limit = parseNonNegativeLimit(opts.limit, 25);
          const needle = q.toLowerCase();

          type SearchHit = {
            source: "active" | "archived";
            name: string;
            instance_id: string | null;
            archive: string | null;
            category: string;
            ts_display: string;
            ts_iso: string;
            snippet: string;
            _sortMs: number;
          };
          const hits: SearchHit[] = [];

          const scanDoc = (
            doc: JournalDoc,
            meta: {
              source: "active" | "archived";
              instanceId: string | null;
              archive: string | null;
            },
          ) => {
            if (
              nameFilter &&
              normalizeJournalPeerName(doc.header.name).toLowerCase() !== nameFilter
            ) {
              return;
            }
            for (const entry of doc.entries) {
              if (catFilter && entry.category !== catFilter) continue;
              const haystack = `${entry.category}\n${entry.body}`.toLowerCase();
              const idx = haystack.indexOf(needle);
              if (idx === -1) continue;
              const compact = entry.body.replace(/\s+/g, " ").trim();
              const bodyIdx = compact.toLowerCase().indexOf(needle);
              let snippet: string;
              if (compact.length <= 180) {
                snippet = compact;
              } else if (bodyIdx === -1) {
                snippet = `${compact.slice(0, 179)}…`;
              } else {
                const start = Math.max(0, bodyIdx - 60);
                const end = Math.min(compact.length, start + 180);
                snippet = `${start > 0 ? "…" : ""}${compact.slice(start, end)}${end < compact.length ? "…" : ""}`;
              }
              const tsMs = Date.parse(entry.ts_iso);
              hits.push({
                source: meta.source,
                name: doc.header.name,
                instance_id: meta.instanceId,
                archive: meta.archive,
                category: entry.category,
                ts_display: entry.ts_display,
                ts_iso: entry.ts_iso,
                snippet,
                _sortMs: Number.isFinite(tsMs) ? tsMs : 0,
              });
            }
          };

          if (!opts.archivesOnly) {
            const dir = journalDir();
            for (const f of readdirSync(dir)) {
              if (!f.endsWith(".md")) continue;
              const instanceId = f.replace(/\.md$/, "");
              const doc = loadJournal(instanceId);
              if (!doc) continue;
              scanDoc(doc, { source: "active", instanceId, archive: null });
            }
          }
          if (!opts.activeOnly) {
            for (const a of listArchives()) {
              const doc = parseSafe(a.path);
              if (!doc) continue;
              scanDoc(doc, {
                source: "archived",
                instanceId: doc.header.session_id || null,
                archive: a.basename,
              });
            }
          }

          hits.sort((left, right) => right._sortMs - left._sortMs);
          const total = hits.length;
          const sliced = limit !== null && hits.length > limit ? hits.slice(0, limit) : hits;
          emit.data({
            rows: sliced.map(({ _sortMs: _, ...row }) => row),
            meta: {
              total,
              shown: sliced.length,
              limit,
              truncated: sliced.length < total,
              query: q,
              ...(nameFilter ? { name: normalizeJournalPeerName(opts.name!) } : {}),
              ...(catFilter ? { category: catFilter } : {}),
            },
          });
        } catch (err) {
          emit.error({ code: "search_failed", message: (err as Error).message });
          process.exit(1);
        }
      },
    );

  // ── tail ──────────────────────────────────────────────────────────────
  root
    .command("tail")
    .description("Follow my journal (or a peer's) for new entries.")
    .option("--name <name>", "Tail the named peer's journal")
    .option("--owner <id>", "Tail by instance_id directly")
    .action(async (opts: { name?: string; owner?: string }) => {
      try {
        const owner = resolveTargetOwner(opts);
        const path = journalPath(owner);
        if (!existsSync(path)) {
          emit.error({ code: "no_journal", message: `no journal at ${path} yet` });
          process.exit(1);
        }
        process.stderr.write(`tailing ${path}\n`); // lint-ok-emission: tail banner, immediate stderr flush before streaming
        let lastSize = statSync(path).size;
        // Print initial render
        process.stdout.write(`${renderJournal(loadJournal(owner)!, 10)}\n`); // lint-ok-emission: streaming tail body
        const w = watch(path, { persistent: true }, () => {
          try {
            const curr = statSync(path).size;
            if (curr === lastSize) return;
            lastSize = curr;
            const doc = loadJournal(owner);
            if (!doc) return;
            const newest = doc.entries[0];
            if (!newest) return;
            const line = `\n## ${newest.ts_display} · ${newest.category}\n${newest.body}\n`;
            process.stdout.write(line); // lint-ok-emission: streaming tail, per-line stdout flush, no envelope wrap
          } catch {
            // ignore transient
          }
        });
        await new Promise<void>((resolveP) => {
          const stop = () => {
            w.close();
            resolveP();
          };
          process.on("SIGINT", stop);
          process.on("SIGTERM", stop);
        });
      } catch (err) {
        emit.error({ code: "tail_failed", message: (err as Error).message });
        process.exit(1);
      }
    });

  // ── clear ─────────────────────────────────────────────────────────────
  root
    .command("clear")
    .description("Delete my journal (rare; mainly for testing)")
    .option("--yes", "Confirm deletion")
    .action((opts: { yes?: boolean }) => {
      if (!opts.yes) {
        emit.error({ code: "needs_yes", message: "pass --yes to confirm" });
        process.exit(1);
      }
      try {
        const owner = currentOwnerOrThrow();
        const path = journalPath(owner);
        if (existsSync(path)) {
          unlinkSync(path);
          emit.data({ cleared: true, path });
        } else {
          emit.data({ cleared: false, path, reason: "did not exist" });
        }
      } catch (err) {
        emit.error({ code: "clear_failed", message: (err as Error).message });
        process.exit(1);
      }
    });

  // ── lint ──────────────────────────────────────────────────────────────
  root
    .command("lint")
    .description("Validate journal format + size")
    .option("--all", "Lint every journal in .harnery/journal/")
    .option("--owner <id>", "Lint a specific owner's journal")
    .action((opts: { all?: boolean; owner?: string }) => {
      try {
        runLint(opts);
      } catch (err) {
        emit.error({ code: "lint_failed", message: (err as Error).message });
        process.exit(1);
      }
    });

  // ── archive (manual / hook helper) ────────────────────────────────────
  root
    .command("archive")
    .description("Archive my journal now (idempotent; fired by SessionEnd hook)")
    .option("--owner <id>", "Archive a specific owner's journal")
    .action((opts: { owner?: string }) => {
      try {
        const owner = opts.owner ?? currentOwnerOrThrow();
        const dest = archiveJournal(owner);
        emit.data({ instance_id: owner, archived: !!dest, path: dest });
      } catch (err) {
        emit.error({ code: "archive_failed", message: (err as Error).message });
        process.exit(1);
      }
    });

  // ── recovery-cue (SessionStart hook helper) ───────────────────────────
  root
    .command("recovery-cue")
    .description(
      "Emit a one-line recovery hint to stdout when a recent archive exists. " +
        "Used by SessionStart hook to surface 'previous session was doing X'. " +
        "Stays silent when no relevant archive (no noise on fresh sessions).",
    )
    .option("--max-age-hours <n>", "Only surface archives newer than this", "24")
    .action((opts: { maxAgeHours: string }) => {
      try {
        const maxHours = Number.parseInt(opts.maxAgeHours, 10);
        const archives = listArchives();
        if (archives.length === 0) return;
        const newest = archives[0];
        const ageHours = (Date.now() - newest.mtimeMs) / 3600_000;
        if (ageHours > maxHours) return;
        const doc = parseSafe(newest.path);
        if (!doc || doc.entries.length === 0) return;
        const last = doc.entries[0];
        const ageMin = Math.floor((Date.now() - newest.mtimeMs) / 60_000);
        const ageStr = ageMin < 60 ? `${ageMin}m` : `${Math.floor(ageMin / 60)}h ${ageMin % 60}m`;
        const bodyOneLine = last.body.replace(/\s+/g, " ").trim();
        const bodyTrunc = bodyOneLine.length > 100 ? `${bodyOneLine.slice(0, 99)}…` : bodyOneLine;
        const cue =
          `Recent journal archive (${ageStr} ago): agent-${doc.header.name}: ` +
          `last entry [${last.category}] "${bodyTrunc}". ` +
          `Read full: \`${resolveBinName()} journal read --archive ${newest.basename}\`.`;
        process.stdout.write(`${cue}\n`); // lint-ok-emission: bash hook reads stdout to compose SessionStart additionalContext
      } catch (_err) {
        // Recovery cue is best-effort; never fail the SessionStart hook.
      }
    });

  // ── migrate ───────────────────────────────────────────────────────────
  root
    .command("migrate")
    .description(
      "Rewrite journal timestamps from the retired zone-abbreviation format " +
        "(e.g. '10:38 PM CST') to the numeric-offset format ('10:38 PM -06:00'). " +
        "Covers active and archived journals; dry run unless --yes.",
    )
    .option(
      "--yes",
      "Apply the rewrite (saves each original under .harnery/journal/.migration-backup/)",
    )
    .option("--json", "Emit the full per-file report as JSON")
    .action((opts: { yes?: boolean; json?: boolean }) => {
      try {
        const report = migrateJournals(journalDir(), { apply: opts.yes === true });
        if (opts.json) {
          emit.config({ format: "json" });
          emit.data(report);
        } else {
          emit.text(renderMigrationReport(report, resolveBinName()));
        }
        if (report.unparseable > 0) emit.setExitCode(1);
      } catch (err) {
        emit.error({ code: "migrate_failed", message: (err as Error).message });
        process.exit(1);
      }
    });

  // ── janitor (SessionStart hook) ───────────────────────────────────────
  root
    .command("janitor")
    .description(
      "Prune old archives + sweep orphan journals (heartbeat gone). Fired by SessionStart hook.",
    )
    .option("--days <n>", "Archive retention in days", "7")
    .option("--quiet", "Suppress stdout output")
    .action((opts: { days: string; quiet?: boolean }) => {
      try {
        const days = Number.parseInt(opts.days, 10);
        // Journals are per machine and not committed, so each machine heals
        // its own retired timestamps here, quietly, before anything rewrites them.
        const migrated = autoMigrate();
        const swept = sweepOrphanJournals();
        const pruned = pruneArchives(days);
        if (!opts.quiet) {
          emit.data({
            journals_migrated: migrated?.files_changed ?? 0,
            archives_pruned: pruned,
            orphans_swept: swept.length,
            orphans: swept,
          });
        }
      } catch (err) {
        emit.error({ code: "janitor_failed", message: (err as Error).message });
        process.exit(1);
      }
    });
}

// ─── runRead ──────────────────────────────────────────────────────────────

function runRead(opts: {
  name?: string;
  owner?: string;
  archive?: string;
  archived?: boolean;
  limit: string;
}): void {
  const limit = Number.parseInt(opts.limit, 10);
  if (opts.archive) {
    const dir = journalDir();
    const path = resolvePath(dir, "archived", opts.archive);
    if (!existsSync(path)) {
      emit.error({ code: "no_archive", message: `archive not found: ${opts.archive}` });
      process.exit(1);
    }
    const content = readFileSync(path, "utf8");
    process.stdout.write(content); // lint-ok-emission: archive render, file content is already the rendered form
    return;
  }

  if (opts.archived) {
    const found = findLatestArchive({ name: opts.name, owner: opts.owner });
    if (!found) {
      const label = opts.name ?? opts.owner ?? "current agent";
      emit.error({
        code: "no_archive",
        message: `no archived journal found for "${label}". Try \`${resolveBinName()} journal list --archives\`.`,
      });
      process.exit(1);
    }
    process.stdout.write(
      `${formatArchiveBanner(found.archive) + renderJournal(found.doc, limit)}\n`,
    ); // lint-ok-emission: archived journal render
    return;
  }

  if (opts.name) {
    const liveOwner = resolveOwnerByName(opts.name);
    if (liveOwner) {
      const liveDoc = loadJournal(liveOwner);
      if (liveDoc) {
        const root = monorepoRoot();
        const hb = root ? readLiveCoordinationRow(root, liveOwner) : null;
        const staleBanner = renderStaleBannerIfNeeded(hb?.last_heartbeat);
        process.stdout.write(`${staleBanner + renderJournal(liveDoc, limit)}\n`); // lint-ok-emission: pretty render, multi-line markdown for direct TTY/pipe consumption
        return;
      }
    }
    const archived = findLatestArchive({ name: opts.name, owner: liveOwner ?? undefined });
    if (archived) {
      process.stdout.write(
        `${formatArchiveBanner(archived.archive) + renderJournal(archived.doc, limit)}\n`,
      ); // lint-ok-emission: archived fallback render
      return;
    }
    if (liveOwner) {
      emit.error({
        code: "no_journal",
        message: `no active or archived journal for ${normalizeJournalPeerName(opts.name)} (owner=${liveOwner.slice(0, 8)}…)`,
      });
      process.exit(1);
    }
    emit.error({
      code: "no_match",
      message: `no live or archived journal named "${opts.name}". Try \`${resolveBinName()} journal list --archives\`.`,
    });
    process.exit(1);
  }

  const owner = resolveTargetOwner(opts);
  const doc = loadJournal(owner);
  if (!doc) {
    if (opts.owner) {
      const archived = findLatestArchive({ owner });
      if (archived) {
        process.stdout.write(
          `${formatArchiveBanner(archived.archive) + renderJournal(archived.doc, limit)}\n`,
        ); // lint-ok-emission: archived fallback render
        return;
      }
    }
    emit.error({
      code: "no_journal",
      message: `no journal for owner=${owner.slice(0, 8)}… (file not created yet)`,
    });
    process.exit(1);
  }

  const root = monorepoRoot();
  const hb = root ? readLiveCoordinationRow(root, owner) : null;
  const staleBanner = renderStaleBannerIfNeeded(hb?.last_heartbeat);
  process.stdout.write(`${staleBanner + renderJournal(doc, limit)}\n`); // lint-ok-emission: pretty render, multi-line markdown for direct TTY/pipe consumption
}

function parseNonNegativeLimit(raw: string | undefined, fallback: number | null): number | null {
  if (raw === undefined) return fallback;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error("--limit must be a non-negative integer (0 for all)");
  }
  const parsed = Number.parseInt(trimmed, 10);
  return parsed === 0 ? null : parsed;
}

function formatArchiveBanner(archive: { basename: string; mtimeMs: number }): string {
  const ageMin = Math.max(0, Math.floor((Date.now() - archive.mtimeMs) / 60_000));
  const ageStr = ageMin < 60 ? `${ageMin}m` : `${Math.floor(ageMin / 60)}h ${ageMin % 60}m`;
  return `[ARCHIVED: ${archive.basename} (${ageStr} ago)]\n\n`;
}

function findLatestArchive(target: { name?: string; owner?: string }): {
  archive: { path: string; basename: string; mtimeMs: number; bytes: number };
  doc: JournalDoc;
} | null {
  const wantedName = target.name ? normalizeJournalPeerName(target.name).toLowerCase() : null;
  const wantedOwner = target.owner?.trim() || null;
  for (const archive of listArchives()) {
    if (wantedOwner && archive.basename.startsWith(`${wantedOwner}-`)) {
      const doc = parseSafe(archive.path);
      if (doc) return { archive, doc };
    }
    if (wantedName) {
      const doc = parseSafe(archive.path);
      if (doc && normalizeJournalPeerName(doc.header.name).toLowerCase() === wantedName) {
        return { archive, doc };
      }
    }
  }
  return null;
}

function runLint(opts: { all?: boolean; owner?: string }): void {
  const dir = journalDir();
  const files: string[] = [];
  if (opts.owner) {
    files.push(journalPath(opts.owner));
  } else if (opts.all) {
    for (const f of readdirSync(dir)) {
      if (f.endsWith(".md")) files.push(resolvePath(dir, f));
    }
  } else {
    const owner = currentOwnerOrThrow();
    files.push(journalPath(owner));
  }
  let totalIssues = 0;
  const reports: Array<{ path: string; issues: { line: number; message: string }[] }> = [];
  for (const path of files) {
    if (!existsSync(path)) {
      reports.push({ path, issues: [{ line: 0, message: "(file does not exist)" }] });
      continue;
    }
    const content = readFileSync(path, "utf8");
    const issues = lintJournal(content);
    if (issues.length > 0) totalIssues += issues.length;
    reports.push({ path, issues });
  }
  emit.data({ files: reports.length, total_issues: totalIssues, reports });
  if (totalIssues > 0) process.exit(1);
}

/**
 * SessionStart's quiet migration. Never throws: a failure leaves the files as
 * they were, and writers keep refusing them with a message naming the command.
 */
function autoMigrate(): JournalMigrationReport | null {
  try {
    const dir = journalDir();
    if (!hasRetiredJournalStamps(dir)) return null;
    return migrateJournals(dir, { apply: true });
  } catch {
    return null;
  }
}

export function renderMigrationReport(report: JournalMigrationReport, bin: string): string {
  const lines: string[] = [];
  const verb = report.applied ? "Rewrote" : "Would rewrite";
  lines.push(
    `${verb} ${report.files_changed} of ${report.files_scanned} journal file(s): ` +
      `${report.headers} entry header(s), ${report.metadata} metadata line(s).`,
  );
  if (report.backup_dir) lines.push(`Originals saved under ${report.backup_dir}`);
  if (report.unparseable > 0) {
    lines.push(`${report.unparseable} line(s) could not be read and were left unchanged:`);
    for (const file of report.files) {
      for (const bad of file.unparseable) {
        lines.push(`  ${file.path}:${bad.line}  ${bad.reason}: ${bad.text}`);
      }
    }
  }
  if (!report.applied && report.files_changed > 0) {
    lines.push(`Run \`${bin} journal migrate --yes\` to apply.`);
  }
  if (report.files_changed === 0 && report.unparseable === 0) {
    lines.push("Nothing to migrate.");
  }
  return lines.join("\n");
}

// ─── Helpers ──────────────────────────────────────────────────────────────

function validateCategory(c: string): JournalCategory {
  if (!(JOURNAL_CATEGORIES as readonly string[]).includes(c)) {
    emit.error({
      code: "bad_category",
      message: `category must be one of: ${JOURNAL_CATEGORIES.join(", ")}`,
    });
    process.exit(1);
  }
  return c as JournalCategory;
}

function resolveTargetOwner(opts: { name?: string; owner?: string }): string {
  if (opts.owner) return opts.owner;
  if (opts.name) {
    const id = resolveOwnerByName(opts.name);
    if (!id) {
      emit.error({
        code: "no_match",
        message: `no live agent named "${opts.name}". Try \`${resolveBinName()} agents list\`.`,
      });
      process.exit(1);
    }
    return id;
  }
  return currentOwnerOrThrow();
}

function renderJournal(doc: JournalDoc, limit: number): string {
  const lines: string[] = [];
  lines.push(`# Journal: agent-${doc.header.name}`);
  if (doc.header.session_id) lines.push(`session_id: ${doc.header.session_id}`);
  if (doc.header.machine) lines.push(`machine: ${doc.header.machine}`);
  if (doc.header.started) lines.push(`started: ${doc.header.started}`);
  if (doc.header.last_updated) lines.push(`last_updated: ${doc.header.last_updated}`);
  lines.push("\n---\n");
  for (const entry of doc.entries.slice(0, limit)) {
    lines.push(`## ${entry.ts_display} · ${entry.category}`);
    if (entry.body) lines.push(entry.body);
    lines.push("");
  }
  if (doc.entries.length > limit) {
    lines.push(`(+${doc.entries.length - limit} older entries; raise --limit to see them)`);
  }
  return lines.join("\n").trimEnd();
}

const FRESHNESS_SECS = 600;
function renderStaleBannerIfNeeded(lastHeartbeat: string | undefined): string {
  if (!lastHeartbeat) return "";
  const ts = Date.parse(lastHeartbeat);
  if (!Number.isFinite(ts)) return "";
  const ageSec = Math.floor((Date.now() - ts) / 1000);
  if (ageSec < FRESHNESS_SECS) return "";
  const m = Math.floor(ageSec / 60);
  return `[STALE: heartbeat ${m}m old, agent may be dead]\n\n`;
}

function parseSafe(path: string): JournalDoc | null {
  try {
    if (!existsSync(path)) return null;
    const content = readFileSync(path, "utf8");
    return parseJournal(path, content);
  } catch {
    return null;
  }
}
