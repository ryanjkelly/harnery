/** What a card on the published wall says an agent is doing. */
export interface WallCaption {
  text: string;
  /** "earlier": written for a task the agent has since replaced. */
  source: "own" | "earlier" | "lead" | "missing";
}

export const NO_WALL_CAPTION = "No task description";

interface Member {
  name: string;
  title?: string;
  parent?: string;
}

/** Nobody asks a helper for a caption. Use the nearest lead's and name it. */
export function leadCaption(
  id: string,
  member: (id: string) => Member | undefined,
): string | undefined {
  const seen = new Set([id]);
  let next = member(id)?.parent;
  while (next && !seen.has(next)) {
    seen.add(next);
    const lead = member(next);
    if (lead?.title) return `Helping ${lead.name}: ${lead.title}`;
    next = lead?.parent;
  }
}
