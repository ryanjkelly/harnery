"use client";

import { CheckCircle2, Expand, ExternalLink, Search, TriangleAlert, X } from "lucide-react";
import { createContext, type ReactNode, useContext, useEffect, useRef } from "react";
import { AgentChip } from "@/components/AgentChip";
import type { CodecPanelScene, CodecScene } from "@/lib/codec/contracts";
import { incidentCitation, primaryIncident } from "@/lib/codec/incident-summary";
import { summaryIssue } from "@/lib/codec/semantic-brief";
import { COMMAND_ERROR_LABELS } from "../../../src/core/events/v3/live-observation";
import styles from "./codecRosterControls.module.css";
import { WallCaptionLine } from "./WallCaptionLine";

export const InspectAgent = createContext<(id: string) => void>(() => {});
export function InspectName({ panel, className }: { panel: CodecPanelScene; className?: string }) {
  const inspect = useContext(InspectAgent);
  return (
    <button
      type="button"
      className={styles.name}
      aria-haspopup="dialog"
      aria-label={`Inspect ${panel.identity.display_name} on ${panel.machine ?? "this machine"}`}
      onClick={() => inspect(panel.instance_id)}
    >
      <AgentChip name={panel.identity.display_name} prefix="" className={className} />
      <Expand aria-hidden />
    </button>
  );
}

export function activityLabel(panel: CodecPanelScene): string {
  if (panel.presence.value === "offline") return "Offline";
  if (panel.presence.value === "unknown") return "Signal stale";
  if (panel.activity.value === "needs-input") return "Needs input";
  if (panel.lifecycle.value === "blocked") return "Blocked";
  if (panel.activity.value === "working") return "Working";
  if (panel.lifecycle.value === "done") return "Done";
  return panel.activity.value === "idle" ? "Idle" : "Activity unknown";
}

const filters = [
  "All",
  "Working",
  "Idle",
  "Needs input",
  "Blocked",
  "Done",
  "Stale",
  "Offline",
] as const;
export type RosterFilter = (typeof filters)[number];
export function selectRoster(panels: CodecPanelScene[], filter: RosterFilter, query: string) {
  const words = query.trim().toLowerCase().split(/\s+/);
  const matches = query.trim()
    ? panels.filter((panel) => {
        const runtime = panel.runtime?.value;
        const haystack = [
          panel.identity.display_name,
          panel.identity.task?.value ?? panel.broadcastInheritedTask,
          panel.machine ?? "local",
          runtime?.harness,
          runtime?.model,
          panel.last_failure?.value.reason,
          panel.last_failure?.value.action,
          panel.last_recovery?.value.reason,
          panel.last_recovery?.value.action,
        ]
          .filter(Boolean)
          .join(" ")
          .toLowerCase();
        return words.every((word) => haystack.includes(word));
      })
    : panels;
  const counts = new Map<RosterFilter, number>();
  let visible = matches;
  for (const f of filters) {
    const subset =
      f === "All"
        ? matches
        : matches.filter((panel) => {
            if (f === "Stale") return panel.presence.value === "unknown";
            if (f === "Blocked")
              return panel.presence.value === "online" && panel.lifecycle.value === "blocked";
            return activityLabel(panel) === f;
          });
    counts.set(f, subset.length);
    if (f === filter) visible = subset;
  }
  return { visible, counts };
}

export function RosterControls({
  filter,
  query,
  counts,
  onFilter,
  onQuery,
}: {
  filter: RosterFilter;
  query: string;
  counts: Map<RosterFilter, number>;
  onFilter: (f: RosterFilter) => void;
  onQuery: (value: string) => void;
}) {
  return (
    <div className={styles.controls}>
      <label className={styles.search}>
        <Search aria-hidden />
        <input
          type="search"
          aria-label="Find agents by name, task, machine, harness, model or error"
          placeholder="Find agent or task"
          value={query}
          onChange={(event) => onQuery(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              event.preventDefault();
              onQuery("");
              onFilter("All");
            }
          }}
        />
      </label>
      <fieldset aria-label="Filter agents" className={styles.filters}>
        {filters.map((f) =>
          f === "All" || counts.get(f) || f === filter ? (
            <button
              key={f}
              type="button"
              aria-pressed={filter === f}
              data-filter={f}
              onClick={() => onFilter(f === filter ? "All" : f)}
            >
              {f} <strong>{counts.get(f)}</strong>
            </button>
          ) : null,
        )}
      </fieldset>
    </div>
  );
}

function stamp(value: string) {
  const date = new Date(value);
  return Number.isFinite(date.getTime())
    ? date.toLocaleString([], {
        month: "short",
        day: "numeric",
        hour: "numeric",
        minute: "2-digit",
        second: "2-digit",
      })
    : "Time unavailable";
}

export function IncidentNotice({
  panel,
  detail = false,
  stale = false,
}: {
  panel: CodecPanelScene;
  detail?: boolean;
  stale?: boolean;
}) {
  const primary = primaryIncident(panel);
  if (!primary) return null;
  return [primary, detail && panel.last_failure && panel.last_recovery].map((item) => {
    if (!item) return null;
    const { reason, action, exit_code, count } = item.value;
    const recovered = "failed_at" in item.value;
    const explanation = stale ? undefined : incidentCitation(item, panel.semantic)?.explanation;
    return (
      <div
        key={recovered ? "retry" : "failure"}
        className={styles.lastFailure}
        data-codec-last-failure={recovered ? undefined : true}
        data-codec-recovery={recovered || undefined}
        data-incident-history={
          (!recovered &&
            panel.attention.value !== "error" &&
            panel.attention.value !== "friction") ||
          undefined
        }
      >
        <div>
          {recovered ? (
            <CheckCircle2 aria-hidden size={14} />
          ) : (
            <TriangleAlert aria-hidden size={14} />
          )}
          {recovered ? "Retry succeeded" : "Last error"}
          {count && count > 1 ? ` · ${count} failures` : null}
          <time dateTime={item.observed_at} suppressHydrationWarning>
            {stamp(item.observed_at)}
          </time>
        </div>
        {recovered && "Previously · "}
        <strong>{reason}</strong>
        {exit_code !== undefined && ` · exit ${exit_code}`}
        {action && <p>{action}</p>}
        {(reason === "Command failed" || reason === "Tool failed") && (
          <p>No specific cause was recorded.</p>
        )}
        {detail && reason === COMMAND_ERROR_LABELS.diagnostic_unrecognized && (
          <p>Codec could not identify the cause. The raw error text stays private.</p>
        )}
        {explanation && <p>AI · {explanation}</p>}
      </div>
    );
  });
}

function InspectorSummary({ panel }: { panel: CodecPanelScene }) {
  const semantic = panel.semantic;
  if (!semantic) return null;
  const model = semantic.reader.configured_model;
  if (semantic.state !== "current") {
    return (
      <small>
        AI summary · {model} · {summaryIssue(semantic)}
      </small>
    );
  }
  const working =
    panel.presence.value === "online" &&
    panel.activity.value === "working" &&
    panel.lifecycle.value !== "done" &&
    panel.lifecycle.value !== "blocked";
  const shown = [panel.last_failure, panel.last_recovery].map(
    (item) => item && incidentCitation(item, semantic)?.text,
  );
  const current = working ? (semantic.summary?.value ?? semantic.headline?.value) : undefined;
  const summary = shown.includes(current) ? undefined : current;
  const result = shown.includes(semantic.recent_result?.value)
    ? undefined
    : semantic.recent_result?.value;
  if (!summary && !result) return null;
  return (
    <section>
      <h3>AI summary · {model}</h3>
      {summary && <p>{summary}</p>}
      {result && result !== summary && <p>Last result · {result}</p>}
      <small>Based on events through {stamp(semantic.observed_through_ts)}</small>
    </section>
  );
}

export function SessionInspector({
  panel,
  scene,
  live,
  stale,
  onClose,
  children,
}: {
  panel: CodecPanelScene;
  scene: CodecScene;
  live: boolean;
  stale: boolean;
  onClose: () => void;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const inspect = useContext(InspectAgent);
  useEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  const usage = panel.context_usage?.value;
  const op = panel.operation?.value;
  const history = panel.intent_history ?? [];
  const linked = scene.relationships.flatMap((edge) => {
    const outgoing = edge.from_instance_id === panel.instance_id;
    if (!outgoing && edge.to_instance_id !== panel.instance_id) return [];
    const peer = scene.panels.find(
      (p) => p.instance_id === (outgoing ? edge.to_instance_id : edge.from_instance_id),
    );
    if (!peer) return [];
    const relation =
      edge.kind === "shared-coordination"
        ? outgoing
          ? "Delegated to"
          : "Delegated by"
        : outgoing
          ? "Depends on"
          : "Needed by";
    return [
      <button type="button" key={edge.relationship_id} onClick={() => inspect(peer.instance_id)}>
        {relation} {peer.identity.display_name} · {edge.status}
      </button>,
    ];
  });
  return (
    <dialog
      ref={ref}
      className={styles.inspector}
      aria-labelledby="codec-inspect-name"
      onCancel={onClose}
      onPointerDown={(event) => {
        if (event.target === ref.current) onClose();
      }}
    >
      <div>
        <header>
          <div>
            <small>
              {live ? (panel.machine ?? scene.local_machine ?? "This machine") : "Simulation"} ·{" "}
              {stale ? "Last known · " : ""}
              {activityLabel(panel)}
            </small>
            <h2 id="codec-inspect-name">
              <AgentChip name={panel.identity.display_name} prefix="" />
            </h2>
          </div>
          <button type="button" aria-label="Close agent details" onClick={onClose}>
            <X aria-hidden />
          </button>
        </header>
        <p>{panel.identity.task?.value ?? panel.broadcastInheritedTask ?? "No task declared"}</p>
        <WallCaptionLine panel={panel} />
        <small>
          Updated {stamp(panel.updated_at)}
          {panel.lifecycle.value === "blocked" &&
            activityLabel(panel) !== "Blocked" &&
            " · Assignment blocked"}
          {panel.lifecycle.value === "done" &&
            activityLabel(panel) !== "Done" &&
            " · Assignment marked done"}
        </small>
        <IncidentNotice panel={panel} detail stale={stale} />
        {!stale && <InspectorSummary panel={panel} />}
        {children}
        {usage && (
          <p>
            {Number(usage.remaining_percent.toFixed(1))}% context left
            {usage.remaining_tokens !== undefined &&
              ` · ${usage.remaining_tokens.toLocaleString()} tokens remaining`}
            {usage.limit_tokens !== undefined && ` of ${usage.limit_tokens.toLocaleString()}`}
          </p>
        )}
        {op && panel.presence.value === "online" && panel.activity.value === "working" && (
          <section>
            <h3>
              {op.label} · {op.state}
            </h3>
            <p>{op.intent ?? op.tool_name}</p>
          </section>
        )}
        {linked.length > 0 && (
          <section>
            <h3>Team</h3>
            {linked}
          </section>
        )}
        {history.length > 0 && (
          <section>
            <h3>Recent steps</h3>
            {history.map((item) => (
              <p key={item.event_id}>
                <small>
                  {stamp(item.observed_at)} · {item.tool_name ?? item.category}
                </small>
                <br />
                {item.text}
              </p>
            ))}
          </section>
        )}
        {panel.recent_actions.length > 0 && (
          <section>
            <h3>Recent actions</h3>
            {panel.recent_actions.map((item) => (
              <p key={item.event_id}>
                {item.category} · {item.outcome} <small>{stamp(item.observed_at)}</small>
              </p>
            ))}
          </section>
        )}
        {live && !panel.machine && !panel.remote_source && (
          <a
            href={`/agents/${encodeURIComponent(panel.instance_id)}`}
            target="_blank"
            rel="noreferrer"
          >
            Open session <ExternalLink aria-hidden />
          </a>
        )}
      </div>
    </dialog>
  );
}
