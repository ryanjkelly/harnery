import { splitSetCookieHeader } from "./http/client.ts";
import { REDACTED_MARKER } from "./redact-secrets.ts";

/**
 * Headers whose whole value is a credential. CSRF tokens are left readable:
 * they sign nobody in, and login debugging needs them.
 */
const CREDENTIAL_HEADER =
  /(?:^|-)(?:authorization|authentication-info|token|jwt|secret|api-?key|apikey)(?:-|$)/i;
const CSRF_HEADER = /csrf|xsrf/i;

/** Set-Cookie attributes that are safe to print with their values. */
const COOKIE_ATTRIBUTE =
  /^(?:domain|path|expires|max-age|samesite|priority|secure|httponly|partitioned)$/i;

/** A signed token inside any other header, such as a redirect's query string. */
const JWT = /eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]+/g;

/** `name=value` with the value masked; text without a name is masked whole. */
function maskPair(pair: string): string {
  const eq = pair.indexOf("=");
  if (eq < 0) return REDACTED_MARKER;
  return eq === pair.length - 1 ? pair : `${pair.slice(0, eq)}=${REDACTED_MARKER}`;
}

function maskSetCookie(raw: string): string {
  return raw
    .split("\n")
    .flatMap(splitSetCookieHeader)
    .map((cookie) => {
      const [pair = "", ...attributes] = cookie.split(";").map((part) => part.trim());
      const kept = attributes
        .filter(Boolean)
        .map((attribute) =>
          COOKIE_ATTRIBUTE.test(attribute.split("=", 1)[0]?.trim() ?? "")
            ? attribute
            : maskPair(attribute),
        );
      return [maskPair(pair), ...kept].join("; ");
    })
    .join(", ");
}

function maskAuthorization(value: string): string {
  const scheme = /^(Bearer|Basic|Token|Digest|Negotiate)\s+\S/i.exec(value.trim())?.[1];
  return scheme ? `${scheme} ${REDACTED_MARKER}` : REDACTED_MARKER;
}

/** One header value as it may be shown on a terminal or stored in a log. */
export function printableHeaderValue(name: string, value: string): string {
  const key = name.trim().toLowerCase();
  if (!value) return value;
  if (key === "set-cookie" || key === "set-cookie2") return maskSetCookie(value);
  if (key === "cookie") {
    return value
      .split(";")
      .map((part) => part.trim())
      .filter(Boolean)
      .map(maskPair)
      .join("; ");
  }
  if (CREDENTIAL_HEADER.test(key) && !CSRF_HEADER.test(key)) return maskAuthorization(value);
  return value.replace(JWT, REDACTED_MARKER);
}

/**
 * Copy of `headers` that is safe to print: cookie names and attributes stay,
 * cookie values and credentials do not. The input is never changed, so the
 * cookie jar and the caller's own logic keep the real values.
 */
export function printableHeaders(headers: Record<string, string>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(headers).map(([name, value]) => [name, printableHeaderValue(name, value)]),
  );
}
