import { randomBytes, timingSafeEqual } from "node:crypto";
import type { ServerWebSocket } from "bun";
import { type openHandoffPage, parseHandoffInput } from "./handoff-page.ts";
import { handoffViewer } from "./handoff-viewer.ts";

interface Connection {
  deadline?: ReturnType<typeof setTimeout>;
}

type Viewer = ServerWebSocket<Connection>;
export type PageStream = Awaited<ReturnType<typeof openHandoffPage>>;

interface ViewerOptions {
  page: PageStream;
  path: string;
  token: string;
  origin: string;
  onState: (state: "connected" | "disconnected") => void;
  onEnd: (reason: "finished" | "expired" | "failed") => void;
}

// The link secret travels in the fragment, never in a request URL, tunnel log
// or status record. Rotate it on first use so only that tab can reconnect.
export function serveHandoff(options: ViewerOptions) {
  const { page, path, origin } = options;
  let token = options.token;
  let viewerOrigin = "";
  let expiresAt = 0;
  let controller: Viewer | undefined;
  let closed = false;
  let pending = 0;
  let chain = Promise.resolve();

  function enqueue(action: () => Promise<void>) {
    chain = chain.then(action).catch(() => {
      if (!closed) options.onEnd("failed");
    });
  }

  function reject(ws: Viewer, message: string) {
    ws.send(
      JSON.stringify({ type: "error", message, retryable: !!controller && controller !== ws }),
    );
    ws.close(1008, message);
  }

  function claim(ws: Viewer, input: unknown) {
    if (controller) return reject(ws, "Another tab has control.");
    if (
      typeof input !== "object" ||
      !input ||
      !("type" in input) ||
      input.type !== "claim" ||
      !("token" in input) ||
      typeof input.token !== "string" ||
      !/^[a-f0-9]{64}$/.test(input.token) ||
      !timingSafeEqual(Buffer.from(input.token), Buffer.from(token))
    )
      return reject(ws, "Invalid or already used link.");

    clearTimeout(ws.data.deadline);
    controller = ws;
    token = randomBytes(32).toString("hex");
    ws.send(
      JSON.stringify({
        type: "ready",
        origin,
        width: 480,
        height: 760,
        expiresAt,
        reconnectToken: token,
      }),
    );
    options.onState("connected");
    enqueue(async () => {
      if (controller !== ws) return;
      await page.startFrames((jpeg) => {
        if (controller === ws && ws.getBufferedAmount() < 512 * 1024) ws.sendBinary(jpeg);
      });
    });
  }

  const server = Bun.serve<Connection>({
    hostname: "127.0.0.1",
    port: 0,
    maxRequestBodySize: 1,
    fetch(req, instance) {
      const url = new URL(req.url);
      if (closed || !viewerOrigin || Date.now() >= expiresAt || req.method !== "GET" || url.search)
        return new Response(null, { status: 404 });
      if (url.pathname === path) {
        return new Response(handoffViewer(), {
          headers: {
            "Content-Type": "text/html; charset=utf-8",
            "Cache-Control": "no-store",
            "X-Harnery-Handoff": "viewer",
            "Referrer-Policy": "no-referrer",
            "X-Content-Type-Options": "nosniff",
            "Content-Security-Policy":
              "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src blob: data:; connect-src 'self' " +
              viewerOrigin.replace(/^http/, "ws") +
              "; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
          },
        });
      }
      // The tunnel terminates the incoming socket. Its upstream request
      // identifies the public host in x-forwarded-host, without cookies.
      if (url.pathname === `${path}/ws`) {
        const clientOrigin = req.headers.get("origin");
        if (
          clientOrigin
            ? clientOrigin !== viewerOrigin
            : req.headers.get("x-forwarded-host") !== new URL(viewerOrigin).host
        )
          return new Response(null, { status: 403 });
        if (instance.upgrade(req, { data: {} })) return;
      }
      return new Response(null, { status: 404 });
    },
    websocket: {
      maxPayloadLength: 4096,
      idleTimeout: 120,
      open(ws) {
        ws.data.deadline = setTimeout(() => ws.close(1008, "Claim timed out"), 10000);
        ws.send(JSON.stringify({ type: "hello" }));
      },
      message(ws, message) {
        if (closed) return;
        if (Date.now() >= expiresAt) return options.onEnd("expired");
        if (typeof message !== "string") return reject(ws, "Invalid message.");
        let raw: unknown;
        try {
          raw = JSON.parse(message);
        } catch {
          return reject(ws, "Invalid message.");
        }
        if (ws !== controller) return claim(ws, raw);
        if (raw && typeof raw === "object" && "type" in raw && raw.type === "finish") {
          enqueue(async () => {
            if (!closed && controller === ws) options.onEnd("finished");
          });
          return;
        }
        const input = parseHandoffInput(raw);
        if (!input || pending >= 32) return reject(ws, "Invalid or excessive input.");
        pending++;
        enqueue(async () => {
          pending--;
          if (!closed && controller === ws && Date.now() < expiresAt) await page.input(input);
        });
      },
      close(ws) {
        clearTimeout(ws.data.deadline);
        if (controller !== ws || closed) return;
        controller = undefined;
        options.onState("disconnected");
        enqueue(() => page.stopFrames());
      },
    },
  });
  return {
    port: server.port!,
    activate(publicOrigin: string, deadline: number) {
      viewerOrigin = publicOrigin;
      expiresAt = deadline;
    },
    async close(reason: string) {
      if (closed) return;
      closed = true;
      if (controller) {
        controller.send(JSON.stringify({ type: "ended", reason }));
        controller.close();
        controller = undefined;
      }
      await server.stop(true);
    },
  };
}
