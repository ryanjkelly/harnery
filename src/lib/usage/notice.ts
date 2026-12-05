/**
 * Usage-limit notices in agent CLI replies. ADR 0284.
 *
 * Claude Code, Codex, Cursor Agent and Antigravity each word a subscription
 * limit differently, and Claude Code's JSON envelope can report one only as an
 * API 429. This module recognises those replies and reads the reset time when
 * the notice states one ("resets 11:10am (America/Chicago)", "resets Oct 28,
 * 9am (America/Chicago)", "try again in 2 hours 13 minutes").
 *
 * Toolkit tier: no I/O, no `src/core/` imports.
 */
import type { LimitNotice } from "./types.ts";

/** Subscription usage-limit wording from claude, codex, cursor-agent and agy. */
export const USAGE_LIMIT_PATTERN =
  /(?:hit|reached|exceeded) your (?:[\w-]+ )?(?:usage |session |rate )?limit|usage limit (?:reached|exceeded)|out of (?:credits|usage)|quota (?:exceeded|exhausted)|resource[_ ]exhausted/i;

/** Longest summary kept, so one record line stays well under an atomic append. */
const SUMMARY_MAX = 300;

/**
 * The JSON result envelope, or the last JSON line of a JSONL stream, that
 * reports an API 429. Claude Code's `-p --output-format json` envelope sets
 * `is_error` and `api_error_status` when the reply is a limit notice.
 */
function rateLimitEnvelope(text: string): Record<string, unknown> | null {
  const candidates = [text, ...text.slice(-65536).split("\n").slice(-16).reverse()];
  for (const candidate of candidates) {
    const trimmed = candidate.trim();
    if (!trimmed.startsWith("{") || trimmed.length > 1024 * 1024) continue;
    try {
      const row = JSON.parse(trimmed) as Record<string, unknown>;
      if (row.is_error === true && (row.api_error_status === 429 || row.error === "rate_limit"))
        return row;
    } catch {
      // Not JSON; keep looking.
    }
  }
  return null;
}

/** True when any of `texts` is a subscription usage-limit reply. */
export function isUsageLimitText(...texts: string[]): boolean {
  return texts.some((text) => USAGE_LIMIT_PATTERN.test(text) || rateLimitEnvelope(text) != null);
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

/** Offset of `timeZone` from UTC at `epoch`, in ms. */
function zoneOffsetMs(epoch: number, timeZone: string): number {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
      second: "numeric",
    })
      .formatToParts(new Date(epoch))
      .map((p) => [p.type, p.value]),
  );
  const asUtc = Date.UTC(
    +parts.year,
    +parts.month - 1,
    +parts.day,
    +parts.hour,
    +parts.minute,
    +parts.second,
  );
  return asUtc - Math.floor(epoch / 1000) * 1000;
}

/** Wall-clock time in `timeZone` to epoch ms (two passes settle DST edges). */
function zonedEpoch(
  y: number,
  mo: number,
  d: number,
  h: number,
  mi: number,
  timeZone: string,
): number {
  const naive = Date.UTC(y, mo, d, h, mi);
  let epoch = naive - zoneOffsetMs(naive, timeZone);
  epoch = naive - zoneOffsetMs(epoch, timeZone);
  return epoch;
}

/**
 * The reset instant a limit notice names, in epoch ms. Undefined when the
 * text names none, the zone is unknown, or the result is not within the next
 * eight days.
 */
export function parseLimitResetAt(text: string, now = Date.now()): number | undefined {
  const inRange = (t: number) => (t > now && t <= now + 8 * 86_400_000 ? t : undefined);
  const rel =
    /try again in\s+(?:(\d+)\s*h(?:ours?|rs?)?)?[\s,]*(?:(\d+)\s*m(?:in(?:ute)?s?)?)?/i.exec(text);
  if (rel && (rel[1] || rel[2])) {
    return inRange(now + (Number(rel[1] ?? 0) * 60 + Number(rel[2] ?? 0)) * 60_000);
  }
  const m =
    /resets\s+(?:([a-z]{3})[a-z]*\.?\s+(\d{1,2}),?\s+(?:at\s+)?)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)\s*\(([A-Za-z_]+(?:\/[A-Za-z_+-]+)*)\)/i.exec(
      text,
    );
  if (!m) return undefined;
  let hour = Number(m[3]) % 12;
  if (m[5]?.toLowerCase() === "pm") hour += 12;
  const minute = Number(m[4] ?? 0);
  const zone = m[6] ?? "";
  try {
    const today = Object.fromEntries(
      new Intl.DateTimeFormat("en-US", {
        timeZone: zone,
        year: "numeric",
        month: "numeric",
        day: "numeric",
      })
        .formatToParts(new Date(now))
        .map((p) => [p.type, p.value]),
    );
    if (m[1]) {
      const month = MONTHS.indexOf(m[1].toLowerCase());
      if (month < 0) return undefined;
      let year = +today.year;
      let at = zonedEpoch(year, month, Number(m[2]), hour, minute, zone);
      if (at <= now) at = zonedEpoch(++year, month, Number(m[2]), hour, minute, zone);
      return inRange(at);
    }
    let at = zonedEpoch(+today.year, +today.month - 1, +today.day, hour, minute, zone);
    if (at <= now)
      at = zonedEpoch(+today.year, +today.month - 1, +today.day + 1, hour, minute, zone);
    return inRange(at);
  } catch {
    return undefined; // Unknown time zone name.
  }
}

function oneLine(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > SUMMARY_MAX ? `${flat.slice(0, SUMMARY_MAX - 1)}…` : flat;
}

function noticeLine(text: string): string {
  const lines = text.split("\n").map((l) => l.trim());
  const hit = lines.find((l) => USAGE_LIMIT_PATTERN.test(l));
  if (hit) return hit;
  return lines.find((l) => l) ?? "";
}

/**
 * Read a usage-limit notice from an agent CLI reply (stdout, stderr or both).
 * Null when the text is not a usage-limit reply. A stated reset becomes
 * `resetsAt` with `resetEstimated: false`; otherwise `resetsAt` is null and
 * `resetEstimated` is true, and readers assume a short default.
 */
export function parseLimitNotice(text: string, now = Date.now()): LimitNotice | null {
  const envelope = rateLimitEnvelope(text);
  if (!envelope && !USAGE_LIMIT_PATTERN.test(text)) return null;
  const resetMs = parseLimitResetAt(text, now);
  const result = typeof envelope?.result === "string" ? envelope.result : "";
  const summary = oneLine(result.trim() ? result : noticeLine(text)) || "usage limit reached";
  return resetMs === undefined
    ? { resetsAt: null, resetEstimated: true, summary }
    : { resetsAt: new Date(resetMs).toISOString(), resetEstimated: false, summary };
}
