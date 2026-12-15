import type { CodecPanelScene } from "./contracts";

const labels = new Intl.Collator("en", { numeric: true, sensitivity: "base" });
const identifiers = new Intl.Collator("en", { numeric: true });

function compareId(left: string, right: string): number {
  // Numeric collation treats "02" and "2" as equal. Break that tie too,
  // otherwise the incoming heartbeat order can still move matching cards.
  return identifiers.compare(left, right) || (left < right ? -1 : left > right ? 1 : 0);
}

/**
 * Stable visual order inside a presence section. Activity timestamps are
 * deliberately excluded so routine heartbeats and tool calls do not move a
 * card. Local panels precede remote panels, then machine/name/id break ties.
 */
export function stableCodecPanelOrder(panels: readonly CodecPanelScene[]): CodecPanelScene[] {
  return [...panels].sort((left, right) => {
    const leftRemote = left.machine ? 1 : 0;
    const rightRemote = right.machine ? 1 : 0;
    return (
      leftRemote - rightRemote ||
      compareId(left.machine ?? "", right.machine ?? "") ||
      labels.compare(left.identity.display_name, right.identity.display_name) ||
      compareId(left.instance_id, right.instance_id)
    );
  });
}
