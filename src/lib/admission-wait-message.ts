/**
 * What a waiting job tells the person or agent that started it: who it waits
 * for, by name, and that it will start without help. One message per change.
 *
 * Toolkit tier: this module must not import src/core (layering check).
 */

import type { AdmissionEntry, AdmissionWaitInfo, HoldState } from "./admission.ts";
import { formatJobAge } from "./durable-job.ts";

const SHOWN = 3;
/** A new message must outlast this, so the moment between two holders prints nothing. */
const STEADY_MS = 1_500;

function clock(iso: string, zone: string): string {
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return "an unknown time";
  return new Intl.DateTimeFormat("en-US", {
    timeZone: zone,
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
  }).format(at);
}

function who(entry: AdmissionEntry, zone: string): string {
  const name = entry.agent ? `agent-${entry.agent}` : `pid ${entry.pid}`;
  const since = entry.acquired_at
    ? `started ${clock(entry.acquired_at, zone)}`
    : `queued ${clock(entry.created_at, zone)}`;
  return `${name} (${entry.label || "no label"}, ${since})`;
}

function list(parts: string[]): string {
  const shown = parts.slice(0, SHOWN);
  const rest = parts.length - shown.length;
  if (rest > 0) return `${shown.join(", ")} and ${rest} more`;
  return shown.length > 1
    ? `${shown.slice(0, -1).join(", ")} and ${shown.at(-1)}`
    : (shown[0] ?? "");
}

function load(hold: HoldState): string {
  return hold.reason === "cpu"
    ? `each processor has ${hold.value.toFixed(1)} tasks to run (limit ${hold.limit})`
    : `memory pressure is ${hold.value.toFixed(0)} (limit ${hold.limit})`;
}

export function describeWait(resource: string, info: AdmissionWaitInfo, zone: string): string {
  if (info.hold) {
    return (
      `Next in line for a ${resource} slot, but ${load(info.hold)}. ` +
      `Starts automatically when that eases, or within ${formatJobAge(info.hold.remainingMs)}.`
    );
  }
  const holders = info.holders.map((entry) => who(entry, zone));
  const ahead = info.ahead.map((entry) => who(entry, zone));
  // With nobody holding a slot, the job in front is the one being waited for.
  const behind = holders.length > 0 ? holders : ahead;
  const also =
    holders.length > 0 && ahead.length > 0 ? `, with ${ahead.length} more queued ahead` : "";
  return `Waiting for a ${resource} slot behind ${list(behind) || "another job"}${also}. Starts automatically.`;
}

export function describeHoldLimit(hold: HoldState): string {
  return `Starting after the longest allowed wait, although ${load(hold)}.`;
}

/**
 * Passes on a wait message the first time and again only when what it waits
 * for has changed. The changing load figure alone is not a change.
 */
export class WaitAnnouncer {
  private shown: string | undefined;
  private candidate: { key: string; since: number } | undefined;

  constructor(
    private readonly resource: string,
    private readonly zone: string,
    private readonly say: (message: string) => void,
    private readonly now: () => number = () => performance.now(),
  ) {}

  update(info: AdmissionWaitInfo): void {
    const message = describeWait(this.resource, info, this.zone);
    const key = info.hold ? `hold:${info.hold.reason}` : message;
    if (key === this.shown) {
      this.candidate = undefined;
      return;
    }
    const now = this.now();
    if (this.shown !== undefined) {
      if (this.candidate?.key !== key) {
        this.candidate = { key, since: now };
        return;
      }
      if (now - this.candidate.since < STEADY_MS) return;
    }
    this.shown = key;
    this.candidate = undefined;
    this.say(message);
  }
}
