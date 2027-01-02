import { homedir } from "node:os";
import { join } from "node:path";
import type { Command } from "commander";
import type { EmitContext } from "../commander.ts";
import {
  type DevtoolName,
  type DevtoolsReport,
  enrichFromApi,
  readDevtools,
} from "../lib/devtools.ts";
import { activeLimitHits } from "../lib/usage/limit-hits.ts";
import { resetsIn } from "../lib/usage/rank.ts";
import {
  adviseRoute,
  ROUTE_FAMILIES,
  type RouteAccount,
  type RouteAdvice,
  type RouteFamily,
  type RouteInstance,
  readT3Instances,
  routeAccountsOf,
  writeRouteSnapshot,
} from "../lib/usage-route.ts";

/**
 * `devtools pick`: which signed-in account of one model family should take
 * the next batch of helper agents, named as the T3 Code provider instance to
 * hand to `delegate_task`. Reads live usage, saves the routing snapshot that
 * the session hooks read, and suggests a switch only when the asking session's
 * own account is tight and a sibling has clearly more room. When a different
 * account should be used next for ordinary work (the dashboard's "use next"
 * tag), the answer names that one too. ADR 0318.
 */

const FAMILY_TOOL: Record<RouteFamily, DevtoolName> = {
  claude: "claude-code",
  codex: "codex",
  gemini: "antigravity",
};

/** Everything that touches the machine, replaceable for tests. */
export interface PickCommandDeps {
  readReport?: (tool: DevtoolName, live: boolean) => Promise<DevtoolsReport>;
  instances?: () => RouteInstance[];
  limitHits?: typeof activeLimitHits;
  saveSnapshot?: (report: DevtoolsReport) => void;
  env?: NodeJS.ProcessEnv;
  home?: string;
  now?: () => number;
}

interface PickOpts {
  family?: string;
  model?: string;
  instance?: string;
  home?: string;
  api?: boolean;
  format: string;
}

async function defaultReadReport(tool: DevtoolName, live: boolean): Promise<DevtoolsReport> {
  const report = readDevtools({ only: [tool] });
  if (live) await enrichFromApi(report);
  return report;
}

/**
 * The asking session's credential directory for `family`, when this process
 * runs inside that family's agent. A Codex session asking about Claude has no
 * Claude account of its own.
 */
export function sessionHomeFor(
  family: RouteFamily,
  env: NodeJS.ProcessEnv,
  home: string,
): string | null {
  if (family === "claude") {
    const dir = env.CLAUDE_CONFIG_DIR?.trim();
    if (dir) return dir;
    return env.CLAUDECODE === "1" ? join(home, ".claude") : null;
  }
  if (family === "codex") return env.CODEX_HOME?.trim() || null;
  return null;
}

export function registerPickCommand(
  parent: Command,
  emit: EmitContext,
  deps: PickCommandDeps = {},
): void {
  parent
    .command("pick")
    .description(
      "Which account of a model family should take the next helper batch (a T3 Code provider instance)",
    )
    .requiredOption("--family <name>", `Model family: ${ROUTE_FAMILIES.join(" | ")}`)
    .option(
      "--model <name>",
      "Model the helpers will use, so model-specific limits count (e.g. fable)",
    )
    .option("--instance <id>", "The asking session's T3 provider instance, when known")
    .option(
      "--home <dir>",
      "The asking session's credential directory (default: from the environment)",
    )
    .option("--no-api", "Use local snapshots only; skip live usage reads")
    .option("--format <type>", "Output format: table, json", "table")
    .action(async (opts: PickOpts) => {
      const family = opts.family as RouteFamily;
      if (!ROUTE_FAMILIES.includes(family)) {
        emit.error({
          code: "bad_family",
          message: `unknown --family: ${opts.family}`,
          hint: `valid: ${ROUTE_FAMILIES.join(", ")}`,
        });
        return;
      }
      const home = deps.home ?? homedir();
      const live = opts.api !== false;
      const report = await (deps.readReport ?? defaultReadReport)(FAMILY_TOOL[family], live);
      if (live) (deps.saveSnapshot ?? ((r) => writeRouteSnapshot(r, home)))(report);
      const accounts: RouteAccount[] = routeAccountsOf(report);
      const now = (deps.now ?? Date.now)();
      const advice = adviseRoute({
        family,
        accounts,
        instances: (deps.instances ?? (() => readT3Instances(home)))(),
        model: opts.model,
        currentInstanceId: opts.instance ?? null,
        currentHome: opts.home ?? sessionHomeFor(family, deps.env ?? process.env, home),
        now,
        limitHits: (deps.limitHits ?? activeLimitHits)({ home, now }),
      });
      if (opts.format === "json") {
        emit.config({ format: "json" });
        emit.data({ ok: true, generatedAt: report.generatedAt, ...advice });
        return;
      }
      emit.text(renderPick(advice, now));
    });
}

const ACTION_LINE: Record<RouteAdvice["action"], string> = {
  switch: "Switch: start the next helper batch on",
  stay: "Stay on this session's account.",
  pick: "Start the next helper batch on",
};

/** The "use next" account, when the batch answer above it names another one. */
function nextLines(a: RouteAdvice, now: number): string[] {
  const named = a.action === "stay" ? a.current : a.best;
  if (!a.next || a.next.accountId === named?.accountId) return [];
  const n = a.next;
  const reset = resetsIn(n.limit.resetsAt, now);
  const target = n.instanceId ? `${n.displayName} (\`${n.instanceId}\`)` : n.displayName;
  return [
    `  Other work, including one or two short helpers: use ${target} next.`,
    `  It has ${Math.round(n.limit.left)}% left on its ${n.limit.window} limit${reset ? `, which ${reset}` : ""}.${
      n.room.tight ? " A large batch could empty it mid-job." : ""
    }`,
  ];
}

export function renderPick(a: RouteAdvice, now = Date.now()): string {
  const lines: string[] = [];
  const target = a.best ? `${a.best.displayName} (\`${a.best.instanceId}\`)` : "none";
  lines.push(
    a.action === "stay" ? ACTION_LINE.stay : `${ACTION_LINE[a.action]} ${target}`,
    `  ${a.reason}`,
    ...nextLines(a, now),
    "",
  );
  if (!a.candidates.length) {
    lines.push("  No account in this family reports its limits.");
    return lines.join("\n");
  }
  const rows = [...a.candidates];
  if (a.current && !rows.some((c) => c.accountId === a.current?.accountId)) rows.push(a.current);
  const width = Math.max(...rows.map((c) => c.displayName.length));
  for (const c of rows) {
    const mark = a.current?.accountId === c.accountId ? "you →" : "     ";
    const tight = c.room.tight ? "  tight" : "";
    lines.push(
      `${mark} ${c.displayName.padEnd(width)}  ${String(Math.round(c.room.left)).padStart(3)}% left (${c.room.window})  ${c.instanceId ?? "-"}${tight}`,
    );
  }
  return lines.join("\n");
}
