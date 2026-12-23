// Compact chronological "Next up" reset & expiry timeline strip for the Usage page.

import { limitHitResetMs, selectActiveLimitHits } from "harnery/lib/usage/limit-hits";
import { LIMIT_POOL_LABELS } from "harnery/lib/usage/pools";
import type { LimitHit } from "harnery/lib/usage/types";
import { BrandLogo } from "@/components/BrandLogo";
import { FormattedDateTime } from "@/components/FormattedDateTime";
import {
  accountLimitHits,
  accountMeters,
  DAY,
  groupResets,
  type Meter,
  RESET_KIND_HINT,
  relLabel,
  riskOf,
  TOOL_LABELS,
} from "@/components/UsageBoard";
import { Badge } from "@/components/ui/badge";
import { Tooltip } from "@/components/ui/tooltip";
import { cn } from "@/lib/cn";
import type { ToolStatus } from "@/lib/devtools-reader";
import { TONE, type Tone } from "@/lib/tone";

const DEFAULT_MAX_ITEMS = 5;
const DEFAULT_GRANT_WINDOW_MS = 7 * DAY;
const RESET_GROUP_WINDOW_MS = 120_000;
const GRANT_URGENT_MS = 3 * DAY;
const MAX_HANDLE_LEN = 18;

export interface UpcomingEvent {
  id: string;
  kind: "limit-hit" | "reset" | "grant-expiry";
  tool: ToolStatus["tool"];
  accountEmail: string;
  accountShort: string;
  label: string;
  detail: string;
  at: string;
  atMs: number;
  tone: Tone;
  tag?: string;
}

/**
 * Compact display handle for an account email or id: strips tool prefixes
 * (`codex:abc` → `abc`), drops email domains (`alice@example.com` → `alice`),
 * and truncates cleanly past 18 characters.
 */
export function shortAccountHandle(emailOrId: string): string {
  const trimmed = emailOrId.trim();
  if (!trimmed) return "";
  const stripped = trimmed.replace(/^[^:@]+:(?:dir:)?/, "");
  const atIdx = stripped.indexOf("@");
  const handle = atIdx > 0 ? stripped.slice(0, atIdx) : stripped;
  if (handle.length <= MAX_HANDLE_LEN) return handle;
  return `${handle.slice(0, MAX_HANDLE_LEN - 1)}…`;
}

function cleanMeterLabel(label: string): string {
  return label.replace(/\s*\([^)]*\)/g, "").trim();
}

function stripSharedPrefix(first: string, second: string): string {
  const fLow = first.toLowerCase();
  const sLow = second.toLowerCase();
  if (sLow.startsWith(`${fLow} `)) {
    return second.slice(first.length + 1).trim();
  }
  if (fLow === "5-hour" && /^5h\s+/i.test(second)) {
    return second.replace(/^5h\s+/i, "").trim();
  }
  const firstWord = first.split(/\s+/)[0];
  if (firstWord && sLow.startsWith(`${firstWord.toLowerCase()} `)) {
    return second.slice(firstWord.length + 1).trim();
  }
  return second;
}

function mergeResetLabels(meters: readonly Meter[]): string {
  const labels = meters.map((m) => cleanMeterLabel(m.label));
  const first = labels[0] ?? "Limit";
  if (labels.length === 1) return `${first} resets`;
  if (labels.length === 2) {
    const second = stripSharedPrefix(first, labels[1] ?? "");
    return second ? `${first} + ${second} reset` : `${first} resets`;
  }
  if (labels.some((l) => l.toLowerCase() === "monthly")) {
    return "Monthly cycle resets";
  }
  return `${first} + ${labels.length - 1} more reset`;
}

function resetDetail(meters: readonly Meter[], at: string, now: number): string {
  const when = relLabel(at, now);
  if (meters.length === 1) {
    const m = meters[0]!;
    const name = cleanMeterLabel(m.label);
    return m.left != null
      ? `${name} limit is at ${m.left}% left and resets ${when}.`
      : `${name} limit resets ${when}.`;
  }
  const parts = meters.map((m) => {
    const name = cleanMeterLabel(m.label);
    return m.left != null ? `${name} (${m.left}% left)` : name;
  });
  return `${parts.join(", ")} reset ${when}.`;
}

function limitHitDetail(hit: LimitHit, at: string, now: number): string {
  const pool = LIMIT_POOL_LABELS[hit.pool];
  const scope = hit.pool === "account" ? "the whole account" : `the ${pool} pool`;
  const when = hit.resetEstimated
    ? `assumed to clear ${relLabel(at, now)}`
    : `clears ${relLabel(at, now)}`;
  return `Usage limit hit on ${scope} by ${hit.source}; ${when}.${hit.summary ? ` Reply: ${hit.summary}` : ""}`;
}

function eventPriority(ev: UpcomingEvent): number {
  if (ev.kind === "limit-hit") return 0;
  if (ev.kind === "reset" && ev.tone === "danger") return 1;
  if (ev.kind === "grant-expiry") return 2;
  if (ev.kind === "reset" && ev.tone === "warn") return 3;
  return 4;
}

/**
 * Collect chronological upcoming limit-hit clears, deduplicated meter resets,
 * and soon-expiring reset grants across all active accounts.
 */
export function collectUpcomingEvents(
  tools: ToolStatus[],
  limitHits: readonly LimitHit[],
  now: number,
  opts?: { maxItems?: number; grantWindowMs?: number },
): UpcomingEvent[] {
  const maxItems = opts?.maxItems ?? DEFAULT_MAX_ITEMS;
  const grantWindowMs = opts?.grantWindowMs ?? DEFAULT_GRANT_WINDOW_MS;
  const activeHits = selectActiveLimitHits(limitHits, now);
  const matchedHits = new Set<LimitHit>();
  const events: UpcomingEvent[] = [];

  for (const t of tools) {
    for (const a of t.accounts) {
      const meters = accountMeters(a);
      const hits = accountLimitHits(t.tool, a, activeHits);
      const futureMeters = meters
        .map((m) => ({
          meter: m,
          atMs: m.resetsAt ? Date.parse(m.resetsAt) : Number.NaN,
        }))
        .filter((x) => Number.isFinite(x.atMs) && x.atMs > now);
      const hasActiveMeters = futureMeters.length > 0 || meters.some((m) => m.left != null);
      if (!a.loggedIn && !hasActiveMeters && hits.length === 0) continue;

      const accountEmail = a.email ?? a.id.replace(/^[^:]+:/, "");
      const accountShort = shortAccountHandle(accountEmail);

      // (a) Active limit hits clearing for this account.
      for (const hit of hits) {
        matchedHits.add(hit);
        const atMs = limitHitResetMs(hit);
        if (!Number.isFinite(atMs) || atMs <= now) continue;
        const at = new Date(atMs).toISOString();
        events.push({
          id: `limit-hit:${t.tool}:${a.id}:${hit.pool}:${atMs}`,
          kind: "limit-hit",
          tool: t.tool,
          accountEmail,
          accountShort,
          label: `${LIMIT_POOL_LABELS[hit.pool]} limit clears`,
          detail: limitHitDetail(hit, at, now),
          at,
          atMs,
          tone: "danger",
          tag: "blocked",
        });
      }

      // (b) Upcoming meter resets, grouped within 2 minutes per account.
      futureMeters.sort((x, y) => x.atMs - y.atMs || x.meter.slot - y.meter.slot);
      const clusters: Array<{ atMs: number; at: string; meters: Meter[] }> = [];
      for (const item of futureMeters) {
        const last = clusters[clusters.length - 1];
        if (last && item.atMs - last.atMs <= RESET_GROUP_WINDOW_MS) {
          last.meters.push(item.meter);
        } else {
          clusters.push({
            atMs: item.atMs,
            at: item.meter.resetsAt!,
            meters: [item.meter],
          });
        }
      }

      for (const cluster of clusters) {
        const ordered = [...cluster.meters].sort(
          (x, y) => x.slot - y.slot || x.label.localeCompare(y.label),
        );
        const knownLefts = ordered.map((m) => m.left).filter((l): l is number => l != null);
        const hasZero = knownLefts.some((l) => l === 0);
        const hasRisk = ordered.some((m) => {
          const sev = riskOf(m, now)?.severity;
          return sev === "critical" || sev === "warning";
        });
        const minLeft = knownLefts.length ? Math.min(...knownLefts) : null;

        let tone: Tone = "neutral";
        let tag: string | undefined;
        if (hasZero) {
          tone = "danger";
          tag = "0% left";
        } else if (hasRisk) {
          tone = "warn";
          tag = minLeft != null ? `${minLeft}% left` : undefined;
        }

        events.push({
          id: `reset:${t.tool}:${a.id}:${cluster.atMs}:${ordered.map((m) => m.label).join("|")}`,
          kind: "reset",
          tool: t.tool,
          accountEmail,
          accountShort,
          label: mergeResetLabels(ordered),
          detail: resetDetail(ordered, cluster.at, now),
          at: cluster.at,
          atMs: cluster.atMs,
          tone,
          ...(tag ? { tag } : {}),
        });
      }

      // (c) Expiring reset grants within grantWindowMs.
      for (const group of groupResets(a.resets ?? [])) {
        group.grants.forEach((g, idx) => {
          const atMs = g.expiresAt ? Date.parse(g.expiresAt) : Number.NaN;
          if (!Number.isFinite(atMs) || atMs <= now || atMs - now > grantWindowMs) return;
          const count = g.left;
          const kindWord = group.kind === "fable" ? "Fable" : "full";
          const urgent = atMs - now <= GRANT_URGENT_MS;
          const at = g.expiresAt!;
          const label = `${count} ${kindWord} reset${count === 1 ? "" : "s"} expire${count === 1 ? "s" : ""}`;
          const grantName = g.label ? ` (${g.label})` : "";
          const detail = `${count} ${kindWord} reset${count === 1 ? "" : "s"}${grantName} expire${count === 1 ? "s" : ""} ${relLabel(at, now)}. ${RESET_KIND_HINT[group.kind]}`;
          events.push({
            id: `grant-expiry:${t.tool}:${a.id}:${group.kind}:${atMs}:${idx}`,
            kind: "grant-expiry",
            tool: t.tool,
            accountEmail,
            accountShort,
            label,
            detail,
            at,
            atMs,
            tone: urgent ? "warn" : "accent",
            ...(urgent ? { tag: "expiring" } : {}),
          });
        });
      }
    }
  }

  // Fallback tool-level active limit hits that did not match any known account.
  for (const hit of activeHits) {
    if (matchedHits.has(hit)) continue;
    const atMs = limitHitResetMs(hit);
    if (!Number.isFinite(atMs) || atMs <= now) continue;
    const at = new Date(atMs).toISOString();
    const accountEmail = hit.accountId.replace(/^[^:]+:/, "");
    events.push({
      id: `limit-hit:${hit.tool}:${hit.accountId}:${hit.pool}:${atMs}`,
      kind: "limit-hit",
      tool: hit.tool,
      accountEmail,
      accountShort: shortAccountHandle(hit.accountId),
      label: `${LIMIT_POOL_LABELS[hit.pool]} limit clears`,
      detail: limitHitDetail(hit, at, now),
      at,
      atMs,
      tone: "danger",
      tag: "blocked",
    });
  }

  events.sort(
    (a, b) => a.atMs - b.atMs || eventPriority(a) - eventPriority(b) || a.id.localeCompare(b.id),
  );

  return events.slice(0, Math.max(0, maxItems));
}

/** Rich hover tooltip for one timeline item. */
export function UpcomingEventTooltip({ event: ev }: { event: UpcomingEvent }) {
  return (
    <div className="space-y-0.5">
      <div className="font-medium">{`${TOOL_LABELS[ev.tool]} · ${ev.accountEmail}`}</div>
      <div className="opacity-80">{ev.detail}</div>
      <div className="opacity-80">
        <FormattedDateTime iso={ev.at} />
      </div>
    </div>
  );
}

export function UpcomingTimeline({
  tools,
  limitHits = [],
  now,
  maxItems,
}: {
  tools: ToolStatus[];
  limitHits?: readonly LimitHit[];
  now: number;
  maxItems?: number;
}) {
  const events = collectUpcomingEvents(tools, limitHits, now, { maxItems });
  if (events.length === 0) return null;

  return (
    <section
      aria-label="Next up"
      className="mb-4 overflow-hidden rounded-lg border border-border bg-card"
    >
      <div className="flex flex-col md:flex-row md:items-stretch">
        <div className="flex shrink-0 items-center border-b border-border bg-muted/40 px-3 py-1.5 text-[11px] font-medium uppercase tracking-wide text-muted-foreground md:border-b-0 md:border-r md:py-2">
          Next up
        </div>
        <div className="flex min-w-0 flex-1 flex-col divide-y divide-border md:flex-row md:divide-x md:divide-y-0">
          {events.map((ev) => (
            <Tooltip
              key={ev.id}
              side="top"
              triggerClassName={cn("flex min-w-0 flex-1", events.length < 3 ? "md:max-w-sm" : "")}
              content={<UpcomingEventTooltip event={ev} />}
            >
              <div className="flex w-full min-w-0 cursor-help flex-col justify-center gap-0.5 px-3 py-2 text-xs transition-colors hover:bg-muted/40">
                <div className="flex items-center justify-between gap-2">
                  <span className="flex min-w-0 items-center gap-1.5">
                    <BrandLogo brand={ev.tool} className="size-3.5 shrink-0" />
                    <span className="truncate font-medium text-foreground">{ev.accountShort}</span>
                  </span>
                  <span
                    className={cn(
                      "shrink-0 text-[11px] font-medium tabular-nums",
                      ev.tone !== "neutral" ? TONE[ev.tone].text : "text-foreground",
                    )}
                  >
                    {relLabel(ev.at, now)}
                  </span>
                </div>
                <div className="flex items-center justify-between gap-1.5">
                  <span className="truncate text-[11px] text-muted-foreground">{ev.label}</span>
                  {ev.tag ? (
                    <Badge tone={ev.tone} className="px-1 py-0 text-[10px]">
                      {ev.tag}
                    </Badge>
                  ) : null}
                </div>
              </div>
            </Tooltip>
          ))}
        </div>
      </div>
    </section>
  );
}
