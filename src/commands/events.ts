import { resolve } from "node:path";
import type { Command } from "commander";
import type { EmitContext, HarneryProgramContext } from "../commander.ts";
import { readLiveCoordinationRows } from "../core/agents/state/live-coordination-view.ts";
import { resolveBinName } from "../core/config.ts";
import {
  attachToolFailureDetailsV3,
  type EventHistoryCoverageV3,
  type EventHistoryGroupV3,
  type EventHistoryRowV3,
  eventHistoryCoverageV3,
  localStamp,
  parseHistoryInstantV3,
  queryEventHistoryV3,
  scanEventHistoryV3,
} from "../core/events/v3/history.ts";
import {
  type LatencyMetricV3,
  projectEconomicsV3,
  projectLatencyV3,
  readLedgerV3,
  type ToolLatencyV3,
  type TurnLatencyV3,
} from "../core/events/v3/index.ts";
import { importArchivedReadyEventsV3 } from "../core/events/v3/ready-history.ts";
import { TOOL_FAILURE_DETAILS_MAX_AGE_DAYS } from "../core/events/v3/tool-failure-details.ts";

interface LatencyOptions {
  root?: string;
  since?: string;
  until?: string;
  session?: string;
  limit?: string;
  json?: boolean;
  full?: boolean;
  candidate?: boolean;
  byTool?: boolean;
  byGeneration?: boolean;
}

interface QueryOptions {
  root?: string;
  since?: string;
  until?: string;
  type?: string[];
  session?: string;
  tool?: string;
  outcome?: string;
  countBy?: string;
  limit?: string;
  tz?: string;
  epochs?: boolean;
  json?: boolean;
}

const GROUPS: EventHistoryGroupV3[] = [
  "type",
  "session",
  "subject",
  "outcome",
  "day",
  "hour",
  "epoch",
];

interface GenerationLatencyRow {
  generation_id: string;
  turns: number;
  wall_ms: LatencyMetricV3;
  tool_ms: LatencyMetricV3;
  command_ms: LatencyMetricV3;
  wait_ms: LatencyMetricV3;
  agent_action_ms: LatencyMetricV3;
  inference_ms: LatencyMetricV3;
  harness_ms: LatencyMetricV3;
  residual_ms: LatencyMetricV3;
}

interface ToolLatencyRow extends ToolLatencyV3 {
  coverage: "complete" | "partial";
}

/** Historical inspection, explicit archive recovery, and canonical V3 projections. */
export function registerEventsCommand(
  program: Command,
  emit: EmitContext,
  context?: HarneryProgramContext,
): void {
  const command = program.command("events").description("Inspect the canonical event ledger");

  command
    .command("recover-ready <epoch>")
    .description("Import durable ready rows from one archived epoch into its searchable history")
    .option("--root <path>", "Explicit coordination root")
    .option("--max-events <n>", "Maximum spool receipts to inspect (default 1000)", "1000")
    .option("--dry-run", "List the import without writing (default)")
    .option("--yes", "Apply the validated import to this archive")
    .option("--json", "Emit the import plan as JSON")
    .action(
      (
        epoch: string,
        options: {
          root?: string;
          maxEvents: string;
          dryRun?: boolean;
          yes?: boolean;
          json?: boolean;
        },
      ) => {
        if (options.yes && options.dryRun)
          throw new Error("--yes and --dry-run are mutually exclusive");
        const result = importArchivedReadyEventsV3(
          resolve(options.root ?? coordRoot(context)),
          epoch,
          {
            maxEvents: Number(options.maxEvents),
            yes: options.yes,
          },
        );
        if (options.json) {
          emit.config({ format: "json" });
          emit.data(result);
        } else {
          emit.text(`${JSON.stringify(result, null, 2)}\n`);
        }
      },
    );

  command
    .command("latency")
    .description("Project turn latency, token economics, and attribution from Event Ledger V3")
    .option("--root <path>", "Explicit coordination root")
    .option("--since <when>", "Start: 30d, 12h, 90m, or an ISO date/time")
    .option("--until <when>", "End (exclusive): same forms as --since")
    .option("--session <id-or-name>", "Instance id prefix or agent name (e.g. Xuxa or agent-Xuxa)")
    .option("--limit <n>", "Maximum rows to return in turn view (default 50; 0 = all)")
    .option("--candidate", "Read a pre-activation candidate ledger instead of active authority")
    .option("--by-tool", "Aggregate inclusive tool latency")
    .option("--by-generation", "Aggregate latency by generation")
    .option("--full", "With --json, also include the full latency and economics projections")
    .option("--json", "Emit the selected view (or full projections with --full) as JSON")
    .action((options: LatencyOptions) => {
      try {
        if (options.byTool && options.byGeneration) {
          throw new Error("--by-tool and --by-generation are mutually exclusive");
        }
        let limit: number | null;
        if (options.limit !== undefined) {
          if (!/^\d+$/.test(options.limit.trim())) {
            throw new Error("--limit must be a whole number (0 for all)");
          }
          const parsed = Number.parseInt(options.limit.trim(), 10);
          limit = parsed === 0 ? null : parsed;
        } else {
          limit = options.byTool || options.byGeneration ? null : 50;
        }
        const root = resolve(options.root ?? coordRoot(context));
        const authority = options.candidate ? "candidate" : "active";
        const read = readLedgerV3(root, { authority });
        if (!read.complete) {
          const diagnostics = read.diagnostics.map(({ code }) => code).join(", ") || "unknown";
          throw new Error(`V3 ledger read is incomplete: ${diagnostics}`);
        }
        const now = new Date();
        const sinceMs = options.since
          ? parseHistoryInstantV3(options.since, now).getTime()
          : undefined;
        const untilMs = options.until
          ? parseHistoryInstantV3(options.until, now).getTime()
          : undefined;
        const sessionFilter = resolveSessionFilter(root, options.session);

        const recordedAtByEventId = new Map<string, number>();
        const instanceByGeneration = new Map<string, string>();
        for (const { event } of read.events) {
          const at = Date.parse(event.time.recorded_at);
          if (Number.isFinite(at)) recordedAtByEventId.set(event.event_id, at);
          if (
            "generation_id" in event.scope &&
            event.scope.generation_id &&
            event.scope.instance_id
          ) {
            instanceByGeneration.set(event.scope.generation_id, event.scope.instance_id);
          }
        }

        const latency = projectLatencyV3(read);
        const economics = options.full ? projectEconomicsV3(read) : undefined;
        const filteredTurns = latency.turns.filter((turn) => {
          const at = recordedAtByEventId.get(turn.terminal_event_id);
          if (sinceMs !== undefined && (at === undefined || at < sinceMs)) return false;
          if (untilMs !== undefined && (at === undefined || at >= untilMs)) return false;
          if (sessionFilter) {
            const inst = instanceByGeneration.get(turn.generation_id) ?? "";
            if (!inst.startsWith(sessionFilter)) return false;
          }
          return true;
        });

        const totalTurns = latency.turns.length;
        const matchedTurns = filteredTurns.length;
        const turnRows =
          !options.byTool && !options.byGeneration && limit !== null && filteredTurns.length > limit
            ? filteredTurns.slice(-limit)
            : filteredTurns;
        const view = options.byTool
          ? { kind: "tool" as const, rows: summarizeByTool(filteredTurns) }
          : options.byGeneration
            ? { kind: "generation" as const, rows: summarizeByGeneration(filteredTurns) }
            : { kind: "turn" as const, rows: turnRows };

        if (options.json) {
          emit.config({ format: "json" });
          emit.data({
            root,
            authority,
            view,
            meta: {
              total_turns: totalTurns,
              matched_turns: matchedTurns,
              shown: view.rows.length,
              limit,
              truncated: view.kind === "turn" && view.rows.length < matchedTurns,
            },
            ...(options.full ? { latency, economics } : {}),
          });
          return;
        }
        if (view.kind === "tool") emit.text(renderTools(view.rows));
        else if (view.kind === "generation") emit.text(renderGenerations(view.rows));
        else {
          const note =
            view.rows.length < matchedTurns
              ? `Showing the latest ${view.rows.length} of ${matchedTurns} matching turns (--limit 0 for all).\n`
              : "";
          emit.text(`${renderTurns(view.rows)}${note}`);
        }
      } catch (error) {
        emit.error({
          code: "event_v3_latency_failed",
          message: error instanceof Error ? error.message : String(error),
        });
        throw error;
      }
    });

  command
    .command("epochs")
    .description(
      "List every retained ledger epoch (archives plus the active one) with its time span and event count",
    )
    .option("--root <path>", "Explicit coordination root")
    .option("--tz <zone>", "IANA time zone for printed times (default: this machine's)")
    .option("--json", "Emit the epoch summaries as JSON")
    .action((options: { root?: string; tz?: string; json?: boolean }) => {
      const root = resolve(options.root ?? coordRoot(context));
      const scan = scanEventHistoryV3(root, {}, { collectRows: false });
      if (options.json) {
        emit.config({ format: "json" });
        emit.data({ root, epochs: scan.epochs });
        return;
      }
      emit.text(renderEpochs(scan.epochs, options.tz));
    });

  command
    .command("query")
    .description(
      "Search or count events across the whole retained history, archives included, not only the active epoch",
    )
    .option("--root <path>", "Explicit coordination root")
    .option("--since <when>", "Start: 30d, 12h, 90m, or an ISO date/time")
    .option("--until <when>", "End (exclusive): same forms as --since")
    .option("--type <types...>", "Event types; exact, or a prefix ending in . or * (tool. coord.*)")
    .option("--session <id-or-name>", "Instance id/prefix (with or without inst_) or agent name")
    .option("--tool <name>", "Tool name or command executable (Bash, Edit, git, ...)")
    .option("--outcome <outcome>", "Completion outcome (succeeded, failed, ...)")
    .option("--count-by <field>", `Count matches instead of listing them: ${GROUPS.join(", ")}`)
    .option("--limit <n>", "Rows to list, most recent kept (default 50; 0 = all)")
    .option("--tz <zone>", "IANA time zone for printed times and day/hour groups")
    .option("--epochs", "With --json, include the per-epoch metadata array (omitted by default)")
    .option("--json", "Emit JSON")
    .action((options: QueryOptions) => {
      try {
        const root = resolve(options.root ?? coordRoot(context));
        const countBy = options.countBy as EventHistoryGroupV3 | undefined;
        if (countBy && !GROUPS.includes(countBy)) {
          throw new Error(`--count-by must be one of: ${GROUPS.join(", ")}`);
        }
        const limit = options.limit === undefined ? 50 : Number(options.limit);
        if (!Number.isInteger(limit) || limit < 0)
          throw new Error("--limit must be a whole number");
        const now = new Date();
        const sessionFilter = resolveSessionFilter(root, options.session);
        const since = options.since ? parseHistoryInstantV3(options.since, now) : undefined;
        const scan = queryEventHistoryV3(
          root,
          {
            since,
            until: options.until ? parseHistoryInstantV3(options.until, now) : undefined,
            types: options.type,
            session: sessionFilter,
            subject: options.tool,
            outcome: options.outcome,
          },
          { countBy, timeZone: options.tz, limit },
        );
        const reach = eventHistoryCoverageV3(root, scan, since);
        const coverage = coverageLine(scan.epochs, scan.skipped_epochs, reach, options.tz);
        if (countBy) {
          const counts = scan.counts ?? [];
          if (options.json) {
            emit.config({ format: "json" });
            emit.data({
              root,
              matches: scan.matches,
              count_by: countBy,
              counts,
              epochs_scanned: scan.epochs.length,
              skipped_epochs: scan.skipped_epochs,
              coverage: reach,
              ...(options.epochs ? { epochs: scan.epochs } : {}),
            });
            return;
          }
          emit.text(
            `${renderTable(
              [countBy.toUpperCase(), "COUNT"],
              counts.map(({ key, count }) => [key, String(count)]),
            )}${scan.matches} matching events. ${coverage}\n`,
          );
          return;
        }
        const shown = attachToolFailureDetailsV3(root, scan.rows ?? []);
        if (options.json) {
          emit.config({ format: "json" });
          emit.data({
            root,
            matches: scan.matches,
            rows: shown,
            epochs_scanned: scan.epochs.length,
            skipped_epochs: scan.skipped_epochs,
            coverage: reach,
            ...(options.epochs ? { epochs: scan.epochs } : {}),
          });
          return;
        }
        const note =
          shown.length < scan.matches
            ? `Showing the latest ${shown.length} of ${scan.matches} matching events (--limit 0 for all).`
            : `${scan.matches} matching events.`;
        emit.text(`${renderHistoryRows(shown, options.tz)}${note} ${coverage}\n`);
      } catch (error) {
        emit.error({
          code: "event_v3_query_failed",
          message: error instanceof Error ? error.message : String(error),
        });
        throw error;
      }
    });
}

function coverageLine(
  epochs: ReturnType<typeof scanEventHistoryV3>["epochs"],
  skipped: number,
  reach: EventHistoryCoverageV3,
  timeZone?: string,
): string {
  const first = epochs
    .map((epoch) => epoch.first_at)
    .filter(Boolean)
    .sort()[0];
  const span = first ? ` back to ${localStamp(first, timeZone)}` : "";
  const skippedNote = skipped > 0 ? `; ${skipped} older epochs skipped by --since` : "";
  const gap =
    reach.covers_since === false
      ? ` No history is kept from before ${reach.history_from ? localStamp(reach.history_from, timeZone) : "now"}, so this does not cover all of --since.`
      : "";
  return `Searched ${epochs.length} epochs${span}${skippedNote}.${gap}`;
}

function renderHistoryRows(rows: EventHistoryRowV3[], timeZone?: string): string {
  const table = renderTable(
    ["TIME", "TYPE", "SESSION", "SUBJECT", "TARGET", "OUTCOME", "MS", "EXIT"],
    rows.map((row) => [
      localStamp(row.recorded_at, timeZone),
      row.event_type,
      row.instance_id?.replace(/^inst_/, "").slice(0, 13) ?? "",
      row.subject ?? "",
      shortenStart(row.target ?? withoutLeadingComments(row.failure?.input ?? ""), 48),
      row.outcome ?? "",
      row.duration_ms === null ? "" : String(row.duration_ms),
      row.exit_code === null ? "" : String(row.exit_code),
    ]),
  );
  const failures = rows.filter((row) => row.failure);
  if (failures.length === 0) return table;
  const lines = failures.map((row) => {
    const failure = row.failure as NonNullable<EventHistoryRowV3["failure"]>;
    const what =
      row.target ?? (failure.input ? withoutLeadingComments(failure.input) : "(no input recorded)");
    const why = firstErrorLine(failure.error) ?? "(no error text reported)";
    return `${localStamp(row.recorded_at, timeZone)}  ${row.subject ?? "tool"} ${oneLine(what, 120)}\n    ${why}`;
  });
  return `${table}\nFailure details (private, kept ${TOOL_FAILURE_DETAILS_MAX_AGE_DAYS} days; --json shows full text):\n${lines.join("\n")}\n`;
}

function shortenStart(value: string, max: number): string {
  const flat = oneLine(value, Number.MAX_SAFE_INTEGER);
  return flat.length <= max ? flat : `…${flat.slice(flat.length - max + 1)}`;
}

function oneLine(value: string, max: number): string {
  const flat = value.replace(/\s+/g, " ").trim();
  return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`;
}

/** The first informative error line: a bare "Exit code N" says only that it failed. */
function firstErrorLine(error: string | null): string | null {
  if (!error) return null;
  const lines = error
    .split("\n")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  const informative = lines.find((part) => !/^exit code -?\d+$/i.test(part));
  const exit = lines.find((part) => /^exit code -?\d+$/i.test(part));
  if (!informative) return exit ? oneLine(exit, 200) : null;
  return oneLine(exit ? `${informative} (${exit.toLowerCase()})` : informative, 200);
}

/** Shell input without leading comment lines such as a declared intent. */
function withoutLeadingComments(value: string): string {
  const lines = value.split("\n");
  let index = 0;
  while (index < lines.length - 1 && /^\s*(#.*)?$/.test(lines[index] ?? "")) index++;
  return lines.slice(index).join("\n");
}

function renderEpochs(
  epochs: ReturnType<typeof scanEventHistoryV3>["epochs"],
  timeZone?: string,
): string {
  const table = renderTable(
    ["EPOCH", "FIRST EVENT", "LAST EVENT", "EVENTS", "MB", "MALFORMED"],
    epochs.map((epoch) => [
      epoch.name,
      epoch.first_at ? localStamp(epoch.first_at, timeZone) : "",
      epoch.last_at ? localStamp(epoch.last_at, timeZone) : "",
      String(epoch.events),
      (epoch.bytes / 1_048_576).toFixed(1),
      String(epoch.malformed_lines),
    ]),
  );
  const events = epochs.reduce((total, epoch) => total + epoch.events, 0);
  const bytes = epochs.reduce((total, epoch) => total + epoch.bytes, 0);
  return `${table}${events} events in ${epochs.length} epochs, ${(bytes / 1_048_576).toFixed(1)} MB. The active epoch rotates into the archives by size; search all of them with \`${resolveBinName()} events query\`.\n`;
}

function resolveSessionFilter(root: string, raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith("inst_")) return trimmed;
  const stripped = trimmed.replace(/^agent-/i, "");
  try {
    const match = readLiveCoordinationRows(root).find(
      (row) => (row.name ?? "").replace(/^agent-/i, "").toLowerCase() === stripped.toLowerCase(),
    );
    if (match?.instance_id) {
      return match.instance_id.startsWith("inst_")
        ? match.instance_id
        : `inst_${match.instance_id}`;
    }
  } catch {
    // Fall through to raw instance_id prefix matching when coordination view is unavailable.
  }
  return `inst_${trimmed}`;
}

function coordRoot(context: HarneryProgramContext | undefined): string {
  return resolve(
    context?.resolveCoordRoot?.() ??
      context?.repoRoot ??
      process.env.HARNERY_COORD_ROOT ??
      process.cwd(),
  );
}

function summarizeByGeneration(turns: TurnLatencyV3[]): GenerationLatencyRow[] {
  const groups = new Map<string, TurnLatencyV3[]>();
  for (const turn of turns) {
    const group = groups.get(turn.generation_id) ?? [];
    group.push(turn);
    groups.set(turn.generation_id, group);
  }
  return [...groups.entries()]
    .map(([generationId, group]) => ({
      generation_id: generationId,
      turns: group.length,
      wall_ms: sumMetrics(group.map(({ wall_ms }) => wall_ms)),
      tool_ms: sumMetrics(group.map(({ tool_ms }) => tool_ms)),
      command_ms: sumMetrics(group.map(({ command_exclusive_ms }) => command_exclusive_ms)),
      wait_ms: sumMetrics(group.map(({ wait_ms }) => wait_ms)),
      agent_action_ms: sumMetrics(
        group.map(({ response_latency }) => response_latency.agent_action_ms),
      ),
      inference_ms: sumMetrics(group.map(({ inference_ms }) => inference_ms)),
      harness_ms: sumMetrics(group.map(({ harness_ms }) => harness_ms)),
      residual_ms: sumMetrics(group.map(({ residual_ms }) => residual_ms)),
    }))
    .sort((left, right) => left.generation_id.localeCompare(right.generation_id));
}

function summarizeByTool(turns: TurnLatencyV3[]): ToolLatencyRow[] {
  const groups = new Map<string, ToolLatencyV3[]>();
  for (const turn of turns) {
    for (const tool of turn.tool_breakdown) {
      const key = `${tool.namespace}\0${tool.name}`;
      const group = groups.get(key) ?? [];
      group.push(tool);
      groups.set(key, group);
    }
  }
  const rows: ToolLatencyRow[] = [...groups.entries()].map(([key, group]) => {
    const [namespace, name] = key.split("\0");
    return {
      namespace: namespace ?? "",
      name: name ?? "",
      count: group.reduce((total, tool) => total + tool.count, 0),
      duration_ms: sumMetrics(group.map(({ duration_ms }) => duration_ms)),
      coverage: "complete",
    };
  });
  const incomplete = turns.filter(({ tool_ms }) => tool_ms.state === "unknown");
  if (incomplete.length > 0) {
    rows.push({
      namespace: "?",
      name: "unattributed",
      count: 0,
      duration_ms: {
        state: "unknown",
        known_ms: 0,
        reasons: unique(
          incomplete.flatMap(({ tool_ms }) => (tool_ms.state === "unknown" ? tool_ms.reasons : [])),
        ),
      },
      coverage: "partial",
    });
  }
  return rows.sort(
    (left, right) =>
      left.namespace.localeCompare(right.namespace) || left.name.localeCompare(right.name),
  );
}

function sumMetrics(metrics: LatencyMetricV3[]): LatencyMetricV3 {
  const known = metrics.reduce((total, metric) => total + metricValue(metric), 0);
  const reasons = unique(
    metrics.flatMap((metric) => (metric.state === "unknown" ? metric.reasons : [])),
  );
  return reasons.length === 0
    ? { state: "observed", value_ms: known }
    : { state: "unknown", known_ms: known, reasons };
}

function renderTurns(turns: TurnLatencyV3[]): string {
  return renderTable(
    [
      "GENERATION",
      "TURN",
      "WALL",
      "TOOL",
      "COMMAND",
      "WAIT",
      "ACTION",
      "POST-TOOL",
      "INFERENCE",
      "HARNESS",
      "RESIDUAL",
      "CONTEXT",
    ],
    turns.map((turn) => [
      turn.generation_id,
      turn.turn_id,
      formatMetric(turn.wall_ms),
      formatMetric(turn.tool_ms),
      formatMetric(turn.command_exclusive_ms),
      formatMetric(turn.wait_ms),
      formatMetric(turn.response_latency.agent_action_ms),
      formatMetric(turn.response_latency.post_tool_response_ms),
      formatMetric(turn.inference_ms),
      formatMetric(turn.harness_ms),
      formatMetric(turn.residual_ms),
      turn.context_percent === null ? "?" : `${turn.context_percent.toFixed(1)}%`,
    ]),
  );
}

function renderGenerations(rows: GenerationLatencyRow[]): string {
  return renderTable(
    [
      "GENERATION",
      "TURNS",
      "WALL",
      "TOOL",
      "COMMAND",
      "WAIT",
      "ACTION",
      "INFERENCE",
      "HARNESS",
      "RESIDUAL",
    ],
    rows.map((row) => [
      row.generation_id,
      String(row.turns),
      formatMetric(row.wall_ms),
      formatMetric(row.tool_ms),
      formatMetric(row.command_ms),
      formatMetric(row.wait_ms),
      formatMetric(row.agent_action_ms),
      formatMetric(row.inference_ms),
      formatMetric(row.harness_ms),
      formatMetric(row.residual_ms),
    ]),
  );
}

function renderTools(rows: ToolLatencyRow[]): string {
  return renderTable(
    ["NAMESPACE", "TOOL", "CALLS", "INCLUSIVE", "COVERAGE"],
    rows.map((row) => [
      row.namespace,
      row.name,
      String(row.count),
      formatMetric(row.duration_ms),
      row.coverage,
    ]),
  );
}

function renderTable(headers: string[], rows: string[][]): string {
  const widths = headers.map((header, index) =>
    Math.max(header.length, ...rows.map((row) => row[index]?.length ?? 0)),
  );
  const line = (row: string[]) =>
    row
      .map((cell, index) => cell.padEnd(widths[index] ?? cell.length))
      .join("  ")
      .trimEnd();
  return `${[line(headers), line(widths.map((width) => "-".repeat(width))), ...rows.map(line)].join("\n")}\n`;
}

function formatMetric(metric: LatencyMetricV3): string {
  if (metric.state === "observed") return `${metric.value_ms}ms`;
  return metric.known_ms > 0 ? `>=${metric.known_ms}ms?` : "?";
}

function metricValue(metric: LatencyMetricV3): number {
  return metric.state === "observed" ? metric.value_ms : metric.known_ms;
}

function unique(values: string[]): string[] {
  return [...new Set(values)].sort();
}
