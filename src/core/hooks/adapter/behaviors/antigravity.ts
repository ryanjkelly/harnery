import type { AdapterBehavior } from "./types.ts";

/**
 * Google Antigravity: command hooks fire from `.agents/hooks.json` under the
 * `harnery` named bucket. `PreInvocation` runs before every model call (gated
 * to turn starts in `hooks/cli.ts`), `PostToolUse` reports failures via its
 * `error` field, and `Stop` stays observe-only until continuation semantics
 * are proven safe across Antigravity surfaces.
 */
export const antigravityBehavior: AdapterBehavior = {
  id: "antigravity",
  sessionStartPlatformLabel: "Antigravity",
  soundEffects: false,
  journalMaintenance: false,
  sessionTelemetrySync: false,
  promptPresenceDetection: false,
  promptContextNudges: {
    taskNudge: false,
    hostPromptReminder: false,
    statusFooterNudge: false,
    turnRitualNudge: undefined,
  },
  completedResponseEvent: undefined,
  sessionIdentityOnStartOnly: false,
  nativeTurnIdOptional: true,
  tracksExecutionMode: false,
  shellOperationDedup: false,
  promptMayPrecedeSessionStart: false,
  promptContinuesOpenTurn: false,
  turnRecovery: false,
  nativeTelemetryOnly: false,
  runtimeContextTranscriptOptional: false,
  runtimeContextRetry: false,
  effortAttestation: "none",
  transcriptTuningRefresh: false,
  modelProvider: "antigravity",
  runtimeContextAvailable: () => false,
  bridgeFor: () => undefined,
};
