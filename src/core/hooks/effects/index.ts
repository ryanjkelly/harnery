/**
 * Non-coordination side effects fired from the normalized `agent-hook` handlers.
 *
 * These are DELIBERATELY outside the agent-coord path: sounds, journal
 * lifecycle, session telemetry, presence detection. They used to live in
 * per-adapter bash adapters. Per the directive ("use the normalized hooks; if
 * they aren't coordination, implement them outside of coordination") they move
 * here so the adapter configs reference only `agent-hook`, while staying a
 * distinct concern from the coordination logic in cli.ts / agent-coord.
 *
 * Everything here is best-effort: it never throws and never blocks the hook on a
 * slow dependency (telemetry runs detached).
 */

import { spawn, spawnSync } from "node:child_process";
import { existsSync, readdirSync, rmSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { applyDetectedState, applyDetection } from "../../../lib/presence.ts";
import { resolveBash } from "../../../lib/tools/bash.ts";
import { coordBinPath, spawnCoordBinSync } from "../../agents/coord-bin.ts";
import { detectT3Presence, type T3PresenceOptions } from "./t3-presence.ts";

export { captureImages, imageJanitor, recordImageArtifactsV3 } from "./image-capture.ts";

/**
 * Play a notification sound via the host's `scripts/hooks/play-sound.sh`
 * utility, which picks the platform's player. The utility backgrounds the
 * actual player, so this returns fast. Rate-limiting lives in the utility,
 * keyed on CLAUDE_SOUND_SESSION_ID + the per-event count. The script runs under
 * `resolveBash()` (Git for Windows' bash on Windows, never the WSL launcher);
 * with no usable bash this is a silent no-op.
 * Claude-Code-only today (Cursor has no sounds; Codex's never worked).
 */
export function playSound(
  repoRoot: string,
  soundEvent: string,
  sessionId: string,
  maxPlays = 0,
): void {
  try {
    const player = join(repoRoot, "scripts", "hooks", "play-sound.sh");
    if (!existsSync(player)) return;
    const bash = resolveBash();
    if (!bash) return;
    spawnSync(bash, [player, soundEvent, String(maxPlays)], {
      windowsHide: true,
      env: { ...process.env, CLAUDE_SOUND_SESSION_ID: sessionId },
      timeout: 4000,
      stdio: "ignore",
    });
  } catch {
    // best-effort
  }
}

/** Map an agent-hook CLI event name → sound, or null if the event has no sound. */
export function soundForEvent(eventName: string): { sound: string; maxPlays: number } | null {
  switch (eventName) {
    case "stop":
      return { sound: "stop", maxPlays: 0 };
    case "stop-failure":
      return { sound: "error", maxPlays: 0 };
    case "sub-agent-start":
      return { sound: "subagent-start", maxPlays: 3 };
    default:
      return null;
  }
}

function harnBin(repoRoot: string): string | null {
  return coordBinPath("harn", repoRoot);
}

/** Prune stale journal archives + sweep orphans (global, fast). Fire-and-forget. */
export function journalJanitor(repoRoot: string): void {
  try {
    const bin = harnBin(repoRoot);
    if (!bin) return;
    spawnCoordBinSync(bin, ["journal", "janitor", "--quiet"], {
      env: { ...process.env, HARNERY_OUTPUT_SESSION_TEE: "0" },
      timeout: 5000,
      stdio: "ignore",
    });
  } catch {
    // best-effort
  }
}

/**
 * Return the one-line journal recovery cue for SessionStart, or "" if none.
 * The caller merges it into the session-start additionalContext (it used to be
 * a standalone additionalContext emission from the previous journal-on-start adapter).
 */
export function journalRecoveryCue(repoRoot: string): string {
  try {
    const bin = harnBin(repoRoot);
    if (!bin) return "";
    const r = spawnCoordBinSync(bin, ["journal", "recovery-cue"], {
      env: { ...process.env, HARNERY_OUTPUT_SESSION_TEE: "0" },
      timeout: 5000,
      encoding: "utf8",
    });
    return (r.stdout ?? "").trim();
  } catch {
    return "";
  }
}

/** Archive the ending agent's journal. Fire-and-forget. */
export function journalArchive(repoRoot: string, owner: string): void {
  try {
    const bin = harnBin(repoRoot);
    if (!bin || !owner) return;
    spawnCoordBinSync(bin, ["journal", "archive", "--owner", owner], {
      env: { ...process.env, HARNERY_OUTPUT_SESSION_TEE: "0" },
      timeout: 5000,
      stdio: "ignore",
    });
  } catch {
    // best-effort
  }
}

/**
 * Fire the optional host session-sync extension on turn stop / session end.
 * harnery core has no session-telemetry sink of its own; a host that wants one
 * drops an executable at
 * `scripts/hooks/harness/claude-code/extensions/session-sync.sh` under the coord
 * root, and core runs it detached + unref'd so a slow sink never blocks the
 * hook. `force` arrives as argv $1 ("1" on session end, "0" on turn stop) so the
 * host can rate-limit the stop path and force-flush on end. No-op when the
 * script is absent or no usable bash exists (see `resolveBash()`), so a plain
 * public install spawns nothing. Mirrors
 * `runTurnSummary`'s extension-script pattern. Caller gates to the claude-code
 * adapter.
 */
export function runSessionSyncExtension(repoRoot: string, force: boolean): void {
  try {
    const script = join(
      repoRoot,
      "scripts",
      "hooks",
      "harness",
      "claude-code",
      "extensions",
      "session-sync.sh",
    );
    if (!existsSync(script)) return;
    const bash = resolveBash();
    if (!bash) return;
    const child = spawn(bash, [script, force ? "1" : "0"], {
      env: { ...process.env, HARNERY_OUTPUT_SESSION_TEE: "0" },
      detached: true,
      windowsHide: true,
      stdio: "ignore",
    });
    // A spawn failure arrives as an async "error" event; unhandled, it would
    // throw out of the hook process.
    child.on("error", () => {});
    child.unref();
  } catch {
    // best-effort
  }
}

/** Reset per-turn sound rate-limit counters at the start of a new turn. */
export function resetSoundCounters(sessionId: string): void {
  try {
    if (!sessionId) return;
    const dir = os.tmpdir();
    const prefix = `claude-sounds-${sessionId}-`;
    for (const f of readdirSync(dir)) {
      if (f.startsWith(prefix) && f.endsWith(".count")) {
        rmSync(join(dir, f), { force: true });
      }
    }
  } catch {
    // best-effort
  }
}

export interface TurnPresenceOptions extends T3PresenceOptions {
  prompt?: string;
  allowPromptFallback: boolean;
}

/**
 * Update the mobile-vs-office presence file on turn start.
 *
 * When hosted in T3 Code (`T3CODE_THREAD_ID`), reads the latest user message's
 * `creationSource` from T3's local SQLite store so presence works on turn one
 * and across every adapter (Claude Code, Codex, Antigravity). Automated and
 * delegated T3 turns are ignored without falling back to prompt heuristics.
 * Outside T3 (or when T3's store is unavailable), falls back to the prompt-text
 * quote heuristic when `allowPromptFallback` is enabled. Fire-and-forget.
 */
export function detectTurnPresence(options: TurnPresenceOptions): void {
  try {
    const probe = detectT3Presence(options);
    if (probe.kind === "detected") {
      applyDetectedState(probe.state);
      return;
    }
    if (probe.kind === "ignore") return;
    if (options.allowPromptFallback && options.prompt) {
      applyDetection(options.prompt);
    }
  } catch {
    // best-effort
  }
}
