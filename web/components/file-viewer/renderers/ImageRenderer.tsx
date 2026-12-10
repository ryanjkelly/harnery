"use client";

/**
 * Image renderer: native `<img>` from /api/file, centered on a muted
 * checkerboard-ish surface so transparency is visible. Click toggles 1:1 vs
 * fit. Path-based (the live file), distinct from the content-addressed /images
 * gallery.
 *
 * Uses `m-auto` on an inner wrapper instead of `items-center justify-center`
 * on the flex scroll container: flexbox centering pushes overflowing children
 * into negative top/left scroll space that scrollbars cannot reach, while
 * `m-auto` centers smaller images and collapses to 0 when the image overflows
 * at 1:1. Padding on the inner wrapper also preserves right/bottom margin when
 * scrolled to the far edges.
 */

import { useState } from "react";
import { rawUrl } from "@/lib/file-viewer/client";
import type { FileMeta } from "@/lib/file-viewer/types";

export default function ImageRenderer({
  meta,
  path,
  initialActual = false,
}: {
  meta: FileMeta;
  path: string;
  initialActual?: boolean;
}) {
  const [actual, setActual] = useState(initialActual);
  return (
    <div
      className="flex h-full min-h-0 flex-1 overflow-auto bg-muted/20"
      onTouchStart={(e) => {
        if (actual) e.stopPropagation();
      }}
      onTouchEnd={(e) => {
        if (actual) e.stopPropagation();
      }}
    >
      <div className={`m-auto p-4 ${actual ? "shrink-0" : "max-w-full"}`}>
        <button
          type="button"
          onClick={() => setActual((a) => !a)}
          title={actual ? "Fit to view" : "View actual size"}
          aria-label={actual ? "Fit to view" : "View actual size"}
          className={`block focus-visible:outline-none ${
            actual ? "cursor-zoom-out" : "max-w-full cursor-zoom-in"
          }`}
        >
          {/* biome-ignore lint/performance/noImgElement: raw local file route cannot go through next/image */}
          <img
            src={rawUrl(path)}
            alt={meta.relPath.split("/").pop() ?? "image"}
            className={actual ? "block max-w-none" : "block max-h-[78vh] max-w-full object-contain"}
          />
        </button>
      </div>
    </div>
  );
}
