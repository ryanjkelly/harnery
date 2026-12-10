import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import FileViewerOverlay from "./FileViewerOverlay";
import { FileViewerPane } from "./FileViewerPane";
import { StandaloneFileViewer } from "./StandaloneFileViewer";

test("FileViewerOverlay header wraps top-bar controls in custom tooltips without native title attributes", () => {
  const html = renderToStaticMarkup(
    <FileViewerOverlay
      state={{ path: "docs/sample.png", sequence: ["docs/sample.png"], index: 0 }}
      onClose={() => {}}
      onNavigate={() => {}}
    />,
  );
  const header = html.match(/<header[\s\S]*?<\/header>/)?.[0] ?? "";
  expect(header).toContain("sample.png");
  expect(header).toContain('aria-label="Copy path"');
  expect(header).toContain('aria-label="Open sample.png raw in new tab"');
  expect(header).toContain('aria-label="Download sample.png"');
  expect(header).toContain('aria-label="Maximize"');
  expect(header).toContain('aria-label="Close"');
  expect(header).not.toMatch(/\stitle="/);
});

test("StandaloneFileViewer header wraps top-bar controls in custom tooltips without native title attributes", () => {
  const html = renderToStaticMarkup(
    <StandaloneFileViewer path="docs/page.html" initialMode="preview" />,
  );
  const header = html.match(/<header[\s\S]*?<\/header>/)?.[0] ?? "";
  expect(header).toContain("page.html");
  expect(header).toContain('aria-label="Copy path"');
  expect(header).toContain('aria-label="Open rendered page in new tab"');
  expect(header).toContain('aria-label="Open raw in new tab"');
  expect(header).toContain('aria-label="Download"');
  expect(header).not.toMatch(/\stitle="/);
});

test("FileViewerPane header wraps top-bar controls in custom tooltips without native title attributes", () => {
  const html = renderToStaticMarkup(<FileViewerPane path="docs/sample.png" />);
  const header = html.match(/<header[\s\S]*?<\/header>/)?.[0] ?? "";
  expect(header).toContain("sample.png");
  expect(header).toContain('aria-label="Copy path"');
  expect(header).toContain('aria-label="Refresh preview"');
  expect(header).toContain('aria-label="Open in new tab"');
  expect(header).toContain('aria-label="Download"');
  expect(header).not.toMatch(/\stitle="/);
});
