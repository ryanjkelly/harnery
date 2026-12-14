import { afterEach, expect, test } from "bun:test";
import { once } from "node:events";
import { serveHandoff } from "./handoff-server.ts";

const path = "/handoff/test";
const token = "a".repeat(64);
const sockets: WebSocket[] = [];
const servers: ReturnType<typeof serveHandoff>[] = [];

afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.close();
  for (const server of servers.splice(0)) await server.close("stopped");
});

function fixture() {
  const events: unknown[] = [];
  const server = serveHandoff({
    path,
    token,
    origin: "https://example.org",
    page: {
      async input(input) {
        events.push(input);
      },
      async startFrames() {
        events.push("started");
      },
      async stopFrames() {
        events.push("paused");
      },
      async close() {},
    },
    onState(state) {
      events.push(state);
    },
    onEnd(reason) {
      events.push(reason);
      void server.close(reason);
    },
  });
  servers.push(server);
  const base = `http://127.0.0.1:${server.port}`;
  const url = base + path;
  server.activate(base, Date.now() + 60000);
  async function connect(secret: string) {
    const ws = new WebSocket(`${url.replace("http:", "ws:")}/ws`, {
      headers: { origin: base },
    } as unknown as string[]);
    sockets.push(ws);
    const receive = async () => JSON.parse((await once(ws, "message"))[0].data);
    expect(await receive()).toEqual({ type: "hello" });
    ws.send(JSON.stringify({ type: "claim", token: secret }));
    return { ws, reply: await receive(), receive };
  }
  return { server, base, url, connect, events };
}

test("the viewer link gives control to one tab and cannot be replayed", async () => {
  const { connect, events, url } = fixture();
  const response = await fetch(url);
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(await response.text()).not.toContain(token);
  expect((await fetch(`${url}?token=${token}`)).status).toBe(404);
  expect((await fetch(`${url}/other`)).status).toBe(404);
  expect((await connect("b".repeat(64))).reply.type).toBe("error");
  const first = await connect(token);
  expect(first.reply.type).toBe("ready");
  expect(first.reply.reconnectToken).not.toBe(token);
  expect((await connect(token)).reply.retryable).toBe(true);
  const done = once(first.ws, "close");
  first.ws.close();
  await done;
  expect((await connect(token)).reply.type).toBe("error");
  const next = await connect(first.reply.reconnectToken);
  expect(next.reply.type).toBe("ready");
  const tap = { type: "tap", x: 20, y: 47 };
  next.ws.send(JSON.stringify(tap));
  const ending = next.receive();
  next.ws.send(JSON.stringify({ type: "finish" }));
  expect(await ending).toEqual({ type: "ended", reason: "finished" });
  expect(events).toEqual([
    "connected",
    "started",
    "disconnected",
    "paused",
    "connected",
    "started",
    tap,
    "finished",
  ]);
});

test("expired sessions accept neither requests nor controller input", async () => {
  const { connect, server, base, url, events } = fixture();
  const { ws } = await connect(token);
  server.activate(base, Date.now() - 1);
  expect((await fetch(url)).status).toBe(404);
  const ended = once(ws, "message");
  ws.send(JSON.stringify({ type: "tap", x: 1, y: 1 }));
  expect(JSON.parse((await ended)[0].data).reason).toBe("expired");
  expect(events).toEqual(["connected", "started", "expired"]);
});

test("arbitrary browser protocol commands are rejected", async () => {
  const { connect, events } = fixture();
  const { ws, receive } = await connect(token);
  const denied = receive();
  ws.send(JSON.stringify({ type: "evaluate", value: "1" }));
  expect((await denied).type).toBe("error");
  expect(events).not.toContain("finished");
});
