import { writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { brotliDecompressSync, gunzipSync, inflateSync } from "node:zlib";
import type { Command } from "commander";
import type { EmitContext, HarneryProgramContext } from "../commander.ts";
import { resolveUserAgent } from "../lib/browser/user-agent.js";
import { CookieJar } from "../lib/cookies/index.ts";
import {
  assessBlockedResponse,
  type BlockedResponse,
  createImpersonateTransport,
  DEFAULT_IMPERSONATE_PROFILE,
  decodeTextBody,
  detectBinaryContent,
  fetchWithJar,
} from "../lib/http/index.ts";
import { commandPaceGate } from "../lib/pace/index.ts";
import { printableHeaders } from "../lib/printable-headers.ts";
import {
  assessSparseScriptedHtml,
  extractQueryHighlights,
  htmlToMarkdown,
} from "../lib/readability/index.ts";

/**
 * `harn fetch`: HTTP request with cookie-jar attach + persist.
 *
 * Default jar is the same one `harn cookies` reads/writes
 * (`~/.cache/harnery/cookies.json`), so cookies set during a `harn browse`
 * session flow naturally to subsequent `harn fetch` calls.
 */

const DEFAULT_STORE = resolve(homedir(), ".cache", "harnery", "cookies.json");

/** A refusal with a stable error code and a next-step hint. */
class FetchRefusal extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly hint?: string,
  ) {
    super(message);
  }
}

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
  read?: boolean;
  selector?: string;
  query?: string;
  maxChars?: string;
  status?: boolean;
  headers?: boolean;
  json?: boolean;
}

export function registerFetchCommand(
  program: Command,
  emit: EmitContext,
  context?: HarneryProgramContext,
  binName = "harn",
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
      `Mimic a browser TLS and HTTP/2 fingerprint (default profile: ${DEFAULT_IMPERSONATE_PROFILE})`,
    )
    .option(
      "--impersonate-profile <profile>",
      "Browser TLS fingerprint profile to mimic (implies --impersonate; e.g. safari, chrome, firefox, edge)",
    )
    .option(
      "--read",
      "Extract HTML response to clean markdown and flag scripted pages that appear to need browser rendering. " +
        "Fails (exit 1) on binary bodies (PDF, office files, images, archives), bot challenges, and HTTP 4xx/5xx; " +
        "--json still prints the response with a `blocked` field.",
    )
    .option("--selector <css>", "CSS selector for --read extraction (bypasses Readability)")
    .option(
      "--query <terms>",
      "With --read, return only the passages most relevant to these query terms within --max-chars (default 4000)",
    )
    .option(
      "--max-chars <n>",
      "Character budget for --read (0 = disable; defaults to 100000, or 4000 with --query)",
    )
    .option("--status", "Print status to stderr")
    .option("--headers", "Print response headers to stderr (cookie values and credentials masked)")
    .option(
      "--json",
      "Output the full FetchResult (status, headers, body) as JSON (same header masking)",
    )
    .action(async (url: string, opts: FetchOpts) => {
      try {
        await runFetch(url, opts, emit, context, binName);
      } catch (err: unknown) {
        if (err instanceof FetchRefusal) {
          emit.error({
            code: err.code,
            message: err.message,
            ...(err.hint ? { hint: err.hint } : {}),
          });
          process.exit(1);
        }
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
  binName: string,
): Promise<void> {
  if (opts.read && opts.output) {
    throw new Error("--read cannot be combined with --output; omit --output or use --json.");
  }
  if (opts.selector && !opts.read) {
    throw new Error("--selector requires --read.");
  }
  if (opts.query && !opts.read) {
    throw new Error("--query requires --read.");
  }
  if (opts.maxChars !== undefined && !opts.read) {
    throw new Error("--max-chars requires --read.");
  }
  const impersonateProfile =
    opts.impersonateProfile?.trim() || (opts.impersonate ? DEFAULT_IMPERSONATE_PROFILE : undefined);
  const transport = impersonateProfile
    ? (context?.impersonateTransport ?? createImpersonateTransport())
    : undefined;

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
      // The text may be a credential typed without its colon, so never echo it.
      throw new Error("Bad header (expected 'Name: value'); its text is not shown.");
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
      transport,
      impersonate: impersonateProfile,
    });
  } finally {
    clearTimeout(timer);
  }

  if (opts.read) {
    const pageUrl = result.url || url;
    const contentType = result.headers["content-type"] ?? "";
    const bytes = decodeContentEncoding(result.body, result.headers["content-encoding"]);
    const binary = detectBinaryContent(bytes, contentType);
    if (binary) {
      const why =
        binary.evidence === "magic" ? "by its leading bytes" : `Content-Type: ${contentType}`;
      throw new FetchRefusal(
        "binary_content",
        `${pageUrl} returned a ${binary.kind} (${why}); --read converts only HTML and text.`,
        `Save the file with \`${binName} fetch ${pageUrl} -o file.${binary.extension}\` and open it with a tool for that format.`,
      );
    }
    const rawText = decodeTextBody(bytes, contentType).text;
    const normalizedType = contentType.toLowerCase();
    const isHtml =
      !normalizedType ||
      normalizedType.includes("text/html") ||
      normalizedType.includes("application/xhtml+xml");
    const blocked = assessBlockedResponse({
      status: result.status,
      headers: result.headers,
      body: isHtml ? rawText : "",
    });
    const blockedHint = blocked ? blockedNextStep(blocked, pageUrl, binName) : undefined;
    if (blocked && !opts.json) {
      if (opts.status) emit.log(`${result.status} ${result.statusText}  ${result.url}`, "info");
      if (opts.headers) {
        for (const [k, v] of Object.entries(printableHeaders(result.headers)))
          emit.log(`${k}: ${v}`, "info");
      }
      throw new FetchRefusal(
        blocked.kind === "bot-challenge" ? "fetch_blocked" : "fetch_http_error",
        `${blocked.reason}; the body was not printed as page content (${pageUrl}).`,
        blockedHint,
      );
    }

    let bodyOut = rawText;
    let title: string | null = null;
    let sparseScripted = false;
    let escalationHint: string | undefined;

    if (isHtml && rawText.trim()) {
      const query = opts.query?.trim();
      const maxChars =
        opts.maxChars !== undefined ? Number.parseInt(opts.maxChars, 10) : query ? 4_000 : 100_000;
      try {
        // Extract full markdown first so sparse-scripted assessment measures the
        // page itself rather than a narrow --query excerpt.
        const md = await htmlToMarkdown(rawText, {
          url: pageUrl,
          selector: opts.selector,
          maxChars: query ? 0 : maxChars,
        });
        bodyOut = query ? extractQueryHighlights(md.output, query, maxChars).output : md.output;
        title = md.title;
        const assessment = assessSparseScriptedHtml(rawText, md.output);
        sparseScripted = assessment.sparseScripted;
        if (sparseScripted) {
          escalationHint =
            `Page has scripts with little extracted text (${assessment.extractedChars} chars, ${assessment.pageLinks} links) and likely needs JavaScript rendering; ` +
            `retry with \`${binName} webview ${pageUrl}\` or \`${binName} browse ${pageUrl} --html | ${binName} read -\`.`;
        }
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        if (!opts.selector && /no main content/i.test(msg) && /<script\b/i.test(rawText)) {
          const assessment = assessSparseScriptedHtml(rawText, "");
          bodyOut = "";
          title = null;
          sparseScripted = true;
          escalationHint =
            `Page has scripts and no extractable main content (${assessment.pageLinks} links) and likely needs JavaScript rendering; ` +
            `retry with \`${binName} webview ${pageUrl}\` or \`${binName} browse ${pageUrl} --html | ${binName} read -\`.`;
        } else if (blocked) {
          // --json on a blocked page: keep the raw body for inspection.
          bodyOut = rawText;
        } else {
          throw err;
        }
      }
    }

    if (opts.json) {
      emit.data({
        ...result,
        headers: printableHeaders(result.headers),
        body: bodyOut,
        title,
        sparseScripted,
        ...(escalationHint ? { escalationHint } : {}),
        ...(blocked ? { blocked: { ...blocked, hint: blockedHint } } : {}),
      });
      if (blocked) emit.setExitCode(1);
      return;
    }
    if (opts.status) {
      emit.log(`${result.status} ${result.statusText}  ${result.url}`, "info");
    }
    if (opts.headers) {
      for (const [k, v] of Object.entries(printableHeaders(result.headers))) {
        emit.log(`${k}: ${v}`, "info");
      }
    }
    emit.text(bodyOut);
    if (escalationHint) {
      emit.log(escalationHint, "warn");
    }
    if (jar && result.cookiesSaved > 0) {
      emit.log(
        `saved ${result.cookiesSaved} cookie${result.cookiesSaved === 1 ? "" : "s"} to ${jar.path}`,
        "info",
      );
    }
    return;
  }

  if (opts.json) {
    emit.data({
      ...result,
      headers: printableHeaders(result.headers),
      body: decodeTextBody(result.body, result.headers["content-type"]).text,
    });
    return;
  }
  if (opts.status) {
    emit.log(`${result.status} ${result.statusText}  ${result.url}`, "info");
  }
  if (opts.headers) {
    for (const [k, v] of Object.entries(printableHeaders(result.headers))) {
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
    emit.text(decodeTextBody(result.body, result.headers["content-type"]).text);
  }

  if (jar && result.cookiesSaved > 0) {
    emit.log(
      `saved ${result.cookiesSaved} cookie${result.cookiesSaved === 1 ? "" : "s"} to ${jar.path}`,
      "info",
    );
  }
}

/** Next step for a blocked --read response. Never escalates on its own. */
function blockedNextStep(blocked: BlockedResponse, pageUrl: string, binName: string): string {
  const inspect = `add --json to inspect the status and body`;
  switch (blocked.kind) {
    case "bot-challenge":
      return (
        `The page needs a real browser; retry with \`${binName} browse ${pageUrl}\` ` +
        `or \`${binName} browse ${pageUrl} --html | ${binName} read -\`.`
      );
    case "auth":
      return (
        `If the page needs a signed-in session, sign in with \`${binName} browse --login ${pageUrl}\` ` +
        `so cookies reach the shared jar, then retry; or ${inspect}.`
      );
    case "rate-limit":
      return `Wait before retrying this site; ${inspect}.`;
    case "not-found":
      return `Check the URL; ${inspect}.`;
    case "server-error":
      return `Retry later; ${inspect}.`;
    default:
      return `Check the request; ${inspect}.`;
  }
}

/**
 * Byte-mode fetches ask for identity encoding, but a server may compress
 * anyway. Undo gzip, deflate, or brotli so --read sees the document; any
 * other encoding, or a body that fails to decompress, passes through as is.
 */
function decodeContentEncoding(body: Uint8Array, encoding: string | undefined): Uint8Array {
  const enc = (encoding ?? "").trim().toLowerCase();
  if (!enc || enc === "identity" || body.byteLength === 0) return body;
  try {
    if (enc === "gzip" || enc === "x-gzip") return new Uint8Array(gunzipSync(body));
    if (enc === "deflate") return new Uint8Array(inflateSync(body));
    if (enc === "br") return new Uint8Array(brotliDecompressSync(body));
  } catch {
    return body;
  }
  return body;
}
