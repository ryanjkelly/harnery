/**
 * Built-in browser TLS/HTTP2 impersonation transport powered by `wreq-js`
 * (Rust `wreq` + BoringSSL via prebuilt N-API binaries).
 *
 * Loaded lazily on first use so CLI startup pays zero cost and minimal
 * environments without the optional `wreq-js` package still install cleanly.
 */

import type { FetchTransport, FetchTransportRequest, FetchTransportResponse } from "./client.ts";

export const DEFAULT_IMPERSONATE_PROFILE = "safari";

const WREQ_PACKAGE = "wreq-js";

export interface WreqResponseLike {
  status: number;
  statusText: string;
  url: string;
  headers: Headers & { getSetCookie?: () => string[] };
  arrayBuffer(): Promise<ArrayBuffer>;
}

export interface WreqModuleLike {
  fetch(
    url: string,
    init?: {
      method?: string;
      headers?: Record<string, string>;
      body?: BodyInit | null;
      browser?: string;
      redirect?: "follow" | "manual" | "error";
      signal?: AbortSignal;
    },
  ): Promise<WreqResponseLike>;
  getProfiles(): string[];
}

export interface ImpersonateTransportOptions {
  /** Override dynamic module loading (for tests). */
  loader?: () => Promise<WreqModuleLike>;
}

let cachedModule: Promise<WreqModuleLike> | null = null;

function defaultLoadWreq(): Promise<WreqModuleLike> {
  if (!cachedModule) {
    cachedModule = (import(WREQ_PACKAGE) as Promise<WreqModuleLike>).catch((err: unknown) => {
      cachedModule = null;
      const detail = err instanceof Error ? err.message : String(err);
      throw new Error(
        `TLS impersonation requires the optional "${WREQ_PACKAGE}" package, which could not be loaded (${detail}). ` +
          `Install it with \`npm install ${WREQ_PACKAGE}\` or \`bun add ${WREQ_PACKAGE}\`.`,
      );
    });
  }
  return cachedModule;
}

function versionTuple(profile: string, family: string): number[] {
  const rest = profile.slice(family.length + 1);
  return rest.split(/[._-]/).map((part) => {
    const n = Number.parseInt(part, 10);
    return Number.isNaN(n) ? -1 : n;
  });
}

function compareVersionTuples(a: number[], b: number[]): number {
  const len = Math.max(a.length, b.length);
  for (let i = 0; i < len; i++) {
    const diff = (a[i] ?? 0) - (b[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

/**
 * Resolve a user-facing profile name (either a browser family like `"safari"`,
 * `"chrome"`, `"firefox"`, `"edge"` or an exact profile like `"safari_26.4"`)
 * against the profiles exposed by `wreq-js`.
 */
export function resolveImpersonateProfile(requested: string, available: readonly string[]): string {
  const normalized = requested.trim().toLowerCase();
  if (!normalized) {
    throw new Error("Impersonation profile cannot be empty.");
  }

  const exact = available.find((p) => p.toLowerCase() === normalized);
  if (exact) return exact;

  // Allow compact shorthand such as `safari26` or `chrome149` -> `safari_26` / `chrome_149`.
  const shorthand = /^([a-z]+)(\d+(?:[._]\d+)*)$/.exec(normalized);
  if (shorthand) {
    const candidate = `${shorthand[1]}_${shorthand[2]}`;
    const match = available.find((p) => p.toLowerCase() === candidate);
    if (match) return match;
  }

  // Family alias (e.g. `safari`, `chrome`, `firefox`, `edge`) -> newest desktop version.
  const desktopMatches = available.filter((p) => {
    const lower = p.toLowerCase();
    if (!lower.startsWith(`${normalized}_`)) return false;
    if (lower.includes("_ios") || lower.includes("_ipad") || lower.includes("_android")) {
      return false;
    }
    return /^\d/.test(lower.slice(normalized.length + 1));
  });
  if (desktopMatches.length > 0) {
    desktopMatches.sort((a, b) =>
      compareVersionTuples(
        versionTuple(a.toLowerCase(), normalized),
        versionTuple(b.toLowerCase(), normalized),
      ),
    );
    const newest = desktopMatches[desktopMatches.length - 1];
    if (newest) return newest;
  }

  const anyPrefix = available.filter((p) => p.toLowerCase().startsWith(`${normalized}_`));
  if (anyPrefix.length > 0) {
    const pick = anyPrefix[anyPrefix.length - 1];
    if (pick) return pick;
  }

  throw new Error(
    `Unknown TLS impersonation profile "${requested}". ` +
      "Use a family name (safari, chrome, firefox, edge) or an exact profile such as safari_26.4 or chrome_149.",
  );
}

/**
 * Create a single-hop `FetchTransport` backed by `wreq-js`.
 * Redirect following, cookie jars, and header policies stay in `fetchWithJar`.
 */
export function createImpersonateTransport(opts: ImpersonateTransportOptions = {}): FetchTransport {
  const load = opts.loader ?? defaultLoadWreq;

  return async (req: FetchTransportRequest): Promise<FetchTransportResponse> => {
    const wreq = await load();
    const profile = resolveImpersonateProfile(
      req.impersonate ?? DEFAULT_IMPERSONATE_PROFILE,
      wreq.getProfiles(),
    );

    const hasHeaders = Object.keys(req.headers).length > 0;
    const response = await wreq.fetch(req.url, {
      method: req.method,
      headers: hasHeaders ? req.headers : undefined,
      body: req.body,
      browser: profile,
      redirect: "manual",
      signal: req.signal,
    });

    const setCookies =
      typeof response.headers.getSetCookie === "function" ? response.headers.getSetCookie() : [];
    const headers: Record<string, string> = {};
    response.headers.forEach((value, key) => {
      const lower = key.toLowerCase();
      if (lower === "set-cookie") return;
      headers[lower] = value;
    });

    const body = new Uint8Array(await response.arrayBuffer());
    return {
      status: response.status,
      statusText: response.statusText,
      url: response.url || req.url,
      headers,
      setCookies,
      body,
    };
  };
}
