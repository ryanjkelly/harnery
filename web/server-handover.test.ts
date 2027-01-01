import { afterEach, describe, expect, test } from "bun:test";
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { get } from "node:http";
import { connect, createServer } from "node:net";
import { networkInterfaces, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const modulePath = fileURLToPath(new URL("./server-handover.mjs", import.meta.url));
const keepalivePath = fileURLToPath(new URL("./server-keepalive.mjs", import.meta.url));
const roots: string[] = [];
const children: ChildProcess[] = [];

afterEach(() => {
  for (const child of children.splice(0)) child.kill("SIGKILL");
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const port = (probe.address() as { port: number }).port;
      probe.close(() => resolve(port));
    });
  });

const fixture = `
  const http = require("node:http");
  const server = http.createServer((request, response) => {
    response.setHeader("x-served-by", process.env.FIXTURE_ID || "fixture");
    response.setHeader("x-listen-family", server.address()?.family || "draining");
    if (request.url === "/slow") {
      response.flushHeaders();
      setTimeout(() => response.end("finished"), 300);
      return;
    }
    response.end("ok " + request.url);
  });
  server.on("upgrade", (request, socket) => {
    socket.end("HTTP/1.1 101 Switching Protocols\\r\\nConnection: Upgrade\\r\\nUpgrade: test\\r\\n\\r\\n");
  });
  const ready = () => console.log(server.address().port);
  // Delay the preload's IPv6 listener, as a slow or retried bind would.
  const ipv6Delay = Number(process.env.FIXTURE_IPV6_DELAY_MS || 0);
  if (ipv6Delay) {
    const { Server } = require("node:net");
    const listen = Server.prototype.listen;
    Server.prototype.listen = function (...args) {
      if (!args[0]?.ipv6Only) return listen.apply(this, args);
      setTimeout(() => listen.apply(this, args), ipv6Delay);
      return this;
    };
  }
  if (process.env.FIXTURE_BIND === "default") server.listen(0, undefined, ready);
  else if (process.env.FIXTURE_BIND === "options") server.listen({ port: 0 }, ready);
  else if (process.env.FIXTURE_BIND === "callback") server.listen(0, ready);
  else server.listen(0, "127.0.0.1", ready);
`;

/** Binds where the preload opens a second, IPv6 listener after the first. */
const WILDCARD_BINDS = ["default", "options", "callback"];

const hasIpv6Loopback = Object.values(networkInterfaces())
  .flat()
  .some((address) => address?.address === "::1");

/** One raw TCP connection to the IPv6 loopback. Returns why it failed, if it did. */
const ipv6ConnectFailure = (port: number) =>
  new Promise<string | undefined>((resolve) => {
    const socket = connect({ port, host: "::1" });
    const finish = (failure?: string) => {
      socket.destroy();
      resolve(failure);
    };
    socket.setTimeout(500, () => finish("connect timeout"));
    socket.once("error", (error) => finish(error.message));
    socket.once("connect", () => finish());
  });

async function waitForIpv6Listener(port: number, ms = 2_000): Promise<void> {
  const deadline = Date.now() + ms;
  let failure = await ipv6ConnectFailure(port);
  while (failure && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10));
    failure = await ipv6ConnectFailure(port);
  }
  if (failure) {
    throw new Error(`fixture never listened on [::1]:${port} within ${ms}ms: ${failure}`);
  }
}

/**
 * Start a server under the preload. The port is printed when the IPv4 listener
 * is ready, while a wildcard bind opens its IPv6 listener afterwards, so those
 * binds wait for it here. Reads in the tests stay single-attempt.
 */
async function startFixture(
  env: Record<string, string>,
): Promise<{ child: ChildProcess; port: number }> {
  const started = await spawnFixture(env);
  if (hasIpv6Loopback && WILDCARD_BINDS.includes(env.FIXTURE_BIND ?? "")) {
    await waitForIpv6Listener(started.port);
  }
  return started;
}

function spawnFixture(env: Record<string, string>): Promise<{ child: ChildProcess; port: number }> {
  // The dashboard runs under Node; test the runtime that loads the preload.
  const child = spawn("node", ["--import", keepalivePath, "--import", modulePath, "-e", fixture], {
    env: { ...process.env, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  children.push(child);
  return new Promise((resolve, reject) => {
    let stdout = "";
    let stderr = "";
    child.stderr?.on("data", (chunk) => {
      stderr += String(chunk);
    });
    child.once("exit", (code, signal) =>
      reject(new Error(`fixture exited (${signal ?? code}) before printing its port: ${stderr}`)),
    );
    child.stdout?.on("data", (chunk) => {
      stdout += String(chunk);
      const firstLine = stdout.split("\n")[0]?.trim();
      if (firstLine && /^\d+$/.test(firstLine)) resolve({ child, port: Number(firstLine) });
    });
    child.once("error", reject);
  });
}

async function waitForPort(port: number, ms: number): Promise<string | undefined> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    try {
      return await new Promise<string>((resolve, reject) => {
        const request = get(`http://127.0.0.1:${port}/hello`, { agent: false }, (response) => {
          let body = "";
          response.on("data", (chunk) => {
            body += chunk;
          });
          response.once("error", reject);
          response.once("end", () => resolve(`${response.headers["x-served-by"]}:${body}`));
        });
        request.once("error", reject);
        request.setTimeout(500, () => request.destroy(new Error("request timeout")));
      });
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
  return undefined;
}

describe("web server handover preload", () => {
  for (const mode of WILDCARD_BINDS) {
    test(`binds both address families explicitly on startup (${mode})`, async () => {
      const root = mkdtempSync(path.join(tmpdir(), "harnery-web-families-"));
      roots.push(root);
      const drain = path.join(root, "drain");
      const { port } = await startFixture({ FIXTURE_BIND: mode, HARNERY_WEB_DRAIN_FILE: drain });
      for (const host of ["127.0.0.1", "[::1]"]) {
        const response = await fetch(`http://${host}:${port}/hello`);
        expect(await response.text()).toBe("ok /hello");
        // Local IPv4 requests alone cannot distinguish a dual-stack socket
        // from a real IPv4 listener, which host forwarding needs.
        expect(response.headers.get("x-listen-family")).toBe("IPv4");
      }
      writeFileSync(drain, "");
      const deadline = Date.now() + 2000;
      while (existsSync(drain) && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      expect(existsSync(drain)).toBe(false);
      const { get } = await import("node:http");
      for (const host of ["127.0.0.1", "[::1]"]) {
        const read = new Promise<void>((resolve, reject) => {
          const request = get(`http://${host}:${port}/new`, { agent: false }, (response) => {
            response.resume();
            response.once("end", resolve);
          });
          request.once("error", reject);
          request.setTimeout(2000, () => request.destroy(new Error("request timeout")));
        });
        await expect(read).rejects.toThrow();
      }
    });
  }

  test("the fixture waits for an IPv6 listener that binds late", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "harnery-web-late-ipv6-"));
    roots.push(root);
    const env = {
      FIXTURE_BIND: "default",
      FIXTURE_IPV6_DELAY_MS: "400",
      HARNERY_WEB_DRAIN_FILE: path.join(root, "drain"),
    };
    // The printed port alone does not mean IPv6 is ready.
    const unwaited = await spawnFixture(env);
    expect(await ipv6ConnectFailure(unwaited.port)).toContain("ECONNREFUSED");
    const { port } = await startFixture(env);
    const response = await fetch(`http://[::1]:${port}/hello`);
    expect(await response.text()).toBe("ok /hello");
  });

  test("the fixture wait fails clearly when nothing listens on IPv6", async () => {
    const port = await freePort();
    await expect(waitForIpv6Listener(port, 200)).rejects.toThrow(
      `fixture never listened on [::1]:${port} within 200ms`,
    );
  });

  test("lets an in-flight response finish when its listener drains", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "harnery-web-inflight-"));
    roots.push(root);
    const drain = path.join(root, "drain");
    const { port } = await startFixture({ HARNERY_WEB_DRAIN_FILE: drain });
    const { get } = await import("node:http");
    const body = await new Promise<string>((resolve, reject) => {
      const request = get(`http://127.0.0.1:${port}/slow`, { agent: false }, (response) => {
        writeFileSync(drain, "");
        let received = "";
        response.on("data", (chunk) => {
          received += chunk;
        });
        response.once("end", () => resolve(received));
        response.once("error", reject);
      });
      request.once("error", reject);
      request.setTimeout(2000, () => request.destroy(new Error("response timeout")));
    });
    expect(body).toBe("finished");
    expect(existsSync(drain)).toBe(false);
  });

  for (const host of ["127.0.0.1", "[::1]"]) {
    test(`drains pooled sockets across successive public-port handovers (${host})`, async () => {
      const root = mkdtempSync(path.join(tmpdir(), "harnery-web-drain-"));
      roots.push(root);
      const { Agent, get } = await import("node:http");
      const agent = new Agent({ keepAlive: true, maxSockets: 1 });
      const drainFiles = [0, 1, 2].map((i) => path.join(root, `drain-${i}`));
      const initial = await startFixture({
        FIXTURE_ID: "old",
        FIXTURE_BIND: "default",
        HARNERY_WEB_DRAIN_FILE: drainFiles[0],
      });
      const publicPort = initial.port;
      // Each read is one attempt. The label says which one failed.
      const read = (label: string, pooled: boolean) =>
        new Promise<{ by: string; connection: string | undefined }>((resolve, reject) => {
          const req = get(
            `http://${host}:${publicPort}/hello`,
            { agent: pooled ? agent : false },
            (res) => {
              res.resume();
              res.once("end", () =>
                resolve({
                  by: String(res.headers["x-served-by"]),
                  connection: res.headers.connection,
                }),
              );
            },
          );
          req.once("error", (error) =>
            reject(new Error(`${label}: ${error.message}`, { cause: error })),
          );
          req.setTimeout(2000, () => req.destroy(new Error("request timeout")));
        });
      try {
        expect((await read("first read before any handover", true)).by).toBe("old");
        for (let generation = 1; generation <= 2; generation++) {
          const handover = path.join(root, `handover-${generation}`);
          await startFixture({
            FIXTURE_ID: `new-${generation}`,
            HARNERY_WEB_PUBLIC_PORT: String(publicPort),
            HARNERY_WEB_HANDOVER_FILE: handover,
            HARNERY_WEB_DRAIN_FILE: drainFiles[generation],
          });
          writeFileSync(handover, "");
          writeFileSync(drainFiles[generation - 1], "");
          const deadline = Date.now() + 2000;
          while (!existsSync(`${handover}.ready`) && Date.now() < deadline) {
            await new Promise((resolve) => setTimeout(resolve, 20));
          }
          expect(existsSync(`${handover}.ready`)).toBe(true);
          expect((await read(`new socket after handover ${generation}`, false)).by).toBe(
            `new-${generation}`,
          );
          // A socket pooled before the switch still receives a complete response
          // from the retiring process, with an explicit request to reconnect.
          expect(await read(`pooled socket after handover ${generation}`, true)).toEqual({
            by: generation === 1 ? "old" : "new-1",
            connection: "close",
          });
          await new Promise((resolve) => setTimeout(resolve, 20));
          expect(existsSync(`${drainFiles[generation - 1]}.drained`)).toBe(true);
          expect((await read(`reconnect after drain ${generation}`, true)).by).toBe(
            `new-${generation}`,
          );
        }
      } finally {
        agent.destroy();
      }
    });
  }

  test("takes the public port when the handover file appears, retrying while it is still held", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "harnery-web-handover-"));
    roots.push(root);
    const publicPort = await freePort();
    const handoverFile = path.join(root, "handover");

    // Something else holds the public port at first, as the old process would.
    const holder = createServer((socket) => socket.end());
    await new Promise<void>((resolve) => holder.listen(publicPort, resolve));

    const { port } = await startFixture({
      HARNERY_WEB_PUBLIC_PORT: String(publicPort),
      HARNERY_WEB_HANDOVER_FILE: handoverFile,
    });
    expect(await waitForPort(port, 2_000)).toBe("fixture:ok /hello");

    writeFileSync(handoverFile, "");
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(existsSync(`${handoverFile}.ready`)).toBe(false);
    await new Promise<void>((resolve) => holder.close(() => resolve()));

    expect(await waitForPort(publicPort, 5_000)).toBe("fixture:ok /hello");
    expect(existsSync(`${handoverFile}.ready`)).toBe(true);
    const ipv6Response = await fetch(`http://[::1]:${publicPort}/hello`);
    expect(await ipv6Response.text()).toBe("ok /hello");
    const { Agent, get } = await import("node:http");
    const agent = new Agent({ keepAlive: true, maxSockets: 1 });
    const read = () =>
      new Promise<{ reused: boolean; keepalive: string | undefined }>((resolve, reject) => {
        const request = get(`http://127.0.0.1:${publicPort}/reuse`, { agent }, (response) => {
          response.resume();
          response.once("end", () =>
            resolve({
              reused: request.reusedSocket,
              keepalive: response.headers["keep-alive"]?.toString(),
            }),
          );
        });
        request.once("error", reject);
      });
    try {
      expect((await read()).keepalive).toBe("timeout=72");
      expect((await read()).reused).toBe(true);
    } finally {
      agent.destroy();
    }
    const upgraded = await new Promise<string>((resolve, reject) => {
      const socket = connect(publicPort, "127.0.0.1", () => {
        socket.write(
          "GET / HTTP/1.1\r\nHost: localhost\r\nConnection: Upgrade\r\nUpgrade: test\r\n\r\n",
        );
      });
      socket.setTimeout(2000, () => socket.destroy(new Error("upgrade timeout")));
      socket.once("error", reject);
      socket.once("data", (data) => {
        resolve(String(data));
        socket.destroy();
      });
    });
    expect(upgraded).toContain("101 Switching Protocols");
    // The ephemeral listener keeps working beside the public one.
    expect(await waitForPort(port, 2_000)).toBe("fixture:ok /hello");
  });

  test("keeps the public port on loopback when Next bound loopback", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "harnery-web-loopback-"));
    roots.push(root);
    const publicPort = await freePort();
    const handover = path.join(root, "handover");
    await startFixture({
      HARNERY_WEB_PUBLIC_PORT: String(publicPort),
      HARNERY_WEB_HANDOVER_FILE: handover,
    });
    writeFileSync(handover, "");
    expect(await waitForPort(publicPort, 2_000)).toBe("fixture:ok /hello");
    const ipv6 = await fetch(`http://[::1]:${publicPort}/hello`);
    expect(await ipv6.text()).toBe("ok /hello");
    const external = Object.values(networkInterfaces())
      .flat()
      .find((address) => address && !address.internal && address.family === "IPv4");
    if (!external) return; // no non-loopback interface to probe on this host
    const reached = await new Promise<boolean>((resolve) => {
      const socket = connect(publicPort, external.address, () => {
        socket.destroy();
        resolve(true);
      });
      socket.setTimeout(1000, () => {
        socket.destroy();
        resolve(false);
      });
      socket.once("error", () => resolve(false));
    });
    expect(reached).toBe(false);
  });

  test("stays inert without the public port and handover file", async () => {
    const publicPort = await freePort();
    const { port } = await startFixture({ HARNERY_WEB_PUBLIC_PORT: String(publicPort) });
    expect(await waitForPort(port, 2_000)).toBe("fixture:ok /hello");
    expect(await waitForPort(publicPort, 500)).toBeUndefined();
  });

  test("requires both listeners before acknowledging and cancels pending binds on drain", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "harnery-web-partial-bind-"));
    roots.push(root);
    const port = await freePort();
    const handover = path.join(root, "handover");
    const drain = path.join(root, "drain");
    const holder = createServer((socket) => socket.end());
    await new Promise<void>((resolve) =>
      holder.listen({ port, host: "::", ipv6Only: true }, resolve),
    );
    try {
      await startFixture({
        HARNERY_WEB_PUBLIC_PORT: String(port),
        HARNERY_WEB_HANDOVER_FILE: handover,
        HARNERY_WEB_DRAIN_FILE: drain,
      });
      writeFileSync(handover, "");
      expect(await waitForPort(port, 2000)).toBe("fixture:ok /hello");
      expect(existsSync(`${handover}.ready`)).toBe(false);
      writeFileSync(drain, "");
      const deadline = Date.now() + 2000;
      while (existsSync(drain) && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      expect(existsSync(drain)).toBe(false);
    } finally {
      await new Promise<void>((resolve) => holder.close(() => resolve()));
    }
    // A scheduled retry must not reopen the port after retirement.
    expect(await waitForPort(port, 300)).toBeUndefined();
    expect(existsSync(`${handover}.ready`)).toBe(false);
    const replacement = createServer();
    await new Promise<void>((resolve, reject) => {
      replacement.once("error", reject);
      replacement.listen({ port, host: "::", ipv6Only: true }, resolve);
    });
    await new Promise<void>((resolve) => replacement.close(() => resolve()));
  });
});
