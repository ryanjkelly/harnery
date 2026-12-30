import type { AdapterBehavior } from "./types.ts";

/** Claude Code: the reference adapter; host-default labels, full effect set. */
export const claudeCodeBehavior: AdapterBehavior = {
  id: "claude-code",
  sessionStartPlatformLabel: undefined,
  soundEffects: true,
  journalMaintenance: true,
  sessionTelemetrySync: true,
  promptPresenceDetection: true,
  promptContextNudges: {
    taskNudge: false,
    hostPromptReminder: false,
    statusFooterNudge: false,
    turnRitualNudge: "claude-code",
  },
  hookProducerId: "prd_agent-hook",
  completedResponseEvent: undefined,
  sessionIdentityOnStartOnly: false,
  nativeTurnIdOptional: false,
  tracksExecutionMode: false,
  shellOperationDedup: false,
  promptMayPrecedeSessionStart: false,
  promptContinuesOpenTurn: false,
  turnRecovery: true,
  nativeTelemetryOnly: false,
  runtimeContextTranscriptOptional: false,
  runtimeContextRetry: false,
  effortAttestation: "payload",
  transcriptTuningRefresh: true,
  modelProvider: "anthropic",
  runtimeContextAvailable: () => true,
  bridgeFor: () => undefined,
};
