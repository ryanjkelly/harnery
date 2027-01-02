/**
 * Does a tunnel's public address still work?
 *
 * Live local processes do not prove it. A provider can delete a quick tunnel's
 * name while cloudflared keeps running and retrying, and every link on that
 * name then fails. This check only looks: it never restarts or replaces a
 * tunnel, because a new tunnel gets a new address and breaks links that were
 * already shared.
 */

import { lookup as dnsLookup } from "node:dns/promises";
import type { TunnelState } from "./state.ts";

export type PublicAddressState =
  /** Something answered at the address through the provider. */
  | "answers"
  /** The name no longer exists, although name lookups work here. */
  | "gone"
  /** The name exists, but the provider says no tunnel is connected to it. */
  | "disconnected"
  /** This machine could not tell, for example because it is offline. */
  | "unknown";

export interface PublicAddressCheck {
  state: PublicAddressState;
  /** Why, in words that can follow the state in a sentence. */
  detail: string;
}

export interface PublicAddressOptions {
  /** Limit for the whole check, lookups and request together. */
  timeoutMs?: number;
  /** Resolve a host name, or reject with a Node DNS error code. */
  lookup?: (host: string) => Promise<unknown>;
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
}

export const PUBLIC_ADDRESS_TIMEOUT_MS = 3_000;

/** A path no upstream uses; any response at all proves the address works. */
const PROBE_PATH = "/.harnery-address-check";

/** Cloudflare's status when its edge knows the name but has no connected tunnel. */
const CLOUDFLARE_NO_TUNNEL = 530;

const MISSING_NAME_CODES = new Set(["ENOTFOUND", "ENODATA"]);

class CheckTimeout extends Error {}

function errorCode(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" ? code : "";
}

/**
 * A name that must resolve when lookups work. Some systems report "not found"
 * for every name while offline, so a missing tunnel name proves nothing until
 * this one resolves. Null when a missing name can never prove the tunnel gone:
 * a tailnet-only name resolves only where the tailnet's own DNS is in use.
 */
function controlHost(state: TunnelState, host: string): string | null {
  if (state.provider === "tailscale") {
    return state.tailscale_mode === "funnel" ? "login.tailscale.com" : null;
  }
  return host.split(".").slice(1).join(".") || null;
}

export async function checkPublicAddress(
  state: TunnelState,
  options: PublicAddressOptions = {},
): Promise<PublicAddressCheck> {
  const timeoutMs = options.timeoutMs ?? PUBLIC_ADDRESS_TIMEOUT_MS;
  const lookup = options.lookup ?? ((host: string) => dnsLookup(host));
  const fetchImpl = options.fetch ?? ((url: string, init: RequestInit) => fetch(url, init));

  let host: string;
  let probeUrl: string;
  try {
    const url = new URL(state.url);
    host = url.hostname;
    probeUrl = new URL(PROBE_PATH, url.origin).href;
  } catch {
    return { state: "unknown", detail: "the saved address is not a URL" };
  }

  const abort = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new CheckTimeout());
      abort.abort();
    }, timeoutMs);
  });

  const check = async (): Promise<PublicAddressCheck> => {
    try {
      await lookup(host);
    } catch (error) {
      if (!MISSING_NAME_CODES.has(errorCode(error))) {
        return { state: "unknown", detail: "name lookups are failing on this machine" };
      }
      const control = controlHost(state, host);
      if (!control) return { state: "unknown", detail: "its name does not resolve from here" };
      try {
        await lookup(control);
      } catch {
        return { state: "unknown", detail: "name lookups are failing on this machine" };
      }
      return { state: "gone", detail: "its public name no longer exists" };
    }

    let response: Response;
    try {
      response = await fetchImpl(probeUrl, {
        method: "HEAD",
        redirect: "manual",
        signal: abort.signal,
      });
    } catch {
      return { state: "unknown", detail: "its name exists, but a test request failed" };
    }
    if (state.provider === "cloudflare" && response.status === CLOUDFLARE_NO_TUNNEL) {
      return {
        state: "disconnected",
        detail: "its name exists, but no tunnel is connected to it right now",
      };
    }
    return { state: "answers", detail: "it answered a test request" };
  };

  try {
    return await Promise.race([check(), deadline]);
  } catch (error) {
    if (!(error instanceof CheckTimeout)) throw error;
    return { state: "unknown", detail: `no answer within ${timeoutMs / 1000} seconds` };
  } finally {
    clearTimeout(timer);
  }
}
