import { activeLimitHits } from "harnery/lib/usage/limit-hits";
import { FormattedDateTime } from "@/components/FormattedDateTime";
import { Notice } from "@/components/layout/Notice";
import { PageHeader } from "@/components/layout/PageHeader";
import { PageShell } from "@/components/layout/PageShell";
import { UsageBoard } from "@/components/UsageBoard";
import { Tooltip } from "@/components/ui/tooltip";
import { readDevtoolsReport } from "@/lib/devtools-reader";

export const dynamic = "force-dynamic";

export default async function UsagePage() {
  const report = await readDevtoolsReport();
  const now = Date.now();
  const limitHits = activeLimitHits({ now });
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
        <>
          <UsageBoard tools={report.tools} now={now} limitHits={limitHits} />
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
        </>
      ) : null}
    </PageShell>
  );
}
