import { canInferLiveWork } from "./activity";
import type { CodecPanelScene, CodecSemanticChannel } from "./contracts";

export type {
  CodecSemanticChannel,
  CodecSemanticExpressionCue,
  CodecSemanticPhase,
  CodecSemanticPresented,
  CodecSemanticReaderOutcome,
  CodecSemanticState,
  CodecSemanticTag,
} from "./contracts";

export function codecSemantic(panel: CodecPanelScene): CodecSemanticChannel | undefined {
  return panel.semantic;
}

export function imaginedMonologue(panel: CodecPanelScene): string | undefined {
  if (panel.broadcastAside && canInferLiveWork(panel)) return panel.broadcastAside;
  const { semantic } = panel;
  if (!semantic?.monologue || !canInferLiveWork(panel)) return undefined;
  if (
    (semantic.state === "current" && semantic.reader_outcome === "accepted") ||
    (semantic.state === "deferred" && semantic.reader_outcome === "deferred")
  )
    return semantic.monologue.value.trim() || undefined;
  return undefined;
}

export function setCodecSemantic(panel: CodecPanelScene, semantic: CodecSemanticChannel): void {
  panel.semantic = semantic;
}

export function stripCodecSemantic(panel: CodecPanelScene): CodecPanelScene {
  const { semantic: _semantic, ...withoutSemantic } = panel;
  return withoutSemantic;
}
