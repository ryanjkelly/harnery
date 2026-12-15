import type { CodecEffectCue } from "./contracts";

export interface CodecEffectBudgetOptions {
  maxConcurrent: number | (() => number);
  seenLimit?: number;
}

/** Bounds visual work independently from the event rate. Scene state still
 * updates when an effect is deduplicated or dropped by the visual budget. */
export class CodecEffectBudget {
  readonly #active = new Map<string, CodecEffectCue>();
  readonly #seen = new Map<string, true>();
  readonly #maxConcurrent: number | (() => number);
  readonly #seenLimit: number;

  constructor(options: CodecEffectBudgetOptions) {
    this.#maxConcurrent = options.maxConcurrent;
    this.#seenLimit = Math.max(this.#concurrentLimit(), options.seenLimit ?? 500);
  }

  start(cue: CodecEffectCue, onReplace?: (id: string) => void): boolean {
    if (this.#seen.has(cue.id)) return false;
    this.#remember(cue.id);
    // Reserve both endpoints. Otherwise a reply could overwrite a sender
    // label while the original recipient still showed the previous message.
    const endpoints = new Set([cue.targetInstanceId]);
    if (cue.sourceInstanceId) endpoints.add(cue.sourceInstanceId);
    const active = [...this.#active.values()];
    const conflicts = active.filter(
      (other) =>
        endpoints.has(other.targetInstanceId) ||
        (other.sourceInstanceId && endpoints.has(other.sourceInstanceId)),
    );
    if (conflicts.some((other) => other.priority >= cue.priority)) return false;

    const limit = this.#concurrentLimit();
    if (active.length - conflicts.length >= limit) return false;
    for (const other of conflicts) {
      this.finish(other.id);
      onReplace?.(other.id);
    }
    this.#active.set(cue.id, cue);
    return true;
  }

  finish(id: string): void {
    this.#active.delete(id);
  }

  get activeCount(): number {
    return this.#active.size;
  }

  #concurrentLimit(): number {
    const value =
      typeof this.#maxConcurrent === "function" ? this.#maxConcurrent() : this.#maxConcurrent;
    return Number.isFinite(value) ? Math.max(1, Math.floor(value)) : 1;
  }

  #remember(id: string): void {
    this.#seen.set(id, true);
    while (this.#seen.size > this.#seenLimit) {
      const oldest = this.#seen.keys().next().value;
      if (typeof oldest !== "string") break;
      this.#seen.delete(oldest);
    }
  }
}
