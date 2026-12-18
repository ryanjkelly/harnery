import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { personalModeTooOpen } from "../storage/modes.ts";
import {
  BROADCAST_LABEL,
  type BroadcastConfig,
  type BroadcastFrame,
  readBroadcastFrame,
} from "./broadcast.ts";
import { checkPublishContent } from "./publish-guard.ts";

const KEEPALIVE_MS = 15_000;
const MIN_INTERVAL_MS = 1_000;

/** A checked-in project setting must never choose where a private token goes.
 * Reject untrusted permissions and symlinks, including directory symlinks. */
export function readBroadcastConfig(root: string): BroadcastConfig | undefined {
  try {
    const dir = join(root, ".harnery", "private");
    if (!lstatSync(join(root, ".harnery")).isDirectory() || !lstatSync(dir).isDirectory()) return;
    const path = join(dir, "codec-broadcast.json");
    if (!lstatSync(path).isFile()) return;
    const fd = openSync(
      path,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
    );
    try {
      const file = fstatSync(fd);
      if (!file.isFile() || file.nlink !== 1 || file.size > 4096) return;
      if (
        process.platform !== "win32" &&
        (personalModeTooOpen(file.mode) || file.uid !== process.getuid?.())
      )
        return;
      const { url, token, machine, gateway } = JSON.parse(readFileSync(fd, "utf8"));
      if (
        typeof token !== "string" ||
        !/^[A-Za-z0-9_-]{43,128}$/.test(token) ||
        typeof machine !== "string" ||
        !BROADCAST_LABEL.test(machine) ||
        typeof url !== "string"
      )
        return;
      const target = new URL(url);
      if (target.username || target.password || target.hash || target.search) return;
      if (
        target.protocol !== "https:" &&
        !(target.protocol === "http:" && ["127.0.0.1", "[::1]"].includes(target.hostname))
      )
        return;
      // A front door may have its own credential. Pin that credential to
      // one exact destination even if an operator edits the receiver URL.
      if (gateway !== undefined) {
        if (
          target.protocol !== "https:" ||
          gateway?.endpoint !== target.href ||
          typeof gateway.name !== "string" ||
          !/^X-[A-Za-z0-9-]{1,60}$/i.test(gateway.name) ||
          /^x-(?:forwarded|original|rewrite|real-ip|http-method)/i.test(gateway.name) ||
          typeof gateway.value !== "string" ||
          !/^[!-~]{1,1024}$/.test(gateway.value)
        )
          return;
        return {
          url: target.href,
          token,
          machine,
          gateway: { endpoint: target.href, name: gateway.name, value: gateway.value },
        };
      }
      return { url: target.href, token, machine };
    } finally {
      closeSync(fd);
    }
  } catch {
    // Absent or invalid means disabled. Config errors can contain credentials.
    return;
  }
}

async function postFrame(
  config: BroadcastConfig,
  frame: BroadcastFrame,
  timeoutMs: number,
): Promise<boolean> {
  const response = await fetch(config.url, {
    method: "POST",
    redirect: "error",
    headers: {
      ...(config.gateway && config.url === config.gateway.endpoint
        ? { [config.gateway.name]: config.gateway.value }
        : {}),
      origin: new URL(config.url).origin,
      "content-type": "application/json",
      authorization: `Bearer ${config.token}`,
    },
    body: JSON.stringify(frame),
    signal: AbortSignal.timeout(timeoutMs),
  });
  await response.body?.cancel();
  return response.ok;
}

/** Single-flight sampling runs in the existing detached daemon. Network
 * failures retain only a dirty bit. Retries always rebuild from current state. */
export class BroadcastPublisher {
  private lastStart = 0;
  private lastSuccess = 0;
  private lastBasis = "";
  private dirty = true;
  private pending?: Promise<void>;
  private stopped = false;
  private failures = 0;
  private retryAt = 0;
  constructor(
    private readonly root: string,
    private readonly report: (status: "failed" | "recovered" | "blocked") => void,
    private readonly read = readBroadcastFrame,
  ) {}

  changed(): void {
    this.dirty = true;
  }

  async tick(): Promise<void> {
    if (this.stopped || this.pending) return;
    const now = Date.now();
    if (now < this.retryAt || now - this.lastStart < MIN_INTERVAL_MS) return;
    const due = now - this.lastSuccess >= KEEPALIVE_MS;
    if (!this.dirty && !due) return;
    this.dirty = false;
    this.pending = this.publish(due)
      .catch(() => this.failed())
      .finally(() => {
        this.pending = undefined;
      });
    await this.pending;
  }

  private failed(): void {
    this.dirty = true;
    this.failures++;
    this.retryAt = Date.now() + Math.min(15_000, 1_000 * 2 ** Math.min(4, this.failures - 1));
    if (this.failures === 1) this.report("failed");
  }

  private async publish(due: boolean): Promise<void> {
    const config = readBroadcastConfig(this.root);
    if (!config) {
      this.lastBasis = "";
      this.lastSuccess = 0;
      return;
    }
    const frame = this.read(this.root, config);
    if (!frame) return this.failed();
    const basis = createHash("sha256")
      .update(JSON.stringify([config, frame.agents, frame.cues]))
      .digest("hex");
    if (!due && basis === this.lastBasis) return;
    if (!checkPublishContent(this.root, "broadcast", frame).allowed) {
      if (!this.failures) this.report("blocked");
      this.failures++;
      this.retryAt = Date.now() + KEEPALIVE_MS;
      this.dirty = true;
      return;
    }
    this.lastStart = Date.now();
    if (!(await postFrame(config, frame, 4000))) return this.failed();
    this.lastSuccess = this.lastStart;
    this.lastBasis = basis;
    if (this.failures) this.report("recovered");
    this.failures = 0;
  }

  /** Serializing the final empty frame prevents a late publication from
   * reviving an idle machine. The receiver's TTL covers crashes. */
  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    try {
      await this.pending;
      if (!this.lastStart) return;
      await wait(Math.max(0, this.lastStart + MIN_INTERVAL_MS - Date.now()));
      const config = readBroadcastConfig(this.root);
      if (!config) return;
      const empty: BroadcastFrame = {
        v: 1,
        machine: config.machine,
        at: Date.now(),
        agents: [],
        cues: [],
      };
      if (checkPublishContent(this.root, "broadcast", empty).allowed)
        await postFrame(config, empty, 1500);
    } catch {
      // Shutdown does not log HTTP failures or response bodies.
    }
  }
}
