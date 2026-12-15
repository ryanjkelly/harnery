import type { CodecPanelScene, CodecScene } from "./contracts";
import type { CodecEffectCue } from "./effects/contracts";
import { portraitSource } from "./portrait";

// Allow a complete read of the cutaway, then leave the wall alone for at
// least twice that long. A busy fleet should still spend most of its time
// on the grid. There is no backlog to play after a busy stretch.
export const DIRECTOR_DURATION_MS = 3_800;
export const DIRECTOR_INTERVAL_MS = 3 * DIRECTOR_DURATION_MS;

const titles = {
  input: "Needs input",
  blocked: "Task blocked",
  error: "Recent error",
  "dependency-completed": "Delegated task done",
  completed: "Task complete",
  delegated: "Task assigned",
  ping: "Message sent",
} as const;
type DirectorKind = keyof typeof titles;

function subject(panel: CodecPanelScene) {
  return {
    id: panel.instance_id,
    name: panel.identity.display_name,
    src: portraitSource(panel),
    ...(panel.identity.task && { task: panel.identity.task.value }),
  };
}

export interface DirectorShot {
  id: string;
  kind: DirectorKind;
  title: string;
  source?: ReturnType<typeof subject>;
  target: ReturnType<typeof subject>;
  reason?: string;
}

type Accepts = (panel: CodecPanelScene) => boolean;

function composeShot(
  cue: CodecEffectCue,
  kind: DirectorKind,
  scene: CodecScene,
  accepts: Accepts,
): DirectorShot | undefined {
  const find = (id?: string) =>
    scene.panels.find((p) => p.instance_id === id && p.presence.value === "online" && accepts(p));
  const target = find(cue.targetInstanceId);
  if (!target) return;
  const pair = kind === "ping" || kind === "delegated" || kind === "dependency-completed";
  const source = pair ? find(cue.sourceInstanceId) : undefined;
  if (pair && (!source || source === target)) return;
  // Synthetic previews demonstrate the animation without editing the scene.
  // Live completion always belongs to the agent who finished the assignment.
  if (!cue.id.startsWith("preview:")) {
    if (kind === "completed" && target.lifecycle.value !== "done") return;
    if (kind === "dependency-completed" && source?.lifecycle.value !== "done") return;
  }
  return {
    id: cue.id,
    kind,
    title: titles[kind],
    target: subject(target),
    ...(source && { source: subject(source) }),
    ...(kind === "error" && { reason: target.last_failure?.value.reason }),
  };
}

/** Called only for transition effects, never for the current state alone.
 * Prioritize interventions, then paired returns over the child's own trophy.
 * Consider a whole batch spent, including the cues that lost the cut. */
export class Director {
  readonly #seen = new Set<string>();
  #nextAt = 0;

  select(cues: readonly CodecEffectCue[], scene: CodecScene, accepts: Accepts, now: number) {
    if (scene.freshness.value !== "live" || !cues.length) return;
    const fresh: CodecEffectCue[] = [];
    for (const cue of cues) {
      if (!Object.hasOwn(titles, cue.kind) || this.#seen.has(cue.id)) continue;
      this.#seen.add(cue.id);
      if (this.#seen.size > 256) this.#seen.delete(this.#seen.values().next().value!);
      if (now >= this.#nextAt || cue.id.startsWith("preview:")) fresh.push(cue);
    }
    for (const kind of Object.keys(titles) as DirectorKind[]) {
      for (const cue of fresh) {
        if (cue.kind !== kind) continue;
        const shot = composeShot(cue, kind, scene, accepts);
        if (!shot) continue;
        this.#nextAt = now + DIRECTOR_INTERVAL_MS;
        return shot;
      }
    }
  }
}
