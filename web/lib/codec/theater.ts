import type { CodecPanelScene } from "./contracts";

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

export function theaterCaption(panel: CodecPanelScene) {
  const task = panel.identity.task?.value;
  if (
    panel.presence.value !== "online" ||
    panel.activity.value !== "working" ||
    panel.lifecycle.value === "blocked" ||
    panel.lifecycle.value === "done"
  )
    return task;
  const op = panel.operation?.value;
  if (op?.intent) return op.intent;
  if (!op && panel.focus_bubble?.value.basis === "event-backed") {
    return panel.focus_bubble.value.text;
  }
  const semantic = panel.semantic;
  if (semantic?.state === "current") {
    const summary = semantic.headline?.value ?? semantic.summary?.value;
    if (summary) return `AI · ${summary}`;
  }
  return op?.label ?? task;
}
