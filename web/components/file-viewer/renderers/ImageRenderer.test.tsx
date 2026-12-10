import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { FileMeta } from "@/lib/file-viewer/types";
import ImageRenderer from "./ImageRenderer";

const meta: FileMeta = {
  relPath: "artifacts/sheet.png",
  size: 3_100_000,
  mtime: "2026-12-09T00:00:00.000Z",
  mime: "image/png",
  category: "image",
  inlineable: true,
};

test("image scroll container uses safe auto-margin centering instead of flex items/justify-center", () => {
  const html = renderToStaticMarkup(<ImageRenderer meta={meta} path={meta.relPath} />);
  expect(html).not.toContain("items-center");
  expect(html).not.toContain("justify-center");
  expect(html).toContain("overflow-auto");
  expect(html).toContain("m-auto");
  expect(html).toContain("cursor-zoom-in");
  expect(html).toContain('title="View actual size"');
  expect(html).toContain("max-h-[78vh]");
});

test("actual-size mode keeps the wrapper unshrunk and switches to zoom-out cursor", () => {
  const html = renderToStaticMarkup(
    <ImageRenderer meta={meta} path={meta.relPath} initialActual />,
  );
  expect(html).not.toContain("items-center");
  expect(html).not.toContain("justify-center");
  expect(html).toContain("m-auto p-4 shrink-0");
  expect(html).toContain("cursor-zoom-out");
  expect(html).toContain('title="Fit to view"');
  expect(html).toContain("max-w-none");
});
