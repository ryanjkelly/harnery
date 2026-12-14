// Like the tunnel gate, this file is a standalone Bun worker. It receives
// its only request over stdin and owns the browser for the entire session.

import { execFile } from "node:child_process";
import { Resolver } from "node:dns/promises";
import { existsSync, rmSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { harnCliEntry } from "../core/cli-entry.ts";
import { type HandoffPage, openHandoffPage } from "../lib/browser/handoff-page.ts";
import { openHandoffRoute } from "../lib/browser/handoff-route.ts";
import { serveHandoff } from "../lib/browser/handoff-server.ts";
import {
  type HandoffEnd,
  type HandoffRequest,
  type HandoffStatus,
  handoffFiles,
  saveHandoff,
} from "../lib/browser/handoff-state.ts";
import { isTunnelStateLive, readConfig, readState } from "../lib/tunnel/state.ts";

// New quick tunnels can briefly return NXDOMAIN. The local resolver can
// cache that answer long after registration. Verify the public provider
// hostname with TLS, including when only the phone is on the allowlist.
async function ready(url: string, alive: () => boolean, report: (message: string) => void) {
  const deadline = Date.now() + 35000;
  const target = new URL(url);

  while (alive() && Date.now() < deadline) {
    try {
      const provider = new Resolver({ timeout: 2000, tries: 1 });
      provider.setServers(["1.1.1.1"]);
      // Only query the public tunnel name. If external DNS is unavailable,
      // use the system resolver. Avoid priming its cache during propagation.
      await provider.resolve4(target.hostname).catch((err: NodeJS.ErrnoException) => {
        if (err.code === "ENOTFOUND" || err.code === "ENODATA") throw err;
      });
      const response = await fetch(url, {
        redirect: "manual",
        signal: AbortSignal.timeout(3500),
      });
      await response.body?.cancel();
      if (
        (response.status === 200 && response.headers.get("x-harnery-handoff") === "viewer") ||
        (response.status === 403 && response.headers.has("x-harnery-tunnel-incident"))
      )
        return true;
      report(`The viewer health check failed (HTTP ${response.status}).`);
    } catch (error) {
      report(
        `The viewer health check failed (${error instanceof Error ? error.name : "DNS or TLS"}).`,
      );
    }
    await sleep(1000);
  }
  return false;
}

async function run(request: HandoffRequest) {
  const { id, url, route, minutes, token } = request;
  const files = handoffFiles(id);
  const tunnel = (action: string, ...args: string[]) =>
    promisify(execFile)(
      process.execPath,
      [harnCliEntry(), "tunnel", action, "--name", files.name, ...args],
      { timeout: 60000, windowsHide: true },
    );
  let connection: Awaited<ReturnType<typeof openHandoffRoute>> | undefined;
  let page: HandoffPage | undefined;
  let viewer: ReturnType<typeof serveHandoff> | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  let expiresAt = 0;
  let reason: HandoffEnd | undefined;
  let message =
    "Cannot start a phone link with an empty tunnel allowlist. Run tunnel allow add first.";
  const save = (state: HandoffStatus["state"]) =>
    saveHandoff({
      id,
      pid: process.pid,
      state,
      expiresAt,
      ...(state === "failed" ? { message } : {}),
    });
  let resolve!: () => void;
  const done = new Promise<void>((r) => {
    resolve = r;
  });
  function end(result: HandoffEnd) {
    if (!reason) {
      reason = result;
      resolve();
    }
  }
  const fail = () => end("failed");
  process.on("SIGTERM", () => end("stopped"));
  process.on("SIGINT", () => end("stopped"));
  process.on("SIGHUP", () => end("stopped"));
  process.on("uncaughtException", fail);
  process.on("unhandledRejection", fail);
  try {
    if (!readConfig().allowed_ips.length) return;
    message =
      "Cannot resolve a public destination or open the approved route. Check DNS and SSH access.";
    connection = await openHandoffRoute(url, route, fail);
    if (reason) return;
    message =
      "Could not open the isolated page. Check the origin, TLS, redirects and sandboxed Playwright Chromium.";
    page = await openHandoffPage({
      url,
      resourceOrigins: route?.resourceOrigins ?? [],
      resolverRules: connection.resolverRules,
      onClose: fail,
    });
    if (reason) return;
    viewer = serveHandoff({
      page,
      token,
      path: files.path,
      origin: new URL(url).origin,
      onState: save,
      onEnd: end,
    });
    message =
      "Cannot open the IP-allowlisted viewer tunnel. Check the tunnel provider and gate logs.";
    const target = `127.0.0.1:${viewer.port}`;
    const { stdout } = await tunnel(
      "up",
      "--target",
      target,
      "--vhost",
      `localhost:${viewer.port}`,
      "--allow-path",
      files.path,
    );
    if (reason) return;
    const state = readState(files.name);
    if (
      !state ||
      state.target !== target ||
      state.provider !== "cloudflare" ||
      !isTunnelStateLive(state) ||
      !/^https:\/\/[a-z0-9-]+\.trycloudflare\.com$/.test(state.url) ||
      stdout.includes("didn't register") ||
      state.allow_paths?.length !== 1 ||
      state.allow_paths[0] !== files.path
    )
      return;
    expiresAt = Date.now() + minutes * 60000;
    viewer.activate(state.url, expiresAt);
    message = "The registered tunnel did not serve the viewer before the startup deadline.";
    if (
      !(await ready(
        state.url + files.path,
        () => !reason && isTunnelStateLive(state),
        (detail) => {
          message = detail;
        },
      ))
    )
      return;
    if (reason) return;
    expiresAt = Date.now() + minutes * 60000;
    viewer.activate(state.url, expiresAt);
    message = "Browser, route or tunnel closed before the person finished.";
    save("waiting");
    timer = setInterval(() => {
      if (Date.now() >= expiresAt) end("expired");
      else if (existsSync(files.stop)) end("stopped");
      else if (!isTunnelStateLive(state)) fail();
    }, 250);
    await done;
  } catch {
    // Playwright and subprocess errors may include private page URLs.
    fail();
  } finally {
    clearInterval(timer);
    const result = reason ?? "failed";
    const closed = await Promise.allSettled([
      viewer?.close(result),
      page?.close(),
      connection?.close(),
      readState(files.name) ? tunnel("down") : undefined,
    ]);
    rmSync(files.stop, { force: true });
    if (closed.some((r) => r.status === "rejected") || readState(files.name)) {
      message = `Cleanup was incomplete. Check tunnel ${files.name}.`;
      save("failed");
    } else save(result);
  }
}

if (import.meta.main) {
  await run(JSON.parse(await Bun.stdin.text()));
}
