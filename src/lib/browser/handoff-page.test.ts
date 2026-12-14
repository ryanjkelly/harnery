import { afterEach, describe, expect, test } from "bun:test";
import { type HandoffPage, openHandoffPage, parseHandoffInput } from "./handoff-page.ts";

test("operator input accepts only bounded coordinates, ordinary text and listed keys", () => {
  for (const input of [
    { type: "tap", x: 0, y: 759 },
    { type: "scroll", x: 479, y: 0, deltaY: -60 },
    { type: "key", key: "Tab" },
    { type: "text", text: "Étiquette" },
  ] as const)
    expect(parseHandoffInput(input)).toEqual(input);
  for (const invalid of [
    null,
    [],
    "tap",
    { type: "Runtime.evaluate" },
    { type: "tap", x: NaN, y: 0 },
    { type: "tap", x: 480, y: 0 },
    { type: "tap", x: 1, y: 760 },
    { type: "tap", x: -1, y: 0 },
    { type: "tap", x: 0, y: 0, button: 2 },
    { type: "scroll", x: 0, y: 0, deltaY: Number.POSITIVE_INFINITY },
    { type: "scroll", x: 0, y: 0, deltaY: "3" },
    { type: "text", text: "line\nbreak" },
    { type: "text", text: "a".repeat(257) },
    { type: "key", key: "Control+L" },
    { type: "key", key: "Enter", modifiers: ["Control"] },
  ])
    expect(parseHandoffInput(invalid)).toBeNull();
});

const servers: Bun.Server<undefined>[] = [];
const pages: HandoffPage[] = [];

afterEach(async () => {
  await Promise.all(pages.splice(0).map((page) => page.close()));
  for (const s of servers.splice(0)) s.stop(true);
});

function fixture(handler: (url: URL) => Response) {
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: (request) => handler(new URL(request.url)),
  });
  servers.push(server);
  return server.url.origin;
}

function html(body: string) {
  return new Response(`<!doctype html>${body}`, { headers: { "Content-Type": "text/html" } });
}

function receipt<T>() {
  let resolve!: (value: T) => void;
  const result = new Promise<T>((r) => {
    resolve = r;
  });
  return { resolve, result };
}

async function open(url: string, resourceOrigins: string[] = []) {
  const page = await openHandoffPage({
    url,
    resourceOrigins,
    resolverRules: "MAP 127.0.0.1 127.0.0.1, MAP * ~NOTFOUND",
    onClose() {},
  });
  pages.push(page);
  return page;
}

async function firstFrame(page: HandoffPage) {
  const frame = receipt<Uint8Array>();
  await page.startFrames(frame.resolve);
  const bytes = await frame.result;
  expect([...bytes.subarray(0, 3)]).toEqual([255, 216, 255]);
}

describe("isolated handoff browser", () => {
  test("a reconnect gets a new frame, disconnected input is ignored, and secret fields reject text", async () => {
    const values = receipt<string>();
    const origin = fixture((url) => {
      if (url.pathname === "/values") {
        values.resolve(url.search);
        return new Response(null);
      }
      return html(`
        <style>body{margin:0}input,button{display:block;height:60px;width:200px;box-sizing:border-box}</style>
        <input id="plain"><input id="password" type="password"><input id="code" autocomplete="one-time-code">
        <button onclick="fetch('/values?'+[plain.value,password.value,code.value].join(','))">Read</button>
      `);
    });
    const page = await open(origin);
    await firstFrame(page);
    await page.input({ type: "tap", x: 30, y: 30 });
    await page.input({ type: "text", text: "first" });
    await page.stopFrames();
    await page.input({ type: "text", text: "ignored" });
    await firstFrame(page);
    await page.input({ type: "text", text: "second" });
    for (const y of [90, 150]) {
      await page.input({ type: "tap", x: 30, y });
      await page.input({ type: "text", text: "blocked" });
    }
    await page.input({ type: "tap", x: 30, y: 210 });
    expect(await values.result).toBe("?firstsecond,,");
    await page.close();
  });

  test("allows named resources while denying popups and off-origin requests through redirects", async () => {
    const hits: string[] = [];
    const denied = fixture((url) => {
      hits.push(url.pathname);
      return html("must not be visible");
    });
    const loaded = receipt<boolean>();
    const resource = fixture((url) => {
      if (url.pathname === "/frame") loaded.resolve(true);
      if (url.pathname === "/popup") hits.push("/popup");
      return html("embedded frame");
    });
    const checked = receipt<boolean>();
    const origin = fixture((url) => {
      if (url.pathname === "/redirect") return Response.redirect(`${denied}/indirect`);
      if (url.pathname === "/checked") {
        checked.resolve(true);
        return new Response(null);
      }
      return html(`
        <iframe src="${resource}/frame"></iframe>
        <script>
          window.open("${resource}/popup");
          Promise.allSettled([fetch("${denied}/direct"), fetch("/redirect")]).then(()=>fetch("/checked"));
        </script>
      `);
    });
    const page = await open(origin, [resource]);
    await firstFrame(page);
    await Promise.all([checked.result, loaded.result]);
    expect(hits).toEqual([]);
  });

  test("a pinned tab blocks WebSockets, starts clean, and closes on a non-web navigation", async () => {
    let checked = receipt<boolean>();
    let socketReachedServer = false;
    const origin = fixture((url) => {
      if (url.pathname === "/socket") socketReachedServer = true;
      if (url.pathname === "/closed") checked.resolve(url.search === "?clean");
      return html(`
        <button onclick="location.href='about:blank'">Exit</button>
        <script>
          const clean = !document.cookie && !localStorage.length;
          document.cookie = "demo=1";
          localStorage.setItem("demo", "1");
          const socket = new WebSocket("ws://fixture.test/socket");
          socket.onclose = () => fetch(clean ? "/closed?clean" : "/closed?dirty");
        </script>
      `);
    });
    for (let i = 0; i < 2; i++) {
      const closed = receipt<boolean>();
      checked = receipt<boolean>();
      const page = await openHandoffPage({
        url: "http://fixture.test",
        resourceOrigins: [],
        resolverRules: `MAP fixture.test 127.0.0.1:${new URL(origin).port}, MAP * ~NOTFOUND`,
        onClose: () => closed.resolve(true),
      });
      pages.push(page);
      await firstFrame(page);
      expect(await checked.result).toBe(true);
      expect(socketReachedServer).toBe(false);
      await page.input({ type: "tap", x: 16, y: 16 });
      expect(await closed.result).toBe(true);
      await page.close();
    }
  });

  test("even an allowed resource origin cannot become the main document through a redirect", async () => {
    let contacted = false;
    const other = fixture(() => {
      contacted = true;
      return html("other");
    });
    const origin = fixture(() => Response.redirect(other));
    const message = await open(`${origin}/?private=example`, [other]).then(
      () => "opened",
      (error: Error) => error.message,
    );
    expect(message).toBe("The handoff page failed to load within the allowed origin.");
    expect(contacted).toBe(false);
  });
});
