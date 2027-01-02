import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeDir } from "../../tests/helpers/remove-dir.ts";
import { createHarneryProgram, type EmitContext } from "../commander.ts";

const realFetch = globalThis.fetch;
const roots: string[] = [];

afterEach(() => {
  globalThis.fetch = realFetch;
  for (const root of roots.splice(0)) removeDir(root);
});

function captureEmit(): {
  emit: EmitContext;
  data: unknown[];
  files: Array<{ path: string; summary: Record<string, unknown> }>;
  text: string[];
  logs: Array<{ msg: string; level?: string }>;
  exitCodes: number[];
} {
  const data: unknown[] = [];
  const files: Array<{ path: string; summary: Record<string, unknown> }> = [];
  const text: string[] = [];
  const logs: Array<{ msg: string; level?: string }> = [];
  const exitCodes: number[] = [];
  return {
    data,
    files,
    text,
    logs,
    exitCodes,
    emit: {
      config: () => {},
      data: (payload) => data.push(payload),
      rows: () => {},
      text: (value) => text.push(value),
      file: (path, summary) => files.push({ path, summary }),
      error: (error) => {
        throw error;
      },
      log: (msg, level) => logs.push({ msg, level }),
      setExitCode: (n) => exitCodes.push(n),
    },
  };
}

describe("fetch command response bodies", () => {
  test("writes --output byte for byte and reports the real byte count", async () => {
    const root = mkdtempSync(join(tmpdir(), "harnery-fetch-command-"));
    roots.push(root);
    const output = join(root, "download.bin");
    const payload = Uint8Array.from([0x00, 0x7f, 0x80, 0xfe, 0xff]);
    globalThis.fetch = (async () =>
      new Response(payload, {
        headers: { "content-type": "text/plain" },
        statusText: "OK",
      })) as unknown as typeof fetch;
    const captured = captureEmit();

    await createHarneryProgram({ emit: captured.emit }).parseAsync(
      ["fetch", "https://example.com/file", "--no-cookies", "--no-pace", "--output", output],
      { from: "user" },
    );

    expect(new Uint8Array(readFileSync(output))).toEqual(payload);
    expect(captured.files).toEqual([
      {
        path: output,
        summary: { bytes: payload.byteLength, status: 200, status_text: "OK" },
      },
    ]);
  });

  test("creates an empty --output file for an empty response", async () => {
    const root = mkdtempSync(join(tmpdir(), "harnery-fetch-command-"));
    roots.push(root);
    const output = join(root, "empty.bin");
    globalThis.fetch = (async () => new Response(null)) as unknown as typeof fetch;
    const captured = captureEmit();

    await createHarneryProgram({ emit: captured.emit }).parseAsync(
      ["fetch", "https://example.com/empty", "--no-cookies", "--no-pace", "--output", output],
      { from: "user" },
    );

    expect(readFileSync(output).byteLength).toBe(0);
    expect(captured.files[0]?.summary).toMatchObject({ bytes: 0, status: 200 });
  });

  test("keeps stdout and --json bodies as UTF-8 text", async () => {
    const payload = new TextEncoder().encode("café");
    globalThis.fetch = (async () => new Response(payload)) as unknown as typeof fetch;

    const stdout = captureEmit();
    await createHarneryProgram({ emit: stdout.emit }).parseAsync(
      ["fetch", "https://example.com/text", "--no-cookies", "--no-pace"],
      { from: "user" },
    );
    expect(stdout.text).toEqual(["café"]);

    const json = captureEmit();
    await createHarneryProgram({ emit: json.emit }).parseAsync(
      ["fetch", "https://example.com/text", "--no-cookies", "--json", "--no-pace"],
      { from: "user" },
    );
    expect(json.data).toHaveLength(1);
    expect(json.data[0]).toMatchObject({ body: "café", status: 200 });
  });
});

describe("fetch command printed headers", () => {
  const SECRET = "s3cr3t-session-value";
  const JWT = `${"eyJ"}hbGciOiJIUzI1NiJ9.${"eyJ"}zdWIiOiJ0ZXN0In0.c2lnbmF0dXJl`;
  const respond = (contentType = "text/plain") => {
    globalThis.fetch = (async () => {
      const headers = new Headers({
        "content-type": contentType,
        authorization: `Bearer ${SECRET}`,
        "x-auth-token": SECRET,
        "x-csrf-token": "csrf-visible",
        location: `https://example.com/next?t=${JWT}`,
      });
      headers.append(
        "set-cookie",
        `__Host-session=${JWT}; Path=/; Expires=Wed, 21 Oct 2037 07:28:00 GMT; Secure; HttpOnly`,
      );
      headers.append("set-cookie", `refresh=${SECRET}; Path=/; Secure`);
      const response = new Response(
        `<!doctype html><html><head><title>Title</title></head><body><article><h1>Title</h1><p>page body ${"with enough ordinary prose to read. ".repeat(20)}</p></article></body></html>`,
        { headers },
      );
      Object.defineProperty(response, "url", { value: "https://example.com/" });
      return response;
    }) as unknown as typeof fetch;
  };
  const run = async (...args: string[]) => {
    const captured = captureEmit();
    await createHarneryProgram({ emit: captured.emit }).parseAsync(
      ["fetch", "https://example.com/", "--no-pace", ...args],
      { from: "user" },
    );
    return captured;
  };

  for (const args of [["--headers"], ["--json"], ["--headers", "--read"], ["--json", "--read"]]) {
    test(`${args.join(" ")} masks credentials and keeps cookie names`, async () => {
      respond(args.includes("--read") ? "text/html" : undefined);
      const captured = await run("--no-cookies", "--redirect", "manual", ...args);
      const printed = JSON.stringify([captured.data, captured.logs, captured.text]);
      expect(printed).not.toContain(SECRET);
      expect(printed).not.toContain(JWT);
      expect(printed).toContain("refresh=‹redacted›; Path=/; Secure");
      expect(printed).toContain("Bearer ‹redacted›");
      expect(printed).toContain("csrf-visible");
      expect(printed).toContain("page body");
    });
  }

  test("--store still saves the real cookie values", async () => {
    const root = mkdtempSync(join(tmpdir(), "harnery-fetch-command-"));
    roots.push(root);
    const store = join(root, "jar.json");
    respond();
    const captured = await run("--store", store, "--json", "--redirect", "manual");
    expect(JSON.stringify(captured.data)).not.toContain(SECRET);
    const saved = readFileSync(store, "utf8");
    expect(saved).toContain(SECRET);
    expect(saved).toContain(JWT);
  });

  test("a malformed --header is not echoed in the error", async () => {
    const failure = run("--no-cookies", "-H", `Authorization Bearer ${SECRET}`).then(
      () => "no error",
      (error: unknown) => JSON.stringify(error) + String(error),
    );
    const text = await failure;
    expect(text).toContain("Bad header");
    expect(text).not.toContain(SECRET);
  });
});

describe("fetch command header policy", () => {
  test("a refused caller header stops the run before any request", async () => {
    let called = false;
    globalThis.fetch = (async () => {
      called = true;
      return new Response("sent");
    }) as unknown as typeof fetch;
    const seen: Array<[string, string, string]> = [];
    const captured = captureEmit();
    await expect(
      createHarneryProgram({
        emit: captured.emit,
        context: {
          headerPolicy: (host, name, value) => {
            seen.push([host, name, value]);
            return name === "X-Secret"
              ? { allow: false, message: `refused ${name} to ${host}` }
              : { allow: true };
          },
        },
      }).parseAsync(
        [
          "fetch",
          "https://unlisted.example/path",
          "--no-cookies",
          "--no-pace",
          "-H",
          "Accept: text/html",
          "X-Secret: synthetic-value",
        ],
        { from: "user" },
      ),
    ).rejects.toMatchObject({
      code: "fetch_error",
      message: "refused X-Secret to unlisted.example",
    });
    expect(called).toBe(false);
    expect(seen).toEqual([
      ["unlisted.example", "Accept", "text/html"],
      ["unlisted.example", "X-Secret", "synthetic-value"],
    ]);
  });

  test("allowed headers are sent and the default User-Agent is never checked", async () => {
    let sent: Headers | undefined;
    globalThis.fetch = (async (_url: string, init?: RequestInit) => {
      sent = new Headers(init?.headers);
      return new Response("ok");
    }) as unknown as typeof fetch;
    const names: string[] = [];
    const captured = captureEmit();
    await createHarneryProgram({
      emit: captured.emit,
      context: {
        headerPolicy: (_host, name) => {
          names.push(name);
          return { allow: true };
        },
      },
    }).parseAsync(
      ["fetch", "https://vendor.example/", "--no-cookies", "--no-pace", "-H", "X-Custom: 1"],
      { from: "user" },
    );
    expect(names).toEqual(["X-Custom"]);
    expect(sent?.get("x-custom")).toBe("1");
    expect(captured.text).toEqual(["ok"]);
  });
});

describe("fetch command --impersonate", () => {
  test("works standalone through the built-in wreq-js transport when no host override is set", async () => {
    let receivedUa: string | null = null;
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        receivedUa = req.headers.get("user-agent");
        return new Response("native-wreq-ok");
      },
    });
    const captured = captureEmit();
    try {
      await createHarneryProgram({ emit: captured.emit }).parseAsync(
        ["fetch", `${server.url}probe`, "--impersonate", "--no-cookies", "--no-pace"],
        { from: "user" },
      );
      expect(captured.text).toEqual(["native-wreq-ok"]);
      expect(receivedUa ?? "").toContain("Safari/");
    } finally {
      server.stop(true);
    }
  });

  test("uses context.impersonateTransport with safari default, omits synthetic UA, and accepts flag before URL", async () => {
    const calls: Array<{
      url: string;
      impersonate?: string;
      headers: Record<string, string>;
    }> = [];
    const captured = captureEmit();
    await createHarneryProgram({
      emit: captured.emit,
      context: {
        impersonateTransport: async (req) => {
          calls.push({ url: req.url, impersonate: req.impersonate, headers: { ...req.headers } });
          return {
            status: 200,
            statusText: "OK",
            url: req.url,
            headers: { "content-type": "text/plain" },
            body: new TextEncoder().encode("safari-ok"),
          };
        },
      },
    }).parseAsync(
      ["fetch", "--impersonate", "https://example.com/page", "--no-cookies", "--no-pace"],
      { from: "user" },
    );

    expect(captured.text).toEqual(["safari-ok"]);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.impersonate).toBe("safari");
    expect(calls[0]?.headers["User-Agent"]).toBeUndefined();
  });

  test("--impersonate-profile overrides the profile and still enforces headerPolicy", async () => {
    const calls: Array<{ impersonate?: string; headers: Record<string, string> }> = [];
    const captured = captureEmit();
    await createHarneryProgram({
      emit: captured.emit,
      context: {
        headerPolicy: (_host, name) =>
          name === "X-Blocked" ? { allow: false, message: "blocked" } : { allow: true },
        impersonateTransport: async (req) => {
          calls.push({ impersonate: req.impersonate, headers: { ...req.headers } });
          return {
            status: 200,
            statusText: "OK",
            url: req.url,
            headers: {},
            body: new TextEncoder().encode("chrome-ok"),
          };
        },
      },
    }).parseAsync(
      [
        "fetch",
        "https://example.com/page",
        "--impersonate-profile",
        "chrome",
        "-H",
        "Accept-Language: en-US",
        "--no-cookies",
        "--no-pace",
      ],
      { from: "user" },
    );

    expect(captured.text).toEqual(["chrome-ok"]);
    expect(calls[0]?.impersonate).toBe("chrome");
    expect(calls[0]?.headers["Accept-Language"]).toBe("en-US");
  });
});

describe("fetch command --read and sparseScripted escalation", () => {
  test("--read converts HTML to markdown and does not flag rich articles", async () => {
    const html = `<!doctype html><html><head><title>Article Title</title></head><body>
<article>
  <h1>Article Title</h1>
  <p>${"This is a real server-rendered paragraph with plenty of readable content. ".repeat(20)}</p>
</article>
<script>console.log("analytics")</script>
</body></html>`;
    globalThis.fetch = (async () =>
      new Response(html, {
        headers: { "content-type": "text/html; charset=utf-8" },
      })) as unknown as typeof fetch;

    const captured = captureEmit();
    await createHarneryProgram({ binName: "mycli", emit: captured.emit }).parseAsync(
      ["fetch", "https://example.com/article", "--read", "--no-cookies", "--no-pace", "--json"],
      { from: "user" },
    );

    expect(captured.data).toHaveLength(1);
    expect(captured.data[0]).toMatchObject({
      status: 200,
      title: "Article Title",
      sparseScripted: false,
    });
    const payload = captured.data[0] as { body: string; escalationHint?: string };
    expect(payload.body).toContain("real server-rendered paragraph");
    expect(payload.escalationHint).toBeUndefined();
  });

  test("--read --query extracts relevant passages without falsely flagging sparseScripted", async () => {
    const html = `<!doctype html><html><head><title>Pricing Guide</title></head><body>
<article>
  <h1>Pricing Guide</h1>
  <p>${"General product overview text unrelated to billing details. ".repeat(25)}</p>
  <h2>Billing</h2>
  <p>Enterprise seats cost $49 per month with annual invoicing.</p>
</article>
<script>console.log("ok")</script>
</body></html>`;
    globalThis.fetch = (async () =>
      new Response(html, { headers: { "content-type": "text/html" } })) as unknown as typeof fetch;

    const captured = captureEmit();
    await createHarneryProgram({ emit: captured.emit }).parseAsync(
      [
        "fetch",
        "https://example.com/pricing",
        "--read",
        "--query",
        "annual invoicing $49",
        "--max-chars",
        "300",
        "--no-cookies",
        "--no-pace",
        "--json",
      ],
      { from: "user" },
    );
    expect(captured.data).toHaveLength(1);
    const payload = captured.data[0] as { sparseScripted?: boolean; body?: unknown };
    expect(payload.sparseScripted).toBe(false);
    expect(typeof payload.body).toBe("string");
    expect(payload.body as string).toContain("$49 per month");
    expect(payload.body as string).not.toContain("General product overview");
  });

  test("--read flags a client-side SPA shell and emits a bin-aware browser escalation hint", async () => {
    const spa = `<!doctype html><html><body><div id="root"></div><script src="/bundle.js"></script></body></html>`;
    globalThis.fetch = (async () =>
      new Response(spa, { headers: { "content-type": "text/html" } })) as unknown as typeof fetch;

    const jsonOut = captureEmit();
    await createHarneryProgram({ binName: "mycli", emit: jsonOut.emit }).parseAsync(
      ["fetch", "https://spa.example/app", "--read", "--no-cookies", "--no-pace", "--json"],
      { from: "user" },
    );
    expect(jsonOut.data[0]).toMatchObject({
      sparseScripted: true,
      body: "",
      escalationHint: expect.stringContaining("mycli webview https://spa.example/app"),
    });

    const textOut = captureEmit();
    await createHarneryProgram({ binName: "mycli", emit: textOut.emit }).parseAsync(
      ["fetch", "https://spa.example/app", "--read", "--no-cookies", "--no-pace"],
      { from: "user" },
    );
    expect(textOut.logs.some((l) => l.level === "warn" && l.msg.includes("mycli browse"))).toBe(
      true,
    );
  });

  test("rejects --selector without --read and --read with --output", async () => {
    const captured = captureEmit();
    await expect(
      createHarneryProgram({ emit: captured.emit }).parseAsync(
        ["fetch", "https://example.com/", "--selector", "main", "--no-cookies", "--no-pace"],
        { from: "user" },
      ),
    ).rejects.toMatchObject({ code: "fetch_error", message: expect.stringContaining("--read") });

    await expect(
      createHarneryProgram({ emit: captured.emit }).parseAsync(
        [
          "fetch",
          "https://example.com/",
          "--read",
          "--output",
          "/tmp/out.md",
          "--no-cookies",
          "--no-pace",
        ],
        { from: "user" },
      ),
    ).rejects.toMatchObject({ code: "fetch_error", message: expect.stringContaining("--output") });
  });
});

describe("fetch command --read refusals and decoding", () => {
  const run = (emit: EmitContext, args: string[]) =>
    createHarneryProgram({ binName: "mycli", emit }).parseAsync(
      ["fetch", ...args, "--read", "--no-cookies", "--no-pace"],
      { from: "user" },
    );

  test("refuses a PDF body with a save-to-file hint and prints nothing", async () => {
    globalThis.fetch = (async () =>
      new Response(new TextEncoder().encode("%PDF-1.7\n%\xe2\xe3\n1 0 obj"), {
        headers: { "content-type": "application/pdf" },
      })) as unknown as typeof fetch;
    const captured = captureEmit();
    await expect(run(captured.emit, ["https://example.com/report.pdf"])).rejects.toMatchObject({
      code: "binary_content",
      message: expect.stringContaining("PDF document"),
      hint: expect.stringContaining("mycli fetch https://example.com/report.pdf -o file.pdf"),
    });
    expect(captured.text).toEqual([]);
  });

  test("refuses a ZIP-based office file even when mislabeled as HTML", async () => {
    globalThis.fetch = (async () =>
      new Response(Uint8Array.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x06, 0x00]), {
        headers: { "content-type": "text/html" },
      })) as unknown as typeof fetch;
    const captured = captureEmit();
    await expect(run(captured.emit, ["https://example.com/sheet"])).rejects.toMatchObject({
      code: "binary_content",
    });
  });

  test("passes JSON and plain text through unchanged", async () => {
    globalThis.fetch = (async () =>
      new Response('{"ok":true}', {
        headers: { "content-type": "application/json" },
      })) as unknown as typeof fetch;
    const captured = captureEmit();
    await run(captured.emit, ["https://example.com/api"]);
    expect(captured.text).toEqual(['{"ok":true}']);
  });

  test("refuses a bot challenge page and names the browse command", async () => {
    globalThis.fetch = (async () =>
      new Response(
        "<html><head><title>Just a moment...</title></head><body><script src='/cdn-cgi/challenge-platform/h/b/orchestrate/jsch/v1'></script></body></html>",
        { status: 403, headers: { "content-type": "text/html", "cf-mitigated": "challenge" } },
      )) as unknown as typeof fetch;
    const captured = captureEmit();
    await expect(run(captured.emit, ["https://example.com/guarded"])).rejects.toMatchObject({
      code: "fetch_blocked",
      message: expect.stringContaining("bot challenge"),
      hint: expect.stringContaining("mycli browse https://example.com/guarded"),
    });
    expect(captured.text).toEqual([]);
  });

  test("fails on HTTP errors in text mode; --json keeps the status and body with exit code 1", async () => {
    const html =
      "<html><head><title>Not found</title></head><body><article><h1>Not found</h1><p>" +
      "That page moved or never existed. ".repeat(20) +
      "</p></article></body></html>";
    globalThis.fetch = (async () =>
      new Response(html, {
        status: 404,
        statusText: "Not Found",
        headers: { "content-type": "text/html" },
      })) as unknown as typeof fetch;

    const textOut = captureEmit();
    await expect(run(textOut.emit, ["https://example.com/gone"])).rejects.toMatchObject({
      code: "fetch_http_error",
      message: expect.stringContaining("HTTP 404"),
    });
    expect(textOut.text).toEqual([]);

    const jsonOut = captureEmit();
    await run(jsonOut.emit, ["https://example.com/gone", "--json"]);
    expect(jsonOut.data[0]).toMatchObject({
      status: 404,
      blocked: { kind: "not-found", status: 404 },
    });
    expect((jsonOut.data[0] as { body: string }).body).toContain("never existed");
    expect(jsonOut.exitCodes).toEqual([1]);
  });

  test("429 names the Retry-After value", async () => {
    globalThis.fetch = (async () =>
      new Response("slow down", {
        status: 429,
        headers: { "content-type": "text/plain", "retry-after": "60" },
      })) as unknown as typeof fetch;
    const captured = captureEmit();
    await expect(run(captured.emit, ["https://example.com/busy"])).rejects.toMatchObject({
      code: "fetch_http_error",
      message: expect.stringContaining("Retry-After: 60"),
    });
  });

  test("decodes a windows-1252 page declared only in <meta charset>", async () => {
    const before = new TextEncoder().encode(
      `<html><head><meta charset="windows-1252"><title>Menu</title></head><body><article><h1>Menu</h1><p>${"Fresh bread and soup every day of the week. ".repeat(12)}Caf`,
    );
    const after = new TextEncoder().encode(" au lait</p></article></body></html>");
    const body = new Uint8Array([...before, 0xe9, ...after]);
    globalThis.fetch = (async () =>
      new Response(body, { headers: { "content-type": "text/html" } })) as unknown as typeof fetch;
    const captured = captureEmit();
    await run(captured.emit, ["https://example.com/menu"]);
    expect(captured.text.join("")).toContain("Caf\u00e9 au lait");
  });
});
