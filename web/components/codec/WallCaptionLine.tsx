import type { CodecPanelScene } from "@/lib/codec/contracts";

/** The line viewers of the published wall see, beside the private task. */
export function WallCaptionLine({ panel }: { panel: CodecPanelScene }) {
  const caption = panel.wall_caption;
  if (!caption) return null;
  return (
    <p
      data-codec-wall-caption={caption.source}
      className="mt-1 break-words text-pretty text-xs text-muted-foreground"
    >
      <span className="font-semibold text-foreground">On the wall:</span> {caption.text}
      {caption.source === "earlier" && " (written for an earlier task)"}
    </p>
  );
}
