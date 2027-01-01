import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeDir } from "../../../tests/helpers/remove-dir.ts";
import {
  classifyAnonymousRead,
  PRIVATE_TTL_MS,
  probeTarget,
  type SharingGate,
} from "./origin-visibility.ts";

/**
 * A fake git host and relay. It records each request to write a ref and each
 * relay connection, so a test can prove that nothing tried to leave. The code
 * under test runs in child processes: its git calls block, and the host lives
 * in this one.
 */
type Access = "public" | "private" | "missing" | "broken" | "login-page";
let access: Access;
let writes: string[];
let reads: number;
let rooms: number;
let server: ReturnType<typeof Bun.serve>;
let root: string;
let origin: string;

const moduleUrl = (name: string) => JSON.stringify(new URL(`./${name}`, import.meta.url).href);

function git(...args: string[]): void {
  const r = spawnSync("git", ["-C", root, "-c", "user.name=t", "-c", "user.email=t@t", ...args], {
    encoding: "utf8",
  });
  if (r.status !== 0) throw new Error(r.stderr);
}

function configure(presence: Record<string, unknown>): void {
  writeFileSync(join(root, ".harnery", "config.jsonc"), JSON.stringify({ presence }));
}

async function child(args: string[]): Promise<{ code: number; stdout: string }> {
  const proc = Bun.spawn([process.execPath, ...args], {
    cwd: root,
    stdout: "pipe",
    stderr: "ignore",
    env: {
      ...process.env,
      HARNERY_COORD_ROOT_OVERRIDE: root,
      HARNERY_MACHINE: "tester",
      HARNERY_PRESENCE: "",
    },
  });
  const stdout = await new Response(proc.stdout).text();
  return { code: await proc.exited, stdout };
}

/** Evaluate `body` with the gate module loaded and return what it prints. */
async function run(body: string): Promise<unknown> {
  const { stdout } = await child([
    "-e",
    `import * as gate from ${moduleUrl("origin-visibility.ts")};
     import * as git from ${moduleUrl("git.ts")};
     const root = ${JSON.stringify(root)};
     console.log(JSON.stringify(${body}));`,
  ]);
  return JSON.parse(stdout);
}

const check = (opts = "{ sync: true }") =>
  run(`gate.sharingGate(root, ${opts})`) as Promise<SharingGate>;

/** Try to send every kind of record the way each publisher does. */
const pushAll = () =>
  run(`(() => {
    const sha = git.writePresenceCommit(root, '{"task":"secret"}');
    return [git.PRESENCE_REF_PREFIX, git.MAIL_REF_PREFIX, git.DOCKET_REF_PREFIX, git.FEED_REF_PREFIX]
      .map((prefix) => git.pushMachineRef(root, prefix, "tester", sha, { sync: true }).ok);
  })()`);

beforeEach(() => {
  access = "public";
  writes = [];
  reads = 0;
  rooms = 0;
  server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(request, self) {
      const url = new URL(request.url);
      if (url.pathname.startsWith("/v1/room/")) {
        rooms++;
        return self.upgrade(request, { data: undefined })
          ? undefined
          : new Response("", { status: 400 });
      }
      if (url.searchParams.get("service") === "git-receive-pack" || request.method === "POST") {
        writes.push(url.pathname);
        return new Response("", { status: 500 });
      }
      reads++;
      if (access === "private")
        return new Response("", { status: 401, headers: { "WWW-Authenticate": "Basic" } });
      if (access === "missing") return new Response("", { status: 404 });
      if (access === "broken") return new Response("", { status: 503 });
      if (access === "login-page") return new Response("<html>Sign in</html>");
      const sha = "a".repeat(40);
      return new Response(
        url.pathname.endsWith("/HEAD") ? "ref: refs/heads/main\n" : `${sha}\trefs/heads/main\n`,
        { headers: { "Content-Type": "text/plain" } },
      );
    },
    websocket: { message() {} },
  });
  origin = `http://127.0.0.1:${server.port}/team/project.git`;
  root = mkdtempSync(join(tmpdir(), "origin-visibility-"));
  mkdirSync(join(root, ".harnery"), { recursive: true });
  git("init", "-q");
  git("commit", "-q", "--allow-empty", "-m", "first");
  git("remote", "add", "origin", origin);
});

afterEach(() => {
  server.stop(true);
  removeDir(root);
});

describe("a repository that strangers can read", () => {
  test("never receives a record of any kind", async () => {
    expect(await pushAll()).toEqual([false, false, false, false]);
    expect(writes).toEqual([]);

    // The same calls do reach the host once the project allows it, so the
    // empty list above is not a broken fixture.
    configure({ allowPublicOrigin: true });
    await pushAll();
    expect(writes).toHaveLength(4);
  });

  test("is refused by the publish command, which says why and how to allow it", async () => {
    const cli = new URL("../../cli.ts", import.meta.url).pathname;
    const { code, stdout } = await child([cli, "presence", "publish", "--force"]);
    expect(code).toBe(0);
    expect(stdout).toContain("anyone can read the origin repository");
    expect(stdout).toContain("allowPublicOrigin");
    expect(writes).toEqual([]);
  });

  test("is found behind a separate push address", async () => {
    access = "public";
    git("remote", "set-url", "origin", "/srv/private.git");
    git("remote", "set-url", "--push", "origin", origin);
    expect(await check()).toMatchObject({ allowed: false, visibility: "public" });
  });

  test("stays refused when this user's credentials would have worked", async () => {
    git("remote", "set-url", "origin", origin.replace("http://", "http://me:hunter2@"));
    const verdict = await check();
    expect(verdict).toMatchObject({ allowed: false, visibility: "public" });
    expect(JSON.stringify(verdict)).not.toContain("hunter2");
    expect(
      readFileSync(join(root, ".harnery/presence/origin-visibility.json"), "utf8"),
    ).not.toContain("hunter2");
  });

  test("keeps the relay daemon out of the room", async () => {
    configure({ relay: `ws://127.0.0.1:${server.port}` });
    const cli = new URL("../../cli.ts", import.meta.url).pathname;
    const daemon = () =>
      Bun.spawn([process.execPath, cli, "presence", "relay-daemon"], {
        cwd: root,
        stdout: "ignore",
        stderr: "ignore",
        env: { ...process.env, HARNERY_COORD_ROOT_OVERRIDE: root, HARNERY_PRESENCE: "" },
      });
    const settle = async (done: () => boolean) => {
      for (let i = 0; i < 150 && !done(); i++) await Bun.sleep(100);
    };

    const first = daemon();
    await settle(() => reads > 0);
    await Bun.sleep(700);
    expect(reads).toBeGreaterThan(0);
    expect(rooms).toBe(0);
    first.kill();
    await first.exited;

    // A closed origin lets the same daemon join.
    access = "private";
    removeDir(join(root, ".harnery", "presence"));
    const second = daemon();
    await settle(() => rooms > 0);
    expect(rooms).toBeGreaterThan(0);
    second.kill();
    await second.exited;
  }, 40_000);
});

describe("deciding whether an origin is private", () => {
  test("shares when the host asks strangers to sign in, or hides the address", async () => {
    access = "private";
    expect(await check()).toEqual({ allowed: true });
    access = "missing";
    expect(await check("{ sync: true, fresh: true }")).toEqual({ allowed: true });
  });

  test("refuses when the answer is unclear", async () => {
    access = "broken";
    expect(await check("{ sync: true, fresh: true }")).toMatchObject({
      allowed: false,
      visibility: "unknown",
    });
    access = "login-page";
    expect(await check("{ sync: true, fresh: true }")).toMatchObject({ allowed: false });
    server.stop(true);
    expect(await check("{ sync: true, fresh: true }")).toMatchObject({ allowed: false });
  });

  test("allows only a project-wide literal true, not this machine's own setting", async () => {
    configure({ allowPublicOrigin: "true" });
    writeFileSync(
      join(root, ".harnery", "config.local.jsonc"),
      JSON.stringify({ presence: { allowPublicOrigin: true } }),
    );
    expect(await check()).toMatchObject({ allowed: false });
    configure({ allowPublicOrigin: true });
    expect(await check()).toEqual({ allowed: true });
  });

  test("a hook does not wait: it refuses first, and a background check opens the gate", async () => {
    access = "private";
    // A status command only reports.
    expect(await check("{ peek: true }")).toMatchObject({ visibility: "unchecked" });
    await Bun.sleep(1500);
    expect(reads).toBe(0);
    expect(await check("{}")).toMatchObject({ allowed: false, visibility: "unchecked" });
    let verdict = await check("{}");
    for (let i = 0; i < 60 && !verdict.allowed; i++) {
      await Bun.sleep(100);
      verdict = await check("{}");
    }
    expect(verdict).toEqual({ allowed: true });
  }, 30_000);

  test("asks again after the answer expires or the origin changes", async () => {
    access = "private";
    expect(await check()).toEqual({ allowed: true });
    access = "public";
    expect(await check()).toEqual({ allowed: true });

    const path = join(root, ".harnery/presence/origin-visibility.json");
    const stored = JSON.parse(readFileSync(path, "utf8"));
    const age = (ms: number) =>
      writeFileSync(
        path,
        JSON.stringify({ ...stored, checked_at: new Date(Date.now() - ms).toISOString() }),
      );
    age(PRIVATE_TTL_MS + 1000);
    expect(await check()).toMatchObject({ visibility: "public" });
    // A clock that moved back must not extend an old answer.
    age(-60_000);
    expect(await check()).toMatchObject({ visibility: "public" });
    age(0);
    git("remote", "set-url", "origin", `${origin}2`);
    expect(await check()).toMatchObject({ visibility: "public" });
  });

  test("leaves a repository on this machine alone", async () => {
    git("remote", "set-url", "origin", join(root, "bare.git"));
    expect(await check("{}")).toEqual({ allowed: true });
    expect(reads).toBe(0);
  });
});

test("finds the address an anonymous reader would use", () => {
  const alias = (host: string) => (host === "work" ? "git.example.com" : host);
  const url = (remote: string) => {
    const target = probeTarget(remote, alias);
    return target.kind === "http" ? target.url : target.kind;
  };
  expect(url("https://me:pw@git.example.com/a/b.git")).toBe("https://git.example.com/a/b.git");
  expect(url("git@git.example.com:a/b.git")).toBe("https://git.example.com/a/b.git");
  expect(url("work:a/b.git")).toBe("https://git.example.com/a/b.git");
  expect(url("ssh://git@git.example.com:2222/a/b.git")).toBe("https://git.example.com/a/b.git");
  expect(url("ssh://git@ssh.github.com:443/a/b.git")).toBe("https://github.com/a/b.git");
  for (const local of ["/srv/a.git", "../a.git", "file:///srv/a.git", "C:\\repos\\a", "C:/a"])
    expect(url(local)).toBe("local");
  expect(url("git://git.example.com/a.git")).toBe("open");
  for (const odd of ["ext::sh -c run", "s3://bucket/a", "ssh://-oProxyCommand=x/a"])
    expect(url(odd)).toBe("unsupported");
});

test("a missing page proves nothing when the address was inferred from SSH", () => {
  const missing = { status: 128, stderr: "fatal: repository 'https://x/a/' not found" };
  expect(classifyAnonymousRead(missing, true).visibility).toBe("private");
  expect(classifyAnonymousRead(missing, false).visibility).toBe("unknown");
  const forbidden = { status: 128, stderr: "The requested URL returned error: 403" };
  expect(classifyAnonymousRead(forbidden, true).visibility).toBe("unknown");
});
