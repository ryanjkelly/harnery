import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { CodecDirector, DirectorCut } from "./CodecDirector";

test("mounting the director starts with no focus change or cutaway", () => {
  const html = renderToStaticMarkup(<CodecDirector panels={[]} />);
  expect(html).not.toContain("<button");
  expect(html).not.toContain("<img");
  expect(html).toContain('role="status"');
});

test("cutaways reuse both portraits, preserve message direction and never duplicate live anchors", () => {
  const source = { id: "a", name: "Anna", src: "/api/codec-pack/one/neutral?v=1" };
  const target = { id: "b", name: "Bob", src: "/api/codec-pack/two/neutral?v=1" };
  const html = renderToStaticMarkup(
    <DirectorCut
      shot={{ id: "x", kind: "ping", title: "Message sent", source, target }}
      dismiss={() => {}}
    />,
  );
  expect(html).toContain("Message sent");
  expect(html).not.toContain("Message read");
  expect(html.indexOf("Anna")).toBeLessThan(html.indexOf("Bob"));
  expect(html).toContain('data-codec-director-shot="ping"');
  expect(html).toContain(source.src);
  expect(html).toContain(target.src);
  expect(html).not.toContain("data-codec-effect-anchor");
});

test("a missing portrait and a long task leave the name and error reason visible", () => {
  const target = { id: "b", name: "Bob", src: null, task: "A long assignment" };
  const html = renderToStaticMarkup(
    <DirectorCut
      shot={{ id: "x", kind: "error", title: "Recent error", reason: "Permission denied", target }}
      dismiss={() => {}}
    />,
  );
  expect(html).toContain("Permission denied");
  expect(html).toContain("Bob");
  expect(html).not.toContain("A long assignment");
  expect(html).not.toContain("<img");
});
