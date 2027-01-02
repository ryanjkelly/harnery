import {
  applyExtraCookies,
  type Cookie,
  type CookieJar,
  domainMatches,
  type ExtraCookies,
  violatesCookiePrefix,
} from "../cookies/index.ts";
import { decodeTextBody } from "./content.ts";

/**
 * Simple cookie-aware HTTP client.
 *
 * Wraps the global `fetch` (Bun's native one) with two extras:
 *   - Attaches a `Cookie:` header from a CookieJar before the request.
 *   - Persists `Set-Cookie` responses back into the same jar.
 *
 * Used by the `fetch` command and other tooling that wants to share session
 * state with `browse`.
 */

export type FetchResponseType = "text" | "bytes";

export interface FetchTransportRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: BodyInit | null;
  signal?: AbortSignal;
  /** False when the caller requested raw representation bytes without decompression. */
  decompress?: boolean;
  /** Optional browser TLS/HTTP2 fingerprint profile name (e.g., "safari", "chrome"). */
  impersonate?: string;
}

export interface FetchTransportResponse {
  status: number;
  statusText: string;
  url: string;
  headers: Record<string, string>;
  /** Individual Set-Cookie header values when preserved separately from `headers`. */
  setCookies?: string[];
  body: Uint8Array;
}

/** Single-hop HTTP transport used in place of `globalThis.fetch` (redirects are still handled by `fetchWithJar`). */
export type FetchTransport = (request: FetchTransportRequest) => Promise<FetchTransportResponse>;

export interface FetchOptions<TResponseType extends FetchResponseType = "text"> {
  /** HTTP method. Default GET. */
  method?: string;
  /** Request body. Strings/Buffers/Streams pass through to fetch directly. */
  body?: BodyInit | null;
  /** Extra headers (merged with auto-added Cookie). */
  headers?: Record<string, string>;
  /**
   * Optional CookieJar. When provided:
   *   - Matching cookies become a Cookie header.
   *   - Set-Cookie response headers are parsed and merged into the jar.
   * Pass `null` (or omit) to disable.
   */
  jar?: CookieJar | null;
  /** Optional override for redirect handling. Default `'follow'`. */
  redirect?: RequestRedirect;
  /** AbortSignal for timeout/cancel control. */
  signal?: AbortSignal;
  /**
   * Optional callback that returns extra headers to attach based on the
   * target URL. Consumers can inject extra HTTP headers per-URL via this
   * callback (e.g., a Cloudflare-bypass header for specific zones).
   * Caller-provided explicit headers always win; auto-attached values
   * only land when the key isn't already set.
   */
  extraHeaders?: (url: string) => Record<string, string>;
  /**
   * Optional callback that returns extra cookies to persist into `jar`
   * before the Cookie header is built. Ignored when no jar is passed
   * (`--no-cookies`). Must stay synchronous.
   */
  extraCookies?: ExtraCookies;
  /** Response body representation. Default `text`; use `bytes` for lossless file output. */
  responseType?: TResponseType;
  /** Optional custom single-hop HTTP transport (for example, a TLS-impersonating client). */
  transport?: FetchTransport;
  /** Browser TLS/HTTP2 fingerprint profile passed through to `transport`. Requires `transport`. */
  impersonate?: string;
}

type FetchBody<TResponseType extends FetchResponseType> = TResponseType extends "bytes"
  ? Uint8Array
  : string;

export interface FetchResult<TBody = string> {
  status: number;
  statusText: string;
  url: string;
  headers: Record<string, string>;
  body: TBody;
  /** Number of cookies persisted back into the jar (0 if no jar passed). */
  cookiesSaved: number;
}

/**
 * Fetch a URL with optional cookie-jar attach + persist.
 *
 * Returns the response body as text by default (callers handle JSON parsing).
 * Pass `responseType: "bytes"` when the caller must preserve the body exactly.
 * Streams aren't supported; this is a CLI helper, not a streaming HTTP
 * client. Use Bun's `fetch` directly for streaming workloads.
 *
 * With `redirect: "follow"` (the default) this client follows redirects
 * itself instead of the runtime's fetch, with or without a jar, so one
 * policy governs every hop:
 *   - Each hop gets its own jar Cookie header (exact-host for host-only
 *     cookies), its own `extraHeaders(url)` call for the hop's URL, and its
 *     own Set-Cookie persistence. A callback that throws stops the chain
 *     before the next request.
 *   - A same-origin hop keeps every caller header.
 *   - A cross-origin hop keeps only the caller headers in
 *     `CROSS_ORIGIN_REDIRECT_HEADERS`; credentials, bypass tokens, and custom
 *     `X-*` headers are dropped for the rest of the chain.
 *   - A cross-origin 307 or 308 on a request that is not GET or HEAD throws
 *     instead of resending the body to the new origin.
 */
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_CLIENT_REDIRECTS = 20;

/** Caller headers that survive a redirect to a different origin (lowercase). */
export const CROSS_ORIGIN_REDIRECT_HEADERS: ReadonlySet<string> = new Set([
  "user-agent",
  "accept",
  "accept-language",
  "range",
]);

export async function fetchWithJar<TResponseType extends FetchResponseType = "text">(
  url: string,
  opts: FetchOptions<TResponseType> = {},
): Promise<FetchResult<FetchBody<TResponseType>>> {
  if ((opts.redirect ?? "follow") !== "follow") return fetchOnce(url, opts);

  let current = url;
  let method = (opts.method ?? "GET").toUpperCase();
  let body = opts.body;
  let headers = opts.headers;
  let cookiesSaved = 0;
  for (let hop = 0; ; hop++) {
    const result = await fetchOnce(current, { ...opts, method, body, headers, redirect: "manual" });
    cookiesSaved += result.cookiesSaved;
    const location = result.headers.location;
    if (!REDIRECT_STATUSES.has(result.status) || !location) return { ...result, cookiesSaved };
    if (hop >= MAX_CLIENT_REDIRECTS) {
      throw new Error(`Too many redirects (more than ${MAX_CLIENT_REDIRECTS}) starting at ${url}`);
    }
    const next = new URL(location, current);
    const crossOrigin = next.origin !== new URL(current).origin;
    if (
      result.status === 303 ||
      ((result.status === 301 || result.status === 302) && method !== "GET" && method !== "HEAD")
    ) {
      method = "GET";
      body = undefined;
    } else if (crossOrigin && method !== "GET" && method !== "HEAD") {
      throw new Error(
        `Refusing to follow a ${result.status} redirect of a ${method} request from ${new URL(current).origin} to ${next.origin}: ` +
          "it would resend the request body to a different origin. Send the request to the new URL directly if that is intended.",
      );
    }
    if (crossOrigin && headers) {
      headers = Object.fromEntries(
        Object.entries(headers).filter(([name]) =>
          CROSS_ORIGIN_REDIRECT_HEADERS.has(name.toLowerCase()),
        ),
      );
    }
    current = next.href;
  }
}

async function fetchOnce<TResponseType extends FetchResponseType = "text">(
  url: string,
  opts: FetchOptions<TResponseType> = {},
): Promise<FetchResult<FetchBody<TResponseType>>> {
  const headers: Record<string, string> = { ...(opts.headers ?? {}) };

  if (opts.jar) {
    applyExtraCookies(url, opts.jar, opts.extraCookies);
    const cookieHeader = opts.jar.header(url);
    if (cookieHeader && !headers.Cookie && !headers.cookie) {
      headers.Cookie = cookieHeader;
    }
  }

  // Caller-provided extraHeaders callback (e.g., for Cloudflare-bypass or
  // custom auth headers). Caller-supplied explicit headers always win.
  if (opts.extraHeaders) {
    for (const [k, v] of Object.entries(opts.extraHeaders(url))) {
      if (!(k in headers) && !(k.toLowerCase() in headers)) headers[k] = v;
    }
  }

  if (opts.impersonate && !opts.transport) {
    throw new Error("impersonate requires a custom fetch transport");
  }

  if (opts.transport) {
    // Impersonation profiles own Accept-Encoding so the wire headers stay
    // consistent with the browser TLS/HTTP2 fingerprint.
    if (
      !opts.impersonate &&
      opts.responseType === "bytes" &&
      !headers["Accept-Encoding"] &&
      !headers["accept-encoding"]
    ) {
      headers["Accept-Encoding"] = "identity";
    }
    const response = await opts.transport({
      url,
      method: opts.method ?? "GET",
      headers,
      body: opts.body,
      signal: opts.signal,
      decompress: !opts.impersonate && opts.responseType === "bytes" ? false : undefined,
      impersonate: opts.impersonate,
    });
    const finalUrl = response.url || url;
    if (opts.redirect === "error" && REDIRECT_STATUSES.has(response.status)) {
      throw new Error(`Unexpected redirect (${response.status}) from ${finalUrl}`);
    }
    let cookiesSaved = 0;
    if (opts.jar) {
      const setCookieHeaders =
        response.setCookies ??
        (response.headers["set-cookie"]
          ? splitSetCookieHeader(response.headers["set-cookie"])
          : []);
      if (setCookieHeaders.length > 0) {
        const responseUrl = new URL(finalUrl);
        const cookies: Cookie[] = setCookieHeaders
          .map((sc) => parseSetCookie(sc, responseUrl))
          .filter((c): c is Cookie => c !== null);
        for (const cookie of cookies) {
          opts.jar.set(cookie);
        }
        cookiesSaved = cookies.length;
      }
    }
    const body =
      opts.responseType === "bytes"
        ? response.body
        : decodeTextBody(response.body, response.headers["content-type"]).text;
    return {
      status: response.status,
      statusText: response.statusText,
      url: finalUrl,
      headers: response.headers,
      body: body as FetchBody<TResponseType>,
      cookiesSaved,
    };
  }

  // Byte mode is a download boundary, so keep the HTTP representation bytes
  // aligned with the response headers. Bun otherwise decompresses the body
  // while retaining Content-Encoding and the encoded Content-Length.
  if (opts.responseType === "bytes" && !headers["Accept-Encoding"] && !headers["accept-encoding"]) {
    headers["Accept-Encoding"] = "identity";
  }
  const fetchInit: RequestInit & { decompress?: boolean } = {
    method: opts.method ?? "GET",
    body: opts.body,
    headers,
    redirect: opts.redirect ?? "follow",
    signal: opts.signal,
  };
  if (opts.responseType === "bytes") fetchInit.decompress = false;

  const response = await fetch(url, fetchInit);

  if (
    opts.responseType === "bytes" &&
    typeof Bun === "undefined" &&
    response.headers.has("content-encoding")
  ) {
    throw new Error(
      "cannot preserve a content-encoded response under the Node fallback; install Bun or request identity encoding",
    );
  }

  let cookiesSaved = 0;
  if (opts.jar) {
    const setCookieHeaders = collectSetCookie(response.headers);
    if (setCookieHeaders.length > 0) {
      const responseUrl = new URL(response.url);
      const cookies: Cookie[] = setCookieHeaders
        .map((sc) => parseSetCookie(sc, responseUrl))
        .filter((c): c is Cookie => c !== null);
      for (const cookie of cookies) {
        opts.jar.set(cookie);
      }
      cookiesSaved = cookies.length;
    }
  }

  const headerObj: Record<string, string> = {};
  response.headers.forEach((value, key) => {
    headerObj[key] = value;
  });

  // Text mode honours the declared charset (header, then HTML meta sniff)
  // instead of Response.text(), which always decodes as UTF-8.
  const bytes = new Uint8Array(await response.arrayBuffer());
  const body =
    opts.responseType === "bytes" ? bytes : decodeTextBody(bytes, headerObj["content-type"]).text;

  return {
    status: response.status,
    statusText: response.statusText,
    url: response.url,
    headers: headerObj,
    body: body as FetchBody<TResponseType>,
    cookiesSaved,
  };
}

// ---------------------------------------------------------------------------
// Set-Cookie parsing
// ---------------------------------------------------------------------------
//
// `fetch` joins multiple Set-Cookie headers with `, ` per the spec, but that
// collides with the comma-separated date format in `Expires=`. We use the
// dual-mode approach: prefer the `getSetCookie()` method when available
// (Node 20+, Bun 1.0+) and fall back to manual splitting otherwise.

function collectSetCookie(headers: Headers): string[] {
  const h = headers as Headers & { getSetCookie?: () => string[] };
  if (typeof h.getSetCookie === "function") {
    return h.getSetCookie();
  }
  const raw = headers.get("set-cookie");
  return raw ? splitSetCookieHeader(raw) : [];
}

export function splitSetCookieHeader(raw: string): string[] {
  // Splits on ", " that precedes a new cookie (heuristic: a token followed
  // by `=`), avoiding date-internal commas like `Expires=Wed, 21 Oct …`.
  const parts: string[] = [];
  let buf = "";
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === ",") {
      const ahead = raw.slice(i + 1).trimStart();
      if (/^[A-Za-z0-9_!#$%&'*+\-.^`|~]+=/.test(ahead)) {
        parts.push(buf.trim());
        buf = "";
        continue;
      }
    }
    buf += ch;
  }
  if (buf.trim()) parts.push(buf.trim());
  return parts;
}

function parseSetCookie(raw: string, responseUrl: URL): Cookie | null {
  const parts = raw.split(";").map((p) => p.trim());
  if (parts.length === 0) return null;

  const first = parts[0];
  if (!first) return null;
  const eq = first.indexOf("=");
  if (eq < 0) return null;
  const name = first.slice(0, eq).trim();
  const value = first.slice(eq + 1).trim();
  if (!name) return null;

  const defaultDomain = responseUrl.hostname;
  const defaultPath = responseUrl.pathname.slice(0, responseUrl.pathname.lastIndexOf("/")) || "/";
  let maxAge: number | undefined;
  const cookie: Cookie = {
    name,
    value,
    domain: defaultDomain,
    path: defaultPath,
    expires: -1,
    httpOnly: false,
    secure: false,
    session: true,
    size: name.length + value.length,
  };

  for (const attr of parts.slice(1)) {
    const lower = attr.toLowerCase();
    if (lower.startsWith("domain=")) {
      const d = attr.slice(7).trim().toLowerCase();
      // A server may only scope a cookie to its own host or a parent domain.
      if (!d || !domainMatches(d, defaultDomain)) return null;
      cookie.domain = d.startsWith(".") ? d : `.${d}`;
    } else if (lower.startsWith("path=")) {
      const path = attr.slice(5).trim();
      cookie.path = path.startsWith("/") ? path : defaultPath;
    } else if (lower.startsWith("expires=")) {
      const ts = Date.parse(attr.slice(8).trim());
      if (!Number.isNaN(ts)) {
        // Nonpositive expiry values denote session cookies in the jar.
        cookie.expires = Math.max(1, Math.floor(ts / 1000));
        cookie.session = false;
      }
    } else if (lower.startsWith("max-age=")) {
      const value = attr.slice(8).trim();
      if (/^-?\d+$/.test(value)) maxAge = Number(value);
    } else if (lower === "secure") {
      cookie.secure = true;
    } else if (lower === "httponly") {
      cookie.httpOnly = true;
    } else if (lower.startsWith("samesite=")) {
      const v = attr.slice(9).trim();
      cookie.sameSite = v.charAt(0).toUpperCase() + v.slice(1).toLowerCase();
    }
  }

  // RFC 6265 gives Max-Age precedence regardless of attribute order.
  if (maxAge !== undefined) {
    cookie.expires =
      maxAge <= 0 ? 1 : Math.min(Number.MAX_SAFE_INTEGER, Math.floor(Date.now() / 1000) + maxAge);
    cookie.session = false;
  }

  // A cookie that breaks its name prefix is dropped, as a browser would.
  if (violatesCookiePrefix(cookie)) return null;

  return cookie;
}
