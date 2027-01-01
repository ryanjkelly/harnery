import type { AdapterBehavior } from "./types.ts";

/**
 * OpenCode: events arrive through the Harnery plugin bridging to agent-hook.
 * No host-side effects, no exit-code enforcement, no effort dial. A turn end
 * cannot be refused, so the prompt-time ritual reminder is the only request
 * for the closing status box.
 *
 * A prompt can join the running turn or wait behind it, and the prompt hook
 * does not say which. A prompt inside an open turn therefore never opens or
 * closes one; `prompt-delivered` opens a waiting prompt's turn when OpenCode
 * hands it to the model. Full turn recovery stays off: a delayed stop or a
 * background script could close or reopen the wrong turn.
 */
export const opencodeBehavior: AdapterBehavior = {
  id: "opencode",
  sessionStartPlatformLabel: "OpenCode",
  soundEffects: false,
  journalMaintenance: false,
  sessionTelemetrySync: false,
  promptPresenceDetection: false,
  promptContextNudges: {
    taskNudge: false,
    hostPromptReminder: false,
    statusFooterNudge: false,
    turnRitualNudge: "opencode",
  },
  hookProducerId: "prd_agent-hook",
  completedResponseEvent: undefined,
  sessionIdentityOnStartOnly: false,
  nativeTurnIdOptional: false,
  tracksExecutionMode: false,
  shellOperationDedup: false,
  promptMayPrecedeSessionStart: false,
  promptContinuesOpenTurn: true,
  midFlightOnboarding: true,
  onboardingHonorsArchive: true,
  turnIdOnPromptOnly: true,
  turnRecovery: false,
  postCompactBriefing: true,
  nativeTelemetryOnly: false,
  runtimeContextTranscriptOptional: false,
  runtimeContextRetry: false,
  effortAttestation: "none",
  transcriptTuningRefresh: false,
  modelProvider: "opencode",
  runtimeContextAvailable: () => true,
  bridgeFor: () => undefined,
};
