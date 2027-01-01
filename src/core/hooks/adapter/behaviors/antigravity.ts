import type { AdapterBehavior } from "./types.ts";

/**
 * Google Antigravity: command hooks fire from `.agents/hooks.json` under the
 * `harnery` named bucket. `PreInvocation` runs before every model call (gated
 * to turn starts in `hooks/cli.ts`), `PostToolUse` reports failures via its
 * `error` field, and `Stop` runs ADR 0266 self-healing and enforces hard stops
 * through Antigravity's native `{ decision: "continue", reason }` channel
 * (with `continuationActive` guarding against continuation loops).
 */
export const antigravityBehavior: AdapterBehavior = {
  id: "antigravity",
  sessionStartPlatformLabel: "Antigravity",
  soundEffects: true,
  journalMaintenance: true,
  sessionTelemetrySync: true,
  promptPresenceDetection: true,
  promptContextNudges: {
    taskNudge: false,
    hostPromptReminder: true,
    statusFooterNudge: false,
    turnRitualNudge: "antigravity",
  },
  hookProducerId: "prd_agent-hook",
  completedResponseEvent: undefined,
  sessionIdentityOnStartOnly: false,
  nativeTurnIdOptional: true,
  tracksExecutionMode: false,
  shellOperationDedup: false,
  promptMayPrecedeSessionStart: false,
  promptContinuesOpenTurn: false,
  midFlightOnboarding: true,
  onboardingHonorsArchive: false,
  turnIdOnPromptOnly: false,
  turnRecovery: true,
  postCompactBriefing: false,
  nativeTelemetryOnly: false,
  runtimeContextTranscriptOptional: false,
  runtimeContextRetry: false,
  effortAttestation: "payload",
  transcriptTuningRefresh: false,
  modelProvider: "antigravity",
  runtimeContextAvailable: () => true,
  bridgeFor: () => undefined,
};
