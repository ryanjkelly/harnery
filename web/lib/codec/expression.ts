/**
 * Deterministic expressive layer (plan § creative presentation language).
 *
 * Derives the expression, attention, and focus-bubble channels from bounded,
 * already-sanitized evidence. Every rule is a pure function of evidence
 * timestamps against the injected clock — no model, no randomness — so the
 * whole vocabulary works with inference disabled. Values are presentation
 * interpretation and are labeled with provenance + confidence; they never
 * feed back into Harnery and never claim cognition (`deliberating` is always
 * `inferred`/low per the plan's expressive-vocabulary table).
 *
 * Channel independence: expression never overwrites activity or lifecycle,
 * and attention overlays always expire.
 */

import type { Incident } from "../../../src/core/semantic/incidents";
import type {
  CodecActivity,
  CodecAttention,
  CodecExpression,
  CodecPresence,
  Presented,
} from "./contracts";

export interface ExpressiveAction {
  category: "research" | "diagnostic" | "build" | "edit" | "test" | "coordinate" | "other";
  outcome: "started" | "ok" | "error" | "unknown";
  /** Only the outstanding incident can drive attention. */
  failure?: Pick<Incident, "severity" | "first_event_id" | "first_observed_at">;
  recovered_failure_id?: string;
  event_id: string;
  ts: string;
  /** Only the sanitized tool token and opaque operation identifier. */
  tool_name?: string;
  span_id?: string;
  /** Bounded declared intent, present only on action starts that carried one. */
  intent?: string;
  /** True when intent came from the local live-display overlay, not the ledger. */
  live_overlay?: boolean;
}

export interface ExpressiveInputs {
  /** Current presence after heartbeat/event freshness has been projected. */
  presence: CodecPresence;
  /** Authoritative activity from the V3 coordination projection. */
  activity: CodecActivity;
  /** Newest heartbeat or event observation for offline grace timing. */
  lastObservedAt?: string;
  /** Last turn.started, if any. */
  lastTurnStarted?: { ts: string; event_id: string };
  /** Last turn.completed, if any. */
  lastTurnCompleted?: { ts: string; event_id: string };
  /** Recent actions, ascending by source order (bounded upstream). */
  actions: readonly ExpressiveAction[];
  /** Currently open subagents (starts minus stops, floored at 0). */
  openSubagents: number;
  /** Declared coordination lifecycle, when evidence carries one. */
  lifecycleState?: { value: "active" | "blocked" | "done"; ts: string; event_id?: string };
  /** Context band from the panel's context gauge channel. */
  contextBand?: "ample" | "reduced" | "low" | "unknown";
  /** Newest compaction evidence, if any. */
  lastCompaction?: { phase: "started" | "completed"; ts: string; event_id: string };
  /** Currently open typed wait (started without a matching end). */
  openWait?: { kind?: string; wake_at?: string; ts: string; event_id: string };
  /** Newest observed image artifact (screenshots, browser captures). */
  lastImageObserved?: { ts: string; event_id: string };
}

export interface ExpressiveChannels {
  expression: Presented<CodecExpression>;
  attention: Presented<CodecAttention>;
  focus_bubble?: Presented<{
    text: string;
    basis: "event-backed" | "inferred";
    live_overlay?: boolean;
  }>;
}

/* Decay windows (ms). Deterministic against the injected clock. */
const ERROR_FLASH_MS = 10_000;
const FRICTION_MS = 5 * 60_000;
const CELEBRATE_MS = 8_000;
const ACTION_MS = 120_000;
const COORDINATING_MS = 60_000;
const RECOVERING_MS = 60_000;
const DELIBERATING_MIN_MS = 10_000;
const DELIBERATING_MAX_MS = 60_000;
const BUBBLE_MS = 120_000;
const INPUT_ATTENTION_MS = 60_000;
/** Repeated research/diagnostic actions in one turn that read as a sustained
 * investigation rather than a glance. */
const INVESTIGATING_THRESHOLD = 3;
/* Extended-tier windows. */
const COMPACTING_STARTED_MS = 120_000;
const COMPACTING_COMPLETED_MS = 30_000;
const OBSERVING_MS = 30_000;
const DORMANT_MIN_MS = 60_000;
const WRAPPING_UP_MS = 60_000;
/** Open subagents at which coordination reads as conducting a fleet. */
const CONDUCTING_THRESHOLD = 3;
/** Wait kinds that already surface as needs-input waiting, not dormancy. */
const INPUT_WAIT_KINDS = new Set(["permission", "needs_input", "decision", "approval"]);

function ms(ts: string | undefined): number {
  if (!ts) return Number.NaN;
  const parsed = Date.parse(ts);
  return Number.isFinite(parsed) ? parsed : Number.NaN;
}

function iso(msValue: number): string {
  return new Date(msValue).toISOString();
}

/** Shell tools all look diagnostic. A leading verb in a bounded, declared
 * intent can distinguish a comparison, plan or check without reading inputs.
 * A completion may borrow only its own span's intent. */
function intentCue(action: ExpressiveAction): CodecExpression | undefined {
  const intent = action.intent?.trim();
  if (!intent) return undefined;
  if (
    /^(?:compare|weigh|contrast|diff|reconcile|evaluate (?:options|alternatives))\b/i.test(intent)
  )
    return "weighing";
  if (/^(?:plan|outline|(?:draft|revise|update) (?:the |a )?plan)\b/i.test(intent))
    return "planning";
  if (
    /^(?:check|confirm|verify|validate|test|retest|assert|(?:run|rerun) (?:[\w-]+ ){0,5}(?:tests?|checks?|lint|typecheck|suite))\b/i.test(
      intent,
    )
  ) {
    return "verifying";
  }
  if (/^(?:edit|patch|implement|write|refactor|apply (?:the )?(?:patch|fix))\b/i.test(intent)) {
    return "building";
  }
  return undefined;
}

/** A start and its completion count as one read. Stop at an intervening
 * edit, failure or stale observation, even inside the same long turn. */
function researchStreak(actions: readonly ExpressiveAction[], nowMs: number) {
  const streak = new Map<string, ExpressiveAction>();
  for (let i = actions.length - 1; i >= 0 && streak.size < INVESTIGATING_THRESHOLD; i--) {
    const action = actions[i]!;
    if (
      (action.category !== "research" && action.category !== "diagnostic") ||
      nowMs - ms(action.ts) > ACTION_MS ||
      action.outcome === "error"
    ) {
      break;
    }
    const key = action.span_id ?? action.event_id;
    if (!streak.has(key)) streak.set(key, action);
  }
  return [...streak.values()].reverse();
}

export function deriveExpressiveChannels(
  inputs: ExpressiveInputs,
  now: string,
): ExpressiveChannels {
  const nowMs = ms(now);
  const promptTs = ms(inputs.lastTurnStarted?.ts);
  const stopTs = ms(inputs.lastTurnCompleted?.ts);
  const lastActionEvidenceTs = inputs.actions.length
    ? ms(inputs.actions[inputs.actions.length - 1]?.ts)
    : Number.NaN;
  // A turn is open on either signal: a prompt newer than the last stop, or —
  // for adapters that emit no turn.started rows at all (observed on
  // this stream) — action evidence newer than the last stop. Silence after a
  // stop is a closed turn; no signal at all is no turn.
  const promptOpens = Number.isFinite(promptTs) && (!Number.isFinite(stopTs) || promptTs > stopTs);
  const actionOpens =
    Number.isFinite(lastActionEvidenceTs) &&
    (!Number.isFinite(stopTs) || lastActionEvidenceTs > stopTs);
  const canWork =
    inputs.activity === "working" &&
    inputs.presence === "online" &&
    inputs.lifecycleState?.value !== "blocked";
  const inOpenTurn = canWork && (promptOpens || actionOpens);

  // Actions inside the current open turn: after the prompt when we have one,
  // otherwise strictly after the last stop (or everything, absent any stop).
  const turnStartMs = promptOpens
    ? promptTs
    : Number.isFinite(stopTs)
      ? stopTs
      : Number.NEGATIVE_INFINITY;
  const turnActions = inOpenTurn
    ? inputs.actions.filter((a) => {
        const t = ms(a.ts);
        return t <= nowMs && (promptOpens ? t >= turnStartMs : t > turnStartMs);
      })
    : [];
  const last = turnActions.at(-1);
  const lastTs = ms(last?.ts);
  const age = (t: number) => nowMs - t;

  const errors = turnActions.filter(
    (a) => a.failure && Number.isFinite(ms(a.ts)) && age(ms(a.ts)) <= FRICTION_MS,
  );
  const lastError = errors.length ? errors[errors.length - 1] : undefined;
  const lastErrorTs = ms(lastError?.ts);
  const blocker =
    last === lastError &&
    last?.failure?.severity === "blocker" &&
    last.event_id === last.failure.first_event_id
      ? last.failure
      : undefined;

  /* ── attention (short-lived overlays; all non-none values expire) ───── */
  let attention: Presented<CodecAttention>;
  const completionAction =
    last &&
    (last.category === "build" || last.category === "test") &&
    last.outcome === "ok" &&
    Number.isFinite(lastTs) &&
    age(lastTs) <= CELEBRATE_MS
      ? last
      : undefined;

  if (inputs.activity === "needs-input" && inputs.presence === "online") {
    attention = {
      value: "input",
      provenance: "projection",
      confidence: "high",
      observed_at: now,
      expires_at: iso(nowMs + INPUT_ATTENTION_MS),
    };
  } else if (blocker && age(ms(blocker.first_observed_at)) <= ERROR_FLASH_MS) {
    attention = {
      value: "error",
      provenance: "event",
      confidence: "high",
      observed_at: blocker.first_observed_at,
      evidence_event_ids: [blocker.first_event_id],
      expires_at: iso(ms(blocker.first_observed_at) + ERROR_FLASH_MS),
    };
  } else if (completionAction) {
    attention = {
      value: "completion",
      provenance: "event",
      confidence: "high",
      observed_at: completionAction.ts,
      evidence_event_ids: [completionAction.event_id],
      expires_at: iso(ms(completionAction.ts) + CELEBRATE_MS),
    };
  } else if (lastError) {
    // The flash decays into a friction meter, not a permanent alert.
    attention = {
      value: "friction",
      provenance: "event",
      confidence: "medium",
      observed_at: lastError.ts,
      evidence_event_ids: errors.slice(-3).map((e) => e.event_id),
      expires_at: iso(lastErrorTs + FRICTION_MS),
    };
  } else {
    attention = { value: "none", provenance: "projection", confidence: "high", observed_at: now };
  }

  /* ── expression (single value by deterministic precedence) ──────────── */
  const expression = ((): Presented<CodecExpression> => {
    const from = (
      value: CodecExpression,
      provenance: Presented<CodecExpression>["provenance"],
      confidence: Presented<CodecExpression>["confidence"],
      observedAt: string,
      ids?: string[],
    ): Presented<CodecExpression> => ({
      value,
      provenance,
      confidence,
      observed_at: observedAt,
      ...(ids?.length ? { evidence_event_ids: ids } : {}),
    });

    // Once presence ages out, even a previous request for input may be stale.
    const lastObservedMs = ms(inputs.lastObservedAt);
    if (
      inputs.presence === "unknown" ||
      (inputs.presence === "offline" &&
        (!Number.isFinite(lastObservedMs) || age(lastObservedMs) >= DORMANT_MIN_MS))
    ) {
      return from("dormant", "projection", "medium", inputs.lastObservedAt ?? now);
    }
    if (attention.value === "input") return from("waiting", "projection", "high", now);

    const lifecycle = inputs.lifecycleState;
    const lifecycleCue = (
      value: "blocked" | "wrapping-up",
      state: NonNullable<typeof lifecycle>,
    ) =>
      state.event_id
        ? from(value, "event", "high", state.ts, [state.event_id])
        : from(value, "projection", "high", state.ts);

    // blocked: the agent declared its objective cannot proceed. Sticky by
    // design — it clears when lifecycle returns to active, not on a timer.
    if (lifecycle?.value === "blocked") return lifecycleCue("blocked", lifecycle);

    // dormant: an open typed wait (timer, scheduled wake) that is not an
    // input demand and has lasted long enough to read as sleep.
    if (inputs.openWait && !INPUT_WAIT_KINDS.has(inputs.openWait.kind ?? "")) {
      const started = ms(inputs.openWait.ts);
      const wake = ms(inputs.openWait.wake_at);
      if (
        (Number.isFinite(started) && nowMs - started >= DORMANT_MIN_MS) ||
        (Number.isFinite(wake) && wake - nowMs >= DORMANT_MIN_MS)
      ) {
        return from("dormant", "event", "high", inputs.openWait.ts, [inputs.openWait.event_id]);
      }
    }

    // A recent stop wins over the previous turn's edits, successes, and
    // outstanding child count. Only an explicit completion earns a brief bow.
    if (!canWork) {
      if (
        lifecycle?.value === "done" &&
        age(ms(lifecycle.ts)) >= 0 &&
        age(ms(lifecycle.ts)) < WRAPPING_UP_MS
      ) {
        return lifecycleCue("wrapping-up", lifecycle);
      }
      return from("neutral", "projection", "high", now);
    }

    // The alert belongs to the first observation of an explicit obstacle.
    if (attention.value === "error" && lastError) {
      return from("alert", "event", "high", lastError.ts, [lastError.event_id]);
    }

    if (last?.recovered_failure_id && age(lastTs) <= RECOVERING_MS) {
      return from("recovering", "event", "high", last.ts, [
        last.recovered_failure_id,
        last.event_id,
      ]);
    }
    if (last === lastError && lastError && age(lastErrorTs) <= ERROR_FLASH_MS) {
      return from("investigating", "event", "medium", lastError.ts, [lastError.event_id]);
    }

    // Let the next operation or turn replace an image or compaction cue.
    const latestBoundary = Math.max(turnStartMs, last ? lastTs : Number.NEGATIVE_INFINITY);
    const currentCue = (ts: number, window: number) =>
      ts >= latestBoundary && age(ts) >= 0 && age(ts) <= window;

    if (inputs.lastCompaction) {
      const cTs = ms(inputs.lastCompaction.ts);
      const window =
        inputs.lastCompaction.phase === "started" ? COMPACTING_STARTED_MS : COMPACTING_COMPLETED_MS;
      if (currentCue(cTs, window)) {
        return from("compacting", "event", "high", inputs.lastCompaction.ts, [
          inputs.lastCompaction.event_id,
        ]);
      }
    }

    // celebrating: brief flourish on a successful build/test, never proof.
    if (completionAction) {
      return from("celebrating", "event", "low", completionAction.ts, [completionAction.event_id]);
    }

    if (inputs.lastImageObserved && currentCue(ms(inputs.lastImageObserved.ts), OBSERVING_MS)) {
      return from("observing", "event", "high", inputs.lastImageObserved.ts, [
        inputs.lastImageObserved.event_id,
      ]);
    }

    // The parent's current operation is more specific than its child count.
    if (last && last.outcome !== "error" && age(lastTs) <= ACTION_MS) {
      const direct = (value: CodecExpression) =>
        from(value, "event", "high", last.ts, [last.event_id]);
      const tool = last.tool_name?.split("__").at(-1);
      if (tool === "update_plan" || tool === "TodoWrite") return direct("planning");
      if (
        tool &&
        /^(?:view_image|preview_snapshot|preview_screenshot|device_screenshot|html_render)$/.test(
          tool,
        ) &&
        age(lastTs) <= OBSERVING_MS
      ) {
        return direct("observing");
      }
      if (last.category === "test") return direct("verifying");
      if (last.category === "edit" || last.category === "build") return direct("building");
      if (last.category === "coordinate" && age(lastTs) <= COORDINATING_MS) {
        return inputs.openSubagents >= CONDUCTING_THRESHOLD
          ? from("conducting", "projection", "high", now)
          : direct("coordinating");
      }

      if (last.category === "research" || last.category === "diagnostic") {
        const start =
          last.intent || !last.span_id
            ? last
            : turnActions.find((a) => a.span_id === last.span_id && a.intent);
        const cue = start && intentCue(start);
        if (start && cue) return from(cue, "inferred", "low", last.ts, [start.event_id]);

        // A quiet interval after a completed read is distinct from an open
        // search. Even a long investigation gets a pause.
        if (last.outcome === "ok" && age(lastTs) > DELIBERATING_MIN_MS) {
          if (age(lastTs) <= DELIBERATING_MAX_MS) {
            return from("deliberating", "inferred", "low", last.ts, [last.event_id]);
          }
        } else {
          const streak = researchStreak(turnActions, nowMs);
          if (streak.length < INVESTIGATING_THRESHOLD) return direct("curious");
          const evidence = streak.map((action) => action.event_id);
          if (streak.some((action) => action.category === "research")) {
            return from("investigating", "event", "high", last.ts, evidence);
          }
          // A run of generic shell calls alone says little about the work.
          // A pause after several results suggests weighing them. A running
          // command, even a lengthy one, gives no such evidence.
          if (age(lastTs) >= 3_000 && streak.every((action) => action.outcome === "ok")) {
            return from("weighing", "inferred", "low", last.ts, evidence);
          }
          return from("focused", "projection", "medium", last.ts, evidence);
        }
      }
    }

    if (inputs.openSubagents >= CONDUCTING_THRESHOLD) {
      return from("conducting", "projection", "high", now);
    }
    if (inputs.openSubagents > 0) return from("coordinating", "projection", "high", now);

    // strained: the context gauge is in its low band while work continues.
    if (inputs.contextBand === "low" && inOpenTurn) {
      return from("strained", "projection", "medium", now);
    }

    if (inOpenTurn) {
      return from("focused", "projection", "high", inputs.lastTurnStarted?.ts ?? now);
    }

    return from("neutral", "projection", "high", now);
  })();

  /* ── focus bubble (event-backed only in this phase) ─────────────────── */
  let focusBubble: ExpressiveChannels["focus_bubble"];
  if (inOpenTurn) {
    const withIntent = [...turnActions].reverse().find((a) => a.intent);
    const intentTs = ms(withIntent?.ts);
    if (withIntent?.intent && Number.isFinite(intentTs) && age(intentTs) <= BUBBLE_MS) {
      const summaryWords = withIntent.intent.trim().split(/\s+/).slice(0, 4);
      while (
        summaryWords.length > 1 &&
        /^(?:a|an|and|at|but|by|for|from|in|nor|of|on|or|so|the|to|with)$/i.test(
          summaryWords.at(-1)!.replace(/[,;:]$/, ""),
        )
      ) {
        summaryWords.pop();
      }
      const text = summaryWords.join(" ").replace(/[,;:]$/, "");
      if (text) {
        focusBubble = {
          value: {
            // This is a focus summary, not a transcript excerpt. Keep it short
            // enough to wrap cleanly, and do not append an ellipsis that makes
            // the capsule look like broken overflow. The complete declared
            // task remains visible in the card header.
            text,
            basis: "event-backed",
            ...(withIntent.live_overlay ? { live_overlay: true } : {}),
          },
          provenance: "event",
          confidence: "high",
          observed_at: withIntent.ts,
          evidence_event_ids: [withIntent.event_id],
          expires_at: iso(intentTs + BUBBLE_MS),
        };
      }
    }
  }

  return { expression, attention, ...(focusBubble ? { focus_bubble: focusBubble } : {}) };
}
