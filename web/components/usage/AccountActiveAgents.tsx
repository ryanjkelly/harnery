import Link from "next/link";
import { AgentChip } from "@/components/AgentChip";
import { Tooltip } from "@/components/ui/tooltip";
import { cn } from "@/lib/cn";
import type { ToolStatus } from "@/lib/devtools-reader";
import { TONE } from "@/lib/tone";
import type { ActiveAccountAgent, UsageActiveAgents } from "@/lib/usage-active-agents";

const ACTIVE_PILL =
  "inline-flex cursor-help items-center gap-1 whitespace-nowrap rounded-full border px-1.5 py-px text-[11px] font-medium";

const MAX_TOOLTIP_AGENTS = 8;
const MAX_TASK_CHARS = 56;

const TOOL_ORDER: readonly ToolStatus["tool"][] = ["claude-code", "codex", "cursor", "antigravity"];

const TOOL_LABELS: Record<ToolStatus["tool"], string> = {
  "claude-code": "Claude Code",
  codex: "Codex",
  cursor: "Cursor",
  antigravity: "Antigravity",
};

function truncateTask(task: string): string {
  const clean = task.trim().replace(/\s+/g, " ");
  if (clean.length <= MAX_TASK_CHARS) return clean;
  return `${clean.slice(0, MAX_TASK_CHARS - 1)}…`;
}

function activityDisplay(activity: ActiveAccountAgent["activity"]): {
  label: string;
  className: string;
} {
  if (activity === "working") {
    return { label: "working", className: TONE.act.text };
  }
  if (activity === "needs_input") {
    return { label: "needs input", className: TONE.warn.text };
  }
  return { label: "idle", className: "text-muted-foreground" };
}

/** Compact live-agents chip for a single account row, with AgentChip hover details. */
export function AccountActiveAgents({ agents }: { agents?: readonly ActiveAccountAgent[] }) {
  if (!agents || agents.length === 0) return null;

  const working = agents.filter((a) => a.activity === "working").length;
  const idle = agents.length - working;
  const pillLabel =
    working > 0 && idle > 0
      ? `${working} working · ${idle} idle`
      : working > 0
        ? `${working} working`
        : `${agents.length} active`;

  const visible = agents.slice(0, MAX_TOOLTIP_AGENTS);
  const overflow = agents.length - visible.length;

  return (
    <Tooltip
      side="top"
      className="max-w-sm"
      content={
        <div className="space-y-1.5">
          <div className="font-medium text-foreground">
            {`${agents.length} active ${agents.length === 1 ? "session" : "sessions"} on this account`}
          </div>
          <ul className="space-y-1">
            {visible.map((agent) => {
              const state = activityDisplay(agent.activity);
              const task = agent.task ? truncateTask(agent.task) : "";
              return (
                <li key={agent.instance_id} className="space-y-0.5">
                  <div className="flex items-center gap-1.5">
                    <AgentChip name={agent.name} className="font-mono text-[11px]" />
                    <span className={cn("shrink-0 text-[11px]", state.className)}>
                      {state.label}
                    </span>
                  </div>
                  {task ? (
                    <div className="truncate text-[11px] text-muted-foreground">{task}</div>
                  ) : null}
                </li>
              );
            })}
          </ul>
          {overflow > 0 ? (
            <div className="text-[11px] text-muted-foreground">{`+${overflow} more`}</div>
          ) : null}
          <Link
            href="/live"
            className="inline-block pt-1 text-[11px] text-muted-foreground underline underline-offset-2 hover:text-foreground"
          >
            {"Open Live stream →"}
          </Link>
        </div>
      }
    >
      <span className={cn(ACTIVE_PILL, working > 0 ? TONE.act.pill : TONE.neutral.pill)}>
        {working > 0 ? (
          <span className={cn("size-1.5 rounded-full", TONE.act.dot)} aria-hidden="true" />
        ) : null}
        {pillLabel}
      </span>
    </Tooltip>
  );
}

/** Quiet footer notice listing live sessions on multi-account tools that could not be pinned to a store. */
export function UnattributedAgentsNotice({
  unattributedByTool,
}: {
  unattributedByTool: UsageActiveAgents["unattributedByTool"];
}) {
  const groups = TOOL_ORDER.map((tool) => ({
    tool,
    agents: unattributedByTool[tool] ?? [],
  })).filter((group) => group.agents.length > 0);

  if (groups.length === 0) return null;

  return (
    <div className="mt-3 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
      <span>Unmatched live sessions:</span>
      {groups.map(({ tool, agents }) => (
        <span key={tool} className="inline-flex flex-wrap items-center">
          <span>{`${TOOL_LABELS[tool]} (`}</span>
          {agents.map((agent, index) => (
            <span key={agent.instance_id} className="inline-flex items-center">
              {index > 0 ? <span className="mr-1">,</span> : null}
              <AgentChip name={agent.name} className="font-mono text-xs" />
            </span>
          ))}
          <span>{")"}</span>
        </span>
      ))}
    </div>
  );
}
