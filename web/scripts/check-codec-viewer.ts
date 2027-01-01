/** Run against an exported viewer. No dashboard or coordination directory needed. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { chromium } from "playwright";
import type { BroadcastSnapshot } from "../lib/codec/broadcast-scene";

const [directory, screenshot] = process.argv.slice(2);
if (!directory) throw new Error("Provide the exported viewer directory.");
const mount = "/wall/version/";
const index = readFileSync(path.join(directory, "index.html"), "utf8").replace(
  '<base href="./">',
  `<base href="${mount}">`,
);
function snapshot(child: boolean): BroadcastSnapshot {
  const at = Date.now();
  const parent = "a".repeat(24);
  const agents: BroadcastSnapshot["frames"][number]["agents"] = [
    {
      id: parent,
      name: "Anna",
      at,
      title: "Compare the drafts",
      harness: "codex",
      model: "gpt-6",
      activity: "working",
      lifecycle: "active",
      actions: [],
    },
  ];
  if (child) {
    agents.push({
      id: "b".repeat(24),
      name: "Bob",
      at,
      parent,
      parentAt: at,
      title: "Check the numbers",
      activity: "working",
      lifecycle: "active",
      actions: [{ id: "c".repeat(24), at, category: "test", outcome: "started" }],
    });
  }
  return { now: at, frames: [{ v: 1, machine: "workstation", at, agents, cues: [] }] };
}
let state = snapshot(false);
let send: ((kind: string) => void) | undefined;
let connected = 0;
let authorized = true;
let disconnect = () => {};
const errors: string[] = [];
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch(request) {
    const { pathname } = new URL(request.url);
    if (pathname === "/wall")
      return new Response(index, { headers: { "Content-Type": "text/html" } });
    if (!authorized && pathname.startsWith("/api/agent-activity/")) {
      return new Response(null, { status: 403 });
    }
    if (pathname === "/api/agent-activity/snapshot") return Response.json(state);
    if (pathname === "/api/agent-activity/stream") {
      const stream = new ReadableStream({
        start(controller) {
          send = (kind) =>
            controller.enqueue(
              new TextEncoder().encode(`event: ${kind}\ndata: ${JSON.stringify(state)}\n\n`),
            );
          send("snapshot");
          connected++;
          disconnect = () => controller.close();
        },
      });
      return new Response(stream, { headers: { "Content-Type": "text/event-stream" } });
    }
    if (pathname.startsWith(mount))
      return new Response(Bun.file(path.join(directory, pathname.slice(mount.length))));
    if (pathname !== "/favicon.ico") errors.push(pathname);
    return new Response(null, { status: 404 });
  },
});
const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 960 } });
  page.setDefaultTimeout(6000);
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("response", (r) => {
    if (!authorized && r.status() === 403) return;
    if (r.status() >= 400 && !r.url().endsWith("/favicon.ico")) errors.push(r.url());
  });
  await page.goto(new URL("/wall", server.url).href);
  await page.locator('[data-theater="true"]').waitFor();
  assert.equal(
    await page.locator('link[rel="stylesheet"]').evaluate((link: HTMLLinkElement) => link.href),
    new URL(`${mount}viewer.css`, server.url).href,
  );
  assert.equal(
    await page.locator("[data-codec-director-toggle]").getAttribute("aria-pressed"),
    "true",
  );
  assert.equal(await page.getByRole("button", { name: /Tools/ }).count(), 0);
  await page.waitForFunction(
    () =>
      !!document.querySelector<HTMLImageElement>("[data-codec-portrait-surface] img")?.naturalWidth,
  );
  assert(send && connected > 0);
  state = snapshot(true);
  send("scene");
  await page.locator('[data-codec-director-shot="delegated"]').waitFor();
  await page.keyboard.press("Escape");
  await page.getByRole("searchbox").fill("numbers");
  await page.locator("[data-codec-portrait-surface]").waitFor();
  assert.equal(await page.locator("[data-codec-portrait-surface]").count(), 1);
  await page.getByRole("searchbox").clear();
  await page.locator("[data-codec-theater-toggle]").click();
  await page.locator('[data-theater="false"]').waitFor();
  assert.equal(await page.locator("a[href]").count(), 0);
  await page.locator("[data-codec-theater-toggle]").click();
  await page.reload();
  await page.waitForFunction(
    () => document.querySelectorAll("[data-codec-portrait-surface]").length === 2,
  );
  assert.equal(await page.locator("[data-codec-director-shot]").count(), 0);
  await page.evaluate(() => Promise.all([...document.images].map((image) => image.decode())));
  const laptop = snapshot(false).frames[0]!;
  laptop.machine = "laptop";
  laptop.agents[0]!.name = "Carmen";
  // The longest caption an agent can share, borrowed by a helper with none.
  laptop.agents[0]!.title =
    "Compare every draft of the long report with its sources and mark the passages that need a review";
  laptop.agents.push({
    ...state.frames[0]!.agents[1]!,
    name: "Diego",
    title: undefined,
  });
  state.frames.push(laptop);
  const prior = connected;
  disconnect();
  await page.waitForFunction(
    () => document.querySelectorAll("[data-codec-portrait-surface]").length === 4,
  );
  assert(connected > prior);
  assert.equal(await page.locator("[data-codec-director-shot]").count(), 0);
  const borrowed = page.getByText("Helping Carmen: Compare every draft");
  assert.equal(await borrowed.count(), 1);
  assert(await borrowed.evaluate((e) => e.scrollWidth <= e.clientWidth));
  assert.equal(await page.locator('[data-codec-caption="detail"]').count(), 2);
  if (screenshot) await page.screenshot({ path: screenshot });
  await page.locator("[data-codec-theater-toggle]").click();
  await page.locator('[data-theater="false"]').waitFor();
  assert.equal(await borrowed.count(), 1);
  authorized = false;
  disconnect();
  await page.getByRole("button", { name: "Check access" }).waitFor({ timeout: 14_000 });
  assert.equal(await page.locator("[data-codec-portrait-surface]").count(), 0);
  assert.deepEqual(errors, []);
  console.log(
    "Viewer passed: portraits, delegated shot, search, cards, replay-free reload, reconnect, denied access.",
  );
} finally {
  console.log(errors);
  await browser.close();
  server.stop(true);
}
