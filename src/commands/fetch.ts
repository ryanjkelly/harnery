import { writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import type { Command } from "commander";
import type { EmitContext, HarneryProgramContext } from "../commander.ts";
import { resolveUserAgent } from "../lib/browser/user-agent.js";
import { CookieJar } from "../lib/cookies/index.ts";
import { fetchWithJar } from "../lib/http/index.ts";
import { commandPaceGate } from "../lib/pace/index.ts";

/**
 * `harn fetch`: HTTP request with cookie-jar attach + persist.
 *
 * Default jar is the same one `harn cookies` reads/writes
 * (`~/.cache/harnery/cookies.json`), so cookies set during a `harn browse`
 * session flow naturally to subsequent `harn fetch` calls.
 */

const DEFAULT_STORE = resolve(homedir(), ".cache", "harnery", "cookies.json");

interface FetchOpts {
  method: string;
  header?: string[];
  data?: string;
  output?: string;
  store?: string;
  cookies?: boolean;
  pace?: boolean;
  redirect: string;
  timeout: string;
  impersonate?: boolean;
  impersonateProfile?: string;
  status?: boolean;
  headers?: boolean;
  json?: boolean;
}

export function registerFetchCommand(
  program: Command,
  emit: EmitContext,
  context?: HarneryProgramContext,
): void {
  program
    .command("fetch <url>")
    .description(
      "HTTP GET (or --method) with cookie-jar attach + persist. " +
        "Default jar is ~/.cache/harnery/cookies.json (shared with harn cookies / harn browse).",
    )
    .option("-X, --method <method>", "HTTP method", "GET")
    .option("-H, --header <header...>", "Extra request header (repeatable, format: 'Name: value')")
    .option("-d, --data <body>", "Request body")
    .option("-o, --output <file>", "Write response body to file (default: stdout)")
    .option("--store <path>", `Cookie store path (default ${DEFAULT_STORE})`)
    .option("--no-cookies", "Skip cookie-jar attach + persist")
    .option(
      "--no-pace",
      "Skip the human-pace gap (3 to 9 s) between requests to the same site for this run. " +
        "HARNERY_PACE=off disables it machine-wide; local and private hosts never wait.",
    )
    .option("--redirect <mode>", "Redirect handling: follow | error | manual", "follow")
    .option("--timeout <ms>", "Request timeout in milliseconds", "30000")
    .option(
      "--impersonate",
      "Mimic a browser TLS and HTTP/2 fingerprint (default profile: safari) via the host's configured TLS transport",
    )
    .option(
      "--impersonate-profile <profile>",
      "Browser TLS fingerprint profile to mimic (implies --impersonate; e.g. safari, chrome, firefox)",
    )
    .option("--status", "Print status to stderr")
    .option("--headers", "Print response headers to stderr")
    .option("--json", "Output the full FetchResult (status, headers, body) as JSON")
    .action(async (url: string, opts: FetchOpts) => {
      try {
        await runFetch(url, opts, emit, context);
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        emit.error({ code: "fetch_error", message: msg });
        process.exit(1);
      }
    });
}

async function runFetch(
  url: string,
  opts: FetchOpts,
  emit: EmitContext,
  context: HarneryProgramContext | undefined,
): Promise<void> {
  const impersonateProfile =
    opts.impersonateProfile?.trim() || (opts.impersonate ? "safari" : undefined);
  if (impersonateProfile && !context?.impersonateTransport) {
    throw new Error(
      "--impersonate requires a TLS-impersonating transport, which is not configured for this CLI.",
    );
  }

  const headers: Record<string, string> = {};
  // Skip the synthetic Chrome User-Agent when impersonating a browser TLS
  // profile so the wire User-Agent stays consistent with the TLS/HTTP2
  // fingerprint unless the caller passes an explicit -H User-Agent header.
  if (!impersonateProfile) {
    const ua = resolveUserAgent({ env: process.env.HARNERY_BROWSER_UA });
    if (ua) headers["User-Agent"] = ua;
  }
  for (const h of opts.header ?? []) {
    const idx = h.indexOf(":");
    if (idx < 0) {
      throw new Error(`Bad header (expected 'Name: value'): ${h}`);
    }
    headers[h.slice(0, idx).trim()] = h.slice(idx + 1).trim();
  }

  // Caller headers only: the User-Agent above is ours, not the caller's.
  if (context?.headerPolicy) {
    const host = new URL(url).hostname;
    for (const h of opts.header ?? []) {
      const idx = h.indexOf(":");
      const name = h.slice(0, idx).trim();
      const verdict = context.headerPolicy(host, name, h.slice(idx + 1).trim());
      if (!verdict.allow) throw new Error(verdict.message);
    }
  }

  const jar =
    opts.cookies !== false
      ? new CookieJar({ path: opts.store ?? DEFAULT_STORE, source: "harn-fetch" })
      : null;

  await commandPaceGate(opts.pace !== false, (message) => emit.log(message, "info"))?.before(url);

  const timeoutMs = Number.parseInt(opts.timeout, 10);
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  let result: Awaited<ReturnType<typeof fetchWithJar<"bytes">>>;
  try {
    result = await fetchWithJar(url, {
      method: opts.method,
      headers,
      body: opts.data,
      jar,
      redirect: opts.redirect as RequestRedirect,
      signal: ac.signal,
      extraHeaders: context?.extraHeaders,
      extraCookies: context?.extraCookies,
      responseType: "bytes",
      transport: impersonateProfile ? context?.impersonateTransport : undefined,
      impersonate: impersonateProfile,
    });
  } finally {
    clearTimeout(timer);
  }

  if (opts.json) {
    emit.data({ ...result, body: new TextDecoder().decode(result.body) });
    return;
  }
  if (opts.status) {
    emit.log(`${result.status} ${result.statusText}  ${result.url}`, "info");
  }
  if (opts.headers) {
    for (const [k, v] of Object.entries(result.headers)) {
      emit.log(`${k}: ${v}`, "info");
    }
  }

  if (opts.output) {
    writeFileSync(opts.output, result.body);
    emit.file(opts.output, {
      bytes: result.body.byteLength,
      status: result.status,
      status_text: result.statusText,
    });
  } else {
    // Text destinations decode at the presentation boundary. File output
    // above keeps the response bytes intact regardless of MIME type.
    emit.text(new TextDecoder().decode(result.body));
  }

  if (jar && result.cookiesSaved > 0) {
    emit.log(
      `saved ${result.cookiesSaved} cookie${result.cookiesSaved === 1 ? "" : "s"} to ${jar.path}`,
      "info",
    );
  }
}
