import type { CodecPanelScene } from "./contracts";
import { NO_WALL_CAPTION } from "./wall-caption";

// Pick the layout closest to a portrait aspect ratio, with a small cost for
// empty seats. When cards hit the readability floor the wall scrolls.
export function theaterGrid(count: number, width: number, height: number) {
  if (count <= 1) return { columns: 1, rows: 1 };
  const gap = 10;
  const maxColumns = Math.max(
    1,
    Math.min(count, Math.floor((width + gap) / (width < 520 ? 153 : 198))),
  );
  const minHeight = width < 520 ? 236 : 260;
  let best = Number.POSITIVE_INFINITY;
  let columns = 1;
  for (let n = 1; n <= maxColumns; n++) {
    const rows = Math.ceil(count / n);
    if (Math.ceil(count / rows) !== n) continue;
    const w = (width - (n - 1) * gap) / n;
    const h = Math.max(minHeight, (height - (rows - 1) * gap) / rows);
    const score =
      Math.abs(Math.log(w / h / 0.77)) +
      (0.42 * (rows * n - count)) / count +
      (2 * Math.max(0, rows * minHeight + (rows - 1) * gap - height)) / height;
    if (score < best) {
      best = score;
      columns = n;
    }
  }
  return { columns, rows: Math.max(1, Math.ceil(count / columns)) };
}

function normalized(text: string) {
  return text
    .toLowerCase()
    .replace(/\s+/g, " ")
    .replace(/[.!?…]+$/, "");
}

/** A declared assignment can outlast a turn. Only an agent actively working
 * can add a live action, and a generic tool label must never replace the task. */
export function theaterCaptions(
  panel: CodecPanelScene,
  explanation?: string,
): { primary?: string; detail?: string } {
  const task =
    panel.identity.task?.value.trim() ||
    panel.broadcastInheritedTask ||
    (panel.broadcastUncaptioned ? NO_WALL_CAPTION : undefined);
  if (
    panel.presence.value !== "online" ||
    panel.activity.value !== "working" ||
    panel.lifecycle.value === "blocked" ||
    panel.lifecycle.value === "done"
  )
    return { primary: task };

  const op = panel.operation?.value;
  const assignment = task && normalized(task);
  function withAction(text?: string) {
    if (!task) return { primary: text };
    if (!text || normalized(text) === assignment) return { primary: task };
    return { primary: task, detail: text };
  }
  const intent = op?.intent?.trim();
  if (intent) return withAction(intent);
  const label = op?.label.trim();
  if (
    label &&
    !/^(?:working|running a command|researching|diagnosing|building|editing|testing|coordinating)$/i.test(
      label,
    )
  ) {
    return withAction(label);
  }

  const semantic = panel.semantic;
  if (semantic?.state === "current" && semantic.reader_outcome === "accepted") {
    const summary = semantic.headline?.value.trim() || semantic.summary?.value.trim();
    if (summary && summary !== explanation && normalized(summary) !== assignment) {
      return withAction(`AI · ${summary}`);
    }
  }

  // A focus bubble is a short excerpt of a recent intent. It can remain
  // after a span closes, so don't present it as a running operation.
  const bubble = panel.focus_bubble?.value;
  if (!op && bubble?.basis === "event-backed") {
    const recent = bubble.text.trim();
    if (recent && !`${assignment ?? ""} `.startsWith(`${normalized(recent)} `)) {
      return withAction(`Recent · ${recent}`);
    }
  }
  return withAction(label === "Working" ? undefined : label);
}

export function theaterCaption(panel: CodecPanelScene) {
  return panel.identity.task?.value.trim() || theaterCaptions(panel).primary;
}
