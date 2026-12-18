/** bun scripts/build-codec-viewer.ts <output-dir> [same-origin API path] */
import { copyFileSync, cpSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import tailwind from "@tailwindcss/postcss";

const [target, feed = "/api/agent-activity"] = process.argv.slice(2);
if (!target || !/^\/(?:[a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_-]+$/.test(feed))
  throw new Error("Provide an output directory and optionally a same-origin API path.");
const out = path.resolve(target);
const web = path.resolve(import.meta.dir, "..");
const assets = path.join(web, "assets/codec/default-packs");
const packs = readdirSync(assets)
  .sort()
  .map((id) => {
    const { pack_id, pack_version, expressions } = JSON.parse(
      readFileSync(path.join(assets, id, "pack.json"), "utf8"),
    );
    if (id !== pack_id || !/^[a-z0-9-]+$/.test(id)) throw new Error("Invalid portrait pack");
    const directory = path.join(out, "assets", id);
    mkdirSync(directory, { recursive: true });
    for (const key of Object.keys(expressions)) {
      if (!/^[a-z-]+$/.test(key) || expressions[key] !== `${key}.webp`)
        throw new Error(`Unexpected expression in ${id}`);
      copyFileSync(path.join(assets, id, expressions[key]), path.join(directory, expressions[key]));
    }
    return { pack_id, pack_version };
  });
const build = await Bun.build({
  entrypoints: [path.join(web, "scripts/codec-viewer.tsx")],
  target: "browser",
  minify: true,
  throw: true,
  define: {
    "process.env.NODE_ENV": JSON.stringify("production"),
    __CODEC_VIEWER__: "true",
    __CODEC_PACKS__: JSON.stringify(packs),
    __CODEC_FEED_PATH__: JSON.stringify(feed),
  },
  plugins: [
    {
      name: "viewer-only",
      setup(builder) {
        builder.onResolve(
          { filter: /^(next\/link|@\/components\/AgentChip|\.\/CodecCardAudit)$/ },
          () => ({ path: path.join(web, "scripts/codec-viewer-bindings.tsx") }),
        );
      },
    },
  ],
});
const js = build.outputs.find((file) => file.path.endsWith(".js"));
const css = build.outputs.find((file) => file.path.endsWith(".css"));
if (!js || !css) throw new Error("Incomplete viewer bundle");
const code = await js.text();
if (/\/api\/(actions|agents|codec-audit)\b/.test(code)) throw new Error("Private action in viewer");
writeFileSync(path.join(out, "viewer.js"), code);

// Use the same PostCSS instance as the installed Tailwind plugin.
const postcss = createRequire(require.resolve("@tailwindcss/postcss"))("postcss");
const from = path.join(web, "app/globals.css");
const globals = await postcss([tailwind({ base: web, optimize: true })]).process(
  readFileSync(from, "utf8"),
  { from },
);
const geist = path.dirname(require.resolve("geist/package.json"));
mkdirSync(path.join(out, "fonts"), { recursive: true });
copyFileSync(path.join(geist, "LICENSE.txt"), path.join(out, "fonts/LICENSE.txt"));
for (const [family, file] of [
  ["sans", "Geist"],
  ["mono", "GeistMono"],
]) {
  copyFileSync(
    path.join(geist, `dist/fonts/geist-${family}/${file}-Variable.woff2`),
    path.join(out, `fonts/${family}.woff2`),
  );
}
writeFileSync(
  path.join(out, "viewer.css"),
  `
@font-face{font-family:Geist;src:url('./fonts/sans.woff2') format('woff2');font-weight:100 900;font-display:swap}
@font-face{font-family:GeistMono;src:url('./fonts/mono.woff2') format('woff2');font-weight:100 900;font-display:swap}
:root{--font-geist-sans:Geist;--font-geist-mono:GeistMono}
${globals.css}
${await css.text()}
`,
);
cpSync(path.join(web, "public/codec-logos"), path.join(out, "codec-logos"), { recursive: true });
writeFileSync(
  path.join(out, "index.html"),
  `<!doctype html>
<html lang="en" class="dark antialiased">
<head>
<meta charset="utf-8">
<base href="./">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Agent activity · Codec</title>
<link rel="stylesheet" href="./viewer.css">
<script type="module" src="./viewer.js"></script>
</head>
<body><div id="root"><p role="status" class="grid min-h-dvh place-content-center">Connecting to Codec…</p></div></body>
</html>
`,
);
