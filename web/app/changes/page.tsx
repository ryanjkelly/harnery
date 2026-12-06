import { AgentChipProvider } from "@/components/AgentChip";
import { PageHeader } from "@/components/layout/PageHeader";
import { PageShell } from "@/components/layout/PageShell";
import { ChangesFeed } from "@/components/repo-changes/ChangesFeed";
import {
  buildAgentSummaryMap,
  buildEndedAgentSummaries,
  buildSubagentSummaries,
} from "@/lib/agent-summary";
import { readAgents, readInstanceIdentities } from "@/lib/coord-reader";
import { repoChangeWatcher } from "@/lib/repo-changes/server";

export const dynamic = "force-dynamic";
export const revalidate = 0;
export const metadata = { title: "Changes · Harnery" };

/**
 * /changes: every saved file in the project's repositories, as a live,
 * auto-scrolling stream of unified diffs. The watcher starts on the first
 * visit and keeps its history in memory until the dashboard restarts.
 */
export default async function ChangesPage() {
  // Start watching now so the client's first request finds it warm.
  repoChangeWatcher();
  const snap = readAgents();
  const agentNames = Array.from(new Set([...snap.active, ...snap.stale].map((h) => h.name))).sort();
  const identities = readInstanceIdentities();
  const summaries = {
    ...buildEndedAgentSummaries(identities),
    ...buildSubagentSummaries(identities),
    ...buildAgentSummaryMap(agentNames, identities),
  };

  return (
    // Phones scroll the whole page; wider screens pin it and scroll the feed panel.
    <div className="flex min-h-dvh flex-col bg-background md:fixed md:inset-0 md:min-h-0 md:overflow-hidden">
      <PageShell width="fill" compactNav={false}>
        <PageHeader
          className="mb-3 shrink-0"
          title="Changes"
          description={
            <>
              <span className="md:hidden">Every saved file as a diff, newest at the bottom.</span>
              <span className="hidden md:inline">
                {
                  "Every saved file in this project's repositories, as a diff, newest at the bottom. Each card shows what that save changed; open one to see its whole diff since the last commit. Ignored files and secret-looking paths are never shown."
                }
              </span>
            </>
          }
        />
        <AgentChipProvider summaries={summaries}>
          <ChangesFeed />
        </AgentChipProvider>
      </PageShell>
    </div>
  );
}
