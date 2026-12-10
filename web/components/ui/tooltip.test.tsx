import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { Tooltip } from "./tooltip";

test("Tooltip merges triggerClassName via tailwind-merge so responsive hidden overrides inline-flex", () => {
  const html = renderToStaticMarkup(
    <Tooltip content="/repo/path" triggerClassName="hidden min-w-0 md:inline-flex">
      <span>/repo/path</span>
    </Tooltip>,
  );
  const triggerClass = html.match(/<span class="([^"]+)"/)?.[1] ?? "";
  const tokens = triggerClass.split(/\s+/);
  expect(tokens).toContain("hidden");
  expect(tokens).toContain("md:inline-flex");
  expect(tokens).not.toContain("inline-flex");
});
