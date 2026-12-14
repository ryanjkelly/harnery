import { chromium, type Page } from "playwright";
import { WEBRTC_PROXY_ONLY_ARG } from "./proxy.ts";

const viewport = { width: 480, height: 760 };
const keys = [
  "Tab",
  "Enter",
  "Backspace",
  "Escape",
  "ArrowUp",
  "ArrowDown",
  "ArrowLeft",
  "ArrowRight",
] as const;
type Key = (typeof keys)[number];

export type HandoffInput =
  | { type: "tap"; x: number; y: number }
  | { type: "scroll"; x: number; y: number; deltaY: number }
  | { type: "text"; text: string }
  | { type: "key"; key: Key };

/** Never forward caller-supplied browser protocol methods or arbitrary shortcuts. */
export function parseHandoffInput(raw: unknown): HandoffInput | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const { type, x, y, deltaY, key, text } = raw as Record<string, unknown>;
  const count = Object.keys(raw).length;
  if (type === "key" && count === 2 && keys.includes(key as Key)) {
    return { type, key: key as Key };
  }
  if (
    type === "text" &&
    count === 2 &&
    typeof text === "string" &&
    text.length > 0 &&
    text.length <= 256 &&
    !/\p{Cc}/u.test(text)
  )
    return { type, text };
  if (
    typeof x !== "number" ||
    typeof y !== "number" ||
    !(x >= 0 && x < viewport.width && y >= 0 && y < viewport.height)
  )
    return null;
  if (type === "tap" && count === 3) return { type, x, y };
  if (
    type === "scroll" &&
    count === 4 &&
    typeof deltaY === "number" &&
    Math.abs(deltaY) <= viewport.height * 2 &&
    deltaY !== 0
  )
    return { type, x, y, deltaY };
  return null;
}

export interface HandoffPage {
  startFrames(send: (jpeg: Uint8Array) => void): Promise<void>;
  stopFrames(): Promise<void>;
  input(input: HandoffInput): Promise<void>;
  close(): Promise<void>;
}

interface Options {
  url: string;
  resourceOrigins: string[];
  resolverRules: string;
  onClose: () => void;
}

function webOrigin(url: string): string | null {
  const parsed = URL.parse(url);
  return parsed &&
    (parsed.protocol === "https:" || parsed.protocol === "http:") &&
    !parsed.username &&
    !parsed.password
    ? parsed.origin
    : null;
}

async function deliver(page: Page, input: HandoffInput) {
  if (input.type === "tap") {
    await page.mouse.click(input.x, input.y);
  } else if (input.type === "scroll") {
    await page.mouse.move(input.x, input.y);
    await page.mouse.wheel(0, input.deltaY);
  } else {
    // Read only the field kind, never its value. Fail closed for embedded
    // documents, shadow hosts, passwords and verification/payment fields.
    const focus = await page.evaluate(() => {
      const e = document.activeElement;
      if (!e || e.shadowRoot || e instanceof HTMLIFrameElement) return "blocked";
      if (!(e instanceof HTMLInputElement || e instanceof HTMLTextAreaElement)) return "other";
      if (e instanceof HTMLInputElement && !["text", "search"].includes(e.type)) return "blocked";
      const hints = [
        e.autocomplete,
        e.name,
        e.id,
        e.placeholder,
        e.getAttribute("aria-label"),
      ].join(" ");
      if (
        /password|passcode|otp|one.time|verification|security.code|\bpin\b|cc-|card.number|username|\bmfa\b|\b2fa\b/i.test(
          hints,
        )
      )
        return "blocked";
      return "text";
    });
    if (focus === "blocked") return;
    if (input.type === "text") {
      if (focus === "text") await page.keyboard.insertText(input.text);
    } else {
      await page.keyboard.press(input.key);
    }
  }
}

/**
 * A handoff has no persistent profile, shared cookie jar, browser listener,
 * tracing, video, or exported storage. The caller owns the network pins.
 */
export async function openHandoffPage(options: Options): Promise<HandoffPage> {
  const origin = webOrigin(options.url);
  if (!origin || !options.resolverRules) throw new Error("A pinned web origin is required.");
  const resources = new Set([origin, ...options.resourceOrigins]);
  const allowed = (url: string, main: boolean) => {
    const candidate = webOrigin(url);
    return candidate !== null && (main ? candidate === origin : resources.has(candidate));
  };

  const browser = await chromium.launch({
    headless: true,
    chromiumSandbox: true,
    args: [
      "--no-proxy-server",
      "--disable-background-networking",
      "--disable-quic",
      WEBRTC_PROXY_ONLY_ARG,
      `--host-resolver-rules=${options.resolverRules}`,
    ],
  });
  let closed = false;
  let sink: ((jpeg: Uint8Array) => void) | undefined;
  let closing: Promise<void> | undefined;
  const close = () => {
    closed = true;
    sink = undefined;
    closing ??= browser.close();
    return closing;
  };
  const unexpectedClose = () => {
    if (closed) return;
    void close().catch(() => {});
    options.onClose();
  };

  try {
    const context = await browser.newContext({
      viewport,
      deviceScaleFactor: 1,
      acceptDownloads: false,
      serviceWorkers: "block",
    });
    const page = await context.newPage();
    const cdp = await context.newCDPSession(page);
    const mainId = (await cdp.send("Page.getFrameTree")).frameTree.frame.id;
    context.on("page", (other) => {
      if (other !== page) void other.close().catch(() => {});
    });
    page.on("download", (download) => void download.cancel().catch(() => {}));
    page.on("filechooser", () => {});
    await context.routeWebSocket(/.*/, (socket) => socket.close());
    await context.route("**/*", async (route) => {
      const request = route.request();
      let permit = false;
      try {
        const frame = request.frame();
        permit =
          frame.page() === page &&
          allowed(request.url(), request.isNavigationRequest() && frame === page.mainFrame());
      } catch {
        // A popup can issue its first request before it has a Frame.
      }
      if (permit) await route.continue();
      else await route.abort("blockedbyclient");
    });
    // Playwright's route handler sees only the first hop of a redirect.
    // Chromium pauses every hop before the request leaves the browser.
    cdp.on("Fetch.requestPaused", ({ requestId, request, resourceType, frameId }) => {
      const main = resourceType === "Document" && frameId === mainId;
      const decision = allowed(request.url, main)
        ? cdp.send("Fetch.continueRequest", { requestId })
        : cdp.send("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" });
      void decision.catch(unexpectedClose);
    });
    await cdp.send("Fetch.enable", { patterns: [{ urlPattern: "*" }] });
    const inScope = () => !closed && allowed(page.url(), true);
    page.on("framenavigated", (frame) => {
      if (frame === page.mainFrame() && !inScope()) unexpectedClose();
    });
    page.on("crash", unexpectedClose);
    page.on("close", unexpectedClose);
    browser.on("disconnected", unexpectedClose);
    try {
      await page.goto(options.url, { waitUntil: "domcontentloaded", timeout: 30_000 });
    } catch {
      // Playwright normally includes the complete navigation URL in errors.
      throw new Error("The handoff page failed to load within the allowed origin.");
    }
    if (!inScope()) throw new Error("The browser left the allowed origin.");

    cdp.on("Page.screencastFrame", ({ sessionId, data }) => {
      void cdp.send("Page.screencastFrameAck", { sessionId }).catch(unexpectedClose);
      if (sink && inScope()) sink(Buffer.from(data, "base64"));
    });
    return {
      async startFrames(send) {
        if (!inScope()) throw new Error("Handoff page is closed.");
        sink = send;
        await cdp.send("Page.startScreencast", {
          format: "jpeg",
          quality: 78,
          maxWidth: viewport.width,
          maxHeight: viewport.height,
        });
      },
      async stopFrames() {
        sink = undefined;
        if (!closed) await cdp.send("Page.stopScreencast");
      },
      async input(input) {
        if (sink && inScope()) await deliver(page, input);
      },
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}
