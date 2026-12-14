import { expect, test } from "bun:test";
import { chromium } from "playwright";
import { handoffViewer } from "./handoff-viewer.ts";

test("phone viewer renders JPEGs, scales gestures, reconnects with the rotated secret and releases control", async () => {
  const browser = await chromium.launch();
  const requests: string[] = [];
  const messages: Record<string, unknown>[] = [];
  const secret = "a".repeat(64);
  const rotated = "b".repeat(64);
  const page = await browser.newPage({ viewport: { width: 375, height: 760 }, hasTouch: true });
  page.setDefaultTimeout(4000);
  const frame = await page.screenshot({ type: "jpeg" });
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req, server) {
      const url = new URL(req.url);
      requests.push(url.pathname + url.search);
      if (url.pathname === "/one/ws" && server.upgrade(req)) return;
      return new Response(handoffViewer(), { headers: { "Content-Type": "text/html" } });
    },
    websocket: {
      open(ws) {
        ws.send(JSON.stringify({ type: "hello" }));
      },
      message(ws, data) {
        const msg = JSON.parse(String(data));
        messages.push(msg);
        if (msg.type === "claim") {
          if (msg.token !== (messages.length === 1 ? secret : rotated)) {
            ws.send(JSON.stringify({ type: "error", message: "Invalid link" }));
            return;
          }
          ws.send(
            JSON.stringify({
              type: "ready",
              width: 480,
              height: 760,
              origin: "https://example.test",
              expiresAt: Date.now() + 90000,
              reconnectToken: rotated,
            }),
          );
          ws.send(frame);
        }
        if (msg.type === "key") ws.close();
        if (msg.type === "finish") ws.send(JSON.stringify({ type: "ended", reason: "finished" }));
      },
    },
  });
  try {
    const url = `http://127.0.0.1:${server.port}/one`;
    await page.goto(`${url}#${secret}`);
    const screen = page.locator("canvas");
    await screen.waitFor();
    expect(page.url()).toBe(url);
    expect(requests.some((path) => path.includes(secret))).toBe(false);
    expect(await page.locator("#origin").textContent()).toBe("https://example.test");
    expect(await page.evaluate(() => Object.values(sessionStorage))).toEqual([rotated]);
    const rect = (await screen.boundingBox())!;
    expect(rect.width).toBeLessThanOrEqual(375);
    expect(rect.height / rect.width).toBeCloseTo(760 / 480, 2);
    await page.touchscreen.tap(rect.x + rect.width / 2, rect.y + rect.height / 4);
    await page.mouse.move(rect.x + rect.width / 2, rect.y + rect.height / 2);
    await page.mouse.down();
    await page.mouse.move(rect.x + rect.width / 2, rect.y + rect.height / 3);
    await page.mouse.up();
    await page.getByText("Keyboard", { exact: true }).tap();
    await page.locator("input").fill("hello");
    await page.getByText("Send", { exact: true }).tap();
    expect(await page.locator("input").inputValue()).toBe("");
    await page.getByText("Tab", { exact: true }).tap();
    await page.getByText("Reconnect").waitFor();
    expect(messages.map((m) => m.type)).toEqual(["claim", "tap", "scroll", "text", "key"]);
    expect(Math.abs(Number(messages[1].x) - 240)).toBeLessThan(3);
    expect(Math.abs(Number(messages[1].y) - 190)).toBeLessThan(3);
    expect(Number(messages[2].deltaY)).toBeGreaterThan(120);
    expect(messages[3].text).toBe("hello");
    expect(messages[4].key).toBe("Tab");
    expect(await screen.isVisible()).toBe(false);
    await page.getByText("Reconnect").tap();
    await screen.waitFor();
    expect(messages.at(-1)).toEqual({ type: "claim", token: rotated });
    await page.reload();
    await screen.waitFor();
    expect(messages.at(-1)).toEqual({ type: "claim", token: rotated });
    await page.locator("#finish").tap();
    await page.getByText("You returned control. You can close this tab.").waitFor();
    expect(await page.evaluate(() => sessionStorage.length)).toBe(0);
    expect(await screen.isVisible()).toBe(false);
    expect(messages.at(-1)).toEqual({ type: "finish" });
    await page.goto(`${url}#${secret}`);
    await page.reload();
    await page.getByText("Invalid link").waitFor();
    expect(await page.locator("#reconnect").isVisible()).toBe(false);
    await page.reload();
    await page.getByText("Open the complete handoff link to connect.").waitFor();
  } finally {
    await browser.close();
    await server.stop(true);
  }
}, 20_000);
