import { describe, expect, test } from "bun:test";
import { checkPublicAddress } from "./public-address.ts";
import type { TunnelState } from "./state.ts";

function state(overrides: Partial<TunnelState> = {}): TunnelState {
  return {
    name: "spec",
    provider: "cloudflare",
    url: "https://one-two-three.quick.example",
    gate_pid: 1,
    cloudflared_pid: 1,
    started_at: new Date(0).toISOString(),
    target: "127.0.0.1:9999",
    vhost: "localhost",
    gate_port: 9099,
    allow_paths: ["/"],
    ...overrides,
  };
}

const dnsError = (code: string) => Object.assign(new Error(code), { code });

/** Resolves only the listed names; every other name is reported missing. */
function namesThatExist(...names: string[]) {
  return async (host: string) => {
    if (!names.includes(host)) throw dnsError("ENOTFOUND");
  };
}

const answer = (status: number) => async () => new Response(null, { status });
const noRequest = async (): Promise<Response> => {
  throw new Error("no request expected");
};

describe("checkPublicAddress", () => {
  test("any response proves the address, including the gate's own refusal", async () => {
    for (const status of [200, 403, 404]) {
      const check = await checkPublicAddress(state(), {
        lookup: async () => {},
        fetch: answer(status),
      });
      expect(check.state).toBe("answers");
    }
  });

  test("a missing name is gone only when the provider's own name resolves", async () => {
    const online = await checkPublicAddress(state(), {
      lookup: namesThatExist("quick.example"),
      fetch: noRequest,
    });
    expect(online.state).toBe("gone");

    const offline = await checkPublicAddress(state(), {
      lookup: namesThatExist(),
      fetch: noRequest,
    });
    expect(offline.state).toBe("unknown");
  });

  test("a failed lookup is not treated as a missing name", async () => {
    const check = await checkPublicAddress(state(), {
      lookup: async () => {
        throw dnsError("EAI_AGAIN");
      },
      fetch: noRequest,
    });
    expect(check.state).toBe("unknown");
  });

  test("reports a name whose tunnel is not connected", async () => {
    const check = await checkPublicAddress(state(), {
      lookup: async () => {},
      fetch: answer(530),
    });
    expect(check.state).toBe("disconnected");
  });

  test("a failed request leaves the address unknown", async () => {
    const check = await checkPublicAddress(state(), {
      lookup: async () => {},
      fetch: async () => {
        throw new Error("connection reset");
      },
    });
    expect(check.state).toBe("unknown");
  });

  test("gives up at the time limit when a lookup or a request hangs", async () => {
    const hang = () => new Promise<never>(() => {});
    for (const options of [
      { lookup: hang, fetch: noRequest },
      { lookup: async () => {}, fetch: hang },
    ]) {
      const started = Date.now();
      const check = await checkPublicAddress(state(), { ...options, timeoutMs: 20 });
      expect(check.state).toBe("unknown");
      expect(Date.now() - started).toBeLessThan(2_000);
    }
  });

  test("a tailnet-only name that does not resolve here is never called gone", async () => {
    const lookup = namesThatExist("login.tailscale.com");
    const url = "https://machine.tailnet.example/";
    const serve = state({ provider: "tailscale", tailscale_mode: "serve", url });
    const funnel = state({ provider: "tailscale", tailscale_mode: "funnel", url });
    expect((await checkPublicAddress(serve, { lookup, fetch: noRequest })).state).toBe("unknown");
    expect((await checkPublicAddress(funnel, { lookup, fetch: noRequest })).state).toBe("gone");
  });
});
