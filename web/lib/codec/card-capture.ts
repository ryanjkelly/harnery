import type { CodecScene } from "./contracts";

export interface CodecCardCapture {
  captured_at: string;
  scene_generated_at: string;
  cards: Array<{
    instance_id: string;
    display_name: string;
    machine?: string;
    task: string | null;
    presence: string;
    activity: string;
    lifecycle: string;
    ledger_state: string | null;
    updated_at: string;
  }>;
}

/** Capture exactly the data currently driving each rendered card. */
export function captureCodecCards(scene: CodecScene, capturedAt: string): CodecCardCapture {
  return {
    captured_at: capturedAt,
    scene_generated_at: scene.generated_at,
    cards: scene.panels.map((panel) => ({
      instance_id: panel.instance_id,
      display_name: panel.identity.display_name,
      ...(panel.machine ? { machine: panel.machine } : {}),
      task: panel.identity.task?.value ?? null,
      presence: panel.presence.value,
      activity: panel.activity.value,
      lifecycle: panel.lifecycle.value,
      ledger_state: panel.ledger_state?.value ?? null,
      updated_at: panel.updated_at,
    })),
  };
}

export function validAuditTime(value: unknown): value is string {
  return typeof value === "string" && Number.isFinite(Date.parse(value));
}

/** Network input and saved reports share this contract. Preserve duplicates as evidence. */
export function validCapture(value: unknown): value is CodecCardCapture {
  if (!value || typeof value !== "object") return false;
  const capture = value as Partial<CodecCardCapture>;
  return (
    validAuditTime(capture.captured_at) &&
    validAuditTime(capture.scene_generated_at) &&
    Array.isArray(capture.cards) &&
    capture.cards.length <= 200 &&
    capture.cards.every(
      (card) =>
        card &&
        typeof card.instance_id === "string" &&
        card.instance_id.trim().length > 0 &&
        card.instance_id.length <= 160 &&
        typeof card.display_name === "string" &&
        card.display_name.length <= 160 &&
        (card.machine === undefined ||
          (typeof card.machine === "string" && card.machine.trim().length > 0)) &&
        (card.task === null || (typeof card.task === "string" && card.task.length <= 512)) &&
        typeof card.presence === "string" &&
        typeof card.activity === "string" &&
        typeof card.lifecycle === "string" &&
        (card.ledger_state === null || typeof card.ledger_state === "string") &&
        validAuditTime(card.updated_at),
    )
  );
}
