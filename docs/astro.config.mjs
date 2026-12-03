// @ts-check
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { basename, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "astro/config";
import starlight from "@astrojs/starlight";

const SCHEMAS_DIR = resolve(fileURLToPath(new URL("../schemas", import.meta.url)));

/**
 * Publish repo-level JSON Schemas at /schemas/*.json in dev and production builds.
 * @returns {import("astro").AstroIntegration}
 */
function publishSchemasIntegration() {
  return {
    name: "harnery-publish-schemas",
    hooks: {
      "astro:server:setup": ({ server }) => {
        server.middlewares.use((req, res, next) => {
          const url = req.url?.split("?")[0] ?? "";
          if (!url.startsWith("/schemas/") || !url.endsWith(".json")) {
            next();
            return;
          }
          const name = basename(url);
          if (!/^[a-z0-9.-]+\.json$/i.test(name)) {
            next();
            return;
          }
          const filePath = resolve(SCHEMAS_DIR, name);
          if (!existsSync(filePath)) {
            next();
            return;
          }
          res.setHeader("Content-Type", "application/schema+json; charset=utf-8");
          res.end(readFileSync(filePath));
        });
      },
      "astro:build:done": ({ dir }) => {
        if (!existsSync(SCHEMAS_DIR)) return;
        const outDir = resolve(fileURLToPath(dir), "schemas");
        mkdirSync(outDir, { recursive: true });
        for (const entry of readdirSync(SCHEMAS_DIR)) {
          if (!entry.endsWith(".json")) continue;
          copyFileSync(resolve(SCHEMAS_DIR, entry), resolve(outDir, entry));
        }
      },
    },
  };
}

export default defineConfig({
  site: "https://harnery.com",
  integrations: [
    publishSchemasIntegration(),
    starlight({
      title: "Harnery",
      logo: { src: "./src/assets/harnery-emblem.svg", alt: "Harnery" },
      favicon: "/favicon.svg",
      description:
        "Multi-agent coordination for AI coding agents: Claude Code, Cursor, Codex, OpenCode, and Google Antigravity.",
      social: [
        {
          icon: "github",
          label: "GitHub",
          href: "https://github.com/ryanjkelly/harnery",
        },
      ],
      editLink: {
        baseUrl: "https://github.com/ryanjkelly/harnery/edit/next/docs/",
      },
      sidebar: [
        {
          label: "Getting started",
          items: [{ autogenerate: { directory: "getting-started" } }],
        },
        {
          label: "Adapters",
          items: [{ autogenerate: { directory: "adapters" } }],
        },
        {
          label: "Features",
          items: [{ autogenerate: { directory: "features" } }],
        },
        {
          label: "Guides",
          items: [{ autogenerate: { directory: "guides" } }],
        },
        {
          label: "Concepts",
          items: [{ autogenerate: { directory: "concepts" } }],
        },
        {
          label: "CLI reference",
          items: [{ autogenerate: { directory: "cli" } }],
        },
        {
          label: "Reference",
          items: [{ autogenerate: { directory: "reference" } }],
        },
        { label: "Brand", link: "/brand/" },
        {
          label: "Decisions",
          collapsed: true,
          items: [{ autogenerate: { directory: "decisions" } }],
        },
      ],
      customCss: ["./src/styles/brand.css"],
      lastUpdated: true,
    }),
  ],
});
