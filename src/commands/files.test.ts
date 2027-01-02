import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Command } from "commander";
import { removeDir } from "../../tests/helpers/remove-dir.ts";
import { createHarneryProgram, type EmitContext } from "../commander.ts";
import { coordRootId } from "../lib/coord-root-id.ts";
import { writePresence } from "../lib/presence.ts";
import type { TunnelState } from "../lib/tunnel/state.ts";
import {
  FILES_ORIGIN_HOST,
  mintLocalFileUrl,
  reachableTunnelFileUrl,
  registerFilesCommand,
  TunnelLinkError,
  tunnelFileUrl,
  verifyDashboardRoot,
} from "./files.ts";

const roots: string[] = [];
const servers: Array<ReturnType<typeof Bun.serve>> = [];
const savedHome = process.env.HOME;
const savedUserProfile = process.env.USERPROFILE;

beforeEach(() => {
  const home = mkdtempSync(join(tmpdir(), "harnery-files-home-"));
  roots.push(home);
  process.env.HOME = home;
  process.env.USERPROFILE = home;
});

afterEach(() => {
  for (const root of roots.splice(0)) removeDir(root);
  for (const server of servers.splice(0)) server.stop(true);
  if (savedHome === undefined) delete process.env.HOME;
  else process.env.HOME = savedHome;
  if (savedUserProfile === undefined) delete process.env.USERPROFILE;
  else process.env.USERPROFILE = savedUserProfile;
});

function fixture(): string {
  const root = mkdtempSync(join(tmpdir(), "harnery-files-url-"));
  roots.push(root);
  mkdirSync(join(root, "docs"), { recursive: true });
  writeFileSync(join(root, "docs", "page name.html"), "<h1>hello</h1>");
  writeFileSync(join(root, "docs", "notes.md"), "# Notes\n");
  return root;
}

function serveRootIdentity(root: string): number {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      if (new URL(req.url).pathname !== "/api/coord-root") {
        return new Response("not found", { status: 404 });
      }
      return Response.json({ root_id: coordRootId(root) });
    },
  });
  servers.push(server);
  if (server.port === undefined) throw new Error("test identity server did not bind a port");
  return server.port;
}

describe("mintLocalFileUrl", () => {
  test("mints an isolated-origin URL for HTML with encoded path segments", () => {
    const root = fixture();
    expect(FILES_ORIGIN_HOST).toBe("harnery-files.localhost");
    expect(mintLocalFileUrl("docs/page name.html", { coordRoot: root, port: 4276 })).toEqual({
      url: "http://harnery-files.localhost:4276/docs/page%20name.html",
      relPath: "docs/page name.html",
      mode: "raw",
    });
  });

  test("mints the dashboard viewer for non-HTML files", () => {
    const root = fixture();
    expect(mintLocalFileUrl("docs/notes.md", { coordRoot: root, port: 5100 })).toEqual({
      url: "http://localhost:5100/files?path=docs%2Fnotes.md",
      relPath: "docs/notes.md",
      mode: "viewer",
    });
  });

  test("accepts an absolute path inside the coord root", () => {
    const root = fixture();
    const result = mintLocalFileUrl(join(root, "docs", "notes.md"), {
      coordRoot: root,
      port: 4276,
    });
    expect(result.relPath).toBe("docs/notes.md");
  });

  test("supports explicit raw and viewer modes", () => {
    const root = fixture();
    expect(
      mintLocalFileUrl("docs/notes.md", { coordRoot: root, port: 4276, mode: "raw" }).url,
    ).toBe("http://harnery-files.localhost:4276/docs/notes.md");
    expect(
      mintLocalFileUrl("docs/page name.html", {
        coordRoot: root,
        port: 4276,
        mode: "viewer",
      }).url,
    ).toBe("http://localhost:4276/files?path=docs%2Fpage%20name.html");
  });

  test("rejects missing files, directories, and paths outside the coord root", () => {
    const root = fixture();
    const outsideRoot = fixture();
    expect(() => mintLocalFileUrl("docs/missing.html", { coordRoot: root, port: 4276 })).toThrow(
      "file does not exist",
    );
    expect(() => mintLocalFileUrl("docs", { coordRoot: root, port: 4276 })).toThrow(
      "path is not a file",
    );
    expect(() =>
      mintLocalFileUrl(join(outsideRoot, "docs", "notes.md"), { coordRoot: root, port: 4276 }),
    ).toThrow("file is outside the coord root");
  });
});

describe("files url command", () => {
  test("verifies the running dashboard serves the same coord root", async () => {
    const root = fixture();
    const port = serveRootIdentity(root);
    const output = captureEmit();
    const program = createHarneryProgram({
      emit: output.emit,
      context: { repoRoot: root },
      skipCommands: ["web"],
    });

    await program.parseAsync(["files", "url", "docs/notes.md", "--port", String(port)], {
      from: "user",
    });

    expect(output.text).toEqual([`http://localhost:${port}/files?path=docs%2Fnotes.md\n`]);
    expect(output.errors).toEqual([]);
  });

  test("refuses a URL when the port serves a different coord root", async () => {
    const root = fixture();
    const otherRoot = fixture();
    const port = serveRootIdentity(otherRoot);
    const output = captureEmit();
    const program = createHarneryProgram({
      emit: output.emit,
      context: { repoRoot: root },
      skipCommands: ["web"],
    });

    await program.parseAsync(["files", "url", "docs/notes.md", "--port", String(port)], {
      from: "user",
    });

    expect(output.text).toEqual([]);
    expect(output.errors).toEqual([
      {
        code: "dashboard_root_mismatch",
        message: `dashboard at http://localhost:${port} serves a different repository`,
        hint: "Stop that dashboard and start this repository's dashboard, then retry.",
      },
    ]);
    expect(output.exitCodes).toEqual([1]);
  });

  test("reports an unreachable dashboard before handing out a URL", async () => {
    const root = fixture();
    await expect(
      verifyDashboardRoot(root, 4276, async () => {
        throw new Error("connection refused");
      }),
    ).rejects.toMatchObject({ code: "dashboard_unreachable" });
  });

  test("rejects an identity response without a root id", async () => {
    const root = fixture();
    await expect(
      verifyDashboardRoot(root, 4277, async () => Response.json({})),
    ).rejects.toMatchObject({
      code: "dashboard_identity_unavailable",
      message: expect.stringContaining("invalid repository identity"),
    });
  });

  test("survives a host replacing the web command and uses the configured port", async () => {
    const root = fixture();
    mkdirSync(join(root, ".harnery"));
    writeFileSync(join(root, ".harnery", "config.jsonc"), '{ "web": { "port": 5100 } }');

    const output = captureEmit();
    const program = createHarneryProgram({
      emit: output.emit,
      context: { repoRoot: root },
      skipCommands: ["web"],
    });
    expect(program.commands.some((command) => command.name() === "web")).toBe(false);
    await program.parseAsync(["files", "url", "docs/page name.html", "--no-verify"], {
      from: "user",
    });

    expect(output.text).toEqual(["http://harnery-files.localhost:5100/docs/page%20name.html\n"]);
    expect(output.errors).toEqual([]);
  });

  test("rejects conflicting URL modes", async () => {
    const output = captureEmit();
    const program = new Command();
    registerFilesCommand(program, output.emit);
    await program.parseAsync(["files", "url", "README.md", "--raw", "--viewer"], {
      from: "user",
    });
    expect(output.errors).toEqual([
      { code: "conflicting_url_modes", message: "--raw and --viewer cannot be used together" },
    ]);
    expect(output.exitCodes).toEqual([1]);
  });
});

describe("files url on a file the viewer blocks", () => {
  function policyFixture(files: unknown): string {
    const root = fixture();
    mkdirSync(join(root, ".harnery"), { recursive: true });
    writeFileSync(join(root, ".harnery", "config.jsonc"), JSON.stringify({ files }));
    mkdirSync(join(root, "private"), { recursive: true });
    writeFileSync(join(root, "private", "page.html"), "<p>private</p>");
    writeFileSync(join(root, ".env"), "A=1");
    return root;
  }

  async function run(root: string, ...args: string[]) {
    const output = captureEmit();
    const program = createHarneryProgram({
      emit: output.emit,
      context: { repoRoot: root },
      skipCommands: ["web"],
    });
    await program.parseAsync(["files", "url", ...args], { from: "user" });
    return output;
  }

  test("refuses with the matching rule and prints no link, in every link form", async () => {
    const root = policyFixture({ deny_globs: ["**/private/**"] });
    for (const extra of [[], ["--tunnel"], ["--raw"], ["--viewer"], ["--local"]]) {
      const output = await run(root, "private/page.html", "--no-verify", ...extra);
      expect(output.text).toEqual([]);
      expect(output.exitCodes).toEqual([1]);
      expect(output.errors[0]).toMatchObject({
        code: "file_denied",
        message:
          "the file viewer will not serve private/page.html: blocked by policy (**/private/**)",
      });
    }
  });

  test("applies the viewer's built-in rules too, and still links other files", async () => {
    const root = policyFixture({ deny_globs: ["**/private/**"] });
    expect((await run(root, ".env", "--no-verify")).errors[0]).toMatchObject({
      code: "file_denied",
    });
    const allowed = await run(root, "docs/notes.md", "--no-verify", "--local");
    expect(allowed.errors).toEqual([]);
    expect(allowed.text).toHaveLength(1);
  });

  test("reports an unreadable policy, because the viewer then serves nothing", async () => {
    const root = policyFixture({ deny_globs: ["private/**"] });
    const output = await run(root, "docs/notes.md", "--no-verify", "--local");
    expect(output.text).toEqual([]);
    expect(output.errors[0]).toMatchObject({ code: "files_config_error" });
  });
});

function captureEmit(): {
  emit: EmitContext;
  text: string[];
  errors: unknown[];
  exitCodes: number[];
} {
  const text: string[] = [];
  const errors: unknown[] = [];
  const exitCodes: number[] = [];
  return {
    emit: {
      config: () => {},
      data: () => {},
      rows: () => {},
      text: (value) => text.push(value),
      file: () => {},
      error: (value) => errors.push(value),
      log: () => {},
      setExitCode: (value) => exitCodes.push(value),
    },
    text,
    errors,
    exitCodes,
  };
}

function tunnelState(overrides: Partial<TunnelState>): TunnelState {
  return {
    name: "t",
    provider: "cloudflare",
    url: "https://example.trycloudflare.com",
    gate_pid: 11,
    cloudflared_pid: 12,
    started_at: "2026-10-01T00:00:00Z",
    target: "127.0.0.1:4276",
    vhost: "localhost",
    gate_port: 9001,
    allow_paths: ["/"],
    ...overrides,
  };
}

const alive = () => true;

describe("tunnelFileUrl", () => {
  test("routes HTML to a files-origin tunnel whose scope covers the page", () => {
    const root = fixture();
    const local = mintLocalFileUrl("docs/page name.html", { coordRoot: root, port: 4276 });
    const states = [
      tunnelState({ name: "dash", url: "https://dash.example", vhost: "localhost:4276" }),
      tunnelState({
        name: "pages",
        url: "https://pages.example/",
        vhost: FILES_ORIGIN_HOST,
        allow_paths: ["/docs"],
      }),
    ];
    expect(tunnelFileUrl(local, 4276, states, alive)).toBe(
      "https://pages.example/docs/page%20name.html",
    );
  });

  test("skips a files-origin tunnel whose scope leaves out the page, and names the fix", () => {
    const root = fixture();
    const local = mintLocalFileUrl("docs/page name.html", { coordRoot: root, port: 4276 });
    const states = [tunnelState({ vhost: FILES_ORIGIN_HOST, allow_paths: ["/wiki/explainers"] })];
    expect(() => tunnelFileUrl(local, 4276, states, alive)).toThrow(TunnelLinkError);
    try {
      tunnelFileUrl(local, 4276, states, alive);
    } catch (error) {
      expect((error as TunnelLinkError).hint).toContain(
        `--vhost ${FILES_ORIGIN_HOST} --allow-path /docs`,
      );
    }
  });

  test("never sends HTML to a dashboard tunnel, which would show the source", () => {
    const root = fixture();
    const local = mintLocalFileUrl("docs/page name.html", { coordRoot: root, port: 4276 });
    expect(() =>
      tunnelFileUrl(local, 4276, [tunnelState({ vhost: "dev.example.com" })], alive),
    ).toThrow(TunnelLinkError);
  });

  test("routes other files to a dashboard tunnel that serves the viewer", () => {
    const root = fixture();
    const local = mintLocalFileUrl("docs/notes.md", { coordRoot: root, port: 4276 });
    const states = [
      tunnelState({
        name: "narrow",
        url: "https://narrow.example",
        vhost: "dev.example.com",
        allow_paths: ["/files"],
      }),
      tunnelState({
        name: "viewer",
        url: "https://viewer.example",
        vhost: "dev.example.com",
        allow_paths: ["/files", "/api/file", "/_next"],
      }),
    ];
    expect(tunnelFileUrl(local, 4276, states, alive)).toBe(
      "https://viewer.example/files?path=docs%2Fnotes.md",
    );
  });

  test("ignores dead tunnels and tunnels on another port", () => {
    const root = fixture();
    const local = mintLocalFileUrl("docs/page name.html", { coordRoot: root, port: 4276 });
    const states = [
      tunnelState({ vhost: FILES_ORIGIN_HOST, gate_pid: 99 }),
      tunnelState({ vhost: FILES_ORIGIN_HOST, target: "127.0.0.1:3000" }),
    ];
    expect(() => tunnelFileUrl(local, 4276, states, (pid) => pid !== 99)).toThrow(TunnelLinkError);
  });

  test("prefers the newest matching tunnel", () => {
    const root = fixture();
    const local = mintLocalFileUrl("docs/page name.html", { coordRoot: root, port: 4276 });
    const states = [
      tunnelState({
        url: "https://old.example",
        vhost: FILES_ORIGIN_HOST,
        started_at: "2026-09-01T00:00:00Z",
      }),
      tunnelState({
        url: "https://new.example",
        vhost: FILES_ORIGIN_HOST,
        started_at: "2026-10-01T00:00:00Z",
      }),
    ];
    expect(tunnelFileUrl(local, 4276, states, alive)).toBe(
      "https://new.example/docs/page%20name.html",
    );
  });

  test("automatically uses a live tunnel when presence is mobile, and honors --local override", async () => {
    const root = fixture();
    const port = serveRootIdentity(root);
    writePresence("mobile", "cli");
    const tunnelDir = join(root, ".cache", "tunnel");
    mkdirSync(tunnelDir, { recursive: true });
    writeFileSync(
      join(tunnelDir, "state-pages.json"),
      JSON.stringify(
        tunnelState({
          name: "pages",
          url: "https://mobile-pages.example",
          target: `127.0.0.1:${port}`,
          vhost: FILES_ORIGIN_HOST,
          gate_pid: process.pid,
          cloudflared_pid: process.pid,
        }),
      ),
    );

    const mobileOut = captureEmit();
    const mobileProgram = createHarneryProgram({
      emit: mobileOut.emit,
      context: { repoRoot: root },
      skipCommands: ["web"],
    });
    await mobileProgram.parseAsync(
      ["files", "url", "docs/page name.html", "--port", String(port)],
      { from: "user" },
    );
    expect(mobileOut.errors).toEqual([]);
    expect(mobileOut.text).toEqual(["https://mobile-pages.example/docs/page%20name.html\n"]);

    const localOut = captureEmit();
    const localProgram = createHarneryProgram({
      emit: localOut.emit,
      context: { repoRoot: root },
      skipCommands: ["web"],
    });
    await localProgram.parseAsync(
      ["files", "url", "docs/page name.html", "--port", String(port), "--local"],
      { from: "user" },
    );
    expect(localOut.errors).toEqual([]);
    expect(localOut.text).toEqual([
      `http://harnery-files.localhost:${port}/docs/page%20name.html\n`,
    ]);

    const conflictOut = captureEmit();
    const conflictProgram = createHarneryProgram({
      emit: conflictOut.emit,
      context: { repoRoot: root },
      skipCommands: ["web"],
    });
    await conflictProgram.parseAsync(
      ["files", "url", "docs/page name.html", "--port", String(port), "--tunnel", "--local"],
      { from: "user" },
    );
    expect(conflictOut.errors[0]).toMatchObject({ code: "conflicting_url_modes" });
  });
});

describe("reachableTunnelFileUrl", () => {
  const pages = (name: string, started: string) =>
    tunnelState({
      name,
      url: `https://${name}.example`,
      vhost: FILES_ORIGIN_HOST,
      started_at: started,
    });
  const states = [pages("older", "2026-09-01T00:00:00Z"), pages("newer", "2026-10-01T00:00:00Z")];

  async function link(check: Record<string, "answers" | "gone" | "disconnected" | "unknown">) {
    const local = mintLocalFileUrl("docs/page name.html", { coordRoot: fixture(), port: 4276 });
    const warnings: string[] = [];
    const url = await reachableTunnelFileUrl(local, 4276, states, {
      warn: (message) => warnings.push(message),
      checkAddress: async (state) => ({ state: check[state.name] ?? "unknown", detail: "why" }),
      processAlive: alive,
    });
    return { url, warnings };
  }

  test("skips a tunnel whose public address is gone", async () => {
    expect(await link({ newer: "gone", older: "answers" })).toEqual({
      url: "https://older.example/docs/page%20name.html",
      warnings: [],
    });
  });

  test("names the dead address when no tunnel is left", async () => {
    await expect(link({ newer: "gone", older: "gone" })).rejects.toMatchObject({
      name: "TunnelLinkError",
      message: expect.stringContaining("no longer exists: [older] https://older.example"),
    });
  });

  test("keeps an address it could not confirm, with a warning", async () => {
    const { url, warnings } = await link({ newer: "unknown", older: "answers" });
    expect(url).toBe("https://newer.example/docs/page%20name.html");
    expect(warnings).toEqual(["this link may not open: tunnel [newer]: why"]);
  });
});
