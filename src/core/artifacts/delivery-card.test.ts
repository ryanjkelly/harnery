import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { removeDir } from "../../../tests/helpers/remove-dir.ts";
import { TUNNEL_DIR_ENV } from "../../lib/tunnel/state.ts";
import {
  ARTIFACT_DELIVERY_AUTO_ITEM_LIMIT,
  readArtifactDeliveryManifest,
  renderArtifactDeliveryCard,
  writeArtifactDeliveryManifest,
} from "./delivery-card.ts";
import { createArtifact } from "./index.ts";

describe("artifact delivery cards", () => {
  // The tunnel fixtures live under each repo's .cache/tunnel; a tunnel-dir
  // override left in the environment (by the host shell or an earlier test
  // in the same process) would point the lookup elsewhere.
  let tunnelDirBefore: string | undefined;
  beforeEach(() => {
    tunnelDirBefore = process.env[TUNNEL_DIR_ENV];
    delete process.env[TUNNEL_DIR_ENV];
  });
  afterEach(() => {
    if (tunnelDirBefore === undefined) delete process.env[TUNNEL_DIR_ENV];
    else process.env[TUNNEL_DIR_ENV] = tunnelDirBefore;
  });

  test("needs no manifest and inventories safe visible root items", () => {
    const repoRoot = mkdtempSync(join(tmpdir(), "harnery-delivery-card-auto-"));
    Bun.spawnSync(["git", "init", "-q"], { cwd: repoRoot });
    try {
      const created = createArtifact(repoRoot, {
        slug: "automatic-card",
        purpose: "Exercise automatic inventory",
        retentionDays: 3,
        id: "automatic-card-id",
      });
      mkdirSync(join(created.path, "frames"));
      writeFileSync(join(created.path, "report.json"), "{}");
      writeFileSync(join(created.path, ".private-note"), "hidden");

      const card = renderArtifactDeliveryCard(repoRoot, created.manifest.artifact_id, undefined, {
        platform: "linux",
        wslDistroName: "Test-Distro",
      });

      expect(card.markdown).toContain("### Artifact delivery");
      expect(card.markdown).toContain("[frames](");
      expect(card.markdown).toContain("[report.json](");
      expect(card.markdown.indexOf("[frames](")).toBeLessThan(
        card.markdown.indexOf("[report.json]("),
      );
      expect(card.markdown).not.toContain(".harnery-artifact.json");
      expect(card.markdown).not.toContain(".private-note");
      expect(card.auto_items).toBe(2);
      expect(card.omitted_auto_items).toBe(0);
    } finally {
      removeDir(repoRoot);
    }
  });

  test("persists destinations and renders WSL links plus copyable paths", () => {
    const repoRoot = mkdtempSync(join(tmpdir(), "harnery-delivery-card-"));
    Bun.spawnSync(["git", "init", "-q"], { cwd: repoRoot });
    try {
      const created = createArtifact(repoRoot, {
        slug: "video-review",
        purpose: "Review generated video",
        retentionDays: 3,
        id: "delivery-card-id",
      });
      mkdirSync(join(created.path, "frames"));
      writeFileSync(join(created.path, "motion-map.png"), "image");
      writeFileSync(join(created.path, "debug.json"), "{}");

      const manifest = writeArtifactDeliveryManifest(repoRoot, created.manifest.artifact_id, {
        title: "Review files",
        items: [
          { kind: "url", label: "Video", target: "https://media.example/video.mp4" },
          { kind: "path", label: "Motion map", path: "motion-map.png" },
          { kind: "path", label: "Frames", path: "frames" },
        ],
      });
      expect(readArtifactDeliveryManifest(repoRoot, created.manifest.artifact_id)).toEqual(
        manifest,
      );

      const card = renderArtifactDeliveryCard(repoRoot, created.manifest.artifact_id, manifest, {
        platform: "linux",
        wslDistroName: "Test-Distro",
        webPort: 5100,
        tunnelUrl: null,
      });
      expect(card.markdown).toContain("### Review files");
      expect(card.markdown).toContain("[Video](https://media.example/video.mp4)");
      expect(card.markdown).not.toContain("[https://media.example/video.mp4]");
      expect(card.markdown).toContain("\\\\wsl.localhost\\Test-Distro");
      expect(card.markdown).toContain("http://localhost:5100/browse?dir=");
      expect(card.markdown).toContain("http://localhost:5100/files?path=");
      expect(card.markdown).toContain("```text");
      expect(card.markdown).toContain("ARTIFACT FOLDER");
      expect(card.markdown).toContain("MOTION MAP");
      expect(card.markdown).not.toContain("debug.json");
      const [linkedList, plainText] = card.markdown.split("\n\n```text\n");
      expect(linkedList).not.toContain("\\\\wsl.localhost");
      expect(plainText).toContain("\\\\wsl.localhost\\Test-Distro");
      expect(card.auto_items).toBe(0);
    } finally {
      removeDir(repoRoot);
    }
  });

  test("keeps a parenthesized filename safe in a plain link destination", () => {
    // A raw ")" would end a [text](url) destination early. Encoding it is what
    // lets the card drop the angle-bracket form, which some renderers style as
    // a link while dropping the href, producing text that only looks clickable.
    const repoRoot = mkdtempSync(join(tmpdir(), "harnery-delivery-card-parens-"));
    Bun.spawnSync(["git", "init", "-q"], { cwd: repoRoot });
    try {
      const created = createArtifact(repoRoot, {
        slug: "parens-card",
        purpose: "Exercise parentheses in names",
        retentionDays: 3,
        id: "parens-card-id",
      });
      writeFileSync(join(created.path, "take (2).mp4"), "video");

      const card = renderArtifactDeliveryCard(repoRoot, created.manifest.artifact_id, undefined, {
        platform: "linux",
        webPort: 4276,
        tunnelUrl: null,
      });

      expect(card.markdown).toContain("take%20%282%29.mp4)");
      expect(card.markdown).not.toContain("](<");
      // Nothing between the destination's parentheses may be an unescaped paren.
      for (const destination of card.markdown.matchAll(/\]\(([^)]*)\)/g)) {
        expect(destination[1]).not.toContain("(");
      }
    } finally {
      removeDir(repoRoot);
    }
  });

  test("links an HTML page to the origin that renders it, never to the source viewer", () => {
    const repoRoot = mkdtempSync(join(tmpdir(), "harnery-delivery-card-html-"));
    Bun.spawnSync(["git", "init", "-q"], { cwd: repoRoot });
    try {
      const created = createArtifact(repoRoot, {
        slug: "page-card",
        purpose: "Exercise page links",
        retentionDays: 3,
        id: "page-card-id",
      });
      mkdirSync(join(created.path, "review"));
      writeFileSync(join(created.path, "review", "index.html"), "<p>Page</p>");
      writeFileSync(join(created.path, "clip.mp4"), "video");
      const manifest = writeArtifactDeliveryManifest(repoRoot, created.manifest.artifact_id, {
        title: "Page",
        items: [
          { kind: "path", label: "Review page", path: "review/index.html" },
          { kind: "path", label: "Clip", path: "clip.mp4" },
        ],
      });
      const render = (mobile: boolean) =>
        renderArtifactDeliveryCard(repoRoot, created.manifest.artifact_id, manifest, {
          platform: "linux",
          webPort: 5100,
          mobile,
        });
      // A URL path, so always "/" even where the folder's own path uses "\".
      const folder = created.path.slice(realpathSync(repoRoot).length).replaceAll(sep, "/");

      const office = render(false);
      expect(office.markdown).toContain(
        `[Review page](http://harnery-files.localhost:5100${folder}/review/index.html)`,
      );
      expect(office.markdown).toContain("[Clip](http://localhost:5100/files?path=");
      expect(office.warnings).toEqual([]);

      // No tunnel yet: the operator's phone cannot open any of the three links.
      expect(render(true).warnings).toHaveLength(3);

      const tunnelDir = join(repoRoot, ".cache", "tunnel");
      mkdirSync(tunnelDir, { recursive: true });
      const tunnel = (name: string, vhost: string, allow_paths: string[]) =>
        writeFileSync(
          join(tunnelDir, `state-${name}.json`),
          JSON.stringify({
            name,
            provider: "cloudflare",
            url: `https://${name}.example`,
            gate_pid: process.pid,
            cloudflared_pid: process.pid,
            started_at: "2026-09-06T13:00:00.000Z",
            target: "127.0.0.1:5100",
            vhost,
            gate_port: 9001,
            allow_paths,
          }),
        );
      tunnel("page", "harnery-files.localhost", [`${folder}/review`]);
      tunnel("viewer", "localhost:5100", ["/files", "/api/file", "/_next"]);

      const phone = render(true);
      expect(phone.markdown).toContain(
        `[Review page](https://page.example${folder}/review/index.html)`,
      );
      expect(phone.markdown).toContain("[Clip](https://viewer.example/files?path=");
      expect(phone.warnings).toHaveLength(1);
      expect(phone.warnings[0]).toContain("/browse");

      // Leftover tunnels do not change an office operator's links.
      expect(render(false).markdown).toBe(office.markdown);
    } finally {
      removeDir(repoRoot);
    }
  });

  test("ignores a same-port tunnel that does not serve the dashboard", () => {
    // A files tunnel and the dashboard tunnel can both forward to the web port
    // and be told apart only by Host. Publishing the files host here produced a
    // card whose every link returned HTTP 400, so the card must fall back to the
    // local dashboard URL rather than name a host that cannot answer its routes.
    const repoRoot = mkdtempSync(join(tmpdir(), "harnery-delivery-card-vhost-"));
    Bun.spawnSync(["git", "init", "-q"], { cwd: repoRoot });
    try {
      const created = createArtifact(repoRoot, {
        slug: "vhost-card",
        purpose: "Exercise same-port tunnels",
        retentionDays: 3,
        id: "vhost-card-id",
      });
      writeFileSync(join(created.path, "video.mp4"), "video");
      const tunnelDir = join(repoRoot, ".cache", "tunnel");
      mkdirSync(tunnelDir, { recursive: true });
      writeFileSync(
        join(tunnelDir, "state-harnery-files.json"),
        JSON.stringify({
          name: "harnery-files",
          provider: "cloudflare",
          url: "https://files.example/",
          gate_pid: process.pid,
          cloudflared_pid: process.pid,
          started_at: "2026-09-06T20:00:00.000Z",
          target: "127.0.0.1:4276",
          vhost: "harnery-files.localhost",
          gate_port: 9001,
        }),
      );

      const card = renderArtifactDeliveryCard(repoRoot, created.manifest.artifact_id, undefined, {
        platform: "linux",
        webPort: 4276,
      });

      expect(card.markdown).not.toContain("files.example");
      expect(card.markdown).toContain("[Artifact folder](http://localhost:4276/browse?dir=");
      expect(card.markdown).toContain("[video.mp4](http://localhost:4276/files?path=");
    } finally {
      removeDir(repoRoot);
    }
  });

  test("uses a live tunnel base for every artifact path link", () => {
    const repoRoot = mkdtempSync(join(tmpdir(), "harnery-delivery-card-tunnel-"));
    Bun.spawnSync(["git", "init", "-q"], { cwd: repoRoot });
    try {
      const created = createArtifact(repoRoot, {
        slug: "tunnel-card",
        purpose: "Exercise public links",
        retentionDays: 3,
        id: "tunnel-card-id",
      });
      writeFileSync(join(created.path, "video.mp4"), "video");
      const tunnelDir = join(repoRoot, ".cache", "tunnel");
      mkdirSync(tunnelDir, { recursive: true });
      writeFileSync(
        join(tunnelDir, "state-harnery-web.json"),
        JSON.stringify({
          name: "harnery-web",
          provider: "cloudflare",
          url: "https://public.example/",
          gate_pid: process.pid,
          cloudflared_pid: process.pid,
          started_at: "2026-09-06T13:00:00.000Z",
          target: "127.0.0.1:4276",
          vhost: "localhost:4276",
          gate_port: 9001,
          allow_paths: ["/browse", "/files"],
        }),
      );

      const card = renderArtifactDeliveryCard(repoRoot, created.manifest.artifact_id, undefined, {
        platform: "linux",
        webPort: 4276,
      });

      expect(card.markdown).toContain("[Artifact folder](https://public.example/browse?dir=");
      expect(card.markdown).toContain("[video.mp4](https://public.example/files?path=");
      expect(card.markdown).not.toContain("http://localhost:4276");
      expect(card.markdown).toContain("ARTIFACT FOLDER\n");
      expect(card.markdown).toContain("VIDEO.MP4\n");
    } finally {
      removeDir(repoRoot);
    }
  });

  test("ignores a dashboard tunnel whose path scope leaves out the card's routes", () => {
    // The gate refuses paths outside a tunnel's scope, so a dashboard tunnel
    // that shares only /decisions cannot answer /browse or /files links.
    const repoRoot = mkdtempSync(join(tmpdir(), "harnery-delivery-card-scope-"));
    Bun.spawnSync(["git", "init", "-q"], { cwd: repoRoot });
    try {
      const created = createArtifact(repoRoot, {
        slug: "scope-card",
        purpose: "Exercise tunnel path scope",
        retentionDays: 3,
        id: "scope-card-id",
      });
      writeFileSync(join(created.path, "video.mp4"), "video");
      const tunnelDir = join(repoRoot, ".cache", "tunnel");
      mkdirSync(tunnelDir, { recursive: true });
      writeFileSync(
        join(tunnelDir, "state-harnery-web.json"),
        JSON.stringify({
          name: "harnery-web",
          provider: "cloudflare",
          url: "https://scoped.example/",
          gate_pid: process.pid,
          cloudflared_pid: process.pid,
          started_at: "2026-09-06T13:00:00.000Z",
          target: "127.0.0.1:4276",
          vhost: "localhost:4276",
          gate_port: 9001,
          allow_paths: ["/decisions"],
        }),
      );

      const card = renderArtifactDeliveryCard(repoRoot, created.manifest.artifact_id, undefined, {
        platform: "linux",
        webPort: 4276,
      });

      expect(card.markdown).not.toContain("scoped.example");
      expect(card.markdown).toContain("[video.mp4](http://localhost:4276/files?path=");
    } finally {
      removeDir(repoRoot);
    }
  });

  test("bounds automatic root inventory and reports omitted entries", () => {
    const repoRoot = mkdtempSync(join(tmpdir(), "harnery-delivery-card-bound-"));
    Bun.spawnSync(["git", "init", "-q"], { cwd: repoRoot });
    try {
      const created = createArtifact(repoRoot, {
        slug: "bounded-card",
        purpose: "Exercise output ceiling",
        retentionDays: 3,
        id: "bounded-card-id",
      });
      for (let index = 0; index < ARTIFACT_DELIVERY_AUTO_ITEM_LIMIT + 2; index += 1) {
        writeFileSync(join(created.path, `item-${String(index).padStart(3, "0")}.txt`), "file");
      }

      const card = renderArtifactDeliveryCard(repoRoot, created.manifest.artifact_id);
      expect(ARTIFACT_DELIVERY_AUTO_ITEM_LIMIT).toBe(5);
      expect(card.auto_items).toBe(ARTIFACT_DELIVERY_AUTO_ITEM_LIMIT);
      expect(card.omitted_auto_items).toBe(2);
      expect(card.markdown).toContain("**More root items:** 2 additional entries");
    } finally {
      removeDir(repoRoot);
    }
  });

  test("rejects missing, escaping, and duplicate destinations", () => {
    const repoRoot = mkdtempSync(join(tmpdir(), "harnery-delivery-card-invalid-"));
    Bun.spawnSync(["git", "init", "-q"], { cwd: repoRoot });
    try {
      const created = createArtifact(repoRoot, {
        slug: "invalid-card",
        purpose: "Exercise validation",
        retentionDays: 3,
        id: "invalid-card-id",
      });
      expect(() =>
        writeArtifactDeliveryManifest(repoRoot, created.manifest.artifact_id, {
          title: "Delivery",
          items: [{ kind: "path", label: "Missing", path: "missing.txt" }],
        }),
      ).toThrow("delivery path does not exist");
      expect(() =>
        writeArtifactDeliveryManifest(repoRoot, created.manifest.artifact_id, {
          title: "Delivery",
          items: [{ kind: "path", label: "Outside", path: "../outside.txt" }],
        }),
      ).toThrow("delivery path escapes the artifact folder");
      expect(() =>
        writeArtifactDeliveryManifest(repoRoot, created.manifest.artifact_id, {
          title: "Delivery",
          items: [{ kind: "path", label: "Folder", path: "." }],
        }),
      ).toThrow("names the artifact folder itself");
      expect(() =>
        writeArtifactDeliveryManifest(repoRoot, created.manifest.artifact_id, {
          title: "Delivery",
          items: [
            { kind: "url", label: "Video", target: "https://media.example/one" },
            { kind: "url", label: "video", target: "https://media.example/two" },
          ],
        }),
      ).toThrow("duplicate delivery label");
    } finally {
      removeDir(repoRoot);
    }
  });
});
