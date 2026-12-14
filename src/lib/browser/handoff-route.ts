import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { Resolver } from "node:dns/promises";
import { type AddressInfo, BlockList, createServer, isIP, isIPv4 } from "node:net";

/** Trusted embedding-host policy. The command line selects a named entry. */
export interface HandoffRoute {
  sshHost: string;
  origin: string;
  resourceOrigins?: string[];
}

const reserved = new BlockList();
for (const cidr of [
  "0.0.0.0/8",
  "10.0.0.0/8",
  "100.64.0.0/10",
  "127.0.0.0/8",
  "169.254.0.0/16",
  "172.16.0.0/12",
  "192.0.0.0/24",
  "192.0.2.0/24",
  "192.31.196.0/24",
  "192.52.193.0/24",
  "192.88.99.0/24",
  "192.168.0.0/16",
  "192.175.48.0/24",
  "198.18.0.0/15",
  "198.51.100.0/24",
  "203.0.113.0/24",
  "224.0.0.0/3",
]) {
  const [address, bits] = cidr.split("/");
  reserved.addSubnet(address, Number(bits));
}
reserved.addAddress("168.63.129.16"); // Cloud platform virtual address.

function target(raw: string): URL {
  const url = URL.parse(raw);
  if (
    !url ||
    !/^https:\/\/[a-z0-9.-]+(?::443)?(?:[/?#]|$)/i.test(raw) ||
    url.port ||
    url.username ||
    url.password ||
    isIP(url.hostname) ||
    url.hostname.length > 253 ||
    !url.hostname.includes(".") ||
    url.hostname
      .split(".")
      .some((label) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) ||
    /\.(?:localhost|localdomain|local|lan|corp|home|internal|arpa|test|invalid|example|onion|alt)$/.test(
      url.hostname,
    )
  ) {
    throw new Error("Handoff requires a public HTTPS DNS name on port 443 without credentials.");
  }
  return url;
}

export function validateHandoffTarget(url: string, route?: HandoffRoute): void {
  const { origin } = target(url);
  if (route === undefined) return;
  if (!route || origin !== route.origin)
    throw new Error("The selected handoff route does not allow this origin.");
  if (
    typeof route.sshHost !== "string" ||
    !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(route.sshHost) ||
    isIP(route.sshHost)
  ) {
    throw new Error("Invalid handoff SSH alias.");
  }
  if (
    route.resourceOrigins !== undefined &&
    (!Array.isArray(route.resourceOrigins) ||
      route.resourceOrigins.some((value) => target(value).origin !== value))
  ) {
    throw new Error("Handoff resources must be exact HTTPS origins.");
  }
}

async function freeLocalPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

function startSsh(args: string[]) {
  return spawn("ssh", args, { stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
}

async function openForward(
  alias: string,
  address: string,
  onClose: () => void,
  launch: typeof startSsh,
) {
  const port = await freeLocalPort();
  // The fixed echo command reports readiness after SSH has bound the port.
  // It also exits on EOF if this process dies, unlike an unattended ssh -N.
  const child = launch([
    "-S",
    "none",
    "-T",
    "-a",
    "-x",
    "-o",
    "BatchMode=yes",
    "-o",
    "StrictHostKeyChecking=yes",
    "-o",
    "UpdateHostKeys=no",
    "-o",
    "ControlMaster=no",
    "-o",
    "ExitOnForwardFailure=yes",
    "-o",
    "ConnectTimeout=8",
    "-o",
    "ServerAliveInterval=5",
    "-o",
    "ServerAliveCountMax=2",
    "-L",
    `127.0.0.1:${port}:${address}:443`,
    alias,
    "cat",
  ]);
  let active = false;
  let stopped = false;
  const exited = new Promise<void>((resolve) => {
    child.once("close", () => {
      stopped = true;
      resolve();
      if (active) onClose();
    });
  });
  async function close() {
    active = false;
    if (!stopped) {
      child.stdin.end();
      child.kill("SIGTERM");
      const force = setTimeout(() => child.kill("SIGKILL"), 1500);
      await exited;
      clearTimeout(force);
    }
  }
  const failed = new Error(
    "Could not establish the named handoff route. Check SSH access and the host key.",
  );
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(failed), 15000);
      const fail = () => {
        clearTimeout(timer);
        reject(failed);
      };
      child.once("error", fail);
      child.once("close", fail);
      child.stdin.on("error", fail);
      child.stdout.on("error", fail);
      const marker = `${randomUUID()}\n`;
      let echo = "";
      child.stdout.on("data", (chunk) => {
        if (active) return;
        echo += chunk;
        if (!marker.startsWith(echo)) fail();
        if (echo === marker) {
          clearTimeout(timer);
          resolve();
        }
      });
      child.stdin.write(marker);
    });
    if (stopped) throw failed;
    active = true;
    return { port, close };
  } catch (error) {
    await close();
    throw error;
  }
}

/** Pin the validated A records once. Neither Chromium nor the SSH server re-resolves them. */
export async function openHandoffRoute(
  url: string,
  route: HandoffRoute | undefined,
  onClose: () => void,
  io = {
    addresses: (host: string) => new Resolver({ timeout: 3000, tries: 2 }).resolve4(host),
    launch: startSsh,
  },
): Promise<{ resolverRules: string; close: () => Promise<void> }> {
  validateHandoffTarget(url, route);
  const origins = new Set([new URL(url).origin, ...(route?.resourceOrigins ?? [])]);
  const pins = await Promise.all(
    [...origins].map(async (origin) => {
      const host = new URL(origin).hostname;
      const records = await io.addresses(host);
      if (!records.length || records.some((ip) => !isIPv4(ip) || reserved.check(ip))) {
        throw new Error("Every handoff origin must resolve exclusively to public IPv4 addresses.");
      }
      return { host, address: records[0] };
    }),
  );
  const forward = route
    ? await openForward(route.sshHost, pins[0].address, onClose, io.launch)
    : undefined;
  const rules = pins.map(({ host, address }, index) => {
    const endpoint = index === 0 && forward ? `127.0.0.1:${forward.port}` : address;
    return `MAP ${host} ${endpoint}`;
  });
  return {
    resolverRules: [...rules, "MAP * ~NOTFOUND"].join(", "),
    close: async () => {
      await forward?.close();
    },
  };
}
