import { describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { type HandoffRoute, openHandoffRoute, validateHandoffTarget } from "./handoff-route.ts";

const origin = "https://review.example.org";
const route: HandoffRoute = {
  origin,
  sshHost: "review-host",
  resourceOrigins: ["https://assets.example.org"],
};
const noSSH = () => {
  throw new Error("Unexpected SSH invocation");
};
const noop = () => {};

describe("handoff destination", () => {
  test("accepts paths on the exact HTTPS origin", () => {
    validateHandoffTarget(`${origin}:443/a?b#c`, route);
    validateHandoffTarget(origin);
  });

  test("refuses userinfo, ambiguous input, local names, IP literals, wildcards, and rule injection", () => {
    for (const bad of [
      "https://me:secret@example.org",
      "https://@example.org",
      "https://example.org:8080",
      "https://localhost",
      "https://printer",
      "https://example.localhost",
      "https://example.local",
      "https://example.internal",
      "https://127.0.0.1",
      "https://2130706433",
      "https://[::1]",
      "https://[::ffff:7f00:1]",
      "https://*.example.org",
      "https://example.org.",
      "https://example.org,foo",
      "https://example..org",
      "https://example.org%2cfoo",
      "https://example.org\\@other.example.org",
      "http://example.org",
      "foo",
      "file:///etc/passwd",
    ]) {
      expect(() => validateHandoffTarget(bad)).toThrow("public HTTPS");
    }
  });

  test("only accepts host-configured exact origins and safe SSH aliases", () => {
    expect(() => validateHandoffTarget("https://review.example.org.other.org", route)).toThrow(
      "origin",
    );
    for (const sshHost of [
      "",
      "-oProxyCommand=foo",
      "foo;bar",
      "user@host",
      "127.0.0.1",
      "host:22",
    ]) {
      expect(() => validateHandoffTarget(origin, { ...route, sshHost })).toThrow("SSH alias");
    }
    for (const resource of [
      "http://example.org",
      "https://localhost",
      "https://assets.example.org/path",
      "https://*.example.org",
    ]) {
      expect(() =>
        validateHandoffTarget(origin, { ...route, resourceOrigins: [resource] }),
      ).toThrow();
    }
  });

  test("pins a public DNS answer without leaving a DNS fallback", async () => {
    const opened = await openHandoffRoute(origin, undefined, noop, {
      addresses: async () => ["8.8.8.8", "8.8.4.4"],
      launch: noSSH,
    });
    expect(opened.resolverRules).toBe("MAP review.example.org 8.8.8.8, MAP * ~NOTFOUND");
    await opened.close();
  });

  test("rejects empty, private, reserved and mixed answers before opening SSH", async () => {
    for (const records of [
      [],
      ["127.0.0.1"],
      ["::1"],
      ["100.97.20.4"],
      ["169.254.169.254"],
      ["172.31.1.1"],
      ["192.168.0.2"],
      ["198.18.2.2"],
      ["255.255.255.255"],
      ["8.8.8.8", "10.0.1.1"],
      ["8.8.8.8", "203.0.113.1"],
      ["8.8.8.8", "224.0.0.1"],
    ]) {
      await expect(
        openHandoffRoute(origin, route, noop, {
          addresses: async (name) => (name.startsWith("assets.") ? records : ["8.8.8.8"]),
          launch: noSSH,
        }),
      ).rejects.toThrow("public IPv4");
    }
  });
});

function child(source: string) {
  return spawn(process.execPath, ["-e", source], { stdio: ["pipe", "pipe", "ignore"] });
}

describe("handoff route lifetime", () => {
  const addresses = async (name: string) => [name.startsWith("assets.") ? "1.1.1.1" : "8.8.8.8"];
  test("binds a single loopback forward and keeps explicit resources direct", async () => {
    let args: string[] = [];
    let unexpected = 0;
    const opened = await openHandoffRoute(origin, route, () => unexpected++, {
      addresses,
      launch: (argv) => {
        args = argv;
        return child("process.stdin.pipe(process.stdout)");
      },
    });
    try {
      const endpoint = opened.resolverRules.split(",")[0].split(" ")[2];
      expect(endpoint).toMatch(/^127\.0\.0\.1:\d+$/);
      expect(opened.resolverRules).toBe(
        `MAP review.example.org ${endpoint}, MAP assets.example.org 1.1.1.1, MAP * ~NOTFOUND`,
      );
      expect(args.slice(-4)).toEqual(["-L", `${endpoint}:8.8.8.8:443`, "review-host", "cat"]);
      expect(args.slice(0, 2)).toEqual(["-S", "none"]);
      expect(args).toContain("ExitOnForwardFailure=yes");
      expect(args).toContain("StrictHostKeyChecking=yes");
      expect(args).toContain("BatchMode=yes");
    } finally {
      await opened.close();
      await opened.close();
    }
    expect(unexpected).toBe(0);
  });

  test("refuses a failed startup and reaps a child that cannot confirm readiness", async () => {
    let unexpected = 0;
    for (const command of [
      "process.exit(1)",
      "process.stdout.write('wrong'); process.stdin.resume()",
    ]) {
      let proc!: ReturnType<typeof child>;
      await expect(
        openHandoffRoute(origin, route, () => unexpected++, {
          addresses,
          launch: () => {
            proc = child(command);
            return proc;
          },
        }),
      ).rejects.toThrow("named handoff route");
      expect(proc.exitCode !== null || proc.signalCode !== null).toBe(true);
    }
    expect(unexpected).toBe(0);
  });

  test("missing SSH executable reports startup failure without a live route", async () => {
    await expect(
      openHandoffRoute(origin, route, noop, {
        addresses,
        launch: () =>
          spawn("missing-handoff-ssh-fixture", [], { stdio: ["pipe", "pipe", "ignore"] }),
      }),
    ).rejects.toThrow("named handoff route");
  });

  test("unexpected process loss notifies the owner exactly once", async () => {
    const proc = child("process.stdin.pipe(process.stdout)");
    let unexpected = 0;
    const opened = await openHandoffRoute(origin, route, () => unexpected++, {
      addresses,
      launch: () => proc,
    });
    const closed = once(proc, "close");
    proc.kill();
    await closed;
    expect(unexpected).toBe(1);
    await opened.close();
  });
});
