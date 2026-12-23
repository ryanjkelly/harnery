import { activeLimitHits } from "harnery/lib/usage/limit-hits";
import { AgentChipProvider } from "@/components/AgentChip";
import { FormattedDateTime } from "@/components/FormattedDateTime";
import { Notice } from "@/components/layout/Notice";
import { PageHeader } from "@/components/layout/PageHeader";
import { PageShell } from "@/components/layout/PageShell";
import { UsageBoard } from "@/components/UsageBoard";
import { Tooltip } from "@/components/ui/tooltip";
import { UnattributedAgentsNotice } from "@/components/usage/AccountActiveAgents";
import { UpcomingTimeline } from "@/components/usage/UpcomingTimeline";
import { buildAgentSummaryMap } from "@/lib/agent-summary";
import { readInstanceIdentities } from "@/lib/coord-reader";
import { readDashboard } from "@/lib/dashboard-reader";
import { readDevtoolsReport } from "@/lib/devtools-reader";
import { readUsageActiveAgents } from "@/lib/usage-active-agents";

export const dynamic = "force-dynamic";

export default async function UsagePage() {
  const [report, agentsSnap] = await Promise.all([
    readDevtoolsReport(),
    readDashboard("agents").catch(() => undefined),
  ]);
  const now = Date.now();
  const limitHits = activeLimitHits({ now });
  const activeAgents =
    report.tools.length > 0 && agentsSnap
      ? readUsageActiveAgents(report.tools, { agents: agentsSnap })
      : { byAccount: {}, unattributedByTool: {}, agentNames: [] };
  const identities = activeAgents.agentNames.length ? readInstanceIdentities() : undefined;
  const summaries = activeAgents.agentNames.length
    ? buildAgentSummaryMap(activeAgents.agentNames, identities, agentsSnap)
    : {};
  return (
    <PageShell>
      <PageHeader
        title="Usage"
        description="How much each Claude Code, Codex, Cursor, and Antigravity account on this machine has left, its pace, and its resets. Plan and sign-in details are on the Tools page."
      />
      {report.error ? (
        <Notice tone="danger" title="Could not read agent usage">
          {report.error}
        </Notice>
      ) : null}
      {report.tools.length > 0 ? (
        <AgentChipProvider summaries={summaries}>
          <UpcomingTimeline tools={report.tools} limitHits={limitHits} now={now} />
          <UsageBoard
            tools={report.tools}
            now={now}
            limitHits={limitHits}
            activeAgentsByAccount={activeAgents.byAccount}
          />
          <UnattributedAgentsNotice unattributedByTool={activeAgents.unattributedByTool} />
          <p className="mt-5 text-xs text-muted-foreground">
            <Tooltip
              side="top"
              triggerClassName="inline"
              content={<FormattedDateTime iso={report.generatedAt} />}
            >
              <span className="cursor-help">
                as of <FormattedDateTime iso={report.generatedAt} kind="timestamp" />
              </span>
            </Tooltip>
          </p>
        </AgentChipProvider>
      ) : null}
    </PageShell>
  );
}
