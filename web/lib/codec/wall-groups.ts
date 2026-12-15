import type { CodecPanelScene, CodecRelationship } from "./contracts";

type Member = Pick<CodecPanelScene, "instance_id" | "presence">;

/** Keep each visible delegation together, without allowing a hidden or stale
 * parent to pull a child into another section of the wall. */
export function wallGroups<T extends Member>(
  panels: readonly T[],
  links: readonly CodecRelationship[],
) {
  const byId = new Map(panels.map((p) => [p.instance_id, p]));
  const parents = new Map<string, string>();
  const children = new Map<string, T[]>();
  for (const { from_instance_id: parent, to_instance_id: child, kind } of links) {
    if (kind !== "shared-coordination" || parent === child || parents.has(child)) continue;
    if (
      byId.get(parent)?.presence.value !== "online" ||
      byId.get(child)?.presence.value !== "online"
    )
      continue;
    let ancestor = parents.get(parent);
    while (ancestor && ancestor !== child) ancestor = parents.get(ancestor);
    if (ancestor !== child) parents.set(child, parent);
  }
  for (const panel of panels) {
    const parent = parents.get(panel.instance_id);
    if (!parent) continue;
    const siblings = children.get(parent) ?? [];
    siblings.push(panel);
    children.set(parent, siblings);
  }
  const ordered: T[] = [];
  const append = (panel: T) => {
    ordered.push(panel);
    for (const child of children.get(panel.instance_id) ?? []) append(child);
  };
  for (const panel of panels) if (!parents.has(panel.instance_id)) append(panel);
  const seats = new Map(ordered.map((panel, i) => [panel.instance_id, i + 1]));
  return ordered.map((panel) => {
    const parent = parents.get(panel.instance_id);
    return {
      panel,
      parentSeat: parent ? seats.get(parent) : undefined,
      children: children.get(panel.instance_id)?.length ?? 0,
    };
  });
}
