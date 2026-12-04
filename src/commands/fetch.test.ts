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
} {
  const data: unknown[] = [];
  const files: Array<{ path: string; summary: Record<string, unknown> }> = [];
  const text: string[] = [];
  const logs: Array<{ msg: string; level?: string }> = [];
  return {
    data,
    files,
    text,
    logs,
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
      setExitCode: () => {},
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
      ["fetch", "https://example.com/file", "--no-cookies", "--output", output],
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
      ["fetch", "https://example.com/empty", "--no-cookies", "--output", output],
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
      ["fetch", "https://example.com/text", "--no-cookies"],
      { from: "user" },
    );
    expect(stdout.text).toEqual(["café"]);

    const json = captureEmit();
    await createHarneryProgram({ emit: json.emit }).parseAsync(
      ["fetch", "https://example.com/text", "--no-cookies", "--json"],
      { from: "user" },
    );
    expect(json.data).toHaveLength(1);
    expect(json.data[0]).toMatchObject({ body: "café", status: 200 });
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
