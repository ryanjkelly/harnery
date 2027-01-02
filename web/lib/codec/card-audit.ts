import type { AgentsSnapshot, Heartbeat } from "@/lib/coord-reader";

import {
  liveInstanceIdV3,
  nativeInstanceIdV3,
} from "../../../src/core/events/v3/live-route-observer";
import type { CodecCardCapture } from "./card-capture";

export interface CodecCardAuditFinding {
  instance_id: string;
  display_name: string;
  machine?: string;
  field: string;
  card: string | null;
  known: string | null;
  explanation: string;
  severity: "mismatch" | "unverified";
}

export interface CodecCardAuditReport {
  capture: CodecCardCapture;
  checked_at: string;
  authority_read_state: AgentsSnapshot["meta"]["read_state"];
  findings: CodecCardAuditFinding[];
  summary: { checked: number; mismatches: number; unverified: number };
}

/** Compare a browser-held card snapshot with an independent, current V3 read. */
export function compareCodecCards(
  capture: CodecCardCapture,
  authority: AgentsSnapshot,
  checkedAt: string,
): CodecCardAuditReport {
  const findings: CodecCardAuditFinding[] = [];
  const readState = authority.meta.read_state;
  // Terminal rows may retain only the canonical ledger ID. Join in that
  // space even when a row has no native alias or the native ID was hashed.
  const byId = new Map<string, Heartbeat>();
  if (readState.ok) {
    for (const row of [...authority.active, ...authority.stale, ...authority.terminal]) {
      for (const id of [row.instance_id, row.v3_instance_id]) {
        if (!id) continue;
        const alias = liveInstanceIdV3(id);
        if (!byId.has(alias)) byId.set(alias, row);
      }
    }
  }
  const capturedIds = new Set<string>();
  const seen = new Set<string>();
  const mismatch = (
    card: CodecCardCapture["cards"][number],
    field: string,
    cardValue: string | null,
    known: string | null,
    explanation: string,
  ) =>
    findings.push({
      instance_id: card.instance_id,
      display_name: card.display_name,
      ...(card.machine ? { machine: card.machine } : {}),
      field,
      card: cardValue,
      known,
      explanation,
      severity: "mismatch",
    });

  for (const card of capture.cards) {
    const id = liveInstanceIdV3(card.instance_id);
    const row = card.machine ? undefined : byId.get(id);
    const key = JSON.stringify([card.machine, row?.instance_id ?? id]);
    if (seen.has(key)) {
      mismatch(card, "card", "duplicate", "one card", "The same session appears more than once.");
    }
    seen.add(key);
    const unavailable = card.machine
      ? "Check this card on its source machine."
      : readState.ok
        ? null
        : readState.reason;
    if (unavailable !== null) {
      findings.push({
        instance_id: card.instance_id,
        display_name: card.display_name,
        ...(card.machine ? { machine: card.machine } : {}),
        field: "authority",
        card: null,
        known: null,
        explanation: unavailable,
        severity: "unverified",
      });
      continue;
    }
    if (!row) {
      findings.push({
        instance_id: card.instance_id,
        display_name: card.display_name,
        field: "agent",
        card: "visible",
        known: null,
        explanation:
          "No coordination record was found. This card may come from recent events alone.",
        severity: "unverified",
      });
      continue;
    }
    capturedIds.add(row.instance_id);
    // The card of a session waiting on a helper outlives its process.
    if (row.waiting_on_helper) continue;
    if (row.ledger_state === "terminal") {
      mismatch(
        card,
        "card",
        "visible",
        "terminal",
        "The session had ended by the time of the check.",
      );
      continue;
    }
    // A missing pool name falls back to the ID or its short prefix. Neither
    // is evidence against a name recovered from the event history.
    const name = row.name.trim().replace(/^agent-/, "");
    const nativeId = nativeInstanceIdV3(row.instance_id);
    if (
      name &&
      name !== row.instance_id &&
      name !== row.v3_instance_id &&
      name !== nativeId &&
      name !== nativeId.slice(0, 8) &&
      name !== card.display_name.trim().replace(/^agent-/, "")
    ) {
      mismatch(
        card,
        "name",
        card.display_name,
        name,
        "The session has a different name in coordination.",
      );
    }
    if (card.ledger_state && row.ledger_state && card.ledger_state !== row.ledger_state) {
      mismatch(
        card,
        "ledger state",
        card.ledger_state,
        row.ledger_state,
        "Ledger state changed since the card was projected.",
      );
    }
    if (row.age_seconds < authority.meta.stale_threshold_seconds) {
      if (card.presence !== "online") {
        mismatch(
          card,
          "presence",
          card.presence,
          "online",
          "The current agent observation is fresh.",
        );
      }
      if (
        row.activity !== "unknown" &&
        card.activity !== row.activity.replace("needs_input", "needs-input")
      ) {
        mismatch(
          card,
          "activity",
          card.activity,
          row.activity.replace("needs_input", "needs-input"),
          row.activity_updated_at &&
            Date.parse(row.activity_updated_at) > Date.parse(capture.scene_generated_at)
            ? "Coordination has a newer activity reading than the scene. The agent may have changed state between updates."
            : "Current coordination activity differs from the card.",
        );
      }
    } else if (card.presence === "online") {
      findings.push({
        instance_id: card.instance_id,
        display_name: card.display_name,
        field: "presence",
        card: card.presence,
        known: null,
        explanation: "The last heartbeat is too old to confirm that this agent is online.",
        severity: "unverified",
      });
    }
    const knownTask = row.task?.trim() || null;
    // V3 clears intentionally remove the cached task timestamp. The explicit
    // projection state still proves that a previously displayed label is stale.
    const taskCleared = "v3_task_state" in row && row.v3_task_state === "cleared";
    if ((knownTask !== null || row.task_updated_at || taskCleared) && card.task !== knownTask) {
      mismatch(
        card,
        "task",
        card.task,
        knownTask,
        "The declared task differs from the current coordination view.",
      );
    }
    if (row.task_state_updated_at && card.lifecycle !== row.task_state) {
      mismatch(
        card,
        "lifecycle",
        card.lifecycle,
        row.task_state,
        "The declared lifecycle differs from the current coordination view.",
      );
    }
  }

  for (const row of readState.ok ? authority.active : []) {
    if (row.ledger_state === "terminal" || capturedIds.has(row.instance_id)) continue;
    findings.push({
      instance_id: row.instance_id,
      display_name: row.name,
      field: "card",
      card: null,
      known: "active",
      explanation:
        "This session was active at the time of the check and missing from the snapshot.",
      severity: "mismatch",
    });
  }

  return {
    capture,
    checked_at: checkedAt,
    authority_read_state: authority.meta.read_state,
    findings,
    summary: {
      checked: capturedIds.size,
      mismatches: findings.filter((finding) => finding.severity === "mismatch").length,
      unverified: findings.filter((finding) => finding.severity === "unverified").length,
    },
  };
}
