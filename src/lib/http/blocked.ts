/**
 * Classify an HTTP response that a reader should not treat as page content:
 * a bot or anti-automation challenge, or an HTTP error status.
 *
 * Generic signals only (header markers, challenge titles, challenge script
 * paths). A blocked response is evidence about that request, not proof that
 * the page itself is down.
 */

export type BlockedKind =
  | "bot-challenge"
  | "auth"
  | "rate-limit"
  | "not-found"
  | "client-error"
  | "server-error";

export interface BlockedResponse {
  kind: BlockedKind;
  status: number;
  /** One-line plain description, without a retry suggestion. */
  reason: string;
}

const CHALLENGE_TITLES = [
  /^just a moment(?:\.{3}|…)?$/i,
  /^attention required!?.*$/i,
  /^please wait\b.*\bverif/i,
  /^(?:checking|verifying) (?:your browser|you are human|you are not a robot)/i,
  /^access denied$/i,
  /^ddos-guard$/i,
];

const CHALLENGE_BODY_MARKERS = [
  /\/cdn-cgi\/challenge-platform\//i,
  /\bcf[-_]chl[-_]/i,
  /\bchallenges\.cloudflare\.com\b/i,
  /\b_incapsula_resource\b/i,
  /\bcaptcha-delivery\.com\b/i,
  /\bperimeterx\b|\b_pxcaptcha\b/i,
  /<noscript>[^<]*enable javascript and cookies to continue/i,
];

function htmlTitle(html: string): string {
  const match = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  return (match?.[1] ?? "").replace(/\s+/g, " ").trim();
}

/** Lower-cased header lookup over a plain header record. */
function header(headers: Record<string, string>, name: string): string {
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === name) return v;
  }
  return "";
}

/**
 * Return a classification when the response is a challenge page or an HTTP
 * error (status 400 and above), else `null`. Challenge detection runs on every
 * status, since some challenges answer 200 and others 403 or 503.
 */
export function assessBlockedResponse(input: {
  status: number;
  headers: Record<string, string>;
  body: string;
}): BlockedResponse | null {
  const { status, headers, body } = input;
  const mitigated = header(headers, "cf-mitigated").toLowerCase();
  const title = htmlTitle(body.slice(0, 64_000));
  const titleHit = title && CHALLENGE_TITLES.some((re) => re.test(title));
  const markerHit = CHALLENGE_BODY_MARKERS.some((re) => re.test(body.slice(0, 200_000)));
  if (
    mitigated === "challenge" ||
    titleHit ||
    (markerHit && (status >= 400 || body.length < 30_000))
  ) {
    const signal =
      mitigated === "challenge"
        ? "cf-mitigated: challenge header"
        : titleHit
          ? `challenge page title "${title}"`
          : "challenge script markers";
    return {
      kind: "bot-challenge",
      status,
      reason: `HTTP ${status}: the server returned a bot challenge instead of the page (${signal})`,
    };
  }
  if (status === 401 || status === 403) {
    return {
      kind: "auth",
      status,
      reason: `HTTP ${status}: access was refused (sign-in required or the request was blocked)`,
    };
  }
  if (status === 429) {
    const retryAfter = header(headers, "retry-after");
    return {
      kind: "rate-limit",
      status,
      reason: `HTTP 429: rate limited${retryAfter ? ` (Retry-After: ${retryAfter})` : ""}`,
    };
  }
  if (status === 404 || status === 410) {
    return { kind: "not-found", status, reason: `HTTP ${status}: page not found` };
  }
  if (status >= 500) {
    return { kind: "server-error", status, reason: `HTTP ${status}: server error` };
  }
  if (status >= 400) {
    return { kind: "client-error", status, reason: `HTTP ${status}: request failed` };
  }
  return null;
}
